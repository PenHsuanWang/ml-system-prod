"""Authenticated read-only discovery. Blocking operations run in the HTTP threadpool."""

from dataclasses import asdict
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, Query, Request

from src.api.catalog.schemas import (
    ColumnQuery,
    ConnectionReference,
    ConnectionsResponse,
    MetadataPageResponse,
    PageQuery,
    SchemaQuery,
    TableLookupQuery,
    TableLookupResponse,
    TableQuery,
    TableSearchQuery,
    TableSearchResponse,
)
from src.api.ml_error_schemas import management_responses
from src.api.ml_http import ActorDependency
from src.application.catalog.service import CatalogService
from src.domain.catalog.models import MetadataPage, MetadataQuery
from src.domain.ml import Unavailable

router = APIRouter(tags=["catalog discovery"])

_CATALOG_BROWSE_RESPONSES = management_responses(
    forbidden=(
        "FORBIDDEN — caller lacks ml:catalog:read, connection/scope is not authorized under "
        "the deny-by-default discovery policy, policy is unavailable, or policy changed during "
        "the request."
    ),
    validation="SCHEMA_MISMATCH — invalid connection_ref, metadata identifier, or pagination.",
    capacity_exceeded=(
        "CAPACITY_EXCEEDED — bounded catalog discovery concurrency slots are occupied. "
        "Retry with bounded backoff."
    ),
    unavailable=(
        "CATALOG_UNAVAILABLE (external metadata query failed or connection unavailable; "
        "retryable=false) or DEPENDENCY_UNAVAILABLE (catalog discovery not configured or "
        "Identity unavailable)."
    ),
    gateway_timeout=(
        "CATALOG_TIMEOUT (retryable=true) — bounded metadata query exceeded its execution "
        "deadline. Retry with bounded backoff."
    ),
)


def get_catalog(request: Request) -> CatalogService:
    service = getattr(request.app.state, "catalog_service", None)
    if service is None:
        raise Unavailable("Catalog discovery is not configured")
    return cast(CatalogService, service)


CatalogDependency = Annotated[CatalogService, Depends(get_catalog)]


def _page_data(page: MetadataPage) -> dict[str, Any]:
    return asdict(page) | {"items": [asdict(i) for i in page.items]}


def response(page: MetadataPage) -> MetadataPageResponse:
    return MetadataPageResponse.model_validate(_page_data(page))


@router.get(
    "/connections",
    operation_id="connections_api_v1_catalog_connections_get",
    response_model=ConnectionsResponse,
    summary="List authorized catalog discovery connections",
    description=(
        "Requires `ml:catalog:read` (distinct from `ml:source:manage` and `ml:ingest`). "
        "Synchronous read-only metadata discovery (safe for bounded retry on transient 503). "
        "Returns sorted tenant-scoped discovery `connection_ref` names authorized by the "
        "deny-by-default `databricks-discovery-v1` policy.\n\n"
        "Discovery is metadata-only and uses a separate deployment-owned identity from "
        "ingestion workers. Connection visibility does not grant source registration or "
        "ingestion permission. Mounted only when `ML_CATALOG_ENABLED=true` with approved "
        "discovery connection and policy files (otherwise returns 404). Pagination: `limit` "
        "1–100 (default 50), `offset` 0–1,000,000, `next_offset` + `has_more`."
    ),
    responses=management_responses(
        forbidden=("FORBIDDEN — caller lacks ml:catalog:read or discovery policy is unavailable."),
        validation="SCHEMA_MISMATCH — invalid limit or offset query parameters.",
        unavailable=(
            "Catalog discovery is not configured, or Identity service is unavailable. "
            "Retry with bounded backoff if transient."
        ),
    ),
)
def connections(
    actor: ActorDependency, service: CatalogDependency, page: Annotated[PageQuery, Query()]
) -> ConnectionsResponse:
    values = service.connections(actor)
    more = len(values) > page.offset + page.limit
    return ConnectionsResponse(
        items=values[page.offset : page.offset + page.limit],
        limit=page.limit,
        next_offset=page.offset + page.limit if more else None,
        has_more=more,
    )


@router.get(
    "/{connection_ref}/catalogs",
    operation_id="catalogs_api_v1_catalog__connection_ref__catalogs_get",
    response_model=MetadataPageResponse,
    summary="List authorized catalogs for a discovery connection",
    description=(
        "Requires `ml:catalog:read` and a deny-by-default tenant/actor discovery grant on "
        "`connection_ref`. Synchronous read-only bounded metadata query (parameterized "
        "`system.information_schema.catalogs`, bounded deadline, concurrency, and 256 KiB "
        "response budget). Policy grants are re-validated before and after fetching; a policy "
        "change mid-request returns 403.\n\n"
        "Populates `name` on each item (table/column fields are null) and always returns "
        "`version_discovery='unavailable'`. Metadata visibility never registers sources, "
        "submits ingestion jobs, or grants ingestion access. Paginated with `limit` 1–100 "
        "(default 50), `offset` 0–1,000,000, `next_offset`, and `has_more`."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def catalogs(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    page: Annotated[PageQuery, Query()],
) -> MetadataPageResponse:
    return response(
        service.browse(
            actor, connection_ref, MetadataQuery("catalogs", (), page.limit, page.offset)
        )
    )


@router.get(
    "/{connection_ref}/schemas",
    operation_id="schemas_api_v1_catalog__connection_ref__schemas_get",
    response_model=MetadataPageResponse,
    summary="List authorized schemas in a catalog",
    description=(
        "Requires `ml:catalog:read` and an authorized discovery scope matching `(connection_ref, "
        "catalog)`. Synchronous read-only bounded metadata query against "
        "`system.information_schema.schemata` with pre/post policy revalidation.\n\n"
        "Populates `name` on each item (table/column fields are null) and always returns "
        "`version_discovery='unavailable'`. Does not authorize data ingestion."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def schemas(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    page: Annotated[SchemaQuery, Query()],
) -> MetadataPageResponse:
    return response(
        service.browse(
            actor,
            connection_ref,
            MetadataQuery("schemas", (page.catalog,), page.limit, page.offset),
        )
    )


@router.get(
    "/{connection_ref}/tables",
    operation_id="tables_api_v1_catalog__connection_ref__tables_get",
    response_model=MetadataPageResponse,
    summary="List authorized tables in a schema",
    description=(
        "Requires `ml:catalog:read` and an authorized discovery scope matching `(connection_ref, "
        "catalog, schema)`. Pass the schema identifier using the query parameter name `schema`. "
        "Synchronous read-only bounded metadata query against `system.information_schema.tables` "
        "with pre/post policy revalidation.\n\n"
        "Populates `name`, `table_type`, and `data_format` (column fields are null) and always "
        "returns `version_discovery='unavailable'` (Delta version discovery is unsupported; "
        "obtain an approved fixed `delta_version` separately before calling "
        "`POST /api/v1/ingestion/sources`)."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def tables(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    page: Annotated[TableQuery, Query()],
) -> MetadataPageResponse:
    return response(
        service.browse(
            actor,
            connection_ref,
            MetadataQuery("tables", (page.catalog, page.schema_name), page.limit, page.offset),
        )
    )


@router.get(
    "/{connection_ref}/columns",
    operation_id="columns_api_v1_catalog__connection_ref__columns_get",
    response_model=MetadataPageResponse,
    summary="List authorized columns in a table",
    description=(
        "Requires `ml:catalog:read` and an authorized discovery scope matching `(connection_ref, "
        "catalog, schema, table)` and column allowlist. Pass the schema identifier using query "
        "parameter `schema`. Synchronous read-only bounded metadata query against "
        "`system.information_schema.columns` with pre/post policy revalidation.\n\n"
        "Populates `name`, `native_type`, `nullable`, `ingestion_type` (null when unsupported), "
        "and `supported` (table-level fields are null). Always returns "
        "`version_discovery='unavailable'`. Returns metadata only; never reads table rows or "
        "authorizes ingestion."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def columns(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    page: Annotated[ColumnQuery, Query()],
) -> MetadataPageResponse:
    return response(
        service.browse(
            actor,
            connection_ref,
            MetadataQuery(
                "columns", (page.catalog, page.schema_name, page.table), page.limit, page.offset
            ),
        )
    )


@router.get(
    "/{connection_ref}/table",
    operation_id="verify_catalog_table",
    response_model=TableLookupResponse,
    summary="Verify an exact authorized Databricks table",
    description=(
        "Requires `ml:catalog:read` and an exact authorized (catalog, schema, table) path. "
        "Reads bounded metadata only and checks the discovery grants before and after the query. "
        "A completed lookup reports found, not_visible, or inconclusive. "
        "not_visible describes visibility to the configured discovery identity. "
        "Delta version discovery is unavailable."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def table_lookup(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    query: Annotated[TableLookupQuery, Query()],
) -> TableLookupResponse:
    result = service.verify_table(
        actor, connection_ref, (query.catalog, query.schema_name, query.table)
    )
    return TableLookupResponse.model_validate(asdict(result))


@router.get(
    "/{connection_ref}/tables/search",
    operation_id="search_catalog_tables",
    response_model=TableSearchResponse,
    summary="Search authorized Databricks tables by literal prefix",
    description=(
        "Requires `ml:catalog:read` and an authorized catalog and schema. Table-level grants "
        "limit visibility to their exact tables. The prefix is case-sensitive and treats "
        "underscores literally. Empty filtered pages may have a continuation. "
        "At the offset ceiling, has_more=true with next_offset=null indicates incomplete search. "
        "Reads metadata only, with pre/post policy revalidation and no Delta version discovery."
    ),
    responses=_CATALOG_BROWSE_RESPONSES,
)
def table_search(
    connection_ref: ConnectionReference,
    actor: ActorDependency,
    service: CatalogDependency,
    query: Annotated[TableSearchQuery, Query()],
) -> TableSearchResponse:
    page = service.search_tables(
        actor,
        connection_ref,
        (query.catalog, query.schema_name),
        query.prefix,
        limit=query.limit,
        offset=query.offset,
    )
    return TableSearchResponse.model_validate(_page_data(page))
