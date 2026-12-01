"""Control owns bounded, fenced observations of stale fits."""

import json
import logging
from collections.abc import Callable
from time import monotonic
from typing import Protocol

from src.application.training.experiment import InvalidExperimentEvidence
from src.application.training.supervisor import TrainingSupervisor
from src.domain.ml import Conflict, SchemaMismatch, Unavailable
from src.domain.training.execution import ExecutionHandle
from src.domain.training.models import Claim
from src.shared_models.context import bind_job_context
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)
BATCH_SIZE = 10


class RecoveryRepository(Protocol):
    def recovery_batch(
        self, stale_after: int, limit: int = BATCH_SIZE
    ) -> tuple[tuple[tuple[Claim, str], ...], int, bool]: ...
    def release_recovery(self, claim: Claim, reason: str | None = None) -> None: ...


class TrainingReconciler:
    def __init__(
        self, repository: RecoveryRepository, supervisor: TrainingSupervisor, stale_after: int
    ) -> None:
        self.repository = repository
        self.supervisor = supervisor
        self.stale_after = stale_after
        self.claims: dict[str, tuple[Claim, ExecutionHandle]] = {}

    def tick(self, draining: Callable[[], bool] = lambda: False) -> tuple[int, bool]:
        if draining():
            return 0, False
        claims, processed, had_failure = self.repository.recovery_batch(
            self.stale_after, BATCH_SIZE - len(self.claims)
        )
        for claim, reference in claims:
            job = claim.job
            with (
                bind_job_context(job.job_id, None),
                diagnostic_context(isolate=True, attempt_id=job.attempt_id, phase="reconcile"),
            ):
                try:
                    handle = ExecutionHandle(**json.loads(reference))
                    if not all(
                        isinstance(value, str) and value
                        for value in (handle.execution_id, handle.directory, handle.identity_json)
                    ):
                        raise ValueError("Training execution handle contains invalid fields")
                    identity = json.loads(handle.identity_json)
                    if (
                        not isinstance(identity, dict)
                        or identity.get("execution_id") != handle.execution_id
                        or identity.get("attempt_id") != job.attempt_id
                    ):
                        raise ValueError("Training execution handle belongs to another attempt")
                except (TypeError, ValueError, RecursionError):
                    self._release(claim, "EXECUTION_IDENTITY_INVALID")
                    logger.warning(
                        "Training execution reference is invalid",
                        extra={
                            "event": "training.recovery.blocked",
                            "error_code": "EXECUTION_IDENTITY_INVALID",
                        },
                    )
                    processed += 1
                    had_failure = True
                    continue
                self.claims[job.job_id] = claim, handle
                logger.debug(
                    "Training recovery claim acquired",
                    extra={
                        "event": "training.recovery.claimed",
                        "execution_id": handle.execution_id,
                        "error_code": job.error_code,
                    },
                )
        for job_id, (claim, handle) in tuple(self.claims.items()):
            if draining():
                break
            processed += 1
            started = monotonic()
            with (
                bind_job_context(job_id, None),
                diagnostic_context(
                    isolate=True,
                    attempt_id=claim.job.attempt_id,
                    execution_id=handle.execution_id,
                    phase="reconcile",
                ),
            ):
                try:
                    outcome = self.supervisor.reconcile_once(claim, handle)
                except InvalidExperimentEvidence as error:
                    self._release(claim, error.code)
                    self.claims.pop(job_id)
                    had_failure = True
                    logger.warning(
                        "Completed training experiment evidence is invalid",
                        extra={
                            "event": "training.recovery.blocked",
                            "error_code": error.code,
                        },
                    )
                except SchemaMismatch:
                    self._release(claim, "EXECUTION_IDENTITY_INVALID")
                    self.claims.pop(job_id)
                    had_failure = True
                    logger.warning(
                        "Training execution identity is invalid",
                        extra={
                            "event": "training.recovery.blocked",
                            "error_code": "EXECUTION_IDENTITY_INVALID",
                        },
                    )
                except Conflict:
                    self._release(claim)
                    self.claims.pop(job_id)
                    logger.debug(
                        "Training recovery observation rejected",
                        extra={
                            "event": "training.recovery.claim_rejected",
                        },
                    )
                except Unavailable as error:
                    self.claims.pop(job_id)
                    self._release(claim)
                    had_failure = True
                    logger.warning(
                        "Training recovery remains pending",
                        extra={
                            "event": "training.recovery.pending",
                            "error_code": error.code,
                            "elapsed_ms": (monotonic() - started) * 1000,
                        },
                    )
                else:
                    if outcome != "RUNNING":
                        self.claims.pop(job_id)
                    if outcome == "UNKNOWN":
                        self._release(claim)
                    elif outcome == "DONE":
                        logger.info(
                            "Training recovery observation completed",
                            extra={
                                "event": "training.recovery.completed",
                                "elapsed_ms": (monotonic() - started) * 1000,
                            },
                        )
        return processed, had_failure

    def _release(self, claim: Claim, reason: str | None = None) -> None:
        try:
            self.repository.release_recovery(claim, reason)
        except Conflict:
            # A terminal result or newer owner already retired this scope.
            pass
