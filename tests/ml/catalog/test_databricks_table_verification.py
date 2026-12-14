"""Databricks exact identity and scoped search through the real HTTP router."""

from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from bootstrap.ml_api import create_app
from src.domain.catalog.models import DiscoveryFailed, DiscoveryTimeout, MetadataItem, MetadataQuery
from src.domain.ml import CapacityExceeded, SchemaMismatch
from tests.ml.test_api import Identity

ROOT = "/api/v1/catalog/warehouse"
PARENT = {"catalog": "synthetic", "schema": "fdc"}
TARGET = {"table": "event_trace", **PARENT}
PREFIX = {"prefix": "event_", **PARENT}
AUTH = {"Authorization": "Bearer owner"}
TABLE = MetadataItem("event_trace", table_type="MANAGED", data_format="DELTA")


@pytest.fixture
def client_factory(components, discovery):
    service, actor, _, _, _ = discovery

    def client(who=actor):
        return TestClient(
            create_app(
                services=components.services, identity=Identity(who), catalog_service=service
            )
        )

    return client


@pytest.mark.parametrize(
    "items,status",
    [
        ((TABLE,), "found"),
        ((), "not_visible"),
        ((replace(TABLE, name="EVENT_TRACE"),), "inconclusive"),
        ((replace(TABLE, name="hidden"),), "inconclusive"),
        ((TABLE, replace(TABLE, data_format="PARQUET")), "inconclusive"),
        ((MetadataItem("event_trace"),), "inconclusive"),
    ],
)
def test_exact_http_evidence(discovery, client_factory, items, status):
    provider = discovery[3]
    provider.values = items
    response = client_factory().get(f"{ROOT}/table", params=TARGET, headers=AUTH)
    assert response.status_code == 200
    assert response.json() == {
        "status": status,
        **TARGET,
        "item": (
            {
                "name": "event_trace",
                "table_type": "MANAGED",
                "data_format": "DELTA",
                "native_type": None,
                "nullable": None,
                "ingestion_type": None,
                "supported": None,
            }
            if status == "found"
            else None
        ),
        "version_discovery": "unavailable",
    }
    assert len(provider.calls) == 1
    assert provider.calls[0][1] == MetadataQuery(
        "table_lookup", ("synthetic", "fdc", "event_trace"), limit=1
    )


@pytest.mark.parametrize("route,params", [("table", TARGET), ("tables/search", PREFIX)])
def test_discovery_identity_boundaries_and_revocation(discovery, client_factory, route, params):
    _, actor, policy, provider, _ = discovery
    path = f"{ROOT}/{route}"
    client = client_factory()
    assert client.get(path, params=params).status_code == 401
    for who in (
        replace(actor, actor_id="different"),
        replace(actor, tenant_id="different"),
        replace(actor, permissions=frozenset({"ml:ingest", "ml:source:manage"})),
    ):
        denied = client_factory(who).get(path, params=params, headers=AUTH)
        assert denied.status_code == 403 and denied.json()["code"] == "FORBIDDEN"
    for key in ("catalog", "schema"):
        assert client.get(path, params=params | {key: "other"}, headers=AUTH).status_code == 403
    assert (
        client.get(path.replace("warehouse", "wrong"), params=params, headers=AUTH).status_code
        == 403
    )
    assert provider.calls == []

    policy["contract"] = "invalid"
    assert client.get(path, params=params, headers=AUTH).status_code == 403
    assert provider.calls == []
    policy["contract"] = "databricks-discovery-v1"
    allowed = policy["grants"][0].copy()

    def narrow_grant(*args):
        provider.calls.append(args)
        policy["grants"] = [allowed | {"table_scope": ["synthetic", "fdc", "event_trace"]}]
        return (TABLE,)

    provider.fetch = narrow_grant
    revoked = client.get(path, params=params, headers=AUTH)
    assert revoked.status_code == 403 and "event_trace" not in revoked.text
    assert len(provider.calls) == 1


def test_exact_table_grant_and_literal_search_pagination(discovery, client_factory):
    _, _, policy, provider, _ = discovery
    policy["grants"][0]["table_scope"].append("event_trace")
    client = client_factory()
    for name in ("event_private", "EVENT_TRACE"):
        denied = client.get(f"{ROOT}/table", params=TARGET | {"table": name}, headers=AUTH)
        assert denied.status_code == 403 and name not in denied.text
    assert provider.calls == []

    path = f"{ROOT}/tables/search"
    provider.values = (replace(TABLE, name="event_private"), TABLE)
    first = client.get(path, params=PREFIX | {"limit": 1}, headers=AUTH)
    assert first.status_code == 200
    assert first.json() == {
        "items": [],
        "limit": 1,
        "next_offset": 1,
        "has_more": True,
        "version_discovery": "unavailable",
    }
    scopes = provider.calls[-1][2]
    assert [scope.table_scope for scope in scopes] == [("synthetic", "fdc", "event_trace")]

    provider.values = (TABLE,)
    final = client.get(path, params=PREFIX | {"limit": 1, "offset": 1}, headers=AUTH)
    assert final.status_code == 200
    assert [item["name"] for item in final.json()["items"]] == ["event_trace"]
    assert final.json()["next_offset"] is None and not final.json()["has_more"]
    assert provider.calls[-1][1].offset == 1

    provider.values = (TABLE, replace(TABLE, name="event_other"))
    at_cap = client.get(path, params=PREFIX | {"limit": 2, "offset": 999_999}, headers=AUTH)
    assert at_cap.json()["next_offset"] is None and not at_cap.json()["has_more"]
    more = client.get(path, params=PREFIX | {"limit": 1, "offset": 1_000_000}, headers=AUTH)
    assert more.json()["next_offset"] is None and more.json()["has_more"]


def test_overlapping_grant_prefix_and_case_defense(discovery, client_factory):
    _, _, policy, provider, _ = discovery
    base = policy["grants"][0]
    policy["grants"] += [
        base | {"table_scope": ["synthetic"]},
        base | {"table_scope": ["synthetic", "fdc", "event_trace"]},
    ]
    provider.values = (
        TABLE,
        replace(TABLE, name="eventX"),
        replace(TABLE, name="EVENT_trace"),
        replace(TABLE, name="event_other"),
        replace(TABLE, name="event_../invalid"),
    )
    result = client_factory().get(f"{ROOT}/tables/search", params=PREFIX, headers=AUTH)
    assert result.status_code == 200
    assert [item["name"] for item in result.json()["items"]] == ["event_trace", "event_other"]
    assert len(provider.calls[-1][2]) == 3
    provider.values = ()
    empty = client_factory().get(f"{ROOT}/tables/search", params=PREFIX, headers=AUTH).json()
    assert empty["items"] == [] and empty["next_offset"] is None and not empty["has_more"]


@pytest.mark.parametrize(
    "route,params",
    [
        ("table", PARENT),
        ("table", TARGET | {"table": "event_trace'; SECRET"}),
        ("table", TARGET | {"schema": "a.b"}),
        ("table", TARGET | {"limit": 1}),
        ("tables/search", PARENT),
        ("tables/search", PREFIX | {"prefix": ""}),
        ("tables/search", PREFIX | {"prefix": "event%"}),
        ("tables/search", PREFIX | {"prefix": "event_' OR SECRET"}),
        ("tables/search", PREFIX | {"sql": "SECRET"}),
        ("tables/search", PREFIX | {"limit": 0}),
        ("tables/search", PREFIX | {"limit": 101}),
        ("tables/search", PREFIX | {"offset": -1}),
        ("tables/search", PREFIX | {"offset": 1_000_001}),
    ],
)
def test_invalid_query_stops_before_provider(discovery, client_factory, route, params):
    response = client_factory().get(f"{ROOT}/{route}", params=params, headers=AUTH)
    assert response.status_code == 422 and response.json()["code"] == "SCHEMA_MISMATCH"
    assert "SECRET" not in response.text
    assert discovery[3].calls == []


@pytest.mark.parametrize("route,params", [("table", TARGET), ("tables/search", PREFIX)])
@pytest.mark.parametrize(
    "error,status",
    [(DiscoveryTimeout, 504), (DiscoveryFailed, 503), (CapacityExceeded, 429)],
)
def test_new_routes_preserve_standard_errors(
    discovery, client_factory, route, params, error, status
):
    provider = discovery[3]

    def fail(*args):
        provider.calls.append(args)
        raise error("Metadata operation did not complete")

    provider.fetch = fail
    response = client_factory().get(f"{ROOT}/{route}", params=params, headers=AUTH)
    assert response.status_code == status
    assert response.json()["code"] == error.code
    assert len(provider.calls) == 1


@pytest.mark.parametrize(
    "kind,path,bounds",
    [
        ("table_lookup", ("synthetic", "fdc"), {"limit": 1}),
        ("table_lookup", ("synthetic", "fdc", "trace"), {"limit": 1, "offset": 1}),
        ("table_lookup", ("synthetic", "fdc", "trace"), {"limit": 2}),
        ("table_search", ("synthetic",), {"prefix": "event_"}),
        ("table_search", ("synthetic", "fdc"), {}),
        ("tables", ("synthetic", "fdc"), {"prefix": "event_"}),
    ],
)
def test_domain_rejects_invalid_lookup_or_search_combinations(kind, path, bounds):
    with pytest.raises(SchemaMismatch):
        MetadataQuery(kind, path, **bounds)
