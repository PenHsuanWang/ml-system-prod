"""OpenAPI stability and HTTP wire contracts for Ingestion, Source Management, and Catalog."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from dataclasses import replace
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from pydantic import TypeAdapter
from sqlalchemy import insert, update

import server as server_mod
from bootstrap.components import ModuleDefinition, ModuleExports
from bootstrap.ingestion_wiring import IngestionSettings, build_ingestion
from bootstrap.ml_api import create_app as create_management
from src.api.auth import IdentityServices
from src.api.identity.routers import router as identity_router
from src.api.ingestion.schemas import IngestionSubmitRequest
from src.api.ingestion.source_schemas import SourceRegistration, SourceVersionRegistration
from src.application.catalog.service import CatalogService
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.catalog.models import (
    DiscoveryFailed,
    DiscoveryScope,
    DiscoveryTimeout,
    MetadataItem,
)
from src.domain.ingestion.models import ExtractionLimits, RawSnapshot
from src.domain.ml import Actor, CapacityExceeded, canonical_json
from src.infrastructure.ingestion.persistence.schema import ingestion_jobs, raw_snapshots
from src.infrastructure.security import JwtTokenCodec
from tests.ml.test_api import Identity
from tests.test_identity import PASSWORD, SECRET, FakePasswords, FakeRepository

EXPECTED_PRB_OPERATION_IDS: dict[tuple[str, str], str] = {
    ("post", "/api/v1/ingestion/jobs"): "submit_api_v1_ingestion_jobs_post",
    ("get", "/api/v1/ingestion/jobs/{job_id}"): "get_job_api_v1_ingestion_jobs__job_id__get",
    (
        "get",
        "/api/v1/ingestion/jobs/{job_id}/result",
    ): "get_result_api_v1_ingestion_jobs__job_id__result_get",
    (
        "post",
        "/api/v1/ingestion/jobs/{job_id}/cancel",
    ): "cancel_job_api_v1_ingestion_jobs__job_id__cancel_post",
    (
        "get",
        "/api/v1/ingestion/snapshots/{snapshot_id}",
    ): "get_snapshot_api_v1_ingestion_snapshots__snapshot_id__get",
    (
        "get",
        "/api/v1/ingestion/available-sources",
    ): "available_sources_api_v1_ingestion_available_sources_get",
    ("get", "/api/v1/ingestion/jobs"): "list_ingestion_jobs",
    ("get", "/api/v1/ingestion/snapshots"): "list_raw_snapshots",
    ("get", "/api/v1/ingestion/connections"): "connections_api_v1_ingestion_connections_get",
    ("post", "/api/v1/ingestion/sources"): "register_api_v1_ingestion_sources_post",
    (
        "post",
        "/api/v1/ingestion/sources/{source_id}/versions",
    ): "version_api_v1_ingestion_sources__source_id__versions_post",
    ("get", "/api/v1/ingestion/sources"): "sources_api_v1_ingestion_sources_get",
    (
        "get",
        "/api/v1/ingestion/sources/{source_id}/versions",
    ): "sources_api_v1_ingestion_sources__source_id__versions_get",
    (
        "get",
        "/api/v1/ingestion/sources/{source_id}/versions/{version}",
    ): "get_api_v1_ingestion_sources__source_id__versions__version__get",
    (
        "post",
        "/api/v1/ingestion/sources/{source_id}/versions/{version}/enable",
    ): "enable_api_v1_ingestion_sources__source_id__versions__version__enable_post",
    (
        "post",
        "/api/v1/ingestion/sources/{source_id}/versions/{version}/disable",
    ): "disable_api_v1_ingestion_sources__source_id__versions__version__disable_post",
    ("get", "/api/v1/catalog/connections"): "connections_api_v1_catalog_connections_get",
    (
        "get",
        "/api/v1/catalog/{connection_ref}/catalogs",
    ): "catalogs_api_v1_catalog__connection_ref__catalogs_get",
    (
        "get",
        "/api/v1/catalog/{connection_ref}/schemas",
    ): "schemas_api_v1_catalog__connection_ref__schemas_get",
    (
        "get",
        "/api/v1/catalog/{connection_ref}/tables",
    ): "tables_api_v1_catalog__connection_ref__tables_get",
    (
        "get",
        "/api/v1/catalog/{connection_ref}/columns",
    ): "columns_api_v1_catalog__connection_ref__columns_get",
}

EXPECTED_DATASET_AUDIT_OPERATION_IDS: dict[tuple[str, str], str] = {
    ("get", "/api/v1/datasets"): "list_dataset_families",
    ("get", "/api/v1/datasets/{dataset_id}/versions"): "list_dataset_versions",
    ("get", "/api/v1/datasets/{dataset_id}/versions/{version}"): "get_dataset_version_metadata",
    (
        "get",
        "/api/v1/datasets/{dataset_id}/versions/{version}/lineage",
    ): "get_dataset_version_lineage",
    ("get", "/api/v1/datasets/builders"): "list_dataset_builders",
    (
        "get",
        "/api/v1/datasets/builders/{builder_id}/versions/{version}",
    ): "get_dataset_builder_version",
    ("post", "/api/v1/datasets/build-jobs"): "submit_dataset_build",
    ("get", "/api/v1/datasets/build-jobs"): "list_dataset_build_jobs",
    ("get", "/api/v1/datasets/build-jobs/{job_id}"): "get_dataset_build_job",
    ("get", "/api/v1/datasets/build-jobs/{job_id}/result"): "get_dataset_build_result",
}

PRB_EXAMPLE_MODELS = {
    ("post", "/api/v1/ingestion/jobs"): TypeAdapter(IngestionSubmitRequest),
    ("post", "/api/v1/ingestion/sources"): TypeAdapter(SourceRegistration),
    ("post", "/api/v1/ingestion/sources/{source_id}/versions"): TypeAdapter(
        SourceVersionRegistration
    ),
}


def _resolve(spec: dict[str, Any], node: dict[str, Any]) -> dict[str, Any]:
    if "$ref" in node:
        return spec["components"]["schemas"][node["$ref"].rsplit("/", 1)[-1]]
    return node


def _is_nullable(prop: dict[str, Any]) -> bool:
    return any(item.get("type") == "null" for item in prop.get("anyOf", []))


def test_prb_openapi_preserves_operation_ids_reuses_dtos_and_hardens_errors(components):
    config = Settings(
        _env_file=None,
        task_backend="disabled",
        identity_enabled=True,
        identity_database_url="postgresql+psycopg://identity@fixture/ml",
        jwt_secret="synthetic-secret-for-prb-openapi-contract",
    )
    fake_ingress = SimpleNamespace(service=SimpleNamespace(), source_management=SimpleNamespace())
    with (
        patch("bootstrap.config.load_settings", return_value=config),
        patch("bootstrap.ml_api.build_components", return_value=components),
        patch("bootstrap.ml_api.MLSettings.from_env", return_value=components.settings),
        patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=True),
        patch("bootstrap.ingestion_wiring.build_ingestion", return_value=fake_ingress),
        patch("bootstrap.catalog_wiring.build_catalog", return_value=SimpleNamespace()),
    ):
        app = create_management()

    spec = app.openapi()

    # All operation IDs across the full enabled Management profile must be unique.
    seen: set[str] = set()
    for methods in spec["paths"].values():
        for method, operation in methods.items():
            if method in {"get", "post", "patch", "put", "delete"}:
                op_id = operation["operationId"]
                assert op_id not in seen, f"Duplicate operationId: {op_id}"
                seen.add(op_id)

    # All 21 PR B operations preserve exact baseline operation IDs and harden metadata.
    for (method, path), expected_id in EXPECTED_PRB_OPERATION_IDS.items():
        op = spec["paths"][path][method]
        assert op["operationId"] == expected_id
        assert op.get("summary") and len(op["summary"]) > 5
        assert op.get("description") and len(op["description"]) > 40
        assert op.get("security") == [{"HTTPBearer": []}]
        assert "HTTPValidationError" not in json.dumps(op["responses"])
        assert "401" in op["responses"] and "503" in op["responses"]

    connections = spec["paths"]["/api/v1/ingestion/connections"]["get"]
    validation = connections["responses"]["422"]
    assert "SCHEMA_MISMATCH" in validation["description"]
    assert validation["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/CollectionError"
    }

    # Five previously untyped ingestion routes now reuse IngestionJobMetadata / RawSnapshotMetadata.
    for method, path, code, expected_ref in (
        ("post", "/api/v1/ingestion/jobs", "202", "#/components/schemas/IngestionJobMetadata"),
        (
            "get",
            "/api/v1/ingestion/jobs/{job_id}",
            "200",
            "#/components/schemas/IngestionJobMetadata",
        ),
        (
            "post",
            "/api/v1/ingestion/jobs/{job_id}/cancel",
            "202",
            "#/components/schemas/IngestionJobMetadata",
        ),
        (
            "get",
            "/api/v1/ingestion/jobs/{job_id}/result",
            "200",
            "#/components/schemas/RawSnapshotMetadata",
        ),
        (
            "get",
            "/api/v1/ingestion/snapshots/{snapshot_id}",
            "200",
            "#/components/schemas/RawSnapshotMetadata",
        ),
    ):
        schema = spec["paths"][path][method]["responses"][code]["content"]["application/json"][
            "schema"
        ]
        assert schema == {"$ref": expected_ref}

    job_schema = _resolve(spec, {"$ref": "#/components/schemas/IngestionJobMetadata"})
    assert _is_nullable(job_schema["properties"]["attempt_id"])
    assert _is_nullable(job_schema["properties"]["error_code"])

    # Catalog browse routes declare 429, 503 (CATALOG_UNAVAILABLE), and 504 (CATALOG_TIMEOUT).
    for suffix in ("catalogs", "schemas", "tables", "columns"):
        resps = spec["paths"][f"/api/v1/catalog/{{connection_ref}}/{suffix}"]["get"]["responses"]
        assert {"401", "403", "413", "422", "429", "503", "504"} <= set(resps)
        assert "CATALOG_TIMEOUT" in resps["504"]["description"]
        assert "CATALOG_UNAVAILABLE" in resps["503"]["description"]

    # Mutation routes do not blindly advise retry on 503.
    for method, path in (
        ("post", "/api/v1/ingestion/jobs"),
        ("post", "/api/v1/ingestion/jobs/{job_id}/cancel"),
        ("post", "/api/v1/ingestion/sources"),
        ("post", "/api/v1/ingestion/sources/{source_id}/versions"),
        ("post", "/api/v1/ingestion/sources/{source_id}/versions/{version}/enable"),
        ("post", "/api/v1/ingestion/sources/{source_id}/versions/{version}/disable"),
    ):
        desc_503 = spec["paths"][path][method]["responses"]["503"]["description"].lower()
        assert "retry with bounded backoff" not in desc_503

    # Source registration maps unknown/unauthorized connection_ref to 403 (no spurious 404).
    for path in ("/api/v1/ingestion/sources", "/api/v1/ingestion/sources/{source_id}/versions"):
        responses = spec["paths"][path]["post"]["responses"]
        assert "404" not in responses
        assert "connection_ref" in responses["403"]["description"]

    # Stored snapshot metadata integrity failure maps to 503 (no spurious 400); 404/409 preserved.
    for path, expect_conflict in (
        ("/api/v1/ingestion/jobs/{job_id}/result", True),
        ("/api/v1/ingestion/snapshots/{snapshot_id}", False),
    ):
        responses = spec["paths"][path]["get"]["responses"]
        assert "400" not in responses
        assert "404" in responses
        assert ("409" in responses) is expect_conflict
        assert "stored snapshot metadata" in responses["503"]["description"].lower()

    # Audited Dataset Discovery and Build operation IDs remain unchanged.
    for (method, path), expected_id in EXPECTED_DATASET_AUDIT_OPERATION_IDS.items():
        assert spec["paths"][path][method]["operationId"] == expected_id

    # All synthetic request examples validate strictly against their request DTOs.
    for (method, path), model in PRB_EXAMPLE_MODELS.items():
        body = spec["paths"][path][method]["requestBody"]["content"]["application/json"]
        assert body["examples"]
        examples = [
            model.validate_python(example["value"]) for example in body["examples"].values()
        ]
        if path != "/api/v1/ingestion/jobs":
            assert {example.adapter_type for example in examples} == {
                "databricks-sql",
                "oracle-sql",
                "s3-object",
            }
            assert len(body["schema"]["anyOf"]) == 3


@pytest.mark.asyncio
async def test_optional_capability_mounting_and_unconfigured_source_management(components, actor):
    # Without ingestion/catalog wired, routes are not mounted (404).
    bare = create_management(services=components.services, identity=Identity(actor))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=bare),
        base_url="http://management",
        headers={"Authorization": "Bearer owner"},
    ) as client:
        assert (await client.get("/api/v1/ingestion/available-sources")).status_code == 404
        assert (await client.get("/api/v1/ingestion/connections")).status_code == 404
        assert (await client.get("/api/v1/catalog/connections")).status_code == 404

    # When ingestion is wired without Databricks source management, source routes are mounted
    # and authenticated requests reach the source management dependency and receive HTTP 503.
    repo, passwords = FakeRepository(), FakePasswords()
    codec = JwtTokenCodec(SECRET, "backend", "backend-api")
    identity_service = IdentityService(
        repo,
        passwords,
        codec,
        access_token_seconds=900,
        dummy_password_hash="dummy-test-hash",
    )
    await identity_service.bootstrap_admin(
        "tenant-one",
        "admin",
        PASSWORD,
        additional_permissions=frozenset({"ml.source.manage", "ml.ingestion.read"}),
    )

    @asynccontextmanager
    async def id_lifespan(_ctx: Any):
        yield ModuleExports(services=IdentityServices(identity_service))

    id_module = ModuleDefinition(
        name="identity", kind="platform", routers=(identity_router,), lifespan=id_lifespan
    )
    config = Settings(
        _env_file=None,
        task_backend="disabled",
        identity_enabled=True,
        identity_database_url="postgresql+psycopg://identity@fixture/ml",
        jwt_secret=SECRET,
    )
    no_mongo = Settings(
        _env_file=None, task_backend="disabled", mongo_enabled=False, identity_enabled=False
    )
    real_open = server_mod.open_resources

    async def open_without_mongo(stack: Any, _cfg: Any) -> Any:
        return await real_open(stack, no_mongo)

    fake_ingress = SimpleNamespace(service=SimpleNamespace(), source_management=None)
    with (
        patch("bootstrap.config.load_settings", return_value=config),
        patch("bootstrap.wiring.build_modules", return_value=[id_module]),
        patch("bootstrap.ml_api.build_components", return_value=components),
        patch("bootstrap.ml_api.MLSettings.from_env", return_value=components.settings),
        patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=True),
        patch("bootstrap.ingestion_wiring.build_ingestion", return_value=fake_ingress),
        patch("bootstrap.catalog_wiring.build_catalog", return_value=None),
        patch("server.open_resources", side_effect=open_without_mongo),
    ):
        prod_app = create_management()
        spec = prod_app.openapi()
        assert "/api/v1/ingestion/connections" in spec["paths"]
        assert "/api/v1/catalog/connections" not in spec["paths"]

        async with prod_app.router.lifespan_context(prod_app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=prod_app),
                base_url="http://management",
            ) as prod_client:
                # Unauthenticated call fails at auth (401), confirming auth executes first.
                unauth = await prod_client.get("/api/v1/ingestion/connections")
                assert unauth.status_code == 401

                login = await prod_client.post(
                    "/api/v1/identity/login",
                    json={"tenant_id": "tenant-one", "username": "admin", "password": PASSWORD},
                )
                assert login.status_code == 200
                token = login.json()["access_token"]

                # Authenticated call reaches SourceManagementDependency -> 503.
                res = await prod_client.get(
                    "/api/v1/ingestion/connections",
                    headers={"Authorization": f"Bearer {token}"},
                )
                assert res.status_code == 503
                body = res.json()
                assert body["code"] == "DEPENDENCY_UNAVAILABLE"
                assert body["message"] == "Source management is not configured"
                assert body["retryable"] is True
                assert "request_id" in body
                for sensitive in ("databricks", "token", "secret", "http_path", "/"):
                    assert sensitive not in body["message"].lower()


@pytest.mark.asyncio
async def test_ingestion_wire_contracts_idempotency_states_and_source_management(
    components, actor, tmp_path
):
    owner = replace(
        actor,
        permissions=actor.permissions
        | {"ml:source:manage", "ml:ingest", "ml:ingestion:read", "ml:ingestion:cancel"},
    )
    template = {
        "connection_ref": "warehouse",
        "table": ["synthetic", "fdc", "trace"],
        "delta_version": 128,
        "projection": [{"name": "temperature", "type": "float"}],
        "predicates": [{"column": "temperature", "operator": "ge", "value": 0}],
    }
    connections_file = tmp_path / "connections.json"
    connections_file.write_text(
        json.dumps(
            {
                "warehouse": {
                    "server_hostname": "dbc-synthetic.cloud.databricks.com",
                    "http_path": "/sql/1.0/warehouses/abcd",
                    "access_token_env": "TEST_DBX_TOKEN",
                }
            }
        )
    )
    policy_file = tmp_path / "policy.json"
    policy_file.write_text(
        json.dumps(
            {
                "contract": "databricks-access-v1",
                "grants": [
                    {
                        "tenant_id": owner.tenant_id,
                        "manager_ids": [owner.actor_id],
                        "actor_ids": [owner.actor_id],
                        "template": template,
                        "table_scope": ["synthetic", "fdc"],
                        "limits": ExtractionLimits().to_dict(),
                    }
                ],
            }
        )
    )
    ingress = build_ingestion(
        IngestionSettings(
            database_url=components.settings.database_url,
            raw_root=tmp_path / "raw",
            databricks_enabled=True,
            databricks_connections_file=connections_file,
            databricks_policy_file=policy_file,
        ),
        database=components.database,
    )
    app = create_management(
        services=components.services,
        identity=Identity(owner),
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )
    headers = {"Authorization": "Bearer owner"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, root_path="/management"),
        base_url="http://management",
        headers=headers,
    ) as client:
        # Source management: connections, register, version, legacy SourcePage, disable/enable.
        conns = await client.get("/management/api/v1/ingestion/connections")
        assert conns.status_code == 200 and conns.json() == [{"connection_ref": "warehouse"}]
        assert "dbc-synthetic" not in conns.text
        invalid_provider = await client.get(
            "/management/api/v1/ingestion/connections", params={"adapter_type": "unregistered"}
        )
        assert invalid_provider.status_code == 422
        assert invalid_provider.json()["code"] == "SCHEMA_MISMATCH"
        assert "detail" not in invalid_provider.json()

        reg_body = {
            "source_id": "trace",
            "version": "v1",
            **template,
            "allowed_actor_ids": [owner.actor_id],
        }
        reg = await client.post("/management/api/v1/ingestion/sources", json=reg_body)
        assert reg.status_code == 201
        assert reg.json()["enabled"] is True
        assert reg.json()["external_qualification"] == "not_verified"

        # Unknown connection_ref returns 403 FORBIDDEN on both registration endpoints.
        unknown_reg = await client.post(
            "/management/api/v1/ingestion/sources",
            json={**reg_body, "source_id": "trace-unknown", "connection_ref": "unknown-warehouse"},
        )
        assert unknown_reg.status_code == 403
        assert unknown_reg.json()["code"] == "FORBIDDEN"
        assert "warehouse" not in unknown_reg.text

        unknown_ver = await client.post(
            "/management/api/v1/ingestion/sources/trace/versions",
            json={
                "version": "v2",
                **template,
                "connection_ref": "unknown-warehouse",
                "allowed_actor_ids": [owner.actor_id],
            },
        )
        assert unknown_ver.status_code == 403
        assert unknown_ver.json()["code"] == "FORBIDDEN"
        assert "warehouse" not in unknown_ver.text

        # Legacy SourcePage preserves items/limit/offset/next_offset without has_more.
        listed = await client.get(
            "/management/api/v1/ingestion/sources", params={"limit": 10, "offset": 0}
        )
        assert listed.status_code == 200
        assert set(listed.json()) == {"items", "limit", "offset", "next_offset"}
        assert listed.json()["next_offset"] == 10 and "has_more" not in listed.json()

        ver_list = await client.get("/management/api/v1/ingestion/sources/trace/versions")
        assert ver_list.status_code == 200 and len(ver_list.json()["items"]) == 1

        # Available sources discovers the enabled source version.
        avail = await client.get("/management/api/v1/ingestion/available-sources")
        assert avail.status_code == 200
        assert set(avail.json()) == {"items", "limit", "next_offset", "has_more"}
        assert avail.json()["items"][0]["source_id"] == "trace"

        # Submit ingestion job with root_path URLs; check replay, conflict, bad key, budget.
        submit = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1", "max_records": 100},
            headers={"Idempotency-Key": "prb-key-1"},
        )
        assert submit.status_code == 202
        job = submit.json()
        assert set(job) == {
            "job_id",
            "state",
            "revision",
            "source_id",
            "source_version",
            "attempt_id",
            "attempt_count",
            "snapshot_id",
            "created_at",
            "deadline",
            "cancel_requested",
            "error_code",
            "status_url",
            "result_url",
        }
        assert job["state"] == "QUEUED" and job["attempt_id"] is None and job["error_code"] is None
        assert job["status_url"] == f"/management/api/v1/ingestion/jobs/{job['job_id']}"
        assert job["result_url"] == f"/management/api/v1/ingestion/jobs/{job['job_id']}/result"

        # Result before publication returns 409 STALE_REVISION.
        early = await client.get(job["result_url"])
        assert early.status_code == 409 and early.json()["code"] == "STALE_REVISION"

        # Conflicting key returns 409 IDEMPOTENCY_CONFLICT; invalid key returns 400.
        conflict = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1", "max_records": 50},
            headers={"Idempotency-Key": "prb-key-1"},
        )
        assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
        bad_key = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1"},
            headers={"Idempotency-Key": "bad key"},
        )
        assert bad_key.status_code == 400 and bad_key.json()["code"] == "INVALID_REQUEST"
        over_budget = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1", "max_records": 100001},
            headers={"Idempotency-Key": "prb-over-budget"},
        )
        assert over_budget.status_code == 400 and over_budget.json()["code"] == "INGESTION_INVALID"

        # Disable source: replay of existing key still returns original job; new key gets 400.
        disabled = await client.post(
            "/management/api/v1/ingestion/sources/trace/versions/v1/disable"
        )
        assert disabled.status_code == 200 and disabled.json()["enabled"] is False
        replayed = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1", "max_records": 100},
            headers={"Idempotency-Key": "prb-key-1"},
        )
        assert replayed.status_code == 202 and replayed.json()["job_id"] == job["job_id"]
        blocked_new = await client.post(
            "/management/api/v1/ingestion/jobs",
            json={"source_id": "trace", "source_version": "v1"},
            headers={"Idempotency-Key": "prb-key-after-disable"},
        )
        assert blocked_new.status_code == 400 and blocked_new.json()["code"] == "SOURCE_REJECTED"

        # Identical re-registration preserves enabled=False; conflicting content returns 409.
        rereg = await client.post("/management/api/v1/ingestion/sources", json=reg_body)
        assert rereg.status_code == 201 and rereg.json()["enabled"] is False
        conflicting_reg = await client.post(
            "/management/api/v1/ingestion/sources",
            json={**reg_body, "delta_version": 129},
        )
        assert conflicting_reg.status_code == 409

        # Application-wide 413 applies to bodyless cancel route.
        big_cancel = await client.post(
            f"/management/api/v1/ingestion/jobs/{job['job_id']}/cancel",
            content=b"x" * 65537,
            headers={"X-Request-ID": "prb-413-cancel"},
        )
        assert (
            big_cancel.status_code == 413 and big_cancel.headers["x-request-id"] == "prb-413-cancel"
        )
        assert big_cancel.json()["code"] == "PAYLOAD_TOO_LARGE"

        # Every supported IngestionState serializes cleanly via IngestionJobMetadata.
        for state, attempt_id, err in (
            ("QUEUED", None, None),
            ("ACQUIRING", "att-1", None),
            ("VALIDATING", "att-1", None),
            ("PUBLISHING", "att-1", None),
            ("RETRY_WAIT", "att-1", "ACQUISITION_FAILED"),
            ("NEEDS_RECONCILIATION", "att-1", "PUBLICATION_UNCERTAIN"),
            ("FAILED", "att-1", "INGESTION_FAILED"),
            ("CANCELLED", None, "INGESTION_CANCELLED"),
            ("PUBLISHED", "att-1", None),
        ):
            with components.database.transaction() as c:
                c.execute(
                    update(ingestion_jobs)
                    .where(ingestion_jobs.c.id == job["job_id"])
                    .values(state=state, attempt_id=attempt_id, error_code=err)
                )
            resp = await client.get(job["status_url"])
            assert resp.status_code == 200
            assert resp.json()["state"] == state
            assert resp.json()["attempt_id"] == attempt_id
            assert resp.json()["error_code"] == err

        # Seed a published snapshot and verify /result and /snapshots/{snapshot_id} exact 13 keys.
        source_def, _ = ingress.sources.metadata(owner, "trace", "v1")
        snap = RawSnapshot(
            snapshot_id=job["snapshot_id"],
            tenant_id=owner.tenant_id,
            source_id="trace",
            source_version="v1",
            source_configuration_digest=source_def.configuration_digest,
            content_digest="b" * 64,
            manifest_digest="c" * 64,
            snapshot_ref="/private/raw/never-expose",
            data_format="jsonl",
            schema_version="raw-json-object-v1",
            size_bytes=128,
            record_count=4,
            created_at=1000.5,
            job_id=job["job_id"],
            source_revision="delta:128",
        )
        snap_json = canonical_json(snap.to_dict())
        with components.database.transaction() as c:
            c.execute(
                update(ingestion_jobs)
                .where(ingestion_jobs.c.id == job["job_id"])
                .values(state="PUBLISHED", result_json=snap_json)
            )
            c.execute(
                insert(raw_snapshots).values(
                    id=snap.snapshot_id,
                    tenant_id=snap.tenant_id,
                    job_id=snap.job_id,
                    manifest_digest=snap.manifest_digest,
                    content_digest=snap.content_digest,
                    snapshot_json=snap_json,
                    created_at=snap.created_at,
                )
            )

        for url in (
            job["result_url"],
            f"/management/api/v1/ingestion/snapshots/{snap.snapshot_id}",
        ):
            res = await client.get(url)
            assert res.status_code == 200
            assert set(res.json()) == {
                "snapshot_id",
                "job_id",
                "source_id",
                "source_version",
                "source_configuration_digest",
                "content_digest",
                "manifest_digest",
                "data_format",
                "schema_version",
                "size_bytes",
                "record_count",
                "created_at",
                "source_revision",
            }
            assert "/private/raw" not in res.text

        # Corrupt stored snapshot metadata triggers 503 DEPENDENCY_UNAVAILABLE (not 400).
        with components.database.transaction() as c:
            c.execute(
                update(raw_snapshots)
                .where(raw_snapshots.c.id == snap.snapshot_id)
                .values(manifest_digest="0" * 64)
            )
        for url in (
            job["result_url"],
            f"/management/api/v1/ingestion/snapshots/{snap.snapshot_id}",
        ):
            corrupt = await client.get(url)
            assert corrupt.status_code == 503
            corrupt_body = corrupt.json()
            assert corrupt_body["code"] == "DEPENDENCY_UNAVAILABLE"
            assert corrupt_body["message"] == "Stored snapshot metadata is unavailable"


@pytest.mark.asyncio
async def test_catalog_hierarchy_discovery_and_error_codes(components, actor):
    """Verify catalog/schema/table hierarchy discovery and Catalog-specific error envelopes.

    Connection and column discovery are covered by tests/ml/catalog/test_catalog_api.py.
    """
    catalog_actor = replace(actor, permissions=frozenset({"ml:catalog:read"}))

    class Policy:
        def connections(self, _actor: Actor) -> list[str]:
            return ["warehouse"]

        def scopes(self, _actor: Actor, _conn: str, _query: Any) -> tuple[DiscoveryScope, ...]:
            return (DiscoveryScope(("synthetic", "fdc", "trace"), ("temperature",)),)

    class Provider:
        def __init__(self) -> None:
            self.error: Exception | None = None
            self.items: tuple[MetadataItem, ...] = ()

        def fetch(self, _conn: str, _query: Any, _scopes: Any) -> tuple[MetadataItem, ...]:
            if self.error is not None:
                raise self.error
            return self.items

    provider = Provider()
    service = CatalogService(Policy(), provider)
    app = create_management(
        services=components.services, identity=Identity(catalog_actor), catalog_service=service
    )
    headers = {"Authorization": "Bearer owner"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://management", headers=headers
    ) as client:
        # Catalogs, schemas, and tables (with 'schema' query alias) preserve the response contract.
        provider.items = (MetadataItem("synthetic"),)
        cats = await client.get("/api/v1/catalog/warehouse/catalogs")
        assert cats.status_code == 200 and cats.json()["version_discovery"] == "unavailable"

        provider.items = (MetadataItem("fdc"),)
        schs = await client.get(
            "/api/v1/catalog/warehouse/schemas", params={"catalog": "synthetic"}
        )
        assert schs.status_code == 200 and schs.json()["items"][0]["name"] == "fdc"

        provider.items = (MetadataItem("trace", table_type="MANAGED", data_format="DELTA"),)
        tbls = await client.get(
            "/api/v1/catalog/warehouse/tables", params={"catalog": "synthetic", "schema": "fdc"}
        )
        assert tbls.status_code == 200 and tbls.json()["items"][0]["data_format"] == "DELTA"

        # Catalog-specific errors: 503 CATALOG_UNAVAILABLE, 504 CATALOG_TIMEOUT, 429 CAPACITY.
        provider.error = DiscoveryFailed("Metadata request failed")
        unavail = await client.get("/api/v1/catalog/warehouse/catalogs")
        assert unavail.status_code == 503
        assert unavail.json()["code"] == "CATALOG_UNAVAILABLE"
        assert unavail.json()["retryable"] is False

        provider.error = DiscoveryTimeout("Metadata request exceeded its deadline")
        timeout = await client.get("/api/v1/catalog/warehouse/catalogs")
        assert timeout.status_code == 504
        assert timeout.json()["code"] == "CATALOG_TIMEOUT"
        assert timeout.json()["retryable"] is True

        provider.error = CapacityExceeded("Discovery capacity is occupied")
        busy = await client.get("/api/v1/catalog/warehouse/catalogs")
        assert busy.status_code == 429
        assert busy.json()["code"] == "CAPACITY_EXCEEDED"
        assert busy.json()["retryable"] is True
