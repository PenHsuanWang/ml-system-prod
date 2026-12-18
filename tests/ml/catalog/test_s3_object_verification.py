"""S3 object discovery authorization, cursor isolation, and real local worker cleanup."""

import asyncio
import multiprocessing
import time
from contextlib import contextmanager
from dataclasses import asdict
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from bootstrap.ml_api import create_app
from src.application.catalog import native
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.domain.catalog.models import MetadataItem
from src.domain.catalog.native import (
    ObjectLookupQuery,
    ObjectMetadata,
    ObjectPage,
    ObjectQuery,
    ObjectSearchQuery,
)
from src.domain.ml import Actor, Forbidden, SchemaMismatch
from src.infrastructure.catalog import oracle_metadata, s3_metadata
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.catalog.oracle_metadata import OracleMetadataProvider
from src.infrastructure.catalog.s3_metadata import S3MetadataProvider
from src.infrastructure.ingestion.adapters.oracle.contract import ConnectionConfig as OracleConfig
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig as S3Config
from tests.ml.catalog.test_native_discovery import ORACLE_SCOPE, S3_SCOPE, grants
from tests.ml.test_api import Identity

ROOT = "/api/v1/catalog/native"
LOOKUP = f"{ROOT}/s3/shared/object"
SEARCH = f"{ROOT}/s3/shared/objects/search"
BUCKET = "sample-data"
DIRECTORY = "equipment/rtp/"
KEY = DIRECTORY + "測試 %2F+%25.json"
TARGET = {"bucket": BUCKET, "key": KEY}
PREFIX = {"bucket": BUCKET, "prefix": DIRECTORY, "name_prefix": "trace_"}
AUTH = {"Authorization": "Bearer owner"}
ACTOR = Actor("synthetic", "reader", frozenset({"ml:catalog:read"}))
PRIVATE_TOKEN = "opaque-fixture-token"
LOCKED_SCOPE = {"bucket": BUCKET, "prefix": "equipment/", "operations": ["list"]}


def record(key):
    return ObjectMetadata(key, 12, "2026-12-15T00:00:00+00:00", '"opaque"')


def s3_policy(policy):
    return FileDiscoveryPolicy(
        "s3-discovery-v1", {"shared": None, "other": None}, lambda: policy, object_scope
    )


@pytest.fixture
def object_api(components):
    policy = grants("s3", LOCKED_SCOPE.copy())

    class Provider:
        def __init__(self):
            self.calls = []
            self.page = ObjectPage((), (record(KEY),), None)
            self.during_fetch = lambda: None

        def fetch(self, connection, query, token, cancelled):
            self.calls.append((connection, query, token))
            self.during_fetch()
            return self.page

    provider = Provider()
    service = S3Discovery(s3_policy(policy), provider)

    @contextmanager
    def client(actor=ACTOR):
        with TestClient(
            create_app(
                services=components.services,
                identity=Identity(actor),
                native_catalog=NativeCatalog(s3=service),
            )
        ) as http:
            yield http

    return client, policy, provider, service


@pytest.mark.parametrize(
    "page,status",
    [
        (ObjectPage((), (record(KEY),), None), "found"),
        (ObjectPage((), (record(KEY),), PRIVATE_TOKEN), "found"),
        (ObjectPage((), (), None), "not_visible"),
        (ObjectPage((), (record(KEY + ".neighbor"),), None), "not_visible"),
        (ObjectPage((), (record(KEY + ".neighbor"),), PRIVATE_TOKEN), "inconclusive"),
        (ObjectPage((), (record(KEY), record(KEY)), None), "inconclusive"),
        (ObjectPage((), (record(KEY), ObjectMetadata(KEY, 42, None, None)), None), "inconclusive"),
        (ObjectPage((KEY + "/child/",), (), None), "not_visible"),
        (ObjectPage((), (record("outside/private"),), None), "inconclusive"),
    ],
)
def test_exact_http_evidence(object_api, page, status):
    client, _, provider, _ = object_api
    provider.page = page
    with client() as http:
        response = http.get(LOOKUP, params=TARGET, headers=AUTH)
    assert response.status_code == 200
    assert response.json() == {
        "status": status,
        **TARGET,
        "item": asdict(record(KEY)) if status == "found" else None,
        "version_discovery": "unavailable",
    }
    assert provider.calls == [("shared", ObjectLookupQuery(BUCKET, KEY), None)]
    assert PRIVATE_TOKEN not in response.text


def test_folder_marker_requires_exact_contents_record(object_api):
    client, _, provider, _ = object_api
    key = DIRECTORY + "folder-marker/"
    with client() as http:
        provider.page = ObjectPage((), (record(key),), None)
        found = http.get(LOOKUP, params=TARGET | {"key": key}, headers=AUTH).json()
        assert found["status"] == "found" and found["item"]["key"] == key
        provider.page = ObjectPage((key,), (), None)
        virtual = http.get(LOOKUP, params=TARGET | {"key": key}, headers=AUTH).json()
        assert virtual["status"] == "inconclusive" and virtual["item"] is None


@pytest.mark.parametrize("path,params", [(LOOKUP, TARGET), (SEARCH, PREFIX)])
def test_authorization_and_revocation(object_api, path, params):
    client, policy, provider, _ = object_api
    with client() as http:
        assert http.get(path, params=params).status_code == 401
        assert (
            http.get(path.replace("/shared/", "/other/"), params=params, headers=AUTH).status_code
            == 403
        )
        assert (
            http.get(path, params=params | {"bucket": "other-bucket"}, headers=AUTH).status_code
            == 403
        )
        if path == LOOKUP:
            assert (
                http.get(
                    path, params=params | {"key": "equipment-other/private"}, headers=AUTH
                ).status_code
                == 403
            )
        else:
            for directory in ("", "equipment-other/"):
                response = http.get(path, params=params | {"prefix": directory}, headers=AUTH)
                assert response.status_code == 403
        policy["contract"] = "different"
        assert http.get(path, params=params, headers=AUTH).status_code == 403
        policy["contract"] = "s3-discovery-v1"

    for actor in (
        Actor("other", ACTOR.actor_id, ACTOR.permissions),
        Actor(ACTOR.tenant_id, "other", ACTOR.permissions),
        Actor(ACTOR.tenant_id, ACTOR.actor_id, frozenset({"ml:ingest"})),
    ):
        with client(actor) as http:
            assert http.get(path, params=params, headers=AUTH).status_code == 403
    assert provider.calls == []
    provider.during_fetch = lambda: policy["grants"].clear()
    with client() as http:
        response = http.get(path, params=params, headers=AUTH)
    assert response.status_code == 403 and "測試" not in response.text
    assert len(provider.calls) == 1


def test_effective_prefix_does_not_authorize_parent(object_api):
    _, policy, provider, service = object_api
    policy["grants"][0]["scope"]["prefix"] = "equipment/rtp/"
    with pytest.raises(Forbidden):
        service.search_objects(
            ACTOR, "shared", ObjectSearchQuery(BUCKET, "", "equipment"), None, lambda: False
        )
    assert provider.calls == []


@pytest.mark.parametrize("name", ["trace_", "測試 %2F+%25"])
def test_literal_search_children_and_filtered_empty_continuation(object_api, name):
    client, _, provider, _ = object_api
    needle = DIRECTORY + name
    child = needle + "archive/"
    provider.page = ObjectPage(
        (child, DIRECTORY + "other/"),
        (
            record(needle + "001.parquet"),
            record(needle + "002.parquet"),
            record(DIRECTORY + "traceX.parquet"),
            record(DIRECTORY + "TRACE_001.parquet"),
            record(child),
            record(child + "old.parquet"),
            record("equipment-other/private"),
        ),
        None,
    )
    with client() as http:
        params = PREFIX | {"name_prefix": name}
        response = http.get(SEARCH, params=params, headers=AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body["prefixes"] == [child]
        assert [item["key"] for item in body["objects"]] == [
            needle + "001.parquet",
            needle + "002.parquet",
            child,
        ]
        assert body["limit"] == 25 and body["next_cursor"] is None and not body["has_more"]

        provider.page = ObjectPage((), (record(DIRECTORY + "filtered"),), PRIVATE_TOKEN)
        response = http.get(SEARCH, params=params, headers=AUTH)
        first = response.json()
        assert first["objects"] == [] and first["has_more"]
        cursor = first["next_cursor"]
        assert len(cursor) == 43 and PRIVATE_TOKEN not in response.text
        repeated = http.get(SEARCH, params=params | {"cursor": cursor}, headers=AUTH)
        assert repeated.status_code == 503 and PRIVATE_TOKEN not in repeated.text
        provider.page = ObjectPage((), (record(needle + "002.parquet"),), None)
        final = http.get(SEARCH, params=params | {"cursor": cursor}, headers=AUTH).json()
        assert final["next_cursor"] is None and not final["has_more"]
        assert final["objects"][0]["key"] == needle + "002.parquet"
    assert provider.calls[-1][2] == PRIVATE_TOKEN


def test_empty_directory_requires_and_uses_explicit_root_grant(object_api):
    client, policy, provider, _ = object_api
    policy["grants"][0]["scope"]["prefix"] = ""
    provider.page = ObjectPage(
        ("trace_folder/",), (record("trace.json"), record("trace_folder/old")), None
    )
    with client() as http:
        response = http.get(
            SEARCH, params=PREFIX | {"prefix": "", "name_prefix": "trace"}, headers=AUTH
        )
    assert response.status_code == 200
    assert [item["key"] for item in response.json()["objects"]] == ["trace.json"]
    assert response.json()["prefixes"] == ["trace_folder/"]


@pytest.mark.parametrize(
    "path,params",
    [
        (LOOKUP, {"bucket": BUCKET}),
        (LOOKUP, TARGET | {"key": ""}),
        (LOOKUP, TARGET | {"key": "bad\x00key"}),
        (LOOKUP, TARGET | {"bucket": "Invalid"}),
        (LOOKUP, TARGET | {"limit": 2}),
        (LOOKUP, TARGET | {"cursor": "a" * 43}),
        (LOOKUP, TARGET | {"version_id": "unapproved"}),
        (SEARCH, {"bucket": BUCKET, "name_prefix": "trace_"}),
        (SEARCH, PREFIX | {"prefix": "equipment"}),
        (SEARCH, PREFIX | {"name_prefix": ""}),
        (SEARCH, PREFIX | {"name_prefix": "a/b"}),
        (SEARCH, PREFIX | {"limit": 0}),
        (SEARCH, PREFIX | {"limit": 101}),
        (SEARCH, PREFIX | {"cursor": "+" * 43}),
        (SEARCH, PREFIX | {"token": "private"}),
    ],
)
def test_invalid_http_parameters_do_not_reach_provider(object_api, path, params):
    client, _, provider, _ = object_api
    with client() as http:
        response = http.get(path, params=params, headers=AUTH)
    assert response.status_code == 422
    assert response.json()["code"] == "SCHEMA_MISMATCH"
    assert provider.calls == []


@pytest.mark.parametrize(
    "path,query,params",
    [
        (LOOKUP, "bucket=sample-data&key=equipment%2F%FF", TARGET | {"key": "equipment/�"}),
        (
            SEARCH,
            "bucket=sample-data&prefix=equipment%2F&name_prefix=%FF",
            PREFIX | {"prefix": "equipment/", "name_prefix": "�"},
        ),
    ],
)
def test_malformed_uri_utf8_cannot_alias_a_literal_key(object_api, path, query, params):
    client, _, provider, _ = object_api
    with client() as http:
        rejected = http.get(f"{path}?{query}", headers=AUTH)
        assert rejected.status_code == 422
        assert rejected.json()["code"] == "SCHEMA_MISMATCH"
        assert provider.calls == []
        accepted = http.get(path, params=params, headers=AUTH)
        assert accepted.status_code == 200
    assert len(provider.calls) == 1


def test_utf8_lengths_and_existing_browse_query_semantics():
    key = "é" * 512
    assert ObjectLookupQuery(BUCKET, key).key == key
    assert ObjectSearchQuery(BUCKET, "a/", "é" * 511).name_prefix == "é" * 511
    for invalid in (key + "a", "\ud800", "nul\x00"):
        with pytest.raises(SchemaMismatch):
            ObjectLookupQuery(BUCKET, invalid)
    with pytest.raises(SchemaMismatch):
        ObjectSearchQuery(BUCKET, "a/", key)
    assert ObjectQuery(BUCKET, DIRECTORY, 2) == ObjectQuery(BUCKET, DIRECTORY, limit=2)
    with pytest.raises(SchemaMismatch):
        ObjectQuery(BUCKET, "equipment")


def test_cursor_isolation_expiry_eviction_and_restart(object_api, monkeypatch):
    _, policy, provider, service = object_api
    elapsed = 100
    monkeypatch.setattr(native, "time", SimpleNamespace(monotonic=lambda: elapsed))
    policy["grants"].append(grants("s3", LOCKED_SCOPE, connection="other")["grants"][0])
    grant = policy["grants"][0]
    grant["actor_ids"].append("other")
    policy["grants"] += grants("s3", LOCKED_SCOPE, tenant="foreign")["grants"]
    policy["grants"] += grants("s3", LOCKED_SCOPE | {"bucket": "other-bucket"})["grants"]
    provider.page = ObjectPage((), (), PRIVATE_TOKEN)
    query = ObjectSearchQuery(BUCKET, DIRECTORY, "trace_", 3)
    browse = ObjectQuery(BUCKET, DIRECTORY, 3)
    search_cursor = service.search_objects(ACTOR, "shared", query, None, lambda: False).next_cursor
    browse_cursor = service.browse(ACTOR, "shared", browse, None, lambda: False).next_cursor
    current = len(provider.calls)
    for actor, connection, changed, handle in (
        (ACTOR, "shared", query, browse_cursor),
        (ACTOR, "shared", ObjectSearchQuery(BUCKET, DIRECTORY, "trace", 3), search_cursor),
        (ACTOR, "shared", ObjectSearchQuery(BUCKET, "equipment/", "trace_", 3), search_cursor),
        (ACTOR, "shared", ObjectSearchQuery("other-bucket", DIRECTORY, "trace_", 3), search_cursor),
        (ACTOR, "shared", ObjectSearchQuery(BUCKET, DIRECTORY, "trace_", 4), search_cursor),
        (ACTOR, "other", query, search_cursor),
        (Actor("foreign", ACTOR.actor_id, ACTOR.permissions), "shared", query, search_cursor),
        (Actor(ACTOR.tenant_id, "other", ACTOR.permissions), "shared", query, search_cursor),
        (ACTOR, "shared", query, "a" * 43),
        (ACTOR, "shared", query, "short"),
    ):
        with pytest.raises(SchemaMismatch):
            service.search_objects(actor, connection, changed, handle, lambda: False)
    with pytest.raises(SchemaMismatch):
        service.browse(ACTOR, "shared", browse, search_cursor, lambda: False)
    other_instance = S3Discovery(s3_policy(policy), provider)
    with pytest.raises(SchemaMismatch):
        other_instance.search_objects(ACTOR, "shared", query, search_cursor, lambda: False)
    policy["grants"] += grants("s3", LOCKED_SCOPE | {"prefix": DIRECTORY})["grants"]
    with pytest.raises(SchemaMismatch):
        service.search_objects(ACTOR, "shared", query, search_cursor, lambda: False)
    policy["grants"].pop()
    prior_grants = policy["grants"]
    policy["grants"] = []
    with pytest.raises(Forbidden):
        service.search_objects(ACTOR, "shared", query, search_cursor, lambda: False)
    policy["grants"] = prior_grants
    assert len(provider.calls) == current

    provider.page = ObjectPage((), (), None)
    assert service.browse(ACTOR, "shared", browse, browse_cursor, lambda: False).next_cursor is None
    assert provider.calls[-1][2] == PRIVATE_TOKEN
    elapsed += 301
    with pytest.raises(SchemaMismatch):
        service.search_objects(ACTOR, "shared", query, search_cursor, lambda: False)
    provider.page = ObjectPage((), (), PRIVATE_TOKEN)
    first = service.search_objects(ACTOR, "shared", query, None, lambda: False).next_cursor
    for _ in range(1024):
        service.search_objects(ACTOR, "shared", query, None, lambda: False)
    assert len(service._cursors) == 1024
    current = len(provider.calls)
    with pytest.raises(SchemaMismatch):
        service.search_objects(ACTOR, "shared", query, first, lambda: False)
    assert len(provider.calls) == current


def hold_s3(config, query, token, deadline):
    if not config.access_key_id_file.exists():
        config.access_key_id_file.touch()
        time.sleep(30)
    return asdict(ObjectPage((), (record(KEY),), None))


def hold_oracle(config, query, scopes, deadline):
    config.password_file.touch()
    release = config.password_file.with_suffix(".release")
    while not release.exists():
        time.sleep(0.025)
    return {"items": [asdict(MetadataItem("APP"))]}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,params", [(LOOKUP, TARGET), (SEARCH, PREFIX | {"name_prefix": "測試"})]
)
async def test_s3_disconnect_releases_shared_capacity(
    components, monkeypatch, tmp_path, path, params
):
    monkeypatch.setattr(oracle_metadata, "fetch_metadata", hold_oracle)
    monkeypatch.setattr(s3_metadata, "fetch_metadata", hold_s3)
    oracle_marker, s3_marker = (tmp_path / name for name in ("oracle", "s3"))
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
        tmp_path / "unused-secret",
    )
    runtime = NativeRuntime(timeout=18, capacity=2)
    app = create_app(
        services=components.services,
        identity=Identity(ACTOR),
        native_catalog=NativeCatalog(
            OracleDiscovery(
                FileDiscoveryPolicy(
                    "oracle-discovery-v1",
                    {"shared": None},
                    lambda: grants("oracle", ORACLE_SCOPE),
                    oracle_scope,
                ),
                OracleMetadataProvider({"shared": oracle_config}, runtime),
            ),
            S3Discovery(
                s3_policy(grants("s3", S3_SCOPE)),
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
        s3_task = asyncio.create_task(
            http.get(path, params=params, headers={"x-test-disconnect": "true"})
        )
        oracle_task = asyncio.create_task(http.get(f"{ROOT}/oracle/shared/owners"))
        try:
            async with asyncio.timeout(8):
                while not (oracle_marker.exists() and s3_marker.exists()):
                    await asyncio.sleep(0.025)
            assert len({child.pid for child in multiprocessing.active_children()} - initial) == 2
            async with asyncio.timeout(3):
                assert (await http.get("/api/v1/platform/info")).status_code == 200
                denied = await http.get(path, params=params)
                assert denied.status_code == 429 and denied.json()["code"] == "CAPACITY_EXCEEDED"
            disconnected.set()
            cancelled = await asyncio.wait_for(s3_task, 5)
            assert (
                cancelled.status_code == 503 and cancelled.json()["code"] == "CATALOG_UNAVAILABLE"
            )
            assert "cancelled" in cancelled.json()["message"]
            assert len({child.pid for child in multiprocessing.active_children()} - initial) == 1
            assert not oracle_task.done()
            result = await http.get(path, params=params)
            assert result.status_code == 200 and "測試" in result.text
        finally:
            disconnected.set()
            oracle_marker.with_suffix(".release").touch()
            await asyncio.gather(oracle_task, s3_task)
        assert oracle_task.result().status_code == 200
    assert {child.pid for child in multiprocessing.active_children()} == initial


@pytest.mark.parametrize(
    "path,query",
    [
        (ROOT + "/s3/shared/objects", "bucket=sample-data&prefix=equipment/%FF/"),
        (LOOKUP, "bucket=sample-data&key=equipment/trace%ZZ"),
        (SEARCH, "bucket=sample-data&prefix=equipment/&name_prefix=trace%"),
        (ROOT + "/s3/shared/objects", "bucket=sample-data&prefix=outside/&%70refix=equipment/"),
        (LOOKUP, "bucket=other-bucket&%62ucket=sample-data&key=equipment/trace"),
        (LOOKUP, "bucket=sample-data&key=outside/private&%6Bey=equipment/trace"),
        (SEARCH, "bucket=sample-data&prefix=equipment/&name_prefix=other&name_prefix=trace"),
    ],
)
def test_unsafe_object_uri_never_reaches_provider(object_api, path, query):
    client, _, provider, _ = object_api
    with client() as http:
        response = http.get(f"{path}?{query}", headers=AUTH)
    assert (response.status_code, len(provider.calls)) == (422, 0)
    assert response.json()["code"] == "SCHEMA_MISMATCH"


@pytest.mark.parametrize("escape", ["%FF", "%C0%AF", "%ZZ", "%", "%2", "%00"])
@pytest.mark.parametrize(
    "path,query",
    [
        (ROOT + "/s3/shared/objects", "prefix=equipment/{}/"),
        (LOOKUP, "key=equipment/{}"),
        (SEARCH, "prefix=equipment/&name_prefix={}"),
    ],
)
def test_invalid_encoding_at_all_s3_http_boundaries(object_api, path, query, escape):
    client, _, provider, _ = object_api
    with client() as http:
        response = http.get(f"{path}?bucket=sample-data&{query.format(escape)}", headers=AUTH)
    assert (response.status_code, response.json()["code"], provider.calls) == (
        422,
        "SCHEMA_MISMATCH",
        [],
    )


@pytest.mark.parametrize("value", ["�", "trace%ZZ", "trace+file", "trace file"])
def test_valid_http_query_preserves_exact_identity(object_api, value):
    client, _, provider, _ = object_api
    directory = f"equipment/{value}/"
    key = f"equipment/{value}"
    with client() as http:
        for path, query in (
            (ROOT + "/s3/shared/objects", {"prefix": directory}),
            (LOOKUP, {"key": key}),
            (SEARCH, {"prefix": "equipment/", "name_prefix": value}),
        ):
            assert (
                http.get(path, params={"bucket": BUCKET, **query}, headers=AUTH).status_code == 200
            )
    assert [call[1] for call in provider.calls] == [
        ObjectQuery(BUCKET, directory),
        ObjectLookupQuery(BUCKET, key),
        ObjectSearchQuery(BUCKET, "equipment/", value),
    ]
