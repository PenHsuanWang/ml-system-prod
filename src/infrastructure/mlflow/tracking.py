"""Explicit run IDs; no process-global fluent MLflow active run."""

import hashlib
import logging
import os
import re
import shutil
from pathlib import Path
from threading import Lock
from typing import Any
from uuid import uuid4

from src.domain.ml import Conflict, TransientDependency, canonical_json, digest
from src.domain.training.execution import ExperimentRecord
from src.infrastructure.mlflow.diagnostics import observe_mlflow
from src.infrastructure.mlflow.transport import (
    METRIC_BATCH_SIZE,
    REMOTE_REJECTIONS,
    MLflowTransport,
    NotDispatched,
    RemoteFailure,
)
from src.infrastructure.persistence.tracking_operations import TrackingJournal

logger = logging.getLogger(__name__)

HISTORY_TAG = "experiment_history_contract"
HISTORY_CONTRACT = "v1"


def _write_immutable_json(path: Path, value: object) -> None:
    content = canonical_json(value)
    temporary = path.with_name(f".{path.name}.{uuid4().hex}")
    try:
        with temporary.open("x") as stream:
            stream.write(content)
        try:
            os.link(temporary, path)
        except FileExistsError:
            if path.read_text() != content:
                raise Conflict("Local experiment evidence is immutable") from None
    finally:
        temporary.unlink(missing_ok=True)


class LocalExperimentTracker:
    """Durable local development registry, explicitly forbidden outside dev."""

    def __init__(self, root: Path) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def start(self, attempt_id: str, tags: dict[str, str], *, run_name: str) -> str:
        run = self.root / attempt_id
        run.mkdir(exist_ok=True)
        (run / "tags.json").write_text(canonical_json(tags))
        return attempt_id

    def register(
        self,
        run_id: str,
        name: str,
        bundle_path: str,
        manifest_digest: str,
        attempt_id: str,
        *,
        experiment: ExperimentRecord,
    ) -> tuple[str, str]:
        run = self.root / run_id
        destination = run / "bundle"
        metadata = run / "run-metadata.json"
        if metadata.exists() or not destination.exists():
            _write_immutable_json(
                metadata, {"run_name": experiment.run_name, "params": dict(experiment.params)}
            )
            for epoch in experiment.history:
                _write_immutable_json(run / f"metrics-{epoch.step}.json", dict(epoch.values))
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

    def __init__(
        self,
        tracking_uri: str,
        experiment_name: str = "ml-training",
        *,
        transport: MLflowTransport | None = None,
    ) -> None:
        if (
            not re.fullmatch(r"[a-zA-Z0-9_. -]{1,128}", experiment_name)
            or not experiment_name.strip()
        ):
            raise ValueError("Invalid MLflow experiment name")
        self.transport = transport if transport is not None else MLflowTransport(tracking_uri)
        if self.transport.uri != tracking_uri.rstrip("/"):
            raise ValueError("MLflow transport does not match the tracking store")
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
                        "experiment.create",
                        self.experiment_name,
                        deadline=deadline,
                        before_dispatch=journal.check
                        if self.transport.credentials is not None
                        else None,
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
        attempt_id = tags["attempt_id"]
        run = self.transport.call(
            "run.get", run_id, deadline=deadline, run_id=run_id, attempt_id=attempt_id
        )
        _verify_run(run, run_id, tags)
        if run["status"] == "FINISHED":
            return
        if run["status"] != "RUNNING":
            raise Conflict("MLflow run has a conflicting terminal state")
        self.transport.call(
            "run.terminate",
            run_id,
            "FINISHED",
            deadline=deadline,
            run_id=run_id,
            attempt_id=attempt_id,
        )
        result = self.transport.call(
            "run.get", run_id, deadline=deadline, run_id=run_id, attempt_id=attempt_id
        )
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
        self.identity_tags: dict[str, str] = {}
        self.run: dict[str, Any] | None = None

    def _call(self, method: str, *args: Any, **identity: str) -> Any:
        transport = self.adapter.transport
        guard = (
            self.journal.check
            if transport.credentials is not None
            and method
            in {
                "run.create",
                "metrics",
                "upload",
                "registered_model.create",
                "model_version.create",
            }
            else None
        )
        return transport.call(
            method,
            *args,
            deadline=self.deadline,
            before_dispatch=guard,
            attempt_id=self.journal.claim.job.attempt_id,
            **identity,
        )

    def _create(
        self, kind: str, fingerprint: str, method: str, *args: Any, evidence: str | None = None
    ) -> dict[str, Any]:
        self.adapter.transport.validate_local_configuration()
        if not self.journal.dispatch(kind, fingerprint, evidence=evidence):
            raise TransientDependency("MLflow mutation outcome remains unknown")
        try:
            result: dict[str, Any] = self._call(method, *args)
        except NotDispatched:
            self.journal.record_non_dispatch(kind, fingerprint)
            raise
        except RemoteFailure as error:
            # With dynamic auth, only observed HTTP auth rejection establishes
            # this evidence. SDK classifications without a status stay ambiguous.
            auth_unconfirmed = (
                self.adapter.transport.credentials is not None
                and error.code in {"AUTHENTICATION_FAILURE", "AUTHORIZATION_FAILURE"}
                and error.evidence.get("http_status") not in {401, 403}
            )
            if error.code in REMOTE_REJECTIONS and not auth_unconfirmed:
                self.journal.reject(kind, fingerprint)
            raise
        return result

    def start(self, attempt_id: str, tags: dict[str, str], *, run_name: str | None = None) -> str:
        if (
            not re.fullmatch(r"[a-f0-9-]{36}", attempt_id)
            or attempt_id != self.journal.claim.job.attempt_id
        ):
            raise Conflict("Invalid MLflow attempt identity")
        experiment = self.adapter.ensure_experiment(self.journal, self.deadline)
        tags = {**tags, "attempt_id": attempt_id}
        fingerprint = digest([experiment, tags])
        evidence = (
            canonical_json({"history_contract": HISTORY_CONTRACT, "run_name": run_name})
            if run_name is not None
            else None
        )
        run = _matches(self._call("run.lookup", experiment, attempt_id), attempt_id)
        if run is None:
            remote_tags = {**tags, HISTORY_TAG: HISTORY_CONTRACT} if run_name is not None else tags
            run = self._create(
                "RUN",
                fingerprint,
                "run.create",
                experiment,
                remote_tags,
                run_name,
                evidence=evidence,
            )
        _verify_run(run, run["run_id"], tags)
        if run["experiment_id"] != experiment or run["status"] != "RUNNING":
            raise Conflict("MLflow run is outside the authorized experiment or state")
        marker = run["tags"].get(HISTORY_TAG)
        named = run_name is not None and run.get("run_name") == run_name
        if (marker is not None or named) and (marker != HISTORY_CONTRACT or not named):
            raise Conflict("MLflow run name or history contract changed")
        # Older qualified runs can acquire evidence when both attributes agree.
        # A previously journaled contract can never be confirmed as legacy.
        self.journal.confirm(
            "RUN", fingerprint, run["run_id"], evidence=evidence if named else None
        )
        self.identity_tags = tags
        self.run = run
        return str(run["run_id"])

    def _reconcile_experiment(self, experiment: ExperimentRecord, *, read_only: bool) -> None:
        assert self.run is not None
        marker = self.run["tags"].get(HISTORY_TAG)
        if marker not in {None, HISTORY_CONTRACT}:
            raise Conflict("Unrecognized MLflow experiment history contract")
        run_id = self.run["run_id"]
        timestamp = self.run["start_time"]
        if type(timestamp) is not int or not 0 < timestamp < 2**63:
            raise Conflict("Invalid MLflow run start time")
        params = dict(experiment.params)
        expected = {
            (epoch.step, key): value
            for epoch in experiment.history
            for key, value in sorted(epoch.values)
        }
        keys = sorted({key for _, key in expected})
        limit = len(experiment.history) * (2 if marker is None else 1)
        self.journal.check()
        with observe_mlflow("experiment.reconcile", run_id=run_id):
            observed = self._call(
                "experiment.read", run_id, list(params), keys, limit, run_id=run_id
            )
            if observed["conflict"]:
                raise Conflict("MLflow experiment history or parameter bounds conflict")
            remote = observed["run"]
            _verify_run(remote, run_id, self.identity_tags)
            if (
                remote["experiment_id"] != self.run["experiment_id"]
                or remote["start_time"] != timestamp
                or remote["status"] != "RUNNING"
                or remote["tags"].get(HISTORY_TAG) != marker
                or (marker is not None and remote["run_name"] != self.run["run_name"])
            ):
                raise Conflict("MLflow experiment run changed during observation")
            remote_params = observed["params"]
            if any(params[key] != value for key, value in remote_params.items()):
                raise Conflict("MLflow experiment parameters conflict with resolved specification")
            seen: set[tuple[int, str]] = set()
            for key, history in observed["history"].items():
                for step, value, time_ms in history:
                    point = (step, key)
                    if (
                        point not in expected
                        or expected[point] != value
                        or (marker is not None and (point in seen or time_ms != timestamp))
                    ):
                        raise Conflict("MLflow metric history conflicts with completed fit")
                    seen.add(point)
            missing = [
                (step, key, value)
                for (step, key), value in expected.items()
                if (step, key) not in seen
            ]
            missing_params = {
                key: value for key, value in params.items() if key not in remote_params
            }
            if read_only:
                if missing or missing_params:
                    raise Conflict("Registered experiment evidence is incomplete")
                return
            if missing_params:
                size = METRIC_BATCH_SIZE - len(missing_params)
                self.journal.check()
                self._call(
                    "metrics", run_id, timestamp, missing[:size], missing_params, run_id=run_id
                )
                missing = missing[size:]
            for start in range(0, len(missing), METRIC_BATCH_SIZE):
                self.journal.check()
                self._call(
                    "metrics",
                    run_id,
                    timestamp,
                    missing[start : start + METRIC_BATCH_SIZE],
                    {},
                    run_id=run_id,
                )

    def register(
        self,
        run_id: str,
        name: str,
        bundle_path: str,
        manifest_digest: str,
        attempt_id: str,
        *,
        experiment: ExperimentRecord,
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
        existing_version = version is not None
        if version is None:
            self.journal.check_new_version(fingerprint)
            verify_bundle(Path(bundle_path), manifest_digest)
            self._reconcile_experiment(experiment, read_only=False)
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
        if existing_version and self.run["tags"].get(HISTORY_TAG) is not None:
            self._reconcile_experiment(experiment, read_only=True)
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
