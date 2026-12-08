"""Reproducible isolated Docker Compose + Playwright E2E runner for FE-PR03 (S01–S08).

Executes the full non-circular Compose bootstrap sequence against an isolated project,
disposable credentials, isolated runtime/contracts directories, all required backend
dependencies (PostgreSQL, MLflow DB, RabbitMQ, Redis, MinIO, MinIO init,
MLflow, Alembic migrations, Management, Relay, Supervisor, Control, Gateway), real
HTTP fixture preparation (least-privilege actors, dataset seeding, real MLP training,
verified contract publication via ``bootstrap.prediction_contract_cli``, approval,
deployment of complete and incomplete endpoints, and a real nonterminal S07 job),
and the hardened read-only Nginx Web container.

Runs ``frontend/e2e/integration-spike.spec.ts`` in strict fail-closed acceptance mode,
validates the Playwright JSON report against mandatory scenarios, writes a sanitized
summary when ``--report-json`` is provided, and tears down only this project's resources.

Fails closed when Docker or Docker Compose is unavailable.
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from bootstrap.init_files import env_values  # noqa: E402
from scripts.create_ml_env import operator_identity_url, publisher_identity_environment  # noqa: E402

FRONTEND_DIR = REPO_ROOT / "frontend"

REQUIRED_CORE_SERVICES: tuple[str, ...] = (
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
)

MANDATORY_SCENARIO_PREFIXES: tuple[str, ...] = (
    "S02:",
    "S03–S06 & S08:",
    "S07:",
    "FE03-V29 / V30 / V36:",
)

ALLOWED_COMPOSE_HOST_ENV: tuple[str, ...] = (
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "COMPOSE_ANSI",
)

ALLOWED_PLAYWRIGHT_HOST_ENV: tuple[str, ...] = (
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
    "PLAYWRIGHT_BROWSERS_PATH",
    "NODE_EXTRA_CA_CERTS",
)

CONTRACT_REVIEW_USAGE: dict[str, str] = {
    "display_name": "Synthetic MLP Quality Classifier",
    "purpose": "FE-PR03 synthetic MLP inference qualification endpoint.",
    "applicable_conditions": "Synthetic engineering qualification only.",
    "usage_notes": "Uncalibrated softmax scores. Units are unspecified.",
    "support_info": "Contact the synthetic platform spike owner.",
}


def build_compose_env(
    host_env: dict[str, str],
    *,
    var_dir: Path,
    contracts_root: Path,
    port: int,
    uid: int,
    gid: int,
) -> dict[str, str]:
    """Construct a minimal allowlisted environment for isolated Docker Compose commands."""
    env = {key: host_env[key] for key in ALLOWED_COMPOSE_HOST_ENV if key in host_env}
    env.update(
        {
            "ML_RUNTIME_ROOT": str(var_dir),
            "ML_FRONTEND_CONTRACTS_ROOT": str(contracts_root),
            "ML_FRONTEND_PORT": str(port),
            "ML_UID": str(uid),
            "ML_GID": str(gid),
            "OTEL_EXPORTER_OTLP_ENDPOINT": "",
        }
    )
    return env


def build_playwright_env(
    host_env: dict[str, str],
    *,
    base_url: str,
    disposable_password: str,
    complete_endpoint_id: str,
    complete_deployment_id: str,
    complete_generation: int,
    incomplete_endpoint_id: str,
    nonterminal_job_id: str,
    trigger_worker_url: str,
    raw_report_path: Path,
) -> dict[str, str]:
    """Construct a minimal allowlisted environment for strict Playwright execution."""
    env = {key: host_env[key] for key in ALLOWED_PLAYWRIGHT_HOST_ENV if key in host_env}
    env.update(
        {
            "PLAYWRIGHT_BASE_URL": base_url,
            "PLAYWRIGHT_JSON_OUTPUT": str(raw_report_path),
            "SPIKE_STRICT_ACCEPTANCE": "1",
            "SPIKE_TENANT_A": "tenant-alpha",
            "SPIKE_TENANT_B": "tenant-beta",
            "SPIKE_PREDICTOR_USER": "alpha_predictor",
            "SPIKE_TRAINER_USER": "alpha_trainer",
            "SPIKE_TENANT_B_USER": "beta_predictor",
            "SPIKE_PASSWORD": disposable_password,
            "SPIKE_DATASET_ID": "dataset-demo",
            "SPIKE_COMPLETE_ENDPOINT_ID": complete_endpoint_id,
            "SPIKE_COMPLETE_DEPLOYMENT_ID": complete_deployment_id,
            "SPIKE_COMPLETE_GENERATION": str(complete_generation),
            "SPIKE_INCOMPLETE_ENDPOINT_ID": incomplete_endpoint_id,
            "SPIKE_TRAINING_JOB_ID": nonterminal_job_id,
            "SPIKE_TRIGGER_WORKER_URL": trigger_worker_url,
        }
    )
    return env


def _collect_playwright_tests(suites: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Flatten nested Playwright JSON suite records into sanitized per-test summaries."""
    collected: list[dict[str, Any]] = []
    for suite in suites:
        for spec in suite.get("specs", []):
            title = str(spec.get("title", ""))
            for test_entry in spec.get("tests", []):
                status = str(test_entry.get("status", "unknown"))
                results = test_entry.get("results", [])
                duration_ms = sum(int(r.get("duration", 0)) for r in results if isinstance(r, dict))
                final_result_status = (
                    str(results[-1].get("status", "unknown"))
                    if results and isinstance(results[-1], dict)
                    else "unknown"
                )
                collected.append(
                    {
                        "title": title,
                        "outcome": status,
                        "result_status": final_result_status,
                        "duration_ms": duration_ms,
                    }
                )
        child_suites = suite.get("suites", [])
        if isinstance(child_suites, list) and child_suites:
            collected.extend(_collect_playwright_tests(child_suites))
    return collected


def validate_and_sanitize_playwright_report(
    raw_report: dict[str, Any],
    *,
    required_prefixes: tuple[str, ...] = MANDATORY_SCENARIO_PREFIXES,
) -> tuple[bool, dict[str, Any], list[str]]:
    """Validate mandatory scenarios fail-closed and return a sanitized summary object.

    Strips stdout, stderr, attachments, raw errors, URLs, and credentials so the
    resulting summary is safe to persist as evidence.
    """
    suites = raw_report.get("suites")
    if not isinstance(suites, list):
        return (
            False,
            {
                "schema_version": "fe-pr03-sanitized-summary-v1",
                "generated_at_utc": datetime.now(timezone.utc).isoformat(),
                "status": "FAILED",
                "counts": {"total": 0, "passed": 0, "failed": 0, "skipped": 0, "flaky": 0},
                "tests": [],
                "violations": ["Playwright JSON report is missing 'suites' list."],
            },
            ["Playwright JSON report is missing 'suites' list."],
        )

    tests = _collect_playwright_tests(suites)
    passed = sum(1 for t in tests if t["outcome"] == "expected" and t["result_status"] == "passed")
    skipped = sum(1 for t in tests if t["outcome"] == "skipped" or t["result_status"] == "skipped")
    flaky = sum(1 for t in tests if t["outcome"] == "flaky")
    failed = len(tests) - passed - skipped - flaky

    violations: list[str] = []
    if len(tests) == 0:
        violations.append("Zero Playwright tests were recorded in the report.")
    if failed > 0:
        violations.append(f"{failed} Playwright test(s) failed.")
    if skipped > 0:
        violations.append(f"{skipped} Playwright test(s) were skipped (strict mode forbids skips).")
    if flaky > 0:
        violations.append(f"{flaky} Playwright test(s) were flaky (strict mode forbids retries/flaky).")

    for prefix in required_prefixes:
        matching = [t for t in tests if t["title"].startswith(prefix)]
        if not matching:
            violations.append(f"Mandatory scenario missing from report: '{prefix}'")
        elif not all(t["outcome"] == "expected" and t["result_status"] == "passed" for t in matching):
            violations.append(f"Mandatory scenario did not pass cleanly: '{prefix}'")

    ok = len(violations) == 0
    summary: dict[str, Any] = {
        "schema_version": "fe-pr03-sanitized-summary-v1",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "status": "PASSED" if ok else "FAILED",
        "counts": {
            "total": len(tests),
            "passed": passed,
            "failed": failed,
            "skipped": skipped,
            "flaky": flaky,
        },
        "tests": tests,
        "violations": violations,
    }
    return ok, summary, violations


def assert_port_available(port: int) -> None:
    """Verify the chosen host loopback port is valid and currently unbound."""
    if not (1024 <= port <= 65535):
        raise ValueError(f"Host loopback port must be between 1024 and 65535 (got {port})")
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
        except OSError as exc:
            raise RuntimeError(
                f"Host loopback port 127.0.0.1:{port} is already in use; choose a free --port"
            ) from exc


def assert_isolated_dir_ready(path: Path, uid: int, gid: int) -> None:
    """Confirm a freshly created isolated directory exists, is empty, and is owned by uid/gid."""
    if not path.is_dir():
        raise RuntimeError(f"Expected isolated directory to exist: {path.name}")
    if any(path.iterdir()):
        raise RuntimeError(f"Isolated directory must start empty: {path.name}")
    stat_info = path.stat()
    if stat_info.st_uid != uid or stat_info.st_gid != gid:
        raise RuntimeError(f"Isolated directory ownership mismatch on {path.name}")
    if not os.access(path, os.R_OK | os.W_OK | os.X_OK):
        raise RuntimeError(f"Isolated directory is not readable/writable: {path.name}")


def _run(
    cmd: list[str],
    *,
    cwd: Path = REPO_ROOT,
    env: dict[str, str] | None = None,
    check: bool = True,
    capture_output: bool = False,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        text=True,
        check=check,
        capture_output=capture_output,
    )


def _check_docker_ready(env: dict[str, str]) -> None:
    for probe in (["docker", "info"], ["docker", "compose", "version"]):
        result = subprocess.run(
            probe,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            detail = (result.stderr or "").strip().splitlines()
            sanitized = detail[-1] if detail else "daemon unavailable"
            raise RuntimeError(
                f"Docker runtime prerequisite failed ({' '.join(probe)}): {sanitized}"
            )


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Forbid automatic HTTP redirects on loopback fixture requests."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


_LOOPBACK_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)


def _http_json(
    method: str,
    url: str,
    *,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 15.0,
) -> tuple[int, Any]:
    parsed_url = urllib.parse.urlsplit(url)
    if parsed_url.scheme != "http" or parsed_url.hostname != "127.0.0.1":
        raise ValueError("Fixture HTTP helper permits only loopback http://127.0.0.1 URLs")
    req_headers = {"Accept": "application/json", **(headers or {})}
    data: bytes | None = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with _LOOPBACK_OPENER.open(request, timeout=timeout) as resp:
            raw = resp.read()
            parsed = json.loads(raw.decode("utf-8")) if raw else None
            return resp.status, parsed
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            parsed = {"detail": f"HTTP {exc.code}"}
        return exc.code, parsed


def _wait_http(url: str, timeout_seconds: float = 90.0) -> None:
    deadline = time.monotonic() + timeout_seconds
    last_err = "no response"
    while time.monotonic() < deadline:
        try:
            status, _ = _http_json("GET", url, timeout=3.0)
            if status == 200:
                return
            last_err = f"HTTP {status}"
        except Exception as exc:
            last_err = type(exc).__name__
        time.sleep(1.0)
    raise TimeoutError(f"Timed out waiting for readiness endpoint {url}: {last_err}")


def _compose_base(project: str, env_file: Path) -> list[str]:
    return [
        "docker",
        "compose",
        "--env-file",
        str(env_file),
        "-f",
        str(REPO_ROOT / "compose.ml.yaml"),
        "-f",
        str(REPO_ROOT / "compose.ml.frontend.yaml"),
        "-p",
        project,
    ]


def _container_id(compose: list[str], service: str, env: dict[str, str]) -> str:
    res = _run([*compose, "ps", "-a", "-q", service], env=env, capture_output=True)
    cid = res.stdout.strip().splitlines()[0] if res.stdout.strip() else ""
    if not cid:
        raise RuntimeError(f"Compose container for service '{service}' was not created")
    return cid


def _wait_oneshot_completed(
    compose: list[str],
    service: str,
    env: dict[str, str],
    timeout_seconds: float = 120.0,
) -> None:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        cid = _container_id(compose, service, env)
        res = _run(
            ["docker", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", cid],
            env=env,
            capture_output=True,
        )
        parts = res.stdout.strip().split()
        if len(parts) == 2:
            status, exit_code = parts[0], parts[1]
            if status == "exited":
                if exit_code == "0":
                    return
                raise RuntimeError(
                    f"Required one-shot service '{service}' exited with non-zero code {exit_code}"
                )
        time.sleep(1.0)
    raise TimeoutError(f"Timed out waiting for one-shot service '{service}' to complete")


def _wait_exec_ok(
    compose: list[str],
    service: str,
    command: list[str],
    env: dict[str, str],
    *,
    expected_substring: str | None = None,
    timeout_seconds: float = 90.0,
) -> None:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        res = subprocess.run(
            [*compose, "exec", "-T", service, *command],
            cwd=REPO_ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        if res.returncode == 0 and (
            expected_substring is None or expected_substring in (res.stdout or "")
        ):
            return
        time.sleep(1.0)
    raise TimeoutError(f"Timed out verifying dependency readiness for service '{service}'")


def _assert_service_running(compose: list[str], service: str, env: dict[str, str]) -> None:
    cid = _container_id(compose, service, env)
    res = _run(
        ["docker", "inspect", "--format", "{{.State.Status}}", cid],
        env=env,
        capture_output=True,
    )
    status = res.stdout.strip()
    if status != "running":
        raise RuntimeError(f"Required runtime service '{service}' is not running (status={status})")


def _verify_all_dependencies_ready(compose: list[str], env: dict[str, str]) -> None:
    """Verify every required Compose dependency before proceeding with fixture preparation."""
    _wait_exec_ok(compose, "postgres", ["pg_isready", "-U", "ml", "-d", "ml"], env)
    _wait_exec_ok(compose, "mlflow-db", ["pg_isready", "-U", "mlflow", "-d", "mlflow"], env)
    _wait_exec_ok(compose, "rabbitmq", ["rabbitmq-diagnostics", "-q", "ping"], env)
    _wait_exec_ok(compose, "redis", ["redis-cli", "ping"], env, expected_substring="PONG")
    _wait_oneshot_completed(compose, "minio-init", env)
    _wait_oneshot_completed(compose, "migrate", env)
    _wait_exec_ok(
        compose,
        "mlflow",
        [
            "python",
            "-c",
            "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/health', timeout=2)",
        ],
        env,
    )
    for role in ("management", "relay", "supervisor", "control", "gateway"):
        _assert_service_running(compose, role, env)


def _login_http(base_url: str, tenant_id: str, username: str, password: str) -> str:
    status, payload = _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/identity/login",
        body={"tenant_id": tenant_id, "username": username, "password": password},
    )
    if status != 200 or not isinstance(payload, dict) or not payload.get("access_token"):
        raise RuntimeError(f"Login failed for synthetic actor '{username}' (HTTP {status})")
    return str(payload["access_token"])


def _logout_http(base_url: str, token: str) -> None:
    _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/identity/logout",
        headers={"Authorization": f"Bearer {token}"},
    )


def _register_user_http(
    base_url: str,
    admin_token: str,
    username: str,
    password: str,
    permissions: list[str],
) -> None:
    status, _ = _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/identity/register",
        headers={"Authorization": f"Bearer {admin_token}"},
        body={"username": username, "password": password, "permissions": permissions},
    )
    if status != 201:
        raise RuntimeError(f"Registering least-privilege actor '{username}' failed (HTTP {status})")


def _submit_mlp_training_job_http(
    base_url: str,
    token: str,
    idempotency_key: str,
    *,
    seed: int = 42,
) -> str:
    status, payload = _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/training/jobs",
        headers={
            "Authorization": f"Bearer {token}",
            "Idempotency-Key": idempotency_key,
        },
        body={
            "spec": {
                "schema_version": "1",
                "recipe": {"id": "nn_classifier", "version": "1.0.0"},
                "dataset": {"id": "dataset-demo", "version": "2026-10-28-v1"},
                "training": {"seed": seed},
            }
        },
    )
    if status != 202 or not isinstance(payload, dict) or not payload.get("job_id"):
        raise RuntimeError(f"Submitting real MLP training job failed (HTTP {status})")
    return str(payload["job_id"])


def _wait_training_job_succeeded(
    base_url: str,
    token: str,
    job_id: str,
    timeout_seconds: float = 180.0,
) -> str:
    deadline = time.monotonic() + timeout_seconds
    last_state = "unknown"
    while time.monotonic() < deadline:
        status, payload = _http_json(
            "GET",
            f"{base_url}/mgmt/api/v1/training/jobs/{job_id}",
            headers={"Authorization": f"Bearer {token}"},
        )
        if status == 200 and isinstance(payload, dict):
            last_state = str(payload.get("state", "unknown"))
            if last_state == "SUCCEEDED":
                binding_id = payload.get("model_binding_id")
                if not binding_id:
                    raise RuntimeError(f"Training job '{job_id}' succeeded without model_binding_id")
                return str(binding_id)
            if last_state in ("FAILED", "CANCELLED"):
                err_code = payload.get("error_code")
                raise RuntimeError(
                    f"Training job '{job_id}' reached terminal {last_state} (error_code={err_code})"
                )
        time.sleep(1.5)
    raise TimeoutError(f"Timed out waiting for training job '{job_id}' to succeed (last={last_state})")


def _find_approved_evaluation_http(
    base_url: str,
    admin_token: str,
    *,
    binding_id: str,
    max_pages: int = 10,
) -> str:
    """Query paginated governance evaluation-results (`MetadataPage[EvaluationRecord]`) for an approved evaluation."""
    headers = {"Authorization": f"Bearer {admin_token}"}
    offset = 0
    for _ in range(max_pages):
        eval_status, eval_payload = _http_json(
            "GET",
            f"{base_url}/mgmt/api/v1/model_registry/bindings/{binding_id}/evaluation-results"
            f"?limit=50&offset={offset}",
            headers=headers,
        )
        if eval_status != 200 or not isinstance(eval_payload, dict):
            raise RuntimeError(
                f"Listing evaluation-results for binding '{binding_id}' failed (HTTP {eval_status})"
            )
        items = eval_payload.get("items")
        if not isinstance(items, list):
            raise RuntimeError(
                f"Invalid MetadataPage response from evaluation-results for binding '{binding_id}'"
            )
        approved_eval = next(
            (
                item
                for item in items
                if isinstance(item, dict)
                and item.get("decision") == "APPROVED_BY_POLICY"
                and isinstance(item.get("evaluation_id"), str)
                and item["evaluation_id"]
            ),
            None,
        )
        if approved_eval is not None:
            return str(approved_eval["evaluation_id"])
        next_offset = eval_payload.get("next_offset")
        if next_offset is None:
            break
        if not isinstance(next_offset, int) or next_offset <= offset:
            raise RuntimeError(
                f"Invalid next_offset returned by evaluation-results for binding '{binding_id}'"
            )
        offset = next_offset
    raise RuntimeError(f"No APPROVED_BY_POLICY evaluation found for binding '{binding_id}'")


def _approve_and_deploy_http(
    base_url: str,
    admin_token: str,
    *,
    binding_id: str,
    endpoint_id: str,
) -> tuple[str, int]:
    headers = {"Authorization": f"Bearer {admin_token}"}
    evaluation_id = _find_approved_evaluation_http(
        base_url, admin_token, binding_id=binding_id
    )

    app_status, app_payload = _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/model_registry/bindings/{binding_id}/approvals",
        headers=headers,
        body={"evaluation_id": evaluation_id, "environment": "dev"},
    )
    if app_status != 201 or not isinstance(app_payload, dict) or not app_payload.get("approval_id"):
        raise RuntimeError(
            f"Approving binding '{binding_id}' for dev failed (HTTP {app_status})"
        )

    dep_status, dep_payload = _http_json(
        "POST",
        f"{base_url}/mgmt/api/v1/deployments",
        headers=headers,
        body={
            "endpoint_id": endpoint_id,
            "model_binding_id": binding_id,
            "approval_id": app_payload["approval_id"],
        },
    )
    if dep_status != 202 or not isinstance(dep_payload, dict) or not dep_payload.get("deployment_id"):
        raise RuntimeError(f"Creating deployment for '{endpoint_id}' failed (HTTP {dep_status})")
    return str(dep_payload["deployment_id"]), int(dep_payload["generation"])


def _wait_deployment_active_and_discoverable(
    base_url: str,
    *,
    admin_token: str,
    predictor_token: str,
    deployment_id: str,
    endpoint_id: str,
    expected_contract_status: str,
    timeout_seconds: float = 120.0,
) -> None:
    deadline = time.monotonic() + timeout_seconds
    last_dep_state = "unknown"
    while time.monotonic() < deadline:
        dep_status, dep_payload = _http_json(
            "GET",
            f"{base_url}/mgmt/api/v1/deployments/{deployment_id}",
            headers={"Authorization": f"Bearer {admin_token}"},
        )
        if dep_status == 200 and isinstance(dep_payload, dict):
            last_dep_state = str(dep_payload.get("state", "unknown"))
            if last_dep_state == "FAILED":
                raise RuntimeError(f"Deployment '{deployment_id}' for '{endpoint_id}' failed")
            if last_dep_state == "ACTIVE":
                ep_status, ep_payload = _http_json(
                    "GET",
                    f"{base_url}/gateway/api/v1/prediction/endpoints/{endpoint_id}",
                    headers={"Authorization": f"Bearer {predictor_token}"},
                )
                if (
                    ep_status == 200
                    and isinstance(ep_payload, dict)
                    and ep_payload.get("route_state") == "active"
                    and ep_payload.get("contract_status") == expected_contract_status
                    and ep_payload.get("deployment_id") == deployment_id
                ):
                    return
        time.sleep(1.5)
    raise TimeoutError(
        f"Timed out waiting for endpoint '{endpoint_id}' deployment '{deployment_id}' "
        f"to become ACTIVE and discoverable (last_state={last_dep_state})"
    )


def _publish_verified_contract(
    compose: list[str],
    compose_env: dict[str, str],
    *,
    var_dir: Path,
    env_file: Path,
    binding_id: str,
    admin_token: str,
) -> None:
    """Publish verified technical + usage contract via authoritative CLI using private 0600 token file."""
    token_file = var_dir / f".pub-token-{secrets.token_hex(6)}"
    review_file = var_dir / f".pub-review-{secrets.token_hex(6)}.json"
    try:
        fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, f"{admin_token}\n".encode("utf-8"))
        finally:
            os.close(fd)
        os.chmod(token_file, 0o600)
        review_file.write_text(json.dumps(CONTRACT_REVIEW_USAGE), encoding="utf-8")
        os.chmod(review_file, 0o600)

        _run(
            [
                *compose,
                "run", "--rm", "--no-deps", "-T",
                "-e", "APP_IDENTITY_DATABASE_URL", "-e", "APP_JWT_SECRET",
                "supervisor",
                "python",
                "-m",
                "bootstrap.prediction_contract_cli",
                "--binding-id",
                binding_id,
                "--review-file",
                f"/app/var/{review_file.name}",
                "--token-file",
                f"/app/var/{token_file.name}",
            ],
            env={**compose_env, **publisher_identity_environment(env_values(env_file.read_text()))},
        )
    finally:
        for secret_file in (token_file, review_file):
            try:
                secret_file.unlink(missing_ok=True)
            except OSError:
                pass


_DOCKER_CONTAINER_ID_RE = re.compile(r"^[a-f0-9]{12,64}$")
SUPERVISOR_TRIGGER_TIMEOUT_SECONDS = 30


def _resolve_owned_supervisor_container_id(
    compose: list[str],
    compose_env: dict[str, str],
    *,
    project: str,
    run_cmd: Any = subprocess.run,
) -> str:
    """Resolve and verify one stopped project-owned supervisor container ID."""
    ps_res = run_cmd(
        [*compose, "ps", "-aq", "supervisor"],
        cwd=REPO_ROOT,
        env=compose_env,
        text=True,
        capture_output=True,
        timeout=SUPERVISOR_TRIGGER_TIMEOUT_SECONDS,
        check=True,
    )
    container_ids = [line.strip() for line in (ps_res.stdout or "").splitlines() if line.strip()]
    if len(container_ids) != 1:
        raise RuntimeError(
            f"Expected 1 supervisor container for project '{project}', found {len(container_ids)}."
        )
    container_id = container_ids[0]
    if not _DOCKER_CONTAINER_ID_RE.fullmatch(container_id):
        raise RuntimeError("Resolved supervisor container ID has an invalid format.")

    inspect_res = run_cmd(
        [
            "docker",
            "inspect",
            "--format",
            '{{index .Config.Labels "com.docker.compose.project"}} '
            '{{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}',
            container_id,
        ],
        cwd=REPO_ROOT,
        env=compose_env,
        text=True,
        capture_output=True,
        timeout=SUPERVISOR_TRIGGER_TIMEOUT_SECONDS,
        check=True,
    )
    parts = (inspect_res.stdout or "").strip().split()
    if len(parts) != 3 or parts[0] != project or parts[1] != "supervisor":
        raise RuntimeError(
            f"Container '{container_id[:12]}' is not project '{project}' service 'supervisor'."
        )
    if parts[2].lower() != "false":
        raise RuntimeError(
            f"Owned supervisor '{container_id[:12]}' must be stopped before S07 trigger."
        )
    return container_id


def _start_supervisor_trigger_server(
    compose: list[str],
    compose_env: dict[str, str],
    *,
    supervisor_container_id: str,
    run_cmd: Any = subprocess.run,
    timeout_seconds: int = SUPERVISOR_TRIGGER_TIMEOUT_SECONDS,
) -> tuple[http.server.ThreadingHTTPServer, str]:
    """Start a loopback trigger hook that starts the exact owned supervisor once for S07."""
    if not isinstance(supervisor_container_id, str) or not _DOCKER_CONTAINER_ID_RE.fullmatch(
        supervisor_container_id
    ):
        raise ValueError("A verified single owned supervisor container ID is required.")
    triggered = {"done": False}
    lock = threading.Lock()
    start_cmd = ["docker", "start", supervisor_container_id]

    class TriggerHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            if self.path != "/trigger-worker":
                self.send_response(404)
                self.end_headers()
                return
            with lock:
                if not triggered["done"]:
                    try:
                        res = run_cmd(
                            start_cmd,
                            cwd=REPO_ROOT,
                            env=compose_env,
                            text=True,
                            capture_output=True,
                            timeout=timeout_seconds,
                            check=False,
                        )
                    except subprocess.TimeoutExpired:
                        self.send_response(504)
                        self.end_headers()
                        return
                    if res.returncode != 0:
                        self.send_response(500)
                        self.end_headers()
                        return
                    triggered["done"] = True
            body = b'{"status":"started"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TriggerHandler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/trigger-worker"


def format_manual_cleanup_command(
    *,
    compose_env: dict[str, str],
    env_file: Path,
    project: str,
) -> str:
    """Format an executable, shell-quoted exact-project Compose teardown command without secrets."""
    safe_env_keys = (
        "ML_RUNTIME_ROOT",
        "ML_FRONTEND_CONTRACTS_ROOT",
        "ML_FRONTEND_PORT",
        "ML_UID",
        "ML_GID",
    )
    env_prefix = " ".join(
        f"{key}={shlex.quote(compose_env[key])}"
        for key in safe_env_keys
        if key in compose_env and compose_env[key] != ""
    )
    compose_cmd = " ".join(
        [
            "docker",
            "compose",
            "--env-file",
            shlex.quote(str(env_file)),
            "-f",
            "compose.ml.yaml",
            "-f",
            "compose.ml.frontend.yaml",
            "-p",
            shlex.quote(project),
            "--profile",
            "frontend",
            "--profile",
            "contract-export",
            "down",
            "--volumes",
            "--remove-orphans",
        ]
    )
    return f"{env_prefix} {compose_cmd}" if env_prefix else compose_cmd


def teardown_compose_project(
    *,
    compose: list[str],
    compose_env: dict[str, str],
    project: str,
    work_dir: Path,
    env_file: Path,
    raw_report_path: Path,
    run_cmd: Any = subprocess.run,
    err_stream: Any = sys.stderr,
) -> bool:
    """Tear down only this Compose project and remove isolated directories only after down succeeds.

    Always removes raw temporary Playwright reports before exiting. If `docker compose down` fails,
    preserves `work_dir` (`.env.ml` and mounted runtime directories) so exact-project manual cleanup
    can complete safely without removing files still mounted by surviving containers.
    """
    try:
        raw_report_path.unlink(missing_ok=True)
    except OSError:
        pass

    down_cmd = [
        *compose,
        "--profile",
        "frontend",
        "--profile",
        "contract-export",
        "down",
        "--volumes",
        "--remove-orphans",
    ]
    down_res = run_cmd(
        down_cmd,
        cwd=REPO_ROOT,
        env=compose_env,
        text=True,
        capture_output=True,
        check=False,
    )
    if down_res.returncode != 0:
        manual_cmd = format_manual_cleanup_command(
            compose_env=compose_env,
            env_file=env_file,
            project=project,
        )
        print(
            f"TEARDOWN ERROR: docker compose down failed for project '{project}' "
            f"(exit={down_res.returncode}). Preserving isolated directory {shlex.quote(str(work_dir))} "
            f"for exact-project cleanup (do not remove mounted runtime directories while containers remain).\n"
            f"Manual cleanup command:\n"
            f"  {manual_cmd}\n"
            f"Remove {shlex.quote(str(work_dir))} only after the command above exits 0.",
            file=err_stream,
        )
        return False

    try:
        shutil.rmtree(work_dir)
    except OSError as exc:
        print(
            f"TEARDOWN ERROR: docker compose down succeeded for '{project}', but removing "
            f"isolated directory '{work_dir.name}' failed: {type(exc).__name__}",
            file=err_stream,
        )
        return False
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18080, help="Host loopback port for Web proxy")
    parser.add_argument(
        "--report-json",
        type=Path,
        default=None,
        help="Optional output path for sanitized Playwright summary JSON",
    )
    parser.add_argument(
        "--keep-stack",
        action="store_true",
        help="Keep isolated Compose stack running after exit for debugging",
    )
    args = parser.parse_args()

    uid = os.getuid()
    gid = os.getgid()
    host_env = dict(os.environ)

    try:
        assert_port_available(args.port)
    except (ValueError, RuntimeError) as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 2

    docker_probe_env = {key: host_env[key] for key in ALLOWED_COMPOSE_HOST_ENV if key in host_env}
    try:
        _check_docker_ready(docker_probe_env)
    except RuntimeError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 2

    project = f"ml-fe-spike-{int(time.time())}-{secrets.token_hex(3)}"
    work_dir = REPO_ROOT / "var" / f"frontend-spike-{project}"
    var_dir = work_dir / "runtime"
    contracts_root = work_dir / "contracts-out"
    var_dir.mkdir(parents=True, exist_ok=False)
    contracts_root.mkdir(parents=True, exist_ok=False)
    assert_isolated_dir_ready(var_dir, uid, gid)
    assert_isolated_dir_ready(contracts_root, uid, gid)

    # Generate isolated disposable credentials (never reuses repo .env.ml)
    _run(
        [sys.executable, str(REPO_ROOT / "scripts" / "create_ml_env.py")],
        cwd=work_dir,
        env=docker_probe_env,
    )
    env_file = work_dir / ".env.ml"

    compose_env = build_compose_env(
        host_env,
        var_dir=var_dir,
        contracts_root=contracts_root,
        port=args.port,
        uid=uid,
        gid=gid,
    )
    compose = _compose_base(project, env_file)
    disposable_password = f"Spike-{secrets.token_hex(8)}!"
    base_url = f"http://127.0.0.1:{args.port}"
    complete_endpoint_id = "synthetic-mlp"
    incomplete_endpoint_id = "legacy-incomplete"
    raw_pw_report = work_dir / "playwright-raw.json"
    trigger_server: http.server.ThreadingHTTPServer | None = None
    exit_code = 1
    teardown_failed = False

    try:
        # 1. Start ALL required runtime dependencies and ML roles (F02)
        _run([*compose, "up", "--build", "-d", *REQUIRED_CORE_SERVICES], env=compose_env)
        _verify_all_dependencies_ready(compose, compose_env)

        # 2. Export & verify prefixed OpenAPI bundle into replaceable child directory
        _run(
            [
                *compose,
                "--profile",
                "contract-export",
                "run",
                "--build",
                "--rm",
                "--no-deps",
                "contract-export",
            ],
            env=compose_env,
        )

        # 3. Build & start hardened read-only frontend Nginx Web container
        _run(
            [*compose, "--profile", "frontend", "up", "--build", "-d", "frontend"],
            env=compose_env,
        )

        # 4. Verify Web proxy readiness on both prefixed roles
        _wait_http(f"{base_url}/mgmt/health/ready")
        _wait_http(f"{base_url}/gateway/health/ready")

        # 5. Seed built-in synthetic dataset (dataset-demo) in isolated PostgreSQL/datasets
        _run(
            [
                *compose,
                "exec",
                "-T",
                "management",
                "python",
                "-c",
                (
                    "from bootstrap.ml_config import MLSettings; "
                    "from bootstrap.ml_wiring import build_components; "
                    "from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog; "
                    "s = MLSettings.from_env(); c = build_components(s); "
                    "SQLDatasetCatalog(c.database, s.dataset_root).seed_builtin(); "
                    "c.database.close()"
                ),
            ],
            env=compose_env,
        )

        # 6. Bootstrap one tenant admin per tenant via operator CLI (--password-stdin)
        for tenant, admin_user in (("tenant-alpha", "alpha_admin"), ("tenant-beta", "beta_admin")):
            subprocess.run(
                [
                    *compose,
                    "run", "--rm", "--no-deps", "-T",
                    "-e", "APP_IDENTITY_DATABASE_URL",
                    "management",
                    "python",
                    "manage.py",
                    "create-admin",
                    "--tenant-id",
                    tenant,
                    "--username",
                    admin_user,
                    "--password-stdin",
                    "--permission",
                    "ml.train",
                    "--permission",
                    "ml.dataset.read",
                    "--permission",
                    "ml.model.read",
                    "--permission",
                    "ml.model.approve",
                    "--permission",
                    "ml.deploy",
                    "--permission",
                    "ml.predict",
                ],
                cwd=REPO_ROOT,
                env={
                    **compose_env,
                    "APP_IDENTITY_DATABASE_URL": operator_identity_url(
                        env_values(env_file.read_text())
                    ),
                },
                input=f"{disposable_password}\n",
                text=True,
                check=True,
            )

        # 7. Register least-privilege actors via real Management Identity HTTP API (F01)
        alpha_admin_token = _login_http(base_url, "tenant-alpha", "alpha_admin", disposable_password)
        beta_admin_token = _login_http(base_url, "tenant-beta", "beta_admin", disposable_password)
        try:
            _register_user_http(
                base_url, alpha_admin_token, "alpha_predictor", disposable_password, ["ml.predict"]
            )
            _register_user_http(
                base_url,
                alpha_admin_token,
                "alpha_trainer",
                disposable_password,
                ["ml.train", "ml.dataset.read", "ml.model.read"],
            )
            _register_user_http(
                base_url, beta_admin_token, "beta_predictor", disposable_password, ["ml.predict"]
            )
        finally:
            _logout_http(base_url, beta_admin_token)

        alpha_predictor_token = _login_http(
            base_url, "tenant-alpha", "alpha_predictor", disposable_password
        )
        alpha_trainer_token = _login_http(
            base_url, "tenant-alpha", "alpha_trainer", disposable_password
        )

        try:
            # 8. Confirm dataset-demo is discoverable via real HTTP
            ds_status, ds_payload = _http_json(
                "GET",
                f"{base_url}/mgmt/api/v1/datasets",
                headers={"Authorization": f"Bearer {alpha_trainer_token}"},
            )
            ds_ids = [
                item.get("dataset_id")
                for item in (ds_payload.get("items", []) if isinstance(ds_payload, dict) else [])
                if isinstance(item, dict)
            ]
            if ds_status != 200 or "dataset-demo" not in ds_ids:
                raise RuntimeError("Built-in 'dataset-demo' was not visible via Management HTTP API")

            # 9. Train two real MLP models through real relay + supervisor containers
            job_complete = _submit_mlp_training_job_http(
                base_url, alpha_admin_token, f"spike-complete-{secrets.token_hex(6)}", seed=42
            )
            job_incomplete = _submit_mlp_training_job_http(
                base_url, alpha_admin_token, f"spike-incomplete-{secrets.token_hex(6)}", seed=43
            )
            binding_complete = _wait_training_job_succeeded(base_url, alpha_admin_token, job_complete)
            binding_incomplete = _wait_training_job_succeeded(
                base_url, alpha_admin_token, job_incomplete
            )

            # 10. Publish verified contract ONLY for complete binding via authoritative CLI
            _publish_verified_contract(
                compose,
                compose_env,
                var_dir=var_dir,
                env_file=env_file,
                binding_id=binding_complete,
                admin_token=alpha_admin_token,
            )

            # 11. Approve & deploy both complete and incomplete endpoints via real HTTP
            complete_deployment_id, complete_generation = _approve_and_deploy_http(
                base_url,
                alpha_admin_token,
                binding_id=binding_complete,
                endpoint_id=complete_endpoint_id,
            )
            incomplete_deployment_id, _ = _approve_and_deploy_http(
                base_url,
                alpha_admin_token,
                binding_id=binding_incomplete,
                endpoint_id=incomplete_endpoint_id,
            )

            # 12. Wait for real Control + Gateway serving readiness for both endpoints
            _wait_deployment_active_and_discoverable(
                base_url,
                admin_token=alpha_admin_token,
                predictor_token=alpha_predictor_token,
                deployment_id=complete_deployment_id,
                endpoint_id=complete_endpoint_id,
                expected_contract_status="complete",
            )
            _wait_deployment_active_and_discoverable(
                base_url,
                admin_token=alpha_admin_token,
                predictor_token=alpha_predictor_token,
                deployment_id=incomplete_deployment_id,
                endpoint_id=incomplete_endpoint_id,
                expected_contract_status="incomplete",
            )

            # 13. Prepare S07 real nonterminal Training Job: pause supervisor briefly, submit via HTTP,
            # and expose a local loopback trigger so Playwright resumes real supervisor after verifying
            # nonterminal observation and Stop Observing (zero /cancel calls).
            _run([*compose, "stop", "supervisor"], env=compose_env)
            supervisor_cid = _resolve_owned_supervisor_container_id(
                compose, compose_env, project=project
            )
            nonterminal_job_id = _submit_mlp_training_job_http(
                base_url, alpha_trainer_token, f"spike-s07-{secrets.token_hex(6)}", seed=44
            )
            trigger_server, trigger_worker_url = _start_supervisor_trigger_server(
                compose, compose_env, supervisor_container_id=supervisor_cid
            )
        finally:
            _logout_http(base_url, alpha_admin_token)
            _logout_http(base_url, alpha_predictor_token)
            _logout_http(base_url, alpha_trainer_token)

        # 14. Execute Playwright Chromium E2E in strict fail-closed mode (F03)
        pw_env = build_playwright_env(
            host_env,
            base_url=base_url,
            disposable_password=disposable_password,
            complete_endpoint_id=complete_endpoint_id,
            complete_deployment_id=complete_deployment_id,
            complete_generation=complete_generation,
            incomplete_endpoint_id=incomplete_endpoint_id,
            nonterminal_job_id=nonterminal_job_id,
            trigger_worker_url=trigger_worker_url,
            raw_report_path=raw_pw_report,
        )
        pw_proc = _run(["npm", "run", "test:e2e"], cwd=FRONTEND_DIR, env=pw_env, check=False)

        if not raw_pw_report.is_file():
            print("FAIL: Playwright did not produce its JSON report.", file=sys.stderr)
            exit_code = 1
        else:
            raw_report = json.loads(raw_pw_report.read_text(encoding="utf-8"))
            report_ok, sanitized_summary, violations = validate_and_sanitize_playwright_report(
                raw_report
            )
            if args.report_json is not None:
                args.report_json.parent.mkdir(parents=True, exist_ok=True)
                args.report_json.write_text(
                    json.dumps(sanitized_summary, indent=2) + "\n", encoding="utf-8"
                )

            if pw_proc.returncode != 0 or not report_ok:
                for item in violations:
                    print(f"ACCEPTANCE VIOLATION: {item}", file=sys.stderr)
                exit_code = 1
            else:
                exit_code = 0
    finally:
        if trigger_server is not None:
            trigger_server.shutdown()
            trigger_server.server_close()
        if args.keep_stack:
            try:
                raw_pw_report.unlink(missing_ok=True)
            except OSError:
                pass
        else:
            if not teardown_compose_project(
                compose=compose,
                compose_env=compose_env,
                project=project,
                work_dir=work_dir,
                env_file=env_file,
                raw_report_path=raw_pw_report,
            ):
                teardown_failed = True
        if teardown_failed and exit_code == 0:
            exit_code = 1
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
