"""Immutable operator enrollment for one exact S3 object."""

from __future__ import annotations

import ipaddress
import math
import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from src.domain.ingestion.errors import IngestionError, SourceRejected
from src.domain.ingestion.models import identifier, sha256
from src.domain.ml import digest

SERIALIZATION = "s3-jsonl-v1"
_DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


def _endpoint(value: str, style: str) -> str:
    if (
        not isinstance(value, str)
        or not 0 < len(value) <= 512
        or any(not 33 <= ord(char) <= 126 or char in "?#\\%" for char in value)
    ):
        raise SourceRejected("Invalid approved S3 HTTPS endpoint")
    try:
        parts = urlsplit(value)
        host, port = parts.hostname, parts.port
        if (
            parts.scheme != "https"
            or not host
            or parts.username is not None
            or parts.path not in ("", "/")
            or port == 0
            or parts.netloc.endswith(":")
            or not (_is_ip(host) or all(_DNS_LABEL.fullmatch(label) for label in host.split(".")))
            or (style == "virtual" and _is_ip(host))
        ):
            raise ValueError
        authority = f"[{host}]" if ":" in host else host
        if parts.netloc.lower() != authority + (f":{port}" if port is not None else ""):
            raise ValueError
        return f"https://{authority}" + (f":{port}" if port not in (None, 443) else "")
    except (ValueError, UnicodeError):
        raise SourceRejected("Invalid approved S3 HTTPS endpoint") from None


def _opaque(value: str | None) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return 0 < len(value.encode("utf-8")) <= 1024 and all(
            ord(char) >= 32 and ord(char) != 127 for char in value
        )
    except UnicodeError:
        return False


@dataclass(frozen=True, repr=False)
class ConnectionConfig:
    reference: str
    endpoint_url: str
    region: str
    addressing_style: str
    principal: str
    access_key_id_file: Path
    secret_access_key_file: Path
    session_token_file: Path | None = None
    ca_file: Path | None = None
    connect_timeout: float = 5.0
    read_timeout: float = 10.0

    def __post_init__(self) -> None:
        try:
            identifier(self.reference)
            identifier(self.principal)
            if (
                not isinstance(self.region, str)
                or not _DNS_LABEL.fullmatch(self.region)
                or self.addressing_style not in ("path", "virtual")
            ):
                raise ValueError
            object.__setattr__(
                self, "endpoint_url", _endpoint(self.endpoint_url, self.addressing_style)
            )
            paths = [self.access_key_id_file, self.secret_access_key_file]
            paths.extend(
                path for path in (self.session_token_file, self.ca_file) if path is not None
            )
            if any(
                not isinstance(path, Path)
                or not path.is_absolute()
                or not path.name
                or ".." in path.parts
                for path in paths
            ):
                raise ValueError
            if any(
                type(value) not in (int, float) or not 0 < value <= 300 or not math.isfinite(value)
                for value in (self.connect_timeout, self.read_timeout)
            ):
                raise ValueError
        except (ValueError, IngestionError):
            raise SourceRejected("Invalid approved S3 connection configuration") from None


@dataclass(frozen=True, repr=False)
class Template:
    reference: str
    connection_ref: str
    bucket: str
    key: str
    revision_mode: str
    version_id: str | None = None
    expected_sha256: str | None = None

    def __post_init__(self) -> None:
        try:
            identifier(self.reference)
            identifier(self.connection_ref)
            if (
                not isinstance(self.bucket, str)
                or not 3 <= len(self.bucket) <= 63
                or not _DNS_LABEL.fullmatch(self.bucket)
                or not _opaque(self.key)
                or any(part in (".", "..") for part in self.key.split("/"))
            ):
                raise ValueError
            if self.revision_mode == "version":
                if not _opaque(self.version_id) or self.version_id == "null":
                    raise ValueError
            elif self.revision_mode == "content":
                if self.version_id is not None or self.expected_sha256 is None:
                    raise ValueError
            else:
                raise ValueError
            if self.expected_sha256 is not None:
                sha256(self.expected_sha256)
        except (ValueError, IngestionError):
            raise SourceRejected("Invalid approved S3 object template") from None

    def digest(self, connection: ConnectionConfig) -> str:
        if connection.reference != self.connection_ref:
            raise SourceRejected("Incorrect approved S3 connection for template")
        return digest(
            {
                "template_ref": self.reference,
                "connection_ref": connection.reference,
                "endpoint": connection.endpoint_url,
                "region": connection.region,
                "addressing_style": connection.addressing_style,
                "principal": connection.principal,
                "bucket": self.bucket,
                "key": self.key,
                "revision_mode": self.revision_mode,
                "version_id": self.version_id,
                "expected_sha256": self.expected_sha256,
                "serialization_version": SERIALIZATION,
            }
        )
