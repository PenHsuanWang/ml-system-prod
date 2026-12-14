"""Authorize scope before and after bounded external metadata operations."""

from src.application.catalog.ports import DiscoveryPolicy, MetadataProvider
from src.domain.catalog.models import (
    DiscoveryScope,
    MetadataItem,
    MetadataPage,
    MetadataQuery,
    TableLookup,
    metadata_name,
)
from src.domain.ingestion.models import identifier
from src.domain.ml import Actor, Forbidden, SchemaMismatch
from src.domain.pagination import CollectionWindow


class CatalogService:
    def __init__(self, policy: DiscoveryPolicy, provider: MetadataProvider) -> None:
        self.policy, self.provider = policy, provider

    def connections(self, actor: Actor) -> list[str]:
        actor.require("ml:catalog:read")
        return self.policy.connections(actor)

    def _fetch(
        self, actor: Actor, connection_ref: str, query: MetadataQuery
    ) -> tuple[tuple[DiscoveryScope, ...], tuple[MetadataItem, ...]]:
        actor.require("ml:catalog:read")
        identifier(connection_ref)
        scopes = self.policy.scopes(actor, connection_ref, query)
        items = self.provider.fetch(connection_ref, query, scopes)
        if self.policy.scopes(actor, connection_ref, query) != scopes:
            raise Forbidden("Discovery access changed; repeat the request")
        return scopes, items

    def verify_table(
        self, actor: Actor, connection_ref: str, path: tuple[str, str, str]
    ) -> TableLookup:
        query = MetadataQuery("table_lookup", path, limit=1)
        _, items = self._fetch(actor, connection_ref, query)
        if not items:
            return TableLookup("not_visible", *path, None)
        if len(items) == 1 and items[0].name == path[2] and _valid_table(items[0]):
            return TableLookup("found", *path, items[0])
        return TableLookup("inconclusive", *path, None)

    def search_tables(
        self,
        actor: Actor,
        connection_ref: str,
        path: tuple[str, str],
        prefix: str,
        *,
        limit: int = 50,
        offset: int = 0,
    ) -> MetadataPage:
        return self.browse(
            actor, connection_ref, MetadataQuery("table_search", path, limit, offset, prefix)
        )

    def browse(self, actor: Actor, connection_ref: str, query: MetadataQuery) -> MetadataPage:
        if query.kind == "table_lookup":
            raise SchemaMismatch("Use exact table verification for a table lookup")
        scopes, items = self._fetch(actor, connection_ref, query)
        # Defense in depth: the provider must apply these same scopes in its query.
        visible = []
        for item in items[: query.limit]:
            if query.prefix is not None and (
                not _valid_table(item) or not item.name.startswith(query.prefix)
            ):
                continue
            path = query.path + (item.name,) if query.kind != "columns" else query.path
            if any(
                path[: min(len(path), len(s.table_scope))]
                == s.table_scope[: min(len(path), len(s.table_scope))]
                and (query.kind != "columns" or item.name in s.columns)
                for s in scopes
            ):
                visible.append(item)
        # Raw bounded page progress must survive post-query filtering.
        more = len(items) > query.limit
        next_offset = query.offset + query.limit if more else None
        if query.kind == "table_search":
            next_offset = CollectionWindow(query.limit, query.offset).next_offset(has_more=more)
        return MetadataPage(tuple(visible), query.limit, next_offset, more)


def _valid_table(item: MetadataItem) -> bool:
    try:
        metadata_name(item.name)
    except SchemaMismatch:
        return False
    return (
        isinstance(item.table_type, str)
        and 1 <= len(item.table_type) <= 128
        and (
            item.data_format is None
            or isinstance(item.data_format, str)
            and len(item.data_format) <= 128
        )
        and item.native_type is None
        and item.nullable is None
        and item.ingestion_type is None
        and item.supported is None
    )
