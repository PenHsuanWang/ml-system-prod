"""Explicit EBM dataset preparation; no background work or source acquisition."""

from __future__ import annotations

import logging
from collections.abc import Callable
from time import monotonic

from src.application.datasets.ports import (
    EBMDatasetPublisher,
    EBMDatasetTransformer,
    EBMNativeTransformer,
    PublishedRawSnapshotCatalog,
    RawSnapshotReader,
)
from src.domain.datasets.build_jobs import (
    BUILDER_VERSIONS,
    MAX_INPUT_BYTES,
    MAX_INPUT_RECORDS,
    validate_build_inputs,
)
from src.domain.datasets.ebm_builder import (
    EBM_DATASET_BUILDER_VERSION,
    EBMBuildInputLimitExceeded,
    EBMBuildInputRejected,
    EBMDatasetBuilderConfig,
    EBMDatasetBuildResult,
    EBMRawSnapshotReference,
    EBMRawSnapshotSet,
    EBMVerifiedRawSnapshot,
)
from src.domain.datasets.ebm_native import (
    EBM_NATIVE_BUILDER_VERSION,
    NATIVE_BUILD_SECONDS,
    NATIVE_LINE_BYTES,
    NATIVE_ROWS,
)
from src.domain.ingestion.models import ExtractionLimits, RawSnapshot
from src.domain.ml import Actor, Conflict, Forbidden, MLError

logger = logging.getLogger(__name__)


def approve_build_inputs(
    catalog: PublishedRawSnapshotCatalog,
    actor: Actor,
    references: tuple[EBMRawSnapshotReference, ...],
    *,
    builder_version: str = EBM_DATASET_BUILDER_VERSION,
) -> list[tuple[EBMRawSnapshotReference, RawSnapshot]]:
    if not actor.permissions.intersection(
        {"ml:ingest", "ml:ingestion:read", "ml:ingestion:operate"}
    ):
        raise Forbidden("Ingestion read permission is required")
    validate_build_inputs(references)
    if builder_version not in BUILDER_VERSIONS:
        raise MLError("Unsupported DatasetBuilder version")
    max_records = (
        NATIVE_ROWS if builder_version == EBM_NATIVE_BUILDER_VERSION else MAX_INPUT_RECORDS
    )
    approved = []
    total_bytes = total_records = 0
    for reference in sorted(references, key=lambda item: (item.role, item.snapshot_id)):
        snapshot = catalog.snapshot(actor, reference.snapshot_id)
        if snapshot.manifest_digest != reference.manifest_digest:
            raise Conflict("RawSnapshot manifest digest does not match its approved reference")
        if snapshot.tenant_id != actor.tenant_id:
            raise MLError("RawSnapshot tenant does not match the DatasetBuilder actor")
        total_bytes += snapshot.size_bytes
        total_records += snapshot.record_count
        overflows = tuple(
            (dimension, observed, limit)
            for dimension, observed, limit in (
                ("bytes", total_bytes, MAX_INPUT_BYTES),
                ("records", total_records, max_records),
            )
            if observed > limit
        )
        if overflows:
            raise EBMBuildInputLimitExceeded(overflows)
        approved.append((reference, snapshot))
    return approved


class RawSnapshotSetResolver:
    """Resolve SQL-published metadata before reading verified immutable payloads."""

    def __init__(self, catalog: PublishedRawSnapshotCatalog, reader: RawSnapshotReader) -> None:
        self.catalog = catalog
        self.reader = reader

    def resolve(
        self,
        actor: Actor,
        references: tuple[EBMRawSnapshotReference, ...],
        *,
        builder_version: str = EBM_DATASET_BUILDER_VERSION,
        checkpoint: Callable[[], None] | None = None,
    ) -> EBMRawSnapshotSet:
        resolved = []
        for reference, snapshot in approve_build_inputs(
            self.catalog, actor, references, builder_version=builder_version
        ):
            if checkpoint is not None:
                checkpoint()
            if builder_version == EBM_NATIVE_BUILDER_VERSION:
                records = self.reader.read_records(
                    snapshot,
                    limits=ExtractionLimits(
                        max_bytes=MAX_INPUT_BYTES,
                        max_records=NATIVE_ROWS,
                        max_line_bytes=NATIVE_LINE_BYTES,
                    ),
                )
            else:
                records = self.reader.read_records(snapshot)
            resolved.append(EBMVerifiedRawSnapshot(reference, snapshot, records))
        return EBMRawSnapshotSet(tuple(resolved))


class EBMDatasetPreparationService:
    def __init__(
        self,
        resolver: RawSnapshotSetResolver,
        transformer: EBMDatasetTransformer,
        publisher: EBMDatasetPublisher,
        *,
        native_transformer: EBMNativeTransformer | None = None,
    ) -> None:
        self.resolver = resolver
        self.transformer = transformer
        self.publisher = publisher
        self.native_transformer = native_transformer

    def build(
        self,
        actor: Actor,
        dataset_id: str,
        version: str,
        references: tuple[EBMRawSnapshotReference, ...],
        config: EBMDatasetBuilderConfig,
        *,
        authorize_publication: Callable[[], Actor] | None = None,
        builder_version: str = EBM_DATASET_BUILDER_VERSION,
        check_claim: Callable[[], None] | None = None,
    ) -> EBMDatasetBuildResult:
        actor.require("ml:dataset:manage")
        if not isinstance(config, EBMDatasetBuilderConfig):
            raise MLError("Invalid EBM DatasetBuilder configuration")
        native = builder_version == EBM_NATIVE_BUILDER_VERSION
        started = monotonic()

        def checkpoint() -> None:
            if check_claim is not None:
                check_claim()
            if monotonic() - started >= NATIVE_BUILD_SECONDS:
                raise EBMBuildInputRejected("NATIVE_BUILD_DEADLINE", "Native build budget elapsed")

        logger.info("dataset.build.inputs.started", extra={"event": "dataset.build.inputs.started"})
        snapshot_set = self.resolver.resolve(
            actor,
            references,
            builder_version=builder_version,
            checkpoint=checkpoint if native else None,
        )
        logger.info(
            "dataset.build.inputs.verified", extra={"event": "dataset.build.inputs.verified"}
        )
        if snapshot_set.tenant_id != actor.tenant_id:
            raise MLError("EBM DatasetBuilder inputs must belong to the actor tenant")
        logger.info(
            "dataset.build.transform.started", extra={"event": "dataset.build.transform.started"}
        )
        transformation = None
        if native:
            if self.native_transformer is None:
                raise MLError("Native DatasetBuilder is not configured")
            metadata, spectrograms, transformation = self.native_transformer.build(
                snapshot_set,
                config,
                checkpoint=checkpoint,
            )
            checkpoint()
            logger.info(
                "Native EBM built traces=%d lots=%d wafers=%d canonical_digest=%s elapsed_ms=%.0f",
                transformation.canonical_traces,
                transformation.selected_lots,
                transformation.selected_wafers,
                transformation.canonical_content_digest,
                (monotonic() - started) * 1000,
                extra={"event": "dataset.build.native.completed"},
            )
        else:
            metadata, spectrograms = self.transformer.build(snapshot_set, config)
        logger.info(
            "dataset.build.transform.completed",
            extra={"event": "dataset.build.transform.completed"},
        )

        def current_actor() -> Actor:
            if native:
                checkpoint()
            if authorize_publication is None:
                return actor
            current = authorize_publication()
            if (current.tenant_id, current.actor_id) != (actor.tenant_id, actor.actor_id):
                raise Forbidden("DatasetBuilder principal changed")
            current.require("ml:dataset:manage")
            return current

        result = self.publisher.publish(
            actor if native else current_actor(),
            dataset_id,
            version,
            snapshot_set,
            config,
            metadata,
            spectrograms,
            transformation=transformation,
            checkpoint=checkpoint if native else None,
            authorize_publication=current_actor if native else None,
        )
        logger.info(
            "dataset.build.publication.completed",
            extra={
                "event": "dataset.build.publication.completed",
                "content_digest": result.dataset.content_digest,
                "receipt_digest": result.receipt_digest,
            },
        )
        return result
