"""Reproducible real-Nginx + real-Management Catalog Discovery runtime qualification.

Exercises the production Nginx reverse-proxy template (non-root, read-only rootfs),
the actual Management FastAPI application, `CatalogService`, `DatabricksDiscoveryPolicy`,
the real spawned Databricks and shared Oracle/S3 runtime, and an isolated Gateway using
synthetic configuration and synthetic delayed metadata only. Never contacts an enterprise
Databricks workspace and never adds synthetic test hooks to production code.

Prerequisites:
    - Python 3.11+ with repository dependencies installed (fastapi, uvicorn, httpx).
    - Operational Docker daemon with access to `nginxinc/nginx-unprivileged:1.27-alpine`
      (or an approved mirror passed via `--nginx-image`).

Invocation:
    python -m scripts.qualify_catalog_runtime --output var/irh-pr03/catalog-runtime-final.json
"""

from __future__ import annotations

import argparse
import json
import math
import multiprocessing
import os
import re
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastapi import Header, HTTPException, Query

from bootstrap.ml_api import create_app as create_mgmt_app
from bootstrap.ml_config import MLSettings
from bootstrap.ml_gateway import create_app as create_gw_app
from bootstrap.ml_wiring import build_components
from scripts.catalog_native_qualification import (
    NATIVE_SCENARIOS,
    build_native_fixture,
    execute_native_scenarios,
)
from scripts.qualification_provenance import ProvenanceError, git_candidate_identity
from src.application.catalog.service import CatalogService
from src.domain.catalog.models import DiscoveryScope, MetadataItem, MetadataQuery
from src.domain.ml import Actor, AuthenticationRequired
from src.infrastructure.catalog.databricks_metadata import (
    DEFAULT_DISCOVERY_CAPACITY,
    DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
    DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
    DatabricksMetadataProvider,
)
from src.infrastructure.catalog.native_runtime import MAX_RESPONSE_BYTES, NativeRuntime
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.deployment.endpoints import LocalEndpointResolver
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig
from src.infrastructure.persistence.ml_database import metadata

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_NGINX_IMAGE = "nginxinc/nginx-unprivileged:1.27-alpine"
_DELAY_CONTROL_ENV = "ML_CATALOG_QUAL_DELAY_CONTROL"

_SCRUBBED_ENV_PREFIXES = (
    "ML_",
    "APP_",
    "MLFLOW_",
    "DATABRICKS_",
    "AWS_",
    "OTEL_",
    "KUBERNETES_",
)

ALLOWED_FAILURE_STAGES = frozenset(
    {
        "preflight",
        "config_init",
        "components_init",
        "network_init",
        "management_start",
        "gateway_start",
        "container_start",
        "proxy_ready",
        "nginx_config_verify",
        "scenario",
        "cleanup",
    }
)

ALLOWED_ERROR_CATEGORIES = frozenset(
    {
        "DOCKER_UNAVAILABLE",
        "IMAGE_UNAVAILABLE",
        "PREFLIGHT_CONFLICT",
        "CONFIG_INIT_FAILED",
        "COMPONENTS_INIT_FAILED",
        "NETWORK_INIT_FAILED",
        "BRIDGE_BIND_UNAVAILABLE",
        "SERVER_START_FAILED",
        "CONTAINER_START_FAILED",
        "PROXY_NOT_READY",
        "NGINX_CONFIG_MISMATCH",
        "ISOLATION_VIOLATION",
        "SCENARIO_ASSERTION_FAILED",
        "REVOCATION_INFLIGHT_NOT_OBSERVED",
        "CLEANUP_INCOMPLETE",
        "INTERRUPTED",
        "INTERNAL_ERROR",
    }
)

LEGACY_SCENARIOS = frozenset(
    {
        "route_isolation_and_local_connections",
        "fast_query_1s",
        "slow_query_15s",
        "cold_start_45s",
        "cold_start_60s",
        "ordinary_mgmt_30s_timeout_preserved",
        "capacity_saturation",
        "hard_timeout_2s",
        "capacity_recovery_after_timeout",
        "mid_query_policy_revocation",
        "client_cancellation_mid_query",
    }
)


ALLOWED_SCENARIO_IDS = LEGACY_SCENARIOS | NATIVE_SCENARIOS


class QualificationError(RuntimeError):
    """Structured error carrying only bounded, allowlisted diagnostic fields."""

    def __init__(
        self,
        stage: str,
        category: str,
        *,
        scenario_id: str | None = None,
    ) -> None:
        self.stage = stage if stage in ALLOWED_FAILURE_STAGES else "scenario"
        self.category = category if category in ALLOWED_ERROR_CATEGORIES else "INTERNAL_ERROR"
        self.scenario_id = scenario_id if scenario_id in ALLOWED_SCENARIO_IDS else None
        super().__init__(f"{self.stage}:{self.category}")


@dataclass
class CleanupStatus:
    """Explicit ownership and verification state for all task-owned resources."""

    container_removed: bool | None = None
    network_removed: bool | None = None
    mgmt_server_stopped: bool | None = None
    gw_server_stopped: bool | None = None
    mgmt_db_closed: bool | None = None
    gw_db_closed: bool | None = None
    active_children_after: int = 0
    verified: bool = False

    def finalize(self) -> None:
        self.active_children_after = len(multiprocessing.active_children())
        self.verified = (
            self.active_children_after == 0
            and self.container_removed is not False
            and self.network_removed is not False
            and self.mgmt_server_stopped is not False
            and self.gw_server_stopped is not False
            and self.mgmt_db_closed is not False
            and self.gw_db_closed is not False
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "verified": self.verified,
            "container_removed": self.container_removed,
            "network_removed": self.network_removed,
            "mgmt_server_stopped": self.mgmt_server_stopped,
            "gw_server_stopped": self.gw_server_stopped,
            "mgmt_db_closed": self.mgmt_db_closed,
            "gw_db_closed": self.gw_db_closed,
            "active_children_after": self.active_children_after,
        }


class _SyntheticIdentity:
    """Per-run token-gated synthetic identity; rejects unauthenticated or foreign callers."""

    def __init__(self, expected_token: str) -> None:
        self._expected_token = expected_token

    def _verify(self, token: str) -> Actor:
        if not token or not secrets.compare_digest(token, self._expected_token):
            raise AuthenticationRequired("Invalid qualification token")
        return Actor("synthetic-tenant", "synthetic-actor", frozenset({"ml:catalog:read"}))

    async def resolve(self, token: str) -> Actor:
        return self._verify(token)

    def authenticate(self, token: str) -> Actor:
        return self._verify(token)

    async def ready(self) -> bool:
        return True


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
    marker = control.get("started_marker")
    if isinstance(marker, str) and marker:
        Path(marker).write_text("in-flight")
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


@contextmanager
def _isolated_qualification_env(tmp_path: Path, control_path: Path) -> Iterator[None]:
    """Scrub ambient ML/cloud/telemetry variables and expose only disposable temp settings."""
    saved: dict[str, str | None] = {}
    for key in list(os.environ):
        if key.startswith(_SCRUBBED_ENV_PREFIXES):
            saved[key] = os.environ.pop(key)

    overrides = {
        "ML_DEPLOYMENT_ROLE": "gateway",
        "ML_MODEL_ENVIRONMENT": "dev",
        "ML_DATABASE_URL": f"sqlite:///{tmp_path / 'gw-ml.db'}",
        "ML_ARTIFACT_ROOT": str(tmp_path / "gw-artifacts"),
        "ML_DATASET_ROOT": str(tmp_path / "gw-datasets"),
        "ML_EXECUTION_ROOT": str(tmp_path / "gw-executions"),
        "ML_TRACKER_BACKEND": "local",
        "ML_SERVING_BACKEND": "local",
        "ML_TRAINING_BACKEND": "local",
        "ML_HEARTBEAT_SECONDS": "1",
        "ML_STALE_AFTER_SECONDS": "4",
        _DELAY_CONTROL_ENV: str(control_path),
    }
    for key, value in overrides.items():
        saved.setdefault(key, None)
        os.environ[key] = value
    try:
        yield
    finally:
        for key, previous in saved.items():
            if previous is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = previous


def _run_cmd(
    args: list[str],
    *,
    timeout: float,
    stage: str,
    category: str,
    check: bool = True,
    cwd: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            args,
            cwd=cwd,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise QualificationError(stage, category) from None
    if check and result.returncode != 0:
        raise QualificationError(stage, category)
    return result


def _git_revision() -> str | None:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=5.0,
            check=False,
        )
        if result.returncode == 0:
            rev = result.stdout.strip()
            return rev or None
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _free_port(bind_ip: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((bind_ip, 0))
        return int(sock.getsockname()[1])


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    tmp = path.with_suffix(f".tmp.{secrets.token_hex(4)}")
    tmp.write_text(json.dumps(payload))
    os.replace(tmp, path)


def _close_database(database: Any, cleanup: CleanupStatus, role: str) -> None:
    closed = True
    try:
        database.close()
    except Exception:
        closed = False
    if role == "mgmt":
        cleanup.mgmt_db_closed = closed
    else:
        cleanup.gw_db_closed = closed


def _stop_server(
    server: uvicorn.Server,
    thread: threading.Thread,
    cleanup: CleanupStatus,
    role: str,
) -> None:
    stopped = False
    try:
        server.should_exit = True
        if thread.is_alive():
            thread.join(timeout=5.0)
        stopped = not thread.is_alive()
    except Exception:
        stopped = False
    if role == "mgmt":
        cleanup.mgmt_server_stopped = stopped
    else:
        cleanup.gw_server_stopped = stopped


def _start_server(
    app: Any,
    host: str,
    port: int,
    stack: ExitStack,
    cleanup: CleanupStatus,
    *,
    role: str,
    stage: str,
) -> None:
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    stack.callback(_stop_server, server, thread, cleanup, role)
    try:
        thread.start()
    except RuntimeError:
        raise QualificationError(stage, "SERVER_START_FAILED") from None
    deadline = time.monotonic() + 15.0
    while not server.started and thread.is_alive() and time.monotonic() < deadline:
        time.sleep(0.05)
    if not server.started:
        raise QualificationError(stage, "SERVER_START_FAILED")


def _remove_container(container_name: str, cleanup: CleanupStatus) -> None:
    try:
        subprocess.run(
            ["docker", "rm", "-f", container_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=20.0,
            check=False,
        )
        check = subprocess.run(
            [
                "docker",
                "ps",
                "-a",
                "--filter",
                f"name=^{container_name}$",
                "--format",
                "{{.ID}}",
            ],
            text=True,
            capture_output=True,
            timeout=15.0,
            check=False,
        )
        cleanup.container_removed = check.returncode == 0 and not check.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        cleanup.container_removed = False


def _remove_network(network_name: str, cleanup: CleanupStatus) -> None:
    try:
        subprocess.run(
            ["docker", "network", "rm", network_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=20.0,
            check=False,
        )
        check = subprocess.run(
            [
                "docker",
                "network",
                "ls",
                "--filter",
                f"name=^{network_name}$",
                "--format",
                "{{.ID}}",
            ],
            text=True,
            capture_output=True,
            timeout=15.0,
            check=False,
        )
        cleanup.network_removed = check.returncode == 0 and not check.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        cleanup.network_removed = False


def _create_task_network(network_name: str, stack: ExitStack, cleanup: CleanupStatus) -> str:
    stack.callback(_remove_network, network_name, cleanup)
    _run_cmd(
        ["docker", "network", "create", "--driver", "bridge", network_name],
        timeout=20.0,
        stage="network_init",
        category="NETWORK_INIT_FAILED",
    )
    inspected = _run_cmd(
        [
            "docker",
            "network",
            "inspect",
            network_name,
            "--format",
            "{{(index .IPAM.Config 0).Gateway}}",
        ],
        timeout=15.0,
        stage="network_init",
        category="NETWORK_INIT_FAILED",
    )
    bridge_ip = inspected.stdout.strip()
    if not bridge_ip:
        raise QualificationError("network_init", "NETWORK_INIT_FAILED")
    return bridge_ip


def _build_isolated_gateway_app(
    tmp_path: Path,
    identity: _SyntheticIdentity,
    stack: ExitStack,
    cleanup: CleanupStatus,
) -> tuple[Any, Any]:
    """Construct Gateway using strictly temporary synthetic settings and injected components."""
    gw_settings = MLSettings(
        role="gateway",
        environment="dev",
        database_url=f"sqlite:///{tmp_path / 'gw-ml.db'}",
        dataset_root=tmp_path / "gw-datasets",
        artifact_root=tmp_path / "gw-artifacts",
        execution_root=tmp_path / "gw-executions",
        tracker_backend="local",
        serving_backend="local",
        training_backend="local",
        heartbeat_seconds=1,
        stale_after=4,
    )
    gw_components = build_components(gw_settings)
    stack.callback(_close_database, gw_components.database, cleanup, "gw")
    metadata.create_all(gw_components.database.engine)
    resolver = LocalEndpointResolver(gw_settings.execution_root / "serving")
    gw_app = create_gw_app(
        components=gw_components,
        identity=identity,
        resolver=resolver,
        endpoint_discovery=None,
    )
    return gw_app, gw_components


def _start_nginx_container(
    *,
    container_name: str,
    network_name: str,
    nginx_image: str,
    bridge_ip: str,
    mgmt_port: int,
    gw_port: int,
    proxy_port: int,
    stack: ExitStack,
    cleanup: CleanupStatus,
) -> None:
    stack.callback(_remove_container, container_name, cleanup)
    docker_cmd = [
        "docker",
        "run",
        "-d",
        "--rm",
        "--name",
        container_name,
        "--network",
        network_name,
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
    _run_cmd(
        docker_cmd,
        timeout=30.0,
        stage="container_start",
        category="CONTAINER_START_FAILED",
    )


def _wait_proxy_ready(base_url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    with httpx.Client(base_url=base_url, timeout=2.0, trust_env=False) as probe:
        while time.monotonic() < deadline:
            try:
                mgmt = probe.get("/mgmt/api/v1/platform/info")
                gw = probe.get("/gateway/health/live")
                if mgmt.status_code == 200 and gw.status_code == 200:
                    return
            except Exception:
                pass
            time.sleep(0.2)
    raise QualificationError("proxy_ready", "PROXY_NOT_READY")


def _preflight_docker(nginx_image: str, container_name: str, network_name: str) -> None:
    _run_cmd(
        ["docker", "version", "--format", "{{.Server.Version}}"],
        timeout=15.0,
        stage="preflight",
        category="DOCKER_UNAVAILABLE",
    )
    _run_cmd(
        ["docker", "image", "inspect", nginx_image],
        timeout=15.0,
        stage="preflight",
        category="IMAGE_UNAVAILABLE",
    )
    existing_container = _run_cmd(
        [
            "docker",
            "ps",
            "-a",
            "--filter",
            f"name=^{container_name}$",
            "--format",
            "{{.ID}}",
        ],
        timeout=15.0,
        stage="preflight",
        category="DOCKER_UNAVAILABLE",
    )
    if existing_container.stdout.strip():
        raise QualificationError("preflight", "PREFLIGHT_CONFLICT")
    existing_network = _run_cmd(
        [
            "docker",
            "network",
            "ls",
            "--filter",
            f"name=^{network_name}$",
            "--format",
            "{{.ID}}",
        ],
        timeout=15.0,
        stage="preflight",
        category="DOCKER_UNAVAILABLE",
    )
    if existing_network.stdout.strip():
        raise QualificationError("preflight", "PREFLIGHT_CONFLICT")


@dataclass
class _RunState:
    stage: str = "preflight"
    scenario_id: str | None = None


def _require_scenario(
    condition: bool, scenario_id: str, category: str = "SCENARIO_ASSERTION_FAILED"
) -> None:
    if not condition:
        raise QualificationError("scenario", category, scenario_id=scenario_id)


def _execute_scenarios(
    *,
    base_url: str,
    headers: dict[str, str],
    control_path: Path,
    policy_path: Path,
    grant_payload: dict[str, Any],
    marker_path: Path,
    mgmt_app: Any,
    catalog_service: CatalogService,
    short_service: CatalogService,
    report: dict[str, Any],
    run_state: _RunState,
) -> None:
    with httpx.Client(base_url=base_url, timeout=130.0, trust_env=False) as client:
        # 1. Local connections, per-run token enforcement, route isolation & security headers
        sid = "route_isolation_and_local_connections"
        run_state.scenario_id = sid
        r_unauth = client.get("/mgmt/api/v1/catalog/connections")
        _require_scenario(r_unauth.status_code == 401, sid, "ISOLATION_VIOLATION")
        r_wrong = client.get(
            "/mgmt/api/v1/catalog/connections", headers={"Authorization": "Bearer wrong-token"}
        )
        _require_scenario(r_wrong.status_code == 401, sid, "ISOLATION_VIOLATION")
        r_delay_unauth = client.get("/mgmt/api/v1/qual-ordinary-delay?seconds=0")
        _require_scenario(r_delay_unauth.status_code == 401, sid, "ISOLATION_VIOLATION")
        r_delay_oob = client.get("/mgmt/api/v1/qual-ordinary-delay?seconds=999", headers=headers)
        _require_scenario(r_delay_oob.status_code == 422, sid, "ISOLATION_VIOLATION")
        r_gw_info = client.get("/gateway/api/v1/platform/info")
        _require_scenario(
            r_gw_info.status_code == 200 and r_gw_info.json().get("identity") is None,
            sid,
            "ISOLATION_VIOLATION",
        )
        r_conn = client.get("/mgmt/api/v1/catalog/connections", headers=headers)
        _require_scenario(
            r_conn.status_code == 200 and r_conn.json()["items"] == ["warehouse"], sid
        )
        _require_scenario(
            r_conn.headers.get("x-content-type-options") == "nosniff"
            and r_conn.headers.get("x-frame-options") == "DENY"
            and r_conn.headers.get("referrer-policy") == "no-referrer",
            sid,
        )
        for unknown in ("/mgmt/unknown", "/gateway/unknown", "/api/v1/catalog/connections"):
            ru = client.get(unknown, headers=headers)
            _require_scenario(ru.status_code == 404 and ru.json().get("source") == "proxy", sid)
        report["scenarios"].append({"name": sid, "status": 200, "result": "PASS"})
        print(f"[PASS] {sid}", flush=True)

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
            run_state.scenario_id = name
            _atomic_write_json(control_path, {"delay_seconds": delay_s})
            t0 = time.monotonic()
            resp = client.get(path, params=params, headers=headers)
            dt = round(time.monotonic() - t0, 2)
            _require_scenario(
                resp.status_code == 200 and resp.json()["items"][0]["name"] == expected_item,
                name,
            )
            active_after = len(multiprocessing.active_children())
            _require_scenario(active_after == 0, name)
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
        sid = "ordinary_mgmt_30s_timeout_preserved"
        run_state.scenario_id = sid
        t0 = time.monotonic()
        r_ord = client.get("/mgmt/api/v1/qual-ordinary-delay?seconds=35", headers=headers)
        dt_ord = round(time.monotonic() - t0, 2)
        _require_scenario(r_ord.status_code == 504 and 28.0 <= dt_ord <= 34.0, sid)
        report["scenarios"].append(
            {
                "name": sid,
                "configured_budget_s": 30,
                "status": r_ord.status_code,
                "elapsed_s": dt_ord,
                "result": "PASS",
            }
        )
        print(f"[PASS] {sid}: HTTP {r_ord.status_code} in {dt_ord}s", flush=True)

        # 7. Capacity saturation (capacity=2 -> 3rd gets 429 CAPACITY_EXCEEDED)
        sid = "capacity_saturation"
        run_state.scenario_id = sid
        _atomic_write_json(control_path, {"delay_seconds": 3.0})
        with ThreadPoolExecutor(3) as pool:
            f1 = pool.submit(client.get, "/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
            f2 = pool.submit(client.get, "/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
            time.sleep(0.5)
            t0 = time.monotonic()
            r_third = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
            dt_cap = round(time.monotonic() - t0, 2)
            _require_scenario(
                r_third.status_code == 429 and r_third.json().get("code") == "CAPACITY_EXCEEDED",
                sid,
            )
            _require_scenario(
                f1.result().status_code == 200 and f2.result().status_code == 200, sid
            )
        active_cap = len(multiprocessing.active_children())
        _require_scenario(active_cap == 0, sid)
        report["scenarios"].append(
            {
                "name": sid,
                "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                "status": r_third.status_code,
                "elapsed_s": dt_cap,
                "active_children_after": active_cap,
                "result": "PASS",
            }
        )
        print(f"[PASS] {sid}: 3rd got HTTP {r_third.status_code} in {dt_cap}s", flush=True)

        # 8-9. Hard timeout (2s deadline vs 30s delay) + immediate capacity recovery
        mgmt_app.state.catalog_service = short_service
        try:
            sid = "hard_timeout_2s"
            run_state.scenario_id = sid
            _atomic_write_json(control_path, {"delay_seconds": 30.0})
            t0 = time.monotonic()
            r_to = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
            dt_to = round(time.monotonic() - t0, 2)
            _require_scenario(
                r_to.status_code == 504
                and r_to.json().get("code") == "CATALOG_TIMEOUT"
                and r_to.json().get("retryable") is True,
                sid,
            )
            active_to = len(multiprocessing.active_children())
            _require_scenario(active_to == 0, sid)
            report["scenarios"].append(
                {
                    "name": sid,
                    "configured_budget_s": 2.0,
                    "status": r_to.status_code,
                    "elapsed_s": dt_to,
                    "active_children_after": active_to,
                    "result": "PASS",
                }
            )
            print(f"[PASS] {sid}: HTTP {r_to.status_code} in {dt_to}s", flush=True)

            sid = "capacity_recovery_after_timeout"
            run_state.scenario_id = sid
            _atomic_write_json(control_path, {"delay_seconds": 0.2})
            t0 = time.monotonic()
            r_rec = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
            dt_rec = round(time.monotonic() - t0, 2)
            _require_scenario(
                r_rec.status_code == 200 and r_rec.json()["items"][0]["name"] == "synthetic",
                sid,
            )
            active_rec = len(multiprocessing.active_children())
            _require_scenario(active_rec == 0, sid)
            report["scenarios"].append(
                {
                    "name": sid,
                    "configured_budget_s": 2.0,
                    "status": r_rec.status_code,
                    "elapsed_s": dt_rec,
                    "active_children_after": active_rec,
                    "result": "PASS",
                }
            )
            print(f"[PASS] {sid}: HTTP {r_rec.status_code} in {dt_rec}s", flush=True)
        finally:
            mgmt_app.state.catalog_service = catalog_service

        # 10. Mid-query atomic policy revocation (synchronized after in-flight confirmation)
        sid = "mid_query_policy_revocation"
        run_state.scenario_id = sid
        if marker_path.exists():
            marker_path.unlink()
        _atomic_write_json(
            control_path,
            {"delay_seconds": 2.5, "started_marker": str(marker_path)},
        )
        with ThreadPoolExecutor(1) as pool:
            t0 = time.monotonic()
            f_rev = pool.submit(
                client.get,
                "/mgmt/api/v1/catalog/warehouse/tables",
                params={"catalog": "synthetic", "schema": "fdc"},
                headers=headers,
            )
            inflight_deadline = time.monotonic() + 10.0
            while not marker_path.exists() and time.monotonic() < inflight_deadline:
                time.sleep(0.05)
            observed_in_flight = marker_path.exists()
            _require_scenario(observed_in_flight, sid, "REVOCATION_INFLIGHT_NOT_OBSERVED")
            _atomic_write_json(policy_path, {"contract": "databricks-discovery-v1", "grants": []})
            r_rev = f_rev.result()
            dt_rev = round(time.monotonic() - t0, 2)
        _atomic_write_json(control_path, {"delay_seconds": 0.0})
        _atomic_write_json(policy_path, grant_payload)
        _require_scenario(r_rev.status_code == 403 and "trace" not in r_rev.text, sid)
        active_rev = len(multiprocessing.active_children())
        _require_scenario(active_rev == 0, sid)
        report["scenarios"].append(
            {
                "name": sid,
                "configured_budget_s": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
                "observed_in_flight": observed_in_flight,
                "status": r_rev.status_code,
                "elapsed_s": dt_rev,
                "disclosed": False,
                "active_children_after": active_rev,
                "result": "PASS",
            }
        )
        print(
            f"[PASS] {sid}: HTTP {r_rev.status_code} in {dt_rev}s (in_flight=true)",
            flush=True,
        )

        # 11. Client cancellation (disconnect) mid-query + bounded cleanup
        sid = "client_cancellation_mid_query"
        run_state.scenario_id = sid
        _atomic_write_json(control_path, {"delay_seconds": 2.5})
        t0 = time.monotonic()
        aborted = False
        try:
            httpx.get(
                f"{base_url}/mgmt/api/v1/catalog/warehouse/catalogs",
                headers=headers,
                timeout=0.7,
                trust_env=False,
            )
        except httpx.ReadTimeout:
            aborted = True
        dt_abort = round(time.monotonic() - t0, 2)
        _require_scenario(aborted, sid)
        drain_deadline = time.monotonic() + 8.0
        while multiprocessing.active_children() and time.monotonic() < drain_deadline:
            time.sleep(0.1)
        active_cancel = len(multiprocessing.active_children())
        _require_scenario(active_cancel == 0, sid)
        dt_drain = round(time.monotonic() - t0, 2)
        _atomic_write_json(control_path, {"delay_seconds": 0.1})
        r_after = client.get("/mgmt/api/v1/catalog/warehouse/catalogs", headers=headers)
        _require_scenario(r_after.status_code == 200, sid)
        report["scenarios"].append(
            {
                "name": sid,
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
            f"[PASS] {sid}: aborted in {dt_abort}s, drained in {dt_drain}s, "
            f"followup HTTP {r_after.status_code}",
            flush=True,
        )


def _complete_scenario_report(rows: list[dict[str, Any]]) -> bool:
    if len(rows) != len(ALLOWED_SCENARIO_IDS):
        return False
    if {row["name"] for row in rows if row.get("result") == "PASS"} != ALLOWED_SCENARIO_IDS:
        return False
    for row in rows:
        name = row["name"]
        if name not in NATIVE_SCENARIOS:
            continue
        if row.get("cleanup_verified") is not True:
            return False
        if name.endswith("_disconnect") and not (
            row.get("worker_start_verified") is True
            and row.get("physical_exit_verified") is True
            and row.get("peer_completed") is True
            and row.get("recovery_status") == 200
        ):
            return False
        if name.endswith("_timeout_recovery") and not (
            row.get("worker_start_verified") is True
            and row.get("physical_exit_verified") is True
            and row.get("status") == 504
            and row.get("recovery_status") == 200
        ):
            return False
        if name == "native_shared_capacity_saturation" and not (
            row.get("worker_start_verified") is True
            and row.get("owned_workers") == 2
            and row.get("third_worker_dispatched") is False
            and row.get("status") == 429
            and row.get("code") == "CAPACITY_EXCEEDED"
        ):
            return False
    return True


def execute_qualification(nginx_image: str) -> tuple[dict[str, Any], int]:
    """Run full proxy qualification with bounded lifecycle cleanup and safe diagnostics."""
    token = secrets.token_hex(6)
    container_name = f"ml-catalog-qual-{token}"
    network_name = f"ml-catalog-qual-net-{token}"
    cleanup = CleanupStatus()
    native_runtime = NativeRuntime()

    try:
        tree_id = git_candidate_identity(ROOT)["git_tree_id"]
    except ProvenanceError:
        tree_id = None
    report: dict[str, Any] = {
        "qualification": "catalog-discovery-runtime-proxy",
        "executed_at_utc": datetime.now(UTC).isoformat(),
        "source_revision": _git_revision(),
        "git_tree_id": tree_id,
        "required_scenarios": sorted(ALLOWED_SCENARIO_IDS),
        "nginx_image": nginx_image,
        "budgets": {
            "provider_timeout_seconds": DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
            "sql_timeout_seconds": DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
            "capacity": DEFAULT_DISCOVERY_CAPACITY,
            "nginx_catalog_read_timeout_seconds": 110,
            "native_capacity": 2,
            "native_timeout_seconds": native_runtime.timeout,
            "native_max_response_bytes": MAX_RESPONSE_BYTES,
            "nginx_management_default_read_timeout_seconds": 30,
        },
        "rendered_nginx_verified": False,
        "scenarios": [],
        "status": "FAIL",
        "exit_code": 1,
    }

    run_state = _RunState()
    failure_stage: str | None = None
    error_category: str | None = None
    scenario_id: str | None = None
    exit_code = 0

    try:
        _preflight_docker(nginx_image, container_name, network_name)

        with ExitStack() as stack:
            run_state.stage = "config_init"
            tmp_dir = stack.enter_context(tempfile.TemporaryDirectory(prefix="ml-catalog-qual-"))
            tmp_path = Path(tmp_dir)
            control_path = tmp_path / "delay-control.json"
            marker_path = tmp_path / "revocation-inflight.marker"
            _atomic_write_json(control_path, {"delay_seconds": 0.0})
            stack.enter_context(_isolated_qualification_env(tmp_path, control_path))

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

            run_state.stage = "components_init"
            mgmt_settings = MLSettings(
                role="management",
                environment="dev",
                database_url=f"sqlite:///{tmp_path / 'ml.db'}",
                dataset_root=tmp_path / "datasets",
                artifact_root=tmp_path / "artifacts",
                execution_root=tmp_path / "executions",
                tracker_backend="local",
                serving_backend="local",
                training_backend="local",
                heartbeat_seconds=1,
                stale_after=4,
            )
            mgmt_components = build_components(mgmt_settings)
            stack.callback(_close_database, mgmt_components.database, cleanup, "mgmt")
            metadata.create_all(mgmt_components.database.engine)

            auth_token = secrets.token_urlsafe(32)
            identity = _SyntheticIdentity(auth_token)
            gw_app, _gw_components = _build_isolated_gateway_app(tmp_path, identity, stack, cleanup)

            connections = {
                "warehouse": ConnectionConfig(
                    "dbc-synthetic.cloud.databricks.com",
                    "/sql/1.0/warehouses/abcd",
                    access_token_env="ML_DISCOVERY_DATABRICKS_TOKEN",
                )
            }
            policy = DatabricksDiscoveryPolicy(
                connections, lambda: json.loads(policy_path.read_text())
            )
            provider = DatabricksMetadataProvider(connections, fetch=synthetic_delayed_fetch)
            if (
                provider.timeout != DEFAULT_DISCOVERY_TIMEOUT_SECONDS
                or provider.sql_timeout != DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS
            ):
                raise QualificationError("components_init", "COMPONENTS_INIT_FAILED")
            catalog_service = CatalogService(policy, provider)

            short_provider = DatabricksMetadataProvider(
                connections, timeout=2.0, capacity=1, fetch=synthetic_delayed_fetch
            )
            short_service = CatalogService(policy, short_provider)

            native_directory = tmp_path / "native"
            native_catalog = build_native_fixture(native_directory, native_runtime)
            mgmt_app = create_mgmt_app(
                services=mgmt_components.services,
                identity=identity,
                catalog_service=catalog_service,
                native_catalog=native_catalog,
            )

            # Harness-only endpoint on disposable test app to prove ordinary Management keeps 30s
            @mgmt_app.get("/api/v1/qual-ordinary-delay")
            def _ordinary_delay(
                seconds: float = Query(35.0, ge=0.0, le=40.0),
                authorization: str | None = Header(default=None),
            ) -> dict[str, str]:
                if not authorization or not authorization.startswith("Bearer "):
                    raise HTTPException(status_code=401, detail="Authentication required")
                try:
                    identity.authenticate(authorization[len("Bearer ") :])
                except AuthenticationRequired:
                    raise HTTPException(status_code=401, detail="Authentication required") from None
                if not math.isfinite(seconds) or not 0.0 <= seconds <= 40.0:
                    raise HTTPException(status_code=422, detail="Invalid delay seconds")
                time.sleep(seconds)
                return {"status": "completed"}

            run_state.stage = "network_init"
            bridge_ip = _create_task_network(network_name, stack, cleanup)
            try:
                mgmt_port = _free_port(bridge_ip)
                gw_port = _free_port(bridge_ip)
            except OSError:
                raise QualificationError("network_init", "BRIDGE_BIND_UNAVAILABLE") from None
            proxy_port = _free_port("127.0.0.1")

            run_state.stage = "management_start"
            _start_server(
                mgmt_app,
                bridge_ip,
                mgmt_port,
                stack,
                cleanup,
                role="mgmt",
                stage="management_start",
            )

            run_state.stage = "gateway_start"
            _start_server(
                gw_app,
                bridge_ip,
                gw_port,
                stack,
                cleanup,
                role="gw",
                stage="gateway_start",
            )
            if getattr(gw_app.state, "endpoint_discovery", None) is not None:
                raise QualificationError("gateway_start", "ISOLATION_VIOLATION")

            run_state.stage = "container_start"
            _start_nginx_container(
                container_name=container_name,
                network_name=network_name,
                nginx_image=nginx_image,
                bridge_ip=bridge_ip,
                mgmt_port=mgmt_port,
                gw_port=gw_port,
                proxy_port=proxy_port,
                stack=stack,
                cleanup=cleanup,
            )

            observed_image = _run_cmd(
                ["docker", "inspect", "-f", "{{.Image}}", container_name],
                timeout=15.0,
                stage="container_start",
                category="CONTAINER_START_FAILED",
            ).stdout.strip()
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", observed_image):
                raise QualificationError("container_start", "CONTAINER_START_FAILED")
            report["nginx_observed_image_id"] = observed_image
            base_url = f"http://127.0.0.1:{proxy_port}"
            headers = {"Authorization": f"Bearer {auth_token}"}

            run_state.stage = "proxy_ready"
            _wait_proxy_ready(base_url)

            run_state.stage = "nginx_config_verify"
            rendered = _run_cmd(
                ["docker", "exec", container_name, "cat", "/tmp/nginx-conf.d/default.conf"],
                timeout=15.0,
                stage="nginx_config_verify",
                category="NGINX_CONFIG_MISMATCH",
            )
            rendered_conf = rendered.stdout
            if not (
                "location = /mgmt/api/v1/catalog/connections" in rendered_conf
                and "location ^~ /mgmt/api/v1/catalog/" in rendered_conf
                and "proxy_read_timeout 110s;" in rendered_conf
                and "proxy_read_timeout 30s;" in rendered_conf
                and "proxy_read_timeout 60s;" in rendered_conf
            ):
                raise QualificationError("nginx_config_verify", "NGINX_CONFIG_MISMATCH")
            report["rendered_nginx_verified"] = True

            run_state.stage = "scenario"
            _execute_scenarios(
                base_url=base_url,
                headers=headers,
                control_path=control_path,
                policy_path=policy_path,
                grant_payload=grant_payload,
                marker_path=marker_path,
                mgmt_app=mgmt_app,
                catalog_service=catalog_service,
                short_service=short_service,
                report=report,
                run_state=run_state,
            )

            def begin_native(name: str) -> None:
                run_state.scenario_id = name

            try:
                execute_native_scenarios(
                    origin=base_url,
                    headers=headers,
                    app=mgmt_app,
                    directory=native_directory,
                    report=report,
                    begin=begin_native,
                )
            except (AssertionError, httpx.HTTPError, OSError, ValueError):
                raise QualificationError(
                    "scenario", "SCENARIO_ASSERTION_FAILED", scenario_id=run_state.scenario_id
                ) from None
    except QualificationError as error:
        failure_stage = error.stage
        error_category = error.category
        scenario_id = error.scenario_id
        exit_code = 1
    except KeyboardInterrupt:
        failure_stage = run_state.stage
        error_category = "INTERRUPTED"
        scenario_id = run_state.scenario_id
        exit_code = 130
    except Exception:
        failure_stage = run_state.stage
        error_category = "INTERNAL_ERROR"
        scenario_id = run_state.scenario_id
        exit_code = 1
    finally:
        cleanup.finalize()

    report["cleanup"] = cleanup.as_dict()
    if exit_code == 0 and not cleanup.verified:
        failure_stage = "cleanup"
        error_category = "CLEANUP_INCOMPLETE"
        exit_code = 1

    completed = [row["name"] for row in report["scenarios"] if row.get("result") == "PASS"]
    if exit_code == 0 and not _complete_scenario_report(report["scenarios"]):
        failure_stage, error_category, exit_code = "scenario", "SCENARIO_ASSERTION_FAILED", 1
    report["missing_scenarios"] = sorted(ALLOWED_SCENARIO_IDS - set(completed))
    if exit_code == 0:
        report["status"] = "PASS"
        report["exit_code"] = 0
    else:
        report["status"] = "FAIL"
        report["exit_code"] = exit_code
        report["failure_stage"] = failure_stage
        report["error_category"] = error_category
        report["scenario_id"] = scenario_id

    return report, exit_code


def main(argv: list[str] | None = None) -> int:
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
    args = parser.parse_args(argv)
    report, exit_code = execute_qualification(args.nginx_image)
    serialized = json.dumps(report, indent=2) + "\n"
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized)
    print(serialized, flush=True)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
