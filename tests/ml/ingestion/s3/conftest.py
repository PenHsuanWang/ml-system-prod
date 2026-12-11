import hashlib
import json
from dataclasses import replace

import pytest

from src.infrastructure.ingestion.adapters.s3.contract import (
    SERIALIZATION,
    ConnectionConfig,
    Template,
)
from tests.ml.ingestion.test_file_adapter import extraction

PAYLOAD = '{"sample":"é"}\n{"sample":2}'.encode()
CONTENT_DIGEST = hashlib.sha256(PAYLOAD).hexdigest()


def request_for(connection, template, **kwargs):
    return extraction(
        source_type="s3-object",
        config={
            "template_ref": template.reference,
            "template_digest": template.digest(connection),
            "serialization_version": SERIALIZATION,
        },
        **kwargs,
    )


@pytest.fixture
def connection(tmp_path):
    files = {}
    for field, value in (
        ("access_key_id_file", b"SYNTHETICACCESS"),
        ("secret_access_key_file", b"SYNTHETICSECRET"),
        ("session_token_file", b"SYNTHETICTOKEN"),
    ):
        path = tmp_path / field
        path.touch(mode=0o600)
        path.write_bytes(value)
        files[field] = path
    return ConnectionConfig(
        "lab",
        "https://127.0.0.1",
        "us-east-1",
        "path",
        "synthetic-reader",
        **files,
    )


@pytest.fixture
def template():
    return Template(
        "object",
        "lab",
        "sensor-objects",
        "sensor//é %?#/records.jsonl",
        "content",
        expected_sha256=CONTENT_DIGEST,
    )


def updated_source(request, **config):
    source = request.source
    return replace(
        source, configuration_json=json.dumps({**json.loads(source.configuration_json), **config})
    )
