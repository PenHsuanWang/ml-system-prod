"""Export OpenAPI contracts from internal prefixed Compose services without host ports.

Starts a short-lived loopback-only prefix-stripping forwarder limited strictly to
the two configured Management and Prediction Gateway upstreams, then delegates
export and verification to ``scripts/export_openapi.py``.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx

from scripts.export_openapi import ExportError, validate_base_url

REPO_ROOT = Path(__file__).resolve().parents[1]
ALLOWED_SUFFIXES = frozenset({"/api/v1/platform/info", "/openapi.json"})


def _normalize_prefix(raw: str, label: str) -> str:
    """Validate a single-segment lowercase public prefix such as ``/mgmt``."""
    stripped = raw.strip().rstrip("/")
    if not stripped.startswith("/") or "/" in stripped[1:] or not stripped[1:]:
        raise ExportError(f"{label} must be a single-segment prefix starting with '/'")
    return stripped


def _wait_live(upstream: str, timeout_seconds: float, label: str) -> None:
    """Wait until an internal backend responds HTTP 200 on ``/health/live``."""
    deadline = time.monotonic() + timeout_seconds
    url = f"{upstream}/health/live"
    while time.monotonic() < deadline:
        try:
            with httpx.Client(timeout=2.0, follow_redirects=False, trust_env=False) as client:
                response = client.get(url)
                if response.status_code == 200:
                    return
        except httpx.HTTPError:
            pass
        time.sleep(0.5)
    raise ExportError(f"Timed out waiting for {label} liveness at {url}")


def _start_loopback_bridge(
    management_upstream: str,
    prediction_upstream: str,
    management_prefix: str,
    prediction_prefix: str,
    bridge_port: int = 0,
) -> tuple[ThreadingHTTPServer, threading.Thread]:
    """Start a loopback-only GET bridge for prefixed OpenAPI discovery and schema routes."""
    routes = (
        (management_prefix, management_upstream),
        (prediction_prefix, prediction_upstream),
    )

    class BridgeHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            target_url: str | None = None
            for prefix, upstream in routes:
                if self.path.startswith(prefix + "/"):
                    suffix = self.path[len(prefix) :]
                    if suffix in ALLOWED_SUFFIXES:
                        target_url = f"{upstream}{suffix}"
                    break
            if target_url is None:
                body = b'{"code":"NOT_FOUND","message":"Route not permitted by contract bridge"}'
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            try:
                with httpx.Client(timeout=15.0, follow_redirects=False, trust_env=False) as client:
                    upstream_res = client.get(target_url, headers={"Accept": "application/json"})
            except httpx.HTTPError:
                body = b'{"code":"UPSTREAM_UNAVAILABLE","message":"Upstream unreachable"}'
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            payload = upstream_res.content
            self.send_response(upstream_res.status_code)
            self.send_header(
                "Content-Type", upstream_res.headers.get("content-type", "application/json")
            )
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer(("127.0.0.1", bridge_port), BridgeHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def export_prefixed_compose_contracts(
    *,
    management_upstream: str,
    prediction_upstream: str,
    output_dir: Path,
    profile: str,
    management_prefix: str = "/mgmt",
    prediction_prefix: str = "/gateway",
    wait_seconds: float = 60.0,
    replace: bool = False,
    bridge_port: int = 0,
    provenance_file: Path | None = None,
    kubernetes_observation: Path | None = None,
    require_verified_provenance: bool = False,
) -> None:
    """Export and verify OpenAPI contracts from internal prefixed services.

    :param management_upstream: Internal Management origin (for example ``http://management:8000``).
    :param prediction_upstream: Internal Prediction Gateway origin (for example ``http://control:8001``).
    :param output_dir: Destination contract bundle directory.
    :param profile: Deployment profile recorded in ``manifest.json``.
    :param management_prefix: Public Management prefix configured via ``--root-path``.
    :param prediction_prefix: Public Prediction Gateway prefix configured via ``--root-path``.
    :param wait_seconds: Maximum seconds to wait for both services' ``/health/live`` probes.
    :param replace: Whether to pass ``--replace`` to ``scripts/export_openapi.py``.
    :param bridge_port: Optional fixed loopback port for trusted endpoint evidence.
    :param provenance_file: Structured release evidence from the trusted CI execution.
    :param kubernetes_observation: Private Production observer receipt for Kubernetes.
    :param require_verified_provenance: Refuse to publish an unverified bundle.
    :raises ExportError: If validation, readiness, export, or verification fails.
    """
    mgmt = validate_base_url(management_upstream, "Management upstream")
    pred = validate_base_url(prediction_upstream, "Prediction upstream")
    mgmt_prefix = _normalize_prefix(management_prefix, "Management prefix")
    pred_prefix = _normalize_prefix(prediction_prefix, "Prediction prefix")

    if not 0 <= bridge_port <= 65535:
        raise ExportError("The loopback bridge port must be within 0..65535")
    if provenance_file is not None and not bridge_port:
        raise ExportError("Provenance requires a fixed loopback bridge port")
    if require_verified_provenance and provenance_file is None:
        raise ExportError("Verified export requires release provenance")
    _wait_live(mgmt, wait_seconds, "management")
    _wait_live(pred, wait_seconds, "prediction-gateway")

    server, thread = _start_loopback_bridge(mgmt, pred, mgmt_prefix, pred_prefix, bridge_port)
    try:
        port = server.server_address[1]
        exporter = str(REPO_ROOT / "scripts" / "export_openapi.py")
        export_cmd = [
            sys.executable,
            exporter,
            "--management-url",
            f"http://127.0.0.1:{port}{mgmt_prefix}",
            "--prediction-url",
            f"http://127.0.0.1:{port}{pred_prefix}",
            "--output-dir",
            str(output_dir),
            "--profile",
            profile,
        ]
        if provenance_file is not None:
            export_cmd.extend(["--provenance-file", str(provenance_file)])
        if kubernetes_observation is not None:
            export_cmd.extend(["--kubernetes-observation", str(kubernetes_observation)])
        verified = ["--require-verified-provenance"] if require_verified_provenance else []
        export_cmd.extend(verified)
        if replace:
            export_cmd.append("--replace")
        subprocess.run(export_cmd, check=True)
        subprocess.run(
            [
                sys.executable,
                exporter,
                "--verify-only",
                "--output-dir",
                str(output_dir),
                *verified,
            ],
            check=True,
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def main(argv: list[str] | None = None) -> int:
    """CLI entry point for prefixed Compose OpenAPI contract export."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--management-upstream", default="http://management:8000")
    parser.add_argument("--prediction-upstream", default="http://control:8001")
    parser.add_argument("--management-prefix", default="/mgmt")
    parser.add_argument("--prediction-prefix", default="/gateway")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--profile", default="compose-frontend-dev")
    parser.add_argument("--wait-seconds", type=float, default=60.0)
    parser.add_argument("--bridge-port", type=int, default=0)
    parser.add_argument("--provenance-file", type=Path)
    parser.add_argument("--kubernetes-observation", type=Path)
    parser.add_argument("--require-verified-provenance", action="store_true")
    parser.add_argument("--replace", action="store_true")
    args = parser.parse_args(argv)
    try:
        export_prefixed_compose_contracts(
            management_upstream=args.management_upstream,
            prediction_upstream=args.prediction_upstream,
            output_dir=args.output_dir,
            profile=args.profile,
            management_prefix=args.management_prefix,
            prediction_prefix=args.prediction_prefix,
            wait_seconds=args.wait_seconds,
            replace=args.replace,
            bridge_port=args.bridge_port,
            provenance_file=args.provenance_file,
            kubernetes_observation=args.kubernetes_observation,
            require_verified_provenance=args.require_verified_provenance,
        )
    except (ExportError, OSError, subprocess.CalledProcessError) as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
