"""Durable batch execution, independent of adapter kind and model workloads."""

from __future__ import annotations

import json
import logging
import time
from threading import Event, Lock, Thread
from types import TracebackType

from src.application.ingestion.ports import (
    IngestionJobRepository,
    RawSnapshotPublisher,
    SourceAdapterResolver,
    SourceResolver,
)
from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    ExtractionLimitExceeded,
    IngestionCancelled,
    IngestionError,
)
from src.domain.ingestion.models import (
    BatchExtraction,
    ExtractionLimits,
    IngestionClaim,
    IngestionJob,
    PublicationIntent,
    RawSnapshot,
    StagedBatch,
)
from src.domain.ingestion.states import TERMINAL
from src.domain.ml import Conflict, MLError
from src.shared_models.context import job_id_context

logger = logging.getLogger(__name__)


class _LeaseGuard:
    """Renew ownership while a bounded adapter or publisher performs blocking I/O.

    SQL remains the fence: neither a successful heartbeat nor this thread permits
    a stale owner to complete a job. Checkpoints revalidate ownership before each
    publication boundary, and the renewal thread is drained before handling an
    outcome or starting another job.
    """

    def __init__(self, jobs: IngestionJobRepository, claim: IngestionClaim) -> None:
        self.jobs, self.claim = jobs, claim
        self._stopped = Event()
        self._lock = Lock()
        self._error: Exception | None = None
        self._thread: Thread | None = None
        self._interval = 0.0

    def __enter__(self) -> _LeaseGuard:
        renewed = self.jobs.heartbeat(self.claim)
        remaining = renewed.lease_until - time.time()
        if remaining <= 0:
            raise Conflict("Expired ingestion attempt ownership")
        self._interval = min(1.0, remaining / 3)
        self._thread = Thread(target=self._renew, name="ingestion-lease", daemon=True)
        self._thread.start()
        return self

    def _renew(self) -> None:
        while not self._stopped.wait(self._interval):
            try:
                self.jobs.heartbeat(self.claim)
            except Exception as error:
                with self._lock:
                    self._error = error
                return

    def raise_if_lost(self) -> None:
        with self._lock:
            error = self._error
        if error is not None:
            raise error

    def check(self) -> None:
        self.raise_if_lost()
        self.jobs.heartbeat(self.claim)
        self.raise_if_lost()

    def __exit__(
        self,
        exception_type: type[BaseException] | None,
        exception: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self._stopped.set()
        if self._thread is not None:
            self._thread.join()


class _AcquisitionControl:
    def __init__(
        self,
        jobs: IngestionJobRepository,
        claim: IngestionClaim,
        timeout_seconds: float,
        lease: _LeaseGuard,
    ) -> None:
        self.jobs, self.claim = jobs, claim
        self.lease = lease
        self.deadline = time.monotonic() + timeout_seconds
        self.next_heartbeat = 0.0

    def check(self) -> None:
        self.lease.raise_if_lost()
        now = time.monotonic()
        if now >= self.deadline or time.time() >= self.claim.job.deadline:
            raise AcquisitionDeadline("Ingestion acquisition deadline exceeded")
        if now >= self.next_heartbeat:
            job = self.jobs.heartbeat(self.claim)
            if job.cancel_requested:
                raise IngestionCancelled("Ingestion was cancelled before publication")
            remaining = max(0.1, job.lease_until - time.time())
            self.next_heartbeat = now + min(1.0, remaining / 3)


class IngestionSupervisor:
    def __init__(
        self,
        sources: SourceResolver,
        adapters: SourceAdapterResolver,
        jobs: IngestionJobRepository,
        publisher: RawSnapshotPublisher,
    ) -> None:
        self.sources, self.adapters, self.jobs, self.publisher = sources, adapters, jobs, publisher

    def run_once(self, *, job_id: str | None = None) -> IngestionJob | None:
        claim = self.jobs.claim_next(job_id=job_id)
        if claim is None:
            return None
        context = job_id_context.set(claim.job.job_id)
        started = time.monotonic()
        logger.info(
            "ingestion.job.claimed",
            extra={
                "event": "ingestion.job.claimed",
                "attempt_id": claim.job.attempt_id,
                "source_id": claim.job.source_id,
            },
        )
        phase = "authorization"
        staged = None
        limits = None
        try:
            with _LeaseGuard(self.jobs, claim) as lease:
                if claim.job.publication_intent_json is not None:
                    phase = "reconciliation"
                    intent = PublicationIntent.parse(json.loads(claim.job.publication_intent_json))
                    return self._publish(claim, intent, lease)
                # Approval/tenant/grants are checked again at actual execution, not just HTTP.
                source = self.sources.for_execution(claim.job)
                logger.info(
                    "ingestion.source.resolved",
                    extra={
                        "event": "ingestion.source.resolved",
                        "source_id": source.source_id,
                        "adapter_type": source.adapter_type,
                    },
                )
                self.adapters.validate_source(source)
                adapter = self.adapters.resolve(
                    source.adapter_type, source.adapter_version, "batch_extract"
                )
                limits = ExtractionLimits.parse(json.loads(claim.job.limits_json))
                extraction = BatchExtraction(source, claim.execution, limits)
                control = _AcquisitionControl(self.jobs, claim, limits.timeout_seconds, lease)
                control.check()
                phase = "acquisition"
                acquisition_started = time.monotonic()
                logger.info("ingestion.fetch.started", extra={"event": "ingestion.fetch.started"})
                staged = adapter.acquire(extraction, control)
                logger.info(
                    "ingestion.fetch.completed", extra={"event": "ingestion.fetch.completed"}
                )
                self._validate_stage(extraction, staged)
                logger.info(
                    "ingestion.validation.completed",
                    extra={"event": "ingestion.validation.completed"},
                )
                control.check()
                claim = self.jobs.stage_complete(claim, staged)
                logger.info(
                    "Ingestion staged attempt_id=%s records=%d bytes=%d acquisition_ms=%.0f",
                    claim.job.attempt_id,
                    staged.record_count,
                    staged.size_bytes,
                    (time.monotonic() - acquisition_started) * 1000,
                )
                phase = "publication"
                intent = self.publisher.prepare(extraction, staged)
                if (
                    intent.snapshot_id != claim.job.snapshot_id
                    or intent.tenant_id != claim.job.tenant_id
                    or intent.job_id != claim.job.job_id
                    or intent.staged != staged
                ):
                    raise IngestionError("Publisher returned a mismatched publication intent")
                control.check()
                lease.check()
                claim = self.jobs.prepare_publication(claim, intent)
                return self._publish(claim, intent, lease)
        except Exception as error:
            current = self.jobs.get(claim.job.job_id)
            if (
                current.state in TERMINAL
                or current.owner_token != claim.owner_token
                or current.attempt_id != claim.job.attempt_id
                or current.lease_until <= time.time()
            ):
                # Terminal evidence or another owner's progress is authoritative.
                self._discard_uncommitted(claim, staged)
                return current
            code = error.code if isinstance(error, MLError) else "INGESTION_EXECUTION_FAILED"
            overflow = error if isinstance(error, ExtractionLimitExceeded) else None
            logger.warning(
                "Ingestion attempt interrupted attempt_id=%s phase=%s "
                "error_code=%s elapsed_ms=%.0f approved_limits=%s "
                "parent_received_records=%s parent_received_bytes=%s",
                claim.job.attempt_id,
                phase,
                code,
                (time.monotonic() - started) * 1000,
                limits.to_dict() if limits else None,
                overflow.parent_received_records if overflow else None,
                overflow.parent_received_bytes if overflow else None,
                extra={
                    "event": "ingestion.attempt.interrupted",
                    "phase": phase,
                    "error_code": code,
                    "attempt_id": claim.job.attempt_id,
                    "elapsed_ms": (time.monotonic() - started) * 1000,
                },
            )
            try:
                if current.publication_intent_json is not None:
                    # Retain the exact candidate when filesystem and SQL may disagree.
                    self.jobs.reconcile_later(claim, code)
                    return self.jobs.get(claim.job.job_id)
                self._discard_uncommitted(claim, staged)
                retryable = isinstance(error, MLError) and error.retryable
                return self.jobs.fail(claim, code, retryable=retryable)
            except Conflict:
                # Ownership may change after the observation above; SQL fences it again.
                return self.jobs.get(claim.job.job_id)
        finally:
            job_id_context.reset(context)

    @staticmethod
    def _validate_stage(extraction: BatchExtraction, staged: StagedBatch) -> None:
        execution = extraction.execution
        if (
            not isinstance(staged, StagedBatch)
            or staged.tenant_id != execution.tenant_id
            or staged.job_id != execution.job_id
            or staged.attempt_id != execution.attempt_id
            or staged.data_format != extraction.source.data_format
            or staged.schema_version != extraction.source.schema_version
            or staged.size_bytes > extraction.limits.max_bytes
            or staged.record_count > extraction.limits.max_records
        ):
            raise IngestionError("Source adapter returned incompatible staged evidence")

    def _publish(
        self, claim: IngestionClaim, intent: PublicationIntent, lease: _LeaseGuard
    ) -> IngestionJob:
        lease.check()
        snapshot = self.publisher.lookup(
            intent.tenant_id, intent.snapshot_id, intent.manifest_digest
        )
        lease.check()
        if snapshot is None:
            snapshot = self.publisher.publish(intent)
        lease.check()
        self._validate_snapshot(intent, snapshot)
        if (
            snapshot.source_id != claim.job.source_id
            or snapshot.source_version != claim.job.source_version
            or snapshot.source_configuration_digest != claim.job.source_digest
            or snapshot.created_at != claim.job.created_at
        ):
            raise IngestionError("Published snapshot source lineage does not match the job")
        final = self.jobs.finish(claim, snapshot)
        logger.info(
            "ingestion.snapshot.published",
            extra={
                "event": "ingestion.snapshot.published",
                "snapshot_id": snapshot.snapshot_id,
                "attempt_id": claim.job.attempt_id,
                "manifest_digest": snapshot.manifest_digest,
            },
        )
        logger.info(
            "Ingestion published attempt_id=%s snapshot_id=%s manifest_digest=%s",
            claim.job.attempt_id,
            snapshot.snapshot_id,
            snapshot.manifest_digest,
        )
        try:
            self.publisher.discard(intent.staged)
        except Exception:
            # Publication already committed. A bounded maintenance sweep can remove this stage.
            pass
        return final

    @staticmethod
    def _validate_snapshot(intent: PublicationIntent, snapshot: RawSnapshot) -> None:
        if (
            not isinstance(snapshot, RawSnapshot)
            or snapshot.tenant_id != intent.tenant_id
            or snapshot.snapshot_id != intent.snapshot_id
            or snapshot.job_id != intent.job_id
            or snapshot.manifest_digest != intent.manifest_digest
            or snapshot.content_digest != intent.staged.content_digest
            or snapshot.size_bytes != intent.staged.size_bytes
            or snapshot.record_count != intent.staged.record_count
        ):
            raise IngestionError("Published raw snapshot does not match its durable intent")

    def _discard_uncommitted(self, claim: IngestionClaim, staged: StagedBatch | None) -> None:
        if not isinstance(staged, StagedBatch) or staged.attempt_id != claim.job.attempt_id:
            return
        try:
            current = self.jobs.get(claim.job.job_id)
            if current.publication_intent_json is not None:
                intent = PublicationIntent.parse(json.loads(current.publication_intent_json))
                if intent.staged.staging_ref == staged.staging_ref:
                    return
            self.publisher.discard(staged)
        except Exception:
            # Unknown durable state is never a reason to remove recovery evidence.
            pass
