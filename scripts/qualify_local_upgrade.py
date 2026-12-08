"""Reproducible real-PostgreSQL 17 qualification for local Compose volume upgrades (IRH-PR04).

Exercises fresh installation, legacy existing-volume upgrade (Alembic 0011 -> 0012 + explicit
role enrollment + scoped grants), ML and Identity data preservation, 7-role TCP authentication
and least-privilege boundaries, repeated read-only preflight idempotency, and fail-closed
negative scenarios using disposable task-owned Docker Compose projects and volumes.

Prerequisites:
    - Python 3.11+ with repository dependencies (psycopg, alembic, sqlalchemy, argon2, pyjwt).
    - Operational Docker Engine + Compose v2 with access to `postgres:17` (or `--postgres-image`).

Invocation:
    python -m scripts.qualify_local_upgrade --output var/irh-pr04/local-upgrade-report.json
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import ExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from alembic import command as alembic_command
from alembic.config import Config as AlembicConfig

from bootstrap.init_config import LOCAL_PASSWORDS
from bootstrap.init_files import merge_env
from scripts import verify_local_upgrade as vlu
from src.application.identity.service import IdentityService
from src.infrastructure.persistence.identity_sql import IdentitySQL, SQLIdentityRepository
from src.infrastructure.security import Argon2PasswordHasher, JwtTokenCodec

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_POSTGRES_IMAGE = "postgres:17"
LEGACY_REVISION = "0011_training_liveness"
TARGET_HEAD = "0012_identity"

ALLOWED_FAILURE_STAGES = frozenset(
    {
        "preflight",
        "fresh_install",
        "legacy_fixture",
        "existing_volume_upgrade",
        "identity_preservation",
        "negative_scenarios",
        "cleanup",
    }
)
ALLOWED_ERROR_CATEGORIES = frozenset(
    {
        "DOCKER_UNAVAILABLE",
        "IMAGE_UNAVAILABLE",
        "PREFLIGHT_CONFLICT",
        "POSTGRES_NOT_READY",
        "SCENARIO_ASSERTION_FAILED",
        "CLEANUP_INCOMPLETE",
        "INTERRUPTED",
        "INTERNAL_ERROR",
    }
)


class UpgradeQualificationError(RuntimeError):
    def __init__(self, stage: str, category: str, *, scenario_id: str | None = None) -> None:
        self.stage = stage if stage in ALLOWED_FAILURE_STAGES else "existing_volume_upgrade"
        self.category = category if category in ALLOWED_ERROR_CATEGORIES else "INTERNAL_ERROR"
        self.scenario_id = scenario_id
        super().__init__(f"{self.stage}:{self.category}")


@dataclass
class CleanupSummary:
    projects: list[str] = field(default_factory=list)
    containers_removed: bool = True
    volumes_removed: bool = True
    networks_removed: bool = True
    verified: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "verified": self.verified,
            "containers_removed": self.containers_removed,
            "volumes_removed": self.volumes_removed,
            "networks_removed": self.networks_removed,
            "owned_projects": list(self.projects),
        }


def _run_cmd(
    args: list[str],
    *,
    timeout: float,
    stage: str,
    category: str,
    cwd: Path | None = None,
    stdin_text: str | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    try:
        res = subprocess.run(
            args,
            cwd=cwd,
            input=stdin_text,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise UpgradeQualificationError(stage, category) from None
    if check and res.returncode != 0:
        raise UpgradeQualificationError(stage, category)
    return res


def _git_revision() -> str | None:
    try:
        res = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=5.0,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _synthetic_env(postgres_image: str) -> dict[str, str]:
    values = {key: secrets.token_hex(18) for key in LOCAL_PASSWORDS}
    values.update(
        APP_JWT_SECRET=secrets.token_hex(32),
        ML_UID=str(os.geteuid()),
        ML_GID=str(os.getegid()),
        ML_POSTGRES_IMAGE=postgres_image,
    )
    return values


def _write_private_env(path: Path, values: dict[str, str]) -> Path:
    path.write_text(merge_env("", values))
    path.chmod(0o600)
    return path


def _port_override_yaml(path: Path, port: int) -> Path:
    path.write_text(f'services:\n  postgres:\n    ports:\n      - "127.0.0.1:{port}:5432"\n')
    return path


def _legacy_compose_yaml(path: Path, postgres_image: str, port: int) -> Path:
    """Pre-cutover Compose Postgres service (bootstrap user ml only, no role init)."""
    path.write_text(
        "services:\n"
        "  postgres:\n"
        f"    image: {postgres_image}\n"
        "    environment:\n"
        "      POSTGRES_DB: ml\n"
        "      POSTGRES_USER: ml\n"
        "      POSTGRES_PASSWORD: ${ML_DB_PASSWORD:?}\n"
        "    ports:\n"
        f'      - "127.0.0.1:{port}:5432"\n'
        "    volumes:\n"
        "      - app-db:/var/lib/postgresql/data\n"
        "    healthcheck:\n"
        '      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U ml -d ml"]\n'
        "      interval: 2s\n"
        "      timeout: 3s\n"
        "      retries: 30\n"
        "volumes:\n"
        "  app-db:\n"
    )
    return path


def _compose_cmd(project_name: str, env_file: Path, compose_files: tuple[Path, ...]) -> list[str]:
    cmd = ["docker", "compose", "--project-name", project_name, "--env-file", str(env_file)]
    for cf in compose_files:
        cmd += ["-f", str(cf)]
    return cmd


def _cleanup_project(
    project_name: str,
    env_file: Path,
    compose_files: tuple[Path, ...],
    cleanup: CleanupSummary,
) -> None:
    cmd = _compose_cmd(project_name, env_file, compose_files)
    try:
        subprocess.run(
            [*cmd, "down", "-v", "--remove-orphans"],
            cwd=ROOT,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=45.0,
            check=False,
        )
        # Verify zero containers, zero volumes, zero networks remain for this owned project
        c_check = subprocess.run(
            [
                "docker",
                "ps",
                "-a",
                "--filter",
                f"label=com.docker.compose.project={project_name}",
                "--format",
                "{{.ID}}",
            ],
            text=True,
            capture_output=True,
            timeout=15.0,
            check=False,
        )
        v_check = subprocess.run(
            [
                "docker",
                "volume",
                "ls",
                "--filter",
                f"label=com.docker.compose.project={project_name}",
                "--format",
                "{{.Name}}",
            ],
            text=True,
            capture_output=True,
            timeout=15.0,
            check=False,
        )
        n_check = subprocess.run(
            [
                "docker",
                "network",
                "ls",
                "--filter",
                f"label=com.docker.compose.project={project_name}",
                "--format",
                "{{.Name}}",
            ],
            text=True,
            capture_output=True,
            timeout=15.0,
            check=False,
        )
        if c_check.returncode != 0 or c_check.stdout.strip():
            cleanup.containers_removed = False
        if v_check.returncode != 0 or v_check.stdout.strip():
            cleanup.volumes_removed = False
        if n_check.returncode != 0 or n_check.stdout.strip():
            cleanup.networks_removed = False
    except (OSError, subprocess.SubprocessError):
        cleanup.containers_removed = False
        cleanup.volumes_removed = False
        cleanup.networks_removed = False


def _wait_postgres_tcp(port: int, password: str, *, stage: str, timeout: float = 45.0) -> str:
    url = f"postgresql+psycopg://ml:{password}@127.0.0.1:{port}/ml"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        engine = sa.create_engine(url, connect_args={"connect_timeout": 3})
        try:
            with engine.connect() as conn:
                ver = conn.scalar(sa.text("SHOW server_version"))
                if isinstance(ver, str) and ver:
                    return ver
        except Exception:
            pass
        finally:
            engine.dispose()
        time.sleep(0.5)
    raise UpgradeQualificationError(stage, "POSTGRES_NOT_READY")


def _run_alembic(url: str, revision: str) -> None:
    cfg = AlembicConfig(str(ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(ROOT / "migrations"))
    cfg.attributes["database_url"] = url
    alembic_command.upgrade(cfg, revision)


def _apply_compose_grants(container_id: str, migrator_password: str, *, stage: str) -> None:
    """Apply deploy/ml-compose-runtime-grants.sql and deploy/identity-grants.sql as migrator."""
    for script_path, extra_vars in (
        (ROOT / "deploy/ml-compose-runtime-grants.sql", ()),
        (
            ROOT / "deploy/identity-grants.sql",
            (
                "management_role=ml_identity_management",
                "operator_role=ml_identity_operator",
                "gateway_role=ml_identity_gateway",
                "serving_role=ml_identity_serving",
                "builder_role=ml_identity_builder",
            ),
        ),
    ):
        sql_bytes = script_path.read_text()
        var_flags = " ".join(f"-v {pair}" for pair in extra_vars)
        sh_script = (
            "IFS= read -r PGPASSWORD\n"
            "export PGPASSWORD\n"
            "export PGCONNECT_TIMEOUT=10\n"
            f"exec psql -X -q -w -h 127.0.0.1 -p 5432 -U ml_db_migrator -d ml "
            f"-v ON_ERROR_STOP=1 {var_flags}\n"
        )
        _run_cmd(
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
                sh_script,
            ],
            timeout=30.0,
            stage=stage,
            category="SCENARIO_ASSERTION_FAILED",
            stdin_text=migrator_password + "\n" + sql_bytes,
        )


def _volume_metadata(volume_name: str, *, stage: str) -> dict[str, str]:
    res = _run_cmd(
        ["docker", "volume", "inspect", volume_name],
        timeout=15.0,
        stage=stage,
        category="SCENARIO_ASSERTION_FAILED",
    )
    info = json.loads(res.stdout)[0]
    return {
        "name": str(info.get("Name", "")),
        "created_at": str(info.get("CreatedAt", "")),
    }


def _postgres_container_id(project_name: str, *, stage: str) -> str:
    res = _run_cmd(
        [
            "docker",
            "ps",
            "-aq",
            "--filter",
            f"label=com.docker.compose.project={project_name}",
            "--filter",
            "label=com.docker.compose.service=postgres",
        ],
        timeout=15.0,
        stage=stage,
        category="SCENARIO_ASSERTION_FAILED",
    )
    cid = res.stdout.strip()
    if not cid or "\n" in cid:
        raise UpgradeQualificationError(stage, "SCENARIO_ASSERTION_FAILED")
    return cid


def _populate_legacy_ml_records(url: str) -> None:
    engine = sa.create_engine(url, connect_args={"connect_timeout": 5})
    try:
        with engine.begin() as conn:
            conn.execute(
                sa.text(
                    "INSERT INTO ml_tenants (tenant_id, revision) VALUES "
                    "('tenant-alpha', 3), ('tenant-beta', 1)"
                )
            )
            conn.execute(
                sa.text(
                    "INSERT INTO dataset_versions "
                    "(id, tenant_id, dataset_key, version, content_digest, snapshot_ref, "
                    "summary_json, created_at) VALUES "
                    "('ds-001', 'tenant-alpha', 'sensors', 'v1', :d1, 'snap://ds-001', "
                    ":j1, 1733000001.0), "
                    "('ds-002', 'tenant-beta', 'wafer', 'v2', :d2, 'snap://ds-002', "
                    ":j2, 1733000002.0)"
                ),
                {
                    "d1": "1" * 64,
                    "d2": "2" * 64,
                    "j1": '{"rows":64}',
                    "j2": '{"rows":128}',
                },
            )
            conn.execute(
                sa.text(
                    "INSERT INTO training_jobs "
                    "(id, tenant_id, owner_id, state, phase, revision, current_attempt_id, "
                    "spec_json, spec_digest, created_at, deadline, queue_deadline, "
                    "cancel_requested) VALUES "
                    "('job-001', 'tenant-alpha', 'acct-alpha', 'SUCCEEDED', 'FINALIZED', 2, "
                    "'att-001', :spec, :s1, 1733000010.0, 1733000610.0, "
                    "1733000310.0, false)"
                ),
                {"spec": '{"recipe":"ebm"}', "s1": "3" * 64},
            )
            conn.execute(
                sa.text(
                    "INSERT INTO audit_events "
                    "(id, tenant_id, actor_id, action, subject_id, created_at) VALUES "
                    "('aud-001', 'tenant-alpha', 'acct-alpha', 'dataset.register', 'ds-001', "
                    "1733000005.0), "
                    "('aud-002', 'tenant-alpha', 'acct-alpha', 'training.submit', 'job-001', "
                    "1733000011.0)"
                )
            )
    finally:
        engine.dispose()


def _snapshot_ml_records(url: str) -> dict[str, dict[str, Any]]:
    """Compute per-table record counts, IDs, and deterministic SHA-256 content fingerprints."""
    queries = {
        "ml_tenants": "SELECT tenant_id, revision FROM ml_tenants ORDER BY tenant_id",
        "dataset_versions": (
            "SELECT id, tenant_id, dataset_key, version, content_digest, snapshot_ref, "
            "summary_json FROM dataset_versions ORDER BY id"
        ),
        "training_jobs": (
            "SELECT id, tenant_id, owner_id, state, phase, revision, current_attempt_id, "
            "spec_json, spec_digest FROM training_jobs ORDER BY id"
        ),
        "audit_events": (
            "SELECT id, tenant_id, actor_id, action, subject_id FROM audit_events ORDER BY id"
        ),
    }
    out: dict[str, dict[str, Any]] = {}
    engine = sa.create_engine(url, connect_args={"connect_timeout": 5})
    try:
        with engine.connect() as conn:
            for table, query in queries.items():
                rows = [list(row) for row in conn.execute(sa.text(query)).all()]
                digest = hashlib.sha256(
                    json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
                ).hexdigest()
                out[table] = {
                    "count": len(rows),
                    "ids": [str(row[0]) for row in rows],
                    "sha256": digest,
                }
    finally:
        engine.dispose()
    return out


class _AsyncThreadRunner:
    async def run(self, function: Any, *args: object) -> Any:
        return await asyncio.to_thread(function, *args)


async def _provision_and_verify_identity(
    *,
    operator_url: str,
    management_url: str,
    jwt_secret: str,
    user_password: str,
) -> dict[str, Any]:
    """Provision a synthetic account using real Operator role and authenticate using Management."""
    hasher = Argon2PasswordHasher(_AsyncThreadRunner(), 2)
    tokens = JwtTokenCodec(jwt_secret, issuer="backend", audience="backend-api")
    dummy_hash = await hasher.hash("dummy-nonmatching-password-123")

    op_sql = IdentitySQL(operator_url, role="operator")
    try:
        op_repo = SQLIdentityRepository(op_sql)
        op_service = IdentityService(
            op_repo, hasher, tokens, access_token_seconds=300, dummy_password_hash=dummy_hash
        )
        created = await op_service.bootstrap_admin(
            "tenant-alpha",
            "Alice.Upgrade",
            user_password,
            additional_permissions=frozenset({"ml.ingest", "ml.predict"}),
        )
    finally:
        await op_sql.aclose()

    mgmt_sql = IdentitySQL(management_url, role="management")
    try:
        mgmt_repo = SQLIdentityRepository(mgmt_sql)
        mgmt_service = IdentityService(
            mgmt_repo, hasher, tokens, access_token_seconds=300, dummy_password_hash=dummy_hash
        )
        login_res = await mgmt_service.login("tenant-alpha", "ALICE.UPGRADE", user_password)
        principal = await mgmt_service.authenticate(login_res.access_token)
        return {
            "user_id": created.user_id,
            "tenant_id": created.tenant_id,
            "normalized_username": created.username,
            "permissions": sorted(principal.permissions),
            "active": created.active,
            "login_authenticated": principal.user_id == created.user_id,
        }
    finally:
        await mgmt_sql.aclose()


async def _reverify_identity_login(
    *,
    management_url: str,
    jwt_secret: str,
    user_password: str,
) -> dict[str, Any]:
    hasher = Argon2PasswordHasher(_AsyncThreadRunner(), 2)
    tokens = JwtTokenCodec(jwt_secret, issuer="backend", audience="backend-api")
    dummy_hash = await hasher.hash("dummy-nonmatching-password-123")
    mgmt_sql = IdentitySQL(management_url, role="management")
    try:
        mgmt_repo = SQLIdentityRepository(mgmt_sql)
        mgmt_service = IdentityService(
            mgmt_repo, hasher, tokens, access_token_seconds=300, dummy_password_hash=dummy_hash
        )
        login_res = await mgmt_service.login("tenant-alpha", "alice.upgrade", user_password)
        principal = await mgmt_service.authenticate(login_res.access_token)
        return {
            "user_id": principal.user_id,
            "tenant_id": principal.tenant_id,
            "normalized_username": "alice.upgrade",
            "permissions": sorted(principal.permissions),
            "login_authenticated": True,
        }
    finally:
        await mgmt_sql.aclose()


def _verify_all_seven_roles_tcp_and_privileges(
    port: int, env_vals: dict[str, str], *, stage: str
) -> list[dict[str, Any]]:
    """Verify real scoped TCP authentication and allowed/forbidden SQL ops for all 7 roles."""
    matrix: list[dict[str, Any]] = []
    checks = (
        (
            "ml_db_migrator",
            "ML_DB_MIGRATOR_PASSWORD",
            "SELECT count(*) FROM public.alembic_version",
            None,
        ),
        (
            "ml_db_runtime",
            "ML_DB_RUNTIME_PASSWORD",
            "SELECT count(*) FROM public.ml_tenants",
            "SELECT * FROM identity.users LIMIT 1",
        ),
        (
            "ml_identity_management",
            "ML_IDENTITY_MANAGEMENT_PASSWORD",
            "SELECT count(*) FROM identity.users",
            "SELECT * FROM public.ml_tenants LIMIT 1",
        ),
        (
            "ml_identity_operator",
            "ML_IDENTITY_OPERATOR_PASSWORD",
            "SELECT count(*) FROM identity.users",
            "DELETE FROM identity.sessions",
        ),
        (
            "ml_identity_gateway",
            "ML_IDENTITY_GATEWAY_PASSWORD",
            "SELECT count(*) FROM identity.v_active_sessions",
            "SELECT password_hash FROM identity.users LIMIT 1",
        ),
        (
            "ml_identity_serving",
            "ML_IDENTITY_SERVING_PASSWORD",
            "SELECT count(*) FROM identity.v_active_sessions",
            "SELECT password_hash FROM identity.users LIMIT 1",
        ),
        (
            "ml_identity_builder",
            "ML_IDENTITY_BUILDER_PASSWORD",
            "SELECT count(*) FROM identity.v_active_actors",
            "SELECT password_hash FROM identity.users LIMIT 1",
        ),
    )
    for role_name, pw_key, allowed_sql, forbidden_sql in checks:
        url = f"postgresql+psycopg://{role_name}:{env_vals[pw_key]}@127.0.0.1:{port}/ml"
        engine = sa.create_engine(url, connect_args={"connect_timeout": 5})
        try:
            with engine.connect() as conn:
                conn.execute(sa.text(allowed_sql)).fetchall()
                allowed_ok = True
            forbidden_denied = True
            if forbidden_sql is not None:
                try:
                    with engine.begin() as conn:
                        conn.execute(sa.text(forbidden_sql))
                    forbidden_denied = False
                except sa.exc.ProgrammingError:
                    forbidden_denied = True
            if not allowed_ok or not forbidden_denied:
                raise UpgradeQualificationError(stage, "SCENARIO_ASSERTION_FAILED")
            matrix.append(
                {
                    "role": role_name,
                    "tcp_auth": "PASS",
                    "allowed_operation": "PASS",
                    "forbidden_operation_denied": "PASS" if forbidden_sql else "N/A_OWNER",
                }
            )
        finally:
            engine.dispose()
    return matrix


def _require(condition: bool, stage: str, scenario_id: str | None = None) -> None:
    if not condition:
        raise UpgradeQualificationError(stage, "SCENARIO_ASSERTION_FAILED", scenario_id=scenario_id)


def execute_qualification(postgres_image: str) -> tuple[dict[str, Any], int]:
    token = secrets.token_hex(4)
    fresh_project = f"ml-upg-fresh-{token}"
    legacy_project = f"ml-upg-legacy-{token}"
    cleanup = CleanupSummary()

    report: dict[str, Any] = {
        "qualification": "local-postgres-upgrade",
        "executed_at_utc": datetime.now(UTC).isoformat(),
        "source_revision": _git_revision(),
        "postgres_image": postgres_image,
        "postgres_version": None,
        "fresh_install": {},
        "existing_volume_upgrade": {},
        "identity_preservation": {},
        "role_privilege_matrix": [],
        "negative_scenarios": [],
        "status": "FAIL",
        "exit_code": 1,
    }

    current_stage = "preflight"
    failure_stage: str | None = None
    error_category: str | None = None
    scenario_id: str | None = None
    exit_code = 0

    try:
        # Preflight Docker & image
        _run_cmd(
            ["docker", "version", "--format", "{{.Server.Version}}"],
            timeout=15.0,
            stage="preflight",
            category="DOCKER_UNAVAILABLE",
        )
        _run_cmd(
            ["docker", "image", "inspect", postgres_image],
            timeout=15.0,
            stage="preflight",
            category="IMAGE_UNAVAILABLE",
        )

        with ExitStack() as stack:
            tmp_dir = stack.enter_context(tempfile.TemporaryDirectory(prefix="ml-upg-qual-"))
            tmp_path = Path(tmp_dir)

            # ------------------------------------------------------------------
            # 1. Fresh Install Scenario
            # ------------------------------------------------------------------
            current_stage = "fresh_install"
            fresh_port = _free_port()
            fresh_env_vals = _synthetic_env(postgres_image)
            fresh_env = _write_private_env(tmp_path / ".env.fresh", fresh_env_vals)
            fresh_override = _port_override_yaml(tmp_path / "fresh-override.yaml", fresh_port)
            fresh_files = (ROOT / "compose.ml.yaml", fresh_override)

            # Preflight before container/volume exists -> FRESH_INSTALL
            pre_fresh, code_pre_fresh = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=fresh_project,
                env_files=(fresh_env,),
                compose_files=fresh_files,
            )
            _require(
                code_pre_fresh == 0
                and pre_fresh["status"] == "FRESH_INSTALL"
                and pre_fresh["existing_volume"] is False
                and pre_fresh["mutation_performed"] is False,
                "fresh_install",
                "fresh_before_create",
            )

            cleanup.projects.append(fresh_project)
            stack.callback(_cleanup_project, fresh_project, fresh_env, fresh_files, cleanup)
            _run_cmd(
                [
                    *_compose_cmd(fresh_project, fresh_env, fresh_files),
                    "up",
                    "-d",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "postgres",
                ],
                timeout=130.0,
                cwd=ROOT,
                stage="fresh_install",
                category="POSTGRES_NOT_READY",
            )
            pg_ver = _wait_postgres_tcp(
                fresh_port, fresh_env_vals["ML_DB_PASSWORD"], stage="fresh_install"
            )
            report["postgres_version"] = pg_ver

            # Preflight after init script ran, before migrate -> MIGRATION_REQUIRED
            pre_fresh_mig, code_fresh_mig = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=fresh_project,
                env_files=(fresh_env,),
                compose_files=fresh_files,
            )
            _require(
                code_fresh_mig == vlu.STATUS_EXIT_CODES["MIGRATION_REQUIRED"]
                and pre_fresh_mig["status"] == "MIGRATION_REQUIRED"
                and all(s == "OK" for s in pre_fresh_mig["roles"].values()),
                "fresh_install",
                "fresh_after_init_before_migrate",
            )

            # Run real Alembic upgrade head + real runtime & identity grants as ml_db_migrator
            fresh_migrator_url = (
                f"postgresql+psycopg://ml_db_migrator:{fresh_env_vals['ML_DB_MIGRATOR_PASSWORD']}"
                f"@127.0.0.1:{fresh_port}/ml"
            )
            _run_alembic(fresh_migrator_url, "head")
            fresh_cid = _postgres_container_id(fresh_project, stage="fresh_install")
            _apply_compose_grants(
                fresh_cid, fresh_env_vals["ML_DB_MIGRATOR_PASSWORD"], stage="fresh_install"
            )

            # Final fresh preflight -> READY
            post_fresh, code_post_fresh = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=fresh_project,
                env_files=(fresh_env,),
                compose_files=fresh_files,
            )
            _require(
                code_post_fresh == 0 and post_fresh["status"] == "READY",
                "fresh_install",
                "fresh_ready",
            )
            report["fresh_install"] = {
                "project": fresh_project,
                "preflight_before_create": pre_fresh["status"],
                "preflight_after_init": pre_fresh_mig["status"],
                "preflight_after_migrate": post_fresh["status"],
                "migration_revision": post_fresh["migration"]["current_revision"],
                "roles_ok": len([v for v in post_fresh["roles"].values() if v == "OK"]),
                "result": "PASS",
            }
            print("[PASS] fresh_install_postgres17", flush=True)

            # ------------------------------------------------------------------
            # 2. Representative Legacy Volume Fixture (Alembic 0011, bootstrap ml only)
            # ------------------------------------------------------------------
            current_stage = "legacy_fixture"
            legacy_port = _free_port()
            legacy_env_vals = _synthetic_env(postgres_image)
            legacy_bootstrap_only = {
                "ML_DB_PASSWORD": legacy_env_vals["ML_DB_PASSWORD"],
                "MLFLOW_DB_PASSWORD": legacy_env_vals["MLFLOW_DB_PASSWORD"],
                "ML_MQ_PASSWORD": legacy_env_vals["ML_MQ_PASSWORD"],
                "ML_S3_PASSWORD": legacy_env_vals["ML_S3_PASSWORD"],
                "APP_JWT_SECRET": legacy_env_vals["APP_JWT_SECRET"],
                "ML_UID": legacy_env_vals["ML_UID"],
                "ML_GID": legacy_env_vals["ML_GID"],
                "ML_POSTGRES_IMAGE": postgres_image,
            }
            legacy_old_env = _write_private_env(tmp_path / ".env.legacy.old", legacy_bootstrap_only)
            legacy_new_env = _write_private_env(tmp_path / ".env.legacy.new", legacy_env_vals)
            legacy_old_compose = _legacy_compose_yaml(
                tmp_path / "legacy-compose.yaml", postgres_image, legacy_port
            )
            legacy_override = _port_override_yaml(tmp_path / "legacy-override.yaml", legacy_port)
            legacy_new_files = (ROOT / "compose.ml.yaml", legacy_override)

            cleanup.projects.append(legacy_project)
            stack.callback(
                _cleanup_project, legacy_project, legacy_new_env, legacy_new_files, cleanup
            )
            _run_cmd(
                [
                    *_compose_cmd(legacy_project, legacy_old_env, (legacy_old_compose,)),
                    "up",
                    "-d",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "postgres",
                ],
                timeout=130.0,
                cwd=ROOT,
                stage="legacy_fixture",
                category="POSTGRES_NOT_READY",
            )
            _wait_postgres_tcp(
                legacy_port, legacy_env_vals["ML_DB_PASSWORD"], stage="legacy_fixture"
            )
            legacy_boot_url = (
                f"postgresql+psycopg://ml:{legacy_env_vals['ML_DB_PASSWORD']}"
                f"@127.0.0.1:{legacy_port}/ml"
            )
            _run_alembic(legacy_boot_url, LEGACY_REVISION)
            _populate_legacy_ml_records(legacy_boot_url)
            before_ml = _snapshot_ml_records(legacy_boot_url)
            expected_vol = f"{legacy_project}_app-db"
            initial_vol = _volume_metadata(expected_vol, stage="legacy_fixture")

            # Stop and remove ONLY legacy container, preserving app-db volume
            _run_cmd(
                [
                    *_compose_cmd(legacy_project, legacy_old_env, (legacy_old_compose,)),
                    "rm",
                    "-sf",
                    "postgres",
                ],
                timeout=30.0,
                cwd=ROOT,
                stage="legacy_fixture",
                category="SCENARIO_ASSERTION_FAILED",
            )

            # Existing volume with no running container is UNVERIFIED, NOT FRESH_INSTALL.
            orphan_rep, orphan_code = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                orphan_code == vlu.STATUS_EXIT_CODES["UNVERIFIED"]
                and orphan_rep["status"] == "UNVERIFIED"
                and orphan_rep["reason"] == "EXISTING_VOLUME_NO_CONTAINER"
                and orphan_rep["existing_volume"] is True,
                "existing_volume_upgrade",
                "existing_volume_no_container",
            )
            report["negative_scenarios"].append(
                {
                    "scenario": "existing_volume_no_container",
                    "expected": "UNVERIFIED",
                    "actual": orphan_rep["status"],
                    "reason": orphan_rep["reason"],
                    "mutation_performed": orphan_rep["mutation_performed"],
                    "result": "PASS",
                }
            )

            # ------------------------------------------------------------------
            # 3. Existing-Volume Upgrade (recreate postgres -> preflight -> enroll -> migrate)
            # ------------------------------------------------------------------
            current_stage = "existing_volume_upgrade"
            _run_cmd(
                [
                    *_compose_cmd(legacy_project, legacy_new_env, legacy_new_files),
                    "up",
                    "-d",
                    "--no-deps",
                    "--force-recreate",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "postgres",
                ],
                timeout=130.0,
                cwd=ROOT,
                stage="existing_volume_upgrade",
                category="POSTGRES_NOT_READY",
            )
            _wait_postgres_tcp(
                legacy_port, legacy_env_vals["ML_DB_PASSWORD"], stage="existing_volume_upgrade"
            )

            # Negative check: legacy env missing 7 roles -> UPGRADE_REQUIRED
            miss_cfg_rep, miss_cfg_code = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_old_env,),
                compose_files=legacy_new_files,
            )
            _require(
                miss_cfg_code == vlu.STATUS_EXIT_CODES["UPGRADE_REQUIRED"]
                and miss_cfg_rep["status"] == "UPGRADE_REQUIRED",
                "negative_scenarios",
                "missing_role_config_fields",
            )
            report["negative_scenarios"].append(
                {
                    "scenario": "missing_role_config_fields",
                    "expected": "UPGRADE_REQUIRED",
                    "actual": miss_cfg_rep["status"],
                    "reason": miss_cfg_rep["reason"],
                    "mutation_performed": miss_cfg_rep["mutation_performed"],
                    "result": "PASS",
                }
            )

            # Preflight on recreated container with existing volume -> ENROLLMENT_REQUIRED
            pre_enroll, code_pre_enroll = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                code_pre_enroll == vlu.STATUS_EXIT_CODES["ENROLLMENT_REQUIRED"]
                and pre_enroll["status"] == "ENROLLMENT_REQUIRED"
                and pre_enroll["existing_volume"] is True
                and pre_enroll["actual_volume"] == expected_vol
                and pre_enroll["bootstrap_authentication"] == "PASS"
                and all(s == "MISSING" for s in pre_enroll["roles"].values())
                and pre_enroll["ownership"]["bootstrap_owned_count"] == 23
                and pre_enroll["migration"]["current_revision"] == LEGACY_REVISION
                and pre_enroll["mutation_performed"] is False,
                "existing_volume_upgrade",
                "preflight_before_enrollment",
            )
            # Confirm preflight performed zero mutation on records
            _require(
                _snapshot_ml_records(legacy_boot_url) == before_ml,
                "existing_volume_upgrade",
                "preflight_no_mutation",
            )

            # Explicitly run real deploy/ml-compose-postgres.sh inside container
            legacy_cid = _postgres_container_id(legacy_project, stage="existing_volume_upgrade")
            _run_cmd(
                [
                    "docker",
                    "exec",
                    "--user",
                    "postgres",
                    "-e",
                    "PGHOST=127.0.0.1",
                    legacy_cid,
                    "/docker-entrypoint-initdb.d/15-ml-identity.sh",
                ],
                timeout=30.0,
                stage="existing_volume_upgrade",
                category="SCENARIO_ASSERTION_FAILED",
            )

            # Preflight after enrollment, before migration -> MIGRATION_REQUIRED
            post_enroll, code_post_enroll = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                code_post_enroll == vlu.STATUS_EXIT_CODES["MIGRATION_REQUIRED"]
                and post_enroll["status"] == "MIGRATION_REQUIRED"
                and all(s == "OK" for s in post_enroll["roles"].values())
                and post_enroll["ownership"]["bootstrap_owned_count"] == 0
                and post_enroll["migration"]["current_revision"] == LEGACY_REVISION,
                "existing_volume_upgrade",
                "preflight_after_enrollment",
            )

            # Run real Alembic upgrade head + real runtime & identity grants as ml_db_migrator
            legacy_migrator_url = (
                f"postgresql+psycopg://ml_db_migrator:{legacy_env_vals['ML_DB_MIGRATOR_PASSWORD']}"
                f"@127.0.0.1:{legacy_port}/ml"
            )
            _run_alembic(legacy_migrator_url, "head")
            _apply_compose_grants(
                legacy_cid,
                legacy_env_vals["ML_DB_MIGRATOR_PASSWORD"],
                stage="existing_volume_upgrade",
            )

            # Final preflight after upgrade -> READY
            post_upgrade, code_post_upgrade = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                code_post_upgrade == 0
                and post_upgrade["status"] == "READY"
                and post_upgrade["migration"]["current_revision"] == TARGET_HEAD
                and post_upgrade["ownership"]["bootstrap_owned_count"] == 0,
                "existing_volume_upgrade",
                "preflight_ready_after_upgrade",
            )

            # Verify ML records preserved via ml_db_runtime TCP login
            legacy_runtime_url = (
                f"postgresql+psycopg://ml_db_runtime:{legacy_env_vals['ML_DB_RUNTIME_PASSWORD']}"
                f"@127.0.0.1:{legacy_port}/ml"
            )
            after_ml = _snapshot_ml_records(legacy_runtime_url)
            _require(after_ml == before_ml, "existing_volume_upgrade", "ml_data_preservation")

            # Verify all 7 roles TCP authentication and allowed/forbidden SQL operations
            report["role_privilege_matrix"] = _verify_all_seven_roles_tcp_and_privileges(
                legacy_port, legacy_env_vals, stage="existing_volume_upgrade"
            )

            # ------------------------------------------------------------------
            # 4. Identity Account Preservation + Repeated Preflight Idempotency
            # ------------------------------------------------------------------
            current_stage = "identity_preservation"
            synth_user_pw = "SynthUpgradePass!2026"
            op_url = (
                f"postgresql+psycopg://ml_identity_operator:"
                f"{legacy_env_vals['ML_IDENTITY_OPERATOR_PASSWORD']}@127.0.0.1:{legacy_port}/ml"
            )
            mgmt_url = (
                f"postgresql+psycopg://ml_identity_management:"
                f"{legacy_env_vals['ML_IDENTITY_MANAGEMENT_PASSWORD']}@127.0.0.1:{legacy_port}/ml"
            )
            before_identity = asyncio.run(
                _provision_and_verify_identity(
                    operator_url=op_url,
                    management_url=mgmt_url,
                    jwt_secret=legacy_env_vals["APP_JWT_SECRET"],
                    user_password=synth_user_pw,
                )
            )
            # Recreate postgres preserving volume, re-enroll matching creds, repeat preflight.
            _run_cmd(
                [
                    *_compose_cmd(legacy_project, legacy_new_env, legacy_new_files),
                    "up",
                    "-d",
                    "--no-deps",
                    "--force-recreate",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "postgres",
                ],
                timeout=130.0,
                cwd=ROOT,
                stage="identity_preservation",
                category="POSTGRES_NOT_READY",
            )
            _wait_postgres_tcp(
                legacy_port, legacy_env_vals["ML_DB_PASSWORD"], stage="identity_preservation"
            )
            recreated_cid = _postgres_container_id(legacy_project, stage="identity_preservation")
            _run_cmd(
                [
                    "docker",
                    "exec",
                    "--user",
                    "postgres",
                    "-e",
                    "PGHOST=127.0.0.1",
                    recreated_cid,
                    "/docker-entrypoint-initdb.d/15-ml-identity.sh",
                ],
                timeout=30.0,
                stage="identity_preservation",
                category="SCENARIO_ASSERTION_FAILED",
            )
            rep_1, code_1 = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            rep_2, code_2 = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                code_1 == 0
                and code_2 == 0
                and rep_1["status"] == "READY"
                and rep_2["status"] == "READY"
                and rep_1["mutation_performed"] is False
                and rep_2["mutation_performed"] is False,
                "identity_preservation",
                "repeated_preflight_idempotent",
            )
            after_identity = asyncio.run(
                _reverify_identity_login(
                    management_url=mgmt_url,
                    jwt_secret=legacy_env_vals["APP_JWT_SECRET"],
                    user_password=synth_user_pw,
                )
            )
            _require(
                after_identity["user_id"] == before_identity["user_id"]
                and after_identity["tenant_id"] == before_identity["tenant_id"]
                and after_identity["normalized_username"] == before_identity["normalized_username"]
                and after_identity["permissions"] == before_identity["permissions"]
                and after_identity["login_authenticated"] is True,
                "identity_preservation",
                "identity_preserved",
            )
            final_vol = _volume_metadata(expected_vol, stage="identity_preservation")
            _require(
                final_vol == initial_vol and _snapshot_ml_records(legacy_runtime_url) == before_ml,
                "identity_preservation",
                "volume_and_ml_preserved",
            )

            report["existing_volume_upgrade"] = {
                "fixture_type": "real-postgres17-named-volume",
                "legacy_contract_represented": (
                    "pre-PostgreSQL-Identity local Compose volume (bootstrap ml only, Alembic 0011)"
                ),
                "initial_volume": initial_vol,
                "final_volume": final_vol,
                "volume_preserved": final_vol == initial_vol,
                "initial_migration_revision": LEGACY_REVISION,
                "final_migration_revision": TARGET_HEAD,
                "preflight_before_enrollment": pre_enroll["status"],
                "preflight_after_enrollment": post_enroll["status"],
                "preflight_after_migrate": post_upgrade["status"],
                "repeated_preflight_statuses": [rep_1["status"], rep_2["status"]],
                "ml_data_before": before_ml,
                "ml_data_after": after_ml,
                "ml_data_preserved": after_ml == before_ml,
                "result": "PASS",
            }
            report["identity_preservation"] = {
                "before": before_identity,
                "after": after_identity,
                "preserved": True,
                "result": "PASS",
            }
            print("[PASS] existing_volume_upgrade_and_preservation", flush=True)

            # ------------------------------------------------------------------
            # 5. Real PostgreSQL Negative / Fail-Closed Scenarios
            # ------------------------------------------------------------------
            current_stage = "negative_scenarios"

            # 5a. Wrong bootstrap password -> CREDENTIAL_MISMATCH
            wrong_boot_vals = {**legacy_env_vals, "ML_DB_PASSWORD": secrets.token_hex(18)}
            wrong_boot_env = _write_private_env(tmp_path / ".env.wrong.boot", wrong_boot_vals)
            r_wb, c_wb = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(wrong_boot_env,),
                compose_files=legacy_new_files,
            )
            _require(
                c_wb == vlu.STATUS_EXIT_CODES["CREDENTIAL_MISMATCH"]
                and r_wb["status"] == "CREDENTIAL_MISMATCH"
                and r_wb["bootstrap_authentication"] == "FAIL",
                "negative_scenarios",
                "wrong_bootstrap_password",
            )
            report["negative_scenarios"].append(
                {
                    "scenario": "wrong_bootstrap_password",
                    "expected": "CREDENTIAL_MISMATCH",
                    "actual": r_wb["status"],
                    "reason": r_wb["reason"],
                    "mutation_performed": r_wb["mutation_performed"],
                    "result": "PASS",
                }
            )

            # 5b. Wrong runtime role password -> CREDENTIAL_MISMATCH & NO automatic rotation
            wrong_rt_vals = {**legacy_env_vals, "ML_DB_RUNTIME_PASSWORD": secrets.token_hex(18)}
            wrong_rt_env = _write_private_env(tmp_path / ".env.wrong.rt", wrong_rt_vals)
            r_wrt, c_wrt = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(wrong_rt_env,),
                compose_files=legacy_new_files,
            )
            _require(
                c_wrt == vlu.STATUS_EXIT_CODES["CREDENTIAL_MISMATCH"]
                and r_wrt["status"] == "CREDENTIAL_MISMATCH"
                and r_wrt["roles"]["ml_db_runtime"] == "AUTH_FAILED",
                "negative_scenarios",
                "wrong_runtime_password",
            )
            # Confirm original password STILL works (zero rotation!)
            r_still_ok, c_still_ok = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(c_still_ok == 0 and r_still_ok["status"] == "READY", "negative_scenarios")
            report["negative_scenarios"].append(
                {
                    "scenario": "wrong_runtime_role_password_no_rotation",
                    "expected": "CREDENTIAL_MISMATCH",
                    "actual": r_wrt["status"],
                    "reason": r_wrt["reason"],
                    "mutation_performed": r_wrt["mutation_performed"],
                    "original_password_retained": True,
                    "result": "PASS",
                }
            )

            # 5c. Wrong explicit volume target -> TARGET_MISMATCH
            r_wvol, c_wvol = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
                explicit_volume_name="unrelated_other_volume",
            )
            _require(
                c_wvol == vlu.STATUS_EXIT_CODES["TARGET_MISMATCH"]
                and r_wvol["status"] == "TARGET_MISMATCH"
                and r_wvol["reason"] == "DATA_VOLUME_MISMATCH",
                "negative_scenarios",
                "wrong_volume_target",
            )
            report["negative_scenarios"].append(
                {
                    "scenario": "wrong_volume_target",
                    "expected": "TARGET_MISMATCH",
                    "actual": r_wvol["status"],
                    "reason": r_wvol["reason"],
                    "mutation_performed": r_wvol["mutation_performed"],
                    "result": "PASS",
                }
            )

            # 5d. Unexpected privileged role (SUPERUSER) -> UNSAFE_ROLE_CONFIGURATION + enroll fail
            boot_engine = sa.create_engine(legacy_boot_url, connect_args={"connect_timeout": 5})
            try:
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("ALTER ROLE ml_db_runtime SUPERUSER")
                r_sup, c_sup = vlu.run_preflight(
                    profile="compose",
                    project_dir=ROOT,
                    project_name=legacy_project,
                    env_files=(legacy_new_env,),
                    compose_files=legacy_new_files,
                )
                enroll_fail_sup = subprocess.run(
                    [
                        "docker",
                        "exec",
                        "--user",
                        "postgres",
                        "-e",
                        "PGHOST=127.0.0.1",
                        recreated_cid,
                        "/docker-entrypoint-initdb.d/15-ml-identity.sh",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=20.0,
                    check=False,
                )
                _require(
                    c_sup == vlu.STATUS_EXIT_CODES["UNSAFE_ROLE_CONFIGURATION"]
                    and r_sup["status"] == "UNSAFE_ROLE_CONFIGURATION"
                    and r_sup["roles"]["ml_db_runtime"] == "UNSAFE_ATTRIBUTES"
                    and enroll_fail_sup.returncode != 0,
                    "negative_scenarios",
                    "unexpected_privileged_role",
                )
                report["negative_scenarios"].append(
                    {
                        "scenario": "unexpected_privileged_role",
                        "expected": "UNSAFE_ROLE_CONFIGURATION",
                        "actual": r_sup["status"],
                        "reason": r_sup["reason"],
                        "enrollment_rejected_transactionally": enroll_fail_sup.returncode != 0,
                        "mutation_performed": r_sup["mutation_performed"],
                        "result": "PASS",
                    }
                )
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("ALTER ROLE ml_db_runtime NOSUPERUSER")

                # 5e. Unexpected role membership -> UNSAFE_ROLE_CONFIGURATION
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("GRANT ml_db_runtime TO ml_identity_gateway")
                r_mem, c_mem = vlu.run_preflight(
                    profile="compose",
                    project_dir=ROOT,
                    project_name=legacy_project,
                    env_files=(legacy_new_env,),
                    compose_files=legacy_new_files,
                )
                _require(
                    c_mem == vlu.STATUS_EXIT_CODES["UNSAFE_ROLE_CONFIGURATION"]
                    and r_mem["status"] == "UNSAFE_ROLE_CONFIGURATION"
                    and r_mem["roles"]["ml_identity_gateway"] == "UNSAFE_ATTRIBUTES",
                    "negative_scenarios",
                    "unexpected_role_membership",
                )
                report["negative_scenarios"].append(
                    {
                        "scenario": "unexpected_role_membership",
                        "expected": "UNSAFE_ROLE_CONFIGURATION",
                        "actual": r_mem["status"],
                        "reason": r_mem["reason"],
                        "mutation_performed": r_mem["mutation_performed"],
                        "result": "PASS",
                    }
                )
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("REVOKE ml_db_runtime FROM ml_identity_gateway")

                # 5f. Unexpected object ownership -> UNSAFE_ROLE_CONFIGURATION + enroll rejects
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("CREATE ROLE rogue_owner NOLOGIN")
                    conn.exec_driver_sql("ALTER TABLE public.ml_tenants OWNER TO rogue_owner")
                r_own, c_own = vlu.run_preflight(
                    profile="compose",
                    project_dir=ROOT,
                    project_name=legacy_project,
                    env_files=(legacy_new_env,),
                    compose_files=legacy_new_files,
                )
                enroll_fail_own = subprocess.run(
                    [
                        "docker",
                        "exec",
                        "--user",
                        "postgres",
                        "-e",
                        "PGHOST=127.0.0.1",
                        recreated_cid,
                        "/docker-entrypoint-initdb.d/15-ml-identity.sh",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=20.0,
                    check=False,
                )
                _require(
                    c_own == vlu.STATUS_EXIT_CODES["UNSAFE_ROLE_CONFIGURATION"]
                    and r_own["status"] == "UNSAFE_ROLE_CONFIGURATION"
                    and "public.ml_tenants" in r_own["ownership"]["unexpected_objects"]
                    and enroll_fail_own.returncode != 0,
                    "negative_scenarios",
                    "unexpected_object_ownership",
                )
                report["negative_scenarios"].append(
                    {
                        "scenario": "unexpected_object_ownership",
                        "expected": "UNSAFE_ROLE_CONFIGURATION",
                        "actual": r_own["status"],
                        "reason": r_own["reason"],
                        "enrollment_rejected_transactionally": enroll_fail_own.returncode != 0,
                        "mutation_performed": r_own["mutation_performed"],
                        "result": "PASS",
                    }
                )
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql("ALTER TABLE public.ml_tenants OWNER TO ml_db_migrator")
                    conn.exec_driver_sql("DROP ROLE rogue_owner")

                # 5g. Unknown migration revision -> UNSAFE_ROLE_CONFIGURATION (no downgrade)
                with boot_engine.begin() as conn:
                    conn.exec_driver_sql(
                        "UPDATE public.alembic_version SET version_num = '9999_unknown'"
                    )
                r_unk, c_unk = vlu.run_preflight(
                    profile="compose",
                    project_dir=ROOT,
                    project_name=legacy_project,
                    env_files=(legacy_new_env,),
                    compose_files=legacy_new_files,
                )
                _require(
                    c_unk == vlu.STATUS_EXIT_CODES["UNSAFE_ROLE_CONFIGURATION"]
                    and r_unk["status"] == "UNSAFE_ROLE_CONFIGURATION"
                    and r_unk["migration"]["state"] == "UNKNOWN",
                    "negative_scenarios",
                    "unknown_migration_revision",
                )
                report["negative_scenarios"].append(
                    {
                        "scenario": "unknown_migration_revision",
                        "expected": "UNSAFE_ROLE_CONFIGURATION",
                        "actual": r_unk["status"],
                        "reason": r_unk["reason"],
                        "mutation_performed": r_unk["mutation_performed"],
                        "result": "PASS",
                    }
                )
            finally:
                boot_engine.dispose()

            # 5h. Stopped Postgres container -> UNVERIFIED (NOT FRESH_INSTALL)
            _run_cmd(
                [
                    *_compose_cmd(legacy_project, legacy_new_env, legacy_new_files),
                    "stop",
                    "postgres",
                ],
                timeout=30.0,
                cwd=ROOT,
                stage="negative_scenarios",
                category="SCENARIO_ASSERTION_FAILED",
            )
            r_stop, c_stop = vlu.run_preflight(
                profile="compose",
                project_dir=ROOT,
                project_name=legacy_project,
                env_files=(legacy_new_env,),
                compose_files=legacy_new_files,
            )
            _require(
                c_stop == vlu.STATUS_EXIT_CODES["UNVERIFIED"]
                and r_stop["status"] == "UNVERIFIED"
                and r_stop["reason"] == "POSTGRES_CONTAINER_STOPPED"
                and r_stop["existing_volume"] is True,
                "negative_scenarios",
                "stopped_postgres_container",
            )
            report["negative_scenarios"].append(
                {
                    "scenario": "stopped_postgres_container",
                    "expected": "UNVERIFIED",
                    "actual": r_stop["status"],
                    "reason": r_stop["reason"],
                    "mutation_performed": r_stop["mutation_performed"],
                    "result": "PASS",
                }
            )
            print(
                f"[PASS] negative_scenarios ({len(report['negative_scenarios'])})",
                flush=True,
            )

    except UpgradeQualificationError as error:
        failure_stage = error.stage
        error_category = error.category
        scenario_id = error.scenario_id
        exit_code = 1
    except KeyboardInterrupt:
        failure_stage = current_stage
        error_category = "INTERRUPTED"
        exit_code = 130
    except Exception:
        failure_stage = current_stage
        error_category = "INTERNAL_ERROR"
        exit_code = 1
    finally:
        cleanup.verified = (
            cleanup.containers_removed and cleanup.volumes_removed and cleanup.networks_removed
        )

    report["cleanup"] = cleanup.as_dict()
    if exit_code == 0 and not cleanup.verified:
        failure_stage = "cleanup"
        error_category = "CLEANUP_INCOMPLETE"
        exit_code = 1

    if exit_code == 0:
        report["status"] = "PASS"
        report["exit_code"] = 0
    else:
        report["status"] = "FAIL"
        report["exit_code"] = exit_code
        report["failure_stage"] = failure_stage
        report["error_category"] = error_category
        report["scenario_id"] = scenario_id

    return report, exit_code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--postgres-image",
        default=os.environ.get("ML_POSTGRES_IMAGE", DEFAULT_POSTGRES_IMAGE),
        help="PostgreSQL image (default: postgres:17).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Optional path to write the sanitized JSON qualification report.",
    )
    args = parser.parse_args(argv)
    report, exit_code = execute_qualification(args.postgres_image)
    serialized = json.dumps(report, indent=2) + "\n"
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized)
    print(serialized, flush=True)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
