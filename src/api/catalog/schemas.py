"""Strict, minimal metadata-only HTTP contracts."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

ConnectionReference = Annotated[
    str,
    Field(
        min_length=1,
        max_length=128,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]*$",
        description=(
            "Authorized discovery connection reference from GET /api/v1/catalog/connections."
        ),
    ),
]


class PageQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    limit: int = Field(
        default=50,
        ge=1,
        le=100,
        description="Maximum metadata items per page (1–100, default 50).",
    )
    offset: int = Field(
        default=0,
        ge=0,
        le=1_000_000,
        description="Zero-based offset in ascending metadata name order (0–1,000,000).",
    )


class SchemaQuery(PageQuery):
    catalog: str = Field(
        min_length=1,
        max_length=128,
        pattern=r"^[A-Za-z_][A-Za-z0-9_]*$",
        description="Exact authorized catalog identifier.",
    )


class TableQuery(SchemaQuery):
    schema_name: str = Field(
        alias="schema",
        min_length=1,
        max_length=128,
        pattern=r"^[A-Za-z_][A-Za-z0-9_]*$",
        description="Exact authorized schema identifier (passed as query parameter 'schema').",
    )


class ColumnQuery(TableQuery):
    table: str = Field(
        min_length=1,
        max_length=128,
        pattern=r"^[A-Za-z_][A-Za-z0-9_]*$",
        description="Exact authorized table identifier.",
    )


class MetadataResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(description="Discovered catalog, schema, table, or column identifier.")
    table_type: str | None = Field(
        default=None,
        description=(
            "Populated for table discovery (for example MANAGED, EXTERNAL); null otherwise."
        ),
    )
    data_format: str | None = Field(
        default=None,
        description=(
            "Populated for table discovery when available (for example DELTA); null otherwise."
        ),
    )
    native_type: str | None = Field(
        default=None,
        description="Populated for column discovery with the warehouse SQL type; null otherwise.",
    )
    nullable: bool | None = Field(
        default=None,
        description="Populated for column discovery indicating SQL nullability; null otherwise.",
    )
    ingestion_type: str | None = Field(
        default=None,
        description=(
            "Mapped platform ingestion column type for supported columns; null for unsupported "
            "columns or non-column discovery levels."
        ),
    )
    supported: bool | None = Field(
        default=None,
        description=(
            "Whether the column type is supported by platform ingestion (column discovery only)."
        ),
    )


class MetadataPageResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[MetadataResponse] = Field(
        description=(
            "Authorized metadata entries visible in this page in ascending name order. "
            "Post-query scope filtering may reduce items below limit while has_more tracks raw "
            "page progress."
        )
    )
    limit: int = Field(description="Requested page size (1–100, default 50).")
    next_offset: int | None = Field(
        description="Next offset to query when has_more is true; null when no more pages exist."
    )
    has_more: bool = Field(
        description="Whether additional metadata entries exist beyond this page."
    )
    version_discovery: Literal["unavailable"] = Field(
        default="unavailable",
        description=(
            "Always 'unavailable'. Delta table version discovery is not provided; select an "
            "approved fixed delta_version through established governance procedures."
        ),
    )


class ConnectionsResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[str] = Field(
        description="Sorted authorized discovery connection_ref identifiers for this caller."
    )
    limit: int = Field(description="Requested page size (1–100, default 50).")
    next_offset: int | None = Field(
        description="Next offset when has_more is true; null at the end of visible connections."
    )
    has_more: bool = Field(
        description="Whether additional authorized connection references exist beyond this page."
    )
