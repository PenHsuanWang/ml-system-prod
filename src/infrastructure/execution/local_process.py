"""Stable per-execution records and process-group termination with PID reuse checks."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from uuid import UUID, uuid4

from src.domain.ml import SchemaMismatch, canonical_json
from src.domain.training.execution import (
    ExecutionHandle,
    ExecutionObservation,
    MetricSnapshot,
    TrainingOutput,
)


def process_identity(pid: int) -> dict[str, object] | None:
    try:
        # comm can contain spaces or parentheses; fields after the final ')' are stable.
        tail = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return {"pid": pid, "start_ticks": tail[19], "state": tail[0],
                "host": socket.gethostname(),
                "pid_namespace": os.readlink(f"/proc/{pid}/ns/pid"),
                "boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip()}
    except (FileNotFoundError, ProcessLookupError):
        return None


class LocalProcessExecutor:
    def __init__(self, root: Path, *, timeout: int, grace: int, dataset_root: Path | None = None) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.timeout = timeout
        self.grace = grace
        self.dataset_root = (dataset_root or root.parent/"datasets").resolve()
        self._children: dict[str, subprocess.Popen[bytes]] = {}

    def prepare(self, spec_json: str, attempt_id: str, owner_token: str) -> ExecutionHandle:
        execution_id = str(uuid4())
        directory = self.root/execution_id
        directory.mkdir(mode=0o700)
        (directory/"spec.json").write_text(spec_json)
        identity = {"execution_id": execution_id, "attempt_id": attempt_id,
                    "owner_token": owner_token, "parent": process_identity(os.getpid())}
        (directory/"launch.json").write_text(canonical_json(identity))
        return ExecutionHandle(execution_id, str(directory), canonical_json(identity))

    def launch(self, handle: ExecutionHandle) -> None:
        directory = Path(handle.directory)
        # No secrets/DB credentials are inherited by the compute child.
        environment = {
            key: os.environ[key]
            for key in (
                "PATH",
                "PYTHONPATH",
                "LANG",
                "LD_LIBRARY_PATH",
                "ML_LOG_LEVEL",
                "ML_CODE_REVISION",
            )
            if key in os.environ
        }
        environment.update(OMP_NUM_THREADS="1", MKL_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1")
        environment["ML_DATASET_ROOT"] = str(self.dataset_root)
        with (directory / "runner.log").open("wb") as log:
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "bootstrap.ml_training_runner",
                    "--directory",
                    str(directory),
                    "--cpu-seconds",
                    str(self.timeout),
                ],
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                env=environment,
                start_new_session=True,
            )
        self._children[handle.execution_id] = process

    def _directory(self, handle: ExecutionHandle) -> Path:
        directory = Path(handle.directory)
        try:
            if str(UUID(handle.execution_id)) != handle.execution_id or (
                directory != self.root / handle.execution_id or directory.is_symlink()
            ):
                raise ValueError("invalid execution directory")
            launch = directory / "launch.json"
            if launch.is_symlink() or (
                json.loads(launch.read_text()) != json.loads(handle.identity_json)
            ):
                raise ValueError("inconsistent launch identity")
        except (OSError, ValueError, RecursionError):
            raise SchemaMismatch("Training execution identity is invalid") from None
        return directory

    def _local_marker(self, directory: Path) -> dict[str, object] | None:
        marker = directory / "process.json"
        try:
            if marker.is_symlink():
                return None
            saved = json.loads(marker.read_text())
            local = process_identity(os.getpid())
            if not isinstance(saved, dict) or local is None or any(
                saved.get(key) != local[key] for key in ("host", "boot_id", "pid_namespace")
            ):
                return None
            if type(saved.get("pid")) is not int or saved["pid"] < 1 or not isinstance(
                saved.get("start_ticks"), str
            ):
                return None
            return saved
        except (OSError, ValueError, RecursionError):
            return None

    def inspect(self, handle: ExecutionHandle) -> ExecutionObservation:
        directory = self._directory(handle)
        process = self._children.get(handle.execution_id)
        if process is not None and (code := process.poll()) is not None:
            self._children.pop(handle.execution_id)
            return ExecutionObservation("STOPPED", code)
        saved = self._local_marker(directory)
        if saved is None:
            # No cross-namespace PID absence or unreadable file proves a physical stop.
            return ExecutionObservation("UNKNOWN")
        try:
            actual = process_identity(int(str(saved["pid"])))
        except OSError:
            return ExecutionObservation("UNKNOWN")
        if (
            actual is not None
            and actual["start_ticks"] == saved["start_ticks"]
            and actual["state"] != "Z"
        ):
            return ExecutionObservation("RUNNING")
        try:
            code = json.loads((directory / "exit.json").read_text())["code"]
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            code = -1
        return ExecutionObservation("STOPPED", code if type(code) is int else -1)

    def stop(self, handle: ExecutionHandle) -> bool:
        directory = self._directory(handle)
        if self.inspect(handle).state == "STOPPED":
            return True
        process = self._children.get(handle.execution_id)
        saved = self._local_marker(directory) if process is None else None
        if process is None and saved is None:
            return False
        if process is not None:
            pid = process.pid
        elif saved is not None:
            pid = int(str(saved["pid"]))
        else:
            return False
        try:
            descriptor = os.pidfd_open(pid)
        except ProcessLookupError:
            return self.inspect(handle).state == "STOPPED"
        except OSError:
            return False
        try:
            # pidfd pins the task before re-checking the owner record.
            if process is not None:
                if process.poll() is not None:
                    return True
            else:
                observed = self.inspect(handle).state
                if observed != "RUNNING":
                    return observed == "STOPPED"
            for action in (signal.SIGTERM, signal.SIGKILL):
                try:
                    signal.pidfd_send_signal(descriptor, action)
                except ProcessLookupError:
                    return self.inspect(handle).state == "STOPPED"
                deadline = time.monotonic() + self.grace
                while time.monotonic() < deadline:
                    if self.inspect(handle).state == "STOPPED":
                        return True
                    time.sleep(0.05)
            return self.inspect(handle).state == "STOPPED"
        except OSError:
            return False
        finally:
            os.close(descriptor)

    def result(self, handle: ExecutionHandle) -> TrainingOutput | None:
        path = self._directory(handle) / "result.json"
        try:
            if path.is_symlink():
                raise ValueError("unexpected training result path")
            value = json.loads(path.read_text())
            metrics = tuple(
                MetricSnapshot(item["step"], tuple(
                    (key, float(number)) for key, number in item.items() if key != "step"
                ))
                for item in value["metrics"]
            )
            return TrainingOutput(
                str(path.parent / "bundle"), value["manifest_digest"],
                metrics, value["dataset_digest"],
            )
        except FileNotFoundError:
            return None
        except (OSError, AttributeError, ValueError, TypeError, KeyError, RecursionError):
            raise SchemaMismatch("Training result evidence is invalid") from None
