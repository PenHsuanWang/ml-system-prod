"""Deterministic regressions for Catalog runtime qualification isolation and cleanup."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.routing import Mount

from scripts import catalog_native_qualification as native
from scripts import qualify_catalog_runtime as qcr
from src.domain.catalog.models import DiscoveryScope, MetadataQuery
from src.domain.ml import AuthenticationRequired
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig

_HOSTILE_AMBIENT_ENV = {
    "ML_DATABASE_URL": "postgresql+psycopg://ambient-user:ambient-pass@10.255.255.1:5432/ambient",
    "ML_SERVING_BACKEND": "kubernetes",
    "ML_SERVING_NAMESPACE": "ambient-prod-ns",
    "ML_SERVING_IMAGE_REPOSITORY": "registry.invalid/ambient/serving",
    "ML_MODEL_ENVIRONMENT": "prod",
    "ML_TRACKER_BACKEND": "mlflow",
    "ML_TRACKING_URI": "https://mlflow.ambient.invalid",
    "ML_ARTIFACT_ROOT": "/nonexistent/ambient/artifacts",
    "ML_DATASET_ROOT": "/nonexistent/ambient/datasets",
    "ML_EXECUTION_ROOT": "/nonexistent/ambient/executions",
    "ML_GATEWAY_IDENTITY_PREFIX": "/ambient/identity",
    "APP_JWT_SECRET": "ambient-secret-value-at-least-32-bytes-long",
    "APP_IDENTITY_DATABASE_URL": "postgresql+psycopg://id:ambient-secret@10.255.255.1:5432/id",
    "MLFLOW_TRACKING_URI": "https://mlflow.ambient.invalid",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://10.255.255.1:4318",
    "DATABRICKS_TOKEN": "ambient-databricks-secret",
    "ML_DISCOVERY_DATABRICKS_TOKEN": "ambient-discovery-secret",
    "AWS_SECRET_ACCESS_KEY": "ambient-aws-secret",
    "KUBERNETES_SERVICE_HOST": "10.255.255.2",
}


def test_f07_gateway_isolation_ignores_hostile_ambient_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Deliberately supplied ambient ML/cloud/identity settings cannot redirect Gateway."""
    for key, value in _HOSTILE_AMBIENT_ENV.items():
        monkeypatch.setenv(key, value)

    control_path = tmp_path / "delay-control.json"
    control_path.write_text('{"delay_seconds": 0.0}')
    cleanup = qcr.CleanupStatus()
    identity = qcr._SyntheticIdentity("per-run-secret-token")

    with ExitStack() as stack:
        stack.enter_context(qcr._isolated_qualification_env(tmp_path, control_path))
        assert "APP_JWT_SECRET" not in os.environ
        assert "ML_GATEWAY_IDENTITY_PREFIX" not in os.environ
        assert "OTEL_EXPORTER_OTLP_ENDPOINT" not in os.environ
        assert "DATABRICKS_TOKEN" not in os.environ
        assert "AWS_SECRET_ACCESS_KEY" not in os.environ
        assert "KUBERNETES_SERVICE_HOST" not in os.environ
        assert os.environ["ML_SERVING_BACKEND"] == "local"
        assert str(tmp_path) in os.environ["ML_DATABASE_URL"]

        gw_app, gw_components = qcr._build_isolated_gateway_app(tmp_path, identity, stack, cleanup)
        assert gw_components.settings.serving_backend == "local"
        assert gw_components.settings.database_url == f"sqlite:///{tmp_path / 'gw-ml.db'}"

        with TestClient(gw_app) as client:
            assert gw_app.state.endpoint_discovery is None
            info = client.get("/api/v1/platform/info")
            assert info.status_code == 200
            assert info.json()["identity"] is None
            assert client.get("/health/live").status_code == 200
            assert client.get("/health/ready").status_code == 200

    assert cleanup.gw_db_closed is True
    for key, value in _HOSTILE_AMBIENT_ENV.items():
        assert os.environ.get(key) == value


def test_f07_synthetic_identity_enforces_per_run_token() -> None:
    identity = qcr._SyntheticIdentity("expected-ephemeral-token")
    assert identity.authenticate("expected-ephemeral-token").actor_id == "synthetic-actor"
    with pytest.raises(AuthenticationRequired):
        identity.authenticate("")
    with pytest.raises(AuthenticationRequired):
        identity.authenticate("wrong-token")


def test_f08_preflight_conflict_reports_safe_bounded_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert isinstance(kwargs.get("timeout"), (int, float)) and kwargs["timeout"] > 0
        if args[:2] == ["docker", "ps"]:
            return subprocess.CompletedProcess(args, 0, stdout="deadbeef1234\n", stderr="")
        return subprocess.CompletedProcess(args, 0, stdout="29.1.3\n", stderr="")

    monkeypatch.setattr(qcr.subprocess, "run", fake_run)
    report, exit_code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)

    assert exit_code == 1
    assert report["status"] == "FAIL"
    assert report["failure_stage"] == "preflight"
    assert report["error_category"] == "PREFLIGHT_CONFLICT"
    assert report["scenario_id"] is None
    assert "error_message" not in report
    assert report["cleanup"]["verified"] is True


def _install_fake_harness_stubs(
    monkeypatch: pytest.MonkeyPatch,
    events: list[str],
    *,
    fail_at: str | None = None,
    cleanup_container_fail: bool = False,
    cleanup_network_fail: bool = False,
) -> None:
    """Stub Docker/network/server boundaries cleanly for deterministic fault injection."""
    monkeypatch.setattr(qcr, "_preflight_docker", lambda *_a, **_kw: events.append("preflight"))
    monkeypatch.setattr(qcr, "_free_port", lambda _ip="127.0.0.1": 19001)

    real_build = qcr.build_components
    build_calls = {"count": 0}

    def fake_build(settings: Any) -> Any:
        build_calls["count"] += 1
        events.append(f"build:{settings.role}")
        if fail_at == "components_gw" and build_calls["count"] == 2:
            raise RuntimeError("postgresql://secret_user:top_secret_pw@10.9.9.9:5432/prod")
        return real_build(settings)

    monkeypatch.setattr(qcr, "build_components", fake_build)

    def fake_create_network(network_name: str, stack: ExitStack, cleanup: qcr.CleanupStatus) -> str:
        events.append("network_create")

        def remove_net() -> None:
            events.append("network_remove")
            cleanup.network_removed = not cleanup_network_fail

        stack.callback(remove_net)
        if fail_at == "network_init":
            raise qcr.QualificationError("network_init", "NETWORK_INIT_FAILED")
        return "172.30.0.1"

    monkeypatch.setattr(qcr, "_create_task_network", fake_create_network)

    def fake_start_server(
        app: Any,
        host: str,
        port: int,
        stack: ExitStack,
        cleanup: qcr.CleanupStatus,
        *,
        role: str,
        stage: str,
    ) -> None:
        events.append(f"server_start:{role}")

        def stop() -> None:
            events.append(f"server_stop:{role}")
            if role == "mgmt":
                cleanup.mgmt_server_stopped = True
            else:
                cleanup.gw_server_stopped = True

        stack.callback(stop)
        if fail_at == stage:
            raise qcr.QualificationError(stage, "SERVER_START_FAILED")

    monkeypatch.setattr(qcr, "_start_server", fake_start_server)

    def fake_start_container(
        *,
        stack: ExitStack,
        cleanup: qcr.CleanupStatus,
        **kwargs: Any,
    ) -> None:
        events.append("container_start")

        def remove() -> None:
            events.append("container_remove")
            cleanup.container_removed = not cleanup_container_fail

        stack.callback(remove)
        if fail_at == "container_start":
            raise qcr.QualificationError("container_start", "CONTAINER_START_FAILED")

    monkeypatch.setattr(qcr, "_start_nginx_container", fake_start_container)

    def fake_wait_ready(_base_url: str, timeout: float = 20.0) -> None:
        events.append("proxy_ready")
        if fail_at == "proxy_ready":
            raise qcr.QualificationError("proxy_ready", "PROXY_NOT_READY")

    monkeypatch.setattr(qcr, "_wait_proxy_ready", fake_wait_ready)

    def fake_run_cmd(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if args[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(args, 0, stdout="sha256:" + "1" * 64)
        events.append("nginx_config_verify")
        conf = (
            "location = /mgmt/api/v1/catalog/connections {}\n"
            "location ^~ /mgmt/api/v1/catalog/ { proxy_read_timeout 110s; }\n"
            "proxy_read_timeout 30s; proxy_read_timeout 60s;\n"
        )
        return subprocess.CompletedProcess(args, 0, stdout=conf, stderr="")

    monkeypatch.setattr(qcr, "_run_cmd", fake_run_cmd)

    def fake_scenarios(*, report: dict[str, Any], run_state: qcr._RunState, **kwargs: Any) -> None:
        events.append("scenarios")
        run_state.scenario_id = "route_isolation_and_local_connections"
        report["scenarios"].append(
            {"name": "route_isolation_and_local_connections", "status": 200, "result": "PASS"}
        )
        if fail_at == "scenario":
            run_state.scenario_id = "fast_query_1s"
            raise qcr.QualificationError(
                "scenario", "SCENARIO_ASSERTION_FAILED", scenario_id="fast_query_1s"
            )
        if fail_at == "interrupt":
            run_state.scenario_id = "cold_start_45s"
            raise KeyboardInterrupt()

    monkeypatch.setattr(qcr, "_execute_scenarios", fake_scenarios)
    monkeypatch.setattr(qcr, "execute_native_scenarios", lambda **_: None)


@pytest.mark.parametrize(
    ("fail_at", "expected_stage", "expected_category", "expected_exit", "expected_scenario"),
    [
        ("components_gw", "components_init", "INTERNAL_ERROR", 1, None),
        ("network_init", "network_init", "NETWORK_INIT_FAILED", 1, None),
        ("management_start", "management_start", "SERVER_START_FAILED", 1, None),
        ("gateway_start", "gateway_start", "SERVER_START_FAILED", 1, None),
        ("container_start", "container_start", "CONTAINER_START_FAILED", 1, None),
        ("proxy_ready", "proxy_ready", "PROXY_NOT_READY", 1, None),
        ("scenario", "scenario", "SCENARIO_ASSERTION_FAILED", 1, "fast_query_1s"),
        ("interrupt", "scenario", "INTERRUPTED", 130, "cold_start_45s"),
    ],
)
def test_f08_partial_init_and_failure_cleanup_with_safe_reports(
    monkeypatch: pytest.MonkeyPatch,
    fail_at: str,
    expected_stage: str,
    expected_category: str,
    expected_exit: int,
    expected_scenario: str | None,
) -> None:
    """Every partial init, scenario failure, and interrupt cleans up owned resources safely."""
    for key, value in _HOSTILE_AMBIENT_ENV.items():
        monkeypatch.setenv(key, value)
    events: list[str] = []
    _install_fake_harness_stubs(monkeypatch, events, fail_at=fail_at)

    report, exit_code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)
    serialized = json.dumps(report)

    assert exit_code == expected_exit
    assert report["status"] == "FAIL"
    assert report["exit_code"] == expected_exit
    assert report["failure_stage"] == expected_stage
    assert report["error_category"] == expected_category
    assert report["scenario_id"] == expected_scenario
    assert report["cleanup"]["verified"] is True
    assert report["cleanup"]["mgmt_db_closed"] is True
    assert "error_message" not in report
    assert "top_secret_pw" not in serialized
    assert "ambient-pass" not in serialized
    assert "10.9.9.9" not in serialized

    if fail_at in {"gateway_start", "container_start", "proxy_ready", "scenario", "interrupt"}:
        assert report["cleanup"]["mgmt_server_stopped"] is True
        assert report["cleanup"]["network_removed"] is True
    if fail_at in {"container_start", "proxy_ready", "scenario", "interrupt"}:
        assert report["cleanup"]["gw_server_stopped"] is True
        assert report["cleanup"]["container_removed"] is True
        # LIFO order: container removed before network removed
        assert events.index("container_remove") < events.index("network_remove")
    if fail_at in {"scenario", "interrupt"}:
        assert len(report["scenarios"]) == 1
        assert report["scenarios"][0]["name"] == "route_isolation_and_local_connections"

    # Ambient environment restored untouched
    for key, value in _HOSTILE_AMBIENT_ENV.items():
        assert os.environ.get(key) == value


def test_f08_cleanup_failure_prevents_pass_status(monkeypatch: pytest.MonkeyPatch) -> None:
    """Incomplete owned-resource cleanup must fail rather than reporting PASS."""
    events: list[str] = []
    _install_fake_harness_stubs(monkeypatch, events, fail_at=None, cleanup_container_fail=True)

    report, exit_code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)

    assert exit_code == 1
    assert report["status"] == "FAIL"
    assert report["failure_stage"] == "cleanup"
    assert report["error_category"] == "CLEANUP_INCOMPLETE"
    assert report["cleanup"]["container_removed"] is False
    assert report["cleanup"]["verified"] is False


def test_f08_run_cmd_enforces_finite_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    def fake_timeout(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert kwargs["timeout"] == 12.0
        raise subprocess.TimeoutExpired(cmd=args, timeout=12.0, output="raw secret output")

    monkeypatch.setattr(qcr.subprocess, "run", fake_timeout)
    with pytest.raises(qcr.QualificationError) as exc_info:
        qcr._run_cmd(
            ["docker", "ps"], timeout=12.0, stage="preflight", category="DOCKER_UNAVAILABLE"
        )

    assert exc_info.value.stage == "preflight"
    assert exc_info.value.category == "DOCKER_UNAVAILABLE"
    assert "raw secret output" not in str(exc_info.value)


def test_f08_synthetic_fetcher_writes_inflight_marker_before_returning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        marker = tmp_path / "inflight.marker"
        control = tmp_path / "control.json"
        control.write_text(json.dumps({"delay_seconds": 0.0, "started_marker": str(marker)}))
        monkeypatch.setenv(qcr._DELAY_CONTROL_ENV, str(control))

        items = qcr.synthetic_delayed_fetch(
            ConnectionConfig(
                "dbc-synthetic.cloud.databricks.com",
                "/sql/1.0/warehouses/abcd",
                access_token_env="ML_DISCOVERY_DATABRICKS_TOKEN",
            ),
            MetadataQuery("tables", ("synthetic", "fdc")),
            (DiscoveryScope(("synthetic", "fdc", "trace"), frozenset({"temperature"})),),
        )
        assert marker.exists()
        assert marker.read_text() == "in-flight"
        assert items[0].name == "trace"


def test_f08_main_writes_sanitized_report_and_exit_code(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    events: list[str] = []
    _install_fake_harness_stubs(monkeypatch, events, fail_at="proxy_ready")
    out = tmp_path / "out" / "report.json"

    rc = qcr.main(["--output", str(out)])

    assert rc == 1
    payload = json.loads(out.read_text())
    assert payload["status"] == "FAIL"
    assert payload["exit_code"] == 1
    assert payload["failure_stage"] == "proxy_ready"
    assert payload["error_category"] == "PROXY_NOT_READY"
    assert payload["cleanup"]["verified"] is True
    assert "error_message" not in payload


def test_f08_active_children_leak_prevents_pass_status(monkeypatch: pytest.MonkeyPatch) -> None:
    events: list[str] = []
    _install_fake_harness_stubs(monkeypatch, events, fail_at=None)
    monkeypatch.setattr(
        qcr.multiprocessing, "active_children", lambda: [SimpleNamespace(pid=99999)]
    )

    report, exit_code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)

    assert exit_code == 1
    assert report["status"] == "FAIL"
    assert report["failure_stage"] == "cleanup"
    assert report["error_category"] == "CLEANUP_INCOMPLETE"
    assert report["cleanup"]["active_children_after"] == 1
    assert report["cleanup"]["verified"] is False


def test_pr05_catalog_harness_ordinary_delay_auth_bounds_and_proxy_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """PR #77 follow-ups: bound & authenticate test delay endpoint; bypass ambient HTTP proxies."""
    captured_app: dict[str, Any] = {}

    events: list[str] = []
    _install_fake_harness_stubs(monkeypatch, events, fail_at=None)

    real_start = qcr._start_server

    def capture_start(app: Any, *args: Any, role: str, **kwargs: Any) -> None:
        if role == "mgmt":
            captured_app["mgmt"] = app
        return real_start(app, *args, role=role, **kwargs)

    monkeypatch.setattr(qcr, "_start_server", capture_start)

    def capture_scenarios(
        *,
        headers: dict[str, str],
        report: dict[str, Any],
        **kwargs: Any,
    ) -> None:
        captured_app["headers"] = headers
        report["scenarios"] = _complete_rows()

    monkeypatch.setattr(qcr, "_execute_scenarios", capture_scenarios)

    report, exit_code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)
    assert exit_code == 0 and report["status"] == "PASS"

    with TestClient(captured_app["mgmt"]) as client:
        assert client.get("/api/v1/qual-ordinary-delay?seconds=0").status_code == 401
        assert (
            client.get(
                "/api/v1/qual-ordinary-delay?seconds=0",
                headers={"Authorization": "Bearer wrong-token"},
            ).status_code
            == 401
        )
        assert (
            client.get(
                "/api/v1/qual-ordinary-delay?seconds=41",
                headers=captured_app["headers"],
            ).status_code
            == 422
        )
        assert (
            client.get(
                "/api/v1/qual-ordinary-delay?seconds=-1",
                headers=captured_app["headers"],
            ).status_code
            == 422
        )
        ok = client.get(
            "/api/v1/qual-ordinary-delay?seconds=0",
            headers=captured_app["headers"],
        )
        assert ok.status_code == 200 and ok.json() == {"status": "completed"}

    # Verify _wait_proxy_ready disables ambient proxy resolution (trust_env=False)


def test_pr05_catalog_harness_bypasses_ambient_http_proxies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_trust_env: list[bool | None] = []
    monkeypatch.setenv("HTTP_PROXY", "http://10.255.255.1:9999")
    monkeypatch.setenv("HTTPS_PROXY", "http://10.255.255.1:9999")
    monkeypatch.setenv("ALL_PROXY", "http://10.255.255.1:9999")

    class FakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            captured_trust_env.append(kwargs.get("trust_env"))

        def __enter__(self) -> FakeClient:
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def get(self, _path: str) -> SimpleNamespace:
            return SimpleNamespace(status_code=200)

    monkeypatch.setattr(qcr.httpx, "Client", FakeClient)
    qcr._wait_proxy_ready("http://127.0.0.1:19999", timeout=1.0)
    assert captured_trust_env == [False]


def _complete_rows():
    return [
        {
            "name": name,
            "result": "PASS",
            "cleanup_verified": True,
            "peer_completed": True,
            "worker_start_verified": True,
            "physical_exit_verified": True,
            "recovery_status": 200,
            "owned_workers": 2,
            "third_worker_dispatched": False,
            "status": 429 if name == "native_shared_capacity_saturation" else 504,
            "code": "CAPACITY_EXCEEDED",
        }
        for name in qcr.ALLOWED_SCENARIO_IDS
    ]


@pytest.mark.parametrize("missing", ["scenario", "start", "exit", "peer", "capacity", "cleanup"])
def test_proxy_report_fails_closed_without_native_witnesses(missing):
    assert len(qcr.LEGACY_SCENARIOS) == 11
    assert len(native.NATIVE_SCENARIOS) == 9
    rows = _complete_rows()
    assert qcr._complete_scenario_report(rows)
    if missing == "scenario":
        rows = [row for row in rows if row["name"] != "s3_lookup_disconnect"]
    elif missing == "capacity":
        next(row for row in rows if row["name"] == "native_shared_capacity_saturation")[
            "status"
        ] = 503
    else:
        field = {
            "start": "worker_start_verified",
            "exit": "physical_exit_verified",
            "peer": "peer_completed",
            "cleanup": "cleanup_verified",
        }[missing]
        next(row for row in rows if row["name"] == "oracle_search_disconnect").pop(field)
    assert not qcr._complete_scenario_report(rows)


def test_missing_native_manifest_cannot_pass_the_existing_runner(monkeypatch):
    _install_fake_harness_stubs(monkeypatch, [])
    monkeypatch.setattr(
        qcr,
        "_execute_scenarios",
        lambda **kwargs: kwargs["report"].update(
            scenarios=[row for row in _complete_rows() if row["name"] in qcr.LEGACY_SCENARIOS],
        ),
    )
    report, code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)
    assert code == 1 and report["failure_stage"] == "scenario"
    assert set(report["missing_scenarios"]) == native.NATIVE_SCENARIOS


def test_nginx_missing_image_is_preflight_failure(monkeypatch):
    def run(args, **kwargs):
        rc = int(args[:3] == ["docker", "image", "inspect"])
        return subprocess.CompletedProcess(args, rc, stdout="", stderr="private value")

    monkeypatch.setattr(qcr.subprocess, "run", run)
    report, code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)
    assert code == 1 and report["error_category"] == "IMAGE_UNAVAILABLE"
    assert not report["scenarios"] and "private value" not in json.dumps(report)


def test_owned_network_cleanup_failure_is_visible(monkeypatch):
    _install_fake_harness_stubs(monkeypatch, [], cleanup_network_fail=True)
    report, code = qcr.execute_qualification(qcr.DEFAULT_NGINX_IMAGE)
    assert code == 1 and report["failure_stage"] == "cleanup"
    assert report["cleanup"]["network_removed"] is False


def test_native_scenarios_over_controlled_tcp_without_nginx(components, tmp_path):
    directory = tmp_path / "native"
    catalog = native.build_native_fixture(directory, NativeRuntime())
    assert catalog.oracle.provider.runtime is catalog.s3.provider.runtime
    expected_token = "controlled-native-identity"
    management = qcr.create_mgmt_app(
        services=components.services,
        identity=qcr._SyntheticIdentity(expected_token),
        native_catalog=catalog,
        catalog_service=object(),
    )
    routes = Starlette(routes=[Mount("/mgmt", app=management)])

    async def controlled_app(scope, receive, send):
        async def send_headers(message):
            if message["type"] == "http.response.start":
                message["headers"] += [
                    (b"x-content-type-options", b"nosniff"),
                    (b"x-frame-options", b"DENY"),
                    (b"referrer-policy", b"no-referrer"),
                ]
            await send(message)

        await routes(scope, receive, send_headers)

    cleanup = qcr.CleanupStatus()
    port = qcr._free_port()
    report = {"scenarios": []}
    with ExitStack() as stack:
        qcr._start_server(
            controlled_app, "127.0.0.1", port, stack, cleanup, role="mgmt", stage="management_start"
        )
        native.execute_native_scenarios(
            origin=f"http://127.0.0.1:{port}",
            headers={"Authorization": f"Bearer {expected_token}"},
            app=management,
            directory=directory,
            report=report,
            begin=lambda _: None,
        )
    cleanup.finalize()
    assert cleanup.verified
    combined = report["scenarios"] + [
        row for row in _complete_rows() if row["name"] in qcr.LEGACY_SCENARIOS
    ]
    assert qcr._complete_scenario_report(combined)
