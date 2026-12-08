"""Unit tests for isolated Compose E2E runner safety, dependency coverage, and report validation."""

from __future__ import annotations

import http.server
import io
import json
import shlex
import socket
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from scripts import run_frontend_compose_e2e as runner
from scripts.run_frontend_compose_e2e import (
    MANDATORY_SCENARIO_PREFIXES,
    REQUIRED_CORE_SERVICES,
    _approve_and_deploy_http,
    _http_json,
    assert_port_available,
    build_compose_env,
    build_playwright_env,
    teardown_compose_project,
    validate_and_sanitize_playwright_report,
)


def test_required_core_services_cover_full_runtime_stack(monkeypatch: pytest.MonkeyPatch) -> None:
    """Compose runner starts all required data, tracking, messaging, and ML runtime services."""
    expected = {
        "postgres",
        "mlflow-db",
        "rabbitmq",
        "redis",
        "minio",
        "minio-init",
        "mlflow",
        "migrate",
        "management",
        "relay",
        "supervisor",
        "control",
        "gateway",
    }
    assert set(REQUIRED_CORE_SERVICES) == expected

    probed = set()
    completed = set()
    running = set()
    monkeypatch.setattr(
        runner,
        "_wait_exec_ok",
        lambda compose, service, command, env, **options: probed.add(service),
    )
    monkeypatch.setattr(
        runner, "_wait_oneshot_completed", lambda compose, service, env: completed.add(service)
    )
    monkeypatch.setattr(
        runner, "_assert_service_running", lambda compose, service, env: running.add(service)
    )
    runner._verify_all_dependencies_ready(["docker", "compose"], {})
    assert probed == {"postgres", "mlflow-db", "rabbitmq", "redis", "mlflow"}
    assert completed == {"minio-init", "migrate"}
    assert running == {"management", "relay", "supervisor", "control", "gateway"}


def test_build_compose_env_strips_host_secrets_and_disables_otlp(tmp_path: Path) -> None:
    """Compose subprocess environment does not inherit host secrets or proxy/OTLP settings."""
    host_env = {
        "PATH": "/usr/bin:/bin",
        "HOME": "/tmp/home",
        "DOCKER_HOST": "unix:///var/run/docker.sock",
        "ML_DB_PASSWORD": "leaked-db-password",
        "APP_JWT_SECRET": "leaked-jwt-secret",
        "AWS_SECRET_ACCESS_KEY": "leaked-aws-secret",
        "HTTPS_PROXY": "http://proxy.internal:8080",
        "OTEL_EXPORTER_OTLP_ENDPOINT": "http://otel.internal:4317",
    }
    env = build_compose_env(
        host_env,
        var_dir=tmp_path / "runtime",
        contracts_root=tmp_path / "contracts-out",
        port=18080,
        uid=1000,
        gid=1000,
    )
    assert env["PATH"] == "/usr/bin:/bin"
    assert env["DOCKER_HOST"] == "unix:///var/run/docker.sock"
    assert env["OTEL_EXPORTER_OTLP_ENDPOINT"] == ""
    assert env["ML_FRONTEND_PORT"] == "18080"
    assert env["ML_UID"] == "1000"
    assert env["ML_GID"] == "1000"
    for forbidden in ("ML_DB_PASSWORD", "APP_JWT_SECRET", "AWS_SECRET_ACCESS_KEY", "HTTPS_PROXY"):
        assert forbidden not in env


def test_build_playwright_env_enforces_strict_acceptance_and_minimal_host_env(tmp_path: Path) -> None:
    """Playwright env enables strict acceptance mode and does not leak unrelated host secrets."""
    host_env = {
        "PATH": "/usr/bin:/bin",
        "ML_DB_PASSWORD": "leaked-db-password",
        "APP_JWT_SECRET": "leaked-jwt-secret",
    }
    env = build_playwright_env(
        host_env,
        base_url="http://127.0.0.1:18080",
        disposable_password="Synthetic-Password-1!",
        complete_endpoint_id="synthetic-mlp",
        complete_deployment_id="dep-123",
        complete_generation=1,
        incomplete_endpoint_id="legacy-incomplete",
        nonterminal_job_id="job-456",
        trigger_worker_url="http://127.0.0.1:19999/trigger-worker",
        raw_report_path=tmp_path / "raw.json",
    )
    assert env["SPIKE_STRICT_ACCEPTANCE"] == "1"
    assert env["SPIKE_TRAINING_JOB_ID"] == "job-456"
    assert env["SPIKE_COMPLETE_DEPLOYMENT_ID"] == "dep-123"
    assert env["SPIKE_COMPLETE_GENERATION"] == "1"
    assert "ML_DB_PASSWORD" not in env
    assert "APP_JWT_SECRET" not in env


def test_validate_and_sanitize_playwright_report_fails_closed_and_strips_raw_details() -> None:
    """Report validator enforces all mandatory scenarios, rejects skips/flaky, and strips raw logs."""
    passing_report = {
        "suites": [
            {
                "title": "integration-spike.spec.ts",
                "suites": [
                    {
                        "title": "FE-PR03",
                        "specs": [
                            {
                                "title": f"{prefix} scenario detail",
                                "tests": [
                                    {
                                        "status": "expected",
                                        "results": [
                                            {
                                                "status": "passed",
                                                "duration": 120,
                                                "stdout": [{"text": "Bearer secret-token"}],
                                                "attachments": [{"name": "trace", "path": "/tmp/a"}],
                                            }
                                        ],
                                    }
                                ],
                            }
                            for prefix in MANDATORY_SCENARIO_PREFIXES
                        ],
                    }
                ],
            }
        ]
    }
    ok, summary, violations = validate_and_sanitize_playwright_report(passing_report)
    assert ok is True
    assert violations == []
    assert summary["status"] == "PASSED"
    assert summary["counts"] == {"total": 4, "passed": 4, "failed": 0, "skipped": 0, "flaky": 0}
    serialized = str(summary)
    assert "secret-token" not in serialized
    assert "attachments" not in serialized

    # Skipping S07 must FAIL closed
    skipped_s07 = {
        "suites": [
            {
                "specs": [
                    {
                        "title": f"{prefix} scenario",
                        "tests": [
                            {
                                "status": "skipped" if prefix == "S07:" else "expected",
                                "results": [
                                    {"status": "skipped" if prefix == "S07:" else "passed", "duration": 10}
                                ],
                            }
                        ],
                    }
                    for prefix in MANDATORY_SCENARIO_PREFIXES
                ]
            }
        ]
    }
    ok_skip, summary_skip, violations_skip = validate_and_sanitize_playwright_report(skipped_s07)
    assert ok_skip is False
    assert summary_skip["status"] == "FAILED"
    assert summary_skip["counts"]["skipped"] == 1
    assert any("skipped" in v for v in violations_skip)

    # Missing mandatory scenario must FAIL closed
    missing_report = {
        "suites": [
            {
                "specs": [
                    {
                        "title": "S02: only discovery",
                        "tests": [{"status": "expected", "results": [{"status": "passed", "duration": 5}]}],
                    }
                ]
            }
        ]
    }
    ok_missing, _, violations_missing = validate_and_sanitize_playwright_report(missing_report)
    assert ok_missing is False
    assert any("S07:" in v for v in violations_missing)


def test_assert_port_available_rejects_bound_and_invalid_ports() -> None:
    """Port preflight check rejects invalid ports and already-bound loopback listeners."""
    with pytest.raises(ValueError):
        assert_port_available(80)

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen(1)
        bound_port = int(sock.getsockname()[1])
        with pytest.raises(RuntimeError, match="already in use"):
            assert_port_available(bound_port)


def test_approve_and_deploy_uses_paginated_evaluation_results_contract() -> None:
    """F01-A: runner queries paginated `/evaluation-results` (`MetadataPage[EvaluationRecord]`) and preserves approval/deployment contracts."""
    observed_requests: list[tuple[str, str, dict | None]] = []

    class ContractHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            observed_requests.append(("GET", self.path, None))
            if self.path == "/mgmt/api/v1/model_registry/bindings/bind-1/evaluation-results?limit=50&offset=0":
                payload = {
                    "items": [
                        {"evaluation_id": "eval-rej", "decision": "REJECTED_BY_POLICY"},
                    ],
                    "limit": 50,
                    "offset": 0,
                    "next_offset": 1,
                }
                self._send_json(200, payload)
                return
            if self.path == "/mgmt/api/v1/model_registry/bindings/bind-1/evaluation-results?limit=50&offset=1":
                payload = {
                    "items": [
                        {"evaluation_id": "eval-ok", "decision": "APPROVED_BY_POLICY"},
                    ],
                    "limit": 50,
                    "offset": 1,
                    "next_offset": None,
                }
                self._send_json(200, payload)
                return
            self._send_json(404, {"detail": "unexpected route"})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else None
            observed_requests.append(("POST", self.path, body))
            if self.path == "/mgmt/api/v1/model_registry/bindings/bind-1/approvals":
                assert body == {"evaluation_id": "eval-ok", "environment": "dev"}
                self._send_json(201, {"approval_id": "appr-1"})
                return
            if self.path == "/mgmt/api/v1/deployments":
                assert body == {
                    "endpoint_id": "synthetic-mlp",
                    "model_binding_id": "bind-1",
                    "approval_id": "appr-1",
                }
                self._send_json(202, {"deployment_id": "dep-1", "generation": 1, "state": "REQUESTED"})
                return
            self._send_json(404, {"detail": "unexpected route"})

        def _send_json(self, code: int, payload: object) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ContractHandler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        dep_id, gen = _approve_and_deploy_http(
            f"http://127.0.0.1:{port}",
            "synthetic-token",
            binding_id="bind-1",
            endpoint_id="synthetic-mlp",
        )
        assert (dep_id, gen) == ("dep-1", 1)
        assert [path for _, path, _ in observed_requests] == [
            "/mgmt/api/v1/model_registry/bindings/bind-1/evaluation-results?limit=50&offset=0",
            "/mgmt/api/v1/model_registry/bindings/bind-1/evaluation-results?limit=50&offset=1",
            "/mgmt/api/v1/model_registry/bindings/bind-1/approvals",
            "/mgmt/api/v1/deployments",
        ]
    finally:
        server.shutdown()
        server.server_close()


def test_http_json_ignores_host_proxy_forbids_redirects_and_rejects_non_loopback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """F07-A: loopback fixture HTTP ignores host proxy env vars, forbids redirects, and rejects non-loopback hosts."""
    redirect_target_hits = 0

    class LoopbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            nonlocal redirect_target_hits
            if self.path == "/ok":
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "/target")
                self.end_headers()
                return
            if self.path == "/target":
                redirect_target_hits += 1
                self.send_response(200)
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            return

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), LoopbackHandler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        status, payload = _http_json("GET", f"http://127.0.0.1:{port}/ok")
        assert status == 200
        assert payload == {"ok": True}

        redir_status, _ = _http_json("GET", f"http://127.0.0.1:{port}/redirect")
        assert redir_status == 302
        assert redirect_target_hits == 0

        with pytest.raises(ValueError, match="loopback"):
            _http_json("GET", "http://example.com/api")
    finally:
        server.shutdown()
        server.server_close()


def test_teardown_preserves_work_dir_on_compose_down_failure_and_deletes_only_on_success(
    tmp_path: Path,
) -> None:
    """F07-A: failed teardown preserves `.env.ml`/runtime dirs while removing raw reports and emits an executable shell-quoted recovery command without secrets."""
    work_fail = tmp_path / "work fail dir"
    var_dir = work_fail / "runtime"
    contracts_root = work_fail / "contracts-out"
    var_dir.mkdir(parents=True)
    contracts_root.mkdir(parents=True)
    env_fail = work_fail / ".env.ml"
    env_fail.write_text("ML_DB_PASSWORD=synthetic\n", encoding="utf-8")
    raw_fail = work_fail / "playwright-raw.json"
    raw_fail.write_text('{"raw":"secret-bearing"}\n', encoding="utf-8")

    fail_compose_env = {
        "ML_RUNTIME_ROOT": str(var_dir),
        "ML_FRONTEND_CONTRACTS_ROOT": str(contracts_root),
        "ML_FRONTEND_PORT": "18080",
        "ML_UID": "1001",
        "ML_GID": "1002",
        "ML_DB_PASSWORD": "must-never-appear-in-output",
    }

    err_buf = io.StringIO()
    ok_fail = teardown_compose_project(
        compose=["docker", "compose", "-p", "proj-fail"],
        compose_env=fail_compose_env,
        project="proj-fail",
        work_dir=work_fail,
        env_file=env_fail,
        raw_report_path=raw_fail,
        run_cmd=lambda *a, **kw: subprocess.CompletedProcess(a[0], 1, "", "failed"),
        err_stream=err_buf,
    )
    assert ok_fail is False
    assert not raw_fail.exists()
    assert work_fail.is_dir()
    assert env_fail.is_file()
    assert var_dir.is_dir()

    err_text = err_buf.getvalue()
    assert "must-never-appear-in-output" not in err_text
    assert "Manual cleanup command:" in err_text
    cmd_line = next(
        line.strip()
        for line in err_text.splitlines()
        if "docker compose" in line and "--env-file" in line
    )
    tokens = shlex.split(cmd_line)
    assert f"ML_RUNTIME_ROOT={var_dir}" in tokens
    assert f"ML_FRONTEND_CONTRACTS_ROOT={contracts_root}" in tokens
    assert "ML_FRONTEND_PORT=18080" in tokens
    assert "ML_UID=1001" in tokens
    assert "ML_GID=1002" in tokens
    assert "--env-file" in tokens and str(env_fail) in tokens
    assert "-p" in tokens and "proj-fail" in tokens
    assert tokens[-4:] == ["contract-export", "down", "--volumes", "--remove-orphans"]

    work_ok = tmp_path / "work-ok"
    (work_ok / "runtime").mkdir(parents=True)
    env_ok = work_ok / ".env.ml"
    env_ok.write_text("ML_DB_PASSWORD=synthetic\n", encoding="utf-8")
    raw_ok = work_ok / "playwright-raw.json"
    raw_ok.write_text("{}\n", encoding="utf-8")

    ok_pass = teardown_compose_project(
        compose=["docker", "compose", "-p", "proj-ok"],
        compose_env={},
        project="proj-ok",
        work_dir=work_ok,
        env_file=env_ok,
        raw_report_path=raw_ok,
        run_cmd=lambda *a, **kw: subprocess.CompletedProcess(a[0], 0, "", ""),
        err_stream=io.StringIO(),
    )
    assert ok_pass is True
    assert not work_ok.exists()


def test_direct_script_invocation_help_succeeds() -> None:
    """Running scripts/run_frontend_compose_e2e.py directly works without PYTHONPATH."""
    script = Path(__file__).resolve().parents[1] / "scripts" / "run_frontend_compose_e2e.py"
    result = subprocess.run(
        [sys.executable, str(script), "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert "--report-json" in result.stdout


def test_resolve_owned_supervisor_container_id_enforces_unique_stopped_owned_target() -> None:
    """S07 supervisor lookup accepts one stopped owned container and fails closed otherwise."""
    valid_cid = "a1b2c3d4e5f6"
    calls: list[tuple[list[str], int | None]] = []

    def fake_ok(cmd, **kwargs):
        calls.append((cmd, kwargs.get("timeout")))
        if "ps" in cmd:
            return subprocess.CompletedProcess(cmd, 0, f"{valid_cid}\n", "")
        return subprocess.CompletedProcess(cmd, 0, "proj-s07 supervisor false\n", "")

    resolved = runner._resolve_owned_supervisor_container_id(
        ["docker", "compose", "-p", "proj-s07"],
        {"PATH": "/usr/bin"},
        project="proj-s07",
        run_cmd=fake_ok,
    )
    assert resolved == valid_cid
    assert all(timeout == runner.SUPERVISOR_TRIGGER_TIMEOUT_SECONDS for _, timeout in calls)

    with pytest.raises(RuntimeError, match="found 0"):
        runner._resolve_owned_supervisor_container_id(
            ["docker", "compose"],
            {},
            project="proj-s07",
            run_cmd=lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, "\n", ""),
        )

    with pytest.raises(RuntimeError, match="found 2"):
        runner._resolve_owned_supervisor_container_id(
            ["docker", "compose"],
            {},
            project="proj-s07",
            run_cmd=lambda cmd, **kw: subprocess.CompletedProcess(
                cmd, 0, "a1b2c3d4e5f6\nf6e5d4c3b2a1\n", ""
            ),
        )

    with pytest.raises(RuntimeError, match="is not project"):
        runner._resolve_owned_supervisor_container_id(
            ["docker", "compose"],
            {},
            project="proj-s07",
            run_cmd=lambda cmd, **kw: (
                subprocess.CompletedProcess(cmd, 0, f"{valid_cid}\n", "")
                if "ps" in cmd
                else subprocess.CompletedProcess(cmd, 0, "other-proj supervisor false\n", "")
            ),
        )

    with pytest.raises(RuntimeError, match="must be stopped"):
        runner._resolve_owned_supervisor_container_id(
            ["docker", "compose"],
            {},
            project="proj-s07",
            run_cmd=lambda cmd, **kw: (
                subprocess.CompletedProcess(cmd, 0, f"{valid_cid}\n", "")
                if "ps" in cmd
                else subprocess.CompletedProcess(cmd, 0, "proj-s07 supervisor true\n", "")
            ),
        )


def test_supervisor_trigger_server_is_bounded_serialized_and_idempotent() -> None:
    """S07 trigger server requires a valid ID, bounds docker start, and runs once concurrently."""
    with pytest.raises(ValueError, match="verified single owned supervisor"):
        runner._start_supervisor_trigger_server(
            ["docker", "compose"], {}, supervisor_container_id=""
        )

    cid = "0123456789abcdef"
    observed: list[tuple[list[str], int | None]] = []
    entered = threading.Event()
    release = threading.Event()

    def slow_start(cmd, **kwargs):
        observed.append((cmd, kwargs.get("timeout")))
        entered.set()
        release.wait(timeout=5)
        return subprocess.CompletedProcess(cmd, 0, cid + "\n", "")

    server, url = runner._start_supervisor_trigger_server(
        ["docker", "compose", "-p", "proj-s07"],
        {"PATH": "/usr/bin"},
        supervisor_container_id=cid,
        run_cmd=slow_start,
        timeout_seconds=15,
    )
    try:
        results: list[tuple[int, object]] = []

        def post_trigger() -> None:
            results.append(_http_json("POST", url))

        t1 = threading.Thread(target=post_trigger)
        t2 = threading.Thread(target=post_trigger)
        t1.start()
        assert entered.wait(timeout=5)
        t2.start()
        release.set()
        t1.join(timeout=5)
        t2.join(timeout=5)
        assert results == [(200, {"status": "started"}), (200, {"status": "started"})]
        assert observed == [(["docker", "start", cid], 15)]

        bad_status, _ = _http_json("POST", url.replace("/trigger-worker", "/cancel"))
        assert bad_status == 404
        assert len(observed) == 1
    finally:
        server.shutdown()
        server.server_close()

    def timed_out_start(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout", 15))

    timeout_server, timeout_url = runner._start_supervisor_trigger_server(
        ["docker", "compose"],
        {},
        supervisor_container_id=cid,
        run_cmd=timed_out_start,
        timeout_seconds=5,
    )
    try:
        status, _ = _http_json("POST", timeout_url)
        assert status == 504
    finally:
        timeout_server.shutdown()
        timeout_server.server_close()


