"""Provider-native, bounded metadata identities."""

import re
from dataclasses import dataclass
from typing import ClassVar, Literal

from src.domain.catalog.models import MetadataItem, TableLookupStatus
from src.domain.ml import SchemaMismatch
from src.domain.pagination import MAX_COLLECTION_OFFSET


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
    kind: Literal["owners", "tables", "columns", "table_lookup", "table_search"]
    owner: str | None = None
    table: str | None = None
    limit: int = 25
    offset: int = 0
    prefix: str | None = None

    def __post_init__(self) -> None:
        expected = {
            "owners": (False, False, False),
            "tables": (True, False, False),
            "columns": (True, True, False),
            "table_lookup": (True, True, False),
            "table_search": (True, False, True),
        }
        if expected.get(self.kind) != (
            self.owner is not None,
            self.table is not None,
            self.prefix is not None,
        ):
            raise SchemaMismatch("Invalid Oracle metadata scope")
        for name in (self.owner, self.table, self.prefix):
            if name is not None:
                oracle_name(name)
        if (
            type(self.limit) is not int
            or not 1 <= self.limit <= 100
            or type(self.offset) is not int
            or not 0 <= self.offset <= MAX_COLLECTION_OFFSET
            or (self.kind == "table_lookup" and (self.limit != 1 or self.offset != 0))
        ):
            raise SchemaMismatch("Invalid Oracle metadata pagination")


@dataclass(frozen=True)
class OracleTableLookup:
    status: TableLookupStatus
    owner: str
    table: str
    item: MetadataItem | None
    version_discovery: Literal["unavailable"] = "unavailable"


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
class ObjectLookupQuery:
    bucket: str
    key: str
    limit: ClassVar[int] = 2

    def __post_init__(self) -> None:
        bucket_name(self.bucket)
        object_key(self.key)


@dataclass(frozen=True)
class ObjectSearchQuery:
    bucket: str
    prefix: str
    name_prefix: str
    limit: int = 25

    def __post_init__(self) -> None:
        ObjectQuery(self.bucket, self.prefix, self.limit)
        object_key(self.name_prefix)
        if "/" in self.name_prefix:
            raise SchemaMismatch("Object name prefix must be within one directory")
        object_key(self.prefix + self.name_prefix)


ObjectListingQuery = ObjectQuery | ObjectLookupQuery | ObjectSearchQuery


def listing_prefix(query: ObjectListingQuery) -> str:
    if isinstance(query, ObjectLookupQuery):
        return query.key
    if isinstance(query, ObjectSearchQuery):
        return query.prefix + query.name_prefix
    return query.prefix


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


@dataclass(frozen=True)
class ObjectLookup:
    status: TableLookupStatus
    bucket: str
    key: str
    item: ObjectMetadata | None
    version_discovery: Literal["unavailable"] = "unavailable"
