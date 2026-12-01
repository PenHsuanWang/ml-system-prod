"""Safe ingestion operation resources; acquisition runs in a separate worker."""

from typing import Annotated, cast

from fastapi import APIRouter, Body, Depends, Header, Path, Query, Request, Response

from src.api.collection_schemas import COLLECTION_RESPONSES, MetadataPage
from src.api.ingestion.discovery_schemas import (
    IngestionJobMetadata,
    JobCollectionQuery,
    RawSnapshotMetadata,
    SnapshotCollectionQuery,
)
from src.api.ingestion.schemas import (
    AvailableSourcePage,
    AvailableSourceResponse,
    IngestionSubmitRequest,
)
from src.api.ml_docs import ml_url_path
from src.api.ml_error_schemas import management_responses
from src.api.ml_http import ActorDependency
from src.application.ingestion.service import IngestionService
from src.domain.ingestion.models import IngestionJob, RawSnapshot
from src.domain.ml import Unavailable

router = APIRouter(tags=["data ingestion"])

_INGESTION_SUBMIT_EXAMPLES = {
    "default_budget": {
        "summary": "Submit ingestion using the approved source's configured limits",
        "value": {
            "source_id": "synthetic-events",
            "source_version": "v1",
        },
    },
    "narrowed_budget": {
        "summary": "Submit ingestion narrowing extraction limits below the source budget",
        "value": {
            "source_id": "synthetic-events",
            "source_version": "v1",
            "max_bytes": 1048576,
            "max_records": 1000,
            "timeout_seconds": 30.0,
        },
    },
}


def get_ingestion_service(request: Request) -> IngestionService:
    service = getattr(request.app.state, "ingestion_service", None)
    if service is None:
        raise Unavailable("Data ingestion is not configured")
    return cast(IngestionService, service)


IngestionDependency = Annotated[IngestionService, Depends(get_ingestion_service)]


def public_job(job: IngestionJob, request: Request) -> dict[str, object]:
    return {
        "job_id": job.job_id,
        "state": job.state,
        "revision": job.revision,
        "source_id": job.source_id,
        "source_version": job.source_version,
        "attempt_id": job.attempt_id,
        "attempt_count": job.attempt_count,
        "snapshot_id": job.snapshot_id,
        "created_at": job.created_at,
        "deadline": job.deadline,
        "cancel_requested": job.cancel_requested,
        "error_code": job.error_code,
        "status_url": ml_url_path(request, "get_ingestion_job", job_id=job.job_id),
        "result_url": ml_url_path(request, "get_result", job_id=job.job_id),
    }


def public_snapshot(snapshot: RawSnapshot) -> dict[str, object]:
    return {
        "snapshot_id": snapshot.snapshot_id,
        "job_id": snapshot.job_id,
        "source_id": snapshot.source_id,
        "source_version": snapshot.source_version,
        "source_configuration_digest": snapshot.source_configuration_digest,
        "content_digest": snapshot.content_digest,
        "manifest_digest": snapshot.manifest_digest,
        "data_format": snapshot.data_format,
        "schema_version": snapshot.schema_version,
        "size_bytes": snapshot.size_bytes,
        "record_count": snapshot.record_count,
        "created_at": snapshot.created_at,
        "source_revision": snapshot.source_revision,
    }


@router.post(
    "/jobs",
    status_code=202,
    operation_id="submit_api_v1_ingestion_jobs_post",
    response_model=IngestionJobMetadata,
    summary="Submit an asynchronous data ingestion job",
    description=(
        "Requires `ml:ingest` and an eligible approved source version from "
        "`GET /api/v1/ingestion/available-sources`. Derives tenant and owner from the "
        "authenticated Bearer session.\n\n"
        "**Asynchronous lifecycle:** HTTP 202 records durable SQL queue admission (`QUEUED`) "
        "only; external acquisition runs asynchronously in a separate ingestion worker. "
        "Non-terminal states are `QUEUED`, `ACQUIRING`, `VALIDATING`, `PUBLISHING`, "
        "`RETRY_WAIT`, and `NEEDS_RECONCILIATION`; terminal states are `PUBLISHED`, `FAILED`, "
        "and `CANCELLED`. `snapshot_id` is pre-allocated at submission and does **not** prove "
        "publication. Poll `status_url`, observe `PUBLISHED`, then call `result_url`. Published "
        "raw snapshots do not automatically build training datasets.\n\n"
        "**Durable idempotency:** `Idempotency-Key` (1–128 visible ASCII characters, 0x21–0x7E) "
        "is scoped to tenant + actor + `ingestion.submit.v1` + key over the canonical "
        "`ingestion-request-v1` fingerprint. Ingestion keys have no short-term automatic "
        "expiry, and replay is checked before resolving the source, so replaying an equivalent "
        "request returns the existing job even if the source was later disabled. Reusing the "
        "same key with a different request returns 409 `IDEMPOTENCY_CONFLICT`.\n\n"
        "**Extraction limits:** Optional `max_bytes`, `max_records`, and `timeout_seconds` may "
        "only narrow the approved source budget (distinct from the 64 KiB HTTP body limit)."
    ),
    responses=management_responses(
        bad_request=(
            "INVALID_REQUEST (invalid Idempotency-Key), SOURCE_REJECTED (unknown, disabled, "
            "or unauthorized source version), or INGESTION_INVALID (requested bounds exceed "
            "approved source budget)."
        ),
        forbidden="The authenticated account lacks ml:ingest.",
        not_found="Approved source or previously recorded job is not visible to this tenant/actor.",
        conflict="IDEMPOTENCY_CONFLICT — Idempotency-Key already used for a different request.",
        validation=(
            "SCHEMA_MISMATCH — invalid request body, unknown fields, missing Idempotency-Key, "
            "or out-of-range limits. Raw inputs are never echoed."
        ),
        capacity_exceeded=(
            "CAPACITY_EXCEEDED — tenant non-terminal ingestion backlog is full. "
            "Retry with bounded backoff using the same Idempotency-Key."
        ),
        unavailable=(
            "Data ingestion is not configured, or Identity/SQL storage is unavailable. "
            "After an ambiguous failure, replay the identical request with the original "
            "Idempotency-Key rather than generating a new key."
        ),
    ),
)
def submit(
    body: Annotated[IngestionSubmitRequest, Body(openapi_examples=_INGESTION_SUBMIT_EXAMPLES)],
    request: Request,
    actor: ActorDependency,
    service: IngestionDependency,
    idempotency_key: Annotated[
        str,
        Header(
            min_length=1,
            max_length=128,
            description=(
                "Caller-supplied idempotency key (1–128 visible ASCII characters, 0x21–0x7E). "
                "Scoped to tenant + actor + ingestion.submit.v1 + key with durable replay."
            ),
        ),
    ],
) -> IngestionJobMetadata:
    return IngestionJobMetadata.model_validate(
        public_job(service.submit(actor, idempotency_key, body.to_domain()), request)
    )


@router.get(
    "/jobs/{job_id}",
    name="get_ingestion_job",
    operation_id="get_job_api_v1_ingestion_jobs__job_id__get",
    response_model=IngestionJobMetadata,
    summary="Get ingestion job status",
    description=(
        "Requires `ml:ingest`, `ml:ingestion:read`, or `ml:ingestion:operate`. Synchronous "
        "read-only query (safe for bounded retry on transient 503). Visible to the job owner in "
        "the authenticated tenant, or any same-tenant account with `ml:ingestion:operate`; "
        "cross-tenant or invisible jobs return 404.\n\n"
        "Non-terminal states are `QUEUED`, `ACQUIRING`, `VALIDATING`, `PUBLISHING`, "
        "`RETRY_WAIT`, and `NEEDS_RECONCILIATION`. Terminal states are `PUBLISHED`, `FAILED`, "
        "and `CANCELLED`. Presence of `snapshot_id` or `result_url` does not prove publication "
        "until `state == 'PUBLISHED'`. Follow `result_url` after `PUBLISHED`."
    ),
    responses=management_responses(
        forbidden=(
            "The authenticated account lacks ml:ingest, ml:ingestion:read, "
            "and ml:ingestion:operate."
        ),
        not_found="Ingestion job does not exist or is not visible under tenant/owner rules.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def get_job(
    job_id: Annotated[str, Path(description="Durable ingestion job identifier.")],
    request: Request,
    actor: ActorDependency,
    service: IngestionDependency,
) -> IngestionJobMetadata:
    return IngestionJobMetadata.model_validate(public_job(service.get(actor, job_id), request))


@router.get(
    "/jobs/{job_id}/result",
    operation_id="get_result_api_v1_ingestion_jobs__job_id__result_get",
    response_model=RawSnapshotMetadata,
    summary="Get published raw snapshot metadata for a completed ingestion job",
    description=(
        "Requires `ml:ingest`, `ml:ingestion:read`, or `ml:ingestion:operate` with the same "
        "tenant and owner/`ml:ingestion:operate` visibility rules as "
        "`GET /api/v1/ingestion/jobs/{job_id}`. Synchronous read-only query (safe for bounded "
        "retry on transient 503).\n\n"
        "Requires `state == 'PUBLISHED'` and durable result metadata; calling before durable "
        "publication (or on failed/cancelled jobs) returns 409 `STALE_REVISION`. Returns "
        "immutable snapshot identity and digests only (raw payload bytes, storage paths, and "
        "download links are never returned). Pass `snapshot_id` and `manifest_digest` to "
        "`POST /api/v1/datasets/build-jobs` to build a training dataset."
    ),
    responses=management_responses(
        forbidden=(
            "The authenticated account lacks ml:ingest, ml:ingestion:read, "
            "and ml:ingestion:operate."
        ),
        not_found="Ingestion job or published snapshot is not visible under tenant/owner rules.",
        conflict="STALE_REVISION — raw snapshot is not durably published.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
        unavailable=(
            "DEPENDENCY_UNAVAILABLE — stored snapshot metadata could not be safely read or "
            "validated, data ingestion is not configured, or Identity/SQL storage is unavailable. "
            "Retry with bounded backoff if transient."
        ),
    ),
)
def get_result(
    job_id: Annotated[str, Path(description="Durable ingestion job identifier.")],
    actor: ActorDependency,
    service: IngestionDependency,
) -> RawSnapshotMetadata:
    return RawSnapshotMetadata.model_validate(public_snapshot(service.result(actor, job_id)))


@router.post(
    "/jobs/{job_id}/cancel",
    status_code=202,
    operation_id="cancel_job_api_v1_ingestion_jobs__job_id__cancel_post",
    response_model=IngestionJobMetadata,
    summary="Request cancellation of an ingestion job",
    description=(
        "Requires `ml:ingestion:cancel` or `ml:ingestion:operate` (checked before job lookup) "
        "plus owner visibility in the authenticated tenant (`ml:ingestion:operate` may cancel "
        "any same-tenant job; invisible jobs return 404).\n\n"
        "**Cancellation semantics:** Jobs in `QUEUED` or `RETRY_WAIT` transition immediately to "
        "terminal `CANCELLED` with `cancel_requested=true`. Active jobs in `ACQUIRING`, "
        "`VALIDATING`, or pre-intent `PUBLISHING` record `cancel_requested=true` while retaining "
        "their current state until the worker cooperatively stops. Terminal jobs (`PUBLISHED`, "
        "`FAILED`, `CANCELLED`) and jobs whose durable publication intent has already started "
        "return 409. HTTP 202 does not prove remote query termination; poll `status_url`."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:ingestion:cancel and ml:ingestion:operate.",
        not_found="Ingestion job does not exist or is not visible under tenant/owner rules.",
        conflict=(
            "Ingestion job is already terminal, or snapshot publication has already begun and "
            "must be reconciled."
        ),
        validation="SCHEMA_MISMATCH — invalid path parameter.",
        unavailable=(
            "Data ingestion is not configured, or Identity/SQL storage is unavailable. "
            "Re-read status_url before retrying after an ambiguous failure."
        ),
    ),
)
def cancel_job(
    job_id: Annotated[str, Path(description="Durable ingestion job identifier to cancel.")],
    request: Request,
    actor: ActorDependency,
    service: IngestionDependency,
) -> IngestionJobMetadata:
    return IngestionJobMetadata.model_validate(public_job(service.cancel(actor, job_id), request))


@router.get(
    "/snapshots/{snapshot_id}",
    operation_id="get_snapshot_api_v1_ingestion_snapshots__snapshot_id__get",
    response_model=RawSnapshotMetadata,
    summary="Get published raw snapshot metadata by snapshot ID",
    description=(
        "Requires `ml:ingest`, `ml:ingestion:read`, or `ml:ingestion:operate` with tenant and "
        "owner/`ml:ingestion:operate` visibility. Synchronous read-only query (safe for bounded "
        "retry on transient 503). Only durably `PUBLISHED` snapshots are returned; unpublished, "
        "cross-tenant, or invisible snapshots return 404.\n\n"
        "Distinguishes `snapshot_id` (unique published artifact identity), `source_version` "
        "(registered source version), `source_configuration_digest` (approved source definition "
        "digest), `source_revision` (adapter-observed upstream revision), `content_digest` "
        "(raw payload SHA-256), and `manifest_digest` (canonical manifest SHA-256). Raw bytes, "
        "filesystem paths, and download links are never exposed."
    ),
    responses=management_responses(
        forbidden=(
            "The authenticated account lacks ml:ingest, ml:ingestion:read, "
            "and ml:ingestion:operate."
        ),
        not_found="Published raw snapshot does not exist or is not visible to this caller.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
        unavailable=(
            "DEPENDENCY_UNAVAILABLE — stored snapshot metadata could not be safely read or "
            "validated, data ingestion is not configured, or Identity/SQL storage is unavailable. "
            "Retry with bounded backoff if transient."
        ),
    ),
)
def get_snapshot(
    snapshot_id: Annotated[str, Path(description="Published immutable raw snapshot identifier.")],
    actor: ActorDependency,
    service: IngestionDependency,
) -> RawSnapshotMetadata:
    return RawSnapshotMetadata.model_validate(public_snapshot(service.snapshot(actor, snapshot_id)))


@router.get(
    "/available-sources",
    operation_id="available_sources_api_v1_ingestion_available_sources_get",
    response_model=AvailableSourcePage,
    summary="List approved sources currently eligible for ingestion",
    description=(
        "Requires `ml:ingest`. Synchronous read-only discovery (safe for bounded retry on "
        "transient 503). Returns only source versions currently eligible for the caller under "
        "tenant, actor grants, enabled flag, immutable configuration digest, connection "
        "identity, access policy, and adapter validation.\n\n"
        "This is **not** a list of all registered sources and **not** a permanent authorization "
        "grant; submission (`POST /api/v1/ingestion/jobs`) and worker execution re-verify "
        "eligibility. Candidate keys are scanned in ascending `(source_id, version)` order "
        "(default `limit=50`, max `100`, `offset` 0–1,000,000); policy/adapter filtering occurs "
        "after scanning, so `items` may be shorter than `limit` while `has_more` is true. "
        "Concurrent registrations may shift offset pages. Credentials, raw adapter config, and "
        "storage paths are excluded."
    ),
    responses=management_responses(
        bad_request="Invalid source pagination bounds.",
        forbidden="The authenticated account lacks ml:ingest.",
        validation="SCHEMA_MISMATCH — invalid limit or offset query parameters.",
    ),
)
def available_sources(
    actor: ActorDependency,
    service: IngestionDependency,
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=100,
            description="Maximum candidate source versions to scan (1–100, default 50).",
        ),
    ] = 50,
    offset: Annotated[
        int,
        Query(
            ge=0,
            le=1_000_000,
            description="Zero-based offset in ascending (source_id, version) scan order.",
        ),
    ] = 0,
) -> AvailableSourcePage:
    sources, more = service.available_sources(actor, limit, offset)
    return AvailableSourcePage(
        items=[
            AvailableSourceResponse(
                source_id=s.source_id,
                version=s.version,
                adapter_type=s.adapter_type,
                data_format=s.data_format,
                schema_version=s.schema_version,
                limits=s.limits.to_dict(),
            )
            for s in sources
        ],
        limit=limit,
        next_offset=offset + limit if more else None,
        has_more=more,
    )


@router.get(
    "/jobs",
    response_model=MetadataPage[IngestionJobMetadata],
    summary="List visible ingestion jobs",
    operation_id="list_ingestion_jobs",
    responses=COLLECTION_RESPONSES,
    description="Requires ml:ingest, ml:ingestion:read or ml:ingestion:operate. "
    "Filters the current tenant and owner in SQL; operate can inspect all jobs in that tenant. "
    "Filter by exact source/version, job state or strict UTC creation bounds. "
    "Order is created_at descending, then job_id descending. Default 25/max 100 items. "
    "Concurrent inserts may shift offset pages. Follow status_url or result_url for details.",
)
def jobs(
    request: Request,
    response: Response,
    actor: ActorDependency,
    service: IngestionDependency,
    page: Annotated[JobCollectionQuery, Query()],
) -> MetadataPage[IngestionJobMetadata]:
    response.headers["Cache-Control"] = "private, no-store"
    query = page.query()
    items, more = service.collections(actor, query)
    return MetadataPage[IngestionJobMetadata](
        items=[
            IngestionJobMetadata.model_validate(public_job(cast(IngestionJob, item), request))
            for item in items
        ],
        limit=page.limit,
        offset=page.offset,
        next_offset=query.window.next_offset(has_more=more),
    )


@router.get(
    "/snapshots",
    response_model=MetadataPage[RawSnapshotMetadata],
    summary="List published raw snapshot metadata",
    operation_id="list_raw_snapshots",
    responses=COLLECTION_RESPONSES,
    description="Uses the same tenant, owner/operate and read permissions as snapshot detail. "
    "Only durably PUBLISHED jobs are included. Filters use exact source/version and strict "
    "UTC creation bounds. Order is created_at descending, then snapshot_id descending. "
    "Default 25/max 100 items with offset continuation. Returns immutable identity and digests; "
    "raw bytes and filesystem paths are excluded.",
)
def snapshots(
    response: Response,
    actor: ActorDependency,
    service: IngestionDependency,
    page: Annotated[SnapshotCollectionQuery, Query()],
) -> MetadataPage[RawSnapshotMetadata]:
    response.headers["Cache-Control"] = "private, no-store"
    query = page.query()
    items, more = service.collections(actor, query, snapshots=True)
    return MetadataPage[RawSnapshotMetadata](
        items=[
            RawSnapshotMetadata.model_validate(public_snapshot(cast(RawSnapshot, item)))
            for item in items
        ],
        limit=page.limit,
        offset=page.offset,
        next_offset=query.window.next_offset(has_more=more),
    )
