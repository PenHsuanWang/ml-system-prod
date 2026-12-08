"""Read-only upgrade preflight for Reference and Hybrid local Compose PostgreSQL stacks.

Verifies local Compose project identity, PostgreSQL data volume mount, dotenv/private-role
configuration consistency, bootstrap TCP authentication, all seven scoped PostgreSQL logins,
role safety attributes, migration-object ownership, Alembic revision state, and scoped runtime
privilege boundaries without performing any persistent mutation.

Invocation:
    python -m scripts.verify_local_upgrade --profile compose --project-name ml-system-ebm
    python -m scripts.verify_local_upgrade --profile hybrid --env-file .env.ml.hybrid
"""

from __future__ import annotations

import argparse
import json
import subprocess
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from alembic.config import Config as AlembicConfig
from alembic.script import ScriptDirectory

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
KNOWN_IDENTITY_TABLES: frozenset[str] = frozenset({"users", "sessions", "login_attempts"})
KNOWN_IDENTITY_VIEWS: frozenset[str] = frozenset({"v_active_actors", "v_active_sessions"})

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
                    # Migrate uses ml_db_migrator; runtime roles use ml_db_runtime.
                    if "ML_DATABASE_URL" in data:
                        exp_user = "ml_db_migrator" if role == "migrate" else "ml_db_runtime"
                        exp_pw_key = (
                            "ML_DB_MIGRATOR_PASSWORD"
                            if role == "migrate"
                            else "ML_DB_RUNTIME_PASSWORD"
                        )
                        issue = _check_local_dsn(
                            str(data["ML_DATABASE_URL"]), exp_user, merged.get(exp_pw_key)
                        )
                        if issue is not None:
                            hybrid_consistent = False
                            hybrid_issues.append(f"{role}:ML_DATABASE_URL:{issue}")
                            if issue == "external_target":
                                hybrid_status = "TARGET_MISMATCH"
                            elif (
                                issue == "password_mismatch" and hybrid_status != "TARGET_MISMATCH"
                            ):
                                hybrid_status = "CREDENTIAL_MISMATCH"
                            else:
                                hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                    if role in ROLE_SQL_INPUTS and role in HYBRID_ROLE_EXPECTED_LOGIN:
                        dsn_key, exp_user, exp_pw_key = HYBRID_ROLE_EXPECTED_LOGIN[role]
                        if dsn_key not in data:
                            hybrid_consistent = False
                            hybrid_issues.append(f"{role}:{dsn_key}:missing")
                            hybrid_status = hybrid_status or "UPGRADE_REQUIRED"
                        else:
                            issue = _check_local_dsn(
                                str(data[dsn_key]), exp_user, merged.get(exp_pw_key)
                            )
                            if issue is not None:
                                hybrid_consistent = False
                                hybrid_issues.append(f"{role}:{dsn_key}:{issue}")
                                if issue == "external_target":
                                    hybrid_status = "TARGET_MISMATCH"
                                elif (
                                    issue == "password_mismatch"
                                    and hybrid_status != "TARGET_MISMATCH"
                                ):
                                    hybrid_status = "CREDENTIAL_MISMATCH"
                                else:
                                    hybrid_status = hybrid_status or "UPGRADE_REQUIRED"

    status: str | None = None
    reason: str | None = None
    if hybrid_status == "TARGET_MISMATCH":
        status, reason = "TARGET_MISMATCH", "HYBRID_EXTERNAL_POSTGRES_TARGET"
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
    )


def _check_local_dsn(dsn: str, expected_user: str, expected_password: str | None) -> str | None:
    try:
        parsed = urlsplit(dsn)
    except ValueError:
        return "invalid_dsn"
    if parsed.scheme != "postgresql+psycopg":
        return "invalid_scheme"
    if parsed.hostname != "postgres" or (parsed.port or 5432) != 5432 or parsed.path != "/ml":
        return "external_target"
    if unquote(parsed.username or "") != expected_user:
        return "wrong_role"
    if expected_password is not None and unquote(parsed.password or "") != expected_password:
        return "password_mismatch"
    return None


@dataclass
class ComposeInspection:
    ok: bool
    status: str | None
    reason: str | None
    project_name: str
    expected_volume: str | None
    compose_env_matches_dotenv: bool
    enrollment_mounts_declared: bool


def inspect_compose(
    *,
    project_dir: Path,
    project_name: str,
    env_files: tuple[Path, ...],
    compose_files: tuple[Path, ...],
    compose_profiles: tuple[str, ...],
    dotenv: Mapping[str, str],
    explicit_volume_name: str | None,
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
            False, "UNVERIFIED", "COMPOSE_CONFIG_TIMEOUT", project_name, None, False, False
        )
    if result.returncode != 0:
        return ComposeInspection(
            False, "UPGRADE_REQUIRED", "COMPOSE_CONFIG_INVALID", project_name, None, False, False
        )
    try:
        rendered = json.loads(result.stdout)
    except ValueError:
        return ComposeInspection(
            False, "UNVERIFIED", "COMPOSE_CONFIG_UNPARSEABLE", project_name, None, False, False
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
        )

    env_matches = pg_env.get("POSTGRES_PASSWORD") == dotenv.get(BOOTSTRAP_PASSWORD_KEY) and all(
        pg_env.get(pw_key) == dotenv.get(pw_key) for pw_key in POSTGRES_ROLE_PASSWORDS
    )

    volumes = pg_service.get("volumes") or []
    mount_targets = {
        entry.get("target") for entry in volumes if isinstance(entry, dict) and entry.get("target")
    }
    enrollment_mounts = ENROLL_SCRIPT_DEST in mount_targets and ENROLL_SQL_DEST in mount_targets

    expected_volume = explicit_volume_name
    if expected_volume is None:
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
            )
        vol_key = data_mounts[0].get("source")
        top_volumes = rendered.get("volumes") or {}
        vol_spec = top_volumes.get(vol_key) if isinstance(top_volumes, dict) else None
        if (
            isinstance(vol_spec, dict)
            and isinstance(vol_spec.get("name"), str)
            and vol_spec["name"]
        ):
            expected_volume = vol_spec["name"]
        elif isinstance(vol_key, str) and vol_key:
            expected_volume = f"{project_name}_{vol_key}"
        else:
            return ComposeInspection(
                False,
                "TARGET_MISMATCH",
                "UNVERIFIABLE_DATA_VOLUME_CONTRACT",
                project_name,
                None,
                env_matches,
                enrollment_mounts,
            )

    return ComposeInspection(
        ok=True,
        status=None,
        reason=None,
        project_name=project_name,
        expected_volume=expected_volume,
        compose_env_matches_dotenv=env_matches,
        enrollment_mounts_declared=enrollment_mounts,
    )


@dataclass
class DockerTargetInspection:
    docker_context: str | None
    target_verified: bool
    status: str | None
    reason: str | None
    existing_volume: bool | None
    container_id: str | None
    container_running: bool
    actual_volume: str | None
    container_env_matches: bool | None
    container_missing_env_keys: tuple[str, ...]
    container_mismatched_env_keys: tuple[str, ...]
    enrollment_mounts_present: bool | None


def inspect_docker_target(
    *,
    project_name: str,
    expected_volume: str,
    dotenv: Mapping[str, str],
    timeout: float,
) -> DockerTargetInspection:
    """Verify Docker context, Compose project/service container, data mount, and volume identity."""
    ctx_res = _run_subprocess(["docker", "context", "show"], timeout=timeout)
    if ctx_res.timed_out or ctx_res.returncode != 0:
        return DockerTargetInspection(
            None,
            False,
            "UNVERIFIED",
            "DOCKER_UNAVAILABLE",
            None,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    docker_context = ctx_res.stdout.strip() or None

    ver_res = _run_subprocess(
        ["docker", "version", "--format", "{{.Server.Version}}"], timeout=timeout
    )
    if ver_res.timed_out or ver_res.returncode != 0:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_UNAVAILABLE",
            None,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )

    vol_res = _run_subprocess(["docker", "volume", "inspect", expected_volume], timeout=timeout)
    if vol_res.timed_out:
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_VOLUME_INSPECT_TIMEOUT",
            None,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    volume_exists = vol_res.returncode == 0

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
            volume_exists,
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
            volume_exists,
            None,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    if len(container_ids) == 0:
        if volume_exists:
            return DockerTargetInspection(
                docker_context,
                True,
                "UNVERIFIED",
                "EXISTING_VOLUME_NO_CONTAINER",
                True,
                None,
                False,
                expected_volume,
                None,
                (),
                (),
                None,
            )
        return DockerTargetInspection(
            docker_context,
            True,
            "FRESH_INSTALL",
            "NO_CONTAINER_AND_NO_VOLUME",
            False,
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
            volume_exists,
            container_id,
            False,
            None,
            None,
            (),
            (),
            None,
        )
    try:
        info = json.loads(insp_res.stdout)[0]
    except (ValueError, IndexError, TypeError):
        return DockerTargetInspection(
            docker_context,
            False,
            "UNVERIFIED",
            "DOCKER_INSPECT_UNPARSEABLE",
            volume_exists,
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
            volume_exists,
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
            volume_exists,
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
            True,
            container_id,
            False,
            actual_volume,
            not missing_env and not mismatched_env,
            tuple(missing_env),
            tuple(mismatched_env),
            enrollment_mounts,
        )

    return DockerTargetInspection(
        docker_context,
        True,
        None,
        None,
        True,
        container_id,
        True,
        actual_volume,
        not missing_env and not mismatched_env,
        tuple(missing_env),
        tuple(mismatched_env),
        enrollment_mounts,
    )


def _psql_tcp_query(
    container_id: str,
    *,
    role: str,
    password: str,
    sql: str,
    timeout: float,
) -> CommandResult:
    """Execute a bounded read-only SCRAM TCP psql query via container non-loopback IP."""
    connect_timeout = max(2, min(int(timeout), 15))
    stmt_timeout_ms = max(1000, min(int(timeout * 1000), 15000))
    # Official postgres:17 defaults 127.0.0.1/32 to trust; connect to the container's
    # non-loopback interface so pg_hba enforces password authentication over TCP.
    script = (
        "IFS= read -r PGPASSWORD\n"
        "export PGPASSWORD\n"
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
    if "password authentication failed" in stderr or "no password supplied" in stderr:
        return "AUTH_FAILED"
    if "permission denied" in stderr:
        return "PERMISSION_DENIED"
    if (
        "could not connect" in stderr
        or "connection refused" in stderr
        or "is the server running" in stderr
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
    query_fn: Callable[..., CommandResult] = _psql_tcp_query,
) -> dict[str, Any]:
    """Perform strictly read-only TCP bootstrap, 7-role, ownership, migration, and grant checks."""
    bootstrap_pw = dotenv.get(BOOTSTRAP_PASSWORD_KEY)
    if not bootstrap_pw:
        return {
            "bootstrap_authentication": "MISSING_CONFIG",
            "status": "UPGRADE_REQUIRED",
            "reason": "BOOTSTRAP_PASSWORD_MISSING",
            "roles": {},
            "ownership": {},
            "migration": {},
            "privileges": {},
        }

    # 1. Bootstrap TCP authentication
    boot = query_fn(
        container_id,
        role=BOOTSTRAP_USER,
        password=bootstrap_pw,
        sql="SELECT current_database(), current_user;",
        timeout=timeout,
    )
    if boot.returncode != 0:
        err = _classify_psql_error(boot)
        if err == "AUTH_FAILED":
            return {
                "bootstrap_authentication": "FAIL",
                "status": "CREDENTIAL_MISMATCH",
                "reason": "BOOTSTRAP_AUTH_FAILED",
                "roles": {},
                "ownership": {},
                "migration": {},
                "privileges": {},
            }
        return {
            "bootstrap_authentication": "UNAVAILABLE",
            "status": "UNVERIFIED",
            "reason": "POSTGRES_UNAVAILABLE",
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
            if err == "AUTH_FAILED":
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
    has_alembic_version = False
    for line in owner_res.stdout.splitlines():
        parts = line.strip().split("|")
        if len(parts) != 4:
            continue
        schema_name, obj_name, kind, owner = parts
        fq_name = f"{schema_name}.{obj_name}"
        if schema_name == "schema" and obj_name == "identity":
            if owner == BOOTSTRAP_USER:
                bootstrap_owned.append("schema:identity")
            elif owner == "ml_db_migrator":
                migrator_owned.append("schema:identity")
            else:
                unexpected_objects.append("schema:identity")
            continue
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

    ownership_report = {
        "migrator_owned_count": len(migrator_owned),
        "bootstrap_owned_count": len(bootstrap_owned),
        "unexpected_objects": unexpected_objects,
    }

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

    migration_report = {
        "state": migration_state,
        "current_revision": current_revision,
        "required_head": alembic_head,
    }

    # 5. Scoped runtime privilege checks (real scoped TCP logins when all 7 OK & at HEAD)
    privileges_report: dict[str, str] = {}
    privileges_missing = False
    privileges_unsafe = False
    if all(status == "OK" for status in role_statuses.values()) and migration_state == "HEAD":
        priv = _check_runtime_privileges(container_id, dotenv, timeout, query_fn)
        privileges_report = priv["checks"]
        privileges_missing = priv["missing"]
        privileges_unsafe = priv["unsafe"]

    # 6. Deterministic fail-closed disposition precedence
    status: str
    reason: str
    if unsafe_roles:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "UNSAFE_ROLE_ATTRIBUTES_OR_MEMBERSHIP"
    elif unexpected_objects:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "UNEXPECTED_OBJECT_OWNERSHIP_OR_KIND"
    elif migration_state in {"UNKNOWN", "MULTIPLE_REVISIONS"}:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", f"MIGRATION_{migration_state}"
    elif privileges_unsafe:
        status, reason = "UNSAFE_ROLE_CONFIGURATION", "OVERPRIVILEGED_RUNTIME_ROLE"
    elif auth_failed_roles:
        status, reason = "CREDENTIAL_MISMATCH", "ROLE_AUTH_FAILED"
    elif config_missing_roles:
        status, reason = "UPGRADE_REQUIRED", "ROLE_PASSWORD_MISSING_IN_CONFIG"
    elif any(v == "UNAVAILABLE" for v in role_statuses.values()) or migration_state == "UNVERIFIED":
        status, reason = "UNVERIFIED", "POSTGRES_QUERY_UNAVAILABLE"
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
        "status": status,
        "reason": reason,
        "roles": role_statuses,
        "ownership": ownership_report,
        "migration": migration_report,
        "privileges": privileges_report,
    }


def _check_runtime_privileges(
    container_id: str,
    dotenv: Mapping[str, str],
    timeout: float,
    query_fn: Callable[..., CommandResult],
) -> dict[str, Any]:
    """Verify representative allowed and forbidden operations using each real scoped login."""
    checks: dict[str, str] = {}
    missing = False
    unsafe = False

    def run_as(role_name: str, pw_key: str, sql: str) -> CommandResult:
        return query_fn(
            container_id,
            role=role_name,
            password=dotenv[pw_key],
            sql=sql,
            timeout=timeout,
        )

    # Allowed read probes as each scoped role
    allowed_probes = (
        (
            "ml_db_runtime:ml_select",
            "ml_db_runtime",
            "ML_DB_RUNTIME_PASSWORD",
            "SELECT 1 FROM public.ml_tenants LIMIT 1;",
        ),
        (
            "ml_identity_management:users_select",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "ml_identity_management:sessions_select",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM identity.sessions LIMIT 1;",
        ),
        (
            "ml_identity_operator:users_select",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "ml_identity_gateway:active_sessions_select",
            "ml_identity_gateway",
            "ML_IDENTITY_GATEWAY_PASSWORD",
            "SELECT 1 FROM identity.v_active_sessions LIMIT 1;",
        ),
        (
            "ml_identity_serving:active_sessions_select",
            "ml_identity_serving",
            "ML_IDENTITY_SERVING_PASSWORD",
            "SELECT 1 FROM identity.v_active_sessions LIMIT 1;",
        ),
        (
            "ml_identity_builder:active_actors_select",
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
            checks[label] = "MISSING_GRANT"
            missing = True

    # Forbidden probes (must be permission denied)
    forbidden_probes = (
        (
            "ml_db_runtime:deny_identity_users",
            "ml_db_runtime",
            "ML_DB_RUNTIME_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "ml_identity_management:deny_ml_tenants",
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT 1 FROM public.ml_tenants LIMIT 1;",
        ),
        (
            "ml_identity_operator:deny_sessions",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.sessions LIMIT 1;",
        ),
        (
            "ml_identity_operator:deny_login_attempts",
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT 1 FROM identity.login_attempts LIMIT 1;",
        ),
        (
            "ml_identity_gateway:deny_users_table",
            "ml_identity_gateway",
            "ML_IDENTITY_GATEWAY_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "ml_identity_serving:deny_users_table",
            "ml_identity_serving",
            "ML_IDENTITY_SERVING_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
        (
            "ml_identity_builder:deny_users_table",
            "ml_identity_builder",
            "ML_IDENTITY_BUILDER_PASSWORD",
            "SELECT 1 FROM identity.users LIMIT 1;",
        ),
    )
    for label, role_name, pw_key, sql in forbidden_probes:
        res = run_as(role_name, pw_key, sql)
        if res.returncode != 0 and _classify_psql_error(res) == "PERMISSION_DENIED":
            checks[label] = "DENIED_OK"
        else:
            checks[label] = "FORBIDDEN_GRANT_PRESENT"
            unsafe = True

    # Catalog-level non-mutating privilege boundary checks as ml_db_migrator
    boundary_sql = (
        "SELECT "
        "has_schema_privilege('ml_db_runtime', 'public', 'CREATE'), "
        "has_database_privilege('ml_db_runtime', 'ml', 'CREATE'), "
        "has_schema_privilege('ml_db_runtime', 'identity', 'USAGE'), "
        "has_table_privilege('ml_identity_operator', 'identity.sessions', 'INSERT,UPDATE,DELETE'), "
        "has_table_privilege('ml_identity_operator', "
        "'identity.login_attempts', 'INSERT,UPDATE,DELETE'), "
        "has_column_privilege('ml_identity_gateway', 'identity.users', 'password_hash', 'SELECT'), "
        "has_column_privilege('ml_identity_serving', 'identity.users', 'password_hash', 'SELECT'), "
        "has_column_privilege('ml_identity_builder', 'identity.users', 'password_hash', 'SELECT'), "
        "has_database_privilege('ml_db_migrator', 'ml', 'CREATE'), "
        "has_schema_privilege('ml_db_migrator', 'public', 'CREATE');"
    )
    cat_res = run_as("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD", boundary_sql)
    if cat_res.returncode != 0:
        checks["catalog_boundaries"] = "UNVERIFIED"
        missing = True
    else:
        flags = cat_res.stdout.strip().split("|")
        if len(flags) != 10:
            checks["catalog_boundaries"] = "UNVERIFIED"
            missing = True
        else:
            forbidden_flags = flags[:8]
            required_migrator_flags = flags[8:]
            if any(flag == "t" for flag in forbidden_flags):
                checks["catalog_boundaries"] = "FORBIDDEN_GRANT_PRESENT"
                unsafe = True
            elif any(flag != "t" for flag in required_migrator_flags):
                checks["catalog_boundaries"] = "MISSING_GRANT"
                missing = True
            else:
                checks["catalog_boundaries"] = "VERIFIED_OK"

    return {"checks": checks, "missing": missing, "unsafe": unsafe}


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
        "UNVERIFIED": "START_VERIFIED_POSTGRES_ONLY_AND_REVERIFY",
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
        "roles": {},
        "ownership": {},
        "migration": {},
        "privileges": {},
        "mutation_performed": False,
    }

    if not resolved_project_name:
        return _finalize(report, "TARGET_MISMATCH", "PROJECT_NAME_MISSING")

    # Early fail-closed on unsupported external target in Hybrid role JSON
    if cfg.status == "TARGET_MISMATCH":
        return _finalize(report, "TARGET_MISMATCH", cfg.reason or "TARGET_MISMATCH")

    # Determine expected volume via Compose config when config is complete; otherwise fall back to
    # standard <project>_app-db only if explicitly verifying an existing volume with legacy dotenv.
    compose_info: ComposeInspection | None = None
    expected_volume = explicit_volume_name
    if cfg.ok:
        compose_info = inspect_compose(
            project_dir=project_dir,
            project_name=resolved_project_name,
            env_files=resolved_env_files,
            compose_files=resolved_compose_files,
            compose_profiles=compose_profiles,
            dotenv=cfg.env_values,
            explicit_volume_name=explicit_volume_name,
            timeout=timeout,
        )
        if not compose_info.ok:
            return _finalize(
                report,
                compose_info.status or "UNVERIFIED",
                compose_info.reason or "COMPOSE_CHECK_FAILED",
            )
        expected_volume = compose_info.expected_volume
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
    )
    report["docker_context"] = target.docker_context
    report["target_verified"] = target.target_verified
    report["existing_volume"] = target.existing_volume
    report["actual_volume"] = target.actual_volume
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
        query_fn=query_fn,
    )
    report["bootstrap_authentication"] = pg["bootstrap_authentication"]
    report["roles"] = pg["roles"]
    report["ownership"] = pg["ownership"]
    report["migration"] = pg["migration"]
    report["privileges"] = pg["privileges"]

    pg_status = pg["status"]
    pg_reason = pg["reason"]
    # Hard safety/auth failures take highest precedence
    if pg_status in {"UNSAFE_ROLE_CONFIGURATION", "CREDENTIAL_MISMATCH", "UNVERIFIED"}:
        return _finalize(report, pg_status, pg_reason)

    # If the running container does not yet have the updated enrollment mounts or env passwords,
    # flag UPGRADE_REQUIRED so the operator recreates only postgres (preserving volume) first.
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
