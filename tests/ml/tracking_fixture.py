"""A disposable read-only HTTP endpoint that can be disconnected from real MLflow."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

import httpx


@contextmanager
def tracking_proxy(upstream):
    # The test points at its existing approved disposable MLflow fixture.
    base = urlsplit(upstream)
    assert base.scheme == "http" and base.hostname and not base.path.rstrip("/")
    reads = set()

    class Endpoint(BaseHTTPRequestHandler):
        def forward(self):
            assert self.path.startswith("/") and not self.path.startswith("//")
            with httpx.Client(trust_env=False, timeout=5) as client:
                response = client.request(
                    self.command,
                    upstream.rstrip("/") + self.path,
                    content=self.rfile.read(int(self.headers.get("Content-Length", 0))),
                    headers={"Content-Type": self.headers.get("Content-Type", "application/json")},
                )
            if "mlflow-artifacts/artifacts/" in self.path and response.is_success:
                reads.add("artifact")
            self.send_response(response.status_code)
            self.send_header(
                "Content-Type", response.headers.get("Content-Type", "application/json")
            )
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

        do_GET = forward
        do_POST = forward

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", reads
        finally:
            server.shutdown()
            thread.join(timeout=5)
