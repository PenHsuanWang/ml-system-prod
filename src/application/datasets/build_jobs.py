"""Metadata admission and background application orchestration for DatasetBuilder."""

import logging
from collections.abc import Callable
from threading import Event, Thread
from time import monotonic, time
from typing import Protocol

from src.application.datasets.builder import EBMDatasetPreparationService, approve_build_inputs
from src.application.datasets.ports import PublishedRawSnapshotCatalog
from src.domain.datasets.build_jobs import (
    BuildState,
    DatasetBuildClaim,
    DatasetBuildJob,
    DatasetBuildSpec,
)
from src.domain.datasets.ebm_builder import EBMBuildInputLimitExceeded, EBMBuildInputRejected
from src.domain.ml import (
    Actor,
    Conflict,
    Forbidden,
    MLError,
    NotFound,
    SchemaMismatch,
    TransientDependency,
    Unavailable,
    digest,
)
from src.domain.pagination import CollectionWindow
from src.shared_models.context import job_id_context

logger = logging.getLogger(__name__)


class BuildJobCatalog(Protocol):
    def submit(
        self, actor: Actor, key: str, spec: DatasetBuildSpec, raw: str, spec_digest: str
    ) -> DatasetBuildJob: ...
    def get(self, actor: Actor, job_id: str) -> DatasetBuildJob: ...
    def list_jobs(
        self, actor: Actor, window: CollectionWindow, state: BuildState | None
    ) -> list[DatasetBuildJob]: ...


class BuildWorkQueue(Protocol):
    def claim(self, job_id: str | None = None) -> DatasetBuildClaim | None: ...
    def renew(self, claim: DatasetBuildClaim) -> bool: ...
    def fail(self, claim: DatasetBuildClaim, error_code: str, *, retry: bool = False) -> None: ...


class DatasetBuildService:
    def __init__(self, jobs: BuildJobCatalog, snapshots: PublishedRawSnapshotCatalog) -> None:
        self.jobs, self.snapshots = jobs, snapshots

    def submit(self, actor: Actor, key: str, spec: DatasetBuildSpec) -> DatasetBuildJob:
        actor.require("ml:dataset:manage")
        if not 1 <= len(key) <= 128 or any(not 33 <= ord(char) <= 126 for char in key):
            raise SchemaMismatch("Idempotency-Key must be 1..128 visible ASCII characters")
        try:
            approve_build_inputs(
                self.snapshots, actor, spec.inputs, builder_version=spec.builder_version
            )
        except EBMBuildInputLimitExceeded as error:
            for dimension, observed, limit in error.overflows:
                logger.warning(
                    "Dataset build admission rejected reason=%s dimension=%s observed=%d limit=%d",
                    error.reason,
                    dimension,
                    observed,
                    limit,
                )
            raise
        raw = spec.to_json()
        return self.jobs.submit(actor, key, spec, raw, digest(["dataset-build-spec-v1", raw]))

    def get(self, actor: Actor, job_id: str) -> DatasetBuildJob:
        return self.jobs.get(actor, job_id)

    def page(
        self, actor: Actor, window: CollectionWindow, state: BuildState | None
    ) -> tuple[list[DatasetBuildJob], int | None]:
        rows = self.jobs.list_jobs(actor, window, state)
        return rows[: window.limit], window.next_offset(has_more=len(rows) > window.limit)


class DatasetBuildWorker:
    def __init__(
        self,
        queue: BuildWorkQueue,
        preparation: Callable[[DatasetBuildClaim], EBMDatasetPreparationService],
        resolve_actor: Callable[[str, str], Actor],
        *,
        heartbeat_interval: float = 60,
    ) -> None:
        self.queue, self.preparation, self.resolve_actor = queue, preparation, resolve_actor
        self.heartbeat_interval = heartbeat_interval

    def run_once(self, job_id: str | None = None) -> str | None:
        claim = self.queue.claim(job_id)
        if claim is None:
            return None
        job = claim.job
        stopped, lost = Event(), Event()

        def renew_lease() -> None:
            while not stopped.wait(self.heartbeat_interval):
                try:
                    if not self.queue.renew(claim):
                        lost.set()
                        return
                except TransientDependency:
                    # The last durable lease still governs ownership.
                    continue
                except Exception:
                    # Stop renewal and fence publication without leaking driver details.
                    lost.set()
                    return

        def authorize() -> Actor:
            if lost.is_set():
                raise Conflict("Dataset build lease renewal stopped")
            current = self.resolve_actor(job.tenant_id, job.owner_id)
            if (current.tenant_id, current.actor_id) != (job.tenant_id, job.owner_id):
                raise Forbidden("DatasetBuilder principal changed")
            return current

        def check_claim() -> None:
            if lost.is_set() or time() >= job.deadline:
                raise Conflict("Dataset build claim expired")

        heartbeat = Thread(target=renew_lease, name="dataset-build-lease", daemon=True)
        heartbeat.start()
        context = job_id_context.set(job.job_id)
        started = monotonic()
        logger.info(
            "dataset.build.claimed", extra={"event": "dataset.build.claimed", "job_id": job.job_id}
        )

        def fail(code: str, *, reason: str | None = None, retry: bool = False) -> None:
            logger.warning(
                "Dataset build attempt interrupted attempt=%d error_code=%s reason=%s "
                "retry_requested=%s elapsed_ms=%.0f",
                job.attempt_count,
                code,
                reason,
                retry,
                (monotonic() - started) * 1000,
                extra={
                    "event": "dataset.build.interrupted",
                    "error_code": code,
                    "phase": "build",
                    "job_id": job.job_id,
                    "elapsed_ms": (monotonic() - started) * 1000,
                },
            )
            self.queue.fail(claim, code, retry=retry)

        try:
            spec = DatasetBuildSpec.verified(job.spec_json, job.spec_digest)
            result = self.preparation(claim).build(
                authorize(),
                spec.dataset_id,
                spec.version,
                spec.inputs,
                spec.config,
                authorize_publication=authorize,
                builder_version=spec.builder_version,
                check_claim=check_claim,
            )
        except TransientDependency:
            # If publication committed before a disconnect, this fenced write is a no-op.
            fail("BUILD_DEPENDENCY_UNAVAILABLE", retry=True)
        except Unavailable:
            fail("BUILD_DEPENDENCY_UNAVAILABLE")
        except (Forbidden, NotFound):
            fail("BUILD_INPUT_ACCESS_DENIED")
        except EBMBuildInputRejected as error:
            fail("BUILD_REJECTED", reason=error.reason)
        except MLError:
            fail("BUILD_REJECTED")
        except Exception:
            # Persist a safe code. Private source paths and adapter errors stay out of HTTP.
            fail("BUILD_FAILED")
        else:
            logger.info(
                "Dataset build published attempt=%d content_digest=%s receipt_digest=%s "
                "elapsed_ms=%.0f",
                job.attempt_count,
                result.dataset.content_digest,
                result.receipt_digest,
                (monotonic() - started) * 1000,
                extra={
                    "event": "dataset.build.completed",
                    "job_id": job.job_id,
                    "elapsed_ms": (monotonic() - started) * 1000,
                },
            )
        finally:
            stopped.set()
            job_id_context.reset(context)
            heartbeat.join()
        return job.job_id
