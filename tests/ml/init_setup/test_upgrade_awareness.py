"""Offline upgrade-awareness regressions for Reference and Hybrid setup (IRH-PR04 WP2)."""

from __future__ import annotations

import getpass
import json
import ssl
import subprocess

import pytest

from bootstrap.init_cli import Cancelled, Prompt, configure
from bootstrap.init_config import (
    HYBRID_PASSWORDS,
    LOCAL_PASSWORDS,
    POSTGRES_ROLE_PASSWORDS,
    assess_local_upgrade,
)
from bootstrap.init_files import SetupError, env_values, merge_env


def _answers(monkeypatch: pytest.MonkeyPatch, mapping: dict[str, object]) -> None:
    def answer(label: str) -> str:
        for prefix, value in mapping.items():
            if label.startswith(prefix):
                if isinstance(value, list):
                    return str(value.pop(0))
                return str(value)
        return ""

    monkeypatch.setattr("builtins.input", answer)
    monkeypatch.setattr(getpass, "getpass", answer)


def _hybrid_inputs(project):
    trust = ssl.create_default_context().get_ca_certs(binary_form=True)[0]
    ca = project / "mlflow-ca.pem"
    ca.write_text(ssl.DER_cert_to_PEM_cert(trust))
    policy = project / "ebm-policy.json"
    policy.write_text(
        json.dumps(
            {
                "policy_version": "ebm-site-v1",
                "max_anchor_loss": 0.5,
                "minimum_lot_correlation": 0.5,
                "minimum_lots": 2,
            }
        )
    )
    return {
        "Approved release image": "registry.example/ml@sha256:" + "a" * 64,
        "Approved image source revision": "b" * 40,
        "MLflow HTTPS endpoint": "https://tracking.example",
        "Approved MLflow CA": str(ca),
        "Unique Compose project name": "ml-hybrid-upgrade01",
        "Approved EBM policy": str(policy),
        "MLflow writer authentication": "token",
        "MLflow writer token": "writer-secret-token",
        "MLflow reader authentication": "token",
        "MLflow reader token": "reader-secret-token",
        "Databricks authentication": "token",
        "Workspace hostname": "dbc-approved.cloud.databricks.com",
        "Warehouse HTTP path": "/sql/1.0/warehouses/0123abcd",
        "Databricks access token": "databricks-secret-token",
        "Enable governed Catalog": "n",
    }


def _forbid_docker_and_db(monkeypatch: pytest.MonkeyPatch) -> None:
    real_popen = subprocess.Popen

    def checked_popen(args, *rest, **kwargs):
        cmd = args[0] if isinstance(args, (list, tuple)) and args else str(args)
        if cmd != "git":
            raise AssertionError(f"Offline init must not invoke external runtime tool: {cmd}")
        return real_popen(args, *rest, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", checked_popen)


def test_fresh_reference_and_hybrid_keep_quickstart_and_offline_note(project, monkeypatch, capsys):
    _forbid_docker_and_db(monkeypatch)
    _answers(monkeypatch, {"Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    out = capsys.readouterr().out
    assert plan.upgrade_assessment is not None
    assert plan.upgrade_assessment.state == "fresh"
    assert not plan.upgrade_assessment.requires_upgrade_preflight
    assert "Upgrade warning:" not in out
    assert "verify_local_upgrade" in out
    assert "offline setup cannot confirm whether a PostgreSQL volume already exists" in out

    _answers(monkeypatch, {**_hybrid_inputs(project), "Write these files": "y"})
    hplan = configure(project, project / ".local/ml-system/hybrid", "hybrid", Prompt())
    hout = capsys.readouterr().out
    assert hplan.upgrade_assessment is not None
    assert hplan.upgrade_assessment.state == "fresh"
    assert "up -d --wait --wait-timeout 180 postgres rabbitmq redis" in hout
    assert "offline setup cannot confirm whether a PostgreSQL volume already exists" in hout


def test_legacy_reference_missing_all_seven_roles_preserves_secrets_and_warns(
    project, monkeypatch, capsys
):
    _forbid_docker_and_db(monkeypatch)
    env_path = project / ".env.ml"
    original_values = {
        "ML_DB_PASSWORD": "retained-bootstrap-pw",
        "MLFLOW_DB_PASSWORD": "retained-mlflow-pw",
        "ML_MQ_PASSWORD": "retained-mq-pw",
        "ML_S3_PASSWORD": "retained-s3-pw",
        "APP_JWT_SECRET": "j" * 64,
        "CUSTOM_OPERATOR_NOTE": "keep-this",
    }
    original_bytes = merge_env("", original_values).encode()
    env_path.write_bytes(original_bytes)
    env_path.chmod(0o600)

    _answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    out = capsys.readouterr().out

    assert plan.upgrade_assessment is not None
    assert plan.upgrade_assessment.state == "legacy_missing_roles"
    assert plan.upgrade_assessment.requires_upgrade_preflight
    assert plan.upgrade_assessment.missing_role_passwords == POSTGRES_ROLE_PASSWORDS
    assert not plan.upgrade_assessment.missing_bootstrap_password

    updated = env_values(env_path.read_text())
    for key, val in original_values.items():
        assert updated[key] == val
    for key in POSTGRES_ROLE_PASSWORDS:
        assert key in updated and len(updated[key]) >= 24
        assert updated[key] not in out
    assert "retained-bootstrap-pw" not in out
    assert ("j" * 64) not in out
    assert "Upgrade warning:" in out
    assert "verify_local_upgrade" in out
    assert "postgresql-identity-cutover.md#existing-local-application-volume" in out
    (backup,) = (project / ".local/ml-system/backups").glob(".env.ml.bak-*")
    assert backup.read_bytes() == original_bytes
    assert backup.stat().st_mode & 0o777 == 0o600


def test_legacy_reference_missing_subset_of_roles_preserves_existing_roles(
    project, monkeypatch, capsys
):
    _forbid_docker_and_db(monkeypatch)
    env_path = project / ".env.ml"
    present = {
        "ML_DB_PASSWORD": "keep-bootstrap",
        "ML_DB_MIGRATOR_PASSWORD": "keep-migrator",
        "ML_DB_RUNTIME_PASSWORD": "keep-runtime",
        "MLFLOW_DB_PASSWORD": "keep-mlflow",
        "ML_MQ_PASSWORD": "keep-mq",
        "ML_S3_PASSWORD": "keep-s3",
        "APP_JWT_SECRET": "k" * 64,
    }
    env_path.write_text(merge_env("", present))
    env_path.chmod(0o600)

    _answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    out = capsys.readouterr().out

    assert plan.upgrade_assessment is not None
    assert plan.upgrade_assessment.state == "legacy_missing_roles"
    assert plan.upgrade_assessment.missing_role_passwords == POSTGRES_ROLE_PASSWORDS[2:]
    updated = env_values(env_path.read_text())
    for key, val in present.items():
        assert updated[key] == val
    assert "ML_DB_MIGRATOR_PASSWORD" not in out
    assert "ML_IDENTITY_MANAGEMENT_PASSWORD" in out
    assert "keep-migrator" not in out


def test_existing_complete_reference_and_hybrid_direct_to_preflight(project, monkeypatch, capsys):
    _forbid_docker_and_db(monkeypatch)
    _answers(monkeypatch, {"Write these files": "y"})
    configure(project, project / ".local/ml-system", "compose", Prompt())
    first_env = env_values((project / ".env.ml").read_text())
    capsys.readouterr()

    _answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    out = capsys.readouterr().out
    assert plan.upgrade_assessment is not None
    assert plan.upgrade_assessment.state == "complete"
    assert not plan.upgrade_assessment.requires_upgrade_preflight
    assert env_values((project / ".env.ml").read_text()) == first_env
    assert "verify_local_upgrade" in out
    assert "Existing configuration detected" in out

    # Hybrid complete re-initialization preserves credentials and directs to preflight, not up -d
    private = project / ".local/ml-system/hybrid"
    _answers(monkeypatch, {**_hybrid_inputs(project), "Write these files": "y"})
    configure(project, private, "hybrid", Prompt())
    hybrid_first = env_values((project / ".env.ml.hybrid").read_text())
    capsys.readouterr()

    _answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    hplan = configure(project, private, "hybrid", Prompt())
    hout = capsys.readouterr().out
    assert hplan.upgrade_assessment is not None
    assert hplan.upgrade_assessment.state == "complete"
    assert env_values((project / ".env.ml.hybrid").read_text()) == hybrid_first
    assert "verify_local_upgrade" in hout
    assert "up -d --wait --wait-timeout 180" not in hout


def test_legacy_hybrid_missing_role_passwords_avoids_unconditional_startup(
    project, monkeypatch, capsys
):
    _forbid_docker_and_db(monkeypatch)
    private = project / ".local/ml-system/hybrid"
    _answers(monkeypatch, {**_hybrid_inputs(project), "Write these files": "y"})
    configure(project, private, "hybrid", Prompt())
    capsys.readouterr()

    hybrid_path = project / ".env.ml.hybrid"
    saved = env_values(hybrid_path.read_text())
    retained_bootstrap = saved["ML_DB_PASSWORD"]
    retained_mq = saved["ML_MQ_PASSWORD"]
    retained_redis = saved["ML_REDIS_PASSWORD"]
    retained_mlflow = saved["ML_EXTERNAL_MLFLOW_URI"]
    retained_token = saved["DATABRICKS_TOKEN"]
    legacy = {k: v for k, v in saved.items() if k not in POSTGRES_ROLE_PASSWORDS}
    legacy_bytes = merge_env("", legacy).encode()
    hybrid_path.write_bytes(legacy_bytes)
    hybrid_path.chmod(0o600)

    # Cancel first: must leave legacy file byte-identical
    _answers(monkeypatch, {"Existing file": "cancel"})
    with pytest.raises(Cancelled):
        configure(project, private, "hybrid", Prompt())
    assert hybrid_path.read_bytes() == legacy_bytes

    # Re-run with backup
    _answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})
    plan = configure(project, private, "hybrid", Prompt())
    out = capsys.readouterr().out

    assert plan.upgrade_assessment is not None
    assert plan.upgrade_assessment.state == "legacy_missing_roles"
    assert plan.upgrade_assessment.requires_upgrade_preflight
    assert plan.upgrade_assessment.missing_role_passwords == POSTGRES_ROLE_PASSWORDS

    updated = env_values(hybrid_path.read_text())
    assert updated["ML_DB_PASSWORD"] == retained_bootstrap
    assert updated["ML_MQ_PASSWORD"] == retained_mq
    assert updated["ML_REDIS_PASSWORD"] == retained_redis
    assert updated["ML_EXTERNAL_MLFLOW_URI"] == retained_mlflow
    assert updated["DATABRICKS_TOKEN"] == retained_token
    for key in POSTGRES_ROLE_PASSWORDS:
        assert key in updated and updated[key] not in out
    assert "Upgrade warning:" in out
    assert "verify_local_upgrade" in out
    assert "--profile hybrid" in out
    assert "--project-name ml-hybrid-upgrade01" in out
    assert "up -d --wait --wait-timeout 180" not in out


@pytest.mark.parametrize(
    ("bad_entries", "match"),
    [
        ({"ML_DB_PASSWORD": "has space"}, "URL-safe"),
        ({"ML_DB_PASSWORD": ""}, "cannot be empty"),
        ({"ML_DB_MIGRATOR_PASSWORD": ""}, "cannot be empty"),
        (
            {
                "ML_DB_PASSWORD": "retained-boot-pw",
                "ML_DB_MIGRATOR_PASSWORD": "duplicate-role-secret",
                "ML_DB_RUNTIME_PASSWORD": "duplicate-role-secret",
            },
            "distinct",
        ),
        (
            {
                "ML_MQ_PASSWORD": "retained-mq-pw",
                "APP_JWT_SECRET": "j" * 64,
            },
            "missing ML_DB_PASSWORD",
        ),
        ({"APP_JWT_SECRET": ""}, "cannot be empty"),
    ],
)
def test_invalid_existing_reference_passwords_rejected_without_rewrite(
    project, monkeypatch, bad_entries, match
):
    _forbid_docker_and_db(monkeypatch)
    env_path = project / ".env.ml"
    original = merge_env("", bad_entries).encode()
    env_path.write_bytes(original)
    env_path.chmod(0o600)

    _answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    with pytest.raises(SetupError, match=match):
        configure(project, project / ".local/ml-system", "compose", Prompt())
    assert env_path.read_bytes() == original


def test_invalid_existing_hybrid_password_rejected_without_rewrite(project, monkeypatch):
    _forbid_docker_and_db(monkeypatch)
    private = project / ".local/ml-system/hybrid"
    _answers(monkeypatch, {**_hybrid_inputs(project), "Write these files": "y"})
    configure(project, private, "hybrid", Prompt())

    hybrid_path = project / ".env.ml.hybrid"
    broken = merge_env(hybrid_path.read_text(), {"ML_DB_PASSWORD": ""}).encode()
    hybrid_path.write_bytes(broken)
    hybrid_path.chmod(0o600)

    _answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    with pytest.raises(SetupError, match="cannot be empty"):
        configure(project, private, "hybrid", Prompt())
    assert hybrid_path.read_bytes() == broken

    # Existing Hybrid config missing ML_DB_PASSWORD entirely must fail closed without rewriting
    saved = env_values(hybrid_path.read_text())
    saved.pop("ML_DB_PASSWORD", None)
    missing_boot = merge_env("", saved).encode()
    hybrid_path.write_bytes(missing_boot)
    hybrid_path.chmod(0o600)
    with pytest.raises(SetupError, match="missing ML_DB_PASSWORD"):
        configure(project, private, "hybrid", Prompt())
    assert hybrid_path.read_bytes() == missing_boot


def test_assess_local_upgrade_classifications():
    assert assess_local_upgrade(
        {}, had_existing_env=False, password_keys=LOCAL_PASSWORDS
    ).state == ("fresh")
    assert (
        assess_local_upgrade(
            {"ML_DB_PASSWORD": ""}, had_existing_env=True, password_keys=LOCAL_PASSWORDS
        ).state
        == "empty_passwords"
    )
    complete = {k: f"secret-{idx}" for idx, k in enumerate(HYBRID_PASSWORDS)}
    res = assess_local_upgrade(complete, had_existing_env=True, password_keys=HYBRID_PASSWORDS)
    assert res.state == "complete" and not res.requires_upgrade_preflight
