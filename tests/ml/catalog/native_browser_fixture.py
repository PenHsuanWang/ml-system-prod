"""Disposable same-origin browser fixture with the real SQL ingestion lifecycle."""

import argparse
import asyncio
import hashlib
import json
import threading
from contextlib import asynccontextmanager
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
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import Actor
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.ingestion.adapters.oracle import contract as oracle
from src.infrastructure.ingestion.adapters.s3 import contract as s3
from src.infrastructure.ingestion.adapters.s3 import worker
from src.infrastructure.persistence.ml_database import datasets, jobs, metadata
from src.infrastructure.security import JwtTokenCodec
from tests.ml.catalog.test_native_discovery import (
    ORACLE_SCOPE,
    S3_SCOPE,
    FakeOracle,
    FakeS3,
    grants,
)
from tests.ml.ingestion.multi_source_fixture import exact_enrollment
from tests.ml.ingestion.test_service import count_rows
from tests.test_identity import PASSWORD, SECRET, FakePasswords, FakeRepository

TENANT = "synthetic"
BYTES = b'{"id":1}\n'


class ObjectAcquisition:
    def stream(self, connection, template, limits, control, deadline):
        control.check()
        assert template.key == "equipment/data # é%?.jsonl"
        yield BYTES


async def build(root: Path, assets: Path) -> FastAPI:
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
        manager.user_id,
        reader.user_id,
    )
    s3_inputs, _ = exact_enrollment(
        root,
        "s3-object",
        s3_connection,
        s3_template,
        TENANT,
        manager.user_id,
        reader.user_id,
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
                        "manager_ids": [manager.user_id],
                        "actor_ids": [reader.user_id],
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
        database_url=settings.database_url,
        raw_root=root / "raw",
        databricks_enabled=True,
        databricks_require_runtime_contract=True,
        databricks_connections_file=databricks_connections,
        databricks_policy_file=databricks_policy,
        oracle=oracle_inputs,
        s3=s3_inputs,
    )
    with patch.object(worker, "S3ObjectClient", ObjectAcquisition):
        ingress = build_ingestion(ingress_settings, database=components.database)

    def policy(kind, scope, parser):
        value = grants(kind, scope)
        value["grants"][0]["actor_ids"] = [manager.user_id, explorer.user_id]
        return FileDiscoveryPolicy(kind + "-discovery-v1", {"shared": None}, lambda: value, parser)

    native = NativeCatalog(
        OracleDiscovery(policy("oracle", ORACLE_SCOPE, oracle_scope), FakeOracle()),
        S3Discovery(policy("s3", S3_SCOPE, object_scope), FakeS3()),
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

    with (
        patch("bootstrap.config.load_settings", return_value=config),
        patch("bootstrap.wiring.build_modules", return_value=[identity_module]),
        patch("bootstrap.ml_api.build_components", return_value=components),
        patch("bootstrap.ml_api.MLSettings.from_env", return_value=settings),
        patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=True),
        patch("bootstrap.ingestion_wiring.build_ingestion", return_value=ingress),
        patch("bootstrap.catalog_wiring.build_catalog", return_value=None),
        patch("bootstrap.catalog_wiring.build_native_catalog", return_value=native),
        patch("server.open_resources", side_effect=open_without_external_dependencies),
    ):
        management = create_management()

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
        async with (
            management.router.lifespan_context(management),
            gateway.router.lifespan_context(gateway),
        ):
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

    @site.post("/_fixture/replace-template/{provider}")
    def replace_template(provider: Literal["oracle", "s3"]) -> dict[str, str]:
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
            manager.user_id,
            reader.user_id,
        )
        reloaded = build_ingestion(ingress_settings, database=components.database)
        management.state.source_management = reloaded.source_management
        return {"template_digest": grant["template_digest"]}

    @site.get("/{route:path}")
    async def spa(route: str):
        return FileResponse(assets / "index.html")

    return site


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    uvicorn.run(asyncio.run(build(args.work, args.assets)), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
