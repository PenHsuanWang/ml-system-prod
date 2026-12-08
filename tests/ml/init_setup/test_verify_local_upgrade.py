"""Deterministic unit regressions for read-only local upgrade preflight (IRH-PR04 WP3)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from bootstrap.init_config import (
    HYBRID_PASSWORDS,
    LOCAL_PASSWORDS,
    POSTGRES_ROLE_PASSWORDS,
    ROLE_SQL_INPUTS,
    ROLES,
)
from bootstrap.init_files import merge_env
from scripts import verify_local_upgrade as vlu


def _complete_compose_env() -> dict[str, str]:
    values = {key: f"secret-val-{idx}" for idx, key in enumerate(LOCAL_PASSWORDS)}
    values["APP_JWT_SECRET"] = "j" * 64
    values["ML_UID"] = "1000"
    values["ML_GID"] = "1000"
    return values


def _complete_hybrid_env(project: Path) -> tuple[dict[str, str], Path]:
    role_dir = project / ".local/ml-system/hybrid/roles"
    role_dir.mkdir(parents=True, mode=0o700)
    values = {key: f"hybrid-secret-{idx}" for idx, key in enumerate(HYBRID_PASSWORDS)}
    values["ML_HYBRID_PROJECT"] = "ml-hybrid-test01"
    values["ML_DEPLOYMENT_CONFIG_DIR"] = str(role_dir)

    def dsn(user: str, pw_key: str) -> str:
        return f"postgresql+psycopg://{user}:{values[pw_key]}@postgres:5432/ml"

    for role in ROLES:
        payload: dict[str, str] = {}
        if role == "migrate":
            payload["ML_DATABASE_URL"] = dsn("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD")
        else:
            payload["ML_DATABASE_URL"] = dsn("ml_db_runtime", "ML_DB_RUNTIME_PASSWORD")
        if role in ROLE_SQL_INPUTS and role in vlu.HYBRID_ROLE_EXPECTED_LOGIN:
            dsn_key, user, pw_key = vlu.HYBRID_ROLE_EXPECTED_LOGIN[role]
            payload[dsn_key] = dsn(user, pw_key)
        p = role_dir / f"{role}.json"
        p.write_text(json.dumps(payload))
        p.chmod(0o600)
    return values, role_dir


def _write_env(path: Path, values: dict[str, str]) -> Path:
    path.write_text(merge_env("", values))
    path.chmod(0o600)
    return path


def test_config_inspection_detects_missing_roles_empty_and_duplicates(tmp_path: Path) -> None:
    env_file = _write_env(tmp_path / ".env.ml", {"ML_DB_PASSWORD": "retained-boot-secret"})
    res = vlu.inspect_configuration(profile="compose", project_dir=tmp_path, env_files=(env_file,))
    assert not res.ok
    assert res.status == "UPGRADE_REQUIRED"
    assert set(POSTGRES_ROLE_PASSWORDS) <= set(res.missing_keys)

    dup = _complete_compose_env()
    dup["ML_DB_RUNTIME_PASSWORD"] = dup["ML_DB_MIGRATOR_PASSWORD"]
    _write_env(env_file, dup)
    res_dup = vlu.inspect_configuration(
        profile="compose", project_dir=tmp_path, env_files=(env_file,)
    )
    assert not res_dup.ok
    assert res_dup.duplicate_role_passwords is True


def test_hybrid_config_inspection_detects_external_host_and_password_drift(
    tmp_path: Path,
) -> None:
    values, role_dir = _complete_hybrid_env(tmp_path)
    env_file = _write_env(tmp_path / ".env.ml.hybrid", values)
    ok_res = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert ok_res.ok and ok_res.hybrid_roles_consistent is True

    # Password drift between .env.ml.hybrid and management.json -> CREDENTIAL_MISMATCH
    mgmt = role_dir / "management.json"
    data = json.loads(mgmt.read_text())
    data["APP_IDENTITY_DATABASE_URL"] = (
        "postgresql+psycopg://ml_identity_management:drifted-secret@postgres:5432/ml"
    )
    mgmt.write_text(json.dumps(data))
    drift_res = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert not drift_res.ok
    assert drift_res.status == "CREDENTIAL_MISMATCH"
    assert "drifted-secret" not in json.dumps(drift_res.hybrid_role_issues)

    # External Postgres host -> TARGET_MISMATCH (unsupported for local enrollment)
    data["APP_IDENTITY_DATABASE_URL"] = (
        "postgresql+psycopg://ml_identity_management:secret@external-pg.corp.invalid:5432/ml"
    )
    mgmt.write_text(json.dumps(data))
    ext_res = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert not ext_res.ok
    assert ext_res.status == "TARGET_MISMATCH"
    assert "external-pg.corp.invalid" not in json.dumps(ext_res.hybrid_role_issues)


def test_docker_target_does_not_treat_orphaned_volume_or_stopped_container_as_fresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    env = _complete_compose_env()

    # Case 1: Volume exists, zero containers -> UNVERIFIED (NOT FRESH_INSTALL)
    def fake_orphan(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        if args[:2] == ["docker", "context"]:
            return vlu.CommandResult(0, "default\n", "")
        if args[:2] == ["docker", "version"]:
            return vlu.CommandResult(0, "29.1.3\n", "")
        if args[:3] == ["docker", "volume", "inspect"]:
            return vlu.CommandResult(0, "[{}]", "")
        if args[:2] == ["docker", "ps"]:
            return vlu.CommandResult(0, "", "")
        raise AssertionError(f"Unexpected cmd: {args}")

    monkeypatch.setattr(vlu, "_run_subprocess", fake_orphan)
    orphan = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert orphan.status == "UNVERIFIED"
    assert orphan.reason == "EXISTING_VOLUME_NO_CONTAINER"
    assert orphan.existing_volume is True

    # Case 2: No container AND no volume -> FRESH_INSTALL
    def fake_fresh(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        if args[:3] == ["docker", "volume", "inspect"]:
            return vlu.CommandResult(1, "", "No such volume")
        return fake_orphan(args, **kwargs)

    monkeypatch.setattr(vlu, "_run_subprocess", fake_fresh)
    fresh = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert fresh.status == "FRESH_INSTALL"
    assert fresh.existing_volume is False

    # Case 3: Wrong mounted volume -> TARGET_MISMATCH
    def fake_wrong_vol(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        if args[:2] == ["docker", "ps"]:
            return vlu.CommandResult(0, "cid123\n", "")
        if args[:2] == ["docker", "inspect"]:
            payload = [
                {
                    "Config": {
                        "Labels": {
                            "com.docker.compose.project": "ml-test",
                            "com.docker.compose.service": "postgres",
                        },
                        "Env": [],
                    },
                    "Mounts": [
                        {
                            "Type": "volume",
                            "Name": "unrelated_other_volume",
                            "Destination": "/var/lib/postgresql/data",
                        }
                    ],
                    "State": {"Running": True},
                }
            ]
            return vlu.CommandResult(0, json.dumps(payload), "")
        return fake_orphan(args, **kwargs)

    monkeypatch.setattr(vlu, "_run_subprocess", fake_wrong_vol)
    mismatch = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert mismatch.status == "TARGET_MISMATCH"
    assert mismatch.reason == "DATA_VOLUME_MISMATCH"


def test_postgres_inspection_scenarios_and_no_secret_leakage() -> None:
    env = _complete_compose_env()
    known_revs = frozenset({"0011_training_liveness", "0012_identity"})

    # 1. Bootstrap auth failed -> CREDENTIAL_MISMATCH
    def fail_boot(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        return vlu.CommandResult(2, "", "psql: error: FATAL: password authentication failed")

    res_boot = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=fail_boot,
    )
    assert res_boot["status"] == "CREDENTIAL_MISMATCH"
    assert res_boot["bootstrap_authentication"] == "FAIL"

    # 2. Missing roles + bootstrap-owned objects -> ENROLLMENT_REQUIRED
    def missing_roles_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if "pg_catalog.pg_roles" in sql:
            return vlu.CommandResult(0, "", "")
        if "pg_catalog.pg_class" in sql:
            return vlu.CommandResult(0, "public|alembic_version|r|ml\npublic|ml_tenants|r|ml\n", "")
        if "alembic_version" in sql:
            return vlu.CommandResult(0, "0011_training_liveness\n", "")
        raise AssertionError(sql)

    res_miss = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=missing_roles_q,
    )
    assert res_miss["status"] == "ENROLLMENT_REQUIRED"
    assert res_miss["ownership"]["bootstrap_owned_count"] == 2
    assert res_miss["migration"]["state"] == "OLDER_COMPATIBLE"
    assert all(v == "MISSING" for v in res_miss["roles"].values())

    # 3. Superuser role -> UNSAFE_ROLE_CONFIGURATION
    def super_role_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if "pg_catalog.pg_roles" in sql:
            return vlu.CommandResult(0, "ml_db_runtime|t|t|f|f|f|f|f|0\n", "")
        if "pg_catalog.pg_class" in sql:
            return vlu.CommandResult(0, "", "")
        return vlu.CommandResult(0, "", "")

    res_unsafe = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=super_role_q,
    )
    assert res_unsafe["status"] == "UNSAFE_ROLE_CONFIGURATION"
    assert res_unsafe["roles"]["ml_db_runtime"] == "UNSAFE_ATTRIBUTES"

    # 4. Unknown migration revision -> UNSAFE_ROLE_CONFIGURATION
    def unknown_rev_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if "pg_catalog.pg_roles" in sql:
            lines = [f"{name}|t|f|f|f|f|f|f|0" for name in vlu.LOCAL_ROLE_NAMES]
            return vlu.CommandResult(0, "\n".join(lines) + "\n", "")
        if sql == "SELECT 1;":
            return vlu.CommandResult(0, "1\n", "")
        if "pg_catalog.pg_class" in sql:
            return vlu.CommandResult(0, "public|alembic_version|r|ml_db_migrator\n", "")
        if "alembic_version" in sql:
            return vlu.CommandResult(0, "9999_future_unknown\n", "")
        raise AssertionError(sql)

    res_unk = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=unknown_rev_q,
    )
    assert res_unk["status"] == "UNSAFE_ROLE_CONFIGURATION"
    assert res_unk["migration"]["state"] == "UNKNOWN"

    # Verify zero configured passwords appear in any serialized report
    blob = json.dumps([res_boot, res_miss, res_unsafe, res_unk])
    for secret_val in env.values():
        if secret_val.startswith("secret-val-") or secret_val == "j" * 64:
            assert secret_val not in blob


def test_run_preflight_rejects_unsupported_profile(tmp_path: Path) -> None:
    report, code = vlu.run_preflight(profile="external", project_dir=tmp_path)
    assert code == vlu.STATUS_EXIT_CODES["TARGET_MISMATCH"]
    assert report["status"] == "TARGET_MISMATCH"
    assert report["mutation_performed"] is False


def test_qualify_local_upgrade_handles_interrupt_and_cleanup_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from scripts import qualify_local_upgrade as qlu

    cleaned: list[str] = []

    def fake_run_cmd(args: list[str], **kwargs: Any):
        return vlu.CommandResult(0, "29.1.3\n", "")

    def fake_preflight(**kwargs: Any):
        return (
            {
                "status": "FRESH_INSTALL",
                "existing_volume": False,
                "mutation_performed": False,
            },
            0,
        )

    def fake_cleanup(project_name: str, env_file, compose_files, cleanup):
        cleaned.append(project_name)
        cleanup.volumes_removed = False

    monkeypatch.setattr(qlu, "_run_cmd", fake_run_cmd)
    monkeypatch.setattr(qlu.vlu, "run_preflight", fake_preflight)
    monkeypatch.setattr(qlu, "_cleanup_project", fake_cleanup)

    def interrupt_wait(*args: Any, **kwargs: Any) -> str:
        raise KeyboardInterrupt()

    monkeypatch.setattr(qlu, "_wait_postgres_tcp", interrupt_wait)
    report, code = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code == 130
    assert report["status"] == "FAIL"
    assert report["error_category"] == "INTERRUPTED"
    assert len(cleaned) == 1
    assert report["cleanup"]["verified"] is False
