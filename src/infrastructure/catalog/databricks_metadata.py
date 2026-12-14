"""Bounded official SQL metadata queries with a separately configured identity."""

import inspect
import json
import logging
import math
import multiprocessing
import os
import queue
import threading
import time
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict
from multiprocessing.connection import Connection
from multiprocessing.process import BaseProcess
from typing import Any

from src.domain.catalog.models import (
    DiscoveryFailed,
    DiscoveryScope,
    DiscoveryTimeout,
    MetadataItem,
    MetadataQuery,
    metadata_name,
)
from src.domain.ingestion.errors import AcquisitionFailed
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import CapacityExceeded
from src.infrastructure.databricks.sql_runtime import (
    ConnectFactory,
    SQLConnection,
    connect_sql,
    error_kind,
    sql_kind,
    stop_process,
)
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig

logger = logging.getLogger(__name__)

MAX_BYTES = 256 * 1024
DEFAULT_DISCOVERY_TIMEOUT_SECONDS = 90.0
MAX_DISCOVERY_TIMEOUT_SECONDS = 120.0
DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS = 80.0
DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS = 80.0
DEFAULT_DISCOVERY_CAPACITY = 2
MAX_DISCOVERY_CAPACITY = 8
MetadataFetch = Callable[
    [ConnectionConfig, MetadataQuery, tuple[DiscoveryScope, ...]], tuple[MetadataItem, ...]
]


def _validate_budget_seconds(value: float, *, maximum: float) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or not 0 < value <= maximum
    ):
        raise ValueError("Invalid discovery execution budget")
    return float(value)


def derive_discovery_sql_timeout(provider_timeout: float) -> float:
    """Derive a bounded inner SQL budget strictly smaller than the outer provider deadline."""
    outer = _validate_budget_seconds(provider_timeout, maximum=MAX_DISCOVERY_TIMEOUT_SECONDS)
    margin = min(10.0, outer * 0.2)
    return min(DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS, outer - margin)


def connect_discovery_sql(config: ConnectionConfig, limits: ExtractionLimits) -> SQLConnection:
    """Connect with the discovery-specific socket timeout cap without affecting ingestion."""
    return connect_sql(
        config,
        limits,
        socket_timeout_cap=DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS,
    )


def build_metadata_query(
    query: MetadataQuery, scopes: tuple[DiscoveryScope, ...]
) -> tuple[str, dict[str, object]]:
    """Only fixed metadata relations/fields; every caller value is a bound parameter."""
    relations = {
        "catalogs": ("catalogs", "catalog_name", "catalog_name"),
        "schemas": ("schemata", "schema_name", "catalog_name,schema_name"),
        "tables": (
            "tables",
            "table_name,table_type,data_source_format",
            "table_catalog,table_schema,table_name",
        ),
        "columns": (
            "columns",
            "column_name,full_data_type,is_nullable",
            "table_catalog,table_schema,table_name",
        ),
    }
    table_verification = query.kind in {"table_lookup", "table_search"}
    relation, fields, path_fields = relations["tables" if table_verification else query.kind]
    order = fields if query.kind == "table_search" else fields.split(",")[0]
    if table_verification:
        fields += ",table_catalog,table_schema"
    names = path_fields.split(",")
    parameters: dict[str, object] = {"page_size": query.limit + 1, "page_offset": query.offset}
    where = []
    for i, part in enumerate(query.path):
        where.append(f"{names[i]} = :path_{i}")
        parameters[f"path_{i}"] = part
    if query.prefix is not None:
        where.append("startswith(table_name, :prefix)")
        parameters["prefix"] = query.prefix
    allowed = []
    for i, scope in enumerate(scopes):
        terms = []
        for j, part in enumerate(scope.table_scope[: len(names)]):
            key = f"scope_{i}_{j}"
            terms.append(f"{names[j]} = :{key}")
            parameters[key] = part
        if query.kind == "columns":
            keys = []
            for j, column in enumerate(scope.columns):
                key = f"column_{i}_{j}"
                parameters[key] = column
                keys.append(":" + key)
            terms.append("column_name IN (" + ",".join(keys) + ")")
        allowed.append("(" + " AND ".join(terms) + ")")
    if not allowed:
        raise DiscoveryFailed("Discovery access is unavailable")
    where.append("(" + " OR ".join(allowed) + ")")
    sql = (
        f"SELECT DISTINCT {fields} FROM system.information_schema.{relation} WHERE "
        + " AND ".join(where)
        + f" ORDER BY {order} LIMIT :page_size OFFSET :page_offset"
    )
    return sql, parameters


def _item(query: MetadataQuery, row: Any) -> MetadataItem:
    expected = 1 if query.kind in {"catalogs", "schemas"} else 3
    if query.kind in {"table_lookup", "table_search"}:
        expected = 5
    if not isinstance(row, (tuple, list)) or len(row) != expected:
        raise ValueError("Invalid metadata shape")
    if expected == 5 and tuple(row[3:]) != query.path[:2]:
        raise ValueError("Invalid table scope")
    name = metadata_name(row[0])
    if query.kind in {"tables", "table_lookup", "table_search"}:
        if not isinstance(row[1], str) or len(row[1]) > 128:
            raise ValueError("Invalid table metadata")
        if row[2] is not None and (not isinstance(row[2], str) or len(row[2]) > 128):
            raise ValueError("Invalid table format metadata")
        return MetadataItem(name, table_type=row[1], data_format=row[2])
    if query.kind == "columns":
        native, nullable = row[1:]
        if (
            not isinstance(native, str)
            or not 1 <= len(native) <= 4096
            or nullable not in {"YES", "NO"}
        ):
            raise ValueError("Invalid column metadata")
        kind = sql_kind(native)
        return MetadataItem(
            name,
            native_type=native,
            nullable=nullable == "YES",
            ingestion_type=kind,
            supported=kind is not None,
        )
    return MetadataItem(name)


def fetch_sql_metadata(
    config: ConnectionConfig,
    query: MetadataQuery,
    scopes: tuple[DiscoveryScope, ...],
    *,
    connect: ConnectFactory = connect_discovery_sql,
    timeout_seconds: float = DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
) -> tuple[MetadataItem, ...]:
    sql_budget = _validate_budget_seconds(
        timeout_seconds, maximum=DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS
    )
    sql, parameters = build_metadata_query(query, scopes)
    limits = ExtractionLimits(
        max_bytes=MAX_BYTES, max_records=query.limit + 1, timeout_seconds=sql_budget
    )
    connection = connect(config, limits)
    cursor = None
    try:
        cursor = connection.cursor(
            arraysize=query.limit + 1, buffer_size_bytes=MAX_BYTES, row_limit=query.limit + 1
        )
        cursor.execute(sql, parameters=parameters)
        rows = cursor.fetchmany(query.limit + 1)
        if len(rows) > query.limit + 1:
            raise ValueError("Metadata row budget exceeded")
        items = tuple(_item(query, list(row)) for row in rows)
        if len(json.dumps([asdict(i) for i in items]).encode()) > MAX_BYTES:
            raise ValueError("Metadata byte budget exceeded")
        return items
    finally:
        if cursor is not None:
            try:
                cursor.cancel()
            finally:
                try:
                    cursor.close()
                finally:
                    connection.close()
        else:
            connection.close()


def _accepts_timeout_seconds(fetch: MetadataFetch) -> bool:
    if fetch is fetch_sql_metadata:
        return True
    try:
        parameters = inspect.signature(fetch).parameters
    except (TypeError, ValueError):
        return False
    if "timeout_seconds" in parameters:
        return parameters["timeout_seconds"].kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        )
    return any(param.kind is inspect.Parameter.VAR_KEYWORD for param in parameters.values())


_DISCOVERY_TIMEOUT_ERROR_NAMES = frozenset(
    {"MaxRetryDurationError", "ReadTimeoutError", "ConnectTimeoutError", "TimeoutError"}
)


def discovery_error_kind(error: Exception) -> bytes:
    """Classify discovery child failures without altering shared Ingestion error semantics."""
    kind = error_kind(error)
    if kind != b"TRANSIENT":
        return kind
    cause = error.__cause__
    if (
        type(error).__name__ in _DISCOVERY_TIMEOUT_ERROR_NAMES
        or isinstance(cause, TimeoutError)
        or (cause is not None and type(cause).__name__ in _DISCOVERY_TIMEOUT_ERROR_NAMES)
    ):
        return b"TIMEOUT"
    return kind


def _metadata_child(
    sender: Connection,
    config: ConnectionConfig,
    query: MetadataQuery,
    scopes: tuple[DiscoveryScope, ...],
    fetch: MetadataFetch,
    sql_timeout: float,
) -> None:
    logging.disable(logging.CRITICAL)
    with open(os.devnull, "w") as quiet:
        os.dup2(quiet.fileno(), 1)
        os.dup2(quiet.fileno(), 2)
        try:
            if _accepts_timeout_seconds(fetch):
                values = fetch(config, query, scopes, timeout_seconds=sql_timeout)  # type: ignore[call-arg]
            else:
                values = fetch(config, query, scopes)
            if len(values) > query.limit + 1:
                raise ValueError
            data = json.dumps([asdict(i) for i in values], allow_nan=False).encode()
            if len(data) > MAX_BYTES:
                raise ValueError
            sender.send_bytes(b"D" + data)
        except Exception as error:
            with suppress(BrokenPipeError, EOFError, OSError):
                sender.send_bytes(b"E" + discovery_error_kind(error))
        finally:
            sender.close()


class DatabricksMetadataProvider:
    def __init__(
        self,
        connections: dict[str, ConnectionConfig],
        *,
        timeout: float = DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
        sql_timeout: float | None = None,
        capacity: int = DEFAULT_DISCOVERY_CAPACITY,
        fetch: MetadataFetch = fetch_sql_metadata,
    ) -> None:
        validated_timeout = _validate_budget_seconds(timeout, maximum=MAX_DISCOVERY_TIMEOUT_SECONDS)
        if type(capacity) is not int or not 1 <= capacity <= MAX_DISCOVERY_CAPACITY:
            raise ValueError("Invalid discovery execution budget")
        if sql_timeout is None:
            validated_sql_timeout = derive_discovery_sql_timeout(validated_timeout)
        else:
            validated_sql_timeout = _validate_budget_seconds(
                sql_timeout, maximum=DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS
            )
            if validated_sql_timeout >= validated_timeout:
                raise ValueError("Invalid discovery execution budget")
        self.connections = dict(connections)
        self.timeout = validated_timeout
        self.sql_timeout = validated_sql_timeout
        self.fetcher = fetch
        self.capacity = threading.BoundedSemaphore(capacity)

    def _log_outcome(
        self,
        *,
        level: int,
        event: str,
        query: MetadataQuery,
        started_at: float,
        outcome: str,
        error_code: str | None = None,
        stop_confirmed: bool | None = None,
    ) -> None:
        extra: dict[str, object] = {
            "event": event,
            "dependency": "databricks-catalog",
            "phase": query.kind,
            "catalog_timeout_seconds": self.timeout,
            "elapsed_ms": max(0, int((time.monotonic() - started_at) * 1000)),
            "outcome": outcome,
        }
        if error_code is not None:
            extra["error_code"] = error_code
        if stop_confirmed is not None:
            extra["stop_confirmed"] = stop_confirmed
        logger.log(level, "Catalog discovery %s", outcome, extra=extra)

    def fetch(
        self, connection_ref: str, query: MetadataQuery, scopes: tuple[DiscoveryScope, ...]
    ) -> tuple[MetadataItem, ...]:
        started_at = time.monotonic()
        config = self.connections.get(connection_ref)
        if config is None:
            self._log_outcome(
                level=logging.WARNING,
                event="catalog.discovery.rejected",
                query=query,
                started_at=started_at,
                outcome="connection_unavailable",
                error_code="CATALOG_UNAVAILABLE",
            )
            raise DiscoveryFailed("Discovery connection is unavailable")
        if not self.capacity.acquire(blocking=False):
            self._log_outcome(
                level=logging.WARNING,
                event="catalog.discovery.rejected",
                query=query,
                started_at=started_at,
                outcome="capacity_exceeded",
                error_code="CAPACITY_EXCEEDED",
            )
            raise CapacityExceeded("Discovery capacity is occupied")
        receiver: Connection | None = None
        sender: Connection | None = None
        process: BaseProcess | None = None
        reader: threading.Thread | None = None
        started = False
        reading = False
        outcome = "failed"
        error_code: str | None = "CATALOG_UNAVAILABLE"
        deadline = started_at + self.timeout
        try:
            try:
                context = multiprocessing.get_context("spawn")
                receiver, sender = context.Pipe(duplex=False)
                process = context.Process(
                    target=_metadata_child,
                    args=(sender, config, query, scopes, self.fetcher, self.sql_timeout),
                )
                messages: queue.Queue[bytes | None] = queue.Queue(maxsize=1)

                def receive() -> None:
                    assert receiver is not None
                    try:
                        messages.put(receiver.recv_bytes(MAX_BYTES + 1))
                    except (OSError, EOFError):
                        messages.put(None)

                reader = threading.Thread(target=receive, daemon=True)
                process.start()
                started = True
                sender.close()
                sender = None
                reader.start()
                reading = True
            except (OSError, RuntimeError, ValueError):
                outcome, error_code = "failed", "CATALOG_UNAVAILABLE"
                raise DiscoveryFailed("Metadata request failed") from None
            try:
                data = messages.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                outcome, error_code = "timeout", "CATALOG_TIMEOUT"
                raise DiscoveryTimeout("Metadata request exceeded its deadline") from None
            if data is None or not data.startswith(b"D"):
                if data == b"ETIMEOUT":
                    outcome, error_code = "timeout", "CATALOG_TIMEOUT"
                    raise DiscoveryTimeout("Metadata request exceeded its deadline")
                outcome, error_code = "failed", "CATALOG_UNAVAILABLE"
                raise DiscoveryFailed("Metadata request failed")
            try:
                values = json.loads(data[1:])
                if not isinstance(values, list) or len(values) > query.limit + 1:
                    raise ValueError
                result = tuple(MetadataItem(**value) for value in values)
                outcome, error_code = "succeeded", None
                return result
            except (ValueError, TypeError):
                outcome, error_code = "invalid_response", "CATALOG_UNAVAILABLE"
                raise DiscoveryFailed("Metadata response is invalid") from None
        finally:
            # Keep the slot until any started physical child AND pipe reader have stopped,
            # and all initialized pipe endpoints have been closed cleanly.
            process_stopped = True
            pipes_closed = True
            try:
                if started and process is not None:
                    try:
                        stop_process(process)
                    except AcquisitionFailed:
                        process_stopped = False
                elif process is not None:
                    with suppress(ValueError, OSError):
                        process.close()
            finally:
                for endpoint in (sender, receiver):
                    if endpoint is not None:
                        try:
                            endpoint.close()
                        except OSError:
                            pipes_closed = False
                if reading and reader is not None:
                    reader.join(timeout=1)
            reader_stopped = not (reading and reader is not None and reader.is_alive())
            stop_confirmed = process_stopped and reader_stopped and pipes_closed
            self._log_outcome(
                level=logging.INFO
                if outcome == "succeeded" and stop_confirmed
                else logging.WARNING,
                event=(
                    "catalog.discovery.completed"
                    if outcome == "succeeded" and stop_confirmed
                    else "catalog.discovery.failed"
                ),
                query=query,
                started_at=started_at,
                outcome=outcome if stop_confirmed else "cleanup_incomplete",
                error_code=error_code if stop_confirmed else "CATALOG_UNAVAILABLE",
                stop_confirmed=stop_confirmed,
            )
            if not stop_confirmed:
                raise DiscoveryFailed("Metadata cleanup is incomplete")
            self.capacity.release()
