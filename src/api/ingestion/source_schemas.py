"""Strict runtime source transport contracts. Credentials are never accepted."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from src.api.ingestion.schemas import SourceIdentifier


class StrictSourceModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)


class ColumnRequest(StrictSourceModel):
    name: str = Field(
        min_length=1,
        max_length=128,
        description="Column name in the approved table projection (1–128 characters).",
    )
    type: Literal[
        "boolean", "integer", "float", "decimal", "string", "date", "timestamp", "binary"
    ] = Field(description="Approved ingestion column type matching the table schema.")


class PredicateRequest(StrictSourceModel):
    column: str = Field(
        min_length=1,
        max_length=128,
        description="Projected or approved table column constrained by this predicate.",
    )
    operator: Literal["eq", "ge", "gt", "le", "lt", "is_null"] = Field(
        description="Structured predicate operator combined with AND (arbitrary SQL is forbidden)."
    )
    value: str | bool | int | float | None = Field(
        default=None,
        description="Typed comparison operand (omit or null when operator is 'is_null').",
    )


class LimitsRequest(StrictSourceModel):
    max_bytes: int = Field(
        default=16 * 1024 * 1024,
        ge=1,
        le=128 * 1024 * 1024,
        description="Maximum raw payload size in bytes (1 B–128 MiB, default 16 MiB).",
    )
    max_records: int = Field(
        default=100000,
        ge=1,
        le=1000000,
        description="Maximum extracted record count (1–1,000,000, default 100,000).",
    )
    max_line_bytes: int = Field(
        default=1024 * 1024,
        ge=1,
        le=4 * 1024 * 1024,
        description="Maximum single JSONL line size in bytes (1 B–4 MiB, default 1 MiB).",
    )
    timeout_seconds: float = Field(
        default=30.0,
        gt=0,
        le=300,
        description="Maximum extraction execution timeout in seconds in (0, 300] (default 30.0).",
    )


class SourceVersionRequest(StrictSourceModel):
    version: SourceIdentifier = Field(
        description="Immutable source version identifier unique within (tenant, source_id)."
    )
    adapter_type: Literal["databricks-sql"] = Field(
        default="databricks-sql",
        description="Selects the Databricks SQL registration shape. Defaults to databricks-sql.",
    )
    connection_ref: SourceIdentifier = Field(
        description=(
            "Backend-owned connection reference from GET /api/v1/ingestion/connections "
            "(credentials and hostnames are never supplied by callers)."
        )
    )
    table: list[str] = Field(
        min_length=3,
        max_length=3,
        description="Three-part table identity: [catalog, schema, table] within approved scope.",
    )
    delta_version: int = Field(
        ge=0,
        lt=2**63,
        description=(
            "Explicit fixed nonnegative Delta table history version. Must be chosen by the "
            "caller; Catalog Discovery does not provide automatic Delta version selection."
        ),
    )
    projection: list[ColumnRequest] = Field(
        min_length=1,
        max_length=128,
        description="Ordered list of typed columns to extract (1–128 columns, subset of policy).",
    )
    predicates: list[PredicateRequest] = Field(
        default_factory=list,
        max_length=32,
        description="Structured AND predicates (0–32) meeting or narrowing policy predicates.",
    )
    limits: LimitsRequest = Field(
        default_factory=LimitsRequest,
        description="Approved extraction limits bounded by the deployment access policy.",
    )
    allowed_actor_ids: list[SourceIdentifier] = Field(
        min_length=1,
        max_length=256,
        description=(
            "Non-empty list of unique actor IDs permitted to ingest this source version "
            "(must be a subset of the deployment policy grant's actor_ids)."
        ),
    )

    def configuration(self) -> dict[str, object]:
        return self.model_dump(
            include={"connection_ref", "table", "delta_version", "projection", "predicates"}
        )


class SourceRegisterRequest(SourceVersionRequest):
    source_id: SourceIdentifier = Field(
        description="Tenant-scoped source family identifier to register."
    )


class ExactSourceVersionRequest(StrictSourceModel):
    version: SourceIdentifier = Field(description="Immutable source version identifier.")
    connection_ref: SourceIdentifier = Field(
        description="Approved connection reference within the selected provider."
    )
    template_ref: SourceIdentifier = Field(
        description="Exact operator-enrolled template reference."
    )
    expected_template_digest: str | None = Field(
        default=None,
        min_length=64,
        max_length=64,
        pattern=r"^[0-9a-f]{64}$",
        description=(
            "Optional SHA-256 of the approved template reviewed by the caller. "
            "A mismatch rejects registration before persistence."
        ),
    )
    limits: LimitsRequest = Field(
        default_factory=LimitsRequest, description="Bounded extraction limits."
    )
    allowed_actor_ids: list[SourceIdentifier] = Field(
        min_length=1, max_length=256, description="Actors covered by one exact template grant."
    )

    def configuration(self) -> dict[str, object]:
        return self.model_dump(
            include={"connection_ref", "template_ref", "expected_template_digest"},
            exclude_none=True,
        )


class OracleSourceVersionRequest(ExactSourceVersionRequest):
    adapter_type: Literal["oracle-sql"] = Field(
        description="Selects an approved Oracle query template."
    )


class S3SourceVersionRequest(ExactSourceVersionRequest):
    adapter_type: Literal["s3-object"] = Field(
        description="Selects an approved S3 object template."
    )


class OracleSourceRegisterRequest(OracleSourceVersionRequest):
    source_id: SourceIdentifier = Field(
        description="Tenant-scoped source family identifier to register."
    )


class S3SourceRegisterRequest(S3SourceVersionRequest):
    source_id: SourceIdentifier = Field(
        description="Tenant-scoped source family identifier to register."
    )


SourceRegistration = SourceRegisterRequest | OracleSourceRegisterRequest | S3SourceRegisterRequest
SourceVersionRegistration = (
    SourceVersionRequest | OracleSourceVersionRequest | S3SourceVersionRequest
)
SourceProvider = Literal["databricks-sql", "oracle-sql", "s3-object"]


class SourceResponse(StrictSourceModel):
    source_id: str = Field(description="Tenant-scoped source family identifier.")
    version: str = Field(description="Immutable registered source version identifier.")
    adapter_type: str = Field(description="Approved source adapter type.")
    configuration_digest: str = Field(
        description="Server-computed SHA-256 hex digest of the canonical immutable definition."
    )
    configuration: dict[str, object] = Field(
        description=(
            "Approved Databricks table configuration or the exact Oracle/S3 template reference, "
            "template digest and serialization version. Endpoints and credentials are excluded."
        )
    )
    limits: LimitsRequest = Field(description="Approved extraction limits for this source version.")
    allowed_actor_ids: list[str] = Field(
        description="Actor IDs authorized to submit ingestion jobs for this source version."
    )
    enabled: bool = Field(
        description=(
            "Current ingestion eligibility toggle. Enabled does not imply live external "
            "connectivity or qualification; disabled versions remain readable to managers."
        )
    )
    external_qualification: Literal["not_verified"] = Field(
        default="not_verified",
        description=(
            "Always 'not_verified' at registration/read time. Structural and policy checks do "
            "not verify live external connectivity or provider revision availability."
        ),
    )


class SourcePage(StrictSourceModel):
    items: list[SourceResponse] = Field(
        description=(
            "Authorized source versions visible in this page after policy filtering. May be "
            "empty even when additional pages remain before the offset ceiling."
        )
    )
    limit: int = Field(description="Requested SQL page size (1–100, default 50).")
    offset: int = Field(description="Requested zero-based SQL offset (0–10,000, default 0).")
    next_offset: int = Field(
        description=(
            "Next SQL offset to query (always offset + limit; this legacy contract has no "
            "has_more flag). Advance until reaching the offset ceiling (10,000) or desired bound."
        )
    )


class ConnectionResponse(StrictSourceModel):
    connection_ref: str = Field(
        description="Backend-owned connection reference permitted by deployment access policy."
    )


ExactSourceProvider = Literal["oracle-sql", "s3-object"]


class ApprovedTemplateResponse(StrictSourceModel):
    adapter_type: ExactSourceProvider
    connection_ref: str
    template_ref: str
    template_digest: str = Field(pattern=r"^[0-9a-f]{64}$")
    external_qualification: Literal["not_verified"] = "not_verified"
