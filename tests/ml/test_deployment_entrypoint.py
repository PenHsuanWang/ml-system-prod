"""Production private configuration, TLS and per-role credential boundaries."""

import json
import os
import ssl
import stat
import sys
from pathlib import Path
from types import SimpleNamespace

import certifi
import pytest

from bootstrap import deployment_entrypoint as entrypoint


@pytest.fixture
def deployment_environment(tmp_path):
    certificate = tmp_path / "mlflow-ca.pem"
    certificate.write_bytes(Path(certifi.where()).read_bytes())
    private = tmp_path / "runtime.json"
    private.write_text(
        json.dumps(
            {
                "ML_DATABASE_URL": "postgresql+psycopg://operator:test@database.example/release",
                "APP_IDENTITY_DATABASE_URL": "postgresql+psycopg://identity:test@database.example/release",
                "APP_JWT_SECRET": "test-signing-material-" + "a" * 32,
                "MLFLOW_TRACKING_USERNAME": "release-writer",
                "MLFLOW_TRACKING_PASSWORD": "private-writer-password",
                "ML_SERVING_MLFLOW_TOKEN": "private-read-only-token",
            }
        )
    )
    private.chmod(0o600)
    return {
        "PATH": os.environ["PATH"],
        "ML_RUNTIME_ROLE": "operator",
        "ML_RUNTIME_CONFIG_FILE": str(private),
        "ML_MODEL_ENVIRONMENT": "prod",
        "ML_TRACKER_BACKEND": "mlflow",
        "ML_IMAGE_DIGEST": "sha256:" + "a" * 64,
        "ML_CODE_REVISION": "b" * 40,
        "ML_TRACKING_URI": "https://tracking.example/mlflow",
        "MLFLOW_TRACKING_URI": "https://tracking.example/mlflow",
        "MLFLOW_TRACKING_INSECURE_TLS": "false",
        "MLFLOW_TRACKING_SERVER_CERT_PATH": str(certificate),
        "ML_EXECUTION_ROOT": str(tmp_path / "runtime/executions"),
        "HOME": str(tmp_path / "parent-home"),
    }


def update_private(environment, **changes):
    path = Path(environment["ML_RUNTIME_CONFIG_FILE"])
    value = json.loads(path.read_text())
    value.update(changes)
    path.write_text(json.dumps(value))


def test_private_configuration_resolves_without_mutating_or_printing_parent(
    deployment_environment, capsys
):
    original = dict(deployment_environment)
    result = entrypoint.load_runtime_environment(original)
    assert original == deployment_environment
    assert "ML_DATABASE_URL" not in original
    assert result["MLFLOW_TRACKING_PASSWORD"] == "private-writer-password"
    assert result["ML_DEPLOYMENT_ROLE"] == "management"
    entrypoint.configure_runtime_home(result)
    home = Path(result["HOME"])
    assert home != Path(original["HOME"])
    assert home.parent.parent == Path(original["ML_EXECUTION_ROOT"])
    assert stat.S_IMODE(home.stat().st_mode) == 0o700
    (home / "cache").write_text("private")
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("mode", [0o644, 0o640, 0o666, 0o700])
def test_role_secret_file_rejects_nonprivate_or_executable_modes(deployment_environment, mode):
    Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"]).chmod(mode)
    with pytest.raises(ValueError, match="ownership, mode or size"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_role_secret_file_rejects_different_owner(deployment_environment, monkeypatch):
    monkeypatch.setattr(entrypoint.os, "geteuid", lambda: os.getuid() + 1)
    with pytest.raises(ValueError, match="ownership, mode or size"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_ephemeral_runtime_home_preserves_durable_execution_root(deployment_environment, tmp_path):
    scratch = tmp_path / "scratch"
    environment = {**deployment_environment, "ML_RUNTIME_HOME_ROOT": str(scratch)}
    entrypoint.configure_runtime_home(environment)
    home = Path(environment["HOME"])
    assert home == scratch / "runtime-homes/operator"
    assert stat.S_IMODE(home.stat().st_mode) == 0o700
    assert environment["ML_EXECUTION_ROOT"] == deployment_environment["ML_EXECUTION_ROOT"]
    assert not Path(environment["ML_EXECUTION_ROOT"]).exists()
    link = tmp_path / "link"
    link.symlink_to(scratch, target_is_directory=True)
    with pytest.raises(ValueError, match="links are forbidden"):
        entrypoint.configure_runtime_home({**environment, "ML_RUNTIME_HOME_ROOT": str(link)})


@pytest.mark.parametrize("kind", ["link", "fifo", "directory", "oversize"])
def test_role_secret_special_files_fail_before_parsing(deployment_environment, tmp_path, kind):
    target = tmp_path / "invalid-config"
    if kind == "link":
        target.symlink_to(deployment_environment["ML_RUNTIME_CONFIG_FILE"])
    elif kind == "fifo":
        os.mkfifo(target, 0o600)
    elif kind == "directory":
        target.mkdir(mode=0o700)
    else:
        target.write_bytes(b"x" * 65537)
        target.chmod(0o600)
    deployment_environment["ML_RUNTIME_CONFIG_FILE"] = str(target)
    with pytest.raises((OSError, ValueError)):
        entrypoint.load_runtime_environment(deployment_environment)


@pytest.mark.parametrize(
    "key,value",
    [
        ("ML_MODEL_ENVIRONMENT", "dev"),
        ("ML_CODE_REVISION", "development"),
        ("PATH", "/unapproved/bin"),
        ("AWS_SECRET_ACCESS_KEY", "cloud-secret"),
        ("MLFLOW_TRACKING_PASSWORD", {"nested": "not-a-scalar"}),
    ],
)
def test_private_json_cannot_override_release_or_inject_unapproved_values(
    deployment_environment, key, value
):
    update_private(deployment_environment, **{key: value})
    with pytest.raises(ValueError):
        entrypoint.load_runtime_environment(deployment_environment)


def test_private_json_rejects_duplicate_keys(deployment_environment):
    path = Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"])
    path.write_text('{"ML_DATABASE_URL":"first","ML_DATABASE_URL":"second"}')
    with pytest.raises(ValueError, match="Duplicate"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_database_url_requires_the_unified_images_psycopg_driver(deployment_environment):
    update_private(
        deployment_environment,
        ML_DATABASE_URL="postgresql://operator:test@database.example/release",
    )
    with pytest.raises(ValueError, match="connection configuration"):
        entrypoint.load_runtime_environment(deployment_environment)


@pytest.mark.parametrize(
    "role",
    ["migrate", "management", "relay", "gateway", "ingestion-worker", "dataset-build-worker"],
)
def test_writer_or_serving_secrets_are_rejected_for_nonwriter_roles(deployment_environment, role):
    deployment_environment["ML_RUNTIME_ROLE"] = role
    with pytest.raises(ValueError, match="overprivileged"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_dataset_build_worker_role_requires_only_sql_and_identity_lookup(deployment_environment):
    environment = dict(deployment_environment, ML_RUNTIME_ROLE="dataset-build-worker")
    path = Path(environment["ML_RUNTIME_CONFIG_FILE"])
    settings = {
        "ML_DATABASE_URL": "postgresql+psycopg://builder:test@database.example/release",
        "APP_IDENTITY_DATABASE_URL": "postgresql+psycopg://lookup:test@database.example/release",
    }
    path.write_text(json.dumps(settings))
    runtime = entrypoint.load_runtime_environment(environment)
    assert runtime["ML_DEPLOYMENT_ROLE"] == "management"
    assert {key: runtime[key] for key in entrypoint.PRIVATE_KEYS if key in runtime} == settings
    settings.pop("APP_IDENTITY_DATABASE_URL")
    path.write_text(json.dumps(settings))
    with pytest.raises(ValueError, match="missing"):
        entrypoint.load_runtime_environment(environment)


@pytest.mark.parametrize(
    "key,value",
    [
        ("ML_MODEL_ENVIRONMENT", "dev"),
        ("ML_TRACKER_BACKEND", "local"),
        ("ML_IMAGE_DIGEST", "latest"),
        ("ML_CODE_REVISION", "unqualified"),
        ("ML_TRACKING_URI", "http://tracking.example"),
        ("MLFLOW_TRACKING_URI", "https://other.example"),
        ("MLFLOW_TRACKING_INSECURE_TLS", "true"),
        ("MLFLOW_TRACKING_SERVER_CERT_PATH", "/does/not/exist.pem"),
        ("ML_RUNTIME_ROLE", "serving-unapproved"),
    ],
)
def test_invalid_production_selection_fails_closed(deployment_environment, key, value):
    deployment_environment[key] = value
    with pytest.raises((OSError, ValueError, ssl.SSLError)):
        entrypoint.load_runtime_environment(deployment_environment)


def test_credential_mechanisms_and_read_identity_must_be_distinct(deployment_environment):
    update_private(deployment_environment, MLFLOW_TRACKING_TOKEN="mixed-mechanism")
    with pytest.raises(ValueError, match="credential mechanism"):
        entrypoint.load_runtime_environment(deployment_environment)
    path = Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"])
    values = json.loads(path.read_text())
    del values["MLFLOW_TRACKING_TOKEN"]
    del values["ML_SERVING_MLFLOW_TOKEN"]
    values.update(
        ML_SERVING_MLFLOW_USERNAME=values["MLFLOW_TRACKING_USERNAME"],
        ML_SERVING_MLFLOW_PASSWORD=values["MLFLOW_TRACKING_PASSWORD"],
    )
    path.write_text(json.dumps(values))
    with pytest.raises(ValueError, match="distinct"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_plaintext_container_environment_cannot_bypass_private_file(deployment_environment):
    deployment_environment["MLFLOW_TRACKING_TOKEN"] = "never-print-this-token"
    with pytest.raises(ValueError, match="configuration file"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_password_rotation_does_not_make_the_same_basic_principal_readonly(deployment_environment):
    path = Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"])
    values = json.loads(path.read_text())
    del values["ML_SERVING_MLFLOW_TOKEN"]
    values.update(
        ML_SERVING_MLFLOW_USERNAME=values["MLFLOW_TRACKING_USERNAME"],
        ML_SERVING_MLFLOW_PASSWORD="different-password-same-principal",
    )
    path.write_text(json.dumps(values))
    with pytest.raises(ValueError, match="distinct"):
        entrypoint.load_runtime_environment(deployment_environment)


def test_entrypoint_error_never_prints_secret_payload(deployment_environment, monkeypatch, capsys):
    update_private(deployment_environment, APP_JWT_SECRET="never-print-this-signing-key")
    monkeypatch.setattr(entrypoint.os, "environ", deployment_environment)
    monkeypatch.setattr(sys, "argv", ["entrypoint", "python", "-c", "pass"])
    assert entrypoint.main() == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == '{"error":"DEPLOYMENT_CONFIGURATION_REJECTED"}\n'


def test_entrypoint_exec_preserves_command_and_only_resolves_approved_configuration(
    deployment_environment, monkeypatch
):
    record = Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"]).with_name("source-revision")
    record.write_text(deployment_environment["ML_CODE_REVISION"] + "\n")
    record.chmod(0o444)
    actual_fstat = os.fstat

    def root_owned_record(fd):
        info = actual_fstat(fd)
        if info.st_ino == record.stat().st_ino:
            return SimpleNamespace(st_mode=info.st_mode, st_uid=0)
        return info

    monkeypatch.setattr(entrypoint, "SOURCE_REVISION_FILE", record)
    monkeypatch.setattr(entrypoint.os, "fstat", root_owned_record)
    observed = []
    monkeypatch.setattr(entrypoint.os, "environ", deployment_environment)
    monkeypatch.setattr(sys, "argv", ["entrypoint", "python", "-m", "bootstrap.ml_cli", "migrate"])
    monkeypatch.setattr(
        entrypoint.os, "execvpe", lambda command, args, env: observed.append((command, args, env))
    )
    assert entrypoint.main() == 0
    command, args, env = observed[0]
    assert command == "python" and args == sys.argv[1:]
    assert env["ML_IMAGE_DIGEST"] == deployment_environment["ML_IMAGE_DIGEST"]
    assert env["ML_SERVING_MLFLOW_TOKEN"] == "private-read-only-token"


def test_serving_role_accepts_only_identity_and_readonly_tracking(deployment_environment):
    environment = dict(deployment_environment, ML_RUNTIME_ROLE="serving")
    path = Path(environment["ML_RUNTIME_CONFIG_FILE"])
    private = json.loads(path.read_text())
    scoped = {
        key: value
        for key, value in private.items()
        if key in entrypoint.REQUIRED["serving"] | entrypoint.READER_KEYS
    }
    path.write_text(json.dumps(scoped))
    result = entrypoint.load_runtime_environment(environment)
    assert result["ML_DEPLOYMENT_ROLE"] == "serving"
    assert result["MLFLOW_TRACKING_TOKEN"] == "private-read-only-token"
    assert (
        not set(entrypoint.CONNECTION_KEYS - {"APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"})
        & result.keys()
    )
    for key in ("ML_DATABASE_URL", "MLFLOW_TRACKING_USERNAME", "ML_REDIS_URL"):
        path.write_text(json.dumps({**scoped, key: private.get(key, "forbidden")}))
        with pytest.raises(ValueError, match="overprivileged"):
            entrypoint.load_runtime_environment(environment)
    path.write_text(
        json.dumps(
            {key: value for key, value in scoped.items() if key not in entrypoint.READER_KEYS}
        )
    )
    with pytest.raises(ValueError, match="credential"):
        entrypoint.load_runtime_environment(environment)


def test_valid_format_wrong_release_fails_before_exec(deployment_environment, monkeypatch, capsys):
    record = Path(deployment_environment["ML_RUNTIME_CONFIG_FILE"]).with_name("source-revision")
    record.write_text("f" * 40 + "\n")
    record.chmod(0o444)
    monkeypatch.setattr(entrypoint, "SOURCE_REVISION_FILE", record)
    monkeypatch.setattr(entrypoint.os, "environ", deployment_environment)
    monkeypatch.setattr(sys, "argv", ["entrypoint", "run"])
    assert entrypoint.main() == 2
    assert json.loads(capsys.readouterr().err) == {
        "error": "RELEASE_REVISION_MISMATCH",
        "setting": "ML_CODE_REVISION",
    }


def test_production_nontracking_role_does_not_need_ca_or_mlflow_identity(deployment_environment):
    environment = dict(deployment_environment, ML_RUNTIME_ROLE="migrate")
    path = Path(environment["ML_RUNTIME_CONFIG_FILE"])
    values = json.loads(path.read_text())
    path.write_text(json.dumps({"ML_DATABASE_URL": values["ML_DATABASE_URL"]}))
    for key in ("ML_TRACKING_URI", "MLFLOW_TRACKING_SERVER_CERT_PATH", "MLFLOW_TRACKING_URI"):
        environment.pop(key)
    assert entrypoint.load_runtime_environment(environment)["ML_DEPLOYMENT_ROLE"] == "management"


@pytest.mark.parametrize(
    "key,value",
    [
        ("MLFLOW_REGISTRY_URI", "https://other.example"),
        ("HTTPS_PROXY", "http://synthetic:private@proxy.example:8080"),
        ("HTTPS_PROXY", "invalid-proxy-sentinel"),
        ("REQUESTS_CA_BUNDLE", "/different/ca.pem"),
    ],
)
def test_invalid_external_network_configuration(deployment_environment, key, value):
    with pytest.raises(ValueError) as error:
        entrypoint.load_runtime_environment({**deployment_environment, key: value})
    assert value not in str(error.value)


def test_production_filters_alternate_sdk_and_cloud_identity(deployment_environment):
    environment = entrypoint.load_runtime_environment(
        {
            **deployment_environment,
            "MLFLOW_TRACKING_AUTH": "synthetic-provider",
            "MLFLOW_TRACKING_AWS_SIGV4": "true",
            "MLFLOW_TRACKING_CLIENT_CERT_PATH": "/foreign/cert.pem",
            "AWS_SHARED_CREDENTIALS_FILE": "/foreign/credentials",
            "GOOGLE_APPLICATION_CREDENTIALS": "/foreign/credentials",
            "NETRC": "/foreign/netrc",
        }
    )
    entrypoint.configure_runtime_home(environment)
    assert (
        not {
            "MLFLOW_TRACKING_AUTH",
            "MLFLOW_TRACKING_AWS_SIGV4",
            "MLFLOW_TRACKING_CLIENT_CERT_PATH",
            "AWS_SHARED_CREDENTIALS_FILE",
            "GOOGLE_APPLICATION_CREDENTIALS",
        }
        & environment.keys()
    )
    assert environment["NETRC"] == os.devnull


@pytest.mark.parametrize("invalid", ["", "nan", "inf", "-1", "0", "opaque-sentinel"])
def test_serving_prediction_timeout_fails_before_opening_deployment(monkeypatch, invalid):
    from bootstrap.ml_serving import create_app

    monkeypatch.setenv("ML_PREDICTION_TIMEOUT_SECONDS", invalid)
    with pytest.raises(ValueError, match="ML_PREDICTION_TIMEOUT_SECONDS") as error:
        create_app()
    assert "opaque-sentinel" not in str(error.value)


def test_mlflow_operation_settings_only_required_for_consuming_roles():
    from bootstrap.ml_config import MLSettings

    settings = {"ML_TRACKER_BACKEND": "mlflow", "MLFLOW_HTTP_REQUEST_TIMEOUT": "nan"}
    assert MLSettings.from_env(settings).role == "management"
    with pytest.raises(ValueError, match="MLFLOW_HTTP_REQUEST_TIMEOUT"):
        MLSettings.from_env({**settings, "ML_DEPLOYMENT_ROLE": "supervisor"})


@pytest.mark.parametrize("backend", ["local", "kubernetes"])
def test_control_only_enrolls_the_forwarded_reader_in_local_mode(deployment_environment, backend):
    environment = dict(
        deployment_environment, ML_RUNTIME_ROLE="control", ML_SERVING_BACKEND=backend
    )
    path = Path(environment["ML_RUNTIME_CONFIG_FILE"])
    previous = json.loads(path.read_text())
    local_reader = "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"
    private = {
        key: value
        for key, value in previous.items()
        if key not in {"APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"}
    }
    if backend == "local":
        private[local_reader] = "postgresql+psycopg://serving:test@database.example/release"
        private["APP_JWT_SECRET"] = previous["APP_JWT_SECRET"]
    path.write_text(json.dumps(private))
    settings = entrypoint.load_runtime_environment(environment)
    assert "APP_IDENTITY_DATABASE_URL" not in settings
    assert (local_reader in settings) == (backend == "local")
    if backend == "local":
        private.pop(local_reader)
    else:
        private[local_reader] = "postgresql+psycopg://serving:test@database.example/release"
    path.write_text(json.dumps(private))
    with pytest.raises(ValueError, match="missing or overprivileged"):
        entrypoint.load_runtime_environment(environment)


@pytest.mark.parametrize("scope", ["writer", "reader"])
def test_entrypoint_refuses_unclaimed_mlflow_credential_mount(
    deployment_environment, tmp_path, monkeypatch, scope
):
    root = tmp_path / "fixture-auth-mount"
    (root / scope).mkdir(mode=0o700, parents=True)
    monkeypatch.setattr(entrypoint, "AUTH_ROOT", root)
    with pytest.raises(ValueError, match="Unexpected MLflow credential mount"):
        entrypoint.load_runtime_environment(deployment_environment)


@pytest.mark.parametrize(
    "key",
    [
        "ML_MLFLOW_WRITER_SECRET_FILE",
        "ML_MLFLOW_READER_SECRET_FILE",
        "ML_MLFLOW_WRITER_CLIENT_SECRET",
    ],
)
def test_entrypoint_rejects_ambient_dynamic_auth_keys(deployment_environment, key):
    deployment_environment[key] = "fixture-ambient-input"
    with pytest.raises(ValueError, match="Private values"):
        entrypoint.load_runtime_environment(deployment_environment)


@pytest.mark.parametrize(
    "backend", [{"ML_SERVING_BACKEND": "kubernetes"}, {"ML_TRAINING_BACKEND": "pod"}]
)
def test_native_kubernetes_does_not_receive_dynamic_enrollment(deployment_environment, backend):
    update_private(deployment_environment, ML_MLFLOW_WRITER_CLIENT_ID="synthetic")
    with pytest.raises(ValueError, match="Native Kubernetes requires static"):
        entrypoint.load_runtime_environment(deployment_environment | backend)
    assert all(not key.startswith("ML_MLFLOW_") for key in entrypoint.PRIVATE_KEYS)
