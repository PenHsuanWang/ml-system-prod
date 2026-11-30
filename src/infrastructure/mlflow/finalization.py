"""Wire per-attempt mutation authority and bounded terminal run synchronization."""

import json
import logging
import re
import time

from src.domain.ml import Conflict, Unavailable
from src.domain.training.models import Claim
from src.infrastructure.mlflow.tracking import (
    MLflowAttemptTracker,
    MLflowExperimentTracker,
    _matches,
    _verify_run,
    _verify_version,
)
from src.infrastructure.persistence.ml_training import SQLTrainingRepository
from src.infrastructure.persistence.tracking_operations import SQLTrackingSync, TrackingJournal
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)


class MLflowFinalization:
    def __init__(self, tracker: MLflowExperimentTracker, training: SQLTrainingRepository) -> None:
        self.tracker = tracker
        self.training = training
        self.sync = SQLTrackingSync(training.db, tracker.store_id)

    def begin(self, claim: Claim) -> MLflowAttemptTracker:
        journal = TrackingJournal(self.training, claim, self.tracker.store_id)
        journal.begin()
        return MLflowAttemptTracker(self.tracker, journal, claim.job.deadline)

    def enroll_historical(self, job_id: str, evaluation_id: str, approved_store: str) -> None:
        if approved_store != self.tracker.store_id:
            raise Conflict("Operator attestation does not match configured tracking store")
        evidence = self.sync.historical(job_id, evaluation_id)
        job, binding, _ = evidence
        spec = json.loads(job["spec_json"])
        run_id = binding["run_id"]
        name = binding["registered_name"]
        if not re.fullmatch(r"[a-f0-9]{32}", run_id) or not re.fullmatch(r"[a-z0-9-]{1,64}", name):
            raise Conflict("Invalid historical MLflow identity")
        deadline = time.time() + 40
        transport = self.tracker.transport
        experiment = transport.call(
            "experiment.lookup", self.tracker.experiment_name, deadline=deadline
        )
        run = transport.call("run.get", run_id, deadline=deadline, run_id=run_id)
        if (
            experiment is None
            or experiment["name"] != self.tracker.experiment_name
            or experiment["stage"] != "active"
            or experiment["id"] != run["experiment_id"]
            or run["status"] not in {"RUNNING", "FINISHED"}
        ):
            raise Conflict("Historical experiment or run state is inconsistent")
        tags = {
            "attempt_id": job["current_attempt_id"],
            "training_job_id": job_id,
            "spec_digest": job["spec_digest"],
            "dataset_version": spec["dataset"]["version"],
            "dataset_digest": spec["dataset"]["content_digest"],
        }
        _verify_run(run, run_id, tags)
        version = _matches(
            transport.call(
                "model_version.lookup", name, job["current_attempt_id"], deadline=deadline
            ),
            job["current_attempt_id"],
        )
        if version is None or str(version["version"]) != binding["version"]:
            raise Conflict("Historical registered model version does not match")
        _verify_version(
            version,
            name,
            run,
            {
                "attempt_id": job["current_attempt_id"],
                "manifest_digest": binding["manifest_digest"],
            },
        )
        self.sync.enroll_historical(evidence)

    def reconcile(self) -> tuple[int, bool]:
        claim, blocked = self.sync.claim()
        if claim is None:
            return int(blocked), blocked
        with diagnostic_context(job_id=claim.job_id, attempt_id=claim.attempt_id):
            code: str | None = None
            try:
                self.tracker.terminate(
                    claim.run_id,
                    {
                        "training_job_id": claim.job_id,
                        "spec_digest": claim.spec_digest,
                        "attempt_id": claim.attempt_id,
                    },
                    claim.lease_until - 5,
                )
            except (Unavailable, Conflict) as error:
                code = error.code
                state = self.sync.complete(claim, code, retryable=error.retryable)
            else:
                state = self.sync.complete(claim)
            outcome = state or "REJECTED"
            event = {
                "PENDING": "sync_pending",
                "BLOCKED": "sync_blocked",
                "DONE": "sync_completed",
                "REJECTED": "sync_completion_rejected",
            }[outcome]
            log = logger.info if outcome == "DONE" else logger.warning
            log(
                "Tracking synchronization outcome",
                extra={
                    "event": f"training.tracking.{event}",
                    "outcome": outcome,
                    "run_id": claim.run_id,
                    "model_binding_id": claim.binding_id,
                    "error_code": code if state is not None else "TRACKING_LEASE_LOST",
                },
            )
            return 1, state != "DONE"
