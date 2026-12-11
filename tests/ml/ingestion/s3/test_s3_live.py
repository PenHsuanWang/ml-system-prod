"""Opt-in read-only qualification against a pre-enrolled synthetic object."""

from __future__ import annotations

import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path

import pytest

from src.domain.ingestion.errors import IngestionError
from src.domain.ingestion.models import sha256
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig, Template
from src.infrastructure.ingestion.adapters.s3.worker import S3ObjectClient
from src.infrastructure.ingestion.storage.raw_snapshot_writer import (
    LocalRawSnapshotStore,
    relative_file_fd,
)
from tests.ml.ingestion.s3.conftest import CONTENT_DIGEST, request_for
from tests.ml.ingestion.test_file_adapter import Control

_CONNECTION_REQUIRED = {
    "reference",
    "endpoint_url",
    "region",
    "addressing_style",
    "principal",
    "access_key_id_file",
    "secret_access_key_file",
}
_PATH_FIELDS = {"access_key_id_file", "secret_access_key_file", "session_token_file", "ca_file"}
_CONNECTION_OPTIONAL = {"session_token_file", "ca_file", "connect_timeout", "read_timeout"}
_TEMPLATE_REQUIRED = {"reference", "connection_ref", "bucket", "key", "revision_mode"}
_TEMPLATE_OPTIONAL = {"version_id", "expected_sha256"}


@dataclass(frozen=True, repr=False)
class LiveFixture:
    connection: ConnectionConfig
    template: Template
    content_sha256: str


def _unique_mapping(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _typed_fields(value, required, optional):
    if not isinstance(value, dict) or not required <= set(value) <= required | optional:
        raise ValueError
    return value


def parse_live_fixture(path: Path) -> LiveFixture:
    try:
        if not path.is_absolute():
            raise ValueError
        with relative_file_fd(path.parent, path.name) as fd:
            info = os.fstat(fd)
            if (
                info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) & 0o077
                or info.st_nlink != 1
            ):
                raise ValueError
            with os.fdopen(os.dup(fd), "rb") as stream:
                raw = stream.read(16385)
        if not 0 < len(raw) <= 16384 or len(raw) != info.st_size:
            raise ValueError
        keys = {"connection", "template", "content_sha256"}
        data = _typed_fields(json.loads(raw, object_pairs_hook=_unique_mapping), keys, set())
        settings = _typed_fields(data["connection"], _CONNECTION_REQUIRED, _CONNECTION_OPTIONAL)
        values = {}
        for key, value in settings.items():
            if key in _PATH_FIELDS and value is not None:
                if not isinstance(value, str):
                    raise ValueError
                value = Path(value)
            values[key] = value
        connection = ConnectionConfig(**values)
        template = Template(
            **_typed_fields(data["template"], _TEMPLATE_REQUIRED, _TEMPLATE_OPTIONAL)
        )
        content = sha256(data["content_sha256"])
        template.digest(connection)
        if template.expected_sha256 is not None and template.expected_sha256 != content:
            raise ValueError
        return LiveFixture(connection, template, content)
    except (ValueError, OSError, TypeError, IngestionError, RecursionError):
        raise ValueError("Invalid private S3 live test fixture") from None


@pytest.mark.parametrize("revision_mode", ["version", "content"])
def test_private_fixture_parses_optional_fields_offline(tmp_path, revision_mode):
    path = tmp_path / "fixture.json"
    path.touch(mode=0o600)
    secret_path = str(tmp_path / "synthetic-secret")
    config = {
        "connection": {
            "reference": "lab",
            "endpoint_url": "https://example.org",
            "region": "us-east-1",
            "addressing_style": "path",
            "principal": "test-reader",
            "access_key_id_file": secret_path,
            "secret_access_key_file": secret_path,
            "session_token_file": secret_path,
            "ca_file": secret_path,
            "connect_timeout": 2.5,
            "read_timeout": 3,
        },
        "template": {
            "reference": "example-object",
            "connection_ref": "lab",
            "bucket": "synthetic-bucket",
            "key": "/exact/file.jsonl",
            "revision_mode": revision_mode,
            "expected_sha256": CONTENT_DIGEST,
        },
        "content_sha256": CONTENT_DIGEST,
    }
    if revision_mode == "version":
        config["template"]["version_id"] = "optional/version+"
    path.write_text(json.dumps(config), encoding="utf-8")
    parsed = parse_live_fixture(path)
    assert parsed.connection.session_token_file == parsed.connection.ca_file == Path(secret_path)
    assert parsed.connection.connect_timeout == 2.5 and parsed.connection.read_timeout == 3
    assert parsed.template.version_id == config["template"].get("version_id")
    assert parsed.content_sha256 == parsed.template.expected_sha256 == CONTENT_DIGEST
    config["connection"]["read_timeout"] = "3"
    path.write_text(json.dumps(config), encoding="utf-8")
    with pytest.raises(ValueError, match="Invalid private S3 live test fixture"):
        parse_live_fixture(path)


def test_enrolled_live_object(tmp_path):
    path = os.environ.get("DIE_S3_LIVE_CONFIG")
    if not path:
        pytest.skip("DIE_S3_LIVE_CONFIG is not enrolled")
    pytest.importorskip("boto3")
    fixture = parse_live_fixture(Path(path))
    stager = LocalRawSnapshotStore(tmp_path / "raw")
    adapter = S3ObjectBatchAdapter(
        (fixture.connection,), (fixture.template,), S3ObjectClient(), stager
    )
    request = request_for(fixture.connection, fixture.template)
    staged = adapter.acquire(request, Control())
    try:
        assert staged.content_digest == fixture.content_sha256
        assert staged.source_revision.startswith(f"s3:{fixture.template.revision_mode}:")
        intent = stager.prepare(request, staged)
        snapshot = stager.publish(intent)
        assert stager.verify(snapshot) == snapshot
    finally:
        stager.discard(staged)
