"""Client requests identify approved sources and may only narrow their budgets."""

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

from src.domain.ingestion.models import IngestionRequest

SourceIdentifier = Annotated[
    str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
]


class IngestionSubmitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    source_id: SourceIdentifier = Field(
        description=(
            "Approved source family identifier from GET /api/v1/ingestion/available-sources."
        )
    )
    source_version: SourceIdentifier = Field(
        description="Immutable approved source version identifier."
    )
    max_bytes: int | None = Field(
        default=None,
        ge=1,
        le=128 * 1024 * 1024,
        description=(
            "Optional tighter extraction byte budget (1 B to 128 MiB). Defaults to the "
            "approved source's max_bytes; values exceeding the source budget are rejected "
            "with 400. Distinct from the 64 KiB HTTP request-body limit."
        ),
    )
    max_records: int | None = Field(
        default=None,
        ge=1,
        le=1_000_000,
        description=(
            "Optional tighter extraction record limit (1 to 1,000,000). Defaults to the "
            "approved source's max_records; cannot exceed the approved source budget."
        ),
    )
    timeout_seconds: float | None = Field(
        default=None,
        gt=0,
        le=300,
        description=(
            "Optional tighter extraction timeout in seconds in (0, 300]. Defaults to the "
            "approved source's timeout_seconds; cannot exceed the approved source budget."
        ),
    )

    def to_domain(self) -> IngestionRequest:
        return IngestionRequest(
            self.source_id,
            self.source_version,
            self.max_bytes,
            self.max_records,
            self.timeout_seconds,
        )


class AvailableSourceResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source_id: str = Field(description="Approved source family identifier.")
    version: str = Field(description="Immutable approved source version identifier.")
    adapter_type: str = Field(
        description="Approved batch adapter type (for example 'file' or 'databricks-sql')."
    )
    data_format: str = Field(description="Published raw payload format (for example 'jsonl').")
    schema_version: str = Field(description="Raw snapshot record schema version.")
    limits: dict[str, int | float] = Field(
        description=(
            "Approved extraction limits (max_bytes, max_records, max_line_bytes, "
            "timeout_seconds). Submission requests may only narrow these limits."
        )
    )


class AvailableSourcePage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[AvailableSourceResponse] = Field(
        description=(
            "Eligible source versions visible after admission filtering. A page may contain "
            "fewer than limit items while has_more is true when candidates are filtered out."
        )
    )
    limit: int = Field(description="Requested candidate scan page size (1–100, default 50).")
    next_offset: int | None = Field(
        description="Next offset to scan when has_more is true; null at the end of candidates."
    )
    has_more: bool = Field(
        description="Whether additional candidate source versions exist beyond this scan window."
    )
