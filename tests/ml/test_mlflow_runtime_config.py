"""Reader enrollment and application composition across dynamic and legacy modes."""

from dataclasses import replace

import pytest

from bootstrap import ml_cli, prediction_contract_cli
from bootstrap.ml_config import MLSettings, RuntimeSettingError
from src.infrastructure.mlflow import auth
from src.infrastructure.mlflow.environment import AUTH_KEYS
from src.infrastructure.mlflow.transport import MLflowTransport, NotDispatched

URL = "https://tracking.example.invalid"


def enrollment(tmp_path, role, *, identity=None):
    prefix = f"ML_MLFLOW_{role}_"
    return {
        prefix + "OAUTH_ENDPOINT": URL + "/oauth",
        prefix + "JWT_ENDPOINT": URL + "/jwt",
        prefix + "CLIENT_ID": identity or f"synthetic-{role.lower()}",
        prefix + "SECRET_FILE": str(tmp_path / role.lower()),
    }


@pytest.fixture(autouse=True)
def clean_authentication(monkeypatch):
    for key in (
        *AUTH_KEYS,
        "ML_SERVING_MLFLOW_TOKEN",
        "ML_SERVING_MLFLOW_USERNAME",
        "ML_SERVING_MLFLOW_PASSWORD",
    ):
        monkeypatch.delenv(key, raising=False)


@pytest.mark.parametrize(
    ("profile", "expected"),
    [
        ("paired_dynamic", "reader-jwt"),
        (
            "scoped_basic",
            {"MLFLOW_TRACKING_USERNAME": "reader", "MLFLOW_TRACKING_PASSWORD": "fixture"},
        ),
        ("scoped_bearer", {"MLFLOW_TRACKING_TOKEN": "synthetic-reader-token"}),
        ("missing", RuntimeSettingError),
        ("ambient_is_not_scoped", RuntimeSettingError),
        ("incomplete_basic", NotDispatched),
        ("whitespace_bearer", NotDispatched),
        ("mixed_static", NotDispatched),
        ("static_and_dynamic", NotDispatched),
        ("same_identity", RuntimeSettingError),
        ("legacy_anonymous", {}),
        ("legacy_ambient", {"MLFLOW_TRACKING_TOKEN": "synthetic-legacy-token"}),
        ("legacy_scoped", {"MLFLOW_TRACKING_TOKEN": "synthetic-reader-token"}),
    ],
)
def test_supervisor_reader_enrollment_matrix(components, tmp_path, monkeypatch, profile, expected):
    settings_env = {"ML_TRACKING_URI": URL, "ML_TRACKER_BACKEND": "mlflow"}
    if not profile.startswith("legacy"):
        settings_env |= enrollment(tmp_path, "WRITER")
    if profile in {"paired_dynamic", "static_and_dynamic", "same_identity"}:
        settings_env |= enrollment(
            tmp_path,
            "READER",
            identity="synthetic-writer" if profile == "same_identity" else None,
        )
    if profile in {"scoped_basic", "incomplete_basic", "mixed_static"}:
        monkeypatch.setenv("ML_SERVING_MLFLOW_USERNAME", "reader")
        if profile != "incomplete_basic":
            monkeypatch.setenv("ML_SERVING_MLFLOW_PASSWORD", "fixture")
    if profile in {"scoped_bearer", "mixed_static", "static_and_dynamic", "legacy_scoped"}:
        monkeypatch.setenv("ML_SERVING_MLFLOW_TOKEN", "synthetic-reader-token")
    if profile == "whitespace_bearer":
        monkeypatch.setenv("ML_SERVING_MLFLOW_TOKEN", " \t")
    if profile in {"legacy_ambient", "ambient_is_not_scoped"}:
        monkeypatch.setenv("MLFLOW_TRACKING_TOKEN", "synthetic-legacy-token")

    exchanges, reads = [], []

    def exchange(config, _):
        exchanges.append(config["client_id"])
        return auth._Issued("reader-jwt", 120)

    def observe(self, operation, args, deadline, timeout, authentication, lease, guard):
        reads.append(operation)
        return lease.token if lease is not None else authentication

    def make_supervisor():
        configured = MLSettings.from_env(settings_env)
        settings = replace(
            components.settings,
            tracker_backend=configured.tracker_backend,
            tracking_uri=configured.tracking_uri,
            mlflow_writer_auth=configured.mlflow_writer_auth,
            mlflow_reader_auth=configured.mlflow_reader_auth,
        )
        runtime = replace(components, settings=settings)
        runtime.supervisor()
        return runtime.reader_materializer.transport

    monkeypatch.setattr(auth, "_run_exchange", exchange)
    monkeypatch.setattr(MLflowTransport, "_invoke", observe)
    if isinstance(expected, type):
        with pytest.raises(expected):
            make_supervisor()
        assert not reads and not exchanges
    else:
        transport = make_supervisor()
        assert transport.call("artifact.download", "synthetic") == expected
        assert reads == ["artifact.download"]
        assert exchanges == (["synthetic-reader"] if profile == "paired_dynamic" else [])


@pytest.mark.parametrize("reader", ["absent", "static", "dynamic"])
def test_control_requires_valid_reader_and_prepares_mixed_profile(
    components, monkeypatch, tmp_path, reader
):
    config = enrollment(tmp_path, "WRITER") | {
        "ML_TRACKING_URI": URL,
        "ML_TRACKER_BACKEND": "mlflow",
    }
    if reader == "static":
        monkeypatch.setenv("ML_SERVING_MLFLOW_TOKEN", "synthetic-reader-token")
    elif reader == "dynamic":
        config |= enrollment(tmp_path, "READER")
    settings = MLSettings.from_env(config)
    runtime = replace(
        components,
        settings=replace(
            settings,
            database_url=components.settings.database_url,
            execution_root=tmp_path / "execution",
        ),
    )
    observed = []
    original = ml_cli.serving_executor

    def executor(*args, **kwargs):
        result = original(*args, **kwargs)
        observed.append(result)
        return result

    def unexpected(*args, **kwargs):
        pytest.fail("Control dispatched an MLflow SDK operation while configuring roles")

    monkeypatch.setattr(ml_cli, "build_components", lambda _: runtime)
    monkeypatch.setattr(ml_cli, "configure_telemetry", lambda _: None)
    monkeypatch.setattr(ml_cli, "run_lanes", lambda *args, **kwargs: None)
    monkeypatch.setattr(ml_cli, "serving_executor", executor)
    monkeypatch.setattr(MLflowTransport, "_invoke", unexpected)
    if reader == "absent":
        with pytest.raises(RuntimeSettingError, match="ML_MLFLOW_READER_AUTH"):
            ml_cli.control(runtime.settings, once=True)
        assert not observed
    else:
        ml_cli.control(runtime.settings, once=True)
        (local,) = observed
        assert local._reader_materializer is runtime.reader_materializer


@pytest.mark.asyncio
async def test_prediction_publication_rejects_missing_scoped_reader_before_artifact_operation(
    components, actor, intent, monkeypatch, tmp_path
):
    from src.domain.ml import canonical_json
    from tests.ml.test_mlflow_recovery import _sql_result
    from tests.ml.test_prediction_catalog import USAGE

    claim, binding, evaluation = _sql_result(components, actor, intent)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    config = enrollment(tmp_path, "WRITER") | {
        "ML_TRACKING_URI": URL,
        "ML_TRACKER_BACKEND": "mlflow",
    }
    options = MLSettings.from_env(config)
    settings = replace(
        components.settings,
        tracker_backend="mlflow",
        tracking_uri=URL,
        mlflow_writer_auth=options.mlflow_writer_auth,
    )

    class Reviewer:
        async def resolve(self, token):
            assert token == "synthetic-reviewer"
            return actor

        async def aclose(self):
            pass

    token = tmp_path / "token"
    token.write_text("synthetic-reviewer")
    token.chmod(0o600)
    usage = tmp_path / "usage.json"
    usage.write_text(canonical_json(USAGE))
    monkeypatch.setattr(prediction_contract_cli.MLSettings, "from_env", lambda: settings)
    monkeypatch.setattr(prediction_contract_cli, "session_resolver", lambda _: Reviewer())
    monkeypatch.setenv("MLFLOW_TRACKING_TOKEN", "synthetic-ambient-token")

    def unexpected(*args, **kwargs):
        pytest.fail("Publication reached an artifact operation without an approved reader")

    monkeypatch.setattr(MLflowTransport, "_invoke", unexpected)
    with pytest.raises(RuntimeSettingError, match="ML_MLFLOW_READER_AUTH"):
        await prediction_contract_cli.publish(binding.binding_id, usage, token)
