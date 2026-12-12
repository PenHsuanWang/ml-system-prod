"""Bounded reloadable operator grants for each native discovery provider."""

from collections.abc import Callable, Mapping
from typing import Generic, TypeVar

from src.domain.catalog.native import ObjectScope, OracleScope, bucket_name, object_key, oracle_name
from src.domain.ingestion.errors import IngestionError
from src.domain.ingestion.models import identifier
from src.domain.ml import Actor, Forbidden, SchemaMismatch


def oracle_scope(value: dict[str, object]) -> OracleScope:
    if set(value) != {"owner", "table", "columns"}:
        raise ValueError
    owner, table, columns = value["owner"], value["table"], value["columns"]
    if (
        not isinstance(owner, str)
        or not isinstance(table, str)
        or (not isinstance(columns, list) or not 1 <= len(columns) <= 64)
    ):
        raise ValueError
    names = tuple(sorted(oracle_name(column) for column in columns))
    if len(names) != len(set(names)):
        raise ValueError
    return OracleScope(oracle_name(owner), oracle_name(table), names)


def object_scope(value: dict[str, object]) -> ObjectScope:
    if set(value) != {"bucket", "prefix", "operations"} or value["operations"] != ["list"]:
        raise ValueError
    bucket, prefix = value["bucket"], value["prefix"]
    if (
        not isinstance(bucket, str)
        or not isinstance(prefix, str)
        or (prefix and not prefix.endswith("/"))
    ):
        raise ValueError
    return ObjectScope(bucket_name(bucket), object_key(prefix, prefix=True))


Scope = TypeVar("Scope")


class FileDiscoveryPolicy(Generic[Scope]):
    def __init__(
        self,
        contract: str,
        connections: Mapping[str, object],
        load: Callable[[], dict[str, object]],
        parse: Callable[[dict[str, object]], Scope],
    ) -> None:
        self.contract, self.connections_by_ref, self.load, self.parse = (
            contract,
            frozenset(connections),
            load,
            parse,
        )
        self._grants()

    def _grants(self) -> list[tuple[str, str, frozenset[str], Scope]]:
        try:
            raw = self.load()
            items = raw.get("grants")
            if (
                set(raw) != {"contract", "grants"}
                or raw.get("contract") != self.contract
                or (not isinstance(items, list) or len(items) > 128)
            ):
                raise ValueError
            grants = []
            for item in items:
                if not isinstance(item, dict) or set(item) != {
                    "tenant_id",
                    "actor_ids",
                    "connection_ref",
                    "scope",
                }:
                    raise ValueError
                connection = identifier(item["connection_ref"])
                tenant = identifier(item["tenant_id"])
                actors, scope = item["actor_ids"], item["scope"]
                if (
                    connection not in self.connections_by_ref
                    or not isinstance(scope, dict)
                    or (not isinstance(actors, list) or not 1 <= len(actors) <= 256)
                ):
                    raise ValueError
                ids = frozenset(identifier(actor) for actor in actors)
                if len(ids) != len(actors):
                    raise ValueError
                grants.append((tenant, connection, ids, self.parse(scope)))
            return grants
        except (IngestionError, SchemaMismatch, ValueError):
            raise Forbidden("Discovery policy is unavailable") from None

    def connections(self, actor: Actor) -> list[str]:
        return sorted(
            {
                connection
                for tenant, connection, actors, _ in self._grants()
                if tenant == actor.tenant_id and actor.actor_id in actors
            }
        )

    def scopes(self, actor: Actor, connection: str) -> tuple[Scope, ...]:
        return tuple(
            scope
            for tenant, ref, actors, scope in self._grants()
            if tenant == actor.tenant_id and ref == connection and actor.actor_id in actors
        )
