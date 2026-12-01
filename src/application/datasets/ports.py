from collections.abc import Callable
from typing import Any, Protocol

from src.domain.datasets.ebm import EBMDatasetMetadata
from src.domain.datasets.ebm_builder import (
    EBMDatasetBuilderConfig,
    EBMDatasetBuildResult,
    EBMRawSnapshotSet,
)
from src.domain.datasets.ebm_native import CanonicalTransformation
from src.domain.datasets.models import DatasetVersion
from src.domain.ingestion.models import ExtractionLimits, RawSnapshot
from src.domain.ml import Actor
from src.domain.pagination import CollectionWindow


class DatasetCatalog(Protocol):
    def resolve(self, actor: Actor, dataset_id: str, version: str) -> DatasetVersion: ...


class PublishedRawSnapshotCatalog(Protocol):
    def snapshot(self, actor: Actor, snapshot_id: str) -> RawSnapshot: ...


class RawSnapshotReader(Protocol):
    def read_records(
        self, snapshot: RawSnapshot, *, limits: ExtractionLimits | None = None
    ) -> tuple[dict[str, Any], ...]: ...


class EBMDatasetTransformer(Protocol):
    def build(
        self, snapshot_set: EBMRawSnapshotSet, config: EBMDatasetBuilderConfig
    ) -> tuple[EBMDatasetMetadata, Any]: ...


class EBMNativeTransformer(Protocol):
    def build(
        self,
        snapshot_set: EBMRawSnapshotSet,
        config: EBMDatasetBuilderConfig,
        *,
        checkpoint: Callable[[], None],
    ) -> tuple[EBMDatasetMetadata, Any, CanonicalTransformation]: ...


class EBMDatasetPublisher(Protocol):
    def publish(
        self,
        actor: Actor,
        dataset_id: str,
        version: str,
        snapshot_set: EBMRawSnapshotSet,
        config: EBMDatasetBuilderConfig,
        metadata: EBMDatasetMetadata,
        spectrograms: Any,
        *,
        transformation: CanonicalTransformation | None = None,
        checkpoint: Callable[[], None] | None = None,
        authorize_publication: Callable[[], Actor] | None = None,
    ) -> EBMDatasetBuildResult: ...


class DatasetDiscoveryRepository(Protocol):
    def list_families(
        self, actor: Actor, window: CollectionWindow, dataset_id: str | None = None
    ) -> list[dict[str, Any]]: ...
    def list_versions(
        self, actor: Actor, dataset_id: str, window: CollectionWindow
    ) -> list[dict[str, Any]]: ...
    def version_metadata(self, actor: Actor, dataset_id: str, version: str) -> dict[str, Any]: ...
    def lineage(self, actor: Actor, dataset_id: str, version: str) -> dict[str, Any]: ...
