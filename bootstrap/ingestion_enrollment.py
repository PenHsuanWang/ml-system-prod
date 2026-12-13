"""Load bounded private Oracle and S3 enrollment using their existing DTOs."""

import json
import os
import stat
from pathlib import Path
from typing import Any

from src.domain.ingestion.errors import IngestionError
from src.infrastructure.ingestion.adapters.oracle import contract as oracle
from src.infrastructure.ingestion.adapters.s3 import contract as s3
from src.infrastructure.ingestion.storage.raw_snapshot_writer import relative_file_fd

_LIMIT = 1024 * 1024


def _unique_keys(items: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(items)
    if len(result) != len(items):
        raise ValueError
    return result


def private_mapping(path: Path) -> dict[str, Any]:
    try:
        if not path.is_absolute():
            raise ValueError
        with relative_file_fd(path.parent, path.name) as fd:
            info = os.fstat(fd)
            if (
                info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) & 0o077
                or info.st_nlink != 1
                or not 0 < info.st_size <= _LIMIT
            ):
                raise ValueError
            with os.fdopen(os.dup(fd), "rb") as stream:
                content = stream.read(_LIMIT + 1)
        if len(content) != info.st_size:
            raise ValueError
        result = json.loads(content, object_pairs_hook=_unique_keys)
        if not isinstance(result, dict):
            raise ValueError
        return result
    except (IngestionError, OSError, ValueError, RecursionError):
        raise ValueError("Approved source enrollment or policy cannot be loaded") from None


def _enrollment(
    value: dict[str, Any], contract: str
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    if set(value) != {"contract", "connections", "templates"} or value["contract"] != contract:
        raise ValueError
    connections, templates = value["connections"], value["templates"]
    if (
        not isinstance(connections, dict)
        or not 1 <= len(connections) <= 128
        or not isinstance(templates, dict)
        or not 1 <= len(templates) <= 256
        or any(not isinstance(item, dict) for item in (*connections.values(), *templates.values()))
    ):
        raise ValueError
    return connections, templates


def _paths(values: dict[str, Any], *names: str) -> dict[str, Any]:
    result = dict(values)
    for name in names:
        value = values.get(name)
        if value is not None:
            if (
                not isinstance(value, str)
                or len(value) > 4096
                or any(ord(char) < 32 or char == "\\" for char in value)
            ):
                raise ValueError
            result[name] = Path(value)
    return result


def oracle_enrollment(
    path: Path,
) -> tuple[dict[str, oracle.ConnectionConfig], dict[str, oracle.Template]]:
    return parse_oracle_enrollment(private_mapping(path))


def parse_oracle_enrollment(
    raw: dict[str, Any],
) -> tuple[dict[str, oracle.ConnectionConfig], dict[str, oracle.Template]]:
    try:
        connections, templates = _enrollment(raw, "oracle-ingestion-enrollment-v1")
        approved_connections = {
            key: oracle.ConnectionConfig(reference=key, **_paths(value, "password_file", "ca_file"))
            for key, value in connections.items()
        }
        approved_templates = {}
        for key, value in templates.items():
            fields = dict(value)
            columns, order, predicates = (
                fields.pop("columns"),
                fields.pop("order_by"),
                fields.pop("predicates", []),
            )
            if (
                not isinstance(columns, list)
                or not 1 <= len(columns) <= 32
                or not isinstance(order, list)
                or not 1 <= len(order) <= 32
                or not isinstance(predicates, list)
                or len(predicates) > 16
            ):
                raise ValueError
            template = oracle.Template(
                reference=key,
                columns=tuple(oracle.Column(**column) for column in columns),
                order_by=tuple(order),
                predicates=tuple(oracle.Predicate(**predicate) for predicate in predicates),
                **fields,
            )
            if template.connection_ref not in approved_connections:
                raise ValueError
            approved_templates[key] = template
        return approved_connections, approved_templates
    except (IngestionError, TypeError, ValueError, KeyError):
        raise ValueError("Invalid approved Oracle enrollment") from None


def s3_enrollment(path: Path) -> tuple[dict[str, s3.ConnectionConfig], dict[str, s3.Template]]:
    return parse_s3_enrollment(private_mapping(path))


def parse_s3_enrollment(
    raw: dict[str, Any],
) -> tuple[dict[str, s3.ConnectionConfig], dict[str, s3.Template]]:
    try:
        connections, templates = _enrollment(raw, "s3-ingestion-enrollment-v1")
        approved_connections = {
            key: s3.ConnectionConfig(
                reference=key,
                **_paths(
                    value,
                    "access_key_id_file",
                    "secret_access_key_file",
                    "session_token_file",
                    "ca_file",
                ),
            )
            for key, value in connections.items()
        }
        approved_templates = {
            key: s3.Template(reference=key, **value) for key, value in templates.items()
        }
        if any(
            template.connection_ref not in approved_connections
            for template in approved_templates.values()
        ):
            raise ValueError
        return approved_connections, approved_templates
    except (IngestionError, TypeError, ValueError, KeyError):
        raise ValueError("Invalid approved S3 enrollment") from None
