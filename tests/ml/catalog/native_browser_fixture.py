"""Disposable same-origin browser fixture for native Catalog and SQL ingestion."""

import argparse
import asyncio
import hashlib
import json
import os
import threading
from contextlib import ExitStack, asynccontextmanager, contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Literal
from unittest.mock import patch

import uvicorn
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

import server
from bootstrap.components import ModuleDefinition, ModuleExports
from bootstrap.ingestion_wiring import IngestionSettings, build_ingestion
from bootstrap.ml_api import create_app as create_management
from bootstrap.ml_config import MLSettings
from bootstrap.ml_gateway import create_app as create_gateway
from bootstrap.ml_wiring import build_components
from src.api.auth import IdentityServices
from src.api.identity.routers import router as identity_router
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.application.catalog.service import CatalogService
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.catalog.models import MetadataItem
from src.domain.catalog.native import (
    ObjectLookupQuery,
    ObjectMetadata,
    ObjectPage,
    ObjectSearchQuery,
)
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import Actor
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.oracle_metadata import OracleMetadataProvider
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.catalog.s3_metadata import S3MetadataProvider
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig as Warehouse
from src.infrastructure.ingestion.adapters.oracle import contract as oracle
from src.infrastructure.ingestion.adapters.s3 import contract as s3
from src.infrastructure.ingestion.adapters.s3 import worker
from src.infrastructure.persistence.ml_database import datasets, jobs, metadata
from src.infrastructure.security import JwtTokenCodec
from tests.ml.catalog.test_native_discovery import (
    ORACLE_SCOPE,
    S3_SCOPE,
    FakeOracle,
    grants,
)
from tests.ml.ingestion.multi_source_fixture import exact_enrollment, write_private_json
from tests.ml.ingestion.test_service import count_rows
from tests.test_identity import PASSWORD, SECRET, FakePasswords, FakeRepository

TENANT = "synthetic"
BYTES = b'{"id":1}\n'


ORACLE_ARCHIVE = ORACLE_SCOPE | {"table": "MEASUREMENTS_ARCHIVE"}


class ExplorerOracle(FakeOracle):
    def fetch(self, connection, query, scopes, cancelled):
        if query.kind == "table_lookup":
            return (MetadataItem(query.table),)
        if query.kind == "table_search":
            return tuple(
                MetadataItem(name)
                for name in ("MEASUREMENTS", "MEASUREMENTS_ARCHIVE")
                if name.startswith(query.prefix)
            )
        return super().fetch(connection, query, scopes, cancelled)


class ExplorerS3:
    objects = tuple(
        ObjectMetadata(key, size, "2026-01-01T12:00:00+00:00", '"opaque"')
        for size, key in enumerate(
            (
                "equipment/data # é%?.jsonl",
                "equipment/trace file.jsonl",
                "equipment/trace+file.jsonl",
                "equipment/trace%2B測試.jsonl",
                "equipment/sub/child.jsonl",
            ),
            14,
        )
    )

    def fetch(self, connection, query, token, cancelled):
        if isinstance(query, ObjectLookupQuery):
            return ObjectPage(
                (), tuple(item for item in self.objects if item.key == query.key), None
            )

        directory = query.prefix

        def child(key):
            return key.startswith(directory) and "/" not in key[len(directory) :].removesuffix("/")

        objects = tuple(item for item in self.objects if child(item.key))
        prefixes = ("equipment/sub/",) if directory == "equipment/" else ()
        if isinstance(query, ObjectSearchQuery):
            objects = tuple(
                item for item in objects if item.key.startswith(directory + query.name_prefix)
            )
            prefixes = tuple(
                prefix for prefix in prefixes if prefix.startswith(directory + query.name_prefix)
            )
        if not objects and not prefixes:
            return ObjectPage((), (), None)
        if token is None:
            return ObjectPage(prefixes, objects[:2], "fixture-next-page")
        assert token == "fixture-next-page"
        return ObjectPage((), objects[2:], None)


def databricks_fixture(*actor_ids):
    policy = DatabricksDiscoveryPolicy(
        {
            "warehouse": Warehouse(
                "synthetic.cloud.databricks.com",
                "/sql/1.0/warehouses/abcd",
                access_token_env="ML_DISCOVERY_DATABRICKS_TOKEN",
            )
        },
        lambda: {
            "contract": "databricks-discovery-v1",
            "grants": [
                {
                    "tenant_id": TENANT,
                    "actor_ids": list(actor_ids),
                    "connection_ref": "warehouse",
                    "table_scope": ["synthetic", "fdc"],
                    "columns": ["temperature"],
                }
            ],
        },
    )

    class Metadata:
        def fetch(self, connection, query, scopes):
            if query.kind == "catalogs":
                return (MetadataItem("synthetic"),)
            if query.kind == "schemas":
                return (MetadataItem("fdc"),)
            if query.kind == "columns":
                return (
                    MetadataItem(
                        "temperature",
                        native_type="DOUBLE",
                        nullable=False,
                        ingestion_type="number",
                        supported=True,
                    ),
                )
            tables = ("event_trace", "event_unlisted")
            if query.kind == "tables":
                tables = tables[:1]
            elif query.kind == "table_lookup":
                tables = tuple(name for name in tables if name == query.path[-1])
            else:
                tables = tuple(name for name in tables if name.startswith(query.prefix))
            return tuple(
                MetadataItem(name, table_type="MANAGED", data_format="DELTA") for name in tables
            )[query.offset : query.offset + query.limit + 1]

    return CatalogService(policy, Metadata())


class ObjectAcquisition:
    def stream(self, connection, template, limits, control, deadline):
        control.check()
        assert template.key == "equipment/data # é%?.jsonl"
        yield BYTES


def build_acquisition(root, database, database_url, manager_id, reader_id):
    oracle_connection = oracle.ConnectionConfig(
        "shared",
        "synthetic-oracle.example.org",
        2484,
        "APP",
        "INGESTION",
        root / "worker-db-password",
    )
    oracle_template = oracle.Template(
        "fixture-template",
        "shared",
        "APP",
        "MEASUREMENTS",
        (oracle.Column("ID", "id", "integer"),),
        ("ID",),
        None,
    )
    s3_connection = s3.ConnectionConfig(
        "shared",
        "https://synthetic-objects.example.org",
        "us-east-1",
        "path",
        "worker-synthetic",
        root / "worker-aws-id",
        root / "worker-aws-secret",
    )
    s3_template = s3.Template(
        "fixture-template",
        "shared",
        "sample-data",
        "equipment/data # é%?.jsonl",
        "content",
        expected_sha256=hashlib.sha256(BYTES).hexdigest(),
    )
    oracle_inputs, _ = exact_enrollment(
        root,
        "oracle-sql",
        oracle_connection,
        oracle_template,
        TENANT,
        manager_id,
        reader_id,
    )
    s3_inputs, _ = exact_enrollment(
        root,
        "s3-object",
        s3_connection,
        s3_template,
        TENANT,
        manager_id,
        reader_id,
    )
    databricks_connections = root / "databricks-connections.json"
    databricks_connections.write_text(
        json.dumps(
            {
                "shared": {
                    "server_hostname": "dbc-synthetic.cloud.databricks.com",
                    "http_path": "/sql/1.0/warehouses/abcd",
                    "access_token_env": "DIE_BROWSER_UNUSED_TOKEN",
                }
            }
        )
    )
    databricks_policy = root / "databricks-policy.json"
    databricks_policy.write_text(
        json.dumps(
            {
                "contract": "databricks-access-v1",
                "grants": [
                    {
                        "tenant_id": TENANT,
                        "manager_ids": [manager_id],
                        "actor_ids": [reader_id],
                        "template": {
                            "connection_ref": "shared",
                            "table": ["synthetic", "fdc", "trace"],
                            "delta_version": 128,
                            "projection": [{"name": "temperature", "type": "float"}],
                            "predicates": [{"column": "temperature", "operator": "ge", "value": 0}],
                        },
                        "table_scope": ["synthetic", "fdc"],
                        "limits": ExtractionLimits().to_dict(),
                    }
                ],
            }
        )
    )
    ingress_settings = IngestionSettings(
        database_url=database_url,
        raw_root=root / "raw",
        databricks_enabled=True,
        databricks_require_runtime_contract=True,
        databricks_connections_file=databricks_connections,
        databricks_policy_file=databricks_policy,
        oracle=oracle_inputs,
        s3=s3_inputs,
    )
    with patch.object(worker, "S3ObjectClient", ObjectAcquisition):
        ingress = build_ingestion(ingress_settings, database=database)

    def replace_template(provider: Literal["oracle", "s3"]):
        # Simulate operator replacement and reload the Management approval
        # composition against the same database while the browser stays open.
        if provider == "oracle":
            connection = oracle_connection
            template = replace(oracle_template, scn=12346)
        else:
            connection = s3_connection
            template = replace(s3_template, expected_sha256="b" * 64)
        _, grant = exact_enrollment(
            root,
            "oracle-sql" if provider == "oracle" else "s3-object",
            connection,
            template,
            TENANT,
            manager_id,
            reader_id,
        )
        reloaded = build_ingestion(ingress_settings, database=database)
        return reloaded.source_management, grant["template_digest"]

    return ingress, replace_template


@contextmanager
def discovery_only_environment(root: Path, provider: Literal["oracle", "s3"], actor_id: str):
    prefix = f"ML_CATALOG_{provider.upper()}"
    connections = root / f"{provider}-discovery-connections.json"
    policy = root / f"{provider}-discovery-policy.json"
    if provider == "oracle":
        connection = {
            "host": "oracle.example.test",
            "port": 2484,
            "service": "APP",
            "username": "METADATA",
            "password_file": str(root / "unused-password"),
        }
        scope = ORACLE_SCOPE
    else:
        connection = {
            "endpoint_url": "https://objects.example.test",
            "region": "us-east-1",
            "addressing_style": "path",
            "principal": "metadata-reader",
            "access_key_id_file": str(root / "unused-access-key"),
            "secret_access_key_file": str(root / "unused-secret-key"),
        }
        scope = S3_SCOPE
    write_private_json(
        connections,
        {
            "contract": f"{provider}-discovery-connections-v1",
            "connections": {"shared": connection},
        },
    )
    approved = grants(provider, *((scope, ORACLE_ARCHIVE) if provider == "oracle" else (scope,)))
    for grant in approved["grants"]:
        grant["actor_ids"] = [actor_id]
    write_private_json(policy, approved)
    with patch.dict(
        os.environ,
        {
            "ML_INGESTION_ENABLED": "false",
            "ML_ORACLE_ENROLLMENT_FILE": "",
            "ML_S3_ENROLLMENT_FILE": "",
            "ML_CATALOG_ENABLED": "false",
            "ML_CATALOG_ORACLE_ENABLED": str(provider == "oracle").lower(),
            "ML_CATALOG_S3_ENABLED": str(provider == "s3").lower(),
            f"{prefix}_CONNECTIONS_FILE": str(connections),
            f"{prefix}_POLICY_FILE": str(policy),
        },
    ):
        yield


async def build(
    root: Path,
    assets: Path,
    discovery_only: Literal["oracle", "s3", "databricks", "off"] | None = None,
) -> FastAPI:
    identity_repo = FakeRepository()
    identity = IdentityService(
        identity_repo,
        FakePasswords(),
        JwtTokenCodec(SECRET, "backend", "backend-api"),
        access_token_seconds=900,
        dummy_password_hash="dummy",
    )
    manager = await identity.bootstrap_admin(TENANT, "manager", PASSWORD)
    reader = await identity.bootstrap_admin(TENANT, "reader", PASSWORD)
    explorer = await identity.bootstrap_admin(TENANT, "explorer", PASSWORD)
    for user, scopes in (
        (manager, {"ml.catalog.read", "ml.source.manage"}),
        (explorer, {"ml.catalog.read"}),
        (reader, {"ml.ingest", "ml.ingestion.read"}),
    ):
        await identity_repo.update_user(
            TENANT, user.user_id, active=True, permissions=frozenset(scopes)
        )
    (root / "actors.json").write_text(json.dumps({"reader_id": reader.user_id}))

    settings = MLSettings(
        database_url=f"sqlite:///{root / 'jobs.db'}",
        dataset_root=root / "datasets",
        artifact_root=root / "artifacts",
        execution_root=root / "executions",
    )
    components = build_components(settings)
    metadata.create_all(components.database.engine)
    ingress = reload_template = None
    if discovery_only is None:
        ingress, reload_template = build_acquisition(
            root, components.database, settings.database_url, manager.user_id, reader.user_id
        )

    @asynccontextmanager
    async def identity_lifespan(_ctx):
        yield ModuleExports(services=IdentityServices(identity))

    identity_module = ModuleDefinition(
        name="identity",
        kind="platform",
        routers=(identity_router,),
        lifespan=identity_lifespan,
    )
    config = Settings(
        _env_file=None,
        task_backend="disabled",
        identity_enabled=True,
        identity_database_url="postgresql+psycopg://identity@fixture/ml",
        jwt_secret=SECRET,
    )
    synthetic_config = Settings(
        _env_file=None,
        task_backend="disabled",
        mongo_enabled=False,
        identity_enabled=False,
    )
    real_open = server.open_resources

    async def open_without_external_dependencies(stack, _config):
        return await real_open(stack, synthetic_config)

    with ExitStack() as stack:
        for target, value in (
            ("bootstrap.config.load_settings", config),
            ("bootstrap.wiring.build_modules", [identity_module]),
            ("bootstrap.ml_api.build_components", components),
            ("bootstrap.ml_api.MLSettings.from_env", settings),
        ):
            stack.enter_context(patch(target, return_value=value))
        stack.enter_context(
            patch("server.open_resources", side_effect=open_without_external_dependencies)
        )
        if discovery_only is None:

            def policy(kind, scope, parser):
                value = grants(kind, *((scope, ORACLE_ARCHIVE) if kind == "oracle" else (scope,)))
                for grant in value["grants"]:
                    grant["actor_ids"] = [manager.user_id, explorer.user_id]
                return FileDiscoveryPolicy(
                    kind + "-discovery-v1", {"shared": None}, lambda: value, parser
                )

            native = NativeCatalog(
                OracleDiscovery(policy("oracle", ORACLE_SCOPE, oracle_scope), ExplorerOracle()),
                S3Discovery(policy("s3", S3_SCOPE, object_scope), ExplorerS3()),
            )

            for target, value in (
                ("bootstrap.ingestion_wiring.ingress_enabled", True),
                ("bootstrap.ingestion_wiring.build_ingestion", ingress),
                (
                    "bootstrap.catalog_wiring.build_catalog",
                    databricks_fixture(manager.user_id, explorer.user_id),
                ),
                ("bootstrap.catalog_wiring.build_native_catalog", native),
            ):
                stack.enter_context(patch(target, return_value=value))
        else:
            if discovery_only in {"databricks", "off"}:
                stack.enter_context(
                    patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=False)
                )
                stack.enter_context(
                    patch(
                        "bootstrap.catalog_wiring.build_catalog",
                        return_value=(
                            databricks_fixture(explorer.user_id)
                            if discovery_only == "databricks"
                            else None
                        ),
                    )
                )
                stack.enter_context(
                    patch("bootstrap.catalog_wiring.build_native_catalog", return_value=None)
                )
            else:
                stack.enter_context(
                    discovery_only_environment(root, discovery_only, explorer.user_id)
                )
            stack.enter_context(
                patch(
                    "bootstrap.ingestion_wiring.build_ingestion",
                    side_effect=AssertionError("Discovery-only fixture attempted acquisition"),
                )
            )
        management = create_management()

    if discovery_only is not None:
        paths = management.openapi()["paths"]
        assert ("/api/v1/catalog/native/providers" in paths) is (discovery_only != "off")
        assert not any(path.startswith("/api/v1/ingestion") for path in paths)

    async def gateway_identity(token):
        principal = await identity.authenticate(token)
        return Actor.from_identity(principal.tenant_id, principal.user_id, principal.permissions)

    # Mounted apps do not receive an independent ASGI scope lifespan from Starlette.
    gateway = create_gateway(
        components=components, identity=SimpleNamespace(resolve=gateway_identity)
    )
    baseline = [count_rows(components.database, table) for table in (datasets, jobs)]
    stop = threading.Event()

    def run_ingestion():
        assert ingress is not None
        while not stop.wait(0.1):
            job = ingress.supervisor().run_once()
            if job is not None and job.state == "PUBLISHED":
                actor = Actor(TENANT, reader.user_id, frozenset({"ml:ingestion:read"}))
                snapshot = ingress.service.result(actor, job.job_id)
                assert ingress.store.verify(snapshot) == snapshot
                assert [
                    count_rows(components.database, table) for table in (datasets, jobs)
                ] == baseline
                (root / "snapshot.json").write_text(
                    json.dumps(
                        {
                            "job": job.job_id,
                            "source": snapshot.source_id,
                            "version": snapshot.source_version,
                            "digest": snapshot.content_digest,
                            "records": snapshot.record_count,
                        }
                    )
                )

    @asynccontextmanager
    async def lifespan(app):
        with ExitStack() as edges:
            if discovery_only == "oracle":
                edges.enter_context(
                    patch.object(OracleMetadataProvider, "fetch", new=ExplorerOracle().fetch)
                )
            elif discovery_only == "s3":
                edges.enter_context(
                    patch.object(S3MetadataProvider, "fetch", new=ExplorerS3().fetch)
                )

            async with (
                management.router.lifespan_context(management),
                gateway.router.lifespan_context(gateway),
            ):
                if ingress is None:
                    yield
                    return
                thread = threading.Thread(target=run_ingestion, daemon=True)
                thread.start()
                try:
                    yield
                finally:
                    stop.set()
                    thread.join(timeout=5)

    site = FastAPI(lifespan=lifespan)
    site.mount("/mgmt", management)
    site.mount("/gateway", gateway)
    site.mount("/assets", StaticFiles(directory=assets / "assets"), name="assets")

    if reload_template is not None:

        @site.post("/_fixture/replace-template/{provider}")
        def replace_template(provider: Literal["oracle", "s3"]) -> dict[str, str]:
            source_management, digest = reload_template(provider)
            management.state.source_management = source_management
            return {"template_digest": digest}

    @site.get("/{route:path}")
    async def spa(route: str):
        return FileResponse(assets / "index.html")

    return site


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--discovery-only", choices=("oracle", "s3", "databricks", "off"))
    args = parser.parse_args()
    uvicorn.run(
        asyncio.run(build(args.work, args.assets, args.discovery_only)),
        host="127.0.0.1",
        port=args.port,
    )


if __name__ == "__main__":
    main()
