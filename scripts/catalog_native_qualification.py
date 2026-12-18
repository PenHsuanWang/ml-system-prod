"""Controlled provider edges and HTTP witnesses for the Catalog Nginx runner."""

from __future__ import annotations

import json
import multiprocessing
import os
import socket
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from functools import partial
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx

from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.domain.catalog.models import DiscoveryTimeout, MetadataItem
from src.domain.catalog.native import (
    ObjectListingQuery,
    ObjectMetadata,
    ObjectPage,
    OracleQuery,
    OracleScope,
)
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.native_runtime import NativeRuntime

ROOT = "/mgmt/api/v1/catalog/native"
BUCKET = "fixture-bucket"
KEY = "scope/trace+literal"
TABLE = "MEASURE_TRACE"
TIMEOUT = 5
OPERATIONS = {
    "oracle_lookup": ("oracle/{ref}/table", {"owner": "APP", "table": TABLE}),
    "oracle_search": ("oracle/{ref}/tables/search", {"owner": "APP", "prefix": "MEASURE_"}),
    "s3_lookup": ("s3/{ref}/object", {"bucket": BUCKET, "key": KEY}),
    "s3_search": (
        "s3/{ref}/objects/search",
        {
            "bucket": BUCKET,
            "prefix": "scope/",
            "name_prefix": "trace+",
        },
    ),
}
NATIVE_SCENARIOS = frozenset(
    {
        "native_route_admission_and_isolation",
        "native_shared_capacity_saturation",
        *(f"{operation}_disconnect" for operation in OPERATIONS),
        "oracle_native_timeout_recovery",
        "s3_native_timeout_recovery",
        "native_policy_revocation",
    }
)


def _gate(marker: Path, deadline: float) -> None:
    temp = marker.with_suffix(".new")
    temp.write_text(str(os.getpid()), encoding="ascii")
    temp.replace(marker)
    if marker.name.endswith("-reader"):
        return
    while not marker.with_suffix(".release").exists():
        if time.monotonic() >= deadline:
            raise DiscoveryTimeout("Controlled native worker deadline")
        time.sleep(0.02)


def _oracle_edge(marker: Path, deadline: float) -> dict[str, Any]:
    _gate(marker, deadline)
    return {"items": [asdict(MetadataItem(TABLE))]}


def _s3_edge(marker: Path, deadline: float) -> dict[str, Any]:
    _gate(marker, deadline)
    return asdict(ObjectPage((), (ObjectMetadata(KEY, 1, None, None),), None))


@dataclass
class OracleEdge:
    directory: Path
    runtime: NativeRuntime

    def fetch(
        self,
        connection: str,
        query: OracleQuery,
        scopes: tuple[OracleScope, ...],
        cancelled: Callable[[], bool],
    ) -> tuple[MetadataItem, ...]:
        result = self.runtime.run(
            partial(_oracle_edge, self.directory / f"oracle-{connection}"), cancelled
        )
        return tuple(MetadataItem(**item) for item in result["items"])


@dataclass
class S3Edge:
    directory: Path
    runtime: NativeRuntime

    def fetch(
        self,
        connection: str,
        query: ObjectListingQuery,
        token: str | None,
        cancelled: Callable[[], bool],
    ) -> ObjectPage:
        result = self.runtime.run(partial(_s3_edge, self.directory / f"s3-{connection}"), cancelled)
        return ObjectPage((), tuple(ObjectMetadata(**item) for item in result["objects"]), None)


def build_native_fixture(directory: Path, runtime: NativeRuntime) -> NativeCatalog:
    """Keep real policy, routes, Application Services and one shared spawned runtime."""
    directory.mkdir(mode=0o700)
    refs = dict.fromkeys(("reader", "held", "peer"))
    scopes = {
        "oracle": {"owner": "APP", "table": TABLE, "columns": ["ID"]},
        "s3": {"bucket": BUCKET, "prefix": "scope/", "operations": ["list"]},
    }
    for provider, scope in scopes.items():
        (directory / f"{provider}.json").write_text(
            json.dumps(
                {
                    "contract": f"{provider}-discovery-v1",
                    "grants": [
                        {
                            "tenant_id": "synthetic-tenant",
                            "actor_ids": ["synthetic-actor"],
                            "connection_ref": ref,
                            "scope": scope,
                        }
                        for ref in refs
                    ],
                }
            )
        )

    def read(provider: str) -> dict[str, object]:
        return json.loads((directory / f"{provider}.json").read_text())

    return NativeCatalog(
        OracleDiscovery(
            FileDiscoveryPolicy("oracle-discovery-v1", refs, lambda: read("oracle"), oracle_scope),
            OracleEdge(directory, runtime),
        ),
        S3Discovery(
            FileDiscoveryPolicy("s3-discovery-v1", refs, lambda: read("s3"), object_scope),
            S3Edge(directory, runtime),
        ),
    )


def _children() -> set[int]:
    return {child.pid for child in multiprocessing.active_children() if child.pid is not None}


def _wait(predicate: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 4
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError("Native worker lifecycle witness missing")
        time.sleep(0.02)


def _started(marker: Path, initial: set[int]) -> int:
    _wait(marker.is_file)
    pid = int(marker.read_text(encoding="ascii"))
    assert pid not in initial and pid in _children()
    return pid


def _route(operation: str, ref: str) -> tuple[str, dict[str, str]]:
    path, params = OPERATIONS[operation]
    return f"{ROOT}/{path.format(ref=ref)}", params


@contextmanager
def _held_socket(
    origin: str,
    operation: str,
    ref: str,
    headers: dict[str, str],
) -> Iterator[socket.socket]:
    address = urlsplit(origin)
    assert address.hostname == "127.0.0.1" and address.port is not None
    path, params = _route(operation, ref)
    with socket.create_connection((address.hostname, address.port), timeout=5) as conn:
        request = (
            f"GET {path}?{urlencode(params)} HTTP/1.1\r\nHost: {address.netloc}\r\n"
            f"Authorization: {headers['Authorization']}\r\nConnection: close\r\n\r\n"
        )
        conn.sendall(request.encode("ascii"))
        yield conn


def _positive(response: httpx.Response, operation: str) -> None:
    assert response.status_code == 200
    data = response.json()
    oracle = operation.startswith("oracle")
    field, value = ("name", TABLE) if oracle else ("key", KEY)
    if operation.endswith("lookup"):
        assert data["status"] == "found" and data["item"][field] == value
    else:
        items = data["items" if oracle else "objects"]
        assert [item[field] for item in items] == [value]


def _http_error(response: httpx.Response, status: int, code: str) -> None:
    assert response.status_code == status and response.json().get("code") == code


def execute_native_scenarios(
    *,
    origin: str,
    headers: dict[str, str],
    app: Any,
    directory: Path,
    report: dict[str, Any],
    begin: Callable[[str], None],
) -> None:
    initial = _children()
    active_catalog = app.state.native_catalog
    with httpx.Client(base_url=origin, headers=headers, trust_env=False, timeout=12) as client:

        def get(operation: str, ref: str = "reader") -> httpx.Response:
            path, params = _route(operation, ref)
            return client.get(path, params=params)

        def finish(name: str, started: float, **evidence: Any) -> None:
            _wait(lambda: _children() == initial)
            report["scenarios"].append(
                {
                    "name": name,
                    "result": "PASS",
                    "cleanup_verified": True,
                    "owned_workers_after": 0,
                    "duration_seconds": round(time.monotonic() - started, 3),
                    **evidence,
                }
            )

        name = "native_route_admission_and_isolation"
        begin(name)
        start = time.monotonic()
        caps = client.get(f"{ROOT}/providers")
        assert caps.status_code == 200 and caps.json() == {
            "databricks": True,
            "oracle": True,
            "s3": True,
        }
        for operation in ("oracle_lookup", "s3_lookup"):
            path, params = _route(operation, "reader")
            for authorization in ("", "Bearer wrong"):
                response = client.get(path, params=params, headers={"Authorization": authorization})
                assert response.status_code == 401
            denied = dict(
                params,
                **(
                    {"owner": "DENIED"}
                    if operation.startswith("oracle")
                    else {"key": "outside/trace"}
                ),
            )
            _http_error(client.get(path, params=denied), 403, "FORBIDDEN")
            assert not (directory / f"{operation.split('_')[0]}-reader").exists()
            assert (
                client.get(path.replace("/mgmt/", "/gateway/", 1), params=params).status_code == 404
            )
            result = get(operation)
            _positive(result, operation)
            for key, value in (
                ("x-content-type-options", "nosniff"),
                ("x-frame-options", "DENY"),
                ("referrer-policy", "no-referrer"),
            ):
                assert result.headers.get(key) == value
        finish(name, start, paths=[_route(op, "reader")[0] for op in OPERATIONS])

        for operation in OPERATIONS:
            provider = operation.split("_")[0]
            peer = "s3" if provider == "oracle" else "oracle"
            name = f"{operation}_disconnect"
            begin(name)
            start = time.monotonic()
            for ref in (f"{provider}-held", f"{peer}-peer", f"{provider}-reader"):
                marker = directory / ref
                marker.unlink(missing_ok=True)
                marker.with_suffix(".release").unlink(missing_ok=True)
            release = (directory / f"{peer}-peer").with_suffix(".release")
            # The peer uses its own client connection and stays held until recovery is proven.
            with ThreadPoolExecutor(max_workers=1) as pool:
                peer_result = pool.submit(get, f"{peer}_lookup", "peer")
                try:
                    with _held_socket(origin, operation, "held", headers) as held:
                        killed = _started(directory / f"{provider}-held", initial)
                        peer_pid = _started(directory / f"{peer}-peer", initial)
                        assert killed != peer_pid and _children() - initial == {killed, peer_pid}
                        assert (
                            client.get("/mgmt/api/v1/platform/info", timeout=2).status_code == 200
                        )
                        _http_error(get(operation), 429, "CAPACITY_EXCEEDED")
                        assert not (directory / f"{provider}-reader").exists()
                        assert _children() - initial == {killed, peer_pid}
                        if operation == "oracle_lookup":
                            report["scenarios"].append(
                                {
                                    "name": "native_shared_capacity_saturation",
                                    "result": "PASS",
                                    "owned_workers": 2,
                                    "worker_start_verified": True,
                                    "third_worker_dispatched": False,
                                    "status": 429,
                                    "code": "CAPACITY_EXCEEDED",
                                    "ordinary_management_status": 200,
                                    "path": _route(operation, "reader")[0],
                                }
                            )
                        held.shutdown(socket.SHUT_RDWR)
                    _wait(lambda pid=killed: pid not in _children())
                    assert _children() - initial == {peer_pid} and not peer_result.done()
                    _positive(get(operation), operation)
                    assert _children() - initial == {peer_pid} and not peer_result.done()
                finally:
                    release.touch()
                _positive(peer_result.result(), f"{peer}_lookup")
            if operation == "oracle_lookup":
                saturation = next(
                    row
                    for row in report["scenarios"]
                    if row["name"] == "native_shared_capacity_saturation"
                )
                saturation.update(
                    cleanup_verified=True, duration_seconds=round(time.monotonic() - start, 3)
                )
            finish(
                name,
                start,
                path=_route(operation, "held")[0],
                provider=provider,
                operation=operation,
                owned_workers_at_start=2,
                worker_start_verified=True,
                physical_exit_verified=True,
                connection_closed=True,
                peer_completed=True,
                remaining_slots_recovered_before_peer_release=1,
                recovery_status=200,
            )

        short = directory.parent / "native-short-deadline"
        app.state.native_catalog = build_native_fixture(short, NativeRuntime(timeout=TIMEOUT))
        try:
            for provider in ("oracle", "s3"):
                name = f"{provider}_native_timeout_recovery"
                operation = f"{provider}_lookup"
                begin(name)
                start = time.monotonic()
                with ThreadPoolExecutor(max_workers=1) as pool:
                    result = pool.submit(get, operation, "held")
                    pid = _started(short / f"{provider}-held", initial)
                    _http_error(result.result(), 504, "CATALOG_TIMEOUT")
                assert pid not in _children()
                _positive(get(operation), operation)
                finish(
                    name,
                    start,
                    path=_route(operation, "held")[0],
                    provider=provider,
                    operation="lookup",
                    controlled_deadline_seconds=TIMEOUT,
                    worker_start_verified=True,
                    physical_exit_verified=True,
                    recovery_status=200,
                    status=504,
                    code="CATALOG_TIMEOUT",
                )
        finally:
            app.state.native_catalog = active_catalog

        name = "native_policy_revocation"
        begin(name)
        start = time.monotonic()
        policy = directory / "oracle.json"
        original = policy.read_text()
        marker = directory / "oracle-held"
        marker.unlink(missing_ok=True)
        release = marker.with_suffix(".release")
        with ThreadPoolExecutor(max_workers=1) as pool:
            response = pool.submit(get, "oracle_lookup", "held")
            try:
                _started(marker, initial)
                stage = policy.with_suffix(".new")
                stage.write_text(json.dumps({"contract": "oracle-discovery-v1", "grants": []}))
                stage.replace(policy)
                release.touch()
                result = response.result()
                _http_error(result, 403, "FORBIDDEN")
                assert TABLE not in result.text
                _http_error(get("oracle_lookup"), 403, "FORBIDDEN")
            finally:
                release.touch()
                policy.write_text(original)
        finish(
            name,
            start,
            path=_route("oracle_lookup", "held")[0],
            worker_start_verified=True,
            status=403,
            revoked_metadata_disclosed=False,
        )
