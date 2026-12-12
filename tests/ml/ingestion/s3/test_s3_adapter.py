import builtins
import hashlib
import os
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from src.domain.ingestion.errors import (
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    ExtractionRecordLimitExceeded,
    IngestionCancelled,
    SnapshotInvalid,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.adapters.s3.client import (
    _check_target,
    _read_object,
    _sdk_client,
    _secret,
)
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from tests.ml.ingestion.s3.conftest import CONTENT_DIGEST, PAYLOAD, request_for, updated_source
from tests.ml.ingestion.test_file_adapter import Control


class MemoryClient:
    def __init__(self, chunks=tuple(bytes([value]) for value in PAYLOAD)):
        self.calls = []
        self.chunks = chunks

    def stream(self, connection, template, limits, control, deadline):
        self.calls.append((connection, template))
        yield from self.chunks


@pytest.mark.parametrize("reverse", [False, True])
def test_independent_templates_and_pure_validation(tmp_path, connection, template, reverse):
    second_connection = replace(
        connection,
        reference="lab-two",
        endpoint_url="https://other.example.org",
        principal="other-reader",
        access_key_id_file=tmp_path / "absent",
    )
    second_template = replace(
        template, reference="other", connection_ref=second_connection.reference
    )
    configs = (connection, second_connection)
    templates = (second_template, template)
    client = MemoryClient()
    store = LocalRawSnapshotStore(tmp_path / "snapshots")
    adapter = S3ObjectBatchAdapter(configs[::-1] if reverse else configs, templates, client, store)
    for expected, selected in zip(configs, templates[::-1], strict=True):
        request = request_for(expected, selected)
        adapter.validate_source(request.source)
        assert len(client.calls) == configs.index(expected)
        result = adapter.acquire(request, Control())
        assert client.calls[-1] == (expected, selected)
        assert result.content_digest == CONTENT_DIGEST
        store.discard(result)
    assert template.digest(connection) != second_template.digest(second_connection)


@pytest.mark.parametrize("case", ["connection", "duplicate-connection", "duplicate-template"])
def test_invalid_enrollments_rejected(tmp_path, connection, template, case):
    connections = (connection, connection) if case == "duplicate-connection" else (connection,)
    templates = (template, template) if case == "duplicate-template" else (template,)
    if case == "connection":
        templates = (replace(template, connection_ref="other"),)
    with pytest.raises(SourceRejected):
        S3ObjectBatchAdapter(
            connections, templates, MemoryClient(), LocalRawSnapshotStore(tmp_path)
        )


@pytest.mark.parametrize(
    "case",
    [
        "template",
        "digest",
        "adapter-type",
        "version",
        "schema",
        "format",
        "credentials",
        "url",
        "tenant",
        "budget",
    ],
)
def test_invalid_source_rejected_before_client(tmp_path, connection, template, case):
    client = MemoryClient()
    adapter = S3ObjectBatchAdapter(
        (connection,), (template,), client, LocalRawSnapshotStore(tmp_path)
    )
    request = request_for(connection, template)
    if case == "tenant":
        request = replace(request, execution=replace(request.execution, tenant_id="other"))
    elif case == "budget":
        request = replace(
            request, limits=replace(request.limits, max_bytes=request.limits.max_bytes + 1)
        )
    else:
        fields = {
            "adapter-type": {"adapter_type": "file"},
            "version": {"adapter_version": "2"},
            "schema": {"schema_version": "other"},
            "format": {"data_format": "csv"},
        }
        settings = {
            "template": {"template_ref": "unknown"},
            "digest": {"template_digest": "0" * 64},
            "credentials": {"access_key": "synthetic"},
            "url": {"endpoint_url": "https://example.org"},
        }
        source = (
            replace(request.source, **fields[case])
            if case in fields
            else updated_source(request, **settings[case])
        )
        request = replace(request, source=source)
    with pytest.raises(SourceRejected):
        adapter.acquire(request, Control())
    assert client.calls == []


@pytest.mark.parametrize(
    "invalid",
    [
        "http://host.example",
        "https://host.example/path",
        "https://user@host.example",
        "https://host.example?",
        "https://host.example#",
        "https://host.example:0",
        "https://host.example:65536",
        "https://host.example:",
        "https://bad-host. example",
        "https://host.example\\ignored",
        "https://[::1]bad",
    ],
)
def test_requires_well_formed_root_https(connection, invalid):
    # A URL parser may accept extra text after an IPv6 bracket. The approved
    # URL contract must reject that rather than normalizing it silently.
    with pytest.raises(SourceRejected):
        replace(connection, endpoint_url=invalid)


@pytest.mark.parametrize(
    "changes",
    [
        {"bucket": "Unsafe"},
        {"bucket": "a.b"},
        {"key": "safe/../different"},
        {"key": "safe/./different"},
        {"key": "bad\x00key"},
        {"key": "\ud800"},
        {"key": "é" * 513},
        {"revision_mode": "latest"},
        {"expected_sha256": None},
        {"revision_mode": "version", "version_id": "null"},
    ],
)
def test_rejects_unsupported_object_or_revision_inputs(template, changes):
    with pytest.raises(SourceRejected):
        replace(template, **changes)


def test_identity_digest_and_credential_rotation(tmp_path, connection, template):
    original = template.digest(connection)
    changes = (
        replace(connection, endpoint_url="https://new.example.org"),
        replace(connection, principal="replacement-reader"),
        replace(connection, region="us-west-2"),
        replace(connection, endpoint_url="https://lab.example.org", addressing_style="virtual"),
    )
    assert all(template.digest(changed) != original for changed in changes)
    templates = (
        replace(template, bucket="other-bucket"),
        replace(template, key="/another//object"),
        replace(template, revision_mode="version", version_id="x"),
        replace(template, expected_sha256="9" * 64),
    )
    assert all(changed.digest(connection) != original for changed in templates)
    assert templates[2].digest(connection) != replace(templates[2], version_id="y").digest(
        connection
    )
    connection.secret_access_key_file.write_bytes(b"ROTATED_SYNTHETIC")
    assert template.digest(connection) == original
    relocated = replace(connection, secret_access_key_file=tmp_path / "rotated-reader")
    assert template.digest(relocated) == original
    with pytest.raises(SourceRejected):
        template.digest(replace(connection, reference="another"))
    client = MemoryClient()
    adapter = S3ObjectBatchAdapter(
        (changes[1],), (template,), client, LocalRawSnapshotStore(tmp_path)
    )
    with pytest.raises(SourceRejected):
        adapter.validate_source(request_for(connection, template).source)
    assert client.calls == []
    assert (
        "SYNTHETIC"
        not in repr(connection) + request_for(connection, template).source.configuration_json
    )
    assert template.key not in repr(template)


@pytest.mark.parametrize("case", ["mode", "symlink", "hardlink", "fifo", "newline", "oversized"])
def test_credential_files_are_private_bounded_and_redacted(tmp_path, connection, case):
    path = connection.secret_access_key_file
    assert _secret(path) == "SYNTHETICSECRET"
    if case == "mode":
        path.chmod(0o644)
    elif case == "symlink":
        path.unlink()
        path.symlink_to(connection.access_key_id_file)
    elif case == "hardlink":
        os.link(path, tmp_path / "second")
    elif case == "fifo":
        path.unlink()
        os.mkfifo(path, mode=0o600)
    elif case == "newline":
        path.write_bytes(b"SYNTHETIC\nSECRET")
    else:
        path.write_bytes(b"x" * 16385)
    with pytest.raises(SourceRejected) as error:
        _secret(path)
    assert "SYNTHETIC" not in str(error.value)


@pytest.mark.parametrize("virtual", [False, True])
def test_final_request_requires_exact_origin_operation_and_object(connection, template, virtual):
    connection = replace(
        connection,
        endpoint_url="https://s3.example.org:9443",
        addressing_style="virtual" if virtual else "path",
    )
    template = replace(
        template, key="/slice//exact%file", revision_mode="version", version_id="opaque+/"
    )
    path = (
        "https://sensor-objects.s3.example.org:9443//slice//exact%25file"
        if virtual
        else "https://s3.example.org:9443/sensor-objects//slice//exact%25file"
    )
    url = path + "?versionId=opaque%2B%2F"
    _check_target(SimpleNamespace(method="GET", url=url), connection, template)
    for method, target in (
        ("PUT", url),
        ("GET", path),
        ("GET", url + "&list-type=2"),
        ("HEAD", url.replace("s3.example.org", "other.example.org")),
        ("HEAD", url.replace("9443", "443")),
        ("GET", url.replace("/slice//", "/slice/")),
    ):
        with pytest.raises(SourceRejected):
            _check_target(SimpleNamespace(method=method, url=target), connection, template)


@pytest.mark.parametrize(
    "data, limit_fields, error",
    [
        (PAYLOAD, {"max_bytes": len(PAYLOAD), "max_records": 2, "max_line_bytes": 18}, None),
        (PAYLOAD, {"max_bytes": len(PAYLOAD) - 1}, ExtractionByteLimitExceeded),
        (PAYLOAD, {"max_records": 1}, ExtractionRecordLimitExceeded),
        (PAYLOAD, {"max_line_bytes": 7}, SnapshotInvalid),
        (b"", {}, SnapshotInvalid),
        (b"\n", {}, SnapshotInvalid),
        (b"[]\n", {}, SnapshotInvalid),
        (b'{"x":NaN}\n', {}, SnapshotInvalid),
        (b'{"x":1,"x":2}', {}, SnapshotInvalid),
        (b"\x1f\x8bcompressed", {}, SnapshotInvalid),
    ],
)
def test_bounded_raw_jsonl_staging(tmp_path, connection, template, data, limit_fields, error):
    # One-byte chunks split both JSONL records and the UTF-8 codepoint.
    template = replace(template, expected_sha256=hashlib.sha256(data).hexdigest())
    stream = MemoryClient(tuple(bytes([value]) for value in data))
    store = LocalRawSnapshotStore(tmp_path)
    adapter = S3ObjectBatchAdapter((connection,), (template,), stream, store)
    request = request_for(connection, template, limits=ExtractionLimits(**limit_fields))
    if error is not None:
        with pytest.raises(error):
            adapter.acquire(request, Control())
        assert not list(tmp_path.rglob("data.jsonl"))
    else:
        staged = adapter.acquire(request, Control())
        assert (Path(staged.staging_ref) / "data.jsonl").read_bytes() == data
        assert staged.size_bytes == len(data) and staged.record_count == 2
        assert staged.content_digest == CONTENT_DIGEST


@pytest.mark.parametrize(
    "length, max_bytes, failure",
    [
        (4, 8, SourceChanged),
        (4, 4, ExtractionByteLimitExceeded),
        (9, 9, AcquisitionFailed),
        (8, 8, None),
    ],
)
def test_sdk_stream_read_size_length_and_cleanup(template, length, max_bytes, failure):
    class Body:
        chunks = iter((b"{}\n", b'{"o":', b""))
        closed = False

        def read(self, size):
            assert size == min(max_bytes, 6)
            return next(self.chunks)

        def close(self):
            self.closed = True

    body = Body()
    metadata = {"ContentLength": length, "ETag": '"opaque-3"'}
    client = SimpleNamespace(
        head_object=lambda **_: metadata,
        get_object=lambda **_: {**metadata, "Body": body},
    )
    chunks = _read_object(
        client,
        template,
        ExtractionLimits(max_bytes=max_bytes, max_line_bytes=6),
        time.monotonic() + 1,
    )
    if failure:
        with pytest.raises(failure):
            list(chunks)
    else:
        assert list(chunks) == [b"{}\n", b'{"o":']
    assert body.closed


def test_late_cancellation_discards_stage_and_preserves_original_error(
    tmp_path, connection, template
):
    request = request_for(connection, template)
    store = LocalRawSnapshotStore(tmp_path)

    class Cancel:
        cancelled = False

        def check(self):
            if self.cancelled:
                raise IngestionCancelled("Synthetic late cancellation")

    control = Cancel()

    class Stager:
        def stage(self, *args):
            staged = store.stage(*args)
            control.cancelled = True
            return staged

        def discard(self, staged):
            store.discard(staged)
            raise OSError("Secondary cleanup failure")

    adapter = S3ObjectBatchAdapter((connection,), (template,), MemoryClient(), Stager())
    with pytest.raises(IngestionCancelled, match="Synthetic late cancellation"):
        adapter.acquire(request, control)
    assert not list(tmp_path.rglob("data.jsonl"))
    assert not any((tmp_path / "published").iterdir())


def test_optional_sdk_import_is_lazy_and_rejects_only_s3(connection, template, monkeypatch):
    original = builtins.__import__

    def without_optional(name, *args, **kwargs):
        if name.startswith(("boto3", "botocore")):
            raise ModuleNotFoundError("Optional S3 SDK")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_optional)
    with pytest.raises(SourceRejected, match="Optional S3 SDK"):
        with _sdk_client(connection, template, time.monotonic() + 3):
            pytest.fail("S3 started without its optional SDK")
