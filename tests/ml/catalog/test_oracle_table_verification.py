"""Exercise the Oracle table API, dictionary query and existing native worker."""

import asyncio
import multiprocessing
import sqlite3
import time
from contextlib import closing
from dataclasses import asdict

import httpx
import pytest
from fastapi.testclient import TestClient

from bootstrap.ml_api import create_app
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.domain.catalog.models import DiscoveryFailed, DiscoveryTimeout, MetadataItem
from src.domain.catalog.native import OracleQuery, OracleScope
from src.domain.ml import Actor, CapacityExceeded, SchemaMismatch
from src.infrastructure.catalog import oracle_metadata, s3_metadata
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.catalog.oracle_metadata import OracleMetadataProvider, metadata_statement
from src.infrastructure.catalog.s3_metadata import S3MetadataProvider
from src.infrastructure.ingestion.adapters.oracle.contract import ConnectionConfig as OracleConfig
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig as S3Config
from tests.ml.catalog.test_native_discovery import S3_SCOPE, grants
from tests.ml.test_api import Identity

ROOT = "/api/v1/catalog/native"
TABLE_PATH = f"{ROOT}/oracle/shared/table"
SEARCH_PATH = f"{ROOT}/oracle/shared/tables/search"
TARGET = {"owner": "LAB", "table": "MEASURE_TRACE"}
PREFIX = {"owner": "LAB", "prefix": "MEASURE_"}
AUTH = {"Authorization": "Bearer owner"}
TRACE = {"owner": "LAB", "table": "MEASURE_TRACE", "columns": ["ID"]}
TEMP = {"owner": "LAB", "table": "MEASURE_TEMP", "columns": ["ID"]}
SCOPES = (OracleScope("LAB", "MEASURE_TRACE", ("ID",)), OracleScope("LAB", "MEASURE_TEMP", ("ID",)))


def oracle_policy(policy):
    return FileDiscoveryPolicy(
        "oracle-discovery-v1", {"shared": None}, lambda: policy, oracle_scope
    )


@pytest.fixture
def table_api(components):
    policy = grants("oracle", TRACE, TEMP)
    actor = Actor("synthetic", "reader", frozenset({"ml:catalog:read"}))

    class Provider:
        def __init__(self):
            self.calls = []
            self.items = (MetadataItem("MEASURE_TRACE"),)
            self.during_fetch = lambda: None

        def fetch(self, connection, query, scopes, cancelled):
            self.calls.append((connection, query, scopes))
            self.during_fetch()
            return self.items

    provider = Provider()

    def client(who=actor):
        return TestClient(
            create_app(
                services=components.services,
                identity=Identity(who),
                native_catalog=NativeCatalog(
                    oracle=OracleDiscovery(oracle_policy(policy), provider)
                ),
            )
        )

    return client, actor, policy, provider


@pytest.mark.parametrize(
    "items,status",
    [
        ((MetadataItem("MEASURE_TRACE"),), "found"),
        ((), "not_visible"),
        ((MetadataItem("MEASURE_TEMP"),), "inconclusive"),
        ((MetadataItem("measure_trace"),), "inconclusive"),
        ((MetadataItem("MEASURE_TRACE"), MetadataItem("MEASURE_TRACE")), "inconclusive"),
        ((MetadataItem("MEASURE_TRACE"), MetadataItem("MEASURE_TEMP")), "inconclusive"),
    ],
)
def test_exact_lookup_http_evidence(table_api, items, status):
    client, _, _, provider = table_api
    provider.items = items
    with client() as http:
        observed = http.get(TABLE_PATH, params=TARGET, headers=AUTH)
    assert observed.status_code == 200
    assert observed.json() == {
        "status": status,
        **TARGET,
        "item": asdict(MetadataItem("MEASURE_TRACE")) if status == "found" else None,
        "version_discovery": "unavailable",
    }
    assert provider.calls == [
        ("shared", OracleQuery("table_lookup", "LAB", "MEASURE_TRACE", 1), SCOPES[:1])
    ]


@pytest.mark.parametrize("path,params", [(TABLE_PATH, TARGET), (SEARCH_PATH, PREFIX)])
def test_authorization_and_inflight_revocation(table_api, path, params):
    client, actor, policy, provider = table_api
    with client() as http:
        assert http.get(path, params=params).status_code == 401
        for url in (path.replace("/shared/", "/other/"), path):
            denied_params = params | {"owner": "OTHER"} if url == path else params
            assert http.get(url, params=denied_params, headers=AUTH).status_code == 403
        if path == TABLE_PATH:
            denied = http.get(path, params=params | {"table": "MEASURE_PRIVATE"}, headers=AUTH)
            assert denied.status_code == 403 and "MEASURE_PRIVATE" not in denied.text
        policy["contract"] = "invalid"
        assert http.get(path, params=params, headers=AUTH).status_code == 403
        policy["contract"] = "oracle-discovery-v1"

    for who in (
        Actor("other", actor.actor_id, actor.permissions),
        Actor(actor.tenant_id, "other", actor.permissions),
        Actor(actor.tenant_id, actor.actor_id, frozenset({"ml:ingest"})),
    ):
        with client(who) as http:
            denied = http.get(path, params=params, headers=AUTH)
            assert denied.status_code == 403 and denied.json()["code"] == "FORBIDDEN"
    assert provider.calls == []
    provider.during_fetch = lambda: policy["grants"].clear()
    with client() as http:
        revoked = http.get(path, params=params, headers=AUTH)
    assert revoked.status_code == 403 and "MEASURE_TRACE" not in revoked.text
    assert len(provider.calls) == 1


def test_search_scoped_literal_and_raw_page_progress(table_api):
    client, _, _, provider = table_api
    provider.items = tuple(
        MetadataItem(name)
        for name in (
            "MEASURE_TEMP",
            "MEASURE_TRACE",
            "MEASURE_PRIVATE",
            "MEASUREX",
            "measure_trace",
        )
    )
    with client() as http:
        resp = http.get(SEARCH_PATH, params=PREFIX, headers=AUTH)
        assert resp.status_code == 200
        assert resp.json() == {
            "items": [asdict(MetadataItem(name)) for name in ("MEASURE_TEMP", "MEASURE_TRACE")],
            "limit": 25,
            "next_offset": None,
            "has_more": False,
            "version_discovery": "unavailable",
        }
        provider.items = (MetadataItem("MEASURE_PRIVATE"), MetadataItem("MEASURE_TRACE"))
        first = http.get(SEARCH_PATH, params=PREFIX | {"limit": 1}, headers=AUTH).json()
        assert first["items"] == [] and first["has_more"] and first["next_offset"] == 1

        ending = http.get(
            SEARCH_PATH, params=PREFIX | {"limit": 1, "offset": 1_000_000}, headers=AUTH
        ).json()
        assert ending["items"] == [] and ending["has_more"] and ending["next_offset"] is None
        provider.items = (MetadataItem("MEASURE_TRACE"),)
        final = http.get(
            SEARCH_PATH, params=PREFIX | {"limit": 1, "offset": 1}, headers=AUTH
        ).json()
        assert final["items"] == [asdict(MetadataItem("MEASURE_TRACE"))]
        assert not final["has_more"] and final["next_offset"] is None
        assert provider.calls[-1][1].offset == 1

        none = http.get(SEARCH_PATH, params=PREFIX | {"prefix": "OTHER"}, headers=AUTH).json()
        assert none["items"] == [] and not none["has_more"]
    assert all(call[2] == SCOPES for call in provider.calls)


@pytest.mark.parametrize(
    "path,params",
    [
        (TABLE_PATH, {"owner": "LAB"}),
        (TABLE_PATH, TARGET | {"table": "measure_trace"}),
        (TABLE_PATH, TARGET | {"table": "MEASURE'; SECRET"}),
        (TABLE_PATH, TARGET | {"owner": "LAB@LINK"}),
        (TABLE_PATH, TARGET | {"limit": 1}),
        (TABLE_PATH, TARGET | {"offset": 0}),
        (TABLE_PATH, TARGET | {"prefix": "MEASURE"}),
        (SEARCH_PATH, {"owner": "LAB"}),
        (SEARCH_PATH, PREFIX | {"prefix": ""}),
        (SEARCH_PATH, PREFIX | {"prefix": "measure_"}),
        (SEARCH_PATH, PREFIX | {"prefix": "MEASURE%"}),
        (SEARCH_PATH, PREFIX | {"prefix": "MEASURE_' OR SECRET"}),
        (SEARCH_PATH, PREFIX | {"sql": "SECRET"}),
        (SEARCH_PATH, PREFIX | {"limit": 0}),
        (SEARCH_PATH, PREFIX | {"limit": 101}),
        (SEARCH_PATH, PREFIX | {"offset": -1}),
        (SEARCH_PATH, PREFIX | {"offset": 1_000_001}),
    ],
)
def test_invalid_http_input_does_not_reach_provider(table_api, path, params):
    client, _, _, provider = table_api
    with client() as http:
        observed = http.get(path, params=params, headers=AUTH)
    assert observed.status_code == 422 and observed.json()["code"] == "SCHEMA_MISMATCH"
    assert "SECRET" not in observed.text and provider.calls == []


@pytest.mark.parametrize("path,params", [(TABLE_PATH, TARGET), (SEARCH_PATH, PREFIX)])
@pytest.mark.parametrize("error", [DiscoveryFailed, DiscoveryTimeout, CapacityExceeded])
def test_existing_error_contract(table_api, path, params, error):
    client, _, _, provider = table_api

    def fail():
        raise error("Metadata operation did not complete")

    provider.during_fetch = fail
    with client() as http:
        response = http.get(path, params=params, headers=AUTH)
    assert response.status_code == error.status
    assert response.json()["code"] == error.code
    assert len(provider.calls) == 1


@pytest.mark.parametrize(
    "args,kwargs",
    [
        (("table_lookup", "LAB"), {"limit": 1}),
        (("table_lookup", "LAB", "MEASURE_TRACE"), {"limit": 2}),
        (("table_lookup", "LAB", "MEASURE_TRACE", 1, 1), {}),
        (("table_search", "LAB", "MEASURE_TRACE"), {"prefix": "MEASURE_"}),
        (("table_search", "LAB"), {}),
        (("table_search", "LAB"), {"prefix": "measure_"}),
        (("columns", "LAB", "MEASURE_TRACE", 2, 1), {"prefix": "MEASURE_"}),
    ],
)
def test_invalid_domain_combinations(args, kwargs):
    with pytest.raises(SchemaMismatch):
        OracleQuery(*args, **kwargs)


@pytest.mark.parametrize("exact", [True, False])
def test_fixed_dictionary_sql_and_literal_prefix(exact):
    query = (
        OracleQuery("table_lookup", "LAB", "MEASURE_TRACE", 1)
        if exact
        else OracleQuery("table_search", "LAB", limit=2, prefix="MEASURE_")
    )
    scopes = (*SCOPES, OracleScope("LAB", "MEASUREX", ("ID",)))
    sql, binds = metadata_statement(query, scopes)
    assert sql.startswith("SELECT DISTINCT OWNER, TABLE_NAME FROM ALL_TABLES WHERE ")
    assert ("TABLE_NAME = :selected_table" if exact else "INSTR(TABLE_NAME, :prefix) = 1") in sql
    assert "OWNER = :selected_owner" in sql
    assert all(f"(OWNER = :owner_{i} AND TABLE_NAME = :table_{i})" in sql for i in range(3))
    assert sql.endswith("ORDER BY OWNER, TABLE_NAME OFFSET :skip ROWS FETCH NEXT :take ROWS ONLY")
    assert "LAB" not in sql and "MEASURE" not in sql
    assert binds == {
        "skip": 0,
        "take": 2 if exact else 3,
        "selected_owner": "LAB",
        **({"selected_table": "MEASURE_TRACE"} if exact else {"prefix": "MEASURE_"}),
        **{f"owner_{i}": scope.owner for i, scope in enumerate(scopes)},
        **{f"table_{i}": scope.table for i, scope in enumerate(scopes)},
    }
    # SQLite INSTR exercises literal matching on controlled fixture rows.
    # The paging syntax is translated only for this local harness.
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE ALL_TABLES(OWNER, TABLE_NAME)")
        db.executemany(
            "INSERT INTO ALL_TABLES VALUES (?, ?)",
            [
                ("LAB", "MEASURE_TRACE"),
                ("LAB", "MEASURE_TEMP"),
                ("LAB", "MEASUREX"),
                ("LAB", "MEASURE_PRIVATE"),
                ("OTHER", "MEASURE_TRACE"),
            ],
        )
        sqlite_sql = sql.replace(
            "OFFSET :skip ROWS FETCH NEXT :take ROWS ONLY", "LIMIT :take OFFSET :skip"
        )
        rows = db.execute(sqlite_sql, binds).fetchall()
    expected = (
        [("LAB", "MEASURE_TRACE")]
        if exact
        else [
            ("LAB", "MEASURE_TEMP"),
            ("LAB", "MEASURE_TRACE"),
        ]
    )
    assert rows == expected


def hold_oracle(config, query, scopes, deadline):
    if not config.password_file.exists():
        config.password_file.touch()
        time.sleep(30)
    return {"items": [asdict(MetadataItem("MEASURE_TRACE"))]}


def hold_s3(config, query, cursor, deadline):
    config.access_key_id_file.touch()
    while not config.secret_access_key_file.exists():
        time.sleep(0.025)
    return {"prefixes": [], "objects": [], "next_cursor": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("path,params", [(TABLE_PATH, TARGET), (SEARCH_PATH, PREFIX)])
async def test_oracle_http_disconnect_releases_shared_capacity(
    components, monkeypatch, tmp_path, path, params
):
    """Run each actual route against a live child and a concurrent S3 listing."""
    monkeypatch.setattr(oracle_metadata, "fetch_metadata", hold_oracle)
    monkeypatch.setattr(s3_metadata, "fetch_metadata", hold_s3)
    oracle_marker, s3_marker, release_s3 = (tmp_path / name for name in ("oracle", "s3", "release"))
    oracle_config = OracleConfig(
        "shared", "oracle.example.test", 2484, "APP", "META", oracle_marker
    )
    s3_config = S3Config(
        "shared",
        "https://objects.example.test",
        "us-east-1",
        "path",
        "metadata-reader",
        s3_marker,
        release_s3,
    )
    runtime = NativeRuntime(timeout=15, capacity=2)
    s3_grants = grants("s3", S3_SCOPE)
    app = create_app(
        services=components.services,
        identity=Identity(Actor("synthetic", "reader", frozenset({"ml:catalog:read"}))),
        native_catalog=NativeCatalog(
            OracleDiscovery(
                oracle_policy(grants("oracle", TRACE)),
                OracleMetadataProvider({"shared": oracle_config}, runtime),
            ),
            S3Discovery(
                FileDiscoveryPolicy(
                    "s3-discovery-v1", {"shared": None}, lambda: s3_grants, object_scope
                ),
                S3MetadataProvider({"shared": s3_config}, runtime),
            ),
        ),
    )
    disconnected = asyncio.Event()

    async def transport_app(scope, receive, send):
        async def receive_disconnect():
            if disconnected.is_set():
                return {"type": "http.disconnect"}
            return await receive()

        port = (
            receive_disconnect if (b"x-test-disconnect", b"true") in scope["headers"] else receive
        )
        await app(scope, port, send)

    initial = {child.pid for child in multiprocessing.active_children()}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=transport_app), base_url="http://test", headers=AUTH
    ) as http:
        oracle_task = asyncio.create_task(
            http.get(path, params=params, headers={"x-test-disconnect": "true"})
        )
        s3_task = asyncio.create_task(
            http.get(
                f"{ROOT}/s3/shared/objects",
                params={"bucket": "sample-data", "prefix": "equipment/"},
            )
        )
        try:
            async with asyncio.timeout(7):
                while not (oracle_marker.exists() and s3_marker.exists()):
                    await asyncio.sleep(0.025)
            assert len({c.pid for c in multiprocessing.active_children()} - initial) == 2
            async with asyncio.timeout(2):
                assert (await http.get("/api/v1/platform/info")).status_code == 200
                denied = await http.get(path, params=params)
                assert denied.status_code == 429 and denied.json()["code"] == "CAPACITY_EXCEEDED"
            disconnected.set()
            cancelled = await asyncio.wait_for(oracle_task, 4)
            assert (
                cancelled.status_code == 503 and cancelled.json()["code"] == "CATALOG_UNAVAILABLE"
            )
            assert "cancelled" in cancelled.json()["message"]
            assert len({c.pid for c in multiprocessing.active_children()} - initial) == 1
            assert not s3_task.done()
            recovered = await http.get(path, params=params)
            assert recovered.status_code == 200
            assert "MEASURE_TRACE" in recovered.text
        finally:
            disconnected.set()
            release_s3.touch()
            await asyncio.gather(oracle_task, s3_task)
        assert s3_task.result().status_code == 200
    assert {child.pid for child in multiprocessing.active_children()} == initial
