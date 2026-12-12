"""Wire-level assertions with the optional SDK, an HTTPS fixture and synthetic data."""

import ipaddress
import multiprocessing
import select
import socket
import ssl
import threading
import time
from contextlib import contextmanager, suppress
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    IngestionCancelled,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.adapters.s3.worker import S3ObjectClient
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from tests.ml.ingestion.s3.conftest import CONTENT_DIGEST, PAYLOAD, request_for
from tests.ml.ingestion.test_file_adapter import Control

PAYLOAD_LENGTH = len(PAYLOAD)
TAG = '"opaque-multipart-3"'
VERSION = "opaque+%/= revision:1"


@pytest.fixture(scope="module")
def tls_material(tmp_path_factory):
    pytest.importorskip("boto3")
    directory = tmp_path_factory.mktemp("s3-tls")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "synthetic S3 fixture")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    certificate = directory / "fixture.pem"
    certificate.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    private_key = directory / "fixture.key"
    private_key.touch(mode=0o600)
    private_key.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return certificate, private_key


class Fixture:
    def __init__(self, respond):
        self.respond = respond
        self.requests = []
        self.entered = threading.Event()
        self.release = threading.Event()
        self.headers = {}
        self.sent_chunks = 0


@contextmanager
def listen(tls_material, respond):
    state = Fixture(respond)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def handle_object(self):
            # Keep only approved synthetic request assertions, never raw signed headers.
            authorization = self.headers.get("Authorization", "")
            state.requests.append((self.command, self.path, self.headers.get("If-Match")))
            state.headers = {
                "approved_key": "Credential=SYNTHETICACCESS/" in authorization,
                "approved_token": self.headers.get("X-Amz-Security-Token") == "SYNTHETICTOKEN",
            }
            with suppress(OSError):
                state.respond(self, state)

        do_HEAD = do_GET = handle_object

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(*tls_material)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, args=(0.05,))
        thread.start()
        try:
            yield f"https://127.0.0.1:{server.server_port}", state
        finally:
            state.release.set()
            server.shutdown()
            thread.join()


def respond(handler, status=200, *, length=PAYLOAD_LENGTH, body=PAYLOAD, **headers):
    handler.send_response(status)
    handler.send_header("Content-Length", str(length))
    for key, val in headers.items():
        handler.send_header(key.replace("_", "-"), val)
    handler.end_headers()
    if handler.command == "GET" and body:
        handler.wfile.write(body)
        handler.wfile.flush()


def acquire(connection, template, path, control=None, limits=None):
    store = LocalRawSnapshotStore(path)
    adapter = S3ObjectBatchAdapter((connection,), (template,), S3ObjectClient(), store)
    return adapter.acquire(request_for(connection, template, limits=limits), control or Control())


@pytest.mark.parametrize("mode", ["content", "version"])
def test_real_sdk_exact_signed_requests_and_complete_stream(
    tls_material, connection, template, tmp_path, monkeypatch, mode
):
    # All ambient credentials point elsewhere, including a deliberately unusable proxy.
    ambient = tmp_path / "ambient-aws"
    ambient.write_text("[default]\naws_access_key_id=AMBIENT\naws_secret_access_key=AMBIENT\n")
    for key, value in {
        "AWS_ACCESS_KEY_ID": "AMBIENT",
        "AWS_SECRET_ACCESS_KEY": "AMBIENT",
        "AWS_SESSION_TOKEN": "AMBIENT",
        "AWS_PROFILE": "invalid",
        "AWS_SHARED_CREDENTIALS_FILE": str(ambient),
        "AWS_CONFIG_FILE": str(ambient),
        "HTTPS_PROXY": "http://127.0.0.1:1",
        "AWS_CA_BUNDLE": str(ambient),
    }.items():
        monkeypatch.setenv(key, value)
    if mode == "version":
        template = replace(template, revision_mode=mode, version_id=VERSION)

    def versioned_fixture(handler, _):
        version = parse_qs(urlsplit(handler.path).query).get("versionId", [])
        if mode == "version" and version != [VERSION]:
            respond(handler, x_amz_version_id="different-latest")
        else:
            metadata = {"x_amz_version_id": VERSION} if mode == "version" else {}
            respond(handler, ETag=TAG, **metadata)

    with listen(tls_material, versioned_fixture) as (url, state):
        approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        result = acquire(
            approved,
            template,
            tmp_path / "snapshots",
            limits=ExtractionLimits(
                max_bytes=len(PAYLOAD), max_records=2, max_line_bytes=18, timeout_seconds=5
            ),
        )
        assert [row[0] for row in state.requests] == ["HEAD", "GET"]
        for method, path, tag in state.requests:
            parsed = urlsplit(path)
            assert parsed.path == "/" + template.bucket + "/" + quote(template.key, safe="/")
            assert parse_qs(parsed.query) == ({"versionId": [VERSION]} if mode == "version" else {})
            assert tag == (TAG if method == "GET" and mode == "content" else None)
        assert state.headers == {"approved_key": True, "approved_token": True}
    assert (
        result.source_revision.startswith(f"s3:{mode}:")
        and len(result.source_revision.rsplit(":", 1)[1]) == 64
    )
    assert VERSION not in result.source_revision
    assert result.content_digest == CONTENT_DIGEST
    assert result.record_count == 2 and result.size_bytes == len(PAYLOAD)
    assert (Path(result.staging_ref) / "data.jsonl").read_bytes() == PAYLOAD


@pytest.mark.parametrize(
    "mode, case, error, calls",
    [
        ("version", "wrong-version", SourceChanged, ["HEAD"]),
        ("version", "no-version", SourceChanged, ["HEAD"]),
        ("version", "wrong-get-version", SourceChanged, ["HEAD", "GET"]),
        ("version", "version-hash", SourceChanged, ["HEAD", "GET"]),
        ("version", "gone", SourceChanged, ["HEAD", "GET"]),
        ("content", "precondition", SourceChanged, ["HEAD", "GET"]),
        ("content", "truncated", AcquisitionFailed, ["HEAD", "GET"]),
        ("content", "large", ExtractionByteLimitExceeded, ["HEAD"]),
        ("content", "throttle", AcquisitionFailed, ["HEAD", "GET"]),
        ("content", "access-denied", SourceRejected, ["HEAD", "GET"]),
        ("content", "invalid-key", SourceRejected, ["HEAD", "GET"]),
        ("content", "encoding", SourceRejected, ["HEAD"]),
        ("content", "hash", SourceChanged, ["HEAD", "GET"]),
    ],
)
def test_real_sdk_rejects_invalid_evidence(
    tls_material, connection, template, tmp_path, mode, case, error, calls
):
    if mode == "version":
        template = replace(template, revision_mode=mode, version_id=VERSION)

    def respond_invalid(handler, _):
        metadata = {"x_amz_version_id": VERSION} if mode == "version" else {}
        if handler.command == "HEAD":
            if case == "wrong-version":
                metadata["x_amz_version_id"] = "other"
            if case == "no-version":
                del metadata["x_amz_version_id"]
            if case == "encoding":
                metadata["Content_Encoding"] = "gzip"
            respond(handler, length=1000 if case == "large" else len(PAYLOAD), ETag=TAG, **metadata)
            return
        errors = {
            "gone": (404, "NoSuchVersion"),
            "precondition": (412, "PreconditionFailed"),
            "throttle": (503, "SlowDown"),
            "access-denied": (403, "AccessDenied"),
            "invalid-key": (403, "InvalidAccessKeyId"),
        }
        if case in errors:
            status, code = errors[case]
            body = (
                f"<Error><Code>{code}</Code><Message>SYNTHETIC_SENSITIVE_DETAIL</Message></Error>"
            ).encode()
            respond(handler, status, length=len(body), body=body)
        elif case == "truncated":
            respond(handler, body=PAYLOAD[:5], Connection="close", ETag=TAG)
            handler.close_connection = True
        else:
            if case == "wrong-get-version":
                metadata["x_amz_version_id"] = "different-version"
            body = PAYLOAD if case == "wrong-get-version" else PAYLOAD.replace(b"2", b"3")
            respond(handler, body=body, ETag=TAG, **metadata)

    root = tmp_path / "snapshots"
    with listen(tls_material, respond_invalid) as (url, state):
        approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        with pytest.raises(error) as caught:
            acquire(approved, template, root, limits=ExtractionLimits(max_bytes=128))
        assert "SYNTHETIC" not in str(caught.value)
        assert caught.value.__context__ is None
        assert [row[0] for row in state.requests] == calls
    assert not list(root.rglob("data.jsonl"))


@pytest.mark.parametrize("status", [301, 307, 400])
def test_redirect_rejected_without_cross_origin_or_headbucket(
    tls_material, connection, template, tmp_path, status
):
    def unreachable(handler, _):
        respond(handler, 403, length=0, body=b"")

    with listen(tls_material, unreachable) as (other_url, other):

        def redirect(handler, _):
            respond(handler, status, length=0, Location=other_url, x_amz_bucket_region="us-west-2")

        with listen(tls_material, redirect) as (url, state):
            approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])
            with pytest.raises(SourceRejected):
                acquire(approved, template, tmp_path / "snapshots")
            assert [row[0] for row in state.requests] == ["HEAD"]
        assert other.requests == []


@pytest.mark.parametrize("trusted_ca", [False, True])
def test_tls_rejects_wrong_trust_or_hostname(
    tls_material, connection, template, tmp_path, trusted_ca
):
    def respond_ok(handler, _):
        respond(handler, ETag=TAG)

    with listen(tls_material, respond_ok) as (url, state):
        hostname = url.replace("127.0.0.1", "localhost") if trusted_ca else url
        approved = replace(
            connection, endpoint_url=hostname, ca_file=tls_material[0] if trusted_ca else None
        )
        with pytest.raises(SourceRejected):
            acquire(approved, template, tmp_path / "snapshots")
        assert state.requests == []


@pytest.mark.parametrize("case", ["before", "metadata", "body"])
def test_real_sdk_cancellation_while_request_is_blocked(
    tls_material, connection, template, tmp_path, case
):
    def wait_response(handler, state):
        if case == "metadata" or (case == "body" and handler.command == "GET"):
            if case == "body":
                respond(handler, body=b"", ETag=TAG)
            state.entered.set()
            state.release.wait(6)
            return
        respond(handler, ETag=TAG)

    with listen(tls_material, wait_response) as (url, state):
        approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])

        class Cancel:
            def check(self):
                if case == "before" or state.entered.is_set():
                    raise IngestionCancelled("Synthetic cancellation")

        before = time.monotonic()
        with pytest.raises(IngestionCancelled):
            acquire(approved, template, tmp_path / "snapshots", Cancel())
        assert time.monotonic() - before < 4
        assert [row[0] for row in state.requests] == {
            "before": [],
            "metadata": ["HEAD"],
            "body": ["HEAD", "GET"],
        }[case]


@pytest.mark.parametrize("case", ["metadata", "body", "trickle"])
def test_absolute_deadline_and_reaping_in_real_sdk(
    tls_material, connection, template, tmp_path, case
):
    def stalled(handler, state):
        if case == "metadata" or (case == "body" and handler.command == "GET"):
            if case == "body":
                respond(handler, body=b"", ETag=TAG)
            state.entered.set()
            state.release.wait(6)
            return
        respond(handler, length=PAYLOAD_LENGTH if case == "body" else 90, body=b"", ETag=TAG)
        if handler.command == "GET":
            state.entered.set()
            for _ in range(30):
                if state.release.wait(0.15):
                    break
                handler.wfile.write(b"{}\n")
                handler.wfile.flush()
                state.sent_chunks += 1

    children = {child.pid for child in multiprocessing.active_children()}
    root = tmp_path / "snapshots"
    with listen(tls_material, stalled) as (url, state):
        approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        iteration_count = 2 if case == "trickle" else 1
        for _ in range(iteration_count):
            before = time.monotonic()
            with pytest.raises(AcquisitionDeadline):
                acquire(
                    approved,
                    template,
                    root,
                    limits=ExtractionLimits(timeout_seconds=1.5, max_line_bytes=3),
                )
            assert time.monotonic() - before < 3
            assert state.entered.is_set()
            if case == "trickle":
                assert state.sent_chunks > 1
            assert {child.pid for child in multiprocessing.active_children()} == children
    assert not list(root.rglob("data.jsonl"))


def test_absolute_deadline_during_tls_handshake(tls_material, connection, template, tmp_path):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        approved = replace(
            connection,
            endpoint_url=f"https://127.0.0.1:{listener.getsockname()[1]}",
            ca_file=tls_material[0],
        )
        fd_counts = []
        children = {child.pid for child in multiprocessing.active_children()}
        for _ in range(3):
            before = time.monotonic()
            with pytest.raises(AcquisitionDeadline):
                acquire(
                    approved,
                    template,
                    tmp_path / "snapshots",
                    limits=ExtractionLimits(timeout_seconds=1.5),
                )
            assert time.monotonic() - before < 3
            ready, _, _ = select.select([listener], [], [], 0)
            assert ready == [listener]
            peer, _ = listener.accept()
            with peer:
                peer.settimeout(0.5)
                assert peer.recv(5).startswith(b"\x16")
            assert {child.pid for child in multiprocessing.active_children()} == children
            fd_counts.append(len(list(Path("/proc/self/fd").iterdir())))
        assert len(set(fd_counts)) == 1


def test_oversized_error_body_is_not_buffered(tls_material, connection, template, tmp_path):
    def huge_error(handler, state):
        if handler.command == "HEAD":
            respond(handler, ETag=TAG)
        else:
            respond(handler, 503, length=1024**3, body=b"")
            state.release.wait(6)

    with listen(tls_material, huge_error) as (url, state):
        approved = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        with pytest.raises(AcquisitionFailed):
            acquire(
                approved,
                template,
                tmp_path / "snapshots",
                limits=ExtractionLimits(timeout_seconds=2),
            )
        assert [row[0] for row in state.requests] == ["HEAD", "GET"]
