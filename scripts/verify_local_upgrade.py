"""Read-only upgrade preflight for Reference and Hybrid local Compose PostgreSQL stacks.

Verifies local Docker endpoint, Compose project/service identity, `/var/lib/postgresql/data`
volume identity (three-state PRESENT/ABSENT_CONFIRMED/UNKNOWN), effective Compose database
settings and Hybrid private role secret mounts, strict local DSN contracts, SCRAM-SHA-256 TCP
authentication for bootstrap and all seven scoped PostgreSQL logins, role safety attributes,
complete migration-object ownership/inventory, Alembic revision state, and exhaustive scoped
runtime privilege boundaries without performing any persistent mutation.

Invocation:
    python -m scripts.verify_local_upgrade --profile compose --project-name ml-system-ebm
    python -m scripts.verify_local_upgrade --profile hybrid --env-file .env.ml.hybrid
"""

from __future__ import annotations

import argparse
import json
import os
import posixpath
import re
import subprocess
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote, urlsplit

from alembic.config import Config as AlembicConfig
from alembic.script import ScriptDirectory

from bootstrap.deployment_entrypoint import REQUIRED
from bootstrap.init_config import (
    HYBRID_PASSWORDS,
    LOCAL_PASSWORDS,
    POSTGRES_ROLE_PASSWORDS,
    ROLE_SQL_INPUTS,
    ROLES,
    load_object,
    local_password,
)
from bootstrap.init_files import SetupError, absolute_path, env_values, read_regular

ROOT = Path(__file__).resolve().parents[1]

BOOTSTRAP_USER = "ml"
BOOTSTRAP_DB = "ml"
BOOTSTRAP_PASSWORD_KEY = "ML_DB_PASSWORD"
DATA_MOUNT_DESTINATION = "/var/lib/postgresql/data"
ENROLL_SCRIPT_DEST = "/docker-entrypoint-initdb.d/15-ml-identity.sh"
ENROLL_SQL_DEST = "/run/ml-db-enrollment/enroll.sql"

LOCAL_ROLE_PASSWORDS: tuple[tuple[str, str], ...] = (
    ("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD"),
    ("ml_db_runtime", "ML_DB_RUNTIME_PASSWORD"),
    ("ml_identity_management", "ML_IDENTITY_MANAGEMENT_PASSWORD"),
    ("ml_identity_operator", "ML_IDENTITY_OPERATOR_PASSWORD"),
    ("ml_identity_gateway", "ML_IDENTITY_GATEWAY_PASSWORD"),
    ("ml_identity_serving", "ML_IDENTITY_SERVING_PASSWORD"),
    ("ml_identity_builder", "ML_IDENTITY_BUILDER_PASSWORD"),
)
LOCAL_ROLE_NAMES: tuple[str, ...] = tuple(role for role, _ in LOCAL_ROLE_PASSWORDS)

KNOWN_PUBLIC_TABLES: frozenset[str] = frozenset(
    {
        "alembic_version",
        "audit_events",
        "dataset_build_jobs",
        "dataset_build_lineage",
        "dataset_versions",
        "deployments",
        "endpoint_routes",
        "evaluation_results",
        "idempotency_keys",
        "ingestion_attempts",
        "ingestion_idempotency_keys",
        "ingestion_jobs",
        "ingestion_source_definitions",
        "ml_tenants",
        "mlflow_tracking_operations",
        "model_public_contracts",
        "model_usage_reviews",
        "model_version_bindings",
        "outbox_events",
        "promotion_approvals",
        "raw_snapshots",
        "training_attempts",
        "training_jobs",
    }
)
RUNTIME_ML_TABLES: tuple[str, ...] = tuple(sorted(KNOWN_PUBLIC_TABLES - {"alembic_version"}))
KNOWN_IDENTITY_TABLES: frozenset[str] = frozenset({"users", "sessions", "login_attempts"})
KNOWN_IDENTITY_VIEWS: frozenset[str] = frozenset({"v_active_actors", "v_active_sessions"})
ALL_REQUIRED_HEAD_OBJECTS: frozenset[str] = (
    frozenset({"schema:identity"})
    | frozenset(f"public.{t}" for t in KNOWN_PUBLIC_TABLES)
    | frozenset(f"identity.{t}" for t in KNOWN_IDENTITY_TABLES)
    | frozenset(f"identity.{v}" for v in KNOWN_IDENTITY_VIEWS)
)

STATUS_EXIT_CODES: dict[str, int] = {
    "READY": 0,
    "FRESH_INSTALL": 0,
    "TARGET_MISMATCH": 2,
    "UNSAFE_ROLE_CONFIGURATION": 3,
    "CREDENTIAL_MISMATCH": 4,
    "UPGRADE_REQUIRED": 10,
    "ENROLLMENT_REQUIRED": 11,
    "MIGRATION_REQUIRED": 12,
    "UNVERIFIED": 20,
}

HYBRID_ROLE_EXPECTED_LOGIN: dict[str, tuple[str, str, str]] = {
    "migrate": ("ML_DATABASE_URL", "ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD"),
    "management": (
        "APP_IDENTITY_DATABASE_URL",
        "ml_identity_management",
        "ML_IDENTITY_MANAGEMENT_PASSWORD",
    ),
    "operator": (
        "APP_IDENTITY_DATABASE_URL",
        "ml_identity_operator",
        "ML_IDENTITY_OPERATOR_PASSWORD",
    ),
    "control": (
        "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL",
        "ml_identity_serving",
        "ML_IDENTITY_SERVING_PASSWORD",
    ),
    "gateway": ("APP_IDENTITY_DATABASE_URL", "ml_identity_gateway", "ML_IDENTITY_GATEWAY_PASSWORD"),
    "dataset-build-worker": (
        "APP_IDENTITY_DATABASE_URL",
        "ml_identity_builder",
        "ML_IDENTITY_BUILDER_PASSWORD",
    ),
    "contract-publisher": (
        "APP_IDENTITY_DATABASE_URL",
        "ml_identity_gateway",
        "ML_IDENTITY_GATEWAY_PASSWORD",
    ),
}

HYBRID_SERVICE_SECRETS: dict[str, str] = {
    "migrate": "runtime_migrate",
    "management": "runtime_management",
    "relay": "runtime_relay",
    "supervisor": "runtime_supervisor",
    "control": "runtime_control",
    "gateway": "runtime_gateway",
    "ingestion-worker": "runtime_ingestion_worker",
    "dataset-build-worker": "runtime_dataset_build_worker",
    "operator": "runtime_operator",
}


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str
    stderr: str
    timed_out: bool = False


def _run_subprocess(
    args: list[str],
    *,
    timeout: float,
    cwd: Path | None = None,
    stdin_text: str | None = None,
) -> CommandResult:
    try:
        completed = subprocess.run(
            args,
            cwd=cwd,
            input=stdin_text,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        return CommandResult(completed.returncode, completed.stdout, completed.stderr, False)
    except subprocess.TimeoutExpired:
        return CommandResult(124, "", "", True)
    except OSError:
        return CommandResult(127, "", "", False)


def _git_revision(project_dir: Path) -> str | None:
    res = _run_subprocess(["git", "rev-parse", "HEAD"], timeout=5.0, cwd=project_dir)
    if res.returncode == 0:
        rev = res.stdout.strip()
        return rev or None
    return None


def load_alembic_graph(project_dir: Path) -> tuple[str, frozenset[str]]:
    """Read the authoritative Alembic head and all known revisions from alembic.ini."""
    ini = project_dir / "alembic.ini"
    config = AlembicConfig(str(ini))
    script_loc = config.get_main_option("script_location")
    if script_loc and not Path(script_loc).is_absolute():
        config.set_main_option("script_location", str(project_dir / script_loc))
    directory = ScriptDirectory.from_config(config)
    heads = directory.get_heads()
    if len(heads) != 1:
        raise ValueError("Expected single Alembic migration head")
    revisions = frozenset(rev.revision for rev in directory.walk_revisions())
    return heads[0], revisions


_DOCKER_CONTEXT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _is_local_docker_endpoint(endpoint: str) -> bool:
    normalized = endpoint.strip()
    if not normalized or any(c.isspace() or ord(c) < 32 for c in normalized):
        return False
    lower = normalized.lower()
    if lower.startswith("unix://"):
        return len(normalized) > len("unix://") and normalized[len("unix://") :].startswith("/")
    if lower.startswith("npipe://"):
        return len(normalized) > len("npipe://")
    return False


def _verify_docker_context_endpoint(
    context_name: str, timeout: float
) -> tuple[bool, str | None, str | None]:
    if not _DOCKER_CONTEXT_NAME_RE.fullmatch(context_name):
        return False, None, "DOCKER_ENDPOINT_UNVERIFIED"
    ep_res = _run_subprocess(
        ["docker", "context", "inspect", context_name, "--format", "{{.Endpoints.docker.Host}}"],
        timeout=timeout,
    )
    if ep_res.timed_out or ep_res.returncode != 0:
        return False, context_name, "DOCKER_ENDPOINT_UNVERIFIED"
    endpoint = ep_res.stdout.strip()
    if not endpoint:
        return False, context_name, "DOCKER_ENDPOINT_UNVERIFIED"
    if not _is_local_docker_endpoint(endpoint):
        return False, context_name, "UNSUPPORTED_REMOTE_DOCKER_TARGET"
    ver = _run_subprocess(["docker", "version", "--format", "{{.Server.Version}}"], timeout=timeout)
    if ver.timed_out or ver.returncode != 0:
        return False, context_name, "DOCKER_UNAVAILABLE"
    return True, context_name, None


def verify_local_docker_endpoint(timeout: float) -> tuple[bool, str | None, str | None]:
    """Verify the effective Docker target is local and unambiguous without switching contexts."""
    raw_host = os.environ.get("DOCKER_HOST")
    raw_context = os.environ.get("DOCKER_CONTEXT")
    host_set = raw_host is not None and raw_host != ""
    context_set = raw_context is not None and raw_context != ""

    if host_set and context_set:
        return False, None, "CONFLICTING_DOCKER_ENDPOINT_SELECTORS"

    if host_set:
        assert raw_host is not None
        docker_host = raw_host.strip()
        if not docker_host:
            return False, None, "DOCKER_ENDPOINT_UNVERIFIED"
        if not _is_local_docker_endpoint(docker_host):
            return False, None, "UNSUPPORTED_REMOTE_DOCKER_TARGET"
        ver = _run_subprocess(
            ["docker", "version", "--format", "{{.Server.Version}}"], timeout=timeout
        )
        if ver.timed_out or ver.returncode != 0:
            return False, "env:DOCKER_HOST", "DOCKER_UNAVAILABLE"
        return True, "env:DOCKER_HOST", None

    if context_set:
        assert raw_context is not None
        return _verify_docker_context_endpoint(raw_context.strip(), timeout)

    ctx_res = _run_subprocess(["docker", "context", "show"], timeout=timeout)
    if ctx_res.timed_out or ctx_res.returncode != 0:
        return False, None, "DOCKER_UNAVAILABLE"
    context_name = ctx_res.stdout.strip()
    if not context_name:
        return False, None, "DOCKER_ENDPOINT_UNVERIFIED"
    return _verify_docker_context_endpoint(context_name, timeout)


def _normalize_pgdata(raw: str | None, *, default_if_absent: bool = False) -> str | None:
    if raw is None:
        return DATA_MOUNT_DESTINATION if default_if_absent else None
    if not isinstance(raw, str) or not raw:
        return None
    if any(c.isspace() or ord(c) < 32 for c in raw):
        return None
    if not raw.startswith("/") or raw.startswith("//"):
        return None
    if ".." in PurePosixPath(raw).parts:
        return None
    normalized = posixpath.normpath(raw)
    if normalized == DATA_MOUNT_DESTINATION or normalized.startswith(DATA_MOUNT_DESTINATION + "/"):
        return normalized
    return None


def _is_supported_pgdata(pgdata: str | None) -> bool:
    return _normalize_pgdata(pgdata, default_if_absent=True) is not None


def _check_local_dsn(dsn: str, expected_user: str, expected_password: str | None) -> str | None:
    """Validate strict local Compose Postgres DSN; reject query/fragment/host/port overrides."""
    if not isinstance(dsn, str) or not dsn or any(c.isspace() or ord(c) < 32 for c in dsn):
        return "invalid_dsn"
    try:
        parsed = urlsplit(dsn)
        port = parsed.port
    except ValueError:
        return "invalid_port_or_dsn"
    if parsed.scheme != "postgresql+psycopg":
        return "invalid_scheme"
    if parsed.query or parsed.fragment:
        return "forbidden_query_or_fragment"
    if parsed.hostname != "postgres" or (port is not None and port != 5432) or parsed.path != "/ml":
        return "external_target"
    if unquote(parsed.username or "") != expected_user:
        return "wrong_role"
    if expected_password is not None and unquote(parsed.password or "") != expected_password:
        return "password_mismatch"
    return None


@dataclass
class ConfigInspection:
    ok: bool
    status: str | None
    reason: str | None
    env_values: dict[str, str]
    missing_keys: tuple[str, ...]
    empty_keys: tuple[str, ...]
    invalid_keys: tuple[str, ...]
    duplicate_role_passwords: bool
    hybrid_roles_consistent: bool | None
    hybrid_role_issues: tuple[str, ...]
    hybrid_role_dir: Path | None = None


def inspect_configuration(
    *,
    profile: str,
    project_dir: Path,
    env_files: tuple[Path, ...],
) -> ConfigInspection:
    """Validate dotenv files and Hybrid private role JSON consistency without printing secrets."""
    merged: dict[str, str] = {}
    for env_path in env_files:
        if not env_path.exists():
            return ConfigInspection(
                ok=False,
                status="UPGRADE_REQUIRED",
                reason="ENV_FILE_MISSING",
                env_values={},
                missing_keys=(),
                empty_keys=(),
                invalid_keys=(),
                duplicate_role_passwords=False,
                hybrid_roles_consistent=None,
                hybrid_role_issues=(),
            )
        try:
            raw = read_regular(env_path, private=True)
            parsed = env_values(raw.decode())
        except (SetupError, UnicodeError, OSError):
            return ConfigInspection(
                ok=False,
                status="UPGRADE_REQUIRED",
                reason="ENV_FILE_INVALID",
                env_values={},
                missing_keys=(),
                empty_keys=(),
                invalid_keys=(),
                duplicate_role_passwords=False,
                hybrid_roles_consistent=None,
                hybrid_role_issues=(),
            )
        merged.update(parsed)

    required_passwords = LOCAL_PASSWORDS if profile == "compose" else HYBRID_PASSWORDS
    missing: list[str] = []
    empty: list[str] = []
    invalid: list[str] = []
    for key in required_passwords:
        if key not in merged:
            missing.append(key)
        elif merged[key] == "":
            empty.append(key)
        else:
            try:
                local_password(merged[key])
            except SetupError:
                invalid.append(key)

    role_pw_values = [merged[key] for key in POSTGRES_ROLE_PASSWORDS if merged.get(key)]
    duplicate_roles = len(role_pw_values) != len(set(role_pw_values))
    if profile == "hybrid" and not missing and not empty:
        all_hybrid_vals = [merged[key] for key in HYBRID_PASSWORDS]
        if len(all_hybrid_vals) != len(set(all_hybrid_vals)):
            duplicate_roles = True

    hybrid_consistent: bool | None = None
    hybrid_issues: list[str] = []
    hybrid_status: str | None = None
    hybrid_role_dir: Path | None = None
    if profile == "hybrid":
        config_dir_raw = merged.get("ML_DEPLOYMENT_CONFIG_DIR", "")
        if not config_dir_raw:
            hybrid_consistent = False
            hybrid_issues.append("ML_DEPLOYMENT_CONFIG_DIR_MISSING")
            hybrid_status = "UPGRADE_REQUIRED"
        else:
            try:
                config_dir = absolute_path(config_dir_raw)
            except SetupError:
                hybrid_consistent = False
                hybrid_issues.append("ML_DEPLOYMENT_CONFIG_DIR_INVALID")
                hybrid_status = "UPGRADE_REQUIRED"
                config_dir = None
            if config_dir is not None:
                hybrid_role_dir = config_dir
                hybrid_consistent = True
                for role in ROLES:
                    role_path = config_dir / f"{role}.json"
                    if not role_path.exists():
                        hybrid_consistent = False
                        hybrid_issues.append(f"{role}:missing")
                        hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                        continue
                    try:
                        data = load_object(read_regular(role_path, private=True))
                    except (SetupError, OSError):
                        hybrid_consistent = False
                        hybrid_issues.append(f"{role}:invalid_file")
                        hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                        continue

                    # Reuse REQUIRED schema: ML_DATABASE_URL must be present when required.
                    if "ML_DATABASE_URL" in REQUIRED[role]:
                        if "ML_DATABASE_URL" not in data or not isinstance(
                            data["ML_DATABASE_URL"], str
                        ):
                            hybrid_consistent = False
                            hybrid_issues.append(f"{role}:ML_DATABASE_URL:missing")
                            hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                        else:
                            exp_user = "ml_db_migrator" if role == "migrate" else "ml_db_runtime"
                            exp_pw_key = (
                                "ML_DB_MIGRATOR_PASSWORD"
                                if role == "migrate"
                                else "ML_DB_RUNTIME_PASSWORD"
                            )
                            issue = _check_local_dsn(
                                data["ML_DATABASE_URL"], exp_user, merged.get(exp_pw_key)
                            )
                            if issue is not None:
                                hybrid_consistent = False
                                hybrid_issues.append(f"{role}:ML_DATABASE_URL:{issue}")
                                hybrid_status = _escalate_hybrid_status(hybrid_status, issue)

                    # Reuse ROLE_SQL_INPUTS: scoped Identity/migration DSN must be present.
                    if role in ROLE_SQL_INPUTS and role in HYBRID_ROLE_EXPECTED_LOGIN:
                        dsn_key, exp_user, exp_pw_key = HYBRID_ROLE_EXPECTED_LOGIN[role]
                        if dsn_key == "ML_DATABASE_URL":
                            continue
                        if dsn_key not in data or not isinstance(data[dsn_key], str):
                            hybrid_consistent = False
                            hybrid_issues.append(f"{role}:{dsn_key}:missing")
                            hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                        else:
                            issue = _check_local_dsn(
                                data[dsn_key], exp_user, merged.get(exp_pw_key)
                            )
                            if issue is not None:
                                hybrid_consistent = False
                                hybrid_issues.append(f"{role}:{dsn_key}:{issue}")
                                hybrid_status = _escalate_hybrid_status(hybrid_status, issue)

    status: str | None = None
    reason: str | None = None
    if hybrid_status == "TARGET_MISMATCH":
        status, reason = "TARGET_MISMATCH", "HYBRID_LOCAL_DSN_TARGET_MISMATCH"
    elif missing or empty:
        status, reason = "UPGRADE_REQUIRED", "MISSING_OR_EMPTY_PASSWORD_FIELDS"
    elif invalid or duplicate_roles:
        status, reason = "UPGRADE_REQUIRED", "INVALID_OR_DUPLICATE_PASSWORDS"
    elif hybrid_status is not None:
        status = hybrid_status
        reason = (
            "HYBRID_ROLE_JSON_PASSWORD_MISMATCH"
            if hybrid_status == "CREDENTIAL_MISMATCH"
            else "HYBRID_ROLE_JSON_INCOMPLETE"
        )

    return ConfigInspection(
        ok=status is None,
        status=status,
        reason=reason,
        env_values=merged,
        missing_keys=tuple(missing),
        empty_keys=tuple(empty),
        invalid_keys=tuple(invalid),
        duplicate_role_passwords=duplicate_roles,
        hybrid_roles_consistent=hybrid_consistent,
        hybrid_role_issues=tuple(hybrid_issues),
        hybrid_role_dir=hybrid_role_dir,
    )


def _escalate_hybrid_status(current: str | None, issue: str) -> str:
    if issue in {"external_target", "forbidden_query_or_fragment", "invalid_scheme"}:
        return "TARGET_MISMATCH"
    if current == "TARGET_MISMATCH":
        return "TARGET_MISMATCH"
    if issue == "password_mismatch":
        return "CREDENTIAL_MISMATCH"
    return current or "UPGRADE_REQUIRED"


@dataclass
class ComposeInspection:
    ok: bool
    status: str | None
    reason: str | None
    project_name: str
    expected_volume: str | None
    compose_env_matches_dotenv: bool
    enrollment_mounts_declared: bool
    db_bindings_verified: bool
    expected_pgdata: str | None = DATA_MOUNT_DESTINATION


def inspect_compose(
    *,
    profile: str,
    project_dir: Path,
    project_name: str,
    env_files: tuple[Path, ...],
    compose_files: tuple[Path, ...],
    compose_profiles: tuple[str, ...],
    dotenv: Mapping[str, str],
    explicit_volume_name: str | None,
    hybrid_role_dir: Path | None,
    timeout: float,
) -> ComposeInspection:
    """Render effective Compose config privately in memory and verify local Postgres contract."""
    cmd = ["docker", "compose", "--project-name", project_name]
    for env_file in env_files:
        cmd += ["--env-file", str(env_file)]
    for comp_profile in compose_profiles:
        cmd += ["--profile", comp_profile]
    for compose_file in compose_files:
        cmd += ["-f", str(compose_file)]
    cmd += ["config", "--format", "json"]

    result = _run_subprocess(cmd, timeout=timeout, cwd=project_dir)
    if result.timed_out:
        return ComposeInspection(
            False, "UNVERIFIED", "COMPOSE_CONFIG_TIMEOUT", project_name, None, False, False, False
        )
    if result.returncode != 0:
        return ComposeInspection(
            False,
            "UPGRADE_REQUIRED",
            "COMPOSE_CONFIG_INVALID",
            project_name,
            None,
            False,
            False,
            False,
        )
    try:
        rendered = json.loads(result.stdout)
    except ValueError:
        return ComposeInspection(
            False,
            "UNVERIFIED",
            "COMPOSE_CONFIG_UNPARSEABLE",
            project_name,
            None,
            False,
            False,
            False,
        )

    services = rendered.get("services")
    if not isinstance(services, dict) or "postgres" not in services:
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "NO_LOCAL_POSTGRES_SERVICE",
            project_name,
            None,
            False,
            False,
            False,
        )

    pg_service = services["postgres"]
    pg_env = pg_service.get("environment") or {}
    if pg_env.get("POSTGRES_DB") != BOOTSTRAP_DB or pg_env.get("POSTGRES_USER") != BOOTSTRAP_USER:
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "UNEXPECTED_POSTGRES_IDENTITY",
            project_name,
            None,
            False,
            False,
            False,
        )
    raw_compose_pgdata = pg_env.get("PGDATA") if "PGDATA" in pg_env else None
    expected_pgdata = _normalize_pgdata(raw_compose_pgdata, default_if_absent=True)
    if expected_pgdata is None:
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "UNSUPPORTED_PGDATA_PATH",
            project_name,
            None,
            False,
            False,
            False,
            None,
        )

    env_matches = pg_env.get("POSTGRES_PASSWORD") == dotenv.get(BOOTSTRAP_PASSWORD_KEY) and all(
        pg_env.get(pw_key) == dotenv.get(pw_key) for pw_key in POSTGRES_ROLE_PASSWORDS
    )

    volumes = pg_service.get("volumes") or []
    mount_targets = {
        entry.get("target") for entry in volumes if isinstance(entry, dict) and entry.get("target")
    }
    enrollment_mounts = ENROLL_SCRIPT_DEST in mount_targets and ENROLL_SQL_DEST in mount_targets

    # Always derive the effective Compose data volume; explicit_volume_name is an assertion.
    data_mounts = [
        entry
        for entry in volumes
        if isinstance(entry, dict) and entry.get("target") == DATA_MOUNT_DESTINATION
    ]
    if len(data_mounts) != 1 or data_mounts[0].get("type") != "volume":
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "UNVERIFIABLE_DATA_VOLUME_CONTRACT",
            project_name,
            None,
            env_matches,
            enrollment_mounts,
            False,
        )
    vol_key = data_mounts[0].get("source")
    top_volumes = rendered.get("volumes") or {}
    vol_spec = top_volumes.get(vol_key) if isinstance(top_volumes, dict) else None
    compose_volume: str | None = None
    if isinstance(vol_spec, dict) and isinstance(vol_spec.get("name"), str) and vol_spec["name"]:
        compose_volume = vol_spec["name"]
    elif isinstance(vol_key, str) and vol_key:
        compose_volume = f"{project_name}_{vol_key}"
    if not compose_volume:
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "UNVERIFIABLE_DATA_VOLUME_CONTRACT",
            project_name,
            None,
            env_matches,
            enrollment_mounts,
            False,
        )
    if explicit_volume_name is not None and compose_volume != explicit_volume_name:
        return ComposeInspection(
            False,
            "TARGET_MISMATCH",
            "EXPLICIT_VOLUME_MISMATCH_COMPOSE",
            project_name,
            compose_volume,
            env_matches,
            enrollment_mounts,
            False,
        )

    # Verify effective Compose DB configuration & Hybrid private role secret mounts.
    binding_status, binding_reason = _verify_compose_db_bindings(
        profile=profile,
        rendered=rendered,
        dotenv=dotenv,
        hybrid_role_dir=hybrid_role_dir,
    )
    if binding_status is not None:
        return ComposeInspection(
            False,
            binding_status,
            binding_reason,
            project_name,
            compose_volume,
            env_matches,
            enrollment_mounts,
            False,
        )

    return ComposeInspection(
        ok=True,
        status=None,
        reason=None,
        project_name=project_name,
        expected_volume=compose_volume,
        compose_env_matches_dotenv=env_matches,
        enrollment_mounts_declared=enrollment_mounts,
        db_bindings_verified=True,
        expected_pgdata=expected_pgdata,
    )


def _verify_compose_db_bindings(
    *,
    profile: str,
    rendered: Mapping[str, Any],
    dotenv: Mapping[str, str],
    hybrid_role_dir: Path | None,
) -> tuple[str | None, str | None]:
    services = rendered.get("services") or {}
    if profile == "compose":
        for svc_name in ROLES:
            svc = services.get(svc_name)
            if not isinstance(svc, dict):
                continue
            svc_env = svc.get("environment") or {}
            checks: list[tuple[str, str, str]] = []
            if "ML_DATABASE_URL" in REQUIRED.get(svc_name, ()):
                if svc_name == "migrate":
                    checks.append(("ML_DATABASE_URL", "ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD"))
                else:
                    checks.append(("ML_DATABASE_URL", "ml_db_runtime", "ML_DB_RUNTIME_PASSWORD"))
            scoped = HYBRID_ROLE_EXPECTED_LOGIN.get(svc_name)
            if scoped is not None and scoped[0] != "ML_DATABASE_URL":
                checks.append(scoped)
            for env_key, exp_user, pw_key in checks:
                dsn = svc_env.get(env_key)
                if not isinstance(dsn, str):
                    return "TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT"
                issue = _check_local_dsn(dsn, exp_user, dotenv.get(pw_key))
                if issue is not None:
                    if issue == "password_mismatch":
                        return "CREDENTIAL_MISMATCH", "COMPOSE_DB_PASSWORD_DRIFT"
                    return "TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT"
        return None, None

    # Hybrid profile: verify secrets map directly to inspected ML_DEPLOYMENT_CONFIG_DIR/<role>.json
    if hybrid_role_dir is None:
        return "UPGRADE_REQUIRED", "HYBRID_ROLE_DIR_MISSING"
    top_secrets = rendered.get("secrets")
    if not isinstance(top_secrets, dict):
        return "UNVERIFIED", "UNSUPPORTED_HYBRID_SECRET_MOUNT"
    resolved_dir = hybrid_role_dir.resolve()
    for svc_name, secret_name in HYBRID_SERVICE_SECRETS.items():
        svc = services.get(svc_name)
        if not isinstance(svc, dict):
            continue
        sec_def = top_secrets.get(secret_name)
        if not isinstance(sec_def, dict) or not isinstance(sec_def.get("file"), str):
            return "UNVERIFIED", "UNSUPPORTED_HYBRID_SECRET_MOUNT"
        expected_file = (resolved_dir / f"{svc_name}.json").resolve()
        try:
            actual_file = Path(sec_def["file"]).resolve()
        except OSError:
            return "UNVERIFIED", "UNSUPPORTED_HYBRID_SECRET_MOUNT"
        if actual_file != expected_file:
            return "TARGET_MISMATCH", "HYBRID_SECRET_MOUNT_MISMATCH"
        svc_secrets = svc.get("secrets") or []
        mounted = any(
            isinstance(item, dict)
            and item.get("source") == secret_name
            and item.get("target") == "runtime.json"
            for item in svc_secrets
        )
        if not mounted:
            return "TARGET_MISMATCH", "HYBRID_SECRET_MOUNT_MISMATCH"
    return None, None


@dataclass
class DockerTargetInspection:
    docker_context: str | None
    target_verified: bool
    status: str | None
    reason: str | None
    volume_state: str  # PRESENT | ABSENT_CONFIRMED | UNKNOWN
    existing_volume: bool | None
    container_id: str | None
    container_running: bool
    actual_volume: str | None
    container_env_matches: bool | None
    container_missing_env_keys: tuple[str, ...]
    container_mismatched_env_keys: tuple[str, ...]
    enrollment_mounts_present: bool | None
    container_pgdata: str | None = None


def _inspect_named_volume(
    *,
    expected_volume: str,
    project_name: str,
    timeout: float,
) -> tuple[str, str | None, str | None]:
    """Return (volume_state, failure_status, failure_reason) with fail-closed 3-state semantics."""
    list_res = _run_subprocess(
        [
            "docker",
            "volume",
            "ls",
            "--filter",
            f"name=^{expected_volume}$",
            "--format",
            "{{.Name}}",
        ],
        timeout=timeout,
    )
    if list_res.timed_out:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_INSPECT_TIMEOUT"
    if list_res.returncode != 0:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_LIST_FAILED"

    names = {line.strip() for line in list_res.stdout.splitlines() if line.strip()}
    if expected_volume not in names:
        return "ABSENT_CONFIRMED", None, None

    insp_res = _run_subprocess(["docker", "volume", "inspect", expected_volume], timeout=timeout)
    if insp_res.timed_out:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_INSPECT_TIMEOUT"
    if insp_res.returncode != 0:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_INSPECT_FAILED"
    try:
        parsed = json.loads(insp_res.stdout)
        if not isinstance(parsed, list) or len(parsed) != 1 or not isinstance(parsed[0], dict):
            raise ValueError
        vol_info = parsed[0]
    except ValueError:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_INSPECT_MALFORMED"

    if vol_info.get("Name") != expected_volume:
        return "UNKNOWN", "UNVERIFIED", "DOCKER_VOLUME_INSPECT_MALFORMED"

    labels = vol_info.get("Labels") or {}
    if isinstance(labels, dict):
        vol_project = labels.get("com.docker.compose.project")
        if vol_project is not None and vol_project != project_name:
            return "PRESENT", "TARGET_MISMATCH", "VOLUME_OWNERSHIP_MISMATCH"
    return "PRESENT", None, None


def inspect_docker_target(
    *,
    project_name: str,
    expected_volume: str,
    dotenv: Mapping[str, str],
    timeout: float,
    expected_pgdata: str = DATA_MOUNT_DESTINATION,
    verified_docker_context: str | None = None,
) -> DockerTargetInspection:
    """Verify local Docker endpoint, Compose project/service container, data mount, and volume."""
    if verified_docker_context is not None:
        docker_context: str | None = verified_docker_context
    else:
        endpoint_ok, docker_context, endpoint_reason = verify_local_docker_endpoint(timeout)
        if not endpoint_ok:
            return DockerTargetInspection(
                docker_context,
                False,
                "UNVERIFIED",
                endpoint_reason or "DOCKER_UNAVAILABLE",
                "UNKNOWN",
                None,
                None,
                False,
                None,
                None,
                (),
                (),
                None,
            )

    volume_state, vol_fail_status, vol_fail_reason = _inspect_named_volume(
        expected_volume=expected_volume, project_name=project_name, timeout=timeout
    )
    existing_volume: bool | None = (
        True
        if volume_state == "PRESENT"
        else (False if volume_state == "ABSENT_CONFIRMED" else None)
    )
    if vol_fail_status is not None:
        return DockerTargetInspection(
            docker_context,
            False,
            vol_fail_status,
            vol_fail_reason,
            volume_state,
            existing_volume,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )

    ps_res = _run_subprocess(
        [
            "docker",
            "ps",
            "-a",
            "--filter",
            f"label=com.docker.compose.project={project_name}",
            "--filter",
            "label=com.docker.compose.service=postgres",
            "--format",
            "{{.ID}}",
        ],
        timeout=timeout,
    )
    if ps_res.timed_out or ps_res.returncode != 0:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_PS_FAILED",
            volume_state,
            existing_volume,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    container_ids = [line.strip() for line in ps_res.stdout.splitlines() if line.strip()]
    if len(container_ids) > 1:
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "MULTIPLE_POSTGRES_CONTAINERS",
            volume_state,
            existing_volume,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    if len(container_ids) == 0:
        if volume_state == "PRESENT":
            return DockerTargetInspection(
                docker_context,
                True,
                "UNVERIFIED",
                "EXISTING_VOLUME_NO_CONTAINER",
                volume_state,
                True,
                None,
                False,
                expected_volume,
                None,
                (),
                (),
                None,
            )
        if volume_state == "ABSENT_CONFIRMED":
            return DockerTargetInspection(
                docker_context,
                True,
                "FRESH_INSTALL",
                "NO_CONTAINER_AND_NO_VOLUME",
                volume_state,
                False,
                None,
                False,
                None,
                None,
                (),
                (),
                None,
            )
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "VOLUME_STATE_UNKNOWN",
            volume_state,
            None,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )

    container_id = container_ids[0]
    insp_res = _run_subprocess(["docker", "inspect", container_id], timeout=timeout)
    if insp_res.timed_out or insp_res.returncode != 0:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_INSPECT_FAILED",
            volume_state,
            existing_volume,
            container_id,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    try:
        parsed = json.loads(insp_res.stdout)
        if not isinstance(parsed, list) or len(parsed) != 1 or not isinstance(parsed[0], dict):
            raise ValueError
        info = parsed[0]
    except ValueError:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_INSPECT_UNPARSEABLE",
            volume_state,
            existing_volume,
            container_id,
            False,
            None,
            None,
            (),
            (),
            None,
        )

    labels = (info.get("Config") or {}).get("Labels") or {}
    if (
        labels.get("com.docker.compose.project") != project_name
        or labels.get("com.docker.compose.service") != "postgres"
    ):
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "CONTAINER_LABEL_MISMATCH",
            volume_state,
            existing_volume,
            container_id,
            False,
            None,
            None,
            (),
            (),
            None,
        )

    mounts = info.get("Mounts") or []
    data_mounts = [
        m for m in mounts if isinstance(m, dict) and m.get("Destination") == DATA_MOUNT_DESTINATION
    ]
    if len(data_mounts) != 1:
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "DATA_MOUNT_MISSING",
            volume_state,
            existing_volume,
            container_id,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    data_mount = data_mounts[0]
    mount_type = data_mount.get("Type")
    actual_volume = data_mount.get("Name") if mount_type == "volume" else None
    if mount_type != "volume" or actual_volume != expected_volume:
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "DATA_VOLUME_MISMATCH",
            volume_state,
            True,
            container_id,
            False,
            actual_volume,
            None,
            (),
            (),
            None,
        )

    mount_destinations = {m.get("Destination") for m in mounts if isinstance(m, dict)}
    enrollment_mounts = (
        ENROLL_SCRIPT_DEST in mount_destinations and ENROLL_SQL_DEST in mount_destinations
    )

    raw_env = (info.get("Config") or {}).get("Env") or []
    container_env: dict[str, str] = {}
    for item in raw_env:
        if isinstance(item, str) and "=" in item:
            k, v = item.split("=", 1)
            container_env[k] = v

    if "PGDATA" not in container_env:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "CONTAINER_PGDATA_UNAVAILABLE",
            volume_state,
            True,
            container_id,
            bool((info.get("State") or {}).get("Running")),
            actual_volume,
            None,
            (),
            (),
            enrollment_mounts,
            None,
        )
    container_pgdata = _normalize_pgdata(container_env.get("PGDATA"), default_if_absent=False)
    if container_pgdata is None:
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "UNSUPPORTED_PGDATA_PATH",
            volume_state,
            True,
            container_id,
            bool((info.get("State") or {}).get("Running")),
            actual_volume,
            None,
            (),
            (),
            enrollment_mounts,
            None,
        )
    if container_pgdata != expected_pgdata:
        return DockerTargetInspection(
            docker_context,
            False,
            "TARGET_MISMATCH",
            "PGDATA_MISMATCH",
            volume_state,
            True,
            container_id,
            bool((info.get("State") or {}).get("Running")),
            actual_volume,
            None,
            (),
            (),
            enrollment_mounts,
            container_pgdata,
        )

    missing_env: list[str] = []
    mismatched_env: list[str] = []
    expected_container_env: dict[str, str | None] = {
        "POSTGRES_DB": BOOTSTRAP_DB,
        "POSTGRES_USER": BOOTSTRAP_USER,
        "POSTGRES_PASSWORD": dotenv.get(BOOTSTRAP_PASSWORD_KEY),
        **{key: dotenv.get(key) for key in POSTGRES_ROLE_PASSWORDS},
    }
    for key, expected_value in expected_container_env.items():
        if key not in container_env or container_env[key] == "":
            missing_env.append(key)
        elif expected_value is not None and container_env[key] != expected_value:
            mismatched_env.append(key)

    running = bool((info.get("State") or {}).get("Running"))
    if not running:
        return DockerTargetInspection(
            docker_context,
            True,
            "UNVERIFIED",
            "POSTGRES_CONTAINER_STOPPED",
            volume_state,
            True,
            container_id,
            False,
            actual_volume,
            not missing_env and not mismatched_env,
            tuple(missing_env),
            tuple(mismatched_env),
            enrollment_mounts,
            container_pgdata,
        )

    return DockerTargetInspection(
        docker_context,
        True,
        None,
        None,
        volume_state,
        True,
        container_id,
        True,
        actual_volume,
        not missing_env and not mismatched_env,
        tuple(missing_env),
        tuple(mismatched_env),
        enrollment_mounts,
        container_pgdata,
    )


def _psql_tcp_query(
    container_id: str,
    *,
    role: str,
    password: str,
    sql: str,
    timeout: float,
) -> CommandResult:
    """Execute a bounded read-only SCRAM-SHA-256 TCP psql query via container non-loopback IP."""
    connect_timeout = max(2, min(int(timeout), 15))
    stmt_timeout_ms = max(1000, min(int(timeout * 1000), 15000))
    # PGREQUIREAUTH=scram-sha-256 guarantees libpq rejects trust/unauthenticated connections.
    script = (
        "IFS= read -r PGPASSWORD\n"
        "export PGPASSWORD\n"
        "export PGREQUIREAUTH=scram-sha-256\n"
        f"export PGCONNECT_TIMEOUT={connect_timeout}\n"
        "export PGOPTIONS='-c default_transaction_read_only=on "
        f"-c statement_timeout={stmt_timeout_ms}'\n"
        "PG_HOST=$(hostname -i | awk '{for (i=1;i<=NF;i++) "
        'if ($i !~ /^127\\./ && $i != "::1") {print $i; exit}}\')\n'
        'if [ -z "$PG_HOST" ]; then echo "non-loopback host unavailable" >&2; exit 1; fi\n'
        'exec psql -X -w -h "$PG_HOST" -p 5432 -U "$1" -d "$2" '
        '-v ON_ERROR_STOP=1 -AtF "|" -c "$3"\n'
    )
    return _run_subprocess(
        [
            "docker",
            "exec",
            "-i",
            "--user",
            "postgres",
            container_id,
            "sh",
            "-eu",
            "-c",
            script,
            "_",
            role,
            BOOTSTRAP_DB,
            sql,
        ],
        timeout=timeout + 2.0,
        stdin_text=password + "\n",
    )


def _classify_psql_error(result: CommandResult) -> str:
    if result.timed_out:
        return "TIMEOUT"
    stderr = result.stderr.lower()
    if (
        "authentication method requirement" in stderr
        or "require_auth" in stderr
        or "unrecognized configuration parameter" in stderr
    ):
        return "AUTH_METHOD_UNVERIFIED"
    if "password authentication failed" in stderr or "no password supplied" in stderr:
        return "AUTH_FAILED"
    if "permission denied" in stderr:
        return "PERMISSION_DENIED"
    if (
        "could not connect" in stderr
        or "connection refused" in stderr
        or "is the server running" in stderr
        or "non-loopback host unavailable" in stderr
        or "statement timeout" in stderr
        or "canceling statement due to statement timeout" in stderr
    ):
        return "UNAVAILABLE"
    return "SQL_ERROR"


def inspect_postgres(
    *,
    container_id: str,
    dotenv: Mapping[str, str],
    alembic_head: str,
    known_revisions: frozenset[str],
    timeout: float,
    expected_pgdata: str = DATA_MOUNT_DESTINATION,
    query_fn: Callable[..., CommandResult] = _psql_tcp_query,
) -> dict[str, Any]:
    """Run read-only SCRAM TCP bootstrap, 7-role, ownership, migration, and grant checks."""
    bootstrap_pw = dotenv.get(BOOTSTRAP_PASSWORD_KEY)
    if not bootstrap_pw:
        return {
            "bootstrap_authentication": "MISSING_CONFIG",
            "auth_mechanism": "UNVERIFIED",
            "status": "UPGRADE_REQUIRED",
            "reason": "BOOTSTRAP_PASSWORD_MISSING",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    # 1. Bootstrap SCRAM-SHA-256 TCP authentication
    boot = query_fn(
        container_id,
        role=BOOTSTRAP_USER,
        password=bootstrap_pw,
        sql="SELECT current_database(), current_user;",
        timeout=timeout,
    )
    if boot.returncode != 0:
        err = _classify_psql_error(boot)
        if err == "AUTH_METHOD_UNVERIFIED":
            return {
                "bootstrap_authentication": "AUTH_METHOD_UNVERIFIED",
                "auth_mechanism": "UNVERIFIED",
                "status": "UNVERIFIED",
                "reason": "AUTH_METHOD_NOT_SCRAM",
                "roles": {},
                "ownership": {},
                "migration": {},
                "privileges": {},
            }
        if err == "AUTH_FAILED":
            return {
                "bootstrap_authentication": "FAIL",
                "auth_mechanism": "scram-sha-256",
                "status": "CREDENTIAL_MISMATCH",
                "reason": "BOOTSTRAP_AUTH_FAILED",
                "roles": {},
                "ownership": {},
                "migration": {},
                "privileges": {},
            }
        return {
            "bootstrap_authentication": "UNAVAILABLE",
            "auth_mechanism": "UNVERIFIED",
            "status": "UNVERIFIED",
            "reason": "POSTGRES_UNAVAILABLE",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    # 1b. Verify live PostgreSQL data_directory matches Compose & container PGDATA inside volume
    dd_res = query_fn(
        container_id,
        role=BOOTSTRAP_USER,
        password=bootstrap_pw,
        sql="SHOW data_directory;",
        timeout=timeout,
    )
    if dd_res.returncode != 0 or dd_res.timed_out:
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": None,
            "status": "UNVERIFIED",
            "reason": "DATA_DIRECTORY_UNAVAILABLE",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }
    dd_lines = [line.strip() for line in dd_res.stdout.splitlines() if line.strip()]
    if len(dd_lines) != 1:
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": None,
            "status": "UNVERIFIED",
            "reason": "DATA_DIRECTORY_UNAVAILABLE",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }
    raw_actual_dd = dd_lines[0]
    actual_data_directory = _normalize_pgdata(raw_actual_dd, default_if_absent=False)
    if actual_data_directory is None:
        if raw_actual_dd.startswith("/"):
            return {
                "bootstrap_authentication": "PASS",
                "auth_mechanism": "scram-sha-256",
                "actual_data_directory": raw_actual_dd,
                "status": "TARGET_MISMATCH",
                "reason": "DATA_DIRECTORY_MISMATCH",
                "roles": {},
                "ownership": {},
                "migration": {},
                "privileges": {},
            }
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": None,
            "status": "UNVERIFIED",
            "reason": "DATA_DIRECTORY_UNAVAILABLE",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }
    if actual_data_directory != expected_pgdata:
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": actual_data_directory,
            "status": "TARGET_MISMATCH",
            "reason": "DATA_DIRECTORY_MISMATCH",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    # 2. Inventory seven fixed roles & safety attributes (never reading rolpassword / pg_authid)
    role_list_sql = ",".join(f"'{name}'" for name in LOCAL_ROLE_NAMES)
    roles_res = query_fn(
        container_id,
        role=BOOTSTRAP_USER,
        password=bootstrap_pw,
        sql=(
            "SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb, "
            "r.rolreplication, r.rolbypassrls, r.rolinherit, "
            "(SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) "
            f"FROM pg_catalog.pg_roles r WHERE r.rolname IN ({role_list_sql}) "
            "ORDER BY r.rolname;"
        ),
        timeout=timeout,
    )
    if roles_res.returncode != 0:
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": actual_data_directory,
            "status": "UNVERIFIED",
            "reason": "ROLE_CATALOG_QUERY_FAILED",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    catalog_roles: dict[str, dict[str, Any]] = {}
    for line in roles_res.stdout.splitlines():
        parts = line.strip().split("|")
        if len(parts) != 9:
            continue
        name, canlogin, is_super, createrole, createdb, repl, bypassrls, inherit, members = parts
        catalog_roles[name] = {
            "canlogin": canlogin == "t",
            "super": is_super == "t",
            "createrole": createrole == "t",
            "createdb": createdb == "t",
            "replication": repl == "t",
            "bypassrls": bypassrls == "t",
            "inherit": inherit == "t",
            "memberships": int(members),
        }

    role_statuses: dict[str, str] = {}
    unsafe_roles: list[str] = []
    missing_roles: list[str] = []
    auth_failed_roles: list[str] = []
    auth_method_unverified_roles: list[str] = []
    config_missing_roles: list[str] = []

    for role_name, pw_key in LOCAL_ROLE_PASSWORDS:
        info = catalog_roles.get(role_name)
        if info is None:
            role_statuses[role_name] = "MISSING"
            missing_roles.append(role_name)
            continue
        is_safe = (
            info["canlogin"]
            and not info["super"]
            and not info["createrole"]
            and not info["createdb"]
            and not info["replication"]
            and not info["bypassrls"]
            and not info["inherit"]
            and info["memberships"] == 0
        )
        if not is_safe:
            role_statuses[role_name] = "UNSAFE_ATTRIBUTES"
            unsafe_roles.append(role_name)
            continue
        role_pw = dotenv.get(pw_key)
        if not role_pw:
            role_statuses[role_name] = "CONFIG_MISSING"
            config_missing_roles.append(role_name)
            continue
        probe = query_fn(
            container_id,
            role=role_name,
            password=role_pw,
            sql="SELECT 1;",
            timeout=timeout,
        )
        if probe.returncode == 0:
            role_statuses[role_name] = "OK"
        else:
            err = _classify_psql_error(probe)
            if err == "AUTH_METHOD_UNVERIFIED":
                role_statuses[role_name] = "AUTH_METHOD_UNVERIFIED"
                auth_method_unverified_roles.append(role_name)
            elif err == "AUTH_FAILED":
                role_statuses[role_name] = "AUTH_FAILED"
                auth_failed_roles.append(role_name)
            else:
                role_statuses[role_name] = "UNAVAILABLE"

    # 3. Ownership and kind inspection on known migration-managed objects
    pub_list = ",".join(f"'{name}'" for name in sorted(KNOWN_PUBLIC_TABLES))
    id_list = ",".join(f"'{name}'" for name in sorted(KNOWN_IDENTITY_TABLES | KNOWN_IDENTITY_VIEWS))
    owner_res = query_fn(
        container_id,
        role=BOOTSTRAP_USER,
        password=bootstrap_pw,
        sql=(
            "SELECT 'schema', nspname, 'n', pg_get_userbyid(nspowner) "
            "FROM pg_catalog.pg_namespace WHERE nspname = 'identity' "
            "UNION ALL "
            "SELECT n.nspname, c.relname, c.relkind::text, pg_get_userbyid(c.relowner) "
            "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
            f"WHERE (n.nspname = 'public' AND c.relname IN ({pub_list})) "
            f"OR (n.nspname = 'identity' AND c.relname IN ({id_list})) "
            "ORDER BY 1, 2;"
        ),
        timeout=timeout,
    )
    if owner_res.returncode != 0:
        return {
            "bootstrap_authentication": "PASS",
            "auth_mechanism": "scram-sha-256",
            "actual_data_directory": actual_data_directory,
            "status": "UNVERIFIED",
            "reason": "OWNERSHIP_QUERY_FAILED",
            "roles": role_statuses,
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    bootstrap_owned: list[str] = []
    migrator_owned: list[str] = []
    unexpected_objects: list[str] = []
    present_objects: set[str] = set()
    has_alembic_version = False
    for line in owner_res.stdout.splitlines():
        parts = line.strip().split("|")
        if len(parts) != 4:
            continue
        schema_name, obj_name, kind, owner = parts
        fq_name = f"{schema_name}.{obj_name}"
        if schema_name == "schema" and obj_name == "identity":
            present_objects.add("schema:identity")
            if owner == BOOTSTRAP_USER:
                bootstrap_owned.append("schema:identity")
            elif owner == "ml_db_migrator":
                migrator_owned.append("schema:identity")
            else:
                unexpected_objects.append("schema:identity")
            continue
        present_objects.add(fq_name)
        if schema_name == "public" and obj_name == "alembic_version":
            has_alembic_version = True
        expected_kind = (
            "v" if (schema_name == "identity" and obj_name in KNOWN_IDENTITY_VIEWS) else "r"
        )
        if kind != expected_kind or owner not in {BOOTSTRAP_USER, "ml_db_migrator"}:
            unexpected_objects.append(fq_name)
        elif owner == BOOTSTRAP_USER:
            bootstrap_owned.append(fq_name)
        else:
            migrator_owned.append(fq_name)

    # 4. Alembic revision state
    migration_state = "MISSING"
    current_revision: str | None = None
    if has_alembic_version:
        rev_res = query_fn(
            container_id,
            role=BOOTSTRAP_USER,
            password=bootstrap_pw,
            sql="SELECT version_num FROM public.alembic_version;",
            timeout=timeout,
        )
        if rev_res.returncode != 0:
            migration_state = "UNVERIFIED"
        else:
            revs = [line.strip() for line in rev_res.stdout.splitlines() if line.strip()]
            if len(revs) == 0:
                migration_state = "MISSING"
            elif len(revs) > 1:
                migration_state = "MULTIPLE_REVISIONS"
            else:
                current_revision = revs[0]
                if current_revision == alembic_head:
                    migration_state = "HEAD"
                elif current_revision in known_revisions:
                    migration_state = "OLDER_COMPATIBLE"
                else:
                    migration_state = "UNKNOWN"

    missing_head_objects: list[str] = []
    if migration_state == "HEAD":
        missing_head_objects = sorted(ALL_REQUIRED_HEAD_OBJECTS - present_objects)

    ownership_report = {
        "migrator_owned_count": len(migrator_owned),
        "bootstrap_owned_count": len(bootstrap_owned),
        "unexpected_objects": unexpected_objects,
        "missing_objects": missing_head_objects,
    }
    migration_report = {
        "state": migration_state,
        "current_revision": current_revision,
        "required_head": alembic_head,
    }

    # 5. Scoped runtime privilege checks (when all 7 roles OK, HEAD applied, and objects complete)
    privileges_report: dict[str, Any] = {}
    privileges_missing = False
    privileges_unsafe = False
    privileges_unverified = False
    if (
        all(status == "OK" for status in role_statuses.values())
        and migration_state == "HEAD"
        and not missing_head_objects
    ):
        priv = _check_runtime_privileges(container_id, dotenv, timeout, query_fn)
        privileges_report = priv["report"]
        privileges_missing = priv["missing"]
        privileges_unsafe = priv["unsafe"]
        privileges_unverified = priv["unverified"]

    # 6. Deterministic fail-closed disposition precedence
    status: str
    reason: str
    if unsafe_roles:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "UNSAFE_ROLE_ATTRIBUTES_OR_MEMBERSHIP"
    elif unexpected_objects:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "UNEXPECTED_OBJECT_OWNERSHIP_OR_KIND"
    elif migration_state in {"UNKNOWN", "MULTIPLE_REVISIONS"}:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", f"MIGRATION_{migration_state}"
    elif missing_head_objects:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "MISSING_REQUIRED_MIGRATION_OBJECTS"
    elif auth_method_unverified_roles:
        status, reason = "UNVERIFIED", "AUTH_METHOD_NOT_SCRAM"
    elif privileges_unsafe:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "OVERPRIVILEGED_RUNTIME_ROLE"
    elif auth_failed_roles:
        status, reason = "CREDENTIAL_MISMATCH", "ROLE_AUTH_FAILED"
    elif config_missing_roles:
        status, reason = "UPGRADE_REQUIRED", "ROLE_PASSWORD_MISSING_IN_CONFIG"
    elif (
        any(v == "UNAVAILABLE" for v in role_statuses.values())
        or migration_state == "UNVERIFIED"
        or privileges_unverified
    ):
        status = "UNVERIFIED"
        reason = (
            "PRIVILEGE_QUERY_UNAVAILABLE" if privileges_unverified else "POSTGRES_QUERY_UNAVAILABLE"
        )
    elif missing_roles or bootstrap_owned:
        status = "ENROLLMENT_REQUIRED"
        reason = "MISSING_ROLES" if missing_roles else "BOOTSTRAP_OWNED_MIGRATION_OBJECTS"
    elif migration_state in {"MISSING", "OLDER_COMPATIBLE"} or privileges_missing:
        status = "MIGRATION_REQUIRED"
        reason = (
            "GRANTS_INCOMPLETE" if migration_state == "HEAD" else f"MIGRATION_{migration_state}"
        )
    else:
        status, reason = "READY", "ALL_CHECKS_PASSED"

    return {
        "bootstrap_authentication": "PASS",
        "auth_mechanism": "UNVERIFIED" if auth_method_unverified_roles else "scram-sha-256",
        "actual_data_directory": actual_data_directory,
        "status": status,
        "reason": reason,
        "roles": role_statuses,
        "ownership": ownership_report,
        "migration": migration_report,
        "privileges": privileges_report,
    }


def _build_catalog_privilege_sql() -> tuple[str, list[tuple[str, bool]]]:
    """Build one read-only catalog query checking every required & forbidden grant individually.

    Returns (sql, [(check_label, expected_bool), ...]) aligned to
    deploy/ml-compose-runtime-grants.sql and deploy/identity-grants.sql.
    """
    specs: list[tuple[str, str, bool]] = []

    def tpriv(role: str, obj: str, priv: str) -> str:
        return f"has_table_privilege('{role}', '{obj}', '{priv}')"

    def cpriv(role: str, obj: str, col: str, priv: str) -> str:
        return f"has_column_privilege('{role}', '{obj}', '{col}', '{priv}')"

    all_dml = "SELECT,INSERT,UPDATE,DELETE"
    write_dml = "INSERT,UPDATE,DELETE"

    # Schema and database grants
    specs.extend(
        [
            (
                "migrator:db_create",
                "has_database_privilege('ml_db_migrator', 'ml', 'CREATE')",
                True,
            ),
            (
                "migrator:public_create",
                "has_schema_privilege('ml_db_migrator', 'public', 'CREATE')",
                True,
            ),
            (
                "migrator:public_usage",
                "has_schema_privilege('ml_db_migrator', 'public', 'USAGE')",
                True,
            ),
            (
                "ml_db_runtime:public_usage",
                "has_schema_privilege('ml_db_runtime', 'public', 'USAGE')",
                True,
            ),
            (
                "ml_db_runtime:deny_public_create",
                "has_schema_privilege('ml_db_runtime', 'public', 'CREATE')",
                False,
            ),
            (
                "ml_db_runtime:deny_db_create",
                "has_database_privilege('ml_db_runtime', 'ml', 'CREATE')",
                False,
            ),
            (
                "ml_db_runtime:deny_identity_usage",
                "has_schema_privilege('ml_db_runtime', 'identity', 'USAGE')",
                False,
            ),
            (
                "public_role:deny_identity_usage",
                "has_schema_privilege('public', 'identity', 'USAGE')",
                False,
            ),
        ]
    )
    for id_role in (
        "ml_identity_management",
        "ml_identity_operator",
        "ml_identity_gateway",
        "ml_identity_serving",
        "ml_identity_builder",
    ):
        specs.append(
            (
                f"{id_role}:identity_usage",
                f"has_schema_privilege('{id_role}', 'identity', 'USAGE')",
                True,
            )
        )

    # All 22 ML runtime tables: individual SELECT, INSERT, UPDATE, DELETE checks
    for table in RUNTIME_ML_TABLES:
        for priv in ("SELECT", "INSERT", "UPDATE", "DELETE"):
            specs.append(
                (
                    f"ml_db_runtime:{table}:{priv.lower()}",
                    tpriv("ml_db_runtime", f"public.{table}", priv),
                    True,
                )
            )

    # Identity Management required table & column grants + forbidden boundaries
    for table in ("users", "sessions", "login_attempts"):
        for priv in ("SELECT", "INSERT"):
            specs.append(
                (
                    f"ml_identity_management:{table}:{priv.lower()}",
                    tpriv("ml_identity_management", f"identity.{table}", priv),
                    True,
                )
            )
    for table, cols in (
        ("users", ("active", "permissions")),
        ("sessions", ("revoked", "revoked_at")),
        ("login_attempts", ("count", "expires_at")),
    ):
        for col in cols:
            specs.append(
                (
                    f"ml_identity_management:{table}.{col}:update",
                    cpriv("ml_identity_management", f"identity.{table}", col, "UPDATE"),
                    True,
                )
            )
    for table in ("sessions", "login_attempts"):
        specs.append(
            (
                f"ml_identity_management:{table}:delete",
                tpriv("ml_identity_management", f"identity.{table}", "DELETE"),
                True,
            )
        )
    specs.extend(
        [
            (
                "ml_identity_management:deny_users_delete",
                tpriv("ml_identity_management", "identity.users", "DELETE"),
                False,
            ),
            (
                "ml_identity_management:deny_users_password_hash_update",
                cpriv("ml_identity_management", "identity.users", "password_hash", "UPDATE"),
                False,
            ),
            (
                "ml_identity_management:deny_users_username_update",
                cpriv("ml_identity_management", "identity.users", "username", "UPDATE"),
                False,
            ),
            (
                "ml_identity_management:deny_sessions_jti_update",
                cpriv("ml_identity_management", "identity.sessions", "jti", "UPDATE"),
                False,
            ),
            (
                "ml_identity_management:deny_ml_tenants",
                tpriv("ml_identity_management", "public.ml_tenants", all_dml),
                False,
            ),
        ]
    )

    # Identity Operator required + forbidden
    specs.extend(
        [
            (
                "ml_identity_operator:users:select",
                tpriv("ml_identity_operator", "identity.users", "SELECT"),
                True,
            ),
            (
                "ml_identity_operator:users:insert",
                tpriv("ml_identity_operator", "identity.users", "INSERT"),
                True,
            ),
            (
                "ml_identity_operator:deny_users_update_delete",
                tpriv("ml_identity_operator", "identity.users", "UPDATE,DELETE"),
                False,
            ),
            (
                "ml_identity_operator:deny_sessions",
                tpriv("ml_identity_operator", "identity.sessions", all_dml),
                False,
            ),
            (
                "ml_identity_operator:deny_login_attempts",
                tpriv("ml_identity_operator", "identity.login_attempts", all_dml),
                False,
            ),
        ]
    )

    # Gateway & Serving readers
    for role in ("ml_identity_gateway", "ml_identity_serving"):
        specs.extend(
            [
                (
                    f"{role}:v_active_sessions:select",
                    tpriv(role, "identity.v_active_sessions", "SELECT"),
                    True,
                ),
                (
                    f"{role}:deny_v_active_sessions_write",
                    tpriv(role, "identity.v_active_sessions", write_dml),
                    False,
                ),
                (
                    f"{role}:deny_users_password_hash",
                    cpriv(role, "identity.users", "password_hash", "SELECT"),
                    False,
                ),
                (f"{role}:deny_users_table", tpriv(role, "identity.users", all_dml), False),
                (
                    f"{role}:deny_v_active_actors",
                    tpriv(role, "identity.v_active_actors", "SELECT"),
                    False,
                ),
            ]
        )

    # Dataset Builder reader
    specs.extend(
        [
            (
                "ml_identity_builder:v_active_actors:select",
                tpriv("ml_identity_builder", "identity.v_active_actors", "SELECT"),
                True,
            ),
            (
                "ml_identity_builder:deny_v_active_actors_write",
                tpriv("ml_identity_builder", "identity.v_active_actors", write_dml),
                False,
            ),
            (
                "ml_identity_builder:deny_users_password_hash",
                cpriv("ml_identity_builder", "identity.users", "password_hash", "SELECT"),
                False,
            ),
            (
                "ml_identity_builder:deny_users_table",
                tpriv("ml_identity_builder", "identity.users", all_dml),
                False,
            ),
            (
                "ml_identity_builder:deny_v_active_sessions",
                tpriv("ml_identity_builder", "identity.v_active_sessions", "SELECT"),
                False,
            ),
        ]
    )

    # ML runtime forbidden Identity table access
    for obj in ("users", "sessions", "login_attempts", "v_active_sessions", "v_active_actors"):
        specs.append(
            (
                f"ml_db_runtime:deny_identity_{obj}",
                tpriv("ml_db_runtime", f"identity.{obj}", all_dml),
                False,
            )
        )

    rows = [f"('{label}', {expr})" for label, expr, _ in specs]
    sql = "SELECT label, granted FROM (VALUES " + ", ".join(rows) + ") AS checks(label, granted);"
    return sql, [(label, expected) for label, _, expected in specs]


def _check_runtime_privileges(
    container_id: str,
    dotenv: Mapping[str, str],
    timeout: float,
    query_fn: Callable[..., CommandResult],
) -> dict[str, Any]:
    """Verify real scoped read/deny probes plus exhaustive catalog privilege contracts."""
    checks: dict[str, str] = {}
    missing_required: list[str] = []
    forbidden_present: list[str] = []
    unverified_checks: list[str] = []

    def run_as(role_name: str, pw_key: str, sql: str) -> CommandResult:
        return query_fn(
            container_id,
            role=role_name,
            password=dotenv[pw_key],
            sql=sql,
            timeout=timeout,
        )

    # 1. Real scoped allowed read probes
    allowed_probes = (
        (
            "probe:ml_db_runtime:ml_select",
            "ml_db_runtime",
            "ML_DB_RUNTIME_PASSWORD",
            "SELECT 1 FROM public.ml_tenants LIMIT 1;",
        ),
        (
            "probe:ml_identity_management:users_select",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "probe:ml_identity_management:sessions_select",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM identity.sessions LIMIT 1;",
        ),
        (
            "probe:ml_identity_operator:users_select",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "probe:ml_identity_gateway:active_sessions_select",
            "ml_identity_gateway",
            "ML_IDENTITY_GATEWAY_PASSWORD",
            "SELECT 1 FROM identity.v_active_sessions LIMIT 1;",
        ),
        (
            "probe:ml_identity_serving:active_sessions_select",
            "ml_identity_serving",
            "ML_IDENTITY_SERVING_PASSWORD",
            "SELECT 1 FROM identity.v_active_sessions LIMIT 1;",
        ),
        (
            "probe:ml_identity_builder:active_actors_select",
            "ml_identity_builder",
            "ML_IDENTITY_BUILDER_PASSWORD",
            "SELECT 1 FROM identity.v_active_actors LIMIT 1;",
        ),
    )
    for label, role_name, pw_key, sql in allowed_probes:
        res = run_as(role_name, pw_key, sql)
        if res.returncode == 0:
            checks[label] = "ALLOWED_OK"
        else:
            err = _classify_psql_error(res)
            if err == "PERMISSION_DENIED":
                checks[label] = "MISSING_GRANT"
                missing_required.append(label)
            else:
                checks[label] = "UNVERIFIED"
                unverified_checks.append(label)

    # 2. Real scoped forbidden probes (timeout/unavailable -> UNVERIFIED, never false forbidden/ok)
    forbidden_probes = (
        (
            "probe:ml_db_runtime:deny_identity_users",
            "ml_db_runtime",
            "ML_DB_RUNTIME_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "probe:ml_identity_management:deny_ml_tenants",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM public.ml_tenants LIMIT 1;",
        ),
        (
            "probe:ml_identity_operator:deny_sessions",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.sessions LIMIT 1;",
        ),
        (
            "probe:ml_identity_operator:deny_login_attempts",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.login_attempts LIMIT 1;",
        ),
        (
            "probe:ml_identity_gateway:deny_users_table",
            "ml_identity_gateway",
            "ML_IDENTITY_GATEWAY_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "probe:ml_identity_serving:deny_users_table",
            "ml_identity_serving",
            "ML_IDENTITY_SERVING_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "probe:ml_identity_builder:deny_users_table",
            "ml_identity_builder",
            "ML_IDENTITY_BUILDER_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
    )
    for label, role_name, pw_key, sql in forbidden_probes:
        res = run_as(role_name, pw_key, sql)
        if res.returncode == 0:
            checks[label] = "FORBIDDEN_GRANT_PRESENT"
            forbidden_present.append(label)
        else:
            err = _classify_psql_error(res)
            if err == "PERMISSION_DENIED":
                checks[label] = "DENIED_OK"
            else:
                checks[label] = "UNVERIFIED"
                unverified_checks.append(label)

    # 3. Exhaustive catalog privilege checks (22 ML tables + Identity table/column grants)
    cat_sql, expected_items = _build_catalog_privilege_sql()
    cat_res = run_as("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD", cat_sql)
    if cat_res.returncode != 0:
        checks["catalog_contract"] = "UNVERIFIED"
        unverified_checks.append("catalog_contract")
    else:
        observed: dict[str, bool] = {}
        parse_ok = True
        for line in cat_res.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.strip().split("|")
            if len(parts) != 2 or parts[1] not in {"t", "f"}:
                parse_ok = False
                break
            observed[parts[0]] = parts[1] == "t"
        if not parse_ok or len(observed) != len(expected_items):
            checks["catalog_contract"] = "UNVERIFIED"
            unverified_checks.append("catalog_contract")
        else:
            all_cat_ok = True
            for label, expected_granted in expected_items:
                if label not in observed:
                    unverified_checks.append(label)
                    all_cat_ok = False
                    continue
                actual_granted = observed[label]
                if expected_granted and not actual_granted:
                    missing_required.append(label)
                    all_cat_ok = False
                elif not expected_granted and actual_granted:
                    forbidden_present.append(label)
                    all_cat_ok = False
            checks["catalog_contract"] = "VERIFIED_OK" if all_cat_ok else "FAILED"

    return {
        "report": {
            "checked_catalog_items": len(expected_items),
            "missing_required": missing_required,
            "forbidden_present": forbidden_present,
            "unverified_checks": unverified_checks,
            "checks": checks,
        },
        "missing": bool(missing_required),
        "unsafe": bool(forbidden_present),
        "unverified": bool(unverified_checks),
    }


def _next_action_for(status: str, reason: str) -> str:
    return {
        "READY": "NONE_READY_FOR_STARTUP",
        "FRESH_INSTALL": "FRESH_INSTALL_ALLOWED",
        "UPGRADE_REQUIRED": (
            "RECREATE_POSTGRES_PRESERVING_VOLUME_AND_REVERIFY"
            if reason == "CONTAINER_ENV_OR_MOUNTS_OUTDATED"
            else "UPDATE_CONFIGURATION_AND_REVERIFY"
        ),
        "ENROLLMENT_REQUIRED": "RUN_EXPLICIT_ENROLLMENT_THEN_MIGRATE",
        "MIGRATION_REQUIRED": "RUN_MIGRATE_SERVICE",
        "CREDENTIAL_MISMATCH": "STOP_AND_RESOLVE_CREDENTIAL_MISMATCH_DO_NOT_ROTATE",
        "UNSAFE_ROLE_CONFIGURATION": "STOP_AND_AUDIT_DATABASE_ROLES_AND_OWNERSHIP",
        "TARGET_MISMATCH": "STOP_AND_VERIFY_COMPOSE_PROJECT_AND_VOLUME",
        "UNVERIFIED": (
            "VERIFY_LOCAL_DOCKER_ENDPOINT_AND_SCRAM_AUTH"
            if reason
            in {
                "UNSUPPORTED_REMOTE_DOCKER_TARGET",
                "CONFLICTING_DOCKER_ENDPOINT_SELECTORS",
                "DOCKER_ENDPOINT_UNVERIFIED",
                "AUTH_METHOD_NOT_SCRAM",
            }
            else "START_VERIFIED_POSTGRES_ONLY_AND_REVERIFY"
        ),
    }.get(status, "STOP_AND_INVESTIGATE")


def run_preflight(
    *,
    profile: str,
    project_dir: Path,
    project_name: str | None = None,
    env_files: tuple[Path, ...] | None = None,
    compose_files: tuple[Path, ...] | None = None,
    compose_profiles: tuple[str, ...] = (),
    explicit_volume_name: str | None = None,
    timeout: float = 15.0,
    query_fn: Callable[..., CommandResult] = _psql_tcp_query,
) -> tuple[dict[str, Any], int]:
    """Execute read-only local upgrade preflight and return (sanitized_report, exit_code)."""
    if profile not in {"compose", "hybrid"}:
        unsupported = {
            "profile": profile,
            "status": "TARGET_MISMATCH",
            "reason": "UNSUPPORTED_PROFILE",
            "target_verified": False,
            "mutation_performed": False,
            "next_action": "USE_EXTERNAL_OR_KUBERNETES_DBA_PROCEDURE",
            "exit_code": STATUS_EXIT_CODES["TARGET_MISMATCH"],
        }
        return unsupported, STATUS_EXIT_CODES["TARGET_MISMATCH"]

    project_dir = project_dir.resolve()
    resolved_env_files = (
        env_files
        if env_files is not None
        else (project_dir / (".env.ml" if profile == "compose" else ".env.ml.hybrid"),)
    )
    cfg = inspect_configuration(
        profile=profile,
        project_dir=project_dir,
        env_files=resolved_env_files,
    )

    resolved_project_name = project_name
    if not resolved_project_name:
        if profile == "compose":
            resolved_project_name = "ml-system-ebm"
        else:
            resolved_project_name = cfg.env_values.get("ML_HYBRID_PROJECT") or ""

    resolved_compose_files = compose_files
    if resolved_compose_files is None:
        if profile == "compose":
            resolved_compose_files = (project_dir / "compose.ml.yaml",)
        else:
            files_list = [project_dir / "compose.ml.external-mlflow.yaml"]
            if cfg.env_values.get("ML_CATALOG_CONFIG_DIR"):
                files_list.append(project_dir / "compose.ml.catalog.yaml")
            files_list.append(project_dir / "compose.ml.hybrid.yaml")
            resolved_compose_files = tuple(files_list)

    report: dict[str, Any] = {
        "preflight": "local-postgres-upgrade",
        "executed_at_utc": datetime.now(UTC).isoformat(),
        "source_revision": _git_revision(project_dir),
        "profile": profile,
        "project_name": resolved_project_name or None,
        "docker_context": None,
        "target_verified": False,
        "volume_state": "UNKNOWN",
        "existing_volume": None,
        "expected_volume": explicit_volume_name,
        "actual_volume": None,
        "configuration": {
            "valid": cfg.ok,
            "missing_keys": list(cfg.missing_keys),
            "empty_keys": list(cfg.empty_keys),
            "invalid_keys": list(cfg.invalid_keys),
            "duplicate_role_passwords": cfg.duplicate_role_passwords,
            "hybrid_roles_consistent": cfg.hybrid_roles_consistent,
            "hybrid_role_issues": list(cfg.hybrid_role_issues),
        },
        "bootstrap_authentication": "NOT_RUN",
        "auth_mechanism": "UNVERIFIED",
        "roles": {},
        "ownership": {},
        "migration": {},
        "privileges": {},
        "mutation_performed": False,
    }

    if not resolved_project_name:
        return _finalize(report, "TARGET_MISMATCH", "PROJECT_NAME_MISSING")

    if cfg.status == "TARGET_MISMATCH":
        return _finalize(report, "TARGET_MISMATCH", cfg.reason or "TARGET_MISMATCH")

    # Always verify local Docker endpoint before running Compose or Docker inspection.
    expected_volume = explicit_volume_name
    expected_pgdata = DATA_MOUNT_DESTINATION
    verified_docker_context: str | None = None
    if cfg.ok:
        ep_ok, ep_ctx, ep_reason = verify_local_docker_endpoint(timeout)
        report["docker_context"] = ep_ctx
        if not ep_ok:
            return _finalize(report, "UNVERIFIED", ep_reason or "DOCKER_UNAVAILABLE")
        verified_docker_context = ep_ctx
        compose_info = inspect_compose(
            profile=profile,
            project_dir=project_dir,
            project_name=resolved_project_name,
            env_files=resolved_env_files,
            compose_files=resolved_compose_files,
            compose_profiles=compose_profiles,
            dotenv=cfg.env_values,
            explicit_volume_name=explicit_volume_name,
            hybrid_role_dir=cfg.hybrid_role_dir,
            timeout=timeout,
        )
        if not compose_info.ok:
            return _finalize(
                report,
                compose_info.status or "UNVERIFIED",
                compose_info.reason or "COMPOSE_CHECK_FAILED",
            )
        expected_volume = compose_info.expected_volume
        expected_pgdata = compose_info.expected_pgdata or DATA_MOUNT_DESTINATION
        report["expected_volume"] = expected_volume
        if not compose_info.compose_env_matches_dotenv:
            return _finalize(report, "TARGET_MISMATCH", "COMPOSE_ENV_DRIFT_FROM_DOTENV")
        if not compose_info.enrollment_mounts_declared:
            return _finalize(report, "UPGRADE_REQUIRED", "ENROLLMENT_MOUNTS_NOT_DECLARED")
    else:
        if expected_volume is None:
            expected_volume = f"{resolved_project_name}_app-db"
            report["expected_volume"] = expected_volume

    assert expected_volume is not None
    target = inspect_docker_target(
        project_name=resolved_project_name,
        expected_volume=expected_volume,
        dotenv=cfg.env_values,
        timeout=timeout,
        expected_pgdata=expected_pgdata,
        verified_docker_context=verified_docker_context,
    )
    report["docker_context"] = target.docker_context
    report["target_verified"] = target.target_verified
    report["volume_state"] = target.volume_state
    report["existing_volume"] = target.existing_volume
    report["actual_volume"] = target.actual_volume
    report["data_directory"] = {
        "mount_destination": DATA_MOUNT_DESTINATION,
        "compose_pgdata": expected_pgdata,
        "container_pgdata": target.container_pgdata,
        "actual_data_directory": None,
        "consistent": False,
    }
    report["container"] = {
        "present": target.container_id is not None,
        "running": target.container_running,
        "env_matches_dotenv": target.container_env_matches,
        "missing_env_keys": list(target.container_missing_env_keys),
        "mismatched_env_keys": list(target.container_mismatched_env_keys),
        "enrollment_mounts_present": target.enrollment_mounts_present,
    }

    if target.status == "TARGET_MISMATCH":
        return _finalize(report, "TARGET_MISMATCH", target.reason or "TARGET_MISMATCH")

    if not cfg.ok:
        return _finalize(report, cfg.status or "UPGRADE_REQUIRED", cfg.reason or "CONFIG_INVALID")

    if target.status == "FRESH_INSTALL":
        return _finalize(report, "FRESH_INSTALL", target.reason or "FRESH_INSTALL")
    if target.status == "UNVERIFIED":
        return _finalize(report, "UNVERIFIED", target.reason or "TARGET_UNVERIFIED")

    assert target.container_id is not None
    alembic_head, known_revisions = load_alembic_graph(project_dir)
    pg = inspect_postgres(
        container_id=target.container_id,
        dotenv=cfg.env_values,
        alembic_head=alembic_head,
        known_revisions=known_revisions,
        timeout=timeout,
        expected_pgdata=expected_pgdata,
        query_fn=query_fn,
    )
    report["bootstrap_authentication"] = pg["bootstrap_authentication"]
    report["auth_mechanism"] = pg.get("auth_mechanism", "UNVERIFIED")
    actual_dd = pg.get("actual_data_directory")
    report["data_directory"]["actual_data_directory"] = actual_dd
    report["data_directory"]["consistent"] = (
        target.container_pgdata == expected_pgdata and actual_dd == expected_pgdata
    )
    report["roles"] = pg["roles"]
    report["ownership"] = pg["ownership"]
    report["migration"] = pg["migration"]
    report["privileges"] = pg["privileges"]

    pg_status = pg["status"]
    pg_reason = pg["reason"]
    if pg_status in {
        "UNSAFE_ROLE_CONFIGURATION",
        "CREDENTIAL_MISMATCH",
        "UNVERIFIED",
        "TARGET_MISMATCH",
    }:
        return _finalize(report, pg_status, pg_reason)

    if target.container_env_matches is False or target.enrollment_mounts_present is False:
        if pg_status in {"ENROLLMENT_REQUIRED", "MIGRATION_REQUIRED", "READY"}:
            return _finalize(report, "UPGRADE_REQUIRED", "CONTAINER_ENV_OR_MOUNTS_OUTDATED")

    return _finalize(report, pg_status, pg_reason)


def _finalize(report: dict[str, Any], status: str, reason: str) -> tuple[dict[str, Any], int]:
    exit_code = STATUS_EXIT_CODES[status]
    report["status"] = status
    report["reason"] = reason
    report["next_action"] = _next_action_for(status, reason)
    report["exit_code"] = exit_code
    return report, exit_code


def _bounded_timeout(raw: str) -> float:
    try:
        value = float(raw)
    except ValueError:
        raise argparse.ArgumentTypeError("Timeout must be a finite number") from None
    if not 1.0 <= value <= 60.0:
        raise argparse.ArgumentTypeError("Timeout must be between 1 and 60 seconds")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=("compose", "hybrid"), required=True)
    parser.add_argument("--project-dir", type=Path, default=Path.cwd())
    parser.add_argument("--project-name", default=None)
    parser.add_argument("--env-file", action="append", type=Path, default=None)
    parser.add_argument("--compose-file", action="append", type=Path, default=None)
    parser.add_argument("--compose-profile", action="append", default=[])
    parser.add_argument("--volume-name", default=None)
    parser.add_argument("--timeout", type=_bounded_timeout, default=15.0)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--json", action="store_true", dest="json_only")
    args = parser.parse_args(argv)

    project_dir = args.project_dir.resolve()
    env_files = (
        tuple(p if p.is_absolute() else project_dir / p for p in args.env_file)
        if args.env_file
        else None
    )
    compose_files = (
        tuple(p if p.is_absolute() else project_dir / p for p in args.compose_file)
        if args.compose_file
        else None
    )
    report, exit_code = run_preflight(
        profile=args.profile,
        project_dir=project_dir,
        project_name=args.project_name,
        env_files=env_files,
        compose_files=compose_files,
        compose_profiles=tuple(args.compose_profile),
        explicit_volume_name=args.volume_name,
        timeout=args.timeout,
    )
    serialized = json.dumps(report, indent=2) + "\n"
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized)
    if args.json_only:
        print(serialized, end="")
    else:
        print(
            f"Upgrade preflight [{report['profile']}]: {report['status']} "
            f"(reason={report['reason']}, next_action={report['next_action']}, "
            f"mutation_performed={report['mutation_performed']})"
        )
        print(serialized, end="")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
