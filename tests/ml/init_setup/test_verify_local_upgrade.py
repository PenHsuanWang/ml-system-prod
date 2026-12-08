"""Deterministic unit & fault-injection regressions for IRH-PR04 preflight and harness (F01-F09)."""

from __future__ import annotations

import json
import os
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
from scripts import qualify_local_upgrade as qlu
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


def _local_docker_ok_handler(
    *,
    vol_ls: vlu.CommandResult,
    vol_inspect: vlu.CommandResult | None = None,
    ps_res: vlu.CommandResult | None = None,
    ctr_inspect: vlu.CommandResult | None = None,
    context_host: str = "unix:///var/run/docker.sock",
):
    def fake_run(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        if args[:2] == ["docker", "context"] and args[2] == "show":
            return vlu.CommandResult(0, "default\n", "")
        if args[:2] == ["docker", "context"] and args[2] == "inspect":
            return vlu.CommandResult(0, f"{context_host}\n", "")
        if args[:2] == ["docker", "version"]:
            return vlu.CommandResult(0, "29.1.3\n", "")
        if args[:3] == ["docker", "volume", "ls"]:
            return vol_ls
        if args[:3] == ["docker", "volume", "inspect"]:
            assert vol_inspect is not None
            return vol_inspect
        if args[:2] == ["docker", "ps"]:
            return ps_res if ps_res is not None else vlu.CommandResult(0, "", "")
        if args[:2] == ["docker", "inspect"]:
            assert ctr_inspect is not None
            return ctr_inspect
        raise AssertionError(f"Unexpected cmd: {args}")

    return fake_run


# ---------------------------------------------------------------------------
# F01 — Fail-closed Docker Target, Endpoint & Volume Verification
# ---------------------------------------------------------------------------


def test_f01_failed_or_malformed_volume_inspection_never_produces_fresh_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    env = _complete_compose_env()

    # 1. Volume ls permission/daemon failure -> UNVERIFIED (NOT FRESH_INSTALL)
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(vol_ls=vlu.CommandResult(1, "", "permission denied")),
    )
    res_perm = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_perm.status == "UNVERIFIED"
    assert res_perm.volume_state == "UNKNOWN"

    # 2. Volume ls timeout -> UNVERIFIED
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(vol_ls=vlu.CommandResult(124, "", "", timed_out=True)),
    )
    res_to = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_to.status == "UNVERIFIED"
    assert res_to.reason == "DOCKER_VOLUME_INSPECT_TIMEOUT"

    # 3. Malformed volume inspect response -> UNVERIFIED
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vlu.CommandResult(0, "not-json", ""),
        ),
    )
    res_bad = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_bad.status == "UNVERIFIED"
    assert res_bad.reason == "DOCKER_VOLUME_INSPECT_MALFORMED"

    # 4. Volume owned by another project -> TARGET_MISMATCH
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vlu.CommandResult(
                0,
                json.dumps(
                    [
                        {
                            "Name": "ml-test_app-db",
                            "Labels": {"com.docker.compose.project": "other-project"},
                        }
                    ]
                ),
                "",
            ),
        ),
    )
    res_owner = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_owner.status == "TARGET_MISMATCH"
    assert res_owner.reason == "VOLUME_OWNERSHIP_MISMATCH"

    # 5. Confirmed absent volume + zero containers -> FRESH_INSTALL
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(vol_ls=vlu.CommandResult(0, "", "")),
    )
    res_fresh = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_fresh.status == "FRESH_INSTALL"
    assert res_fresh.volume_state == "ABSENT_CONFIRMED"
    assert res_fresh.existing_volume is False

    # 6. Existing detached volume -> UNVERIFIED (NOT FRESH_INSTALL)
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vlu.CommandResult(
                0,
                json.dumps(
                    [
                        {
                            "Name": "ml-test_app-db",
                            "Labels": {"com.docker.compose.project": "ml-test"},
                        }
                    ]
                ),
                "",
            ),
        ),
    )
    res_detach = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_detach.status == "UNVERIFIED"
    assert res_detach.reason == "EXISTING_VOLUME_NO_CONTAINER"
    assert res_detach.volume_state == "PRESENT"


def test_f01_remote_docker_endpoint_and_explicit_volume_and_pgdata_fail_closed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    env = _complete_compose_env()

    # Remote DOCKER_HOST -> UNVERIFIED
    monkeypatch.setenv("DOCKER_HOST", "tcp://10.255.255.1:2376")
    res_host = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_host.status == "UNVERIFIED"
    assert res_host.reason == "UNSUPPORTED_REMOTE_DOCKER_TARGET"
    monkeypatch.delenv("DOCKER_HOST", raising=False)

    # Remote Docker context -> UNVERIFIED
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "", ""),
            context_host="ssh://ops@remote-host.example.invalid",
        ),
    )
    res_ctx = vlu.inspect_docker_target(
        project_name="ml-test", expected_volume="ml-test_app-db", dotenv=env, timeout=10.0
    )
    assert res_ctx.status == "UNVERIFIED"
    assert res_ctx.reason == "UNSUPPORTED_REMOTE_DOCKER_TARGET"

    # Compose explicit_volume_name disagrees with rendered Compose volume -> TARGET_MISMATCH
    rendered = {
        "services": {
            "postgres": {
                "environment": {
                    "POSTGRES_DB": "ml",
                    "POSTGRES_USER": "ml",
                    "POSTGRES_PASSWORD": env["ML_DB_PASSWORD"],
                    **{k: env[k] for k in POSTGRES_ROLE_PASSWORDS},
                },
                "volumes": [
                    {"type": "volume", "source": "app-db", "target": "/var/lib/postgresql/data"},
                    {"type": "bind", "source": "s", "target": vlu.ENROLL_SCRIPT_DEST},
                    {"type": "bind", "source": "q", "target": vlu.ENROLL_SQL_DEST},
                ],
            }
        },
        "volumes": {"app-db": {"name": "custom-proj_app-db"}},
    }
    monkeypatch.setattr(
        vlu, "_run_subprocess", lambda *a, **kw: vlu.CommandResult(0, json.dumps(rendered), "")
    )
    mismatch = vlu.inspect_compose(
        profile="compose",
        project_dir=tmp_path,
        project_name="custom-proj",
        env_files=(tmp_path / ".env.ml",),
        compose_files=(tmp_path / "compose.ml.yaml",),
        compose_profiles=(),
        dotenv=env,
        explicit_volume_name="wrong_volume_name",
        hybrid_role_dir=None,
        timeout=10.0,
    )
    assert not mismatch.ok
    assert mismatch.status == "TARGET_MISMATCH"
    assert mismatch.reason == "EXPLICIT_VOLUME_MISMATCH_COMPOSE"

    # Unsupported PGDATA outside /var/lib/postgresql/data -> TARGET_MISMATCH
    rendered["services"]["postgres"]["environment"]["PGDATA"] = "/tmp/other-pgdata"
    bad_pgdata = vlu.inspect_compose(
        profile="compose",
        project_dir=tmp_path,
        project_name="custom-proj",
        env_files=(tmp_path / ".env.ml",),
        compose_files=(tmp_path / "compose.ml.yaml",),
        compose_profiles=(),
        dotenv=env,
        explicit_volume_name="custom-proj_app-db",
        hybrid_role_dir=None,
        timeout=10.0,
    )
    assert not bad_pgdata.ok
    assert bad_pgdata.status == "TARGET_MISMATCH"
    assert bad_pgdata.reason == "UNSUPPORTED_PGDATA_PATH"


# ---------------------------------------------------------------------------
# F02 — Effective DSN, Hybrid Required Fields, Compose DB & Secret Mounts
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("dsn", "expected_issue"),
    [
        ("postgresql+psycopg://ml_db_runtime:pw@postgres:5432/ml", None),
        ("postgresql+psycopg://ml_db_runtime:pw@external.invalid:5432/ml", "external_target"),
        (
            "postgresql+psycopg://ml_db_runtime:pw@postgres:5432/ml?host=evil.invalid",
            "forbidden_query_or_fragment",
        ),
        (
            "postgresql+psycopg://ml_db_runtime:pw@postgres:5432/ml?hostaddr=10.0.0.1",
            "forbidden_query_or_fragment",
        ),
        (
            "postgresql+psycopg://ml_db_runtime:pw@postgres:5432/ml?service=prod",
            "forbidden_query_or_fragment",
        ),
        ("postgresql+psycopg://ml_db_runtime:pw@postgres:badport/ml", "invalid_port_or_dsn"),
        ("postgresql+psycopg://ml_db_runtime:pw@postgres:5433/ml", "external_target"),
        ("postgresql+psycopg://wrong_role:pw@postgres:5432/ml", "wrong_role"),
        ("postgresql+psycopg://ml_db_runtime:wrong@postgres:5432/ml", "password_mismatch"),
    ],
)
def test_f02_strict_local_dsn_rejects_query_host_port_and_role_overrides(
    dsn: str, expected_issue: str | None
) -> None:
    assert vlu._check_local_dsn(dsn, "ml_db_runtime", "pw") == expected_issue


def test_f02_hybrid_requires_ml_database_url_and_verifies_secret_mounts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    values, role_dir = _complete_hybrid_env(tmp_path)
    env_file = _write_env(tmp_path / ".env.ml.hybrid", values)

    ok_res = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert ok_res.ok and ok_res.hybrid_roles_consistent is True

    # Removing required ML_DATABASE_URL from relay.json must NOT be skipped
    relay_path = role_dir / "relay.json"
    relay_orig = relay_path.read_text()
    relay_path.write_text("{}")
    miss_res = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert not miss_res.ok
    assert miss_res.status == "UPGRADE_REQUIRED"
    assert "relay:ML_DATABASE_URL:missing" in miss_res.hybrid_role_issues
    relay_path.write_text(relay_orig)

    # Removing required scoped identity DSN from management.json -> UPGRADE_REQUIRED
    mgmt_path = role_dir / "management.json"
    mgmt_data = json.loads(mgmt_path.read_text())
    del mgmt_data["APP_IDENTITY_DATABASE_URL"]
    mgmt_path.write_text(json.dumps(mgmt_data))
    miss_id = vlu.inspect_configuration(
        profile="hybrid", project_dir=tmp_path, env_files=(env_file,)
    )
    assert not miss_id.ok
    assert "management:APP_IDENTITY_DATABASE_URL:missing" in miss_id.hybrid_role_issues

    # Compose Hybrid secret mount pointing to wrong file -> TARGET_MISMATCH
    wrong_secret_rendered = {
        "services": {
            "postgres": {
                "environment": {
                    "POSTGRES_DB": "ml",
                    "POSTGRES_USER": "ml",
                    "POSTGRES_PASSWORD": values["ML_DB_PASSWORD"],
                    **{k: values[k] for k in POSTGRES_ROLE_PASSWORDS},
                },
                "volumes": [
                    {"type": "volume", "source": "app-db", "target": "/var/lib/postgresql/data"},
                    {"type": "bind", "source": "s", "target": vlu.ENROLL_SCRIPT_DEST},
                    {"type": "bind", "source": "q", "target": vlu.ENROLL_SQL_DEST},
                ],
            },
            "management": {"secrets": [{"source": "runtime_management", "target": "runtime.json"}]},
        },
        "secrets": {"runtime_management": {"file": str(tmp_path / "wrong-management.json")}},
        "volumes": {"app-db": {"name": "ml-hybrid-test01_app-db"}},
    }
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        lambda *a, **kw: vlu.CommandResult(0, json.dumps(wrong_secret_rendered), ""),
    )
    sec_res = vlu.inspect_compose(
        profile="hybrid",
        project_dir=tmp_path,
        project_name="ml-hybrid-test01",
        env_files=(env_file,),
        compose_files=(tmp_path / "compose.ml.hybrid.yaml",),
        compose_profiles=(),
        dotenv=values,
        explicit_volume_name=None,
        hybrid_role_dir=role_dir,
        timeout=10.0,
    )
    assert not sec_res.ok
    assert sec_res.status == "TARGET_MISMATCH"
    assert sec_res.reason == "HYBRID_SECRET_MOUNT_MISMATCH"


# ---------------------------------------------------------------------------
# F03 & F04 — SCRAM vs Trust Auth, Missing Head Objects, Privilege Timeout
# ---------------------------------------------------------------------------


def test_f03_trust_auth_rejection_and_f04_missing_object_and_privilege_timeout() -> None:
    env = _complete_compose_env()
    known_revs = frozenset({"0011_training_liveness", "0012_identity"})

    # F03: trust authentication rejected by PGREQUIREAUTH=scram-sha-256 -> UNVERIFIED
    def trust_reject(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        return vlu.CommandResult(
            2,
            "",
            'psql: error: authentication method requirement "scram-sha-256" failed',
        )

    res_trust = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=trust_reject,
    )
    assert res_trust["status"] == "UNVERIFIED"
    assert res_trust["reason"] == "AUTH_METHOD_NOT_SCRAM"
    assert res_trust["auth_mechanism"] == "UNVERIFIED"

    # F04: missing required migration-managed object at HEAD -> UNSAFE_ROLE_CONFIGURATION
    def missing_obj_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if sql == "SHOW data_directory;":
            return vlu.CommandResult(0, "/var/lib/postgresql/data\n", "")
        if "pg_catalog.pg_roles" in sql:
            return vlu.CommandResult(
                0, "\n".join(f"{r}|t|f|f|f|f|f|f|0" for r in vlu.LOCAL_ROLE_NAMES) + "\n", ""
            )
        if sql == "SELECT 1;":
            return vlu.CommandResult(0, "1\n", "")
        if "pg_catalog.pg_class" in sql:
            # Missing identity.users and other tables at HEAD!
            return vlu.CommandResult(0, "public|alembic_version|r|ml_db_migrator\n", "")
        if "alembic_version" in sql:
            return vlu.CommandResult(0, "0012_identity\n", "")
        raise AssertionError(sql)

    res_missing_obj = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=missing_obj_q,
    )
    assert res_missing_obj["status"] == "UNSAFE_ROLE_CONFIGURATION"
    assert res_missing_obj["reason"] == "MISSING_REQUIRED_MIGRATION_OBJECTS"
    assert "identity.users" in res_missing_obj["ownership"]["missing_objects"]

    # F04: privilege query timeout -> UNVERIFIED (NOT missing/forbidden grant!)
    all_owner_lines = [
        "schema|identity|n|ml_db_migrator",
        *(f"public|{t}|r|ml_db_migrator" for t in sorted(vlu.KNOWN_PUBLIC_TABLES)),
        *(f"identity|{t}|r|ml_db_migrator" for t in sorted(vlu.KNOWN_IDENTITY_TABLES)),
        *(f"identity|{v}|v|ml_db_migrator" for v in sorted(vlu.KNOWN_IDENTITY_VIEWS)),
    ]

    def timeout_priv_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if sql == "SHOW data_directory;":
            return vlu.CommandResult(0, "/var/lib/postgresql/data\n", "")
        if "pg_catalog.pg_roles" in sql:
            return vlu.CommandResult(
                0, "\n".join(f"{r}|t|f|f|f|f|f|f|0" for r in vlu.LOCAL_ROLE_NAMES) + "\n", ""
            )
        if sql == "SELECT 1;":
            return vlu.CommandResult(0, "1\n", "")
        if "pg_catalog.pg_class" in sql:
            return vlu.CommandResult(0, "\n".join(all_owner_lines) + "\n", "")
        if "alembic_version" in sql:
            return vlu.CommandResult(0, "0012_identity\n", "")
        if "FROM (VALUES" in sql:
            return vlu.CommandResult(124, "", "", timed_out=True)
        if "LIMIT 1;" in sql:
            if role == "ml_db_runtime" and "identity.users" in sql:
                return vlu.CommandResult(1, "", "ERROR: permission denied for schema identity")
            if role == "ml_identity_management" and "ml_tenants" in sql:
                return vlu.CommandResult(1, "", "ERROR: permission denied for table ml_tenants")
            if role in {
                "ml_identity_operator",
                "ml_identity_gateway",
                "ml_identity_serving",
                "ml_identity_builder",
            } and ("sessions" in sql or "login_attempts" in sql or "identity.users" in sql):
                if role == "ml_identity_operator" and "identity.users" in sql:
                    return vlu.CommandResult(0, "1\n", "")
                if (
                    role in {"ml_identity_gateway", "ml_identity_serving"}
                    and "v_active_sessions" in sql
                ):
                    return vlu.CommandResult(0, "1\n", "")
                return vlu.CommandResult(1, "", "ERROR: permission denied")
            return vlu.CommandResult(0, "1\n", "")
        raise AssertionError(sql)

    res_priv_to = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        query_fn=timeout_priv_q,
    )
    assert res_priv_to["status"] == "UNVERIFIED"
    assert res_priv_to["reason"] == "PRIVILEGE_QUERY_UNAVAILABLE"
    assert "catalog_contract" in res_priv_to["privileges"]["unverified_checks"]


# ---------------------------------------------------------------------------
# F06 — Qualification Harness Isolation, Conflict Check, Interrupt & Cleanup
# ---------------------------------------------------------------------------


def test_f06_qualification_blocks_remote_docker_and_project_conflicts_without_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Remote Docker endpoint fails closed before creating anything
    monkeypatch.setenv("DOCKER_HOST", "tcp://10.255.255.1:2376")
    report_remote, code_remote = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code_remote == 1
    assert report_remote["status"] == "FAIL"
    assert report_remote["failure_stage"] == "preflight"
    assert report_remote["error_category"] == "UNSUPPORTED_REMOTE_DOCKER_TARGET"
    monkeypatch.delenv("DOCKER_HOST", raising=False)

    # 2. Existing project conflict fails closed with ZERO cleanup deletions
    deleted: list[str] = []
    monkeypatch.setattr(qlu.vlu, "verify_local_docker_endpoint", lambda _t: (True, "default", None))

    def fake_conflict_cmd(args: list[str], **kwargs: Any):
        if args[:2] == ["docker", "ps"]:
            return vlu.CommandResult(0, "existing_cid\n", "")
        return vlu.CommandResult(0, "ok\n", "")

    monkeypatch.setattr(qlu, "_run_cmd", fake_conflict_cmd)
    monkeypatch.setattr(qlu, "_cleanup_project", lambda p, *a: deleted.append(p))
    report_conf, code_conf = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code_conf == 1
    assert report_conf["failure_stage"] == "preflight"
    assert report_conf["error_category"] == "PREFLIGHT_CONFLICT"
    assert deleted == []


def test_f06_qualification_scrubs_ambient_env_and_handles_interrupt_and_cleanup_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("COMPOSE_PROJECT_NAME", "unrelated-prod-project")
    monkeypatch.setenv("PGHOST", "10.255.255.1")
    monkeypatch.setenv("ML_DATABASE_URL", "postgresql+psycopg://u:p@10.255.255.1:5432/prod")

    cleaned: list[str] = []
    observed_inside: dict[str, str | None] = {}

    monkeypatch.setattr(qlu.vlu, "verify_local_docker_endpoint", lambda _t: (True, "default", None))
    monkeypatch.setattr(qlu, "_assert_no_project_conflicts", lambda _names: None)
    monkeypatch.setattr(qlu, "_run_cmd", lambda *a, **kw: vlu.CommandResult(0, "ok\n", ""))

    def fake_preflight(**kwargs: Any):
        observed_inside["COMPOSE_PROJECT_NAME"] = os.environ.get("COMPOSE_PROJECT_NAME")
        observed_inside["PGHOST"] = os.environ.get("PGHOST")
        observed_inside["ML_DATABASE_URL"] = os.environ.get("ML_DATABASE_URL")
        return (
            {
                "status": "FRESH_INSTALL",
                "volume_state": "ABSENT_CONFIRMED",
                "existing_volume": False,
                "mutation_performed": False,
            },
            0,
        )

    def fake_cleanup(project_name: str, env_file, compose_files, cleanup):
        cleaned.append(project_name)
        cleanup.volumes_removed = False

    monkeypatch.setattr(qlu.vlu, "run_preflight", fake_preflight)
    monkeypatch.setattr(qlu, "_cleanup_project", fake_cleanup)
    monkeypatch.setattr(
        qlu, "_wait_postgres_tcp", lambda *a, **kw: (_ for _ in ()).throw(KeyboardInterrupt())
    )

    report, code = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code == 130
    assert report["status"] == "FAIL"
    assert report["error_category"] == "INTERRUPTED"
    assert len(cleaned) == 1
    assert report["cleanup"]["verified"] is False
    # Ambient env was scrubbed during run AND restored after run
    assert observed_inside == {
        "COMPOSE_PROJECT_NAME": None,
        "PGHOST": None,
        "ML_DATABASE_URL": None,
    }
    assert os.environ["COMPOSE_PROJECT_NAME"] == "unrelated-prod-project"
    assert os.environ["PGHOST"] == "10.255.255.1"


def test_run_preflight_rejects_unsupported_profile(tmp_path: Path) -> None:
    report, code = vlu.run_preflight(profile="external", project_dir=tmp_path)
    assert code == vlu.STATUS_EXIT_CODES["TARGET_MISMATCH"]
    assert report["status"] == "TARGET_MISMATCH"
    assert report["mutation_performed"] is False


# ---------------------------------------------------------------------------
# F07 — Docker Endpoint Selector Resolution & Conflict Rejection
# ---------------------------------------------------------------------------


def test_f07_docker_endpoint_selectors_and_conflict_rejection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)

    # 1. Local DOCKER_HOST only -> PASS
    calls: list[list[str]] = []

    def fake_local_host(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        calls.append(args)
        if args[:2] == ["docker", "version"]:
            return vlu.CommandResult(0, "29.1.3\n", "")
        raise AssertionError(f"Unexpected cmd: {args}")

    monkeypatch.setenv("DOCKER_HOST", "unix:///var/run/docker.sock")
    monkeypatch.setattr(vlu, "_run_subprocess", fake_local_host)
    assert vlu.verify_local_docker_endpoint(10.0) == (True, "env:DOCKER_HOST", None)
    assert calls == [["docker", "version", "--format", "{{.Server.Version}}"]]
    monkeypatch.delenv("DOCKER_HOST", raising=False)

    # 2. Local DOCKER_CONTEXT only -> PASS (inspects that exact context, never calls context show)
    calls.clear()

    def fake_local_ctx(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        calls.append(args)
        if args[:3] == ["docker", "context", "inspect"] and args[3] == "local-dev":
            return vlu.CommandResult(0, "unix:///run/user/1000/docker.sock\n", "")
        if args[:2] == ["docker", "version"]:
            return vlu.CommandResult(0, "29.1.3\n", "")
        raise AssertionError(f"Unexpected cmd: {args}")

    monkeypatch.setenv("DOCKER_CONTEXT", "local-dev")
    monkeypatch.setattr(vlu, "_run_subprocess", fake_local_ctx)
    assert vlu.verify_local_docker_endpoint(10.0) == (True, "local-dev", None)
    assert calls[0][:4] == ["docker", "context", "inspect", "local-dev"]

    # 3. Remote DOCKER_CONTEXT -> UNSUPPORTED_REMOTE_DOCKER_TARGET (never contacts daemon)
    calls.clear()

    def fake_remote_ctx(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        calls.append(args)
        if args[:3] == ["docker", "context", "inspect"] and args[3] == "remote-prod":
            return vlu.CommandResult(0, "ssh://ops@remote.example.invalid\n", "")
        raise AssertionError(f"Must not contact daemon on remote context: {args}")

    monkeypatch.setenv("DOCKER_CONTEXT", "remote-prod")
    monkeypatch.setattr(vlu, "_run_subprocess", fake_remote_ctx)
    assert vlu.verify_local_docker_endpoint(10.0) == (
        False,
        "remote-prod",
        "UNSUPPORTED_REMOTE_DOCKER_TARGET",
    )
    assert len(calls) == 1

    # 4. Simultaneous local DOCKER_HOST and remote DOCKER_CONTEXT -> CONFLICTING (zero CLI calls)
    def forbid_all(args: list[str], **kwargs: Any) -> vlu.CommandResult:
        raise AssertionError(f"No Docker CLI call permitted on conflicting selectors: {args}")

    monkeypatch.setenv("DOCKER_HOST", "unix:///var/run/docker.sock")
    monkeypatch.setenv("DOCKER_CONTEXT", "remote-prod")
    monkeypatch.setattr(vlu, "_run_subprocess", forbid_all)
    assert vlu.verify_local_docker_endpoint(10.0) == (
        False,
        None,
        "CONFLICTING_DOCKER_ENDPOINT_SELECTORS",
    )

    # 5. Simultaneous local DOCKER_HOST and local DOCKER_CONTEXT -> still rejected fail-closed
    monkeypatch.setenv("DOCKER_CONTEXT", "default")
    assert vlu.verify_local_docker_endpoint(10.0) == (
        False,
        None,
        "CONFLICTING_DOCKER_ENDPOINT_SELECTORS",
    )

    # 6. Unverifiable selectors (whitespace DOCKER_HOST, malformed/unknown DOCKER_CONTEXT)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    monkeypatch.setenv("DOCKER_HOST", "   ")
    assert vlu.verify_local_docker_endpoint(10.0) == (False, None, "DOCKER_ENDPOINT_UNVERIFIED")
    monkeypatch.delenv("DOCKER_HOST", raising=False)

    monkeypatch.setenv("DOCKER_CONTEXT", "--bad-flag")
    assert vlu.verify_local_docker_endpoint(10.0) == (False, None, "DOCKER_ENDPOINT_UNVERIFIED")

    monkeypatch.setenv("DOCKER_CONTEXT", "missing-context")
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        lambda args, **kw: vlu.CommandResult(1, "", "context not found"),
    )
    assert vlu.verify_local_docker_endpoint(10.0) == (
        False,
        "missing-context",
        "DOCKER_ENDPOINT_UNVERIFIED",
    )


def test_f07_qualification_rejects_remote_and_conflicting_selectors_before_mutation_or_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mutating_or_docker_calls: list[list[str]] = []
    cleanup_calls: list[str] = []

    monkeypatch.setattr(
        qlu,
        "_run_cmd",
        lambda args, **kw: (mutating_or_docker_calls.append(args), vlu.CommandResult(0, "", ""))[1],
    )
    monkeypatch.setattr(qlu, "_cleanup_project", lambda p, *a: cleanup_calls.append(p))

    # Case A: Simultaneous local DOCKER_HOST + remote DOCKER_CONTEXT
    monkeypatch.setenv("DOCKER_HOST", "unix:///var/run/docker.sock")
    monkeypatch.setenv("DOCKER_CONTEXT", "remote-prod")
    rep_conflict, code_conflict = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code_conflict == 1
    assert rep_conflict["status"] == "FAIL"
    assert rep_conflict["failure_stage"] == "preflight"
    assert rep_conflict["error_category"] == "CONFLICTING_DOCKER_ENDPOINT_SELECTORS"
    assert mutating_or_docker_calls == []
    assert cleanup_calls == []

    # Case B: Remote DOCKER_CONTEXT only
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.setenv("DOCKER_CONTEXT", "remote-prod")
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        lambda args, **kw: (
            vlu.CommandResult(0, "tcp://10.255.255.9:2376\n", "")
            if args[:3] == ["docker", "context", "inspect"]
            else (_ for _ in ()).throw(AssertionError(f"Unexpected cmd: {args}"))
        ),
    )
    rep_remote, code_remote = qlu.execute_qualification(qlu.DEFAULT_POSTGRES_IMAGE)
    assert code_remote == 1
    assert rep_remote["status"] == "FAIL"
    assert rep_remote["failure_stage"] == "preflight"
    assert rep_remote["error_category"] == "UNSUPPORTED_REMOTE_DOCKER_TARGET"
    assert mutating_or_docker_calls == []
    assert cleanup_calls == []


# ---------------------------------------------------------------------------
# F08 — Complete Reference Compose Database & Scoped Identity Binding Coverage
# ---------------------------------------------------------------------------


def _reference_rendered_compose(
    env: dict[str, str],
    *,
    include_ingestion: bool = False,
    include_dataset_build: bool = False,
) -> dict[str, Any]:
    def dsn(user: str, pw_key: str) -> str:
        return f"postgresql+psycopg://{user}:{env[pw_key]}@postgres:5432/ml"

    runtime_dsn = dsn("ml_db_runtime", "ML_DB_RUNTIME_PASSWORD")
    services: dict[str, Any] = {
        "postgres": {
            "environment": {
                "POSTGRES_DB": "ml",
                "POSTGRES_USER": "ml",
                "POSTGRES_PASSWORD": env["ML_DB_PASSWORD"],
                **{k: env[k] for k in POSTGRES_ROLE_PASSWORDS},
            },
            "volumes": [
                {"type": "volume", "source": "app-db", "target": "/var/lib/postgresql/data"},
                {"type": "bind", "source": "s", "target": vlu.ENROLL_SCRIPT_DEST},
                {"type": "bind", "source": "q", "target": vlu.ENROLL_SQL_DEST},
            ],
        },
        "migrate": {
            "environment": {"ML_DATABASE_URL": dsn("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD")}
        },
        "management": {
            "environment": {
                "ML_DATABASE_URL": runtime_dsn,
                "APP_IDENTITY_DATABASE_URL": dsn(
                    "ml_identity_management", "ML_IDENTITY_MANAGEMENT_PASSWORD"
                ),
            }
        },
        "relay": {"environment": {"ML_DATABASE_URL": runtime_dsn}},
        "supervisor": {"environment": {"ML_DATABASE_URL": runtime_dsn}},
        "control": {
            "environment": {
                "ML_DATABASE_URL": runtime_dsn,
                "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL": dsn(
                    "ml_identity_serving", "ML_IDENTITY_SERVING_PASSWORD"
                ),
            }
        },
        "gateway": {
            "environment": {
                "ML_DATABASE_URL": runtime_dsn,
                "APP_IDENTITY_DATABASE_URL": dsn(
                    "ml_identity_gateway", "ML_IDENTITY_GATEWAY_PASSWORD"
                ),
            }
        },
    }
    if include_ingestion:
        services["ingestion-worker"] = {"environment": {"ML_DATABASE_URL": runtime_dsn}}
    if include_dataset_build:
        services["dataset-build-worker"] = {
            "environment": {
                "ML_DATABASE_URL": runtime_dsn,
                "APP_IDENTITY_DATABASE_URL": dsn(
                    "ml_identity_builder", "ML_IDENTITY_BUILDER_PASSWORD"
                ),
            }
        }
    return {"services": services, "volumes": {"app-db": {"name": "ml-ref_app-db"}}}


def test_f08_reference_compose_db_bindings_all_enabled_services_and_drift_detection() -> None:
    env = _complete_compose_env()

    # 1. Standard Reference configuration succeeds without optional workers enabled
    base = _reference_rendered_compose(env)
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=base, dotenv=env, hybrid_role_dir=None
    ) == (None, None)

    # 2. Optional ingestion-worker and dataset-build-worker succeed when enabled
    full = _reference_rendered_compose(env, include_ingestion=True, include_dataset_build=True)
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=full, dotenv=env, hybrid_role_dir=None
    ) == (None, None)

    # 3. Gateway Identity DSN drift rejected (host/query redirect and password drift)
    gw_drift = _reference_rendered_compose(env)
    gw_drift["services"]["gateway"]["environment"]["APP_IDENTITY_DATABASE_URL"] = (
        f"postgresql+psycopg://ml_identity_gateway:{env['ML_IDENTITY_GATEWAY_PASSWORD']}"
        "@postgres:5432/ml?host=evil.invalid"
    )
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=gw_drift, dotenv=env, hybrid_role_dir=None
    ) == ("TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT")

    gw_pw = _reference_rendered_compose(env)
    gw_pw["services"]["gateway"]["environment"]["APP_IDENTITY_DATABASE_URL"] = (
        "postgresql+psycopg://ml_identity_gateway:wrong-pass@postgres:5432/ml"
    )
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=gw_pw, dotenv=env, hybrid_role_dir=None
    ) == ("CREDENTIAL_MISMATCH", "COMPOSE_DB_PASSWORD_DRIFT")

    # 4. Control serving Identity DSN drift rejected
    ctrl_drift = _reference_rendered_compose(env)
    ctrl_drift["services"]["control"]["environment"]["ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"] = (
        f"postgresql+psycopg://ml_identity_gateway:{env['ML_IDENTITY_SERVING_PASSWORD']}"
        "@postgres:5432/ml"
    )
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=ctrl_drift, dotenv=env, hybrid_role_dir=None
    ) == ("TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT")

    # 5. Runtime service DB host or role drift rejected (relay, supervisor, optional workers)
    for svc_name in ("relay", "supervisor", "ingestion-worker", "dataset-build-worker"):
        drifted = _reference_rendered_compose(
            env, include_ingestion=True, include_dataset_build=True
        )
        drifted["services"][svc_name]["environment"]["ML_DATABASE_URL"] = (
            f"postgresql+psycopg://ml_db_migrator:{env['ML_DB_RUNTIME_PASSWORD']}@postgres:5432/ml"
        )
        assert vlu._verify_compose_db_bindings(
            profile="compose", rendered=drifted, dotenv=env, hybrid_role_dir=None
        ) == ("TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT")

        ext_host = _reference_rendered_compose(
            env, include_ingestion=True, include_dataset_build=True
        )
        ext_host["services"][svc_name]["environment"]["ML_DATABASE_URL"] = (
            f"postgresql+psycopg://ml_db_runtime:{env['ML_DB_RUNTIME_PASSWORD']}"
            "@external-pg.invalid:5432/ml"
        )
        assert vlu._verify_compose_db_bindings(
            profile="compose", rendered=ext_host, dotenv=env, hybrid_role_dir=None
        ) == ("TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT")

    # 6. Optional dataset-build-worker builder Identity DSN drift rejected when enabled
    bld_drift = _reference_rendered_compose(env, include_dataset_build=True)
    bld_drift["services"]["dataset-build-worker"]["environment"]["APP_IDENTITY_DATABASE_URL"] = (
        f"postgresql+psycopg://ml_identity_management:{env['ML_IDENTITY_BUILDER_PASSWORD']}"
        "@postgres:5432/ml"
    )
    assert vlu._verify_compose_db_bindings(
        profile="compose", rendered=bld_drift, dotenv=env, hybrid_role_dir=None
    ) == ("TARGET_MISMATCH", "COMPOSE_DB_CONFIG_DRIFT")


# ---------------------------------------------------------------------------
# F09 — Effective PostgreSQL Data Directory Consistency
# ---------------------------------------------------------------------------


def _container_inspect_json(
    env: dict[str, str],
    *,
    project: str = "ml-test",
    volume: str = "ml-test_app-db",
    pgdata: str | None = "/var/lib/postgresql/data",
    running: bool = True,
) -> str:
    ctr_env = [
        "POSTGRES_DB=ml",
        "POSTGRES_USER=ml",
        f"POSTGRES_PASSWORD={env['ML_DB_PASSWORD']}",
        *(f"{k}={env[k]}" for k in POSTGRES_ROLE_PASSWORDS),
    ]
    if pgdata is not None:
        ctr_env.append(f"PGDATA={pgdata}")
    return json.dumps(
        [
            {
                "Config": {
                    "Labels": {
                        "com.docker.compose.project": project,
                        "com.docker.compose.service": "postgres",
                    },
                    "Env": ctr_env,
                },
                "Mounts": [
                    {
                        "Type": "volume",
                        "Name": volume,
                        "Destination": "/var/lib/postgresql/data",
                    },
                    {"Type": "bind", "Destination": vlu.ENROLL_SCRIPT_DEST},
                    {"Type": "bind", "Destination": vlu.ENROLL_SQL_DEST},
                ],
                "State": {"Running": running},
            }
        ]
    )


def test_f09_pgdata_matching_paths_mismatched_subdirs_and_unavailable_evidence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    env = _complete_compose_env()
    vol_insp = vlu.CommandResult(
        0,
        json.dumps(
            [{"Name": "ml-test_app-db", "Labels": {"com.docker.compose.project": "ml-test"}}]
        ),
        "",
    )

    # 1. Matching stock default PGDATA (/var/lib/postgresql/data) -> target OK
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vol_insp,
            ps_res=vlu.CommandResult(0, "cid1\n", ""),
            ctr_inspect=vlu.CommandResult(0, _container_inspect_json(env), ""),
        ),
    )
    ok_default = vlu.inspect_docker_target(
        project_name="ml-test",
        expected_volume="ml-test_app-db",
        dotenv=env,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data",
    )
    assert ok_default.status is None
    assert ok_default.container_pgdata == "/var/lib/postgresql/data"

    # 2. Matching subdirectory inside named volume (with trailing slash normalization) -> OK
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vol_insp,
            ps_res=vlu.CommandResult(0, "cid1\n", ""),
            ctr_inspect=vlu.CommandResult(
                0, _container_inspect_json(env, pgdata="/var/lib/postgresql/data/pgdata/"), ""
            ),
        ),
    )
    ok_sub = vlu.inspect_docker_target(
        project_name="ml-test",
        expected_volume="ml-test_app-db",
        dotenv=env,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data/pgdata",
    )
    assert ok_sub.status is None
    assert ok_sub.container_pgdata == "/var/lib/postgresql/data/pgdata"

    # 3. Mismatched subdirectory between Compose and running container -> TARGET_MISMATCH
    mismatch_sub = vlu.inspect_docker_target(
        project_name="ml-test",
        expected_volume="ml-test_app-db",
        dotenv=env,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data",
    )
    assert mismatch_sub.status == "TARGET_MISMATCH"
    assert mismatch_sub.reason == "PGDATA_MISMATCH"

    # 4. Missing container PGDATA -> UNVERIFIED (unavailable directory evidence)
    monkeypatch.setattr(
        vlu,
        "_run_subprocess",
        _local_docker_ok_handler(
            vol_ls=vlu.CommandResult(0, "ml-test_app-db\n", ""),
            vol_inspect=vol_insp,
            ps_res=vlu.CommandResult(0, "cid1\n", ""),
            ctr_inspect=vlu.CommandResult(0, _container_inspect_json(env, pgdata=None), ""),
        ),
    )
    missing_ctr_pgdata = vlu.inspect_docker_target(
        project_name="ml-test",
        expected_volume="ml-test_app-db",
        dotenv=env,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data",
    )
    assert missing_ctr_pgdata.status == "UNVERIFIED"
    assert missing_ctr_pgdata.reason == "CONTAINER_PGDATA_UNAVAILABLE"

    # 5. Live PostgreSQL SHOW data_directory mismatch -> TARGET_MISMATCH
    known_revs = frozenset({"0011_training_liveness", "0012_identity"})

    def mismatched_dd_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if sql == "SHOW data_directory;":
            return vlu.CommandResult(0, "/var/lib/postgresql/data/other-subdir\n", "")
        raise AssertionError(sql)

    res_dd_mismatch = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data",
        query_fn=mismatched_dd_q,
    )
    assert res_dd_mismatch["status"] == "TARGET_MISMATCH"
    assert res_dd_mismatch["reason"] == "DATA_DIRECTORY_MISMATCH"
    assert res_dd_mismatch["actual_data_directory"] == "/var/lib/postgresql/data/other-subdir"

    # 6. Live PostgreSQL SHOW data_directory timeout/unavailable -> UNVERIFIED
    def unavailable_dd_q(_cid: str, *, role: str, password: str, sql: str, timeout: float):
        if "current_database()" in sql:
            return vlu.CommandResult(0, "ml|ml\n", "")
        if sql == "SHOW data_directory;":
            return vlu.CommandResult(124, "", "", timed_out=True)
        raise AssertionError(sql)

    res_dd_unavail = vlu.inspect_postgres(
        container_id="cid1",
        dotenv=env,
        alembic_head="0012_identity",
        known_revisions=known_revs,
        timeout=10.0,
        expected_pgdata="/var/lib/postgresql/data",
        query_fn=unavailable_dd_q,
    )
    assert res_dd_unavail["status"] == "UNVERIFIED"
    assert res_dd_unavail["reason"] == "DATA_DIRECTORY_UNAVAILABLE"

    # 7. Explicit empty Compose PGDATA="" rejected fail-closed
    rendered = _reference_rendered_compose(env)
    rendered["services"]["postgres"]["environment"]["PGDATA"] = ""
    monkeypatch.setattr(
        vlu, "_run_subprocess", lambda *a, **kw: vlu.CommandResult(0, json.dumps(rendered), "")
    )
    empty_pgdata = vlu.inspect_compose(
        profile="compose",
        project_dir=tmp_path,
        project_name="ml-ref",
        env_files=(tmp_path / ".env.ml",),
        compose_files=(tmp_path / "compose.ml.yaml",),
        compose_profiles=(),
        dotenv=env,
        explicit_volume_name=None,
        hybrid_role_dir=None,
        timeout=10.0,
    )
    assert not empty_pgdata.ok
    assert empty_pgdata.status == "TARGET_MISMATCH"
    assert empty_pgdata.reason == "UNSUPPORTED_PGDATA_PATH"
