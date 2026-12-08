"""Compare EBM training on two Compose revisions using the existing C2 fixture."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import UUID, uuid4

import httpx

from scripts import run_ebm_public_api_e2e as c2
from scripts.fixtures.ebm_public_api import Failure, public, require
from src.domain.ml import MLError
from src.infrastructure.serving.materializer import verify_bundle

ROUTE = c2.WEB + "/training/jobs"
# The reference MLflow image accepts its HTTP API on literal loopback port 5000.
PORTS = [18010, 18011, 5000]
ROLES = ("supervisor", "control")
PROCESS_PROBE = """import json
import os
from pathlib import Path
import sys
import tempfile
from src.infrastructure.execution.local_process import process_identity

def read(path):
    try:
        with path.open("rb") as handle:
            return json.loads(handle.read(4096))
    except (OSError, ValueError):
        return {}

root = Path("/app/var/executions") / sys.argv[1]
saved = read(root / "process.json")
observer = process_identity(1)
scope = all(saved.get(key) == observer[key] for key in ("host", "pid_namespace", "boot_id"))
actual = process_identity(saved["pid"]) if scope and type(saved.get("pid")) is int else None
def counters(name, keys):
    path = Path("/sys/fs/cgroup") / name
    return {key: int(value) for key, value in (row.split() for row in path.read_text().splitlines())
            if key in keys} if path.is_file() else {}

def limit(name):
    path = Path("/sys/fs/cgroup") / name
    return path.read_text().strip() if path.is_file() else None

temp = os.statvfs(tempfile.gettempdir())
oom = counters("memory.events", {"oom", "oom_kill"})
resources = {
    "cpu": counters("cpu.stat", {"nr_throttled", "throttled_usec"}),
    "pids": counters("pids.events", {"max"}),
    "pids_current": limit("pids.current"),
    "pids_limit": limit("pids.max"),
    "memory_peak": limit("memory.peak"),
    "temp_free_bytes": temp.f_frsize * temp.f_bavail,
    "temp_free_inodes": temp.f_favail,
}
print(json.dumps({
    "pid_scope_matches": scope, "process_exists": actual is not None if scope else None,
    "process_identity_matches": actual["start_ticks"] == saved["start_ticks"] if actual else None,
    "process_state": actual["state"] if actual else None, "cgroup_oom_events": oom,
    "resources": resources,
}))
"""


class TrainingVerified(Exception):
    """End the focused C2 run after real binding and tracking verification."""


def events(text: str, job: str | None, *, child: bool = False) -> list[dict[str, Any]]:
    """Keep structured diagnostic fields only. Taskiq messages and tracebacks stay private."""
    rows = []
    for line in text.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if not isinstance(value, dict) or (not child and value.get("job_id") != job):
            continue
        event = value.get("event")
        if not isinstance(event, str):
            continue
        if event != "mlflow.operation.failed" and not re.fullmatch(r"training\.[a-z_.]+", event):
            continue
        row = {
            key: item
            for key in (
                "event",
                "timestamp",
                "level",
                "job_id",
                "attempt_id",
                "execution_id",
                "error_code",
                "phase",
                "outcome",
                "exception_type",
                "stop_confirmed",
                "run_id",
                "failure_stage",
                "dispatch_outcome",
                "helper_exit_code",
                "termination_signal",
                "exception_category",
                "sdk_error_code",
                "http_status",
                "failure_reason",
            )
            if isinstance(item := value.get(key), bool)
            or key in {"helper_exit_code", "termination_signal", "http_status"}
            and type(item) is int
            and 0 <= item <= 599
            or isinstance(item, str)
            and re.fullmatch(r"[a-zA-Z0-9_.:+-]{1,128}", item)
        }
        rows.append(row)
    return rows[:40]


class Observation:
    def __init__(self, stack: c2.Stack, hold: bool):
        self.stack = stack
        self.hold = hold
        self.stopped = False
        self.job: str | None = None
        self.owner: str | None = None
        self.last_sample = 0.0
        self.report: dict[str, Any] = {"timeline": []}

    def snapshot(self, *, force: bool = False) -> None:
        now = time.monotonic()
        if not self.job or (not force and now - self.last_sample < 4):
            return
        self.last_sample = now
        # job is a canonical UUID obtained from the actual admission response.
        query = f"""
        BEGIN READ ONLY;
        SELECT json_build_object(
            'observed_at', extract(epoch FROM clock_timestamp()),
            'job_state', j.state, 'job_phase', j.phase, 'error_code', j.error_code,
            'attempt_id', a.id, 'attempt_state', a.state, 'attempt_phase', a.phase,
            'heartbeat_at', a.heartbeat_at, 'recovery_after', a.recovery_after,
            'reconciliation_count', a.reconciliation_count, 'owner', md5(a.owner_token),
            'launch_intent', a.launch_intent, 'physical_stopped', a.physical_stopped,
            'execution_id', (a.execution_ref::jsonb)->>'execution_id',
            'has_result', a.result_json IS NOT NULL,
            'run_id', a.run_id, 'manifest_digest', a.result_json::jsonb->>'manifest_digest',
            'spec_digest', j.spec_digest,
            'resources', j.spec_json::jsonb->>'resource_profile_id',
            'dataset_digest', j.spec_json::jsonb#>>'{{dataset,content_digest}}',
            'model', j.spec_json::jsonb->'model', 'training', j.spec_json::jsonb->'training',
            'tracking', (SELECT json_object_agg(kind, state)
                         FROM mlflow_tracking_operations WHERE attempt_id = a.id)
        )
        FROM training_jobs j JOIN training_attempts a ON a.id = j.current_attempt_id
        WHERE j.id = '{self.job}';
        COMMIT;
        """
        try:
            payload = self.stack.command(
                "TRAINING_SQL_OBSERVATION",
                "exec",
                "-T",
                "postgres",
                "psql",
                "-XAtq",
                "-v",
                "ON_ERROR_STOP=1",
                "-U",
                "ml",
                "-d",
                "ml",
                seconds=5,
                data=query,
            ).strip()
            row = json.loads(payload)
            owner = row.pop("owner")
            row["owner_transition"] = (
                "unchanged" if owner == self.owner else "released" if owner is None else "claimed"
            )
            self.owner = owner
            if row.get("execution_id"):
                row["execution_id"] = str(UUID(row["execution_id"]))
            for key, pattern in (
                ("run_id", r"[a-f0-9]{32}"),
                ("manifest_digest", r"[a-f0-9]{64}"),
                ("dataset_digest", r"[a-f0-9]{64}"),
                ("spec_digest", r"[a-f0-9]{64}"),
            ):
                if row[key] is not None and not re.fullmatch(pattern, row[key]):
                    raise ValueError
            history = self.report["timeline"]
            signature = (
                "job_state",
                "attempt_phase",
                "error_code",
                "reconciliation_count",
                "tracking",
            )
            if (
                force
                or not history
                or row["owner_transition"] != "unchanged"
                or any(row[key] != history[-1][key] for key in signature)
            ):
                if len(history) >= 30:
                    del history[10]
                history.append(row)
        except (Failure, ValueError, KeyError, TypeError, AttributeError):
            self.report["sql_observation_unavailable"] = True

    def container(self, role: str) -> dict[str, Any]:
        cid = self.stack.command("TRAINING_CONTAINER_ID", "ps", "-aq", role, seconds=5).strip()
        require(bool(re.fullmatch(r"[a-f0-9]{12,64}", cid)), "TRAINING_CONTAINER_ID")
        data = self.stack.run(
            "TRAINING_CONTAINER_STATUS",
            [
                "docker",
                "inspect",
                "--format",
                "{{.Id}} {{.RestartCount}} {{.State.Status}} {{.State.ExitCode}} "
                "{{.State.OOMKilled}} {{.State.StartedAt}} {{.State.FinishedAt}}",
                cid,
            ],
            seconds=5,
        )
        identifier, restarts, state, exit_code, oom, started_at, finished_at = data.split()
        return {
            "id": identifier,
            "restart_count": int(restarts),
            "state": state,
            "exit_code": int(exit_code),
            "oom_killed": oom == "true",
            "started_at": started_at,
            "finished_at": finished_at,
        }

    def model(self) -> None:
        effective = json.loads(
            self.stack.command("TRAINING_COMPOSE_MODEL", "config", "--format", "json")
        )
        self.report["effective_roles"] = {}
        for role in (*c2.MODELS, *c2.WORKERS):
            service = effective["services"][role]
            roots = (
                "/app/var",
                "/app/var/datasets",
                "/app/var/executions",
                "/app/var/raw-snapshots",
            )
            role_mounts = [
                {
                    "target": mount["target"],
                    "source_within_owned_runtime": Path(mount["source"]).is_relative_to(
                        self.stack.runtime
                    ),
                    "read_only": mount.get("read_only", False),
                }
                for mount in service["volumes"]
                if mount["target"] in roots
            ]
            require(
                all(mount["source_within_owned_runtime"] for mount in role_mounts)
                and len(role_mounts) == (3 if role == "dataset-build-worker" else 1),
                "TRAINING_RUNTIME_MOUNT_ISOLATION",
            )
            self.report["effective_roles"][role] = {
                "mounts": role_mounts,
                **{key: service.get(key) for key in ("mem_limit", "cpus", "pids_limit", "pid")},
            }

    def readback(self, response: httpx.Response) -> None:
        path = response.request.url.path
        if self.job is None and response.request.method == "POST" and path == ROUTE:
            if response.status_code != 202:
                return
            response.read()
            self.job = str(UUID(response.json()["job_id"]))
            self.report["job_id"] = self.job
            self.snapshot(force=True)
        elif self.job and response.request.method == "GET" and path == f"{ROUTE}/{self.job}":
            self.snapshot()

    def restart(self, producer: httpx.Client, response: httpx.Response) -> None:
        if not self.stopped or self.job is None or response.request.method != "POST":
            return
        self.stopped = False
        try:
            path = f"{ROUTE}/{self.job}"
            states = [public(producer, "GET", path)["state"] for _ in range(2)]
            require(
                all(state in {"ACCEPTED", "QUEUED"} for state in states), "HELD_JOB_NOT_NONTERMINAL"
            )
            self.report["held_job_states"] = states
        finally:
            self.resume()

    def resume(self) -> None:
        self.stack.command("TRAINING_SUPERVISOR_RESTART", "start", "supervisor", seconds=25)
        self.report["supervisor_resumed"] = self.container("supervisor")

    def train(self, producer: httpx.Client, *args: Any, **kwargs: Any) -> None:
        def observe(response: httpx.Response) -> None:
            self.readback(response)
            self.restart(producer, response)

        producer.event_hooks["response"].append(observe)
        try:
            if self.hold:
                self.report["supervisor_before_stop"] = self.container("supervisor")
                self.stopped = True
                self.stack.command(
                    "TRAINING_SUPERVISOR_HOLD", "stop", "--timeout", "8", "supervisor", seconds=20
                )
                self.report["supervisor_stopped"] = self.container("supervisor")
            c2_train(producer, *args, **kwargs)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                self.snapshot(force=True)
                timeline = self.report["timeline"]
                if timeline and (timeline[-1].get("tracking") or {}).get("FINISH") in {
                    "DONE",
                    "BLOCKED",
                }:
                    break
                time.sleep(1)
        finally:
            producer.event_hooks["response"].remove(observe)
            if self.stopped:
                self.resume()
        raise TrainingVerified

    def artifact_evidence(self, row: dict[str, Any]) -> None:
        expected = row.get("manifest_digest")
        if expected and row.get("execution_id"):
            bundle = self.stack.runtime / "executions" / row["execution_id"] / "bundle"
            try:
                manifest = verify_bundle(bundle, expected)
                files = [path for path in bundle.iterdir() if path.is_file()]
                self.report["local_bundle"] = {
                    "manifest_digest": expected,
                    "verified": bool(manifest),
                    "file_count": len(files),
                    "byte_count": sum(path.stat().st_size for path in files),
                }
            except (MLError, OSError, ValueError, KeyError, TypeError):
                self.report["local_bundle"] = {"verified": False}
        run = row.get("run_id")
        if not run:
            return
        try:
            origin = f"http://127.0.0.1:{int(self.stack.env['C2_MLFLOW_PORT'])}"
            with httpx.Client(base_url=origin, trust_env=False, timeout=4) as tracking:
                remote = tracking.get("/api/2.0/mlflow/runs/get", params={"run_id": run})
                evidence = {"run_http_status": remote.status_code}
                self.report["remote_artifacts"] = evidence
                if remote.status_code == 200:
                    details = remote.json()["run"]
                    tags = {tag["key"]: tag["value"] for tag in details["data"].get("tags", [])}
                    if (
                        tags.get("attempt_id") != row["attempt_id"]
                        or tags.get("training_job_id") != self.job
                    ):
                        return
                    info = details["info"]
                    evidence["artifact_uri_scheme"] = (
                        "mlflow-artifacts"
                        if info["artifact_uri"].startswith("mlflow-artifacts:/")
                        else "other"
                    )
                    evidence["run_status"] = info["status"]
                    listing = tracking.get(
                        "/api/2.0/mlflow/artifacts/list", params={"run_id": run, "path": "bundle"}
                    )
                    evidence["artifact_list_http_status"] = listing.status_code
                    if listing.status_code == 200:
                        files = [
                            item for item in listing.json().get("files", []) if not item["is_dir"]
                        ]
                        evidence["remote_file_count"] = len(files)
                        evidence["remote_byte_count"] = sum(
                            int(item["file_size"]) for item in files
                        )
        except (OSError, ValueError, KeyError, TypeError, httpx.HTTPError):
            self.report["remote_artifact_probe_unavailable"] = True
        request = re.compile(
            r'"(?:PUT|POST) /api/2\.0/mlflow-artifacts/[^" ]+ HTTP/[0-9.]+" (\d{3})'
        )
        for role in ("mlflow", "minio"):
            try:
                self.report[role] = self.container(role)
                output = self.stack.command(
                    "TRACKING_SERVICE_LOGS",
                    "logs",
                    "--no-color",
                    "--no-log-prefix",
                    "--tail",
                    "250",
                    role,
                    seconds=8,
                )
                lines = [line for line in output.splitlines() if run in line]
                self.report[role + "_artifact_events"] = {
                    "requests": [
                        int(match[1]) for line in lines if (match := request.search(line))
                    ][:20],
                    "store_error_codes": [
                        code
                        for code in ("NoSuchBucket", "AccessDenied", "InsufficientStorage")
                        if any(code in line for line in lines)
                    ],
                }
            except (Failure, ValueError):
                self.report[role + "_diagnostics_unavailable"] = True

    def diagnostics(self) -> None:
        self.snapshot(force=True)
        found = []
        for role in ROLES:
            try:
                self.report[role] = self.container(role)
                raw = self.stack.command(
                    "TRAINING_ROLE_LOGS",
                    "logs",
                    "--no-color",
                    "--no-log-prefix",
                    "--tail",
                    "350",
                    role,
                    seconds=10,
                )
                if self.job:
                    self.report[role + "_events"] = events(raw, self.job)
                    found.extend(self.report[role + "_events"])
            except (Failure, ValueError):
                self.report[role + "_diagnostics_unavailable"] = True
        timeline = self.report["timeline"]
        execution = next(
            (row["execution_id"] for row in reversed(timeline) if row["execution_id"]), None
        )
        if execution:
            for role in ROLES:
                try:
                    payload = self.stack.command(
                        "TRAINING_PROCESS_PROBE",
                        "exec",
                        "-T",
                        role,
                        "python",
                        "-c",
                        PROCESS_PROBE,
                        execution,
                        seconds=5,
                    )
                    self.report[role + "_process"] = json.loads(payload)
                except (Failure, ValueError):
                    self.report[role + "_process_unavailable"] = True
            root = self.stack.runtime / "executions" / execution
            self.report["execution_files"] = {
                name: (root / name).is_file()
                for name in ("launch.json", "process.json", "exit.json", "result.json")
            }
            try:
                with (root / "runner.log").open("rb") as source:
                    log = source.read(65536).decode(errors="replace")
                self.report["compute_events"] = events(log, self.job, child=True)
                found.extend(self.report["compute_events"])
                with (root / "exit.json").open("rb") as source:
                    code = json.loads(source.read(128))["code"]
                if type(code) is int:
                    self.report["compute_exit_code"] = code
            except (OSError, ValueError, KeyError, TypeError):
                pass
        warnings = [
            row
            for row in found
            if row.get("level") in {"WARNING", "ERROR", "CRITICAL"}
            and row.get("error_code") != "REMOTE_ALREADY_EXISTS"
        ]
        if warnings:
            self.report["first_failure_event"] = min(
                warnings, key=lambda row: row.get("timestamp", "")
            )
        if timeline:
            self.artifact_evidence(timeline[-1])


c2_train = c2.train


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hold-supervisor", action="store_true")
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, c2.interrupted)
    require(not args.report.resolve().is_relative_to(c2.ROOT), "REPORT_INSIDE_CHECKOUT")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=c2.ROOT, text=True).strip()
    groups = {"source_revision": revision, "hold_supervisor": args.hold_supervisor}
    report: dict[str, Any] = {"scenarios": {name: {"status": "NOT_RUN"} for name in c2.SCENARIOS}}
    with args.report.open("x") as sink:
        stack = None
        try:
            require(os.getuid() > 0, "RUN_AS_NON_ROOT")
            c2.check_ports(PORTS)
            project = "ml-training-observe-" + uuid4().hex[:12]
            work = Path(tempfile.mkdtemp(prefix=f".{project}-", dir=args.report.resolve().parent))
            stack = c2.Stack(work, project, PORTS, report)
            stack.env["ML_LOG_LEVEL"] = "DEBUG"
            capture = Observation(stack, args.hold_supervisor)
            groups["training"] = capture.report
            stack.configure()
            capture.model()
            with patch.object(c2, "train", capture.train):
                c2.exercise(stack, PORTS, report)
        except TrainingVerified:
            groups["status"] = "PASS"
        except (Exception, KeyboardInterrupt) as error:
            c2.failure(report, "TRAINING_OBSERVATION", error)
            groups.update(status="FAIL", failure=report.get("failure"))
        finally:
            if stack is not None:
                try:
                    if stack.started:
                        capture.diagnostics()
                except (Failure, OSError, ValueError, TypeError, KeyError, KeyboardInterrupt):
                    groups["diagnostics_incomplete"] = True
                try:
                    stack.cleanup()
                    groups["cleanup"] = "PASS"
                except (Failure, OSError):
                    groups.update(status="FAIL", cleanup="FAIL", owned_project=stack.project)
            groups["runtime_image_ids"] = report.get("runtime_image_ids", {})
            groups["compute_runtime"] = report.get("compute_runtime")
            groups["training_result"] = report.get("training")
            groups["binding"] = report.get("binding")
            json.dump(groups, sink, indent=2)
    return 0 if groups["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
