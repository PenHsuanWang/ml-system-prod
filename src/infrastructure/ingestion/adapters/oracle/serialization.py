"""Deterministic scalar encoding for the existing raw JSON object contract."""

import json
import math
from datetime import date, datetime
from decimal import Decimal

from src.domain.ingestion.errors import SourceRejected
from src.infrastructure.ingestion.adapters.oracle.contract import Template


def _scalar(kind: str, value: object, maximum: int) -> str | int | float | None:
    if value is None:
        return None
    if kind == "text" and isinstance(value, str):
        if len(value) > maximum:
            raise SourceRejected("Oracle row exceeds its approved line limit")
        return value
    if kind in {"integer", "number"}:
        if type(value) is int and value.bit_length() <= 420:
            return value if kind == "integer" else str(value)
        if isinstance(value, Decimal) and value.is_finite():
            if kind == "number" and len(value.as_tuple().digits) <= 128:
                return str(value)
            if kind == "integer" and value.adjusted() < 126 and value == value.to_integral_value():
                return int(value)
    if kind == "float" and isinstance(value, float) and math.isfinite(value):
        return value
    if kind in {"date", "timestamp", "timestamp-tz"} and isinstance(value, datetime):
        has_offset = value.utcoffset() is not None
        if has_offset == (kind == "timestamp-tz"):
            return value.isoformat(timespec="microseconds")
    if kind == "date" and type(value) is date:
        return value.isoformat()
    raise SourceRejected("Oracle value does not match its approved scalar mapping")


def encode_row(template: Template, row: object, max_line_bytes: int) -> bytes:
    if not isinstance(row, (tuple, list)) or len(row) != len(template.columns):
        raise SourceRejected("Oracle row does not match its approved projection")
    # Encode fields individually so a wide row cannot build an oversized aggregate buffer.
    line = bytearray(b"{")
    for index, (column, value) in enumerate(zip(template.columns, row, strict=True)):
        scalar = _scalar(column.kind, value, max_line_bytes)
        try:
            key = json.dumps(column.field, ensure_ascii=False).encode("utf-8")
            payload = json.dumps(scalar, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (UnicodeError, ValueError):
            raise SourceRejected("Oracle value cannot be encoded as UTF-8 JSONL") from None
        if len(line) + bool(index) + len(key) + 1 + len(payload) + 2 > max_line_bytes:
            raise SourceRejected("Oracle row exceeds its approved line limit")
        if index:
            line.extend(b",")
        line.extend(key)
        line.extend(b":")
        line.extend(payload)
    line.extend(b"}\n")
    return bytes(line)
