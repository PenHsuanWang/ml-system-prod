"""Provider-native, bounded metadata identities."""

import re
from dataclasses import dataclass
from typing import Literal

from src.domain.ml import SchemaMismatch


def oracle_name(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,127}", value):
        raise SchemaMismatch("Invalid Oracle metadata identifier")
    return value


def bucket_name(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", value):
        raise SchemaMismatch("Invalid approved bucket name")
    return value


def object_key(value: str, *, prefix: bool = False) -> str:
    try:
        if (
            not isinstance(value, str)
            or not prefix
            and not value
            or len(value.encode("utf-8")) > 1024
            or any(ord(c) < 32 or ord(c) == 127 for c in value)
        ):
            raise ValueError
    except (ValueError, UnicodeError):
        raise SchemaMismatch("Invalid object metadata key") from None
    return value


@dataclass(frozen=True, order=True)
class OracleScope:
    owner: str
    table: str
    columns: tuple[str, ...]


@dataclass(frozen=True)
class OracleQuery:
    kind: Literal["owners", "tables", "columns"]
    owner: str | None = None
    table: str | None = None
    limit: int = 25
    offset: int = 0

    def __post_init__(self) -> None:
        expected = {"owners": (False, False), "tables": (True, False), "columns": (True, True)}
        if expected.get(self.kind) != (self.owner is not None, self.table is not None):
            raise SchemaMismatch("Invalid Oracle metadata scope")
        for name in (self.owner, self.table):
            if name is not None:
                oracle_name(name)
        if (
            type(self.limit) is not int
            or not 1 <= self.limit <= 100
            or (type(self.offset) is not int or not 0 <= self.offset <= 1_000_000)
        ):
            raise SchemaMismatch("Invalid Oracle metadata pagination")


@dataclass(frozen=True, order=True)
class ObjectScope:
    bucket: str
    prefix: str


@dataclass(frozen=True)
class ObjectQuery:
    bucket: str
    prefix: str
    limit: int = 25

    def __post_init__(self) -> None:
        bucket_name(self.bucket)
        object_key(self.prefix, prefix=True)
        if self.prefix and not self.prefix.endswith("/"):
            raise SchemaMismatch("Object metadata prefix must end in slash")
        if type(self.limit) is not int or not 1 <= self.limit <= 100:
            raise SchemaMismatch("Invalid object metadata page size")


@dataclass(frozen=True)
class ObjectMetadata:
    key: str
    size: int
    last_modified: str | None
    etag: str | None


@dataclass(frozen=True)
class ObjectPage:
    prefixes: tuple[str, ...]
    objects: tuple[ObjectMetadata, ...]
    next_cursor: str | None
    version_discovery: Literal["unavailable"] = "unavailable"
