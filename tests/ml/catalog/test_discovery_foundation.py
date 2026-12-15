"""Qualify real Catalog composition with isolated Identity and controlled provider edges."""

from contextlib import asynccontextmanager
from importlib.machinery import ModuleSpec
from itertools import combinations
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event

import server
from bootstrap import catalog_wiring, ingestion_wiring
from bootstrap.components import ModuleDefinition, ModuleExports
from bootstrap.ml_api import create_app
from src.api.auth import IdentityServices
from src.api.identity.routers import router as identity_router
from src.config.settings import Settings
from src.domain.catalog.models import DiscoveryFailed, MetadataItem
from src.domain.catalog.native import ObjectLookupQuery, ObjectMetadata, ObjectPage
from src.domain.identity.models import Principal
from src.domain.ml import Actor, AuthenticationRequired
from src.infrastructure.catalog.databricks_metadata import DatabricksMetadataProvider
from src.infrastructure.catalog.oracle_metadata import OracleMetadataProvider
from src.infrastructure.catalog.s3_metadata import S3MetadataProvider
from tests.ml.ingestion.multi_source_fixture import write_private_json

PROVIDERS = ("databricks", "oracle", "s3")
CASES = [
    (),
    *(combo for size in (1, 2) for combo in combinations(PROVIDERS, size)),
    PROVIDERS,
]
ROOT = "/api/v1/catalog"
AVAILABILITY = f"{ROOT}/native/providers"
CONNECTIONS = {
    "databricks": f"{ROOT}/connections",
    "oracle": f"{ROOT}/native/oracle/connections",
    "s3": f"{ROOT}/native/s3/connections",
}
BROWSE = {
    "databricks": (
        f"{ROOT}/shared/columns",
        {"catalog": "fixture", "schema": "sensor", "table": "events"},
    ),
    "oracle": (
        f"{ROOT}/native/oracle/shared/columns",
        {"owner": "APP", "table": "MEASUREMENTS"},
    ),
    "s3": (
        f"{ROOT}/native/s3/shared/objects",
        {"bucket": "fixture-bucket", "prefix": "approved/"},
    ),
}
DATABRICKS_TABLE_OPERATIONS = {
    "table": {"catalog": "fixture", "schema": "sensor", "table": "events"},
    "tables/search": {"catalog": "fixture", "schema": "sensor", "prefix": "ev"},
}
ORACLE_TABLE_OPERATIONS = {
    "table": {"owner": "APP", "table": "MEASUREMENTS"},
    "tables/search": {"owner": "APP", "prefix": "MEASURE"},
}
S3_OBJECT_OPERATIONS = {
    "object": {"bucket": "fixture-bucket", "key": "approved/readable"},
    "objects/search": {"bucket": "fixture-bucket", "prefix": "approved/", "name_prefix": "read"},
}
READER = {"Authorization": "Bearer reader"}


def fail_if_called(*args, **kwargs):
    pytest.fail("Discovery startup or browse touched an excluded dependency")


@pytest.fixture
def catalog_factory(monkeypatch, tmp_path, components):
    config = Settings(
        _env_file=None,
        task_backend="disabled",
        mongo_enabled=False,
        identity_enabled=True,
        identity_database_url="postgresql+psycopg://identity@fixture/ml",
        jwt_secret="local-test-only-identity-" * 3,
    )
    principals = {
        "reader": Principal("reader", "tenant", "reader", frozenset({"ml.catalog.read"})),
        "foreign": Principal("reader", "foreign", "reader", frozenset({"ml.catalog.read"})),
        "ungranted": Principal("other", "tenant", "other", frozenset({"ml.catalog.read"})),
        **{
            permission: Principal(permission, "tenant", permission, frozenset({permission}))
            for permission in ("ml.source.manage", "ml.ingest", "ml.train", "ml.predict")
        },
    }

    async def authenticate(token):
        if token not in principals:
            raise AuthenticationRequired("Unknown fixture session")
        return principals[token]

    @asynccontextmanager
    async def identity_lifespan(_context):
        yield ModuleExports(services=IdentityServices(SimpleNamespace(authenticate=authenticate)))

    identity = ModuleDefinition(
        "identity", kind="platform", routers=(identity_router,), lifespan=identity_lifespan
    )
    original_open = server.open_resources

    async def synthetic_resources(stack, settings):
        return await original_open(stack, settings.model_copy(update={"identity_enabled": False}))

    monkeypatch.setattr("bootstrap.config.load_settings", lambda: config)
    monkeypatch.setattr("bootstrap.wiring.build_modules", lambda settings: [identity])
    monkeypatch.setattr("bootstrap.ml_api.build_components", lambda settings: components)
    monkeypatch.setattr(server, "open_resources", synthetic_resources)
    monkeypatch.setattr(ingestion_wiring, "build_ingestion", fail_if_called)
    monkeypatch.setenv("ML_INGESTION_ENABLED", "false")
    for key in (
        "ML_DATABRICKS_CONNECTIONS_FILE",
        "ML_ORACLE_ENROLLMENT_FILE",
        "ML_S3_ENROLLMENT_FILE",
    ):
        monkeypatch.delenv(key, raising=False)

    attempts = []
    monkeypatch.setattr(
        catalog_wiring, "find_spec", lambda name: attempts.append(name) or ModuleSpec(name, None)
    )
    calls, failures, revocations, policies = [], set(), set(), {}
    synthetic_files = {
        "databricks": (
            {
                "server_hostname": "dbc-synthetic.cloud.databricks.com",
                "http_path": "/sql/1.0/warehouses/abcd",
                "client_id": "catalog-client",
                "client_secret_file": str(tmp_path / "no-db-secret"),
            },
            {"table_scope": ["fixture", "sensor", "events"], "columns": ["VISIBLE"]},
        ),
        "oracle": (
            {
                "host": "db.example.test",
                "port": 2484,
                "service": "APP",
                "username": "BROWSER",
                "password_file": str(tmp_path / "no-oracle-secret"),
            },
            {"scope": {"owner": "APP", "table": "MEASUREMENTS", "columns": ["VISIBLE"]}},
        ),
        "s3": (
            {
                "endpoint_url": "https://objects.example.test",
                "region": "us-east-1",
                "addressing_style": "path",
                "principal": "catalog",
                "access_key_id_file": str(tmp_path / "no-access-key"),
                "secret_access_key_file": str(tmp_path / "no-secret-key"),
            },
            {"scope": {"bucket": "fixture-bucket", "prefix": "approved/", "operations": ["list"]}},
        ),
    }

    def configure(enabled):
        for provider, (connection, scope) in synthetic_files.items():
            prefix = "ML_CATALOG" + ("" if provider == "databricks" else "_" + provider.upper())
            active = provider in enabled
            monkeypatch.setenv(prefix + "_ENABLED", str(active).lower())
            enrollment = tmp_path / f"{provider}-connections.json"
            policy = tmp_path / f"{provider}-policy.json"
            for key, path in (("_CONNECTIONS_FILE", enrollment), ("_POLICY_FILE", policy)):
                monkeypatch.setenv(
                    prefix + key, str(path if active else tmp_path / "must-not-read")
                )
            if not active:
                continue
            connections = {"shared": connection}
            if provider != "databricks":
                connections = {
                    "contract": f"{provider}-discovery-connections-v1",
                    "connections": connections,
                }
            write_private_json(enrollment, connections)
            grant = {
                "tenant_id": "tenant",
                "actor_ids": ["reader"],
                "connection_ref": "shared",
                **scope,
            }
            envelope = {"contract": f"{provider}-discovery-v1", "grants": [grant]}
            write_private_json(policy, envelope)
            policies[provider] = (policy, envelope)
        return create_app()

    def record(provider):
        calls.append(provider)
        if provider in failures:
            raise DiscoveryFailed("Metadata request failed")
        if provider in revocations:
            path, envelope = policies[provider]
            write_private_json(path, {**envelope, "grants": []})

    def databricks(_self, connection_ref, query, scopes):
        record("databricks")
        if query.kind in {"table_lookup", "table_search"}:
            return (MetadataItem("events", table_type="MANAGED", data_format="DELTA"),)
        return (MetadataItem("VISIBLE"), MetadataItem("PRIVATE_COLUMN"))

    def oracle(_self, connection, query, scopes, cancelled):
        record("oracle")
        if query.kind in {"table_lookup", "table_search"}:
            return (MetadataItem("MEASUREMENTS"),)
        return (MetadataItem("VISIBLE"), MetadataItem("PRIVATE_COLUMN"))

    def s3(_self, connection, query, token, cancelled):
        record("s3")
        if isinstance(query, ObjectLookupQuery):
            return ObjectPage((), (ObjectMetadata("approved/readable", 12, None, None),), None)
        return ObjectPage(
            (),
            (
                ObjectMetadata("approved/readable", 12, None, None),
                ObjectMetadata("outside/PRIVATE_OBJECT", 12, None, None),
            ),
            "PRIVATE_PROVIDER_CURSOR",
        )

    monkeypatch.setattr(DatabricksMetadataProvider, "fetch", databricks)
    monkeypatch.setattr(OracleMetadataProvider, "fetch", oracle)
    monkeypatch.setattr(S3MetadataProvider, "fetch", s3)
    return SimpleNamespace(
        configure=configure,
        calls=calls,
        attempts=attempts,
        failures=failures,
        revocations=revocations,
        policies=policies,
    )


@pytest.mark.parametrize("enabled", CASES, ids=[f"CFG-{i:02d}" for i in range(1, 9)])
def test_production_discovery_profiles_are_independent(catalog_factory, components, enabled):
    # Build the unmodified factory with ordinary Management services, Catalog configuration
    # and policies. Identity and external connections are controlled test boundaries.
    with TestClient(catalog_factory.configure(())) as off:
        base_paths = set(off.get("/openapi.json").json()["paths"])

    sql = []

    def record_sql(conn, cursor, statement, params, context, executemany):
        sql.append(statement)

    event.listen(components.database.engine, "before_cursor_execute", record_sql)
    try:
        with TestClient(catalog_factory.configure(enabled)) as client:
            paths = set(client.get("/openapi.json").json()["paths"])
            assert {path for path in paths if not path.startswith(ROOT + "/")} == base_paths
            assert not any(path.startswith("/api/v1/ingestion") for path in paths)
            assert (AVAILABILITY in paths) is bool(enabled)
            assert (CONNECTIONS["databricks"] in paths) is ("databricks" in enabled)
            capabilities = client.get("/api/v1/platform/capabilities", headers=READER).json()[
                "items"
            ]
            entries = {item["id"]: item for item in capabilities}
            assert ("catalog" in entries) is bool(enabled)
            assert not {"source-management", "ingestion"} & entries.keys()
            if enabled:
                expected_path = (
                    CONNECTIONS["databricks"] if "databricks" in enabled else AVAILABILITY
                )
                assert entries["catalog"]["url"] == expected_path
                assert client.get(AVAILABILITY, headers=READER).json() == {
                    provider: provider in enabled for provider in PROVIDERS
                }
            else:
                assert client.get(AVAILABILITY, headers=READER).status_code == 404

            for provider in PROVIDERS:
                lookup = client.get(CONNECTIONS[provider], headers=READER)
                assert lookup.status_code == (200 if provider in enabled else 404)
                if provider in enabled:
                    assert "shared" in lookup.text
            assert catalog_factory.calls == []
            if {"oracle", "s3"} <= set(enabled):
                native = client.app.state.native_catalog
                assert native.oracle.provider.runtime is native.s3.provider.runtime
            assert set(catalog_factory.attempts) == {
                package
                for provider, packages in (("oracle", ("oracledb",)), ("s3", ("boto3", "botocore")))
                for package in packages
                if provider in enabled
            }

            for provider in enabled:
                path, params = BROWSE[provider]
                response = client.get(path, params=params, headers=READER)
                assert response.status_code == 200, response.text
                assert ("approved/readable" if provider == "s3" else "VISIBLE") in response.text
                assert "PRIVATE_" not in response.text
            assert catalog_factory.calls == list(enabled)
            for operation, params in DATABRICKS_TABLE_OPERATIONS.items():
                path = f"{ROOT}/shared/{operation}"
                template_path = f"{ROOT}/{{connection_ref}}/{operation}"
                assert (template_path in paths) is ("databricks" in enabled)
                response = client.get(path, params=params, headers=READER)
                assert response.status_code == (200 if "databricks" in enabled else 404)
                if "databricks" in enabled:
                    payload = response.json()
                    if operation == "table":
                        assert payload["status"] == "found" and payload["item"]["name"] == "events"
                    else:
                        assert [item["name"] for item in payload["items"]] == ["events"]
            assert catalog_factory.calls == list(enabled) + (
                ["databricks", "databricks"] if "databricks" in enabled else []
            )
            for operation, params in ORACLE_TABLE_OPERATIONS.items():
                path = f"{ROOT}/native/oracle/shared/{operation}"
                template_path = f"{ROOT}/native/oracle/{{connection}}/{operation}"
                assert (template_path in paths) is bool(enabled)
                result = client.get(path, params=params, headers=READER)
                assert result.status_code == (200 if "oracle" in enabled else 404)
                if "oracle" in enabled:
                    payload = result.json()
                    if operation == "table":
                        assert payload["status"] == "found" and payload["owner"] == "APP"
                    else:
                        assert [item["name"] for item in payload["items"]] == ["MEASUREMENTS"]
                elif enabled:
                    assert result.json()["message"] == "Oracle discovery is disabled"

            for operation, params in S3_OBJECT_OPERATIONS.items():
                path = f"{ROOT}/native/s3/shared/{operation}"
                template_path = f"{ROOT}/native/s3/{{connection}}/{operation}"
                assert (template_path in paths) is bool(enabled)
                result = client.get(path, params=params, headers=READER)
                assert result.status_code == (200 if "s3" in enabled else 404)
                if "s3" in enabled:
                    payload = result.json()
                    if operation == "object":
                        assert payload["status"] == "found"
                        assert payload["item"]["key"] == "approved/readable"
                        assert "next_cursor" not in payload
                    else:
                        assert [item["key"] for item in payload["objects"]] == ["approved/readable"]
                        assert "PRIVATE_" not in result.text
                elif enabled:
                    assert result.json()["message"] == "S3 discovery is disabled"

            assert catalog_factory.calls == (
                list(enabled)
                + (["databricks"] * 2 if "databricks" in enabled else [])
                + (["oracle"] * 2 if "oracle" in enabled else [])
                + (["s3"] * 2 if "s3" in enabled else [])
            )
    finally:
        event.remove(components.database.engine, "before_cursor_execute", record_sql)
    assert sql == []


@pytest.mark.parametrize("provider", PROVIDERS)
def test_discovery_authority_and_revocation(catalog_factory, provider):
    assert Actor.from_identity("tenant", "reader", frozenset({"ml.catalog.read"})).permissions == {
        "ml.catalog.read",
        "ml:catalog:read",
    }
    with TestClient(catalog_factory.configure(PROVIDERS)) as client:
        path, params = BROWSE[provider]
        assert client.get(path, params=params).status_code == 401
        for principal in (
            "foreign",
            "ungranted",
            "ml.source.manage",
            "ml.ingest",
            "ml.train",
            "ml.predict",
        ):
            assert (
                client.get(
                    path, params=params, headers={"Authorization": "Bearer " + principal}
                ).status_code
                == 403
            )
        for first, value, code in (
            (next(iter(params)), "UNAPPROVED" if provider != "s3" else "unapproved", 403),
            ("limit", 0, 422),
        ):
            assert (
                client.get(path, params={**params, first: value}, headers=READER).status_code
                == code
            )
        assert catalog_factory.calls == []
        catalog_factory.revocations.add(provider)
        response = client.get(path, params=params, headers=READER)
        assert response.status_code == 403
        assert "PRIVATE_" not in response.text and "VISIBLE" not in response.text
        assert catalog_factory.calls == [provider]
        policy, initial = catalog_factory.policies[provider]
        write_private_json(policy, initial)
        catalog_factory.revocations.clear()
        catalog_factory.failures.add(provider)
        response = client.get(path, params=params, headers=READER)
        assert response.status_code == 503 and response.json()["code"] == "CATALOG_UNAVAILABLE"
        assert client.get(AVAILABILITY, headers=READER).json() == dict.fromkeys(PROVIDERS, True)
        for other, (peer_path, peer_params) in BROWSE.items():
            if other != provider:
                assert client.get(peer_path, params=peer_params, headers=READER).status_code == 200
        catalog_factory.failures.clear()
        assert client.get(path, params=params, headers=READER).status_code == 200


@pytest.mark.parametrize("provider", PROVIDERS)
def test_management_remains_responsive_while_discovery_is_in_flight(
    catalog_factory, monkeypatch, provider
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    adapter = {
        "databricks": DatabricksMetadataProvider,
        "oracle": OracleMetadataProvider,
        "s3": S3MetadataProvider,
    }[provider]
    original = adapter.fetch
    requested, release = Event(), Event()

    def held_fetch(*args, **kwargs):
        requested.set()
        assert release.wait(timeout=8)
        return original(*args, **kwargs)

    monkeypatch.setattr(adapter, "fetch", held_fetch)
    with TestClient(catalog_factory.configure(PROVIDERS)) as client, ThreadPoolExecutor(2) as pool:
        path, params = BROWSE[provider]
        pending = pool.submit(client.get, path, params=params, headers=READER)
        try:
            assert requested.wait(timeout=4)
            info = pool.submit(client.get, "/api/v1/platform/info").result(timeout=3)
            assert info.status_code == 200 and not pending.done()
        finally:
            release.set()
        assert pending.result(timeout=3).status_code == 200
