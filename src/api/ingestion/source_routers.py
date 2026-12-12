"""Authenticated source transport. Application services own authorization."""

import json
from typing import Annotated, cast

from fastapi import APIRouter, Body, Depends, Path, Query, Request

from src.api.ingestion.schemas import SourceIdentifier
from src.api.ingestion.source_schemas import (
    ApprovedTemplateResponse,
    ConnectionResponse,
    ExactSourceProvider,
    SourcePage,
    SourceProvider,
    SourceRegistration,
    SourceResponse,
    SourceVersionRegistration,
)
from src.api.ml_error_schemas import management_responses
from src.api.ml_http import ActorDependency
from src.application.ingestion.source_management import SourceManagementService
from src.domain.ingestion.models import ExtractionLimits, SourceDefinition
from src.domain.ml import Unavailable

router = APIRouter(tags=["data sources"])

_SOURCE_REGISTER_EXAMPLES = {
    "databricks_sql": {
        "summary": "Register an immutable Databricks SQL source version within policy scope",
        "value": {
            "source_id": "synthetic-source",
            "version": "v1",
            "adapter_type": "databricks-sql",
            "connection_ref": "synthetic-warehouse",
            "table": ["synthetic_catalog", "synthetic_schema", "synthetic_table"],
            "delta_version": 128,
            "projection": [{"name": "temperature", "type": "float"}],
            "predicates": [{"column": "temperature", "operator": "ge", "value": 0}],
            "allowed_actor_ids": ["synthetic-ingestion-client"],
        },
    },
}

_SOURCE_VERSION_EXAMPLES = {
    "next_version": {
        "summary": "Register a new immutable version for an existing source_id",
        "value": {
            "version": "v2",
            "adapter_type": "databricks-sql",
            "connection_ref": "synthetic-warehouse",
            "table": ["synthetic_catalog", "synthetic_schema", "synthetic_table"],
            "delta_version": 129,
            "projection": [{"name": "temperature", "type": "float"}],
            "predicates": [{"column": "temperature", "operator": "ge", "value": 0}],
            "allowed_actor_ids": ["synthetic-ingestion-client"],
        },
    },
}


for _provider, _example, _label in (
    ("oracle-sql", "oracle_sql", "Oracle SQL"),
    ("s3-object", "s3_object", "S3 object"),
):
    _value = {
        "version": "v2",
        "adapter_type": _provider,
        "connection_ref": "synthetic-connection",
        "template_ref": "synthetic-exact-template",
        "expected_template_digest": "a" * 64,
        "allowed_actor_ids": ["synthetic-ingestion-client"],
    }
    _SOURCE_VERSION_EXAMPLES[_example] = {
        "summary": f"Register a new immutable version using an approved {_label} template",
        "value": _value,
    }
    _SOURCE_REGISTER_EXAMPLES[_example] = {
        "summary": f"Register a source using an approved {_label} template",
        "value": {**_value, "source_id": "synthetic-source", "version": "v1"},
    }


def management(request: Request) -> SourceManagementService:
    service = getattr(request.app.state, "source_management", None)
    if service is None:
        raise Unavailable("Source management is not configured")
    return cast(SourceManagementService, service)


SourceManagementDependency = Annotated[SourceManagementService, Depends(management)]


def public_source(value: tuple[SourceDefinition, bool]) -> dict[str, object]:
    source, enabled = value
    configuration = json.loads(source.configuration_json)
    # Management approval validates the template before serialization. Keep
    # the provider-specific projection explicit to exclude private enrollment.
    if source.adapter_type in ("oracle-sql", "s3-object"):
        public_config = {
            name: configuration[name]
            for name in ("template_ref", "template_digest", "serialization_version")
        }
    else:
        public_config = configuration.get("template", {})
    return {
        "source_id": source.source_id,
        "version": source.version,
        "adapter_type": source.adapter_type,
        "configuration_digest": source.configuration_digest,
        "configuration": public_config,
        "limits": source.limits.to_dict(),
        "allowed_actor_ids": list(source.allowed_actor_ids),
        "enabled": enabled,
        "external_qualification": "not_verified",
    }


@router.get(
    "/connections",
    operation_id="connections_api_v1_ingestion_connections_get",
    response_model=list[ConnectionResponse],
    summary="List authorized source management connections",
    description=(
        "Requires `ml:source:manage` (distinct from `ml:catalog:read` and `ml:ingest`). "
        "Synchronous read-only listing (safe for bounded retry on transient 503) of backend-"
        "owned `connection_ref` identifiers permitted for the authenticated tenant by the "
        "deployment access policy. Credentials, hostnames, and tokens are never returned. "
        "Filter by adapter_type to select a provider. Omission selects Databricks. "
        "Returns 503 when no source management provider is enabled."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:source:manage or policy access.",
        validation="SCHEMA_MISMATCH — invalid adapter_type query parameter.",
        unavailable=(
            "Source management is not configured, "
            "or Identity/SQL storage is unavailable. Retry with bounded backoff if transient."
        ),
    ),
)
def connections(
    actor: ActorDependency,
    service: SourceManagementDependency,
    adapter_type: Annotated[
        SourceProvider, Query(description="Connection provider. Defaults to Databricks SQL.")
    ] = "databricks-sql",
) -> list[dict[str, str]]:
    return [
        {"connection_ref": ref} for ref in service.connections(actor, adapter_type=adapter_type)
    ]


@router.get(
    "/templates",
    response_model=list[ApprovedTemplateResponse],
    summary="List currently authorized exact ingestion templates",
    description=(
        "Requires ml:source:manage and a matching exact template grant. Registration "
        "must independently authorize the actor list and extraction limits."
    ),
    responses=management_responses(
        forbidden="The provider or template policy is unavailable or access is denied.",
        validation="Invalid provider or connection reference.",
    ),
)
def approved_templates(
    actor: ActorDependency,
    service: SourceManagementDependency,
    adapter_type: ExactSourceProvider,
    connection_ref: SourceIdentifier,
) -> list[ApprovedTemplateResponse]:
    return [
        ApprovedTemplateResponse(
            adapter_type=adapter_type,
            connection_ref=connection_ref,
            template_ref=ref,
            template_digest=digest,
        )
        for ref, digest in service.list_templates(actor, connection_ref, adapter_type=adapter_type)
    ]


@router.post(
    "/sources",
    operation_id="register_api_v1_ingestion_sources_post",
    response_model=SourceResponse,
    status_code=201,
    summary="Register an immutable runtime source version",
    description=(
        "Requires `ml:source:manage` and a matching tenant grant in the deployment access "
        "policy. Registers an immutable `(tenant_id, source_id, version)` definition for "
        "Databricks SQL, Oracle SQL or S3 object acquisition. Databricks keeps its flat table "
        "request, including an optional adapter_type. Oracle and S3 require explicit "
        "adapter_type, connection_ref and an exact operator-enrolled template_ref. If supplied, "
        "expected_template_digest must match the current approved template.\n\n"
        "**Immutability & replay semantics:** No `Idempotency-Key` header is used. Repeating an "
        "equivalent canonical registration for the same `(source_id, version)` returns the "
        "existing resource with HTTP 201 preserving its current `enabled` flag (replay never "
        "re-enables a disabled source). Submitting different configuration for an existing "
        "version returns 409; configuration updates require a new version. Always returns "
        "`external_qualification='not_verified'` (does not verify live warehouse connectivity "
        "or Delta history availability)."
    ),
    responses=management_responses(
        bad_request=(
            "INGESTION_INVALID or SOURCE_REJECTED — invalid source definition or limits. "
            "SOURCE_CHANGED — the reviewed template no longer matches; reload and review again."
        ),
        forbidden=(
            "Caller lacks ml:source:manage, connection_ref is unknown or unauthorized, or "
            "request exceeds deployment access policy grants (connection, table scope, columns, "
            "predicates, limits, or allowed_actor_ids)."
        ),
        conflict="Approved source versions are immutable (existing version has different content).",
        validation=(
            "SCHEMA_MISMATCH — invalid request body, unknown fields, or out-of-range values."
        ),
        unavailable=(
            "Source management is not configured, or Identity/SQL storage is unavailable. "
            "Re-read GET /api/v1/ingestion/sources/{source_id}/versions/{version} before retrying "
            "after an ambiguous failure."
        ),
    ),
)
def register(
    body: Annotated[SourceRegistration, Body(openapi_examples=_SOURCE_REGISTER_EXAMPLES)],
    actor: ActorDependency,
    service: SourceManagementDependency,
) -> dict[str, object]:
    return public_source(
        service.register(
            actor,
            body.source_id,
            body.version,
            body.configuration(),
            ExtractionLimits(**body.limits.model_dump()),
            tuple(body.allowed_actor_ids),
            adapter_type=body.adapter_type,
        )
    )


@router.post(
    "/sources/{source_id}/versions",
    operation_id="version_api_v1_ingestion_sources__source_id__versions_post",
    response_model=SourceResponse,
    status_code=201,
    summary="Register a new immutable version of a source",
    description=(
        "Requires `ml:source:manage` and a matching deployment access policy grant. Creates a "
        "new immutable version under `source_id` without modifying earlier versions. "
        "The optional expected_template_digest precondition also applies here.\n\n"
        "**Immutability & replay semantics:** Same contract as `POST /api/v1/ingestion/sources`: "
        "identical canonical re-registration returns HTTP 201 preserving the existing `enabled` "
        "flag; conflicting configuration for an existing version returns 409. Always reports "
        "`external_qualification='not_verified'`."
    ),
    responses=management_responses(
        bad_request=(
            "INGESTION_INVALID or SOURCE_REJECTED — invalid source definition or limits. "
            "SOURCE_CHANGED — the reviewed template no longer matches; reload and review again."
        ),
        forbidden=(
            "Caller lacks ml:source:manage, connection_ref is unknown or unauthorized, or "
            "request exceeds deployment access policy grants."
        ),
        conflict="Approved source versions are immutable (existing version has different content).",
        validation="SCHEMA_MISMATCH — invalid path parameter or request body.",
        unavailable=(
            "Source management is not configured, or Identity/SQL storage is unavailable. "
            "Re-read GET /api/v1/ingestion/sources/{source_id}/versions/{version} before retrying "
            "after an ambiguous failure."
        ),
    ),
)
def version(
    source_id: Annotated[str, Path(description="Tenant-scoped source family identifier.")],
    body: Annotated[SourceVersionRegistration, Body(openapi_examples=_SOURCE_VERSION_EXAMPLES)],
    actor: ActorDependency,
    service: SourceManagementDependency,
) -> dict[str, object]:
    return public_source(
        service.register(
            actor,
            source_id,
            body.version,
            body.configuration(),
            ExtractionLimits(**body.limits.model_dump()),
            tuple(body.allowed_actor_ids),
            adapter_type=body.adapter_type,
        )
    )


@router.get(
    "/sources",
    operation_id="sources_api_v1_ingestion_sources_get",
    response_model=SourcePage,
    summary="List authorized runtime source versions",
    description=(
        "Requires `ml:source:manage`. Synchronous read-only listing (safe for bounded retry on "
        "transient 503) of tenant source versions authorized by deployment policy, ordered "
        "lexicographically by `(source_id, version)`. Includes disabled versions.\n\n"
        "**Pagination contract:** Uses `limit` (1–100, default 50) and `offset` (0–10,000, "
        "default 0). SQL pagination precedes policy authorization filtering, and `next_offset` "
        "is always `offset + limit` (no `has_more` field). A policy-filtered page may be empty "
        "even when later offsets contain authorized items; advance until the offset ceiling "
        "(10,000). Concurrent registrations may shift offset pages (not snapshot-consistent)."
    ),
    responses=management_responses(
        bad_request="Invalid source page bounds or stored source integrity verification failure.",
        forbidden="The authenticated account lacks ml:source:manage.",
        validation="SCHEMA_MISMATCH — invalid query parameters.",
    ),
)
@router.get(
    "/sources/{source_id}/versions",
    operation_id="sources_api_v1_ingestion_sources__source_id__versions_get",
    response_model=SourcePage,
    summary="List authorized versions for a source family",
    description=(
        "Requires `ml:source:manage`. Synchronous read-only listing (safe for bounded retry on "
        "transient 503) of policy-authorized versions for `source_id` in ascending version "
        "order, including disabled versions.\n\n"
        "**Pagination contract:** Same legacy `SourcePage` contract as "
        "`GET /api/v1/ingestion/sources` (`limit` 1–100 default 50, `offset` 0–10,000 default 0, "
        "`next_offset = offset + limit`, no `has_more`; SQL paging precedes policy filtering)."
    ),
    responses=management_responses(
        bad_request="Invalid source page bounds or stored source integrity verification failure.",
        forbidden="The authenticated account lacks ml:source:manage.",
        validation="SCHEMA_MISMATCH — invalid path or query parameters.",
    ),
)
def sources(
    actor: ActorDependency,
    service: SourceManagementDependency,
    source_id: str | None = None,
    limit: Annotated[
        int,
        Query(
            ge=1, le=100, description="Maximum SQL rows to scan before policy filtering (1–100)."
        ),
    ] = 50,
    offset: Annotated[
        int,
        Query(ge=0, le=10000, description="Zero-based SQL offset (0–10,000, default 0)."),
    ] = 0,
) -> dict[str, object]:
    return {
        "items": [public_source(v) for v in service.list(actor, source_id, limit, offset)],
        "limit": limit,
        "offset": offset,
        "next_offset": offset + limit,
    }


@router.get(
    "/sources/{source_id}/versions/{version}",
    operation_id="get_api_v1_ingestion_sources__source_id__versions__version__get",
    response_model=SourceResponse,
    summary="Get runtime source version metadata",
    description=(
        "Requires `ml:source:manage` and deployment policy authorization. Synchronous read-only "
        "lookup (safe for bounded retry on transient 503) returning immutable source version "
        "metadata, `configuration_digest`, `enabled`, and `external_qualification='not_verified'`. "
        "Disabled versions remain readable to authorized managers. Credentials are excluded."
    ),
    responses=management_responses(
        bad_request="SOURCE_REJECTED — stored source integrity verification failed.",
        forbidden="Caller lacks ml:source:manage or deployment policy access for this source.",
        not_found="Source version does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameters.",
    ),
)
def get(
    source_id: Annotated[str, Path(description="Tenant-scoped source family identifier.")],
    version: Annotated[str, Path(description="Immutable source version identifier.")],
    actor: ActorDependency,
    service: SourceManagementDependency,
) -> dict[str, object]:
    return public_source(service.get(actor, source_id, version))


@router.post(
    "/sources/{source_id}/versions/{version}/enable",
    operation_id="enable_api_v1_ingestion_sources__source_id__versions__version__enable_post",
    response_model=SourceResponse,
    summary="Enable a registered source version for ingestion",
    description=(
        "Requires `ml:source:manage` and deployment policy authorization. Sets `enabled=true` on "
        "an existing immutable source version without altering its configuration or verifying "
        "live external connectivity (`external_qualification` remains `'not_verified'`).\n\n"
        "**Retry semantics:** No idempotency-key or conditional-revision contract exists; blind "
        "replay after an ambiguous failure could overwrite a concurrent disable by another "
        "manager. Re-read `GET /api/v1/ingestion/sources/{source_id}/versions/{version}` before "
        "retrying."
    ),
    responses=management_responses(
        bad_request="SOURCE_REJECTED — stored source integrity verification failed.",
        forbidden="Caller lacks ml:source:manage or deployment policy access for this source.",
        not_found="Source version does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameters.",
        unavailable=(
            "Source management is not configured, or Identity/SQL storage is unavailable. "
            "Re-read source version metadata before retrying after an ambiguous failure."
        ),
    ),
)
def enable(
    source_id: Annotated[str, Path(description="Tenant-scoped source family identifier.")],
    version: Annotated[str, Path(description="Immutable source version identifier.")],
    actor: ActorDependency,
    service: SourceManagementDependency,
) -> dict[str, object]:
    return public_source(service.set_enabled(actor, source_id, version, True))


@router.post(
    "/sources/{source_id}/versions/{version}/disable",
    operation_id="disable_api_v1_ingestion_sources__source_id__versions__version__disable_post",
    response_model=SourceResponse,
    summary="Disable a registered source version for ingestion",
    description=(
        "Requires `ml:source:manage` and deployment policy authorization. Sets `enabled=false` on "
        "an existing immutable source version. Prevents new ingestion submissions and queued or "
        "retried acquisitions for this version.\n\n"
        "**Revocation boundaries:** Disabling does **not** delete historical immutable raw "
        "snapshots, does **not** promise immediate cancellation of already-running remote "
        "queries, and existing durable publication intents continue reconciling their frozen "
        "candidate. No idempotency-key or conditional-revision contract exists; re-read "
        "`GET /api/v1/ingestion/sources/{source_id}/versions/{version}` before retrying after "
        "an ambiguous failure."
    ),
    responses=management_responses(
        bad_request="SOURCE_REJECTED — stored source integrity verification failed.",
        forbidden="Caller lacks ml:source:manage or deployment policy access for this source.",
        not_found="Source version does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameters.",
        unavailable=(
            "Source management is not configured, or Identity/SQL storage is unavailable. "
            "Re-read source version metadata before retrying after an ambiguous failure."
        ),
    ),
)
def disable(
    source_id: Annotated[str, Path(description="Tenant-scoped source family identifier.")],
    version: Annotated[str, Path(description="Immutable source version identifier.")],
    actor: ActorDependency,
    service: SourceManagementDependency,
) -> dict[str, object]:
    return public_source(service.set_enabled(actor, source_id, version, False))
