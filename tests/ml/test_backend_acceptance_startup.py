import json
import subprocess

import pytest

from scripts import prepare_backend_acceptance as startup


def compose_rows():
    return {
        name: {
            "Service": name,
            "State": "exited" if name in startup.COMPLETED else "running",
            "Health": "healthy" if name in startup.HEALTHY else "",
            "ExitCode": 0,
            "Command": "private-value",
        }
        for name in startup.SERVICES
    }


@pytest.mark.parametrize("lines", [True, False])
def test_real_compose_state_shapes_accept_completed_jobs_and_keep_only_safe_fields(lines):
    rows = list(compose_rows().values())
    output = "\n".join(map(json.dumps, rows)) if lines else json.dumps(rows)
    states = startup.service_states(output)
    assert startup.ready(states)
    assert states["migrate"]["exit_code"] == states["minio-init"]["exit_code"] == 0
    assert "private-value" not in json.dumps(states)


@pytest.mark.parametrize(
    ("name", "update", "reason"),
    [
        ("mlflow", None, "missing:mlflow"),
        ("mlflow-db", {"Health": "unhealthy"}, "failed:mlflow-db"),
        ("minio-init", {"ExitCode": 1}, "failed:minio-init"),
        ("rabbitmq", {"Health": "unhealthy"}, "failed:rabbitmq"),
        ("migrate", {"ExitCode": 1}, "failed:migrate"),
    ],
)
def test_required_dependency_failures_stop_before_running_network_client(
    monkeypatch, tmp_path, name, update, reason
):
    rows = compose_rows()
    if update is None:
        del rows[name]
    else:
        rows[name].update(update)
    monkeypatch.setattr(startup.subprocess, "check_output", lambda *a, **kw: "a" * 40)

    def run(argv, **kwargs):
        assert kwargs["timeout"] > 0
        if "version" in argv:
            return subprocess.CompletedProcess(argv, 0, "2.40.3\n", "")
        assert "ps" in argv
        return subprocess.CompletedProcess(argv, 0, json.dumps(list(rows.values())), "")

    monkeypatch.setattr(startup.subprocess, "run", run)
    assert startup.prepare("ml-acceptance-fixture", tmp_path, check_only=True) == 1
    report = json.loads((tmp_path / "startup.json").read_text())
    assert (report["status"], report["stage"], report["error_code"]) == (
        "FAILED",
        "container_state",
        reason,
    )
    assert "private-value" not in json.dumps(report)


def test_stack_readiness_requires_http_from_acceptance_network(monkeypatch, tmp_path):
    monkeypatch.setattr(startup.subprocess, "check_output", lambda *a, **kw: "a" * 40)
    responses = iter(
        (
            "2.40.3",
            "",
            "",
            json.dumps(list(compose_rows().values())),
            '{"mlflow":"unreachable","management":200,"control":200}',
        )
    )
    calls = []

    def run(argv, **kwargs):
        calls.append(argv[10:])
        return subprocess.CompletedProcess(argv, 0, next(responses), "")

    monkeypatch.setattr(startup.subprocess, "run", run)
    assert startup.prepare("ml-acceptance-fixture", tmp_path) == 1
    assert calls[1] == ["up", "--no-build", "-d", "mlflow"]
    assert calls[2][:4] == ["up", "--no-build", "-d", "management"]
    assert calls[-1][:5] == ["run", "--rm", "--no-deps", "-T", "acceptance"]
    report = json.loads((tmp_path / "startup.json").read_text())
    assert report["http"] == {"mlflow": "unreachable", "management": 200, "control": 200}
    assert report["error_code"] == "http_readiness_failed"


def test_compose_mlflow_server_uses_psycopg2_while_application_keeps_psycopg():
    from pathlib import Path

    import yaml

    root = Path(__file__).resolve().parents[2]
    compose = yaml.safe_load((root / "compose.ml.yaml").read_text())
    mlflow_uri = compose["services"]["mlflow"]["environment"]["MLFLOW_BACKEND_STORE_URI"]
    app_uri = compose["x-ml-environment"]["ML_DATABASE_URL"]
    assert mlflow_uri.startswith("postgresql+psycopg2://")
    assert app_uri.startswith("postgresql+psycopg://")


def test_acceptance_overlay_requires_a_canonical_runtime_before_compose_start():
    import os
    import shutil
    from pathlib import Path

    from bootstrap.init_config import local_defaults

    if shutil.which("docker") is None:
        pytest.skip("Docker Compose CLI unavailable")
    root = Path(__file__).resolve().parents[2]
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("ML_", "COMPOSE_", "C2_", "APP_JWT_"))
    }
    env.update(local_defaults({}), ML_ACCEPTANCE_SQL_PASSWORD="test-only")
    args = [
        "docker",
        "compose",
        "--env-file",
        "/dev/null",
        "-f",
        "compose.ml.yaml",
        "-f",
        "compose.ml.acceptance.yaml",
        "config",
        "--quiet",
    ]
    for inputs in ({}, {"ML_ACCEPTANCE_VAR_DIR": "/tmp/legacy-test-root"}):
        outcome = subprocess.run(
            args, cwd=root, env={**env, **inputs}, capture_output=True, text=True, timeout=10
        )
        assert outcome.returncode != 0
        assert "set an isolated acceptance runtime directory" in outcome.stderr
    subprocess.run(
        args,
        cwd=root,
        env={**env, "ML_RUNTIME_ROOT": "/tmp/isolated-test-root"},
        check=True,
        capture_output=True,
        timeout=10,
    )
