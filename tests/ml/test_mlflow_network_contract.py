"""Exercise the real SDK helper through a disposable CONNECT proxy and TLS ingress."""

import base64
import http.client
import json
import os
import select
import socket
import socketserver
import ssl
from collections import Counter
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import certifi
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from bootstrap.deployment_cli import qualify_mlflow, quiet_sdk
from bootstrap.ml_wiring import build_components
from src.infrastructure.mlflow.environment import AUTH_KEYS, NETWORK_KEYS
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from tests.ml.serving_fixture import disposable_sql_urls
from tests.ml.test_mlflow_recovery import predict_with_tracking_outage

HOST = "mlflow.fixture.invalid"


def load_test_ca(root: Path) -> tuple[ssl.SSLContext, Path]:
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    server_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.now(UTC)
    authority = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Disposable CA")])
    endpoint = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, HOST)])

    def certificate(subject, issuer, key):
        return (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=1))
            .not_valid_after(now + timedelta(minutes=10))
        )

    ca = (
        certificate(authority, authority, ca_key)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .sign(ca_key, hashes.SHA256())
    )
    leaf = (
        certificate(endpoint, authority, server_key)
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(HOST)]), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    ca_path, cert_path, key_path = (root / name for name in ("ca", "leaf", "key"))
    ca_path.write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    cert_path.write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
    key_path.touch(mode=0o600)
    key_path.write_bytes(
        server_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert_path, key_path)
    return tls, ca_path


@contextmanager
def running(server):
    with server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            thread.join()


def test_sdk_and_reader_use_proxy_and_verify_ca(components, actor, intent, tmp_path, monkeypatch):
    backend = os.getenv("ML_TEST_TRACKING_RECOVERY_URI")
    required = os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1"
    backend_uri = urlsplit(backend or "")
    if backend_uri.scheme != "http":
        if required:
            pytest.fail("The proxy fixture needs a disposable HTTP MLflow backend")
        pytest.skip("Requires disposable HTTP MLflow")
    disposable_sql_urls(required=required)

    connections = []
    non_tracking_loopback = []
    non_tracking_external = []
    operations = []
    reads = []
    tls, ca = load_test_ca(tmp_path)
    reader_auth = "Basic " + base64.b64encode(b"reader:fixture").decode()
    writer_auth = "Bearer fixture-writer"
    exchanges = []

    class Ingress(BaseHTTPRequestHandler):
        def do_GET(self):
            self.forward()

        do_POST = do_PATCH = do_PUT = do_GET

        def forward(self):
            path = urlsplit(self.path).path
            if path == "/fixture-oauth":
                fields = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
                identity = fields["client_id"][0]
                assert identity in {"writer", "reader"}
                assert fields["client_secret"] == [f"synthetic-{identity}-secret"]
                exchanges.append((identity, "oauth"))
                self.respond(
                    200,
                    "application/json",
                    json.dumps({"access_token": f"{identity}-oauth"}).encode(),
                )
                return
            if self.path == "/fixture-jwt?get_jwt_key=true":
                bearer = self.headers["Authorization"]
                assert bearer in {"Bearer writer-oauth", "Bearer reader-oauth"}
                identity = bearer.split()[1].removesuffix("-oauth")
                exchanges.append((identity, "jwt"))
                self.respond(
                    200,
                    "application/json",
                    json.dumps({"jwt": f"fixture-{identity}-jwt", "expires_in_mins": 10}).encode(),
                )
                return
            artifact = "mlflow-artifacts" in path
            operation = "artifact" if artifact else path.partition("/mlflow/")[2]
            credential = self.headers.get("Authorization")
            if credential in {reader_auth, "Bearer fixture-reader-jwt"}:
                principal = "reader"
            elif credential in {writer_auth, "Bearer fixture-writer-jwt"}:
                principal = "writer"
            else:
                principal = "unexpected"
            operations.append((principal, self.command, operation))
            reader_mutation = self.command != "GET" and operation != "logged-models/search"
            if principal == "unexpected" or (principal == "reader" and reader_mutation):
                payload = b'{"error_code":"PERMISSION_DENIED","message":"Read-only fixture"}'
                self.respond(403, "application/json", payload)
                return
            if principal == "reader" and artifact:
                reads.append("artifact")
            client = http.client.HTTPConnection(backend_uri.hostname, backend_uri.port, timeout=5)
            try:
                length = int(self.headers.get("Content-Length", "0"))
                headers = {"Content-Type": self.headers.get("Content-Type", "application/json")}
                client.request(self.command, self.path, self.rfile.read(length), headers)
                response = client.getresponse()
                self.respond(
                    response.status, response.headers.get("Content-Type", ""), response.read()
                )
            finally:
                client.close()

        def respond(self, status, content_type, payload):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_):
            pass

    with ExitStack() as stack:
        ingress = ThreadingHTTPServer(("127.0.0.1", 0), Ingress)
        ingress.socket = tls.wrap_socket(ingress.socket, server_side=True)
        ingress_port = stack.enter_context(running(ingress))

        class Connect(socketserver.StreamRequestHandler):
            def handle(self):
                request = self.rfile.readline(1024)
                if not request.startswith(f"CONNECT {HOST}:{ingress_port} ".encode()):
                    fields = request.decode("ascii", errors="replace").split()
                    if len(fields) > 1:
                        target = fields[1]
                        target = "//" + target if fields[0] == "CONNECT" else target
                        if urlsplit(target).hostname in {"localhost", "127.0.0.1", "::1"}:
                            non_tracking_loopback.append(True)
                        else:
                            non_tracking_external.append(True)
                    return
                while self.rfile.readline(1024).strip():
                    pass
                connections.append(True)
                self.connection.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                with socket.create_connection(("127.0.0.1", ingress_port), timeout=5) as target:
                    sockets = [self.connection, target]
                    while readable := select.select(sockets, [], [], 6)[0]:
                        for source in readable:
                            try:
                                data = source.recv(8192)
                                if not data:
                                    return
                                destination = (
                                    target if source is self.connection else self.connection
                                )
                                destination.sendall(data)
                            except ConnectionResetError:
                                return

        proxy_port = stack.enter_context(
            running(socketserver.ThreadingTCPServer(("127.0.0.1", 0), Connect))
        )
        for key in (*NETWORK_KEYS, *AUTH_KEYS, "MLFLOW_TRACKING_AUTH"):
            monkeypatch.delenv(key, raising=False)
        uri = f"https://{HOST}:{ingress_port}"
        proxy = f"http://127.0.0.1:{proxy_port}"
        for key, value in {
            "HTTP_PROXY": proxy,
            "HTTPS_PROXY": proxy,
            "NO_PROXY": "",
            "MLFLOW_DISABLE_TELEMETRY": "1",
            "ML_TRACKING_URI": uri,
            "MLFLOW_TRACKING_URI": uri,
            "MLFLOW_REGISTRY_URI": uri,
            "MLFLOW_TRACKING_TOKEN": "fixture-writer",
            "ML_SERVING_MLFLOW_USERNAME": "reader",
            "ML_SERVING_MLFLOW_PASSWORD": "fixture",
            "MLFLOW_TRACKING_INSECURE_TLS": "false",
            "MLFLOW_ALLOW_HTTP_REDIRECTS": "false",
            "MLFLOW_TRACKING_SERVER_CERT_PATH": certifi.where(),
        }.items():
            monkeypatch.setenv(key, value)
        with pytest.raises(RemoteFailure):
            MLflowTransport(uri).call("experiment.lookup", "Default")
        assert connections and not operations
        monkeypatch.setenv("MLFLOW_TRACKING_SERVER_CERT_PATH", str(ca))

        with monkeypatch.context() as pinned, quiet_sdk():
            pinned.setenv("ML_CODE_REVISION", "b" * 40)
            pinned.setenv("ML_IMAGE_DIGEST", "sha256:" + "a" * 64)
            qualification = qualify_mlflow("Default", "proxy-" + uuid4().hex)
        assert (qualification["status"], qualification["stage"]) == (
            "MLFLOW_DEPENDENCY_QUALIFIED",
            "complete",
        ), qualification.get("serving_error_code")
        assert ("writer", "POST", "runs/create") in operations
        assert ("writer", "POST", "model-versions/create") in operations
        assert ("writer", "PUT", "artifact") in operations
        assert ("reader", "GET", "artifact") in operations
        assert ("reader", "POST", "runs/log-metric") in operations
        assert ("reader", "POST", "model-versions/set-tag") in operations

        runtime = build_components(
            replace(components.settings, tracker_backend="mlflow", tracking_uri=uri)
        )
        try:
            job = runtime.services.training.submit(actor, "proxied-fit", intent)
            command = SQLOutboxRepository(runtime.database).lease(1)[0].command
            runtime.supervisor().execute(command)
            completed = runtime.training.get(job.job_id)
            assert completed.state == "SUCCEEDED"
            binding = runtime.registry.get_model(actor, completed.model_binding_id)
            (evaluation,) = runtime.registry.list_evaluations(binding.binding_id)

            from src.infrastructure.mlflow.auth import AuthConfig, MLflowCredentialProvider
            from src.infrastructure.serving.materializer import BundleMaterializer, verify_bundle

            dynamic = {}
            for principal in ("writer", "reader"):
                secret_file = tmp_path / f"fixture-{principal}-secret"
                secret_file.write_text(f"synthetic-{principal}-secret")
                secret_file.chmod(0o600)
                dynamic[principal] = MLflowTransport(
                    uri,
                    authentication={},
                    credentials=MLflowCredentialProvider(
                        AuthConfig(
                            oauth_endpoint=uri + "/fixture-oauth",
                            jwt_endpoint=uri + "/fixture-jwt",
                            client_id=principal,
                            secret_file=secret_file,
                            ca_file=ca,
                            proxy=proxy,
                        )
                    ),
                )
            writer = dynamic["writer"]
            experiment = writer.call("experiment.lookup", "Default")
            uploaded = writer.call("run.create", experiment["id"], {}, "dynamic-fixture")
            bundle = runtime.reader_materializer.materialize(
                binding.artifact_ref, binding.manifest_digest
            )
            writer.call("upload", uploaded["run_id"], str(bundle))
            reader = dynamic["reader"]
            downloaded = BundleMaterializer(
                tmp_path / "dynamic-cache", uri, transport=reader
            ).materialize(
                f"runs:/{uploaded['run_id']}/bundle",
                binding.manifest_digest,
            )
            assert verify_bundle(downloaded, binding.manifest_digest) == verify_bundle(
                bundle, binding.manifest_digest
            )
            with pytest.raises(RemoteFailure) as denied:
                reader.call("run.terminate", uploaded["run_id"], "FINISHED")
            assert denied.value.evidence["http_status"] == 403
            assert writer.call("run.get", uploaded["run_id"])["status"] == "RUNNING"
            assert exchanges == [
                ("writer", "oauth"),
                ("writer", "jwt"),
                ("reader", "oauth"),
                ("reader", "jwt"),
            ]

            qualification_start = len(operations)
            exchange_start = len(exchanges)
            with monkeypatch.context() as pinned, quiet_sdk():
                pinned.setenv("ML_CODE_REVISION", "b" * 40)
                pinned.setenv("ML_IMAGE_DIGEST", "sha256:" + "a" * 64)
                for key in (*AUTH_KEYS, "ML_SERVING_MLFLOW_USERNAME", "ML_SERVING_MLFLOW_PASSWORD"):
                    pinned.delenv(key, raising=False)
                for principal in ("writer", "reader"):
                    for field, value in {
                        "OAUTH_ENDPOINT": uri + "/fixture-oauth",
                        "JWT_ENDPOINT": uri + "/fixture-jwt",
                        "CLIENT_ID": principal,
                        "SECRET_FILE": str(tmp_path / f"fixture-{principal}-secret"),
                        "CA_FILE": str(ca),
                        "PROXY": proxy,
                    }.items():
                        pinned.setenv(f"ML_MLFLOW_{principal.upper()}_{field}", value)
                qualification = qualify_mlflow("Default", "dynamic-" + uuid4().hex)
            assert (qualification["status"], qualification["stage"]) == (
                "MLFLOW_DEPENDENCY_QUALIFIED",
                "complete",
            ), qualification
            assert qualification["serving_identity"]["tracking_write_denied"] is True
            assert qualification["serving_identity"]["registry_write_denied"] is True
            assert (
                qualification["artifact_sha256"]
                == qualification["serving_identity"]["artifact_sha256"]
            )
            assert exchanges[exchange_start:] == [
                ("writer", "oauth"),
                ("writer", "jwt"),
                ("reader", "oauth"),
                ("reader", "jwt"),
            ]
            qualified_operations = operations[qualification_start:]
            assert ("writer", "PUT", "artifact") in qualified_operations
            assert ("reader", "GET", "artifact") in qualified_operations
            assert qualified_operations.count(("reader", "POST", "runs/log-metric")) == 1
            assert qualified_operations.count(("reader", "POST", "model-versions/set-tag")) == 1

            before_serving = len(operations)
            reads.clear()

            @contextmanager
            def tracking():
                yield uri, reads
                stack.close()

            outage = predict_with_tracking_outage(
                runtime,
                actor,
                binding,
                evaluation,
                monkeypatch,
                tmp_path,
                tracking_context=tracking(),
            )
            serving_operations = operations[before_serving:]
            assert ("reader", "GET", "artifact") in serving_operations
            assert all(principal == "reader" for principal, _, _ in serving_operations)
            assert outage["gateway_http_before_and_after_outage"] == [200, 200]
            assert outage["cached_offline_startup_http"] == 200
        finally:
            runtime.database.close()
    assert not non_tracking_loopback
    assert all(principal in {"writer", "reader"} for principal, _, _ in operations)
    print(
        json.dumps(
            {
                "proxy_tunnels": len(connections),
                "internal_proxy_requests": len(non_tracking_loopback),
                "other_proxy_requests_blocked": len(non_tracking_external),
                "operations": dict(Counter(" ".join(event) for event in operations)),
                "local_serving_artifact_requests": serving_operations.count(
                    ("reader", "GET", "artifact")
                ),
                "gateway_http_before_and_after_outage": outage[
                    "gateway_http_before_and_after_outage"
                ],
                "cached_offline_startup_http": outage["cached_offline_startup_http"],
            },
            sort_keys=True,
        )
    )


@pytest.mark.parametrize(
    ("body", "stage", "code", "extra"),
    [
        (None, "RESULT_READ", "UNEXPECTED_ERROR", {}),
        ("marker-invalid-json", "RESULT_DECODE", "UNEXPECTED_ERROR", {}),
        ("[]", "RESULT_DECODE", "UNEXPECTED_ERROR", {}),
        ('{"value":null,"error":"marker"}', "RESULT_DECODE", "UNEXPECTED_ERROR", {}),
        ('{"error":{"error_code":"marker"}}', "RESULT_DECODE", "UNEXPECTED_ERROR", {}),
        (
            '{"error":{"error_code":"UNEXPECTED_ERROR","exception_category":"RUNTIME",'
            '"failure_reason":"THREAD_START_FAILED"}}',
            "SDK_DISPATCH",
            "UNEXPECTED_ERROR",
            {"exception_category": "RUNTIME", "failure_reason": "THREAD_START_FAILED"},
        ),
        (
            '{"error":{"error_code":"AUTHORIZATION_FAILURE","exception_category":"MLFLOW_SDK",'
            '"sdk_error_code":"PERMISSION_DENIED","http_status":403}}',
            "HTTP_RESPONSE",
            "AUTHORIZATION_FAILURE",
            {
                "exception_category": "MLFLOW_SDK",
                "sdk_error_code": "PERMISSION_DENIED",
                "http_status": 403,
            },
        ),
    ],
)
def test_mlflow_helper_result_envelope_is_bounded_and_safe(tmp_path, body, stage, code, extra):
    from src.infrastructure.mlflow.transport import MAX_HELPER_RESULT_BYTES, _read_helper_result

    output = tmp_path / "result.json"
    if body is not None:
        output.write_text(body)
    with pytest.raises(RemoteFailure) as failure:
        _read_helper_result(output)
    assert failure.value.code == code
    assert failure.value.evidence == {"failure_stage": stage, **extra}
    assert "marker" not in str(failure.value)
    output.write_text('{"value":null}' + " " * MAX_HELPER_RESULT_BYTES)
    with pytest.raises(RemoteFailure) as oversized:
        _read_helper_result(output)
    assert oversized.value.evidence["failure_stage"] == "RESULT_DECODE"
    output.write_text('{"value":{"value":17}}')
    assert _read_helper_result(output) == {"value": 17}


@pytest.mark.parametrize(
    ("case", "failure_stage", "code", "details", "not_dispatched"),
    [
        ("configuration", "LOCAL_CONFIGURATION", "LOCAL_CONFIGURATION_INVALID", {}, True),
        ("preflight", "PREFLIGHT", "LOCAL_PREFLIGHT_FAILED", {}, True),
        ("missing", "SPAWN", "LOCAL_EXEC_FAILED", {}, True),
        ("spawn", "SPAWN", "UNEXPECTED_ERROR", {}, False),
        ("exit", "EXECUTION", "UNEXPECTED_ERROR", {"helper_exit_code": 23}, False),
        ("signal", "EXECUTION", "UNEXPECTED_ERROR", {"termination_signal": 9}, False),
        ("timeout", "DEADLINE", "DEPENDENCY_TIMEOUT", {"termination_signal": 9}, False),
    ],
)
def test_mlflow_transport_failure_evidence_preserves_dispatch_semantics(
    monkeypatch, caplog, tmp_path, case, failure_stage, code, details, not_dispatched
):
    import subprocess
    import sys
    import tempfile
    import time

    from src.infrastructure.mlflow.transport import NotDispatched
    from src.utils.logging import JsonFormatter

    spawned = []
    launch = subprocess.Popen

    def create(argv, **kwargs):
        if case == "missing":
            raise FileNotFoundError(2, "private-interpreter-input", sys.executable)
        if case == "spawn":
            raise OSError("private-spawn-input")
        command = {
            "exit": "import sys; sys.exit(23)",
            "signal": "import os, signal; os.kill(os.getpid(), signal.SIGKILL)",
            "timeout": "import time; time.sleep(30)",
        }[case]
        assert kwargs["stdout"] == kwargs["stderr"] == subprocess.DEVNULL
        child = launch([argv[0], "-c", command], **kwargs)
        spawned.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", create)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.setenv("MLFLOW_HTTP_REQUEST_TIMEOUT", "bad" if case == "configuration" else "5")
    args = (object(),) if case == "preflight" else ("synthetic",)
    deadline = time.time() + 0.25 if case == "timeout" else None
    with pytest.raises(RemoteFailure) as failure:
        MLflowTransport("http://127.0.0.1:5000").call("upload", *args, deadline=deadline)
    assert failure.value.code == code
    assert isinstance(failure.value, NotDispatched) is not_dispatched
    assert failure.value.evidence == {"failure_stage": failure_stage, **details}
    (record,) = [
        row for row in caplog.records if getattr(row, "event", "") == "mlflow.operation.failed"
    ]
    evidence = json.loads(JsonFormatter().format(record))
    assert evidence["failure_stage"] == failure_stage
    assert evidence["dispatch_outcome"] == (
        "NOT_DISPATCHED" if not_dispatched else "POSSIBLY_DISPATCHED"
    )
    assert "private-" not in json.dumps(evidence)
    assert all(child.poll() is not None for child in spawned)
    assert not list(tmp_path.iterdir())


def test_sdk_evidence_retains_actual_http_status_and_never_exception_text():
    import requests
    from mlflow.exceptions import MlflowException

    from src.infrastructure.mlflow.diagnostics import sdk_failure

    response = requests.Response()
    response.status_code = 413
    original = requests.HTTPError("private-response", response=response)
    error = MlflowException("private-sdk", error_code="INTERNAL_ERROR")
    error.__cause__ = original
    assert sdk_failure(error) == {
        "exception_category": "MLFLOW_SDK",
        "sdk_error_code": "INTERNAL_ERROR",
        "http_status": 413,
        "error_code": "UNEXPECTED_ERROR",
    }
    assert sdk_failure(RuntimeError("unclassified-private")) == {
        "exception_category": "RUNTIME",
        "error_code": "UNEXPECTED_ERROR",
    }


@pytest.mark.parametrize("mode", ["none", "basic", "token", "dynamic", "conflict", "mixed"])
def test_mlflow_sdk_environment_projects_only_the_selected_identity(monkeypatch, mode):
    import subprocess
    import time

    from src.infrastructure.mlflow.auth import CredentialLease
    from src.infrastructure.mlflow.transport import NotDispatched

    for name in AUTH_KEYS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ML_MLFLOW_WRITER_SECRET_FILE", "/synthetic/writer-secret")
    monkeypatch.setenv("ML_MLFLOW_READER_CLIENT_ID", "synthetic-client")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "synthetic-unrelated-secret")
    monkeypatch.setenv("MLFLOW_TRACKING_INSECURE_TLS", "true")
    scoped = {}
    if mode in {"basic", "mixed"}:
        scoped = dict(zip(AUTH_KEYS[:2], ("synthetic-user", "synthetic-password"), strict=True))
    if mode in {"token", "conflict", "mixed"}:
        scoped[AUTH_KEYS[2]] = "synthetic-static-token"
    for name, value in scoped.items():
        monkeypatch.setenv(name, value)

    class Provider:
        def get_credentials(self, *, deadline, minimum_validity_seconds):
            return CredentialLease("synthetic-dynamic-token", time.monotonic() + 60, object())

    provider = Provider() if mode in {"dynamic", "conflict"} else None
    real_spawn = subprocess.Popen
    seen = []

    def spawn(argv, *, env, **kwargs):
        seen.append(env)
        program = "import pathlib, sys; pathlib.Path(sys.argv[1]).write_text('{\"value\":17}')"
        return real_spawn([argv[0], "-c", program, argv[-1]], env=env, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", spawn)
    original = dict(os.environ)
    transport = MLflowTransport("https://runtime.example.invalid", credentials=provider)
    if mode in {"conflict", "mixed"}:
        with pytest.raises(NotDispatched) as failure:
            transport.call("run.get", "a" * 32)
        assert failure.value.code == "LOCAL_CONFIGURATION_INVALID"
        assert seen == []
    else:
        assert transport.call("run.get", "a" * 32) == 17
        (child,) = seen
        assert {key: child[key] for key in AUTH_KEYS if key in child} == (
            {"MLFLOW_TRACKING_TOKEN": "synthetic-dynamic-token"} if mode == "dynamic" else scoped
        )
        assert child["MLFLOW_TRACKING_INSECURE_TLS"] == "false"
        assert child["MLFLOW_ALLOW_HTTP_REDIRECTS"] == "false"
        assert child["NETRC"] == os.devnull
        assert not any(key.startswith(("ML_MLFLOW_", "ML_SERVING_MLFLOW_")) for key in child)
        assert "AWS_SECRET_ACCESS_KEY" not in child
    assert dict(os.environ) == original


@pytest.mark.parametrize(
    ("operation", "caller_budget", "limit"),
    [
        ("run.get", None, 12),
        ("metrics", None, 30),
        ("artifact.download", None, 30),
        ("run.get", 2, 2),
    ],
)
def test_transport_charges_credential_and_setup_time_to_one_deadline(
    monkeypatch, operation, caller_budget, limit
):
    from types import SimpleNamespace

    from src.infrastructure.mlflow import transport as module
    from src.infrastructure.mlflow.auth import CredentialLease
    from src.infrastructure.mlflow.transport import NotDispatched

    now = 100.0
    acquired = []

    class Provider:
        def get_credentials(self, *, deadline, minimum_validity_seconds):
            nonlocal now
            acquired.append((deadline, minimum_validity_seconds))
            now += limit - 0.5
            return CredentialLease("synthetic", now + 60, object())

    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: now, time=lambda: 1000.0))
    monkeypatch.setattr(module.subprocess, "Popen", lambda *a, **kw: pytest.fail("Late SDK spawn"))
    transport = MLflowTransport(
        "https://runtime.example.invalid", credentials=Provider(), authentication={}
    )

    def fence():
        nonlocal now
        now += 0.5

    with pytest.raises(NotDispatched) as failure:
        transport.call(
            operation,
            deadline=1000 + caller_budget if caller_budget is not None else None,
            before_dispatch=fence,
        )
    assert acquired == [(100 + limit, limit)]
    assert failure.value.evidence == {"failure_stage": "DEADLINE"}


@pytest.mark.parametrize("operation", ["artifact.download", "upload"])
def test_dynamic_artifact_transport_uses_only_prevalidated_tracking_proxy(monkeypatch, operation):
    from types import SimpleNamespace

    from mlflow.store.artifact.mlflow_artifacts_repo import MlflowArtifactsRepository

    from src.infrastructure.mlflow.transport import _dispatch

    selected = []
    tracking = "https://runtime.example.invalid"
    approved = "mlflow-artifacts:/fixture/artifacts"
    client = SimpleNamespace(
        tracking_uri=tracking,
        get_run=lambda run_id: SimpleNamespace(info=SimpleNamespace(artifact_uri=approved)),
    )

    def initialize(self, uri, *, tracking_uri):
        selected.append((uri, tracking_uri))

    def record(self, directory, *, artifact_path):
        selected.append((directory, artifact_path))

    monkeypatch.setattr(MlflowArtifactsRepository, "__init__", initialize)
    monkeypatch.setattr(MlflowArtifactsRepository, "log_artifacts", record)
    monkeypatch.setattr(
        MlflowArtifactsRepository,
        "download_artifacts",
        lambda _, path, directory: selected.append((directory, path)) or "/fixture/download",
    )
    _dispatch(client, operation, ["a" * 32, "/fixture/staging"], require_proxied_artifacts=True)
    assert selected == [(approved, tracking), ("/fixture/staging", "bundle")]
    for invalid in (
        "https://different.example.invalid/bundle",
        "mlflow-artifacts://different.example.invalid/",
    ):
        selected.clear()
        client.get_run = lambda run_id, uri=invalid: SimpleNamespace(
            info=SimpleNamespace(artifact_uri=uri)
        )
        with pytest.raises(ValueError, match="proxied"):
            _dispatch(
                client, operation, ["a" * 32, "/fixture/staging"], require_proxied_artifacts=True
            )
        assert not selected
