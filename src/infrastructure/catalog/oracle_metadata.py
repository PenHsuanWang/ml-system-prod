"""Read only approved Oracle dictionary views through a dedicated Thin connection."""

import ssl
from collections.abc import Callable, Mapping
from contextlib import closing
from dataclasses import asdict
from functools import partial
from typing import Any

from src.domain.catalog.models import DiscoveryFailed, MetadataItem
from src.domain.catalog.native import OracleQuery, OracleScope, oracle_name
from src.infrastructure.catalog.native_runtime import NativeRuntime, read_credential, remaining
from src.infrastructure.ingestion.adapters.oracle.contract import ConnectionConfig
from src.infrastructure.ingestion.storage.raw_snapshot_writer import relative_file_fd


def metadata_statement(
    query: OracleQuery,
    scopes: tuple[OracleScope, ...],
) -> tuple[str, dict[str, str | int]]:
    if not scopes:
        raise DiscoveryFailed("Oracle metadata scope is empty")
    view, projection, ordering = {
        "owners": ("ALL_TABLES", "OWNER", "OWNER"),
        "tables": ("ALL_TABLES", "TABLE_NAME", "TABLE_NAME"),
        "table_lookup": ("ALL_TABLES", "OWNER, TABLE_NAME", "OWNER, TABLE_NAME"),
        "table_search": ("ALL_TABLES", "OWNER, TABLE_NAME", "OWNER, TABLE_NAME"),
        "columns": ("ALL_TAB_COLUMNS", "COLUMN_NAME, DATA_TYPE, NULLABLE", "COLUMN_NAME"),
    }[query.kind]
    values: dict[str, str | int] = {"skip": query.offset, "take": query.limit + 1}
    predicates = []
    if query.owner is not None:
        predicates.append("OWNER = :selected_owner")
        values["selected_owner"] = query.owner
    if query.table is not None:
        predicates.append("TABLE_NAME = :selected_table")
        values["selected_table"] = query.table
    if query.prefix is not None:
        predicates.append("INSTR(TABLE_NAME, :prefix) = 1")
        values["prefix"] = query.prefix
    allowed = []
    for index, scope in enumerate(scopes):
        owner, table = f"owner_{index}", f"table_{index}"
        values[owner], values[table] = scope.owner, scope.table
        rule = f"OWNER = :{owner} AND TABLE_NAME = :{table}"
        if query.kind == "columns":
            columns = {f"col_{index}_{i}": name for i, name in enumerate(scope.columns)}
            values.update(columns)
            rule += " AND COLUMN_NAME IN (" + ", ".join(f":{key}" for key in columns) + ")"
        allowed.append(f"({rule})")
    predicates.append("(" + " OR ".join(allowed) + ")")
    sql = (
        f"SELECT DISTINCT {projection} FROM {view} WHERE "
        + " AND ".join(predicates)
        + f" ORDER BY {ordering} OFFSET :skip ROWS FETCH NEXT :take ROWS ONLY"
    )
    return sql, values


def _column(row: tuple[Any, ...]) -> MetadataItem:
    name, native, nullable = row
    if not isinstance(native, str) or not 1 <= len(native) <= 128 or nullable not in ("Y", "N"):
        raise ValueError
    supported = {
        "NUMBER": "number",
        "BINARY_FLOAT": "float",
        "BINARY_DOUBLE": "float",
        "VARCHAR2": "text",
        "NVARCHAR2": "text",
        "CHAR": "text",
        "NCHAR": "text",
        "DATE": "date",
    }
    kind = supported.get(native)
    # The pinned driver can discard timezone offsets. The acquisition
    # serializer rejects those values, so only plain TIMESTAMP is supported.
    if native.startswith("TIMESTAMP") and "TIME ZONE" not in native:
        kind = "timestamp"
    return MetadataItem(
        oracle_name(name),
        native_type=native,
        nullable=nullable == "Y",
        ingestion_type=kind,
        supported=kind is not None,
    )


def _metadata_item(query: OracleQuery, row: tuple[Any, ...]) -> MetadataItem:
    if query.kind == "columns":
        return _column(row)
    if query.kind in {"table_lookup", "table_search"}:
        owner, table = row
        if owner != query.owner:
            raise ValueError("Invalid Oracle metadata owner")
        # Keep every raw row for ambiguity checks and bounded page progress.
        return MetadataItem(oracle_name(table))
    return MetadataItem(oracle_name(row[0]))


def fetch_metadata(
    config: ConnectionConfig,
    query: OracleQuery,
    scopes: tuple[OracleScope, ...],
    deadline: float,
) -> dict[str, Any]:
    import oracledb  # type: ignore[import-not-found,import-untyped,unused-ignore]

    if not oracledb.is_thin_mode():
        raise DiscoveryFailed("Oracle discovery requires Thin mode")
    ca = None
    if config.ca_file is not None:
        with relative_file_fd(config.ca_file.parent, config.ca_file.name) as fd:
            import os

            with os.fdopen(os.dup(fd), "rb") as handle:
                ca = handle.read(1024 * 1024 + 1).decode("ascii")
        if not ca or len(ca) > 1024 * 1024:
            raise ValueError
    params = oracledb.ConnectParams(
        host=config.host,
        port=config.port,
        service_name=config.service,
        protocol="tcps",
        tcp_connect_timeout=min(config.connect_timeout_seconds, remaining(deadline)),
        ssl_server_dn_match=True,
        ssl_context=ssl.create_default_context(cadata=ca),
        retry_count=0,
    )
    with (
        closing(
            oracledb.connect(
                user=config.username, password=read_credential(config.password_file), params=params
            )
        ) as connection,
        closing(connection.cursor()) as cursor,
    ):
        connection.call_timeout = max(1, int(remaining(deadline) * 1000))
        cursor.arraysize = query.limit + 1
        cursor.prefetchrows = query.limit + 1
        sql, values = metadata_statement(query, scopes)
        cursor.execute(sql, values)
        connection.call_timeout = max(1, int(remaining(deadline) * 1000))
        rows = cursor.fetchmany(query.limit + 1)
        if len(rows) > query.limit + 1:
            raise ValueError
        items = [asdict(_metadata_item(query, row)) for row in rows]
    return {"items": items}


class OracleMetadataProvider:
    def __init__(self, connections: Mapping[str, ConnectionConfig], runtime: NativeRuntime) -> None:
        self.connections, self.runtime = dict(connections), runtime

    def fetch(
        self,
        connection: str,
        query: OracleQuery,
        scopes: tuple[OracleScope, ...],
        cancelled: Callable[[], bool],
    ) -> tuple[MetadataItem, ...]:
        output = self.runtime.run(
            partial(fetch_metadata, self.connections[connection], query, scopes), cancelled
        )
        return tuple(MetadataItem(**item) for item in output["items"])
