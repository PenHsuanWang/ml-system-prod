"""Exercise the real SDK helper through a disposable CONNECT proxy and TLS ingress."""

import base64
import http.client
import os
import select
import socket
import socketserver
import ssl
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import certifi
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from bootstrap.deployment_cli import reader_environment
from src.infrastructure.mlflow.environment import AUTH_KEYS, NETWORK_KEYS
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure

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


def test_sdk_and_reader_use_proxy_and_verify_ca(tmp_path, monkeypatch):
    backend = os.getenv("ML_TEST_TRACKING_RECOVERY_URI")
    if not backend:
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("The required disposable MLflow fixture is unavailable")
        pytest.skip("Requires disposable MLflow")
    backend_uri = urlsplit(backend)
    if backend_uri.scheme != "http":
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Use the disposable HTTP MLflow fixture behind the test TLS ingress")
        pytest.skip("The proxy fixture requires a disposable HTTP MLflow endpoint")

    # Seed with the real backend before introducing the external ingress.
    direct = MLflowTransport(backend)
    seed = tmp_path / "bundle"
    seed.mkdir()
    (seed / "fixture.txt").write_text("synthetic bundle bytes")
    experiment = direct.call("experiment.lookup", "Default")["id"]
    run_id = direct.call("run.create", experiment, {"purpose": "runtime-config-fixture"})["run_id"]
    direct.call("upload", run_id, str(seed))

    connections = []
    scopes = []
    tls, ca = load_test_ca(tmp_path)
    reader_auth = "Basic " + base64.b64encode(b"reader:fixture").decode()

    class Ingress(BaseHTTPRequestHandler):
        def do_GET(self):
            credential = self.headers.get("Authorization")
            scopes.append(
                "reader"
                if credential == reader_auth
                else "writer"
                if credential == "Bearer fixture-writer"
                else "unexpected"
            )
            client = http.client.HTTPConnection(backend_uri.hostname, backend_uri.port, timeout=3)
            try:
                client.request("GET", self.path)
                response = client.getresponse()
                payload = response.read()
                self.send_response(response.status)
                self.send_header("Content-Type", response.headers.get("Content-Type", ""))
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            finally:
                client.close()

        def log_message(self, *_):
            pass

    ingress = ThreadingHTTPServer(("127.0.0.1", 0), Ingress)
    ingress.socket = tls.wrap_socket(ingress.socket, server_side=True)
    with running(ingress) as ingress_port:

        class Connect(socketserver.StreamRequestHandler):
            def handle(self):
                request = self.rfile.readline(1024)
                if not request.startswith(f"CONNECT {HOST}:{ingress_port} ".encode()):
                    return
                while self.rfile.readline(1024).strip():
                    pass
                connections.append(True)
                self.connection.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                with socket.create_connection(("127.0.0.1", ingress_port), timeout=3) as target:
                    sockets = [self.connection, target]
                    while readable := select.select(sockets, [], [], 5)[0]:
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

        with running(socketserver.ThreadingTCPServer(("127.0.0.1", 0), Connect)) as proxy_port:
            for key in (*NETWORK_KEYS, *AUTH_KEYS):
                monkeypatch.delenv(key, raising=False)
            uri = f"https://{HOST}:{ingress_port}"
            monkeypatch.setenv("HTTPS_PROXY", f"http://127.0.0.1:{proxy_port}")
            monkeypatch.setenv("MLFLOW_TRACKING_TOKEN", "fixture-writer")
            monkeypatch.setenv("MLFLOW_TRACKING_AUTH", "unexpected-plugin")
            monkeypatch.setenv("MLFLOW_TRACKING_INSECURE_TLS", "true")
            monkeypatch.setenv("MLFLOW_TRACKING_SERVER_CERT_PATH", certifi.where())
            transport = MLflowTransport(uri)
            with pytest.raises(RemoteFailure):
                transport.call("experiment.lookup", "Default")
            assert scopes == []
            monkeypatch.setenv("MLFLOW_TRACKING_SERVER_CERT_PATH", str(ca))
            assert transport.call("experiment.lookup", "Default")["name"] == "Default"
            reader = reader_environment(
                {
                    **os.environ,
                    "ML_TRACKING_URI": uri,
                    "MLFLOW_TRACKING_INSECURE_TLS": "false",
                    "ML_SERVING_MLFLOW_USERNAME": "reader",
                    "ML_SERVING_MLFLOW_PASSWORD": "fixture",
                },
                tmp_path,
            )
            for key in AUTH_KEYS:
                monkeypatch.delenv(key, raising=False)
            for key, value in reader.items():
                monkeypatch.setenv(key, value)
            assert transport.call("experiment.lookup", "Default")["name"] == "Default"
            assert len(connections) == 3
            assert scopes == ["writer", "reader"]
            monkeypatch.setenv("ML_MODEL_ENVIRONMENT", "prod")
            output = tmp_path / "download"
            output.mkdir()
            bundle = Path(transport.call("artifact.download", run_id, str(output)))
            assert (bundle / "fixture.txt").read_text() == "synthetic bundle bytes"
    assert len(connections) > 3
    assert scopes[0] == "writer" and set(scopes[1:]) == {"reader"}
    print(
        f"MLflow TLS fixture: proxy CONNECTs={len(connections)}, "
        f"writer requests=1, reader requests={len(scopes) - 1}, untrusted CA rejected"
    )
