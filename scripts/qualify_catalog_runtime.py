"""Reproducible real-Nginx + real-Management Catalog Discovery runtime qualification.

Exercises the production Nginx reverse-proxy template (non-root, read-only rootfs),
the actual Management FastAPI application, `CatalogService`, `DatabricksDiscoveryPolicy`,
and the real spawned `DatabricksMetadataProvider` using synthetic configuration and
synthetic delayed metadata only. Never contacts an enterprise Databricks workspace and
never adds synthetic test hooks to production code.

Prerequisites:
    - Python 3.11+ with repository dependencies installed (fastapi, uvicorn, httpx).
    - Operational Docker daemon with access to `nginxinc/nginx-unprivileged:1.27-alpine`
      (or an approved mirror passed via `--nginx-image`).

Invocation:
    python -m scripts.qualify_catalog_runtime --output var/irh-pr03/catalog-runtime-report.json
"""

from __future__ import annotations

import argparse
import json
import multiprocessing
import os
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import uvicorn

from bootstrap.ml_api import create_app as create_mgmt_app
from bootstrap.ml_config import MLSettings
from bootstrap.ml_gateway import create_app as create_gw_app
from bootstrap.ml_wiring import build_components
from src.application.catalog.service import CatalogService
from src.domain.catalog.models import DiscoveryScope, MetadataItem, MetadataQuery
from src.domain.ml import Actor
from src.infrastructure.catalog.databricks_metadata import (
    DEFAULT_DISCOVERY_CAPACITY,
    DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
    DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
    DatabricksMetadataProvider,
)
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig
from src.infrastructure.persistence.ml_database import metadata

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_NGINX_IMAGE = "nginxinc/nginx-unprivileged:1.27-alpine"
_DELAY_CONTROL_ENV = "ML_CATALOG_QUAL_DELAY_CONTROL"


class _SyntheticIdentity:
    async def resolve(self, _token: str) -> Actor:
        return Actor("synthetic-tenant", "synthetic-actor", frozenset({"ml:catalog:read"}))

    def authenticate(self, _token: str) -> Actor:
        return Actor("synthetic-tenant", "synthetic-actor", frozenset({"ml:catalog:read"}))


def synthetic_delayed_fetch(
    config: ConnectionConfig,
    query: MetadataQuery,
    scopes: tuple[DiscoveryScope, ...],
    *,
    timeout_seconds: float | None = None,
) -> tuple[MetadataItem, ...]:
    """Top-level picklable fetcher executed inside the real spawned metadata child."""
    control_path = os.environ[_DELAY_CONTROL_ENV]
    control = json.loads(Path(control_path).read_text())
    delay = float(control.get("delay_seconds", 0.0))
    if delay > 0:
        time.sleep(delay)
    if query.kind == "catalogs":
        return (MetadataItem("synthetic"),)
    if query.kind == "schemas":
        return (MetadataItem("fdc"),)
    if query.kind == "tables":
        return (MetadataItem("trace", table_type="MANAGED", data_format="DELTA"),)
    return (
        MetadataItem(
            "temperature",
            native_type="DOUBLE",
            nullable=True,
            ingestion_type="float",
            supported=True,
        ),
    )


def _git_revision() -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True, stderr=subprocess.DEVNULL
        ).strip()
        return out or None
    except (OSError, subprocess.SubprocessError):
        return None


def _free_port(bind_ip: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((bind_ip, 0))
        return int(sock.getsockname()[1])


def _docker_bridge_ip() -> str:
    out = subprocess.check_output(
        [
            "docker",
            "network",
            "inspect",
            "bridge",
            "--format",
            "{{(index .IPAM.Config 0).Gateway}}",
        ],
        text=True,
    ).strip()
    return out or "172.17.0.1"


def _serve(app: Any, host: str, port: int) -> tuple[uvicorn.Server, threading.Thread]:
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15.0
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.05)
    if not server.started:
        raise RuntimeError(f"Uvicorn failed to start on {host}:{port}")
    return server, thread


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    tmp = path.with_suffix(f".tmp.{secrets.token_hex(4)}")
    tmp.write_text(json.dumps(payload))
    os.replace(tmp, path)


def _wait_proxy_ready(base_url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            mgmt = httpx.get(f"{base_url}/mgmt/api/v1/platform/info", timeout=2.0)
            gw = httpx.get(f"{base_url}/gateway/health/live", timeout=2.0)
            if mgmt.status_code == 200 and gw.status_code == 200:
                return
        except Exception:
            pass
        time.sleep(0.2)
    raise RuntimeError("Nginx proxy did not become ready within its startup bound")


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def run_qualification(nginx_image: str) -> dict[str, Any]:
    bridge_ip = _docker_bridge_ip()
    container_name = f"ml-catalog-qual-{secrets.token_hex(6)}"
    existing = subprocess.check_output(
        ["docker", "ps", "-a", "--filter", f"name=^{container_name}$", "--format", "{{.ID}}"],
        text=True,
    ).strip()
    _require(not existing, f"Container name conflict: {container_name}")

    report: dict[str, Any] = {
        "qualification": "catalog-discovery-runtime-proxy",
        "executed_at_utc": datetime.now(UTC).isoformat(),
        "source_revision": _git_revision(),
        "nginx_image": nginx_image,
        "budgets": {
            "provider_timeout_seconds": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
            "sql_timeout_seconds": DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
            "capacity": DEFAULT_DISCOVERY_CAPACITY,
            "nginx_catalog_read_timeout_seconds": 110,
            "nginx_management_default_read_timeout_seconds": 30,
        },
        "scenarios": [],
        "status": "FAIL",
    }

    previous_env = os.environ.get(_DELAY_CONTROL_ENV)
    with tempfile.TemporaryDirectory(prefix="ml-catalog-qual-") as tmp:
        tmp_path = Path(tmp)
        control_path = tmp_path / "delay-control.json"
        _atomic_write_json(control_path, {"delay_seconds": 0.0})
        os.environ[_DELAY_CONTROL_ENV] = str(control_path)

        policy_path = tmp_path / "policy.json"
        grant_payload = {
            "contract": "databricks-discovery-v1",
            "grants": [
                {
                    "tenant_id": "synthetic-tenant",
                    "actor_ids": ["synthetic-actor"],
                    "connection_ref": "warehouse",
                    "table_scope": ["synthetic", "fdc", "trace"],
                    "columns": ["temperature"],
                }
            ],
        }
        _atomic_write_json(policy_path, grant_payload)

        settings = MLSettings(
            database_url=f"sqlite:///{tmp_path / 'ml.db'}",
            dataset_root=tmp_path / "datasets",
            artifact_root=tmp_path / "artifacts",
            execution_root=tmp_path / "executions",
            heartbeat_seconds=1,
            stale_after=4,
        )
        components = build_components(settings)
        metadata.create_all(components.database.engine)

        connections = {
            "warehouse": ConnectionConfig(
                "dbc-synthetic.cloud.databricks.com",
                "/sql/1.0/warehouses/abcd",
                access_token_env="ML_DISCOVERY_DATABRICKS_TOKEN",
            )
        }
        policy = DatabricksDiscoveryPolicy(connections, lambda: json.loads(policy_path.read_text()))
        provider = DatabricksMetadataProvider(connections, fetch=synthetic_delayed_fetch)
        _require(
            provider.timeout == DEFAULT_DISCOVERY_TIMEOUT_SECONDS, "Unexpected provider timeout"
        )
        _require(
            provider.sql_timeout == DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
            "Unexpected discovery SQL timeout",
        )
        catalog_service = CatalogService(policy, provider)

        short_provider = DatabricksMetadataProvider(
            connections, timeout=2.0, capacity=1, fetch=synthetic_delayed_fetch
        )
        short_service = CatalogService(policy, short_provider)

        mgmt_app = create_mgmt_app(
            services=components.services,
            identity=_SyntheticIdentity(),
            catalog_service=catalog_service,
        )

        # Harness-only endpoint on the disposable test app to prove ordinary Management keeps 30s
        @mgmt_app.get("/api/v1/qual-ordinary-delay")
        def _ordinary_delay(seconds: float = 35.0) -> dict[str, str]:
            time.sleep(seconds)
            return {"status": "completed"}

        gw_app = create_gw_app(identity=_SyntheticIdentity())

        mgmt_port = _free_port(bridge_ip)
        gw_port = _free_port(bridge_ip)
        proxy_port = _free_port("127.0.0.1")

        mgmt_server, mgmt_thread = _serve(mgmt_app, bridge_ip, mgmt_port)
        gw_server, gw_thread = _serve(gw_app, bridge_ip, gw_port)

        docker_cmd = [
            "docker",
            "run",
            "-d",
            "--rm",
            "--name",
            container_name,
            "--read-only",
            "--tmpfs",
            "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            "--user",
            "101:101",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--memory",
            "128m",
            "--pids-limit",
            "64",
            "-p",
            f"127.0.0.1:{proxy_port}:8080",
            "-e",
            f"ML_MANAGEMENT_UPSTREAM={bridge_ip}:{mgmt_port}",
            "-e",
            f"ML_PREDICTION_UPSTREAM={bridge_ip}:{gw_port}",
            "-e",
            "NGINX_ENVSUBST_OUTPUT_DIR=/tmp/nginx-conf.d",
            "-e",
            "NGINX_ENVSUBST_FILTER=ML_",
            "-v",
            f"{ROOT / 'frontend/nginx/nginx.conf'}:/etc/nginx/nginx.conf:ro",
            "-v",
            (
                f"{ROOT / 'frontend/nginx/default.conf.template'}"
                ":/etc/nginx/templates/default.conf.template:ro"
            ),
            "-v",
            (
                f"{ROOT / 'frontend/nginx/05-ensure-runtime-dirs.sh'}"
                ":/docker-entrypoint.d/05-ensure-runtime-dirs.sh:ro"
            ),
            nginx_image,
        ]
        subprocess.run(docker_cmd, check=True, stdout=subprocess.DEVNULL)
        base_url = f"http://127.0.0.1:{proxy_port}"
        headers = {"Authorization": "Bearer synthetic"}

        try:
            _wait_proxy_ready(base_url)

            rendered_conf = subprocess.check_output(
                ["docker", "exec", container_name, "cat", "/tmp/nginx-conf.d/default.conf"],
                text=True,
            )
            _require(
                "location = /mgmt/api/v1/catalog/connections" in rendered_conf
                and "location ^~ /mgmt/api/v1/catalog/" in rendered_conf
                and "proxy_read_timeout 110s;" in rendered_conf
                and "proxy_read_timeout 30s;" in rendered_conf
                and "proxy_read_timeout 60s;" in rendered_conf,
                "Rendered Nginx configuration did not match expected Catalog timeout blocks",
            )
            report["rendered_nginx_verified"] = True

            with httpx.Client(base_url=base_url, timeout=130.0) as client:
                # 1. Local connections & route isolation & security headers
                r_conn = client.get("/mgmt/api/v1/catalog/connections", headers=headers)
                _require(
                    r_conn.status_code == 200 and r_conn.json()["items"] == ["warehouse"],
                    "Connections endpoint failed",
                )
                _require(
                    r_conn.headers.get("x-content-type-options") == "nosniff"
                    and r_conn.headers.get("x-frame-options") == "DENY"
                    and r_conn.headers.get("referrer-policy") == "no-referrer",
                    "Expected Nginx security headers missing",
                )
                for unknown in ("/mgmt/unknown", "/gateway/unknown", "/api/v1/catalog/connections"):
                    ru = client.get(unknown, headers=headers)
                    _require(
                        ru.status_code == 404 and ru.json().get("source") == "proxy",
                        f"Route isolation failed for {unknown}",
                    )
                report["scenarios"].append(
                    {
                        "name": "route_isolation_and_local_connections",
                        "status": 200,
                        "result": "PASS",
                    }
                )
                print("[PASS] route_isolation_and_local_connections", flush=True)

                # 2-5. Wall-clock delayed queries through real Nginx + spawned child
                for name, delay_s, path, params, expected_item in (
                    (
                        "fast_query_1s",
                        1.0,
                        "/mgmt/api/v1/catalog/warehouse/catalogs",
                        {},
                        "synthetic",
                    ),
                    (
                        "slow_query_15s",
                        15.0,
                        "/mgmt/api/v1/catalog/warehouse/schemas",
                        {"catalog": "synthetic"},
                        "fdc",
                    ),
                    (
                        "cold_start_45s",
                        45.0,
                        "/mgmt/api/v1/catalog/warehouse/tables",
                        {"catalog": "synthetic", "schema": "fdc"},
                        "trace",
                    ),
                    (
                        "cold_start_60s",
                        60.0,
                        "/mgmt/api/v1/catalog/warehouse/columns",
                        {"catalog": "synthetic", "schema": "fdc", "table": "trace"},
                        "temperature",
                    ),
                ):
                    _atomic_write_json(control_path, {"delay_seconds": delay_s})
                    t0 = time.monotonic()
                    resp = client.get(path, params=params, headers=headers)
                    dt = round(time.monotonic() - t0, 2)
                    _require(
                        resp.status_code == 200
                        and resp.json()["items"][0]["name"] == expected_item,
                        f"{name} failed with HTTP {resp.status_code}",
                    )
                    active_after = len(multiprocessing.active_children())
                    _require(active_after == 0, f"{name} left {active_after} child process(es)")
                    report["scenarios"].append(
                        {
                            "name": name,
                            "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                            "delay_s": delay_s,
                            "status": resp.status_code,
                            "elapsed_s": dt,
                            "active_children_after": active_after,
                            "result": "PASS",
                        }
                    )
                    print(f"[PASS] {name}: HTTP {resp.status_code} in {dt}s", flush=True)

                # 6. Ordinary Management 30s timeout preserved
                t0 = time.monotonic()
                r_ord = client.get("/mgmt/api/v1/qual-ordinary-delay?seconds=35", headers=headers)
                dt_ord = round(time.monotonic() - t0, 2)
                _require(
                    r_ord.status_code == 504 and 28.0 <= dt_ord <= 34.0,
                    f"Ordinary 30s timeout failed: HTTP {r_ord.status_code} in {dt_ord}s",
                )
                report["scenarios"].append(
                    {
                        "name": "ordinary_mgmt_30s_timeout_preserved",
                        "configured_budget_s": 30,
                        "status": r_ord.status_code,
                        "elapsed_s": dt_ord,
                        "result": "PASS",
                    }
                )
                print(
                    f"[PASS] ordinary_mgmt_30s_timeout_preserved: "
                    f"HTTP {r_ord.status_code} in {dt_ord}s",
                    flush=True,
                )

                # 7. Capacity saturation (capacity=2 -> 3rd gets 429 CAPACITY_EXCEEDED)
                _atomic_write_json(control_path, {"delay_seconds": 3.0})
                with ThreadPoolExecutor(3) as pool:
                    f1 = pool.submit(
                        client.get, "/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers
                    )
                    f2 = pool.submit(
                        client.get, "/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers
                    )
                    time.sleep(0.5)
                    t0 = time.monotonic()
                    r_third = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
                    dt_cap = round(time.monotonic() - t0, 2)
                    _require(
                        r_third.status_code == 429
                        and r_third.json().get("code") == "CAPACITY_EXCEEDED",
                        f"Expected 429 CAPACITY_EXCEEDED, got {r_third.status_code}",
                    )
                    _require(
                        f1.result().status_code == 200 and f2.result().status_code == 200,
                        "Occupied slots failed",
                    )
                report["scenarios"].append(
                    {
                        "name": "capacity_saturation",
                        "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                        "status": r_third.status_code,
                        "elapsed_s": dt_cap,
                        "active_children_after": len(multiprocessing.active_children()),
                        "result": "PASS",
                    }
                )
                print(
                    f"[PASS] capacity_saturation: 3rd got HTTP {r_third.status_code} in {dt_cap}s",
                    flush=True,
                )

                # 8-9. Hard timeout (2s deadline vs 30s delay) + immediate capacity recovery
                mgmt_app.state.catalog_service = short_service
                try:
                    _atomic_write_json(control_path, {"delay_seconds": 30.0})
                    t0 = time.monotonic()
                    r_to = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
                    dt_to = round(time.monotonic() - t0, 2)
                    _require(
                        r_to.status_code == 504
                        and r_to.json().get("code") == "CATALOG_TIMEOUT"
                        and r_to.json().get("retryable") is True,
                        f"Hard timeout check failed: HTTP {r_to.status_code}",
                    )
                    active_to = len(multiprocessing.active_children())
                    _require(active_to == 0, f"Hard timeout leaked {active_to} child process(es)")
                    report["scenarios"].append(
                        {
                            "name": "hard_timeout_2s",
                            "configured_budget_s": 2.0,
                            "status": r_to.status_code,
                            "elapsed_s": dt_to,
                            "active_children_after": active_to,
                            "result": "PASS",
                        }
                    )
                    print(
                        f"[PASS] hard_timeout_2s: HTTP {r_to.status_code} in {dt_to}s", flush=True
                    )

                    _atomic_write_json(control_path, {"delay_seconds": 0.2})
                    t0 = time.monotonic()
                    r_rec = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
                    dt_rec = round(time.monotonic() - t0, 2)
                    _require(
                        r_rec.status_code == 200
                        and r_rec.json()["items"][0]["name"] == "synthetic",
                        f"Capacity recovery failed: HTTP {r_rec.status_code}",
                    )
                    active_rec = len(multiprocessing.active_children())
                    _require(active_rec == 0, f"Recovery leaked {active_rec} child process(es)")
                    report["scenarios"].append(
                        {
                            "name": "capacity_recovery_after_timeout",
                            "configured_budget_s": 2.0,
                            "status": r_rec.status_code,
                            "elapsed_s": dt_rec,
                            "active_children_after": active_rec,
                            "result": "PASS",
                        }
                    )
                    print(
                        f"[PASS] capacity_recovery_after_timeout: "
                        f"HTTP {r_rec.status_code} in {dt_rec}s",
                        flush=True,
                    )
                finally:
                    mgmt_app.state.catalog_service = catalog_service

                # 10. Mid-query atomic policy revocation discloses zero metadata
                _atomic_write_json(control_path, {"delay_seconds": 2.5})
                with ThreadPoolExecutor(1) as pool:
                    t0 = time.monotonic()
                    f_rev = pool.submit(
                        client.get,
                        "/mgmt/api/v1/catalog/warehouse/tables",
                        params={"catalog": "synthetic", "schema": "fdc"},
                        headers=headers,
                    )
                    time.sleep(0.6)
                    _atomic_write_json(
                        policy_path, {"contract": "databricks-discovery-v1", "grants": []}
                    )
                    r_rev = f_rev.result()
                    dt_rev = round(time.monotonic() - t0, 2)
                _require(
                    r_rev.status_code == 403 and "trace" not in r_rev.text,
                    f"Mid-query revocation check failed: HTTP {r_rev.status_code}",
                )
                _atomic_write_json(policy_path, grant_payload)
                report["scenarios"].append(
                    {
                        "name": "mid_query_policy_revocation",
                        "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                        "status": r_rev.status_code,
                        "elapsed_s": dt_rev,
                        "disclosed": False,
                        "active_children_after": len(multiprocessing.active_children()),
                        "result": "PASS",
                    }
                )
                print(
                    f"[PASS] mid_query_policy_revocation: HTTP {r_rev.status_code} in {dt_rev}s",
                    flush=True,
                )

                # 11. Client cancellation (disconnect) mid-query + bounded cleanup
                _atomic_write_json(control_path, {"delay_seconds": 2.5})
                t0 = time.monotonic()
                aborted = False
                try:
                    httpx.get(
                        f"{base_url}/mgmt/api/v1/catalog/warehouse/catalogs",
                        headers=headers,
                        timeout=0.7,
                    )
                except httpx.ReadTimeout:
                    aborted = True
                dt_abort = round(time.monotonic() - t0, 2)
                _require(aborted, "Client cancellation did not abort within client timeout")
                drain_deadline = time.monotonic() + 8.0
                while multiprocessing.active_children() and time.monotonic() < drain_deadline:
                    time.sleep(0.1)
                active_cancel = len(multiprocessing.active_children())
                _require(
                    active_cancel == 0, f"Client cancel leaked {active_cancel} child process(es)"
                )
                dt_drain = round(time.monotonic() - t0, 2)
                _atomic_write_json(control_path, {"delay_seconds": 0.1})
                r_after = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
                _require(
                    r_after.status_code == 200,
                    f"Post-cancel query failed: HTTP {r_after.status_code}",
                )
                report["scenarios"].append(
                    {
                        "name": "client_cancellation_mid_query",
                        "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                        "client_aborted": True,
                        "client_abort_s": dt_abort,
                        "bounded_drain_s": dt_drain,
                        "followup_status": r_after.status_code,
                        "active_children_after": active_cancel,
                        "result": "PASS",
                    }
                )
                print(
                    f"[PASS] client_cancellation_mid_query: "
                    f"aborted in {dt_abort}s, drained in {dt_drain}s, "
                    f"followup HTTP {r_after.status_code}",
                    flush=True,
                )

            report["status"] = "PASS"
        finally:
            subprocess.run(
                ["docker", "rm", "-f", container_name],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            mgmt_server.should_exit = True
            gw_server.should_exit = True
            mgmt_thread.join(timeout=5)
            gw_thread.join(timeout=5)
            components.database.close()
            if previous_env is None:
                os.environ.pop(_DELAY_CONTROL_ENV, None)
            else:
                os.environ[_DELAY_CONTROL_ENV] = previous_env

    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--nginx-image",
        default=os.environ.get("ML_NGINX_BASE_IMAGE", DEFAULT_NGINX_IMAGE),
        help="Production-compatible Nginx unprivileged image.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Optional path to write the sanitized JSON qualification report.",
    )
    args = parser.parse_args()
    try:
        report = run_qualification(args.nginx_image)
    except Exception as error:
        failure_report = {
            "qualification": "catalog-discovery-runtime-proxy",
            "executed_at_utc": datetime.now(UTC).isoformat(),
            "source_revision": _git_revision(),
            "nginx_image": args.nginx_image,
            "status": "FAIL",
            "error_type": type(error).__name__,
            "error_message": str(error)[:200],
        }
        if args.output is not None:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(failure_report, indent=2) + "\n")
        print(json.dumps(failure_report, indent=2), flush=True)
        return 1

    serialized = json.dumps(report, indent=2) + "\n"
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized)
    print(serialized, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
