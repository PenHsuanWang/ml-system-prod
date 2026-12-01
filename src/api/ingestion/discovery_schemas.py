"""Safe ingestion job and published snapshot collection metadata."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from src.api.collection_schemas import CollectionQuery
from src.domain.ingestion.discovery import IngestionCollectionQuery

IngestionState = Literal[
    "QUEUED",
    "ACQUIRING",
    "VALIDATING",
    "PUBLISHING",
    "PUBLISHED",
    "RETRY_WAIT",
    "NEEDS_RECONCILIATION",
    "FAILED",
    "CANCELLED",
]
SourceKey = Annotated[
    str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
]


class SnapshotCollectionQuery(CollectionQuery):
    source_id: SourceKey | None = Field(
        default=None, description="Optional exact source_id filter."
    )
    source_version: SourceKey | None = Field(
        default=None, description="Optional exact source_version filter."
    )

    def query(self) -> IngestionCollectionQuery:
        return IngestionCollectionQuery(self.window(), self.source_id, self.source_version)


class JobCollectionQuery(SnapshotCollectionQuery):
    state: IngestionState | None = Field(
        default=None, description="Optional exact ingestion lifecycle state filter."
    )

    def query(self) -> IngestionCollectionQuery:
        return IngestionCollectionQuery(
            self.window(), self.source_id, self.source_version, self.state
        )


class IngestionJobMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    job_id: str = Field(description="Durable unique identifier of the ingestion job.")
    state: IngestionState = Field(
        description=(
            "Authoritative SQL ingestion lifecycle state. Non-terminal states: QUEUED, "
            "ACQUIRING, VALIDATING, PUBLISHING, RETRY_WAIT, NEEDS_RECONCILIATION. "
            "Terminal states: PUBLISHED, FAILED, CANCELLED."
        )
    )
    revision: int = Field(
        description="Monotonically increasing SQL optimistic-concurrency revision."
    )
    source_id: str = Field(description="Pinned approved source family identifier.")
    source_version: str = Field(description="Pinned immutable source version identifier.")
    attempt_id: str | None = Field(
        description="Current worker execution attempt ID, or null before the first worker claim."
    )
    attempt_count: int = Field(description="Total number of worker acquisition attempts started.")
    snapshot_id: str = Field(
        description=(
            "Pre-allocated target raw snapshot identifier. Allocation at submission time "
            "does not prove the snapshot has been durably published; check state=='PUBLISHED'."
        )
    )
    created_at: float = Field(description="UTC Unix time when the job was created.")
    deadline: float = Field(description="Absolute execution deadline, UTC Unix seconds.")
    cancel_requested: bool = Field(
        description=(
            "Whether cancellation has been recorded in SQL. For active attempts, the worker "
            "observes this flag cooperatively; true does not guarantee immediate stop."
        )
    )
    error_code: str | None = Field(
        description="Sanitized machine-readable ingestion failure or reconciliation code, or null."
    )
    status_url: str = Field(
        description=("Origin-relative URL to poll this job's status, including any ASGI root_path.")
    )
    result_url: str = Field(
        description=(
            "Origin-relative URL to read published snapshot metadata once state is PUBLISHED "
            "(returns 409 before durable publication)."
        )
    )


class RawSnapshotMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    snapshot_id: str = Field(
        description="Unique identifier of the published immutable raw snapshot."
    )
    job_id: str = Field(description="Ingestion job identifier that produced this snapshot.")
    source_id: str = Field(description="Approved source family identifier.")
    source_version: str = Field(
        description=(
            "Immutable registered source version identifier (distinct from source_revision)."
        )
    )
    source_configuration_digest: str = Field(
        description="SHA-256 hex digest of the canonical approved source definition."
    )
    content_digest: str = Field(
        description="SHA-256 hex digest of the validated raw snapshot payload bytes."
    )
    manifest_digest: str = Field(
        description=(
            "SHA-256 hex digest of the canonical publication manifest; pass with snapshot_id "
            "to POST /api/v1/datasets/build-jobs."
        )
    )
    data_format: str = Field(description="Published raw payload format (for example 'jsonl').")
    schema_version: str = Field(description="Published raw record schema version.")
    size_bytes: int = Field(description="Published raw payload size in bytes.")
    record_count: int = Field(description="Number of validated raw records.")
    created_at: float = Field(description="UTC Unix snapshot creation time.")
    source_revision: str = Field(
        description=(
            "Adapter-reported upstream source revision observed during extraction (for example "
            "a pinned Delta version or file digest; distinct from source_version)."
        )
    )
