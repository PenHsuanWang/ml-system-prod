"""Unit tests for isolated Compose E2E runner safety, dependency coverage, and report validation."""

from __future__ import annotations

import socket
from pathlib import Path

import pytest

from scripts.run_frontend_compose_e2e import (
    MANDATORY_SCENARIO_PREFIXES,
    REQUIRED_CORE_SERVICES,
    assert_port_available,
    build_compose_env,
    build_playwright_env,
    validate_and_sanitize_playwright_report,
)


def test_required_core_services_cover_full_runtime_stack() -> None:
    """Compose runner starts all required data, tracking, messaging, and ML runtime services."""
    expected = {
        "postgres",
        "mlflow-db",
        "rabbitmq",
        "redis",
        "mongo",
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
    assert expected.issubset(set(REQUIRED_CORE_SERVICES))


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
