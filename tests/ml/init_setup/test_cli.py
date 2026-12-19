import getpass
import hashlib
import json
import os
import pty
import select
import subprocess
import sys
import time
import warnings
from pathlib import Path

import pytest

from bootstrap.init_cli import Cancelled, Prompt, configure, main
from bootstrap.init_config import ROLE_SQL_INPUTS, build_plan
from bootstrap.init_files import SetupError, env_values, merge_env
from src.domain.ingestion.models import ExtractionLimits


def answers(monkeypatch, mapping):
    calls = []

    def answer(label):
        calls.append(label)
        for prefix, value in mapping.items():
            if label.startswith(prefix):
                return value.pop(0) if isinstance(value, list) else value
        return ""

    monkeypatch.setattr("builtins.input", answer)
    monkeypatch.setattr(getpass, "getpass", answer)
    return calls


def test_local_wizard_keeps_secrets_out_of_terminal_and_retains_existing(
    project, monkeypatch, capsys
):
    answers(monkeypatch, {"Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    path = project / ".env.ml"
    data = path.read_bytes()
    output = capsys.readouterr().out
    for key, value in env_values(data.decode()).items():
        if key.endswith("PASSWORD") or key == "APP_JWT_SECRET":
            assert value not in output
    assert plan.env_files == (".env.ml",) and (project / "var").is_dir()
    answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})
    configure(project, project / ".local/ml-system", "compose", Prompt())
    assert path.read_bytes() == data
    assert len(list((project / ".local/ml-system/backups").glob(".env.ml.bak-*"))) == 1


def test_existing_cancel_does_not_modify_or_create_other_outputs(project, monkeypatch):
    path = project / ".env.ml"
    data = (
        "ML_DB_PASSWORD=safeold\nMLFLOW_DB_PASSWORD=safeold2\n"
        "ML_MQ_PASSWORD=safeold3\nML_MONGO_PASSWORD=safeold4\nML_S3_PASSWORD=safeold5\n"
        "APP_JWT_SECRET=" + "j" * 64 + "\n"
    ).encode()
    path.write_bytes(data)
    path.chmod(0o600)
    answers(monkeypatch, {})
    with pytest.raises(Cancelled):
        configure(project, project / ".local/ml-system", "compose", Prompt())
    assert path.read_bytes() == data
    assert not (project / "var").exists() and not (project / ".local").exists()


@pytest.mark.parametrize("mode", ["token", "oauth"])
def test_databricks_wizard_outputs_compatible_secret_references(project, monkeypatch, capsys, mode):
    token = "dummy$TOKEN#'\\\\end"
    values = {
        "Configure Databricks": "y",
        "Databricks authentication": mode,
        "Workspace hostname": ["", "invalid.example", "dbc-approved.cloud.databricks.com"],
        "Warehouse HTTP path": "/sql/1.0/warehouses/0123abcd",
        "Databricks access token": token,
        "OAuth client ID": "principal",
        "OAuth client secret": "oauth-test-only",
        "Write these files": "y",
    }
    answers(monkeypatch, values)
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    env = env_values((project / ".env.ml.ingestion").read_text())
    connection = json.loads(
        (project / ".local/ml-system/databricks/config/connections.json").read_text()
    )["warehouse-main"]
    captured = capsys.readouterr()
    assert token not in captured.out and "oauth-test-only" not in captured.out
    assert "Invalid value" in captured.err
    assert plan.pending_sources
    assert (
        json.loads((project / ".local/ml-system/databricks/config/sources.json").read_text()) == {}
    )
    assert json.loads(
        (project / ".local/ml-system/databricks/config/access-policy.json").read_text()
    ) == {
        "contract": "databricks-access-v1",
        "grants": [],
    }
    assert env["ML_DATABRICKS_POLICY_FILE"] == "/app/config/databricks/access-policy.json"
    if mode == "token":
        assert env["DATABRICKS_TOKEN"] == token
        assert connection["access_token_env"] == "DATABRICKS_TOKEN"
    else:
        assert connection["client_secret_file"] == "/run/secrets/databricks_client_secret"
        assert (
            project / ".local/ml-system/databricks/secrets/oauth-secret"
        ).read_text() == "oauth-test-only"


def test_switch_databricks_token_to_file_batch(project, monkeypatch):
    private = project / ".local/ml-system"
    answers(
        monkeypatch,
        {
            "Configure Databricks": "y",
            "Databricks authentication": "token",
            "Workspace hostname": "dbc-approved.cloud.databricks.com",
            "Warehouse HTTP path": "/sql/1.0/warehouses/0123abcd",
            "Databricks access token": "unused-after-switch",
            "Write these files": "y",
        },
    )
    configure(project, private, "compose", Prompt())
    path = project / ".env.ml.ingestion"
    original = path.read_text()
    assert env_values(original)["DATABRICKS_TOKEN"] == "unused-after-switch"
    unmanaged = '# Operator notes\nML_DATABRICKS_OPERATOR_HINT="first\nsecond"\n'
    path.write_text(original + unmanaged)

    answers(
        monkeypatch,
        {
            "Configure Databricks": "n",
            "Configure File Batch": "y",
            "Existing file": "overwrite",
            "Write these files": "y",
        },
    )
    plan = configure(project, private, "compose", Prompt())
    assert plan.compose_files == ("compose.ml.yaml", "compose.ml.ingestion.yaml")
    contents = path.read_text()
    assert contents.endswith(unmanaged)
    assert env_values(contents) == {
        "ML_INGESTION_INPUT_DIR": str(private / "ingestion-input"),
        "ML_DATABRICKS_OPERATOR_HINT": "first\nsecond",
    }


@pytest.mark.parametrize("profile", ["compose", "external"])
def test_switch_oauth_to_token_removes_stale_references(
    project, spec, external, files, monkeypatch, profile
):
    setup = external if profile == "external" else spec
    setup.connections = {
        "warehouse-main": {
            "server_hostname": "dbc-approved.cloud.databricks.com",
            "http_path": "/sql/1.0/warehouses/0123abcd",
            "client_id": "oauth-principal",
            "client_secret_file": "/run/secrets/databricks_client_secret",
        }
    }
    setup.oauth_secret = "previous-oauth-secret"
    if profile == "compose":
        setup.environment["ML_INGESTION_INPUT_DIR"] = str(setup.private / "ingestion-input")
    original = build_plan(setup, files)
    files.write(
        original.outputs, dict.fromkeys(original.outputs, "overwrite"), original.directories
    )
    path = project / original.env_files[-1]
    oauth_path = setup.private / "databricks/secrets/oauth-secret"
    assert env_values(path.read_text())["ML_DATABRICKS_CLIENT_SECRET_FILE"] == str(oauth_path)

    answers(
        monkeypatch,
        {
            "Databricks authentication": "token",
            "Databricks access token": "replacement-token",
            "Existing file": "overwrite",
            "Write these files": "y",
        },
    )
    plan = configure(project, setup.private, profile, Prompt())
    env = env_values(path.read_text())
    assert env["DATABRICKS_TOKEN"] == "replacement-token"
    if profile == "external":
        assert env["ML_DATABRICKS_CLIENT_SECRET_FILE"] == "/dev/null"
    else:
        assert "ML_DATABRICKS_CLIENT_SECRET_FILE" not in env
        assert plan.compose_files[-1] == "compose.ml.databricks-token.yaml"
    connection = json.loads((setup.private / "databricks/config/connections.json").read_text())[
        "warehouse-main"
    ]
    assert connection == {
        "server_hostname": "dbc-approved.cloud.databricks.com",
        "http_path": "/sql/1.0/warehouses/0123abcd",
        "access_token_env": "DATABRICKS_TOKEN",
    }
    assert oauth_path.read_text() == "previous-oauth-secret"


def test_final_cancel_leaves_new_setup_unwritten(project, monkeypatch):
    answers(monkeypatch, {})
    with pytest.raises(Cancelled):
        configure(project, project / ".local/ml-system", "compose", Prompt())
    assert not (project / ".env.ml").exists() and not (project / "var").exists()


def test_managed_env_references_require_resolution_but_unknown_lines_survive(project, monkeypatch):
    path = project / ".env.ml"
    original = "APP_JWT_SECRET=${LONG_SIGNING_KEY_REFERENCE_FROM_ENV}\n"
    path.write_text(original)
    path.chmod(0o600)
    answers(monkeypatch, {"Write these files": "y", "Existing file": "overwrite"})
    with pytest.raises(SetupError, match="variable references"):
        configure(project, project / ".local/ml-system", "compose", Prompt())
    assert path.read_text() == original
    path.write_text("UNMANAGED=${KEEP_ME}\n")
    configure(project, project / ".local/ml-system", "compose", Prompt())
    assert "UNMANAGED=${KEEP_ME}\n" in path.read_text()


def test_existing_private_directory_must_be_owner_only(project, monkeypatch):
    private = project / ".local/ml-system"
    private.mkdir(parents=True)
    private.chmod(0o755)
    with pytest.raises(SetupError, match="0700"):
        configure(project, private, "compose", Prompt())


def test_hidden_defaults_and_getpass_failure(monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(getpass, "getpass", lambda label: seen.append(label) or "")
    assert Prompt().ask("Token", "private-existing", secret=True) == "private-existing"
    assert "private-existing" not in "".join(seen)

    def cannot_hide(label):
        warnings.warn("terminal cannot hide input", getpass.GetPassWarning, stacklevel=2)
        raise AssertionError("No plaintext fallback is permitted")

    monkeypatch.setattr(getpass, "getpass", cannot_hide)
    with pytest.raises(getpass.GetPassWarning):
        Prompt().ask("Token", secret=True)
    assert "private-existing" not in capsys.readouterr().out


def test_nonterminal_and_interrupt_are_safe(monkeypatch, capsys, project):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    assert main(["--project-dir", str(project)]) == 2
    assert "terminal" in capsys.readouterr().err
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)

    def cancel(*args, **kwargs):
        raise KeyboardInterrupt

    monkeypatch.setattr("builtins.input", cancel)
    assert main(["--project-dir", str(project)]) == 130
    assert not (project / ".env.ml").exists()


def test_entrypoint_init_help_ignores_runtime_settings_and_heavy_sdks(project):
    code = """import importlib.abc,sys,runpy
class Block(importlib.abc.MetaPathFinder):
    def find_spec(self,fullname,*args):
        if fullname.split('.')[0] in {'torch','numpy','scipy','mlflow','databricks'}:
            raise AssertionError('Setup imported optional compute/connector SDK')
sys.meta_path.insert(0,Block())
sys.argv=['ml-system','init','--help']
runpy.run_module('bootstrap.ml_cli',run_name='__main__')
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        env={**os.environ, "ML_MODEL_ENVIRONMENT": "invalid", "ML_ACK_TIMEOUT_MS": "invalid"},
    )
    assert result.returncode == 0, result.stderr
    assert "--profile" in result.stdout
    standalone = subprocess.run(
        [sys.executable, "-m", "bootstrap.init_cli", "--help"], capture_output=True, text=True
    )
    assert standalone.returncode == 0 and "--private-dir" in standalone.stdout


def test_credentials_are_not_cli_arguments(project):
    result = subprocess.run(
        [sys.executable, "-m", "bootstrap.init_cli", "--token", "do-not-pass-secrets"],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 2
    assert "do-not-pass-secrets" not in result.stdout + result.stderr


def test_real_terminal_hides_secret_echo():
    secret = b"pty-test-only$token"
    expected = hashlib.sha256(secret).hexdigest().encode()
    master, slave = pty.openpty()
    child = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "from bootstrap.init_cli import Prompt;import hashlib;"
            "value=Prompt().ask('Token',secret=True);print(hashlib.sha256(value.encode()).hexdigest())",
        ],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        start_new_session=True,
    )
    os.close(slave)
    output = b""
    sent = False
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    chunk = os.read(master, 8192)
                except OSError:
                    break
                output += chunk
                if b"Token: " in output and not sent:
                    os.write(master, secret + b"\n")
                    sent = True
                if expected in output:
                    break
        assert child.wait(timeout=5) == 0
        assert expected in output and secret not in output
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(master)


def test_external_wizard_keeps_credentials_hidden(project, external, monkeypatch, capsys):
    values = {
        "Approved release image": external.environment["ML_RELEASE_IMAGE"],
        "Approved image source": external.environment["ML_CODE_REVISION"],
        "MLflow HTTPS endpoint": "https://tracking.example",
        "Approved MLflow CA PEM": external.environment["ML_MLFLOW_CA_FILE"],
        "App PostgreSQL URI": external.private_values["ML_DATABASE_URL"],
        "RabbitMQ URI": external.private_values["ML_RABBITMQ_URL"],
        "Redis URI": external.private_values["ML_REDIS_URL"],
        **{
            f"{role} PostgreSQL URI": external.private_values[key]
            for role, (_, key) in ROLE_SQL_INPUTS.items()
            if role != "contract-publisher"
        },
        "MLflow writer username": "writer",
        "MLflow writer password": "private-test-only-writer",
        "MLflow reader authentication": "token",
        "MLflow reader token": "private-test-only-reader",
        "Databricks authentication": "token",
        "Workspace hostname": "dbc-approved.cloud.databricks.com",
        "Warehouse HTTP path": "/sql/1.0/warehouses/0123abcd",
        "Databricks access token": "private-test-only-databricks",
        "Write these files": "y",
    }
    answers(monkeypatch, values)
    plan = configure(project, project / ".local/ml-system", "external", Prompt())
    assert plan.env_files == (".env.ml.production",)
    rendered = (project / ".env.ml.production").read_text()
    captured = capsys.readouterr()
    for value in [
        *(v for k, v in external.private_values.items() if k != "MLFLOW_TRACKING_USERNAME"),
        "private-test-only-writer",
        "private-test-only-reader",
        "private-test-only-databricks",
    ]:
        assert value not in captured.out + captured.err
    assert "ML_DATABASE_URL" not in rendered


@pytest.mark.parametrize(
    "assignment",
    [
        "APP_JWT_SECRET=existing-private-value",
        "export 'MLFLOW_TRACKING_TOKEN'=existing-private-value",
        "APP_JWT_SECRET:existing-private-value",
    ],
)
def test_external_rejects_private_keys_in_public_env(
    external, files, monkeypatch, capsys, assignment
):
    plan = build_plan(external, files)
    files.write(plan.outputs, dict.fromkeys(plan.outputs, "overwrite"), plan.directories)
    path = external.project / ".env.ml.production"
    path.write_text(path.read_text() + assignment + "\n")
    original = {output: output.read_bytes() for output in plan.outputs}
    calls = answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})

    with pytest.raises(SetupError, match="Production credentials belong only in private role JSON"):
        configure(external.project, external.private, "external", Prompt())

    assert not calls
    assert {output: output.read_bytes() for output in original} == original
    assert not list(external.project.rglob("*.bak-*"))
    captured = capsys.readouterr()
    assert "existing-private-value" not in captured.out + captured.err


@pytest.mark.parametrize("writer_mode", ["", "token"])
def test_external_wizard_retains_mixed_role_auth_unless_explicitly_replaced(
    external, files, monkeypatch, writer_mode
):
    plan = build_plan(external, files)
    files.write(plan.outputs, dict.fromkeys(plan.outputs, "overwrite"), plan.directories)
    roles = external.private / "roles"
    writer = "MLFLOW_TRACKING_"
    reader = "ML_SERVING_MLFLOW_"
    expected = {}
    for role in ("supervisor", "control", "operator"):
        path = roles / (role + ".json")
        config = json.loads(path.read_text())
        if role == "supervisor":
            del config[writer + "USERNAME"], config[writer + "PASSWORD"]
            config[writer + "TOKEN"] = "supervisor-test-token"
        if role == "operator":
            del config[reader + "TOKEN"]
            config.update(
                ML_SERVING_MLFLOW_USERNAME="operator-reader",
                ML_SERVING_MLFLOW_PASSWORD="operator-reader-test-password",
            )
        path.write_text(json.dumps(config))
        if writer_mode == "token":
            config.pop(writer + "USERNAME", None)
            config.pop(writer + "PASSWORD", None)
            config[writer + "TOKEN"] = "supervisor-test-token"
        expected[path] = config

    answers(
        monkeypatch,
        {
            "MLflow writer authentication": writer_mode,
            "Existing file": "overwrite",
            "Write these files": "y",
        },
    )
    configure(external.project, external.private, "external", Prompt())
    assert {path: json.loads(path.read_text()) for path in expected} == expected


@pytest.mark.parametrize("auth", ["oauth", "token"])
def test_hybrid_wizard_projects_local_roles_and_protects_runtime(
    project, external, monkeypatch, capsys, auth
):
    from pathlib import Path

    policy = project / "approved-policy.json"
    policy.write_text(
        json.dumps(
            {
                "policy_version": "test-hybrid",
                "max_anchor_loss": 0.1,
                "minimum_lot_correlation": 0.8,
                "minimum_lots": 2,
            }
        )
    )
    private = project / ".local/ml-system/hybrid"
    hidden = {
        "ML_DB_PASSWORD": "custom-db-secret",
        "MLflow writer token": "writer-hybrid-test",
        "MLflow reader token": "reader-hybrid-test",
        "Databricks access token": "extract-hybrid-test",
        "OAuth client secret": "oauth-hybrid-test",
    }
    given = {
        **hidden,
        "Approved release image": external.environment["ML_RELEASE_IMAGE"],
        "Approved image source": external.environment["ML_CODE_REVISION"],
        "Approved MLflow CA": external.environment["ML_MLFLOW_CA_FILE"],
        "MLflow HTTPS endpoint": external.environment["ML_EXTERNAL_MLFLOW_URI"],
        "MLflow writer authentication": "token",
        "MLflow reader authentication": "token",
        "Workspace hostname": "dbc-approved.cloud.databricks.com",
        "Warehouse HTTP path": "/sql/1.0/warehouses/0123abcd",
        "OAuth client ID": "hybrid-extractor",
        "Databricks authentication": auth,
        "Unique Compose project": "hybrid-fixture",
        "Approved EBM policy": str(policy),
        "Write these files": "n",
    }
    answers(monkeypatch, given)
    with pytest.raises(Cancelled):
        configure(project, private, "hybrid", Prompt())
    assert not (project / ".env.ml.hybrid").exists() and not (project / "var").exists()

    answers(monkeypatch, {**given, "Write these files": "y"})
    plan = configure(project, private, "hybrid", Prompt())
    output = capsys.readouterr().out
    assert all(secret not in output for secret in hidden.values())
    assert plan.compose_files == ("compose.ml.external-mlflow.yaml", "compose.ml.hybrid.yaml")
    rendered = project / ".env.ml.hybrid"
    env = env_values(rendered.read_text())
    assert env["ML_HYBRID_PROJECT"] == "hybrid-fixture"
    assert env["ML_FRONTEND_PORT"] == "18080"
    legacy_discovery = private / "discovery"
    legacy_discovery.mkdir(mode=0o700)
    documents = {
        "connections.json": {
            "metadata": {
                "server_hostname": "dbc-synthetic.cloud.databricks.com",
                "http_path": "/sql/1.0/warehouses/abcd",
                "client_id": "separate-discovery-principal",
                "client_secret_file": "/run/secrets/discovery_client_secret",
            },
        },
        "policy.json": {
            "contract": "databricks-discovery-v1",
            "grants": [
                {
                    "tenant_id": "fixture-tenant",
                    "actor_ids": ["fixture-actor"],
                    "connection_ref": "metadata",
                    "table_scope": ["synthetic", "fdc"],
                    "columns": ["temperature"],
                },
            ],
        },
    }
    for name, document in documents.items():
        path = legacy_discovery / name
        path.write_text(json.dumps(document))
        path.chmod(0o600)
    credential = legacy_discovery / "oauth-secret"
    credential.write_text("synthetic-existing-discovery-credential")
    credential.chmod(0o600)
    rendered.write_text(
        merge_env(
            rendered.read_text(),
            {
                "ML_CATALOG_CONNECTIONS_CONFIG": str(legacy_discovery / "connections.json"),
                "ML_CATALOG_POLICY_CONFIG": str(legacy_discovery / "policy.json"),
                "ML_DISCOVERY_CLIENT_SECRET_FILE": str(credential),
            },
        )
    )
    answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})
    updated = configure(project, private, "hybrid", Prompt())
    assert updated.compose_files == (
        "compose.ml.external-mlflow.yaml",
        "compose.ml.catalog.yaml",
        "compose.ml.hybrid.yaml",
    )
    updated_env = env_values(rendered.read_text())
    assert updated_env["ML_DB_PASSWORD"] == env["ML_DB_PASSWORD"]
    assert updated_env["ML_CATALOG_CONFIG_DIR"] == str(legacy_discovery / "config")
    assert "ML_CATALOG_CONNECTIONS_CONFIG" not in updated_env
    assert "ML_CATALOG_POLICY_CONFIG" not in updated_env
    for name, document in documents.items():
        assert json.loads((legacy_discovery / "config" / name).read_text()) == document
    assert {p.name for p in (legacy_discovery / "config").iterdir()} == set(documents)
    assert (legacy_discovery / "secrets/oauth-secret").read_bytes() == credential.read_bytes()
    assert credential.read_text() not in capsys.readouterr().out
    assert Path(env["ML_FRONTEND_CONTRACTS_ROOT"]) == project / "var/hybrid-contracts"
    assert all(
        Path(p).is_dir() for p in (env["ML_RUNTIME_ROOT"], env["ML_FRONTEND_CONTRACTS_ROOT"])
    )
    assert "MLFLOW_DB_PASSWORD" not in env and "ML_S3_PASSWORD" not in env
    assert (env.get("DATABRICKS_TOKEN") == hidden["Databricks access token"]) is (auth == "token")
    assert all(path.stat().st_mode & 0o777 == 0o600 for path in plan.outputs)
    roles = {path.stem: json.loads(path.read_text()) for path in (private / "roles").glob("*.json")}
    assert roles["migrate"]["ML_DATABASE_URL"].startswith("postgresql+psycopg://ml_db_migrator:")
    assert "APP_JWT_SECRET" not in roles["dataset-build-worker"]
    assert roles["dataset-build-worker"]["APP_IDENTITY_DATABASE_URL"].startswith(
        "postgresql+psycopg://ml_identity_builder:"
    )
    assert roles["management"]["APP_IDENTITY_DATABASE_URL"].startswith(
        "postgresql+psycopg://ml_identity_management:"
    )
    assert roles["control"]["ML_SERVING_MLFLOW_TOKEN"] == hidden["MLflow reader token"]
    assert roles["supervisor"]["MLFLOW_TRACKING_TOKEN"] == hidden["MLflow writer token"]
    assert not any(key.startswith("MLFLOW_") for key in roles["gateway"])
    assert "config --quiet" in output and "run --build --rm contract-export" in output
    assert "up -d --wait --wait-timeout 180 postgres rabbitmq redis" in output

    sentinel = Path(env["ML_RUNTIME_ROOT"]) / "datasets/export-must-not-overwrite"
    sentinel.write_text("retained")
    before = rendered.read_bytes()
    answers(monkeypatch, {**given, "Existing file": "cancel"})
    with pytest.raises(Cancelled):
        configure(project, private, "hybrid", Prompt())
    assert rendered.read_bytes() == before and sentinel.read_text() == "retained"

    old_contracts = Path(env["ML_RUNTIME_ROOT"]) / "contracts"
    (old_contracts / "bundle").mkdir(parents=True)
    old_bundle = old_contracts / "bundle" / "previous-export.json"
    old_bundle.write_text("retained export")
    rendered.write_text(
        merge_env(rendered.read_text(), {"ML_FRONTEND_CONTRACTS_ROOT": str(old_contracts)})
    )
    existing = rendered.read_bytes()
    answers(monkeypatch, {**given, "Existing file": "cancel"})
    with pytest.raises(Cancelled):
        configure(project, private, "hybrid", Prompt())
    assert rendered.read_bytes() == existing

    answers(monkeypatch, {**given, "Existing file": "overwrite", "Write these files": "y"})
    configure(project, private, "hybrid", Prompt())
    assert "Existing bundles stay in place" in capsys.readouterr().out
    assert env_values(rendered.read_text())["ML_FRONTEND_CONTRACTS_ROOT"] == str(
        project / "var/hybrid-contracts"
    )
    assert old_bundle.read_text() == "retained export" and sentinel.read_text() == "retained"


@pytest.mark.parametrize("mode", ["oauth", "token"])
def test_reinitialize_legacy_file_mounts_preserves_approved_configuration(
    project, monkeypatch, mode
):
    private = project / ".local/ml-system"
    private.mkdir(mode=0o700, parents=True)
    legacy = private / "databricks"
    legacy.mkdir(mode=0o700)
    secret = legacy / "oauth-secret"
    secret.write_text("existing-oauth-credential")
    secret.chmod(0o600)
    connection = {
        "warehouse": {
            "server_hostname": "dbc-synthetic.cloud.databricks.com",
            "http_path": "/sql/1.0/warehouses/abcd",
            **(
                {"access_token_env": "DATABRICKS_TOKEN"}
                if mode == "token"
                else {
                    "client_id": "test-principal",
                    "client_secret_file": "/run/secrets/databricks_client_secret",
                }
            ),
        }
    }
    template = {
        "connection_ref": "warehouse",
        "table": ["synthetic", "fdc", "trace"],
        "delta_version": 1,
        "projection": [{"name": "temperature", "type": "float"}],
        "predicates": [],
    }
    policy = {
        "contract": "databricks-access-v1",
        "grants": [
            {
                "tenant_id": "tenant",
                "manager_ids": ["manager"],
                "actor_ids": ["actor"],
                "template": template,
                "table_scope": ["synthetic", "fdc"],
                "limits": ExtractionLimits().to_dict(),
            }
        ],
    }
    documents = {
        "connections.json": connection,
        "sources.json": {"trace": template},
        "access-policy.json": policy,
    }
    for name, document in documents.items():
        path = legacy / name
        path.write_text(json.dumps(document))
        path.chmod(0o600)
    settings = {
        "ML_DATABRICKS_CONNECTIONS_CONFIG": str(legacy / "connections.json"),
        "ML_DATABRICKS_SOURCES_CONFIG": str(legacy / "sources.json"),
        "ML_DATABRICKS_POLICY_CONFIG": str(legacy / "access-policy.json"),
        "ML_DATABRICKS_POLICY_FILE": "/app/config/databricks-policy.json",
        "ML_INGESTION_INPUT_DIR": str(private / "inbox"),
        "ML_PYTHON_BASE_IMAGE": "registry.example.invalid/python:3.12",
        "HTTPS_PROXY": "http://proxy.example.invalid:3128",
    }
    settings.update(
        {"ML_DATABRICKS_CLIENT_SECRET_FILE": str(secret)}
        if mode == "oauth"
        else {"DATABRICKS_TOKEN": "existing-pat"}
    )
    path = project / ".env.ml.ingestion"
    original = merge_env("", settings)
    path.write_text(original)
    path.chmod(0o600)

    answers(monkeypatch, {"Existing file": "backup", "Write these files": "y"})
    configure(project, private, "compose", Prompt())

    selected = env_values(path.read_text())
    assert selected["ML_DATABRICKS_CONFIG_DIR"] == str(legacy / "config")
    assert selected["ML_DATABRICKS_POLICY_FILE"] == "/app/config/databricks/access-policy.json"
    assert selected["ML_PYTHON_BASE_IMAGE"] == settings["ML_PYTHON_BASE_IMAGE"]
    assert selected["HTTPS_PROXY"] == settings["HTTPS_PROXY"]
    assert not set(selected) & {
        "ML_DATABRICKS_CONNECTIONS_CONFIG",
        "ML_DATABRICKS_SOURCES_CONFIG",
        "ML_DATABRICKS_POLICY_CONFIG",
    }
    assert set(p.name for p in (legacy / "config").iterdir()) == set(documents)
    for name, document in documents.items():
        assert json.loads((legacy / "config" / name).read_text()) == document
        assert (legacy / name).read_text() == json.dumps(document)
    assert secret.read_text() == "existing-oauth-credential"
    if mode == "oauth":
        assert (legacy / "secrets/oauth-secret").read_bytes() == secret.read_bytes()
    else:
        assert selected["DATABRICKS_TOKEN"] == "existing-pat"
    (backup,) = (private / "backups").glob(".env.ml.ingestion.bak-*")
    assert backup.read_text() == original and backup.stat().st_mode & 0o777 == 0o600

    if mode == "oauth":
        # An unexpected file in the approved config directory could expose credentials.
        (legacy / "config/other-secret").write_text("synthetic")
        with pytest.raises(SetupError, match="only the approved JSON"):
            configure(project, private, "compose", Prompt())
    else:
        path.write_text(
            merge_env(
                path.read_text(),
                {"ML_DATABRICKS_CONNECTIONS_CONFIG": str(legacy / "connections.json")},
            )
        )
        with pytest.raises(SetupError, match="conflicting legacy"):
            configure(project, private, "compose", Prompt())


@pytest.mark.parametrize(
    ("base_entries", "ingestion_entries", "expected"),
    [
        ({}, {}, "var"),
        ({"ML_RUNTIME_ROOT": "configured"}, {}, "configured"),
        ({"ML_FRONTEND_VAR_DIR": "frontend"}, {}, "frontend"),
        ({"ML_ACCEPTANCE_VAR_DIR": "acceptance"}, {}, "acceptance"),
        (
            {"ML_RUNTIME_ROOT": "configured", "ML_FRONTEND_VAR_DIR": "frontend"},
            {},
            "configured",
        ),
        (
            {"ML_RUNTIME_ROOT": "base"},
            {"ML_RUNTIME_ROOT": "existing-ingestion"},
            "existing-ingestion",
        ),
    ],
)
def test_reference_initializer_preserves_the_root_selected_by_its_env_files(
    project, monkeypatch, base_entries, ingestion_entries, expected
):
    authoritative = project / expected
    authoritative.mkdir(mode=0o700)
    existing = authoritative / "existing-artifact"
    existing.write_bytes(b"retained")
    base = project / ".env.ml"
    base.write_text(merge_env("", {**base_entries, "UNRELATED": "retained"}))
    base.chmod(0o600)
    if ingestion_entries:
        ingestion = project / ".env.ml.ingestion"
        ingestion.write_text(
            merge_env("", {**ingestion_entries, "ML_INGESTION_INPUT_DIR": str(project / "inbox")})
        )
        ingestion.chmod(0o600)
    monkeypatch.chdir(project.parent)
    answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    plan = configure(project, project / ".local/ml-system", "compose", Prompt())
    assert plan.directories[0] == authoritative
    assert existing.read_bytes() == b"retained"
    resolved = {}
    for name in plan.env_files:
        resolved.update(env_values((project / name).read_text()))
    assert all(
        resolved[key] == value for key, value in {**base_entries, **ingestion_entries}.items()
    )
    assert resolved["UNRELATED"] == "retained"


def test_change_mlflow_identity_keeps_database_runtime_and_uses_private_transaction(
    external, files, monkeypatch, capsys
):
    plan = build_plan(external, files)
    files.write(plan.outputs, dict.fromkeys(plan.outputs, "overwrite"), plan.directories)
    root = external.private
    env_path = external.project / ".env.ml.production"
    initial_public = env_values(env_path.read_text())
    runtime_marker = external.project / "var" / "fixture-existing-artifact"
    runtime_marker.write_bytes(b"fixture must survive")
    original_management = (root / "roles/management.json").read_bytes()
    source = root / "approved-writer"
    source.write_bytes(b"synthetic-rotation-import")
    source.chmod(0o600)
    source_ca = root / "approved-exchange-ca"
    source_ca.write_bytes(Path(external.environment["ML_MLFLOW_CA_FILE"]).read_bytes())
    source_ca.chmod(0o600)
    dynamic = {
        "MLflow writer authentication": "dynamic",
        "MLflow writer OAuth endpoint": "https://identity.example/oauth/token",
        "MLflow writer JWT exchange endpoint": "https://identity.example/exchange",
        "MLflow writer client ID": "writer-fixture",
        "MLflow writer private client-secret file": str(source),
        "MLflow writer private exchange CA file": str(source_ca),
        "MLflow writer exchange proxy": "http://proxy.example:3128",
        "Existing file": "backup",
    }
    answers(monkeypatch, {**dynamic, "Write these files": "n"})
    with pytest.raises(Cancelled):
        configure(external.project, root, "external", Prompt())
    assert not (root / "mlflow-auth").exists()
    assert env_values(env_path.read_text()) == initial_public
    answers(monkeypatch, {**dynamic, "Write these files": "y"})
    configure(external.project, root, "external", Prompt())
    writer = root / "mlflow-auth/writer/client-secret"
    role = root / "roles/supervisor.json"
    configured = json.loads(role.read_text())
    assert configured["ML_MLFLOW_WRITER_SECRET_FILE"] == "/run/mlflow-auth/writer/client-secret"
    assert configured["ML_MLFLOW_WRITER_CA_FILE"] == "/run/mlflow-auth/writer/exchange-ca.pem"
    assert configured["ML_SERVING_MLFLOW_TOKEN"]
    assert "MLFLOW_TRACKING_USERNAME" not in configured
    assert writer.read_bytes() == source.read_bytes()
    before = writer.stat().st_ino
    answers(monkeypatch, {"Existing file": "overwrite", "Write these files": "y"})
    configure(external.project, root, "external", Prompt())
    assert writer.stat().st_ino == before
    assert json.loads(role.read_text()) == configured
    source.write_bytes(b"synthetic-new-client-secret")
    answers(
        monkeypatch,
        {
            "MLflow writer authentication": "dynamic",
            "MLflow writer private client-secret file": str(source),
            "Existing file": "backup",
            "Write these files": "y",
        },
    )
    configure(external.project, root, "external", Prompt())
    assert json.loads(role.read_text()) == configured
    assert writer.read_bytes() == b"synthetic-new-client-secret"
    assert writer.stat().st_ino != before
    assert any(
        path.read_bytes() == b"synthetic-rotation-import" for path in (root / "backups").iterdir()
    )
    assert {path.name for path in writer.parent.iterdir()} == {"client-secret", "exchange-ca.pem"}
    answers(
        monkeypatch,
        {
            "MLflow writer authentication": "token",
            "MLflow writer token": "fixture-static-replacement",
            "Existing file": "overwrite",
            "Write these files": "y",
        },
    )
    restored = configure(external.project, root, "external", Prompt())
    assert "compose.ml.mlflow-writer.yaml" not in restored.compose_files
    assert not any(k.startswith("ML_MLFLOW_WRITER_") for k in json.loads(role.read_text()))
    assert "ML_MLFLOW_WRITER_DIR" not in env_values(env_path.read_text())
    assert (root / "roles/management.json").read_bytes() == original_management
    assert runtime_marker.read_bytes() == b"fixture must survive"
    captured = capsys.readouterr()
    assert "synthetic-rotation-import" not in captured.out + captured.err
