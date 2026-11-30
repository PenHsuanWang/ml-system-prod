"""Control retains a fenced recovery claim across bounded observations."""

import json
import logging
from time import monotonic
from typing import Protocol

from src.application.training.supervisor import TrainingSupervisor
from src.domain.ml import Conflict
from src.domain.training.execution import ExecutionHandle
from src.domain.training.models import Claim

logger = logging.getLogger(__name__)


class RecoveryRepository(Protocol):
    def recoverable(self, stale_after: int) -> tuple[tuple[Claim, str], ...]: ...


class TrainingReconciler:
    def __init__(
        self, repository: RecoveryRepository, supervisor: TrainingSupervisor, stale_after: int
    ) -> None:
        self.repository = repository
        self.supervisor = supervisor
        self.stale_after = stale_after
        self.claims: dict[str, tuple[Claim, ExecutionHandle]] = {}

    def tick(self) -> None:
        for claim, reference in self.repository.recoverable(self.stale_after):
            handle = ExecutionHandle(**json.loads(reference))
            self.claims[claim.job.job_id] = claim, handle
            logger.debug(
                "Training recovery claim acquired",
                extra={
                    "event": "training.recovery.claimed",
                    "job_id": claim.job.job_id,
                    "attempt_id": claim.job.attempt_id,
                    "execution_id": handle.execution_id,
                },
            )
        for job_id, (claim, handle) in tuple(self.claims.items()):
            started = monotonic()
            fields = {
                "job_id": job_id,
                "attempt_id": claim.job.attempt_id,
                "execution_id": handle.execution_id,
                "phase": "reconcile",
            }
            try:
                if self.supervisor.reconcile_once(claim, handle):
                    del self.claims[job_id]
                    logger.info(
                        "Training recovery observation completed",
                        extra={
                            **fields,
                            "event": "training.recovery.completed",
                            "elapsed_ms": (monotonic() - started) * 1000,
                        },
                    )
            except Conflict:
                # A terminal result or a newer SQL owner revokes this observation.
                del self.claims[job_id]
                logger.debug(
                    "Training recovery observation lost its claim",
                    extra={**fields, "event": "training.recovery.claim_rejected"},
                )
            except Exception:
                # External finalization failures retain the same fit and claim.
                logger.warning(
                    "Training recovery remains pending",
                    exc_info=True,
                    extra={
                        **fields,
                        "event": "training.recovery.pending",
                        "elapsed_ms": (monotonic() - started) * 1000,
                    },
                )
