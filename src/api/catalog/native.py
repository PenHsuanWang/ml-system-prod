"""Provider-native discovery paths that do not overlap legacy connection routes."""

import asyncio
import re
from collections.abc import Callable
from dataclasses import asdict
from threading import Event
from typing import Annotated, Literal, TypeVar, cast
from urllib.parse import unquote_to_bytes

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from src.api.catalog.routers import _CATALOG_BROWSE_RESPONSES, _page_data, response
from src.api.catalog.schemas import (
    ConnectionReference,
    MetadataPageResponse,
    MetadataResponse,
    TableSearchResponse,
)
from src.api.collection_schemas import CollectionError
from src.api.ml_http import ActorDependency
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.domain.catalog.models import TableLookupStatus
from src.domain.catalog.native import (
    ObjectLookupQuery,
    ObjectPage,
    ObjectQuery,
    ObjectSearchQuery,
    OracleQuery,
    bucket_name,
)
from src.domain.ml import NotFound, SchemaMismatch
from src.domain.pagination import MAX_COLLECTION_OFFSET

router = APIRouter(prefix="/native", tags=["catalog discovery"])
T = TypeVar("T")


class ProviderAvailability(BaseModel):
    databricks: bool
    oracle: bool
    s3: bool


OracleIdentifier = Annotated[str, Field(pattern=r"^[A-Z][A-Z0-9_]{0,127}$")]


class OracleTableLookupQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    owner: OracleIdentifier
    table: OracleIdentifier


class OracleTableSearchQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    owner: OracleIdentifier
    prefix: OracleIdentifier
    limit: int = Field(default=25, ge=1, le=100)
    offset: int = Field(default=0, ge=0, le=MAX_COLLECTION_OFFSET)


class OracleTableLookupResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    status: TableLookupStatus
    owner: str
    table: str
    item: MetadataResponse | None
    version_discovery: Literal["unavailable"]


class OracleTableSearchResponse(TableSearchResponse):
    limit: int = Field(description="Requested page size (1–100, default 25).")


_ORACLE_TABLE_RESPONSES = _CATALOG_BROWSE_RESPONSES | {
    404: {"model": CollectionError, "description": "Oracle discovery is disabled."}
}


class ObjectResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    key: str = Field(min_length=1, max_length=1024)
    size: int = Field(ge=0)
    last_modified: str | None = Field(max_length=128)
    etag: str | None = Field(max_length=1024)


class ObjectPageResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    prefixes: list[str] = Field(max_length=100)
    objects: list[ObjectResponse] = Field(max_length=100)
    next_cursor: str | None = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    version_discovery: Literal["unavailable"]


class ObjectLookupParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bucket: str
    key: str


class ObjectSearchParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bucket: str
    prefix: str
    name_prefix: str
    limit: int = Field(default=25, ge=1, le=100)
    cursor: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")


class ObjectLookupResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    status: TableLookupStatus
    bucket: str
    key: str
    item: ObjectResponse | None
    version_discovery: Literal["unavailable"]


class ObjectSearchResponse(ObjectPageResponse):
    limit: int
    has_more: bool


_S3_DISCOVERY_RESPONSES = _CATALOG_BROWSE_RESPONSES | {
    404: {"model": CollectionError, "description": "S3 discovery is disabled."}
}


def _validate_object_query_encoding(request: Request, *identity_fields: str) -> None:
    # The framework tolerates malformed percent escapes and replaces invalid UTF-8.
    raw = request.scope["query_string"]
    try:
        if not raw.isascii() or re.search(rb"%(?![0-9a-fA-F]{2})", raw):
            raise ValueError
        unquote_to_bytes(raw).decode("utf-8")
    except ValueError:
        raise SchemaMismatch("Object query requires valid UTF-8 URI encoding") from None
    if any(len(request.query_params.getlist(field)) > 1 for field in identity_fields):
        raise SchemaMismatch("Object query identity fields must occur once")


def _object_page_response(page: ObjectPage) -> ObjectPageResponse:
    return ObjectPageResponse(
        prefixes=list(page.prefixes),
        objects=[ObjectResponse(**asdict(item)) for item in page.objects],
        next_cursor=page.next_cursor,
        version_discovery=page.version_discovery,
    )


def _native(request: Request) -> NativeCatalog:
    return (
        cast(NativeCatalog | None, getattr(request.app.state, "native_catalog", None))
        or NativeCatalog()
    )


def _oracle(request: Request) -> OracleDiscovery:
    service = _native(request).oracle
    if service is None:
        raise NotFound("Oracle discovery is disabled")
    return service


def _s3(request: Request) -> S3Discovery:
    service = _native(request).s3
    if service is None:
        raise NotFound("S3 discovery is disabled")
    return service


async def _run(request: Request, work: Callable[[Callable[[], bool]], T]) -> T:
    cancelled = Event()
    task = asyncio.create_task(asyncio.to_thread(work, cancelled.is_set))
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.05)
            if not task.done() and await request.is_disconnected():
                cancelled.set()
                break
        return await asyncio.shield(task)
    finally:
        cancelled.set()
        if not task.done():
            await asyncio.gather(task, return_exceptions=True)


@router.get("/providers", response_model=ProviderAvailability, responses=_CATALOG_BROWSE_RESPONSES)
def discovery_providers(request: Request, actor: ActorDependency) -> ProviderAvailability:
    actor.require("ml:catalog:read")
    native = _native(request)
    return ProviderAvailability(
        databricks=getattr(request.app.state, "catalog_service", None) is not None,
        oracle=native.oracle is not None,
        s3=native.s3 is not None,
    )


@router.get(
    "/{provider}/connections", response_model=list[str], responses=_CATALOG_BROWSE_RESPONSES
)
def native_connections(
    provider: Literal["oracle", "s3"],
    request: Request,
    actor: ActorDependency,
) -> list[str]:
    actor.require("ml:catalog:read")
    service = _oracle(request) if provider == "oracle" else _s3(request)
    return service.connections(actor)


Oracle = Annotated[OracleDiscovery, Depends(_oracle)]
S3 = Annotated[S3Discovery, Depends(_s3)]
Limit = Annotated[int, Query(ge=1, le=100)]
Offset = Annotated[int, Query(ge=0, le=1_000_000)]
Name = Annotated[str, Query(min_length=1, max_length=128)]


@router.get(
    "/oracle/{connection}/owners",
    response_model=MetadataPageResponse,
    responses=_CATALOG_BROWSE_RESPONSES,
)
async def oracle_owners(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: Oracle,
    limit: Limit = 25,
    offset: Offset = 0,
) -> MetadataPageResponse:
    query = OracleQuery("owners", limit=limit, offset=offset)
    return response(
        await _run(request, lambda cancelled: service.browse(actor, connection, query, cancelled))
    )


@router.get(
    "/oracle/{connection}/tables",
    response_model=MetadataPageResponse,
    responses=_CATALOG_BROWSE_RESPONSES,
)
async def oracle_tables(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: Oracle,
    owner: Name,
    limit: Limit = 25,
    offset: Offset = 0,
) -> MetadataPageResponse:
    query = OracleQuery("tables", owner, limit=limit, offset=offset)
    return response(
        await _run(request, lambda cancelled: service.browse(actor, connection, query, cancelled))
    )


@router.get(
    "/oracle/{connection}/columns",
    response_model=MetadataPageResponse,
    responses=_CATALOG_BROWSE_RESPONSES,
)
async def oracle_columns(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: Oracle,
    owner: Name,
    table: Name,
    limit: Limit = 25,
    offset: Offset = 0,
) -> MetadataPageResponse:
    query = OracleQuery("columns", owner, table, limit, offset)
    return response(
        await _run(request, lambda cancelled: service.browse(actor, connection, query, cancelled))
    )


@router.get(
    "/oracle/{connection}/table",
    operation_id="verify_oracle_catalog_table",
    response_model=OracleTableLookupResponse,
    summary="Verify an exact authorized Oracle table",
    description=(
        "Requires a Catalog read grant for the exact connection, owner and table. "
        "A bounded dictionary query reports found, not_visible for an empty authorized read, "
        "or inconclusive for evidence that cannot verify the exact identity."
    ),
    responses=_ORACLE_TABLE_RESPONSES,
)
async def oracle_table_lookup(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: Oracle,
    query: Annotated[OracleTableLookupQuery, Query()],
) -> OracleTableLookupResponse:
    result = await _run(
        request,
        lambda cancelled: service.verify_table(
            actor, connection, query.owner, query.table, cancelled
        ),
    )
    return OracleTableLookupResponse.model_validate(asdict(result))


@router.get(
    "/oracle/{connection}/tables/search",
    operation_id="search_oracle_catalog_tables",
    response_model=OracleTableSearchResponse,
    summary="Search authorized Oracle tables by literal prefix",
    description=(
        "Search one authorized owner using an uppercase literal prefix and explicit table grants. "
        "An underscore matches itself. A filtered empty page can have a continuation. "
        "At the offset ceiling, has_more=true with next_offset=null indicates incomplete search."
    ),
    responses=_ORACLE_TABLE_RESPONSES,
)
async def oracle_table_search(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: Oracle,
    query: Annotated[OracleTableSearchQuery, Query()],
) -> OracleTableSearchResponse:
    page = await _run(
        request,
        lambda cancelled: service.search_tables(
            actor,
            connection,
            query.owner,
            query.prefix,
            cancelled,
            limit=query.limit,
            offset=query.offset,
        ),
    )
    return OracleTableSearchResponse.model_validate(_page_data(page))


@router.get(
    "/s3/{connection}/buckets", response_model=list[str], responses=_CATALOG_BROWSE_RESPONSES
)
def s3_buckets(connection: ConnectionReference, actor: ActorDependency, service: S3) -> list[str]:
    return service.buckets(actor, connection)


@router.get(
    "/s3/{connection}/prefixes", response_model=list[str], responses=_CATALOG_BROWSE_RESPONSES
)
def s3_prefixes(
    connection: ConnectionReference,
    actor: ActorDependency,
    service: S3,
    bucket: Name,
) -> list[str]:
    return service.prefixes(actor, connection, bucket_name(bucket))


@router.get(
    "/s3/{connection}/objects",
    response_model=ObjectPageResponse,
    responses=_CATALOG_BROWSE_RESPONSES,
)
async def s3_objects(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: S3,
    bucket: Name,
    prefix: Annotated[str, Query(max_length=1024)] = "",
    limit: Limit = 25,
    cursor: Annotated[str | None, Query(min_length=43, max_length=43)] = None,
) -> ObjectPageResponse:
    _validate_object_query_encoding(request, "bucket", "prefix")
    query = ObjectQuery(bucket, prefix, limit)
    page = await _run(
        request, lambda cancelled: service.browse(actor, connection, query, cursor, cancelled)
    )
    return _object_page_response(page)


@router.get(
    "/s3/{connection}/object",
    operation_id="verify_s3_catalog_object",
    response_model=ObjectLookupResponse,
    summary="Verify an exact authorized S3 object",
    description=(
        "Reads one bounded ListObjectsV2 page under the authorized bucket and literal key. "
        "Reports found, not_visible, or inconclusive. ETags are opaque metadata."
    ),
    responses=_S3_DISCOVERY_RESPONSES,
)
async def s3_object_lookup(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: S3,
    params: Annotated[ObjectLookupParams, Query()],
) -> ObjectLookupResponse:
    _validate_object_query_encoding(request, "bucket", "key")
    query = ObjectLookupQuery(params.bucket, params.key)
    result = await _run(
        request, lambda cancelled: service.verify_object(actor, connection, query, cancelled)
    )
    return ObjectLookupResponse.model_validate(asdict(result))


@router.get(
    "/s3/{connection}/objects/search",
    operation_id="search_s3_catalog_objects",
    response_model=ObjectSearchResponse,
    summary="Search authorized S3 children by literal name prefix",
    description=(
        "Searches direct children of one authorized directory using a literal name prefix. "
        "An empty filtered page can retain an opaque search continuation."
    ),
    responses=_S3_DISCOVERY_RESPONSES,
)
async def s3_object_search(
    connection: ConnectionReference,
    request: Request,
    actor: ActorDependency,
    service: S3,
    params: Annotated[ObjectSearchParams, Query()],
) -> ObjectSearchResponse:
    _validate_object_query_encoding(request, "bucket", "prefix", "name_prefix")
    query = ObjectSearchQuery(params.bucket, params.prefix, params.name_prefix, params.limit)
    page = await _run(
        request,
        lambda cancelled: service.search_objects(
            actor, connection, query, params.cursor, cancelled
        ),
    )
    return ObjectSearchResponse(
        **_object_page_response(page).model_dump(),
        limit=query.limit,
        has_more=page.next_cursor is not None,
    )
