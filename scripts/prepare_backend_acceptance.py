"""Start and check the real services for the disposable Compose acceptance gate."""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import subprocess
import time
from pathlib import Path

HEALTHY = {"mlflow-db", "mlflow", "postgres", "rabbitmq"}
COMPLETED = {"minio-init", "migrate"}
RUNNING = {"minio", "redis", "management", "relay", "supervisor", "control", "gateway"}
SERVICES = HEALTHY | COMPLETED | RUNNING
ENDPOINTS = {
    "mlflow": (5000, "/health"),
    "management": (8000, "/health/ready"),
    "control": (8001, "/health/ready"),
}


class StartupError(Exception):
    """A safe startup failure code; subprocess output may include private values."""


def service_states(output: str) -> dict:
    """Keep only state fields from the Compose JSON/JSON-lines response."""
    output = output.strip()
    rows = (
        json.loads(output)
        if output.startswith("[")
        else [json.loads(line) for line in output.splitlines()]
    )
    states = {name: {"state": "missing"} for name in sorted(SERVICES)}
    for row in rows:
        name = row["Service"]
        if name not in states:
            continue
        if states[name]["state"] != "missing":
            raise StartupError("duplicate_service_container")
        state, health, code = row.get("State"), row.get("Health"), row.get("ExitCode")
        states[name] = {
            "state": state
            if state in {"created", "running", "exited", "restarting", "paused", "dead", "removing"}
            else "unknown",
            "health": health if health in {"starting", "healthy", "unhealthy"} else "none",
            "exit_code": code if type(code) is int and 0 <= code <= 255 else None,
        }
    return states


def ready(states: dict) -> bool:
    pending = False
    for name in ("mlflow", *sorted(SERVICES - {"mlflow"})):
        status = states[name]
        state = status["state"]
        if state == "missing":
            raise StartupError(f"missing:{name}")
        if state == "exited" and name in COMPLETED and status["exit_code"] == 0:
            continue
        if state not in {"created", "running"} or status["health"] == "unhealthy":
            raise StartupError(f"failed:{name}")
        if (
            state != "running"
            or name in COMPLETED
            or (name in HEALTHY and status["health"] != "healthy")
        ):
            pending = True
    return not pending


def http_probe() -> dict:
    deadline = time.monotonic() + 45
    results: dict[str, int | str] = {}
    while True:
        for host, (port, path) in ENDPOINTS.items():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return results
            connection = http.client.HTTPConnection(host, port, timeout=min(2, remaining))
            try:
                connection.request("GET", path)
                results[host] = connection.getresponse().status
            except (OSError, http.client.HTTPException):
                results[host] = "unreachable"
            finally:
                connection.close()
        if all(result == 200 for result in results.values()):
            return results
        time.sleep(max(0, min(1, deadline - time.monotonic())))


def prepare(project: str, output: Path, *, check_only: bool = False) -> int:
    compose = [
        "docker",
        "compose",
        "--env-file",
        ".env.ml",
        "-f",
        "compose.ml.yaml",
        "-f",
        "compose.ml.acceptance.yaml",
        "-p",
        project,
    ]
    started = time.monotonic()
    report: dict = {"project": project, "status": "FAILED", "phases": {}}
    phase = "compose_version"

    def command(*args: str, timeout: float) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [*compose, *args], capture_output=True, text=True, timeout=timeout, check=False
        )
        report["command_exit_code"] = result.returncode
        return result

    def step(stage: str, *args: str, timeout: float) -> str:
        nonlocal phase
        phase = stage
        before = time.monotonic()
        try:
            result = command(*args, timeout=timeout)
            if result.returncode:
                raise StartupError("compose_command_failed")
            return result.stdout
        finally:
            report["phases"][stage] = round(time.monotonic() - before, 3)

    def wait_services() -> None:
        deadline = time.monotonic() + 180
        before = time.monotonic()
        try:
            while (remaining := deadline - time.monotonic()) > 0:
                report["services"] = service_states(
                    step(
                        "container_state",
                        "ps",
                        "--all",
                        "--format",
                        "json",
                        timeout=min(15, remaining),
                    )
                )
                if ready(report["services"]):
                    return
                time.sleep(max(0, min(1, deadline - time.monotonic())))
            raise StartupError("services_not_ready_before_deadline")
        finally:
            report["phases"]["container_state"] = round(time.monotonic() - before, 3)

    try:
        revision = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], text=True, timeout=10
        ).strip()
        if not re.fullmatch(r"[a-f0-9]{40}", revision):
            raise StartupError("invalid_source_revision")
        report["source_revision"] = revision
        version = step("compose_version", "version", "--short", timeout=15).strip()
        if not re.fullmatch(r"v?[0-9.]+[a-zA-Z0-9.+-]{0,32}", version):
            raise StartupError("invalid_compose_version")
        report["compose_version"] = version
        if not check_only:
            step("tracking_start", "up", "--no-build", "-d", "mlflow", timeout=180)
            step(
                "runtime_start",
                "up",
                "--no-build",
                "-d",
                "management",
                "relay",
                "supervisor",
                "control",
                "gateway",
                "redis",
                timeout=180,
            )
        wait_services()
        results = json.loads(
            step(
                "http_readiness",
                "run",
                "--rm",
                "--no-deps",
                "-T",
                "acceptance",
                "python",
                "scripts/prepare_backend_acceptance.py",
                "--probe-http",
                timeout=75,
            )
        )
        if (
            not isinstance(results, dict)
            or not results.keys() <= ENDPOINTS.keys()
            or not all(
                type(value) is int and 100 <= value <= 599 or value == "unreachable"
                for value in results.values()
            )
        ):
            raise StartupError("invalid_http_probe_result")
        report["http"] = results
        if results != dict.fromkeys(ENDPOINTS, 200):
            raise StartupError("http_readiness_failed")
        phase = "final_container_state"
        report["services"] = service_states(
            step(phase, "ps", "--all", "--format", "json", timeout=15)
        )
        if not ready(report["services"]):
            raise StartupError("services_changed_during_http_probe")
        report["status"] = "PASSED"
    except StartupError as error:
        report["error_code"] = str(error)
    except subprocess.TimeoutExpired:
        report.update(error_code="command_timeout", command_exit_code=None)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        report["error_code"] = "invalid_or_unavailable_startup_evidence"
    finally:
        report["stage"] = phase
        report["exit_code"] = int(report["status"] != "PASSED")
        report["elapsed_seconds"] = round(time.monotonic() - started, 3)
        output.mkdir(parents=True, exist_ok=True)
        (output / "startup.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Backend readiness {report['status']} ({phase}, {report['elapsed_seconds']}s)")
    return report["exit_code"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project")
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--probe-http", action="store_true")
    args = parser.parse_args()
    if args.probe_http:
        if args.project or args.check_only:
            parser.error("The internal HTTP probe accepts no other arguments")
        print(json.dumps(http_probe()))
        return 0
    if not args.project or not re.fullmatch(
        r"ml-acceptance-[a-z0-9]+(?:-[a-z0-9]+)*", args.project
    ):
        parser.error("Specify the fresh disposable ml-acceptance-* Compose project")
    roots = {
        Path(value)
        for key in (
            "ML_RUNTIME_ROOT",
            "ML_FRONTEND_VAR_DIR",
            "ML_ACCEPTANCE_VAR_DIR",
            "C2_RUNTIME_DIR",
        )
        if (value := os.environ.get(key))
    }
    if not os.environ.get("ML_RUNTIME_ROOT") or len(roots) != 1:
        parser.error("Set one isolated runtime root for acceptance and its evidence")
    output = roots.pop()
    checkout = Path(__file__).resolve().parents[1]
    if not output.is_absolute() or output.resolve() in {
        checkout,
        checkout / "var",
        *checkout.parents,
    }:
        parser.error("Set ML_RUNTIME_ROOT to an absolute, dedicated evidence directory")
    return prepare(args.project, output / "acceptance", check_only=args.check_only)


if __name__ == "__main__":
    raise SystemExit(main())
