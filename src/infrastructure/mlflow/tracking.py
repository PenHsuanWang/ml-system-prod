"""Explicit run IDs; no process-global fluent MLflow active run."""

import hashlib
import logging
import math
import os
import re
import shutil
from pathlib import Path
from threading import Lock
from typing import Any
from uuid import uuid4

from src.domain.ml import Conflict, MLError, TransientDependency, canonical_json, digest
from src.infrastructure.mlflow.transport import (
    REMOTE_REJECTIONS,
    MLflowTransport,
    NotDispatched,
    RemoteFailure,
)
from src.infrastructure.persistence.tracking_operations import TrackingJournal

logger = logging.getLogger(__name__)


class LocalExperimentTracker:
    """Durable local development registry, explicitly forbidden outside dev."""

    def __init__(self, root: Path) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def start(self, attempt_id: str, tags: dict[str, str]) -> str:
        run = self.root / attempt_id
        run.mkdir(exist_ok=True)
        (run / "tags.json").write_text(canonical_json(tags))
        return attempt_id

    def metrics(self, run_id: str, values: dict[str, float], step: int) -> None:
        if not all(math.isfinite(x) for x in values.values()):
            raise MLError("Non-finite metrics")
        (self.root / run_id / f"metrics-{step}.json").write_text(canonical_json(values))

    def register(
        self, run_id: str, name: str, bundle_path: str, manifest_digest: str, attempt_id: str
    ) -> tuple[str, str]:
        destination = self.root / run_id / "bundle"
        if destination.exists():
            if (
                hashlib.sha256((destination / "manifest.json").read_bytes()).hexdigest()
                != manifest_digest
            ):
                raise Conflict("Run already contains another bundle")
        else:
            temporary = self.root / run_id / f"bundle-{uuid4()}.tmp"
            shutil.copytree(bundle_path, temporary)
            temporary.rename(destination)
        return attempt_id, str(destination)

    def finish(self, run_id: str, status: str) -> None:
        (self.root / run_id / "status.json").write_text(canonical_json({"status": status}))


class MLflowExperimentTracker:
    """Locally validated tracking-store scope with a verified experiment cache."""

    def __init__(self, tracking_uri: str, experiment_name: str = "ml-training") -> None:
        if (
            not re.fullmatch(r"[a-zA-Z0-9_. -]{1,128}", experiment_name)
            or not experiment_name.strip()
        ):
            raise ValueError("Invalid MLflow experiment name")
        self.transport = MLflowTransport(tracking_uri)
        self.store_id = digest(
            [
                "mlflow-v1",
                self.transport.uri,
                self.transport.uri,
                os.getenv("MLFLOW_WORKSPACE", ""),
                experiment_name,
            ]
        )
        self.experiment_name = experiment_name
        self._experiment: str | None = None
        self._lock = Lock()

    def ensure_experiment(self, journal: TrackingJournal, deadline: float) -> str:
        with self._lock:
            if self._experiment is not None:
                return self._experiment
            found = self.transport.call(
                "experiment.lookup", self.experiment_name, deadline=deadline
            )
            if found is None:
                journal.check()
                try:
                    self.transport.call(
                        "experiment.create", self.experiment_name, deadline=deadline
                    )
                except RemoteFailure as error:
                    if error.code != "REMOTE_ALREADY_EXISTS":
                        raise
                found = self.transport.call(
                    "experiment.lookup", self.experiment_name, deadline=deadline
                )
            if (
                found is None
                or found["name"] != self.experiment_name
                or found["stage"] != "active"
                or not found["id"]
            ):
                raise Conflict("Could not verify active MLflow experiment")
            self._experiment = str(found["id"])
            return self._experiment

    def terminate(
        self,
        run_id: str,
        tags: dict[str, str],
        deadline: float,
    ) -> None:
        identity = {"run_id": run_id, "attempt_id": tags["attempt_id"]}
        run = self.transport.call("run.get", run_id, deadline=deadline, **identity)
        _verify_run(run, run_id, tags)
        if run["status"] == "FINISHED":
            return
        if run["status"] != "RUNNING":
            raise Conflict("MLflow run has a conflicting terminal state")
        self.transport.call("run.terminate", run_id, "FINISHED", deadline=deadline, **identity)
        result = self.transport.call("run.get", run_id, deadline=deadline, **identity)
        _verify_run(result, run_id, tags)
        if result["status"] != "FINISHED":
            raise Conflict("MLflow did not confirm expected terminal state")


def _verify_run(run: dict[str, Any], run_id: str, tags: dict[str, str]) -> None:
    if (
        not re.fullmatch(r"[a-f0-9]{32}", run_id)
        or run["run_id"] != run_id
        or run["lifecycle"] != "active"
        or any(run["tags"].get(key) != value for key, value in tags.items())
    ):
        raise Conflict("MLflow run identity does not match attempt")


def _matches(result: dict[str, Any], attempt_id: str) -> dict[str, Any] | None:
    if result["more"]:
        raise Conflict("MLflow identity search exceeded its qualified page")
    candidates = [
        value for value in result["items"] if value["tags"].get("attempt_id") == attempt_id
    ]
    if len(candidates) > 1:
        raise Conflict("Multiple MLflow objects match the attempt")
    return candidates[0] if candidates else None


class MLflowAttemptTracker:
    def __init__(
        self, adapter: MLflowExperimentTracker, journal: TrackingJournal, deadline: float
    ) -> None:
        self.adapter = adapter
        self.journal = journal
        self.deadline = deadline
        self.points: list[tuple[int, dict[str, float]]] = []
        self.run: dict[str, Any] | None = None

    def _call(self, method: str, *args: Any, **identity: str) -> Any:
        return self.adapter.transport.call(
            method,
            *args,
            deadline=self.deadline,
            attempt_id=self.journal.claim.job.attempt_id,
            **identity,
        )

    def _create(self, kind: str, fingerprint: str, method: str, *args: Any) -> dict[str, Any]:
        self.adapter.transport.validate_local_configuration()
        if not self.journal.dispatch(kind, fingerprint):
            raise TransientDependency("MLflow mutation outcome remains unknown")
        try:
            result: dict[str, Any] = self._call(method, *args)
        except NotDispatched:
            self.journal.record_non_dispatch(kind, fingerprint)
            raise
        except RemoteFailure as error:
            if error.code in REMOTE_REJECTIONS:
                self.journal.reject(kind, fingerprint)
            raise
        return result

    def start(self, attempt_id: str, tags: dict[str, str]) -> str:
        if (
            not re.fullmatch(r"[a-f0-9-]{36}", attempt_id)
            or attempt_id != self.journal.claim.job.attempt_id
        ):
            raise Conflict("Invalid MLflow attempt identity")
        experiment = self.adapter.ensure_experiment(self.journal, self.deadline)
        tags = {**tags, "attempt_id": attempt_id}
        fingerprint = digest([experiment, tags])
        run = _matches(self._call("run.lookup", experiment, attempt_id), attempt_id)
        if run is None:
            run = self._create("RUN", fingerprint, "run.create", experiment, tags)
        _verify_run(run, run["run_id"], tags)
        if run["experiment_id"] != experiment or run["status"] != "RUNNING":
            raise Conflict("MLflow run is outside the authorized experiment or state")
        self.journal.confirm("RUN", fingerprint, run["run_id"])
        self.run = run
        return str(run["run_id"])

    def metrics(self, run_id: str, values: dict[str, float], step: int) -> None:
        if not all(math.isfinite(value) for value in values.values()):
            raise MLError("Non-finite metrics")
        self.points.append((step, values))

    def register(
        self, run_id: str, name: str, bundle_path: str, manifest_digest: str, attempt_id: str
    ) -> tuple[str, str]:
        from src.infrastructure.serving.materializer import verify_bundle

        if (
            self.run is None
            or self.run["run_id"] != run_id
            or attempt_id != self.journal.claim.job.attempt_id
            or not re.fullmatch(r"[a-z0-9-]{1,64}", name)
        ):
            raise Conflict("MLflow registration lacks reconciled run origin")
        artifact = f"runs:/{run_id}/bundle"
        tags = {"attempt_id": attempt_id, "manifest_digest": manifest_digest}
        fingerprint = digest([name, run_id, artifact, tags])
        version = _matches(self._call("model_version.lookup", name, attempt_id), attempt_id)
        if version is None:
            self.journal.check_new_version(fingerprint)
            verify_bundle(Path(bundle_path), manifest_digest)
            samples = [
                (step, name, value)
                for step, metrics in self.points
                for name, value in metrics.items()
            ]
            for start in range(0, len(samples), 1000):
                self.journal.check()
                self._call("metrics", run_id, samples[start : start + 1000], run_id=run_id)
            self.journal.check()
            self._call("upload", run_id, bundle_path, run_id=run_id)
            self.journal.check()
            try:
                self._call("registered_model.create", name)
            except RemoteFailure as error:
                if error.code != "REMOTE_ALREADY_EXISTS":
                    raise
            version = self._create(
                "VERSION", fingerprint, "model_version.create", name, artifact, run_id, tags
            )
        _verify_version(version, name, self.run, tags)
        self.journal.confirm("VERSION", fingerprint, version["version"])
        return str(version["version"]), artifact

    def finish(self, run_id: str, status: str) -> None:
        raise Conflict("MLflow termination requires committed SQL synchronization evidence")


def _verify_version(
    version: dict[str, Any],
    name: str,
    run: dict[str, Any],
    tags: dict[str, str],
) -> None:
    run_id = run["run_id"]
    explicit_manifest = run["artifact_uri"].rstrip("/") + "/bundle"
    if (
        version["name"] != name
        or version["run_id"] != run_id
        or version["source"] not in {f"runs:/{run_id}/bundle", explicit_manifest}
        or not re.fullmatch(r"[1-9][0-9]*", str(version["version"]))
        or any(version["tags"].get(key) != value for key, value in tags.items())
    ):
        raise Conflict("MLflow version origin does not match verified run and artifact")
    if version["status"] == "PENDING_REGISTRATION":
        raise TransientDependency("MLflow version registration remains pending")
    if version["status"] != "READY":
        raise Conflict("MLflow model version registration failed")
