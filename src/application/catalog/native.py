"""Native discovery authorization, isolated from registration and acquisition."""

import secrets
import time
from collections import OrderedDict
from collections.abc import Callable
from threading import Lock
from typing import Protocol, TypeVar

from src.domain.catalog.models import MetadataItem, MetadataPage
from src.domain.catalog.native import ObjectPage, ObjectQuery, ObjectScope, OracleQuery, OracleScope
from src.domain.ingestion.models import identifier
from src.domain.ml import Actor, Forbidden, SchemaMismatch

Scope = TypeVar("Scope", covariant=True)


class NativePolicy(Protocol[Scope]):
    def connections(self, actor: Actor) -> list[str]: ...
    def scopes(self, actor: Actor, connection: str) -> tuple[Scope, ...]: ...


class OracleMetadata(Protocol):
    def fetch(
        self,
        connection: str,
        query: OracleQuery,
        scopes: tuple[OracleScope, ...],
        cancelled: Callable[[], bool],
    ) -> tuple[MetadataItem, ...]: ...


class ObjectMetadataReader(Protocol):
    def fetch(
        self,
        connection: str,
        query: ObjectQuery,
        token: str | None,
        cancelled: Callable[[], bool],
    ) -> ObjectPage: ...


class OracleDiscovery:
    def __init__(self, policy: NativePolicy[OracleScope], provider: OracleMetadata) -> None:
        self.policy, self.provider = policy, provider

    def connections(self, actor: Actor) -> list[str]:
        actor.require("ml:catalog:read")
        return self.policy.connections(actor)

    def _scopes(self, actor: Actor, connection: str, query: OracleQuery) -> tuple[OracleScope, ...]:
        scopes = tuple(
            scope
            for scope in self.policy.scopes(actor, connection)
            if query.owner in (None, scope.owner) and query.table in (None, scope.table)
        )
        if not scopes:
            raise Forbidden("Oracle metadata scope is not authorized")
        return scopes

    def browse(
        self,
        actor: Actor,
        connection: str,
        query: OracleQuery,
        cancelled: Callable[[], bool],
    ) -> MetadataPage:
        actor.require("ml:catalog:read")
        identifier(connection)
        scopes = self._scopes(actor, connection, query)
        items = self.provider.fetch(connection, query, scopes, cancelled)
        if self._scopes(actor, connection, query) != scopes:
            raise Forbidden("Discovery access changed; repeat the request")
        names = {
            name
            for scope in scopes
            for name in (
                (scope.owner,)
                if query.kind == "owners"
                else (scope.table,)
                if query.kind == "tables"
                else scope.columns
            )
        }
        more = len(items) > query.limit
        return MetadataPage(
            tuple(item for item in items[: query.limit] if item.name in names),
            query.limit,
            query.offset + query.limit if more else None,
            more,
        )


CursorScope = tuple[str, str, str, ObjectQuery, tuple[ObjectScope, ...]]


class S3Discovery:
    def __init__(self, policy: NativePolicy[ObjectScope], provider: ObjectMetadataReader) -> None:
        self.policy, self.provider = policy, provider
        self._cursors: OrderedDict[str, tuple[float, CursorScope, str]] = OrderedDict()
        self._lock = Lock()

    def connections(self, actor: Actor) -> list[str]:
        actor.require("ml:catalog:read")
        return self.policy.connections(actor)

    def _scopes(self, actor: Actor, connection: str) -> tuple[ObjectScope, ...]:
        actor.require("ml:catalog:read")
        identifier(connection)
        scopes = self.policy.scopes(actor, connection)
        if not scopes:
            raise Forbidden("Object metadata scope is not authorized")
        return scopes

    def buckets(self, actor: Actor, connection: str) -> list[str]:
        return sorted({scope.bucket for scope in self._scopes(actor, connection)})

    def prefixes(self, actor: Actor, connection: str, bucket: str) -> list[str]:
        prefixes = sorted({s.prefix for s in self._scopes(actor, connection) if s.bucket == bucket})
        if not prefixes:
            raise Forbidden("Object metadata scope is not authorized")
        return prefixes

    def _matching(
        self, actor: Actor, connection: str, query: ObjectQuery
    ) -> tuple[ObjectScope, ...]:
        scopes = tuple(
            scope
            for scope in self._scopes(actor, connection)
            if scope.bucket == query.bucket and query.prefix.startswith(scope.prefix)
        )
        if not scopes:
            raise Forbidden("Object metadata scope is not authorized")
        return scopes

    def _read_cursor(self, cursor: str, scope: CursorScope) -> str:
        if len(cursor) != 43 or not cursor.isascii():
            raise SchemaMismatch("Invalid object cursor")
        with self._lock:
            saved = self._cursors.get(cursor)
        if saved is None or saved[0] < time.monotonic() or saved[1] != scope:
            raise SchemaMismatch("Invalid or expired object cursor; reload the prefix")
        return saved[2]

    def _issue_cursor(self, scope: CursorScope, token: str) -> str:
        cursor = secrets.token_urlsafe(32)
        with self._lock:
            self._cursors[cursor] = (time.monotonic() + 300, scope, token)
            if len(self._cursors) > 1024:
                self._cursors.popitem(last=False)
        return cursor

    def browse(
        self,
        actor: Actor,
        connection: str,
        query: ObjectQuery,
        cursor: str | None,
        cancelled: Callable[[], bool],
    ) -> ObjectPage:
        scopes = self._matching(actor, connection, query)
        scope = (actor.tenant_id, actor.actor_id, connection, query, scopes)
        token = self._read_cursor(cursor, scope) if cursor is not None else None
        page = self.provider.fetch(connection, query, token, cancelled)
        if self._matching(actor, connection, query) != scopes:
            raise Forbidden("Discovery access changed; repeat the request")
        return ObjectPage(
            tuple(p for p in page.prefixes if p.startswith(query.prefix) and p != query.prefix),
            tuple(item for item in page.objects if item.key.startswith(query.prefix)),
            self._issue_cursor(scope, page.next_cursor) if page.next_cursor is not None else None,
        )


class NativeCatalog:
    def __init__(
        self, oracle: OracleDiscovery | None = None, s3: S3Discovery | None = None
    ) -> None:
        self.oracle, self.s3 = oracle, s3
