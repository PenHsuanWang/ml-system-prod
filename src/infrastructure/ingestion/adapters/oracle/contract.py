"""Operator-approved Oracle destinations, projection and query generation."""

from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from pathlib import Path

from src.domain.ingestion.errors import SourceRejected
from src.domain.ingestion.models import identifier
from src.domain.ml import digest

SERIALIZATION = "oracle-jsonl-v1"
_OPERATORS = {"eq": "=", "ge": ">=", "lt": "<"}
_COLUMN_KINDS = {"integer", "number", "float", "text", "date", "timestamp", "timestamp-tz"}


def _sql_name(value: str) -> None:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,127}", value):
        raise SourceRejected("Invalid approved Oracle identifier")


def _host(value: str) -> bool:
    if not isinstance(value, str) or not 1 <= len(value) <= 253:
        return False
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return all(
            re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", part)
            for part in value.split(".")
        )
    return "%" not in value


def _approved_path(value: Path) -> bool:
    return (
        isinstance(value, Path)
        and value.is_absolute()
        and ".." not in value.parts
        and bool(value.name)
        and len(str(value)) <= 4096
        and not any(ord(char) < 32 or char == "\\" for char in str(value))
    )


@dataclass(frozen=True, slots=True, repr=False)
class ConnectionConfig:
    reference: str
    host: str
    port: int
    service: str
    username: str
    password_file: Path
    ca_file: Path | None = None
    connect_timeout_seconds: float = 5.0
    transport: str = "tcps"

    def __post_init__(self) -> None:
        identifier(self.reference)
        identifier(self.service)
        _sql_name(self.username)
        timeout = self.connect_timeout_seconds
        if (
            not _host(self.host)
            or type(self.port) is not int
            or not 1 <= self.port <= 65535
            or not _approved_path(self.password_file)
            or (self.ca_file is not None and not _approved_path(self.ca_file))
            or type(timeout) not in {int, float}
            or not 0 < timeout <= 60
            or not math.isfinite(timeout)
            or self.transport != "tcps"
        ):
            raise SourceRejected("Invalid approved Oracle connection")


@dataclass(frozen=True, slots=True)
class Column:
    name: str
    field: str
    kind: str

    def __post_init__(self) -> None:
        _sql_name(self.name)
        identifier(self.field)
        if not isinstance(self.kind, str) or self.kind not in _COLUMN_KINDS:
            raise SourceRejected("Unsupported Oracle column mapping")


@dataclass(frozen=True, slots=True, repr=False)
class Predicate:
    column: str
    operation: str
    value: str | int

    def __post_init__(self) -> None:
        _sql_name(self.column)
        if (
            not isinstance(self.operation, str)
            or self.operation not in _OPERATORS
            or not (
                (type(self.value) is str and len(self.value) <= 1024 and "\0" not in self.value)
                or (type(self.value) is int and self.value.bit_length() <= 63)
            )
        ):
            raise SourceRejected("Invalid approved Oracle predicate")


@dataclass(frozen=True, slots=True, repr=False)
class Template:
    reference: str
    connection_ref: str
    owner: str
    table: str
    columns: tuple[Column, ...]
    order_by: tuple[str, ...]
    scn: int | None
    predicates: tuple[Predicate, ...] = ()

    def __post_init__(self) -> None:
        identifier(self.reference)
        identifier(self.connection_ref)
        _sql_name(self.owner)
        _sql_name(self.table)
        if (
            type(self.columns) is not tuple
            or not 1 <= len(self.columns) <= 32
            or any(not isinstance(column, Column) for column in self.columns)
            or type(self.order_by) is not tuple
            or not self.order_by
            or type(self.predicates) is not tuple
            or len(self.predicates) > 16
            or (self.scn is not None and (type(self.scn) is not int or not 0 < self.scn < 2**64))
        ):
            raise SourceRejected("Invalid approved Oracle extraction template")
        for name in self.order_by:
            _sql_name(name)
        columns = {column.name: column.kind for column in self.columns}
        if (
            len(columns) != len(self.columns)
            or len({column.field for column in self.columns}) != len(self.columns)
            or len(set(self.order_by)) != len(self.order_by)
            or not set(self.order_by) <= columns.keys()
        ):
            raise SourceRejected("Invalid approved Oracle projection or ordering")
        for predicate in self.predicates:
            if not isinstance(predicate, Predicate) or not (
                (columns.get(predicate.column) == "text" and type(predicate.value) is str)
                or (columns.get(predicate.column) == "integer" and type(predicate.value) is int)
            ):
                raise SourceRejected("Oracle predicate does not match its approved column")

    def digest(self, connection: ConnectionConfig) -> str:
        return digest(
            {
                "template": self.reference,
                "connection": [
                    self.connection_ref,
                    connection.host,
                    connection.port,
                    connection.service,
                    connection.transport,
                    connection.username,
                ],
                "table": [self.owner, self.table],
                "columns": [(c.name, c.field, c.kind) for c in self.columns],
                "order": self.order_by,
                "consistency": "pinned-scn" if self.scn is not None else "current-statement",
                "scn": self.scn,
                "predicates": [(p.column, p.operation, p.value) for p in self.predicates],
                "serialization": SERIALIZATION,
            }
        )


def build_query(template: Template, max_records: int) -> tuple[str, dict[str, object]]:
    # Only validated identifiers enter the statement. There is no free-form SQL field.
    columns = ", ".join(f'"{column.name}"' for column in template.columns)
    ordering = ", ".join(f'"{name}"' for name in template.order_by)
    target = f'"{template.owner}"."{template.table}"'
    params: dict[str, object] = {"record_limit": max_records + 1}
    if template.scn is not None:
        target += " AS OF SCN :source_scn"
        params["source_scn"] = template.scn
    predicates = []
    for index, predicate in enumerate(template.predicates):
        name = f"filter_{index}"
        predicates.append(f'"{predicate.column}" {_OPERATORS[predicate.operation]} :{name}')
        params[name] = predicate.value
    where = " WHERE " + " AND ".join(predicates) if predicates else ""
    query = f"SELECT {columns} FROM {target}{where} ORDER BY {ordering}"
    return (
        f"SELECT {columns} FROM ({query}) WHERE ROWNUM <= :record_limit ORDER BY {ordering}",
        params,
    )
