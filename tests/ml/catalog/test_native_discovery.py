"""Native metadata authorization and control-plane isolation."""

import multiprocessing
import threading
import time
from dataclasses import replace

import httpx
import pytest

from bootstrap.catalog_wiring import build_native_catalog
from bootstrap.ml_api import create_app
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.domain.catalog.models import DiscoveryFailed, DiscoveryTimeout, MetadataItem
from src.domain.catalog.native import ObjectMetadata, ObjectPage, ObjectQuery, OracleQuery
from src.domain.ml import Actor, CapacityExceeded, Forbidden, SchemaMismatch
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.native_runtime import MAX_RESPONSE_BYTES, NativeRuntime
from src.infrastructure.catalog.oracle_metadata import metadata_statement
from tests.ml.ingestion import test_multi_source_approval
from tests.ml.ingestion.multi_source_fixture import write_private_json

enrolled = test_multi_source_approval.enrolled


def grants(kind, *scopes, tenant="synthetic", connection="shared"):
    return {
        "contract": kind + "-discovery-v1",
        "grants": [
            {
                "tenant_id": tenant,
                "connection_ref": connection,
                "actor_ids": ["reader"],
                "scope": scope,
            }
            for scope in scopes
        ],
    }


ORACLE_SCOPE = {"owner": "APP", "table": "MEASUREMENTS", "columns": ["ID", "OPAQUE"]}
S3_SCOPE = {"bucket": "sample-data", "prefix": "equipment/", "operations": ["list"]}


class FakeOracle:
    calls = 0

    def fetch(self, connection, query, scopes, cancelled):
        self.calls += 1
        if query.kind == "owners":
            return (MetadataItem("APP"), MetadataItem("OTHER"))
        if query.kind == "tables":
            return (MetadataItem("MEASUREMENTS"), MetadataItem("UNGRANTED"))
        return (
            MetadataItem(
                "ID", native_type="NUMBER", nullable=False, ingestion_type="number", supported=True
            ),
            MetadataItem("OPAQUE", native_type="BLOB", supported=False),
            MetadataItem("UNGRANTED"),
        )


class FakeS3:
    def __init__(self):
        self.tokens = []

    def fetch(self, connection, query, token, cancelled):
        self.tokens.append(token)
        return ObjectPage(
            (query.prefix + "sub/", "outside/"),
            (
                ObjectMetadata(query.prefix + "data # é%?.jsonl", 14, None, '"opaque-3"'),
                ObjectMetadata("outside/data.jsonl", 123, None, None),
            ),
            "provider-secret-token" if token is None else None,
        )


@pytest.fixture
def discovery():
    actor = Actor("synthetic", "reader", frozenset({"ml:catalog:read"}))
    oracle_policy = grants("oracle", ORACLE_SCOPE)
    s3_policy = grants("s3", S3_SCOPE)
    oracle = OracleDiscovery(
        FileDiscoveryPolicy(
            "oracle-discovery-v1", {"shared": None}, lambda: oracle_policy, oracle_scope
        ),
        FakeOracle(),
    )
    s3 = S3Discovery(
        FileDiscoveryPolicy(
            "s3-discovery-v1", {"shared": None, "second": None}, lambda: s3_policy, object_scope
        ),
        FakeS3(),
    )
    return actor, oracle, s3, oracle_policy, s3_policy


@pytest.mark.asyncio
async def test_native_http_permissions_hierarchy_and_pagination(components, discovery):
    actor, oracle, s3, _, _ = discovery

    class Identities:
        async def resolve(self, token):
            if token == "reader":
                return actor
            return (
                replace(actor, tenant_id="other")
                if token == "foreign"
                else replace(actor, permissions=frozenset())
            )

    app = create_app(
        services=components.services,
        identity=Identities(),
        native_catalog=NativeCatalog(oracle, s3),
    )
    prefix = "/api/v1/catalog/native"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test" + prefix,
        headers={"Authorization": "Bearer reader"},
    ) as client:
        assert (await client.get("providers")).json() == {
            "databricks": False,
            "oracle": True,
            "s3": True,
        }
        for provider in ("oracle", "s3"):
            assert (await client.get(f"{provider}/connections")).json() == ["shared"]
            assert (
                await client.get(
                    f"{provider}/connections", headers={"Authorization": "Bearer foreign"}
                )
            ).json() == []
            assert (
                await client.get(
                    f"{provider}/connections", headers={"Authorization": "Bearer ingest"}
                )
            ).status_code == 403
        assert (await client.get("unknown/connections")).status_code == 422
        owner = await client.get("oracle/shared/owners", params={"limit": 1})
        assert owner.status_code == 200, owner.text
        assert [item["name"] for item in owner.json()["items"]] == ["APP"]
        assert owner.json()["next_offset"] == 1
        tables = await client.get("oracle/shared/tables", params={"owner": "APP"})
        assert [item["name"] for item in tables.json()["items"]] == ["MEASUREMENTS"]
        columns = await client.get(
            "oracle/shared/columns", params={"owner": "APP", "table": "MEASUREMENTS"}
        )
        assert [item["name"] for item in columns.json()["items"]] == ["ID", "OPAQUE"]
        assert columns.json()["items"][1]["supported"] is False
        assert columns.json()["version_discovery"] == "unavailable"
        for parent in ("OTHER", "app"):
            rejected = await client.get("oracle/shared/tables", params={"owner": parent})
            assert rejected.status_code == (403 if parent == "OTHER" else 422)
        assert (
            await client.get("oracle/shared/columns", params={"owner": "APP", "table": "UNGRANTED"})
        ).status_code == 403
        assert (await client.get("s3/shared/buckets")).json() == ["sample-data"]
        assert (
            await client.get("s3/shared/prefixes", params={"bucket": "sample-data"})
        ).json() == ["equipment/"]
        for bucket, path in (("sample-data", "equipment-other/"), ("unapproved", "equipment/")):
            assert (
                await client.get("s3/shared/objects", params={"bucket": bucket, "prefix": path})
            ).status_code == 403
        path = {"bucket": "sample-data", "prefix": "equipment/"}
        first = await client.get("s3/shared/objects", params=path)
        assert first.status_code == 200, first.text
        assert "provider-secret-token" not in first.text
        listing = first.json()
        assert listing["prefixes"] == ["equipment/sub/"]
        assert listing["objects"] == [
            {
                "key": "equipment/data # é%?.jsonl",
                "size": 14,
                "last_modified": None,
                "etag": '"opaque-3"',
            }
        ]
        assert listing["version_discovery"] == "unavailable"
        second = await client.get(
            "s3/shared/objects", params={**path, "cursor": listing["next_cursor"]}
        )
        assert second.status_code == 200 and second.json()["next_cursor"] is None
        assert (
            await client.get("s3/shared/objects", params={**path, "cursor": "x" * 200})
        ).status_code == 422
    assert s3.provider.tokens == [None, "provider-secret-token"]


def test_cursor_bound_to_identity_resource_and_policy(discovery):
    actor, _, s3, _, policy = discovery
    query = ObjectQuery("sample-data", "equipment/")
    policy["grants"] += grants("s3", S3_SCOPE, tenant="other")["grants"]
    policy["grants"] += grants("s3", S3_SCOPE, connection="second")["grants"]
    cursor = s3.browse(actor, "shared", query, None, lambda: False).next_cursor
    for principal, conn, new_query, bad_cursor in (
        (replace(actor, tenant_id="other"), "shared", query, cursor),
        (actor, "second", query, cursor),
        (actor, "shared", replace(query, prefix="equipment/nested/"), cursor),
        (actor, "shared", replace(query, limit=50), cursor),
        (actor, "shared", query, "x" * 43),
    ):
        with pytest.raises(SchemaMismatch):
            s3.browse(principal, conn, new_query, bad_cursor, lambda: False)
    assert s3.provider.tokens == [None]


@pytest.mark.parametrize("kind", ["oracle", "s3"])
def test_policy_revocation_during_provider_request(discovery, monkeypatch, kind):
    actor, oracle, s3, oracle_policy, s3_policy = discovery
    service, policy = (oracle, oracle_policy) if kind == "oracle" else (s3, s3_policy)
    original = service.provider.fetch

    def revoked(*args):
        result = original(*args)
        policy["grants"] = []
        return result

    monkeypatch.setattr(service.provider, "fetch", revoked)
    with pytest.raises(Forbidden):
        if kind == "oracle":
            oracle.browse(actor, "shared", OracleQuery("owners"), lambda: False)
        else:
            s3.browse(
                actor, "shared", ObjectQuery("sample-data", "equipment/"), None, lambda: False
            )


def test_exact_oracle_sql_scope_and_limit(discovery):
    actor, oracle, _, _, _ = discovery
    query = OracleQuery("columns", "APP", "MEASUREMENTS", limit=8, offset=3)
    statement, bind = metadata_statement(query, oracle.policy.scopes(actor, "shared"))
    assert "FROM ALL_TAB_COLUMNS" in statement and "OFFSET :skip ROWS FETCH NEXT :take" in statement
    assert "MEASUREMENTS" not in statement and "OPAQUE" not in statement
    assert bind == {
        "skip": 3,
        "take": 9,
        "selected_owner": "APP",
        "selected_table": "MEASUREMENTS",
        "owner_0": "APP",
        "table_0": "MEASUREMENTS",
        "col_0_0": "ID",
        "col_0_1": "OPAQUE",
    }


def _stall(deadline):
    time.sleep(3)
    return {}


def _oversized(deadline):
    return {"data": "a" * (MAX_RESPONSE_BYTES + 1)}


def _sensitive_failure(deadline):
    raise Exception("SYNTHETIC_UNSAFE_PRIVATE_ERROR")


def test_native_runtime_deadline_capacity_cancellation_and_cleanup():
    initial = {child.pid for child in multiprocessing.active_children()}
    runtime = NativeRuntime(timeout=0.3, capacity=1)
    for _ in range(2):
        with pytest.raises(DiscoveryTimeout):
            runtime.run(_stall, lambda: False)
    assert {child.pid for child in multiprocessing.active_children()} == initial

    active, cancel = threading.Event(), threading.Event()
    errors = []
    runtime = NativeRuntime(timeout=3, capacity=1)
    checks = 0

    def cancelled():
        nonlocal checks
        checks += 1
        if checks >= 2:
            active.set()
        return cancel.is_set()

    def run():
        try:
            runtime.run(_stall, cancelled)
        except DiscoveryFailed as error:
            errors.append(error)

    thread = threading.Thread(target=run)
    thread.start()
    try:
        assert active.wait(timeout=2)
        with pytest.raises(CapacityExceeded):
            runtime.run(_stall, lambda: False)
    finally:
        cancel.set()
        thread.join(timeout=3)
    assert not thread.is_alive() and len(errors) == 1
    assert "cancelled" in str(errors[0])
    for producer in (_oversized, _sensitive_failure):
        with pytest.raises(DiscoveryFailed) as caught:
            runtime.run(producer, lambda: False)
        assert "SYNTHETIC_UNSAFE_PRIVATE_ERROR" not in str(caught.value)
    assert {child.pid for child in multiprocessing.active_children()} == initial


@pytest.mark.parametrize("enabled", [(), ("oracle",), ("s3",), ("oracle", "s3")])
def test_native_bootstrap_independent_enrollment(tmp_path, monkeypatch, enabled):
    from importlib.machinery import ModuleSpec

    monkeypatch.setattr("bootstrap.catalog_wiring.find_spec", lambda name: ModuleSpec(name, None))
    for kind, fields, scope in (
        (
            "oracle",
            {
                "host": "db.example.org",
                "port": 2484,
                "service": "APP",
                "username": "META",
                "password_file": str(tmp_path / "oracle"),
            },
            ORACLE_SCOPE,
        ),
        (
            "s3",
            {
                "endpoint_url": "https://objects.example.org",
                "region": "us-east-1",
                "addressing_style": "path",
                "principal": "discovery-reader",
                "access_key_id_file": str(tmp_path / "meta-access"),
                "secret_access_key_file": str(tmp_path / "meta-secret"),
            },
            S3_SCOPE,
        ),
    ):
        prefix = f"ML_CATALOG_{kind.upper()}"
        monkeypatch.setenv(prefix + "_ENABLED", "true" if kind in enabled else "false")
        connection_file, policy_file = (
            tmp_path / (kind + "-connections.json"),
            tmp_path / (kind + "-policy.json"),
        )
        monkeypatch.setenv(prefix + "_CONNECTIONS_FILE", str(connection_file))
        monkeypatch.setenv(prefix + "_POLICY_FILE", str(policy_file))
        if kind in enabled:
            write_private_json(
                connection_file,
                {"contract": kind + "-discovery-connections-v1", "connections": {"shared": fields}},
            )
            write_private_json(policy_file, grants(kind, scope))
    catalog = build_native_catalog()
    if not enabled:
        assert catalog is None
    else:
        assert (catalog.oracle is not None) == ("oracle" in enabled)
        assert (catalog.s3 is not None) == ("s3" in enabled)


def test_missing_or_malformed_policy_fails_closed(tmp_path):
    path = tmp_path / "policy.json"
    from bootstrap.ingestion_enrollment import private_mapping

    def read():
        return private_mapping(path)

    for text in (
        None,
        '{"contract":"incorrect","grants":[]}',
        '{"contract":"oracle-discovery-v1","grants":[],"grants":[]}',
    ):
        if text is not None:
            path.touch(mode=0o600)
            path.write_text(text)
        with pytest.raises(Forbidden):
            FileDiscoveryPolicy("oracle-discovery-v1", {"shared": None}, read, oracle_scope)


@pytest.mark.parametrize("kind", ["oracle", "s3"])
def test_native_discovery_enrollment_rejects_acquisition_credentials(
    tmp_path, monkeypatch, enrolled, kind
):
    from dataclasses import asdict
    from importlib.machinery import ModuleSpec

    monkeypatch.setattr("bootstrap.catalog_wiring.find_spec", lambda name: ModuleSpec(name, None))
    _, _, definitions, enrollments = enrolled
    connection, _ = definitions[kind]
    acquisition, _ = enrollments[kind]
    data = asdict(connection)
    ref = data.pop("reference")
    prefix = f"ML_CATALOG_{kind.upper()}"
    monkeypatch.setenv(prefix + "_ENABLED", "true")
    monkeypatch.setenv("ML_" + kind.upper() + "_ENROLLMENT_FILE", str(acquisition.enrollment_file))
    discovery, policy = tmp_path / "discovery.json", tmp_path / "discovery-policy.json"
    monkeypatch.setenv(prefix + "_CONNECTIONS_FILE", str(discovery))
    monkeypatch.setenv(prefix + "_POLICY_FILE", str(policy))
    write_private_json(
        discovery, {"contract": kind + "-discovery-connections-v1", "connections": {ref: data}}
    )
    scope = ORACLE_SCOPE if kind == "oracle" else S3_SCOPE
    write_private_json(policy, grants(kind, scope, connection=ref))
    with pytest.raises(ValueError, match="Invalid native discovery enrollment"):
        build_native_catalog()


def test_native_disabled_without_importing_sdk(monkeypatch):
    for kind in ("S3", "ORACLE"):
        monkeypatch.setenv(f"ML_CATALOG_{kind}_ENABLED", "false")
        monkeypatch.setenv(f"ML_CATALOG_{kind}_CONNECTIONS_FILE", "/nonexistent/unused")

    def unexpected(_name):
        pytest.fail("Disabled discovery attempted optional SDK resolution")

    monkeypatch.setattr("bootstrap.catalog_wiring.find_spec", unexpected)
    assert build_native_catalog() is None
