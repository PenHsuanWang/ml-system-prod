"""OpenAPI contract stability and HTTP wire compatibility tests for Core Management and Identity."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from pydantic import BaseModel
from sqlalchemy import insert, update

from bootstrap.components import ModuleDefinition, ModuleExports
from bootstrap.ml_api import create_app as create_management
from bootstrap.ml_gateway import create_app as create_gateway
from src.api.auth import IdentityServices
from src.api.identity.routers import router as identity_router
from src.api.identity.schemas import LoginRequest, RegisterRequest, UpdateUserRequest
from src.api.ml_schemas import ApprovalRequest, DeploymentRequest, SubmitRequest
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.ml import Actor, canonical_json
from src.domain.model_registry.models import Evaluation
from src.domain.training.models import JobState
from src.infrastructure.persistence.ml_database import attempts, datasets, deployments, jobs
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.security import JwtTokenCodec
from src.services.resource_manager import open_resources as real_open_resources
from tests.ml.test_model_governance import evidence
from tests.test_identity import PASSWORD, SECRET, FakePasswords, FakeRepository

EXPECTED_CORE_AND_IDENTITY_OPERATION_IDS: dict[tuple[str, str], str] = {
    ("post", "/api/v1/training/jobs"): "submit_api_v1_training_jobs_post",
    ("get", "/api/v1/training/jobs/{job_id}"): "query_job_api_v1_training_jobs__job_id__get",
    (
        "get",
        "/api/v1/training/jobs/{job_id}/attempts",
    ): "query_attempts_api_v1_training_jobs__job_id__attempts_get",
    (
        "post",
        "/api/v1/training/jobs/{job_id}/cancel",
    ): "cancel_api_v1_training_jobs__job_id__cancel_post",
    ("get", "/api/v1/model_registry/models"): "list_models_api_v1_model_registry_models_get",
    (
        "get",
        "/api/v1/model_registry/bindings/{binding_id}",
    ): "get_model_api_v1_model_registry_bindings__binding_id__get",
    (
        "get",
        "/api/v1/model_registry/models/{name}/versions",
    ): "versions_api_v1_model_registry_models__name__versions_get",
    (
        "get",
        "/api/v1/model_registry/bindings/{binding_id}/evaluations",
    ): "model_evaluations_api_v1_model_registry_bindings__binding_id__evaluations_get",
    (
        "post",
        "/api/v1/model_registry/bindings/{binding_id}/approvals",
    ): "approve_api_v1_model_registry_bindings__binding_id__approvals_post",
    (
        "post",
        "/api/v1/model_registry/models/{name}/versions/{version}/approvals",
    ): "approve_version_api_v1_model_registry_models__name__versions__version__approvals_post",
    ("post", "/api/v1/deployments"): "deploy_api_v1_deployments_post",
    (
        "get",
        "/api/v1/deployments/{deployment_id}",
    ): "get_deployment_api_v1_deployments__deployment_id__get",
    (
        "post",
        "/api/v1/deployments/{deployment_id}/rollback",
    ): "rollback_api_v1_deployments__deployment_id__rollback_post",
    (
        "get",
        "/api/v1/datasets/versions/{dataset_version_id}",
    ): "dataset_version_api_v1_datasets_versions__dataset_version_id__get",
    ("post", "/api/v1/identity/login"): "login_api_v1_identity_login_post",
    ("get", "/api/v1/identity/me"): "me_api_v1_identity_me_get",
    ("post", "/api/v1/identity/logout"): "logout_api_v1_identity_logout_post",
    ("post", "/api/v1/identity/register"): "register_api_v1_identity_register_post",
    ("get", "/api/v1/identity/users"): "list_users_api_v1_identity_users_get",
    (
        "patch",
        "/api/v1/identity/users/{user_id}",
    ): "update_user_api_v1_identity_users__user_id__patch",
}

REQUEST_EXAMPLE_MODELS: dict[tuple[str, str], type[BaseModel]] = {
    ("post", "/api/v1/training/jobs"): SubmitRequest,
    ("post", "/api/v1/model_registry/bindings/{binding_id}/approvals"): ApprovalRequest,
    (
        "post",
        "/api/v1/model_registry/models/{name}/versions/{version}/approvals",
    ): ApprovalRequest,
    ("post", "/api/v1/deployments"): DeploymentRequest,
    ("post", "/api/v1/identity/login"): LoginRequest,
    ("post", "/api/v1/identity/register"): RegisterRequest,
    ("patch", "/api/v1/identity/users/{user_id}"): UpdateUserRequest,
}


def _resolve_schema(spec: dict[str, Any], node: dict[str, Any]) -> dict[str, Any]:
    if "$ref" in node:
        name = node["$ref"].rsplit("/", 1)[-1]
        return spec["components"]["schemas"][name]
    return node


def _is_nullable(prop: dict[str, Any]) -> bool:
    return any(item.get("type") == "null" for item in prop.get("anyOf", []))


@asynccontextmanager
async def _production_management(components):
    """Compose the real production Management factory with isolated in-memory Identity."""
    repo, passwords = FakeRepository(), FakePasswords()
    codec = JwtTokenCodec(SECRET, "backend", "backend-api")
    identity_service = IdentityService(
        repo,
        passwords,
        codec,
        access_token_seconds=900,
        dummy_password_hash="dummy-test-hash",
    )
    all_ml_permissions = frozenset(
        {
            "ml.train",
            "ml.cancel",
            "ml.dataset.read",
            "ml.model.read",
            "ml.model.approve",
            "ml.deploy",
            "ml.deployment.read",
            "ml.jobs.read_all",
            "ml.operate",
        }
    )
    await identity_service.bootstrap_admin(
        "tenant-one", "admin", PASSWORD, additional_permissions=all_ml_permissions
    )
    await identity_service.bootstrap_admin(
        "tenant-two", "foreign", PASSWORD, additional_permissions=all_ml_permissions
    )

    @asynccontextmanager
    async def id_lifespan(_ctx):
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

    async def open_without_mongo(stack, _cfg):
        return await real_open_resources(stack, no_mongo)

    with (
        patch("bootstrap.config.load_settings", return_value=config),
        patch("bootstrap.wiring.build_modules", return_value=[id_module]),
        patch("bootstrap.ml_api.build_components", return_value=components),
        patch("bootstrap.ml_api.MLSettings.from_env", return_value=components.settings),
        patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=False),
        patch("bootstrap.catalog_wiring.build_catalog", return_value=None),
        patch("server.open_resources", side_effect=open_without_mongo),
    ):
        app = create_management()
        async with app.router.lifespan_context(app):
            yield app, identity_service


@pytest.mark.asyncio
async def test_openapi_preserves_operation_ids_and_hardens_schemas(components):
    async with _production_management(components) as (prod_app, _):
        spec = prod_app.openapi()

    # All operation IDs across the entire Management schema must be unique.
    seen_ids: set[str] = set()
    for _path, methods in spec["paths"].items():
        for method, operation in methods.items():
            if method in {"get", "post", "patch", "put", "delete"}:
                op_id = operation["operationId"]
                assert op_id not in seen_ids, f"Duplicate operationId: {op_id}"
                seen_ids.add(op_id)

    # All 20 Core Management + Identity operations preserve exact operation IDs and harden metadata.
    for (method, path), expected_id in EXPECTED_CORE_AND_IDENTITY_OPERATION_IDS.items():
        op = spec["paths"][path][method]
        assert op["operationId"] == expected_id
        assert op.get("summary") and len(op["summary"]) > 5
        assert op.get("description") and len(op["description"]) > 40
        responses = op["responses"]
        assert "HTTPValidationError" not in json.dumps(responses)
        if (method, path) == ("post", "/api/v1/identity/login"):
            assert "security" not in op
        else:
            assert op.get("security") == [{"HTTPBearer": []}]
        assert "401" in responses and "413" in responses and "503" in responses

    # Finding 2: unapproved recipe documented under 400 (not 404).
    submit_responses = spec["paths"]["/api/v1/training/jobs"]["post"]["responses"]
    assert "unapproved" in submit_responses["400"]["description"].lower()
    assert "recipe" not in submit_responses["404"]["description"].lower()

    # Finding 4: PATCH /users/{user_id} documents lack of idempotency/conditional-revision contract.
    patch_desc = spec["paths"]["/api/v1/identity/users/{user_id}"]["patch"]["description"].lower()
    assert "no idempotency-key" in patch_desc and "re-read" in patch_desc

    # Success response schemas are explicit typed DTOs (extensible for legacy dataset lookup).
    job_schema = _resolve_schema(
        spec,
        spec["paths"]["/api/v1/training/jobs/{job_id}"]["get"]["responses"]["200"]["content"][
            "application/json"
        ]["schema"],
    )
    assert set(job_schema["properties"]) == {
        "job_id",
        "state",
        "phase",
        "revision",
        "attempt_id",
        "created_at",
        "error_code",
        "model_binding_id",
        "retry_of_job_id",
        "status_url",
    }
    for nullable in ("error_code", "model_binding_id", "retry_of_job_id"):
        assert _is_nullable(job_schema["properties"][nullable])

    attempt_schema = _resolve_schema(
        spec,
        spec["paths"]["/api/v1/training/jobs/{job_id}/attempts"]["get"]["responses"]["200"][
            "content"
        ]["application/json"]["schema"]["items"],
    )
    assert set(attempt_schema["properties"]) == {
        "attempt_id",
        "number",
        "state",
        "phase",
        "heartbeat_at",
    }
    assert _is_nullable(attempt_schema["properties"]["heartbeat_at"])

    dataset_schema = _resolve_schema(
        spec,
        spec["paths"]["/api/v1/datasets/versions/{dataset_version_id}"]["get"]["responses"]["200"][
            "content"
        ]["application/json"]["schema"],
    )
    assert {"dataset_id", "version", "content_digest"} <= set(dataset_schema["properties"])
    assert dataset_schema.get("additionalProperties") is True

    # Logout declares HTTP 204 with no JSON content body.
    logout_204 = spec["paths"]["/api/v1/identity/logout"]["post"]["responses"]["204"]
    assert "content" not in logout_204

    # All synthetic request examples validate strictly against their actual request DTOs.
    for (method, path), model in REQUEST_EXAMPLE_MODELS.items():
        examples = spec["paths"][path][method]["requestBody"]["content"]["application/json"][
            "examples"
        ]
        assert examples
        for name, example in examples.items():
            parsed = model.model_validate(example["value"])
            assert parsed is not None, f"Example {name} on {method} {path} failed"

    # Gateway OpenAPI remains intact and unaffected.
    gateway_spec = create_gateway().openapi()
    assert "/api/v1/prediction/predict" in gateway_spec["paths"]
    assert (
        gateway_spec["paths"]["/api/v1/prediction/predict"]["post"]["operationId"]
        == "predict_api_v1_prediction_predict_post"
    )


@pytest.mark.asyncio
async def test_core_management_and_identity_production_http_contracts(components, intent):
    async with (
        _production_management(components) as (app, _),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://management"
        ) as client,
    ):
        # Production Management mounts application routers with router-level current_principal
        # (src/api/routers.py), which intercepts both missing and invalid credentials with
        # HTTPException(401, "Invalid credentials") before endpoint-level get_actor runs.
        unauth = await client.get(
            "/api/v1/model_registry/models", headers={"X-Request-ID": "req-unauth-1"}
        )
        assert unauth.status_code == 401
        assert unauth.headers.get("www-authenticate") == "Bearer"
        assert unauth.headers.get("x-request-id") == "req-unauth-1"
        assert unauth.json() == {
            "error": {"code": "http_error", "message": "Invalid credentials"},
            "request_id": "req-unauth-1",
        }
        invalid_tok = await client.get(
            "/api/v1/model_registry/models",
            headers={"Authorization": "Bearer invalid-token", "X-Request-ID": "req-badtok-1"},
        )
        assert invalid_tok.status_code == 401
        assert invalid_tok.headers.get("www-authenticate") == "Bearer"
        assert invalid_tok.json() == {
            "error": {"code": "http_error", "message": "Invalid credentials"},
            "request_id": "req-badtok-1",
        }

        # Routes mounted directly on the production app with ActorDependency (get_actor)
        # distinguish missing credentials ("Authentication required", code http_error) from
        # invalid Bearer tokens ("Invalid credentials", code authentication_failed).
        cap_missing = await client.get(
            "/api/v1/platform/capabilities", headers={"X-Request-ID": "req-cap-noauth"}
        )
        assert cap_missing.status_code == 401
        assert cap_missing.headers.get("www-authenticate") == "Bearer"
        assert cap_missing.json() == {
            "error": {"code": "http_error", "message": "Authentication required"},
            "request_id": "req-cap-noauth",
        }
        cap_invalid = await client.get(
            "/api/v1/platform/capabilities",
            headers={"Authorization": "Bearer invalid-token", "X-Request-ID": "req-cap-badtok"},
        )
        assert cap_invalid.status_code == 401
        assert cap_invalid.headers.get("www-authenticate") == "Bearer"
        assert cap_invalid.json() == {
            "error": {"code": "authentication_failed", "message": "Invalid credentials"},
            "request_id": "req-cap-badtok",
        }

        # Login validation error (422) uses SCHEMA_MISMATCH and never echoes password.
        bad_login = await client.post(
            "/api/v1/identity/login",
            json={"tenant_id": "tenant-one", "username": "ab", "password": "SECRET-DO-NOT-ECHO"},
            headers={"X-Request-ID": "req-422-1"},
        )
        assert bad_login.status_code == 422
        assert "SECRET-DO-NOT-ECHO" not in bad_login.text
        assert bad_login.json() == {
            "code": "SCHEMA_MISMATCH",
            "message": "Request does not match the schema",
            "request_id": "req-422-1",
            "retryable": False,
        }
        assert bad_login.headers.get("x-request-id") == "req-422-1"

        # 413 body limit omits request_id in body and preserves it in response header.
        oversized = await client.post(
            "/api/v1/identity/login",
            content=b"x" * 65537,
            headers={"X-Request-ID": "req-413-1"},
        )
        assert oversized.status_code == 413
        assert oversized.json() == {
            "code": "PAYLOAD_TOO_LARGE",
            "message": "Request body is too large",
            "retryable": False,
        }
        assert oversized.headers.get("x-request-id") == "req-413-1"

        # Login succeeds with security cache headers and exact token shape.
        login = await client.post(
            "/api/v1/identity/login",
            json={"tenant_id": "tenant-one", "username": "admin", "password": PASSWORD},
        )
        assert login.status_code == 200
        assert login.headers["cache-control"] == "no-store"
        assert login.headers["pragma"] == "no-cache"
        token_body = login.json()
        assert set(token_body) == {"access_token", "token_type", "expires_in"}
        assert token_body["token_type"] == "bearer" and token_body["expires_in"] == 900
        admin_auth = {"Authorization": f"Bearer {token_body['access_token']}"}

        # /me returns exact PrincipalResponse shape with dotted permissions.
        me = await client.get("/api/v1/identity/me", headers=admin_auth)
        assert me.status_code == 200
        me_body = me.json()
        assert set(me_body) == {"user_id", "tenant_id", "username", "permissions"}
        assert me_body["tenant_id"] == "tenant-one"
        assert "ml.train" in me_body["permissions"] and "ml:train" not in me_body["permissions"]

        # Register, list, update (400/403/200), and tenant isolation.
        registered = await client.post(
            "/api/v1/identity/register",
            json={
                "username": "reviewer",
                "password": PASSWORD,
                "permissions": ["ml.model.read", "ml.deployment.read"],
            },
            headers=admin_auth,
        )
        assert registered.status_code == 201
        reg_body = registered.json()
        assert set(reg_body) == {
            "user_id",
            "tenant_id",
            "username",
            "permissions",
            "active",
            "created_at",
        }
        assert reg_body["active"] is True and reg_body["permissions"] == [
            "ml.deployment.read",
            "ml.model.read",
        ]

        duplicate = await client.post(
            "/api/v1/identity/register",
            json={"username": "REVIEWER", "password": PASSWORD},
            headers=admin_auth,
        )
        assert duplicate.status_code == 409

        users = await client.get("/api/v1/identity/users", params={"limit": 10}, headers=admin_auth)
        assert users.status_code == 200
        assert len(users.json()) == 2
        assert all(
            set(u) == {"user_id", "tenant_id", "username", "permissions", "active", "created_at"}
            for u in users.json()
        )

        # Empty PATCH returns 400; self-PATCH returns 403.
        assert (
            await client.patch(
                f"/api/v1/identity/users/{reg_body['user_id']}", json={}, headers=admin_auth
            )
        ).status_code == 400
        assert (
            await client.patch(
                f"/api/v1/identity/users/{me_body['user_id']}",
                json={"active": False},
                headers=admin_auth,
            )
        ).status_code == 403

        updated = await client.patch(
            f"/api/v1/identity/users/{reg_body['user_id']}",
            json={"permissions": ["ml.model.read", "ml.model.approve", "ml.deployment.read"]},
            headers=admin_auth,
        )
        assert updated.status_code == 200
        assert updated.json()["permissions"] == [
            "ml.deployment.read",
            "ml.model.approve",
            "ml.model.read",
        ]

        # Foreign tenant admin cannot see or modify tenant-one users.
        foreign_login = await client.post(
            "/api/v1/identity/login",
            json={"tenant_id": "tenant-two", "username": "foreign", "password": PASSWORD},
        )
        foreign_auth = {"Authorization": f"Bearer {foreign_login.json()['access_token']}"}
        assert (
            await client.patch(
                f"/api/v1/identity/users/{reg_body['user_id']}",
                json={"active": False},
                headers=foreign_auth,
            )
        ).status_code == 404

        # Training submit: bad key (400), DTO-valid unapproved recipe (400), missing dataset (404).
        spec_dict = json.loads(intent)
        bad_key = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict},
            headers={**admin_auth, "Idempotency-Key": "invalid key"},
        )
        assert bad_key.status_code == 400 and bad_key.json()["code"] == "INVALID_REQUEST"

        unapproved_recipe = json.loads(intent)
        unapproved_recipe["recipe"] = {"id": "unapproved_recipe", "version": "1.0.0"}
        bad_recipe = await client.post(
            "/api/v1/training/jobs",
            json={"spec": unapproved_recipe},
            headers={**admin_auth, "Idempotency-Key": "contract-bad-recipe"},
        )
        assert bad_recipe.status_code == 400
        assert bad_recipe.json()["code"] == "INVALID_REQUEST"
        assert bad_recipe.json()["message"] == "Recipe is not approved"

        missing_ds = json.loads(intent)
        missing_ds["dataset"] = {"id": "missing-dataset", "version": "v1"}
        no_ds = await client.post(
            "/api/v1/training/jobs",
            json={"spec": missing_ds},
            headers={**admin_auth, "Idempotency-Key": "contract-missing-ds"},
        )
        assert no_ds.status_code == 404 and no_ds.json()["code"] == "NOT_FOUND"

        submitted = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict},
            headers={**admin_auth, "Idempotency-Key": "contract-key-1"},
        )
        assert submitted.status_code == 202
        job = submitted.json()
        assert set(job) == {
            "job_id",
            "state",
            "phase",
            "revision",
            "attempt_id",
            "created_at",
            "error_code",
            "model_binding_id",
            "retry_of_job_id",
            "status_url",
        }
        assert job["state"] == "ACCEPTED"
        assert job["error_code"] is None
        assert job["model_binding_id"] is None
        assert job["retry_of_job_id"] is None

        # Replay returns same job; conflicting intent returns 409 IDEMPOTENCY_CONFLICT.
        replayed = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict},
            headers={**admin_auth, "Idempotency-Key": "contract-key-1"},
        )
        assert replayed.status_code == 202 and replayed.json()["job_id"] == job["job_id"]

        modified_spec = json.loads(intent)
        modified_spec["training"]["epochs"] = 5
        conflict = await client.post(
            "/api/v1/training/jobs",
            json={"spec": modified_spec},
            headers={**admin_auth, "Idempotency-Key": "contract-key-1"},
        )
        assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

        # Non-terminal retry_of_job_id returns 409.
        early_retry = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict, "retry_of_job_id": job["job_id"]},
            headers={**admin_auth, "Idempotency-Key": "contract-retry-early"},
        )
        assert early_retry.status_code == 409

        # Attempts response contains only safe fields and nullable heartbeat_at.
        att = await client.get(
            f"/api/v1/training/jobs/{job['job_id']}/attempts", headers=admin_auth
        )
        assert att.status_code == 200
        assert len(att.json()) == 1
        assert set(att.json()[0]) == {"attempt_id", "number", "state", "phase", "heartbeat_at"}
        assert att.json()[0]["heartbeat_at"] is None

        # Cancel before launch -> CANCELLED; cancelling terminal job -> 409.
        cancelled = await client.post(
            f"/api/v1/training/jobs/{job['job_id']}/cancel", headers=admin_auth
        )
        assert cancelled.status_code == 202 and cancelled.json()["state"] == "CANCELLED"
        cancel_again = await client.post(
            f"/api/v1/training/jobs/{job['job_id']}/cancel", headers=admin_auth
        )
        assert cancel_again.status_code == 409

        # Explicit retry of terminal job succeeds and records retry_of_job_id.
        retried = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict, "retry_of_job_id": job["job_id"]},
            headers={**admin_auth, "Idempotency-Key": "contract-retry-ok"},
        )
        assert retried.status_code == 202
        assert retried.json()["retry_of_job_id"] == job["job_id"]

        # Application-wide 413 also applies to routes without declared JSON bodies (cancel/logout).
        oversized_cancel = await client.post(
            f"/api/v1/training/jobs/{job['job_id']}/cancel",
            content=b"x" * 65537,
            headers={**admin_auth, "X-Request-ID": "req-413-cancel"},
        )
        assert oversized_cancel.status_code == 413
        assert oversized_cancel.headers.get("x-request-id") == "req-413-cancel"
        assert oversized_cancel.json() == {
            "code": "PAYLOAD_TOO_LARGE",
            "message": "Request body is too large",
            "retryable": False,
        }

        oversized_logout = await client.post(
            "/api/v1/identity/logout",
            content=b"x" * 65537,
            headers={**admin_auth, "X-Request-ID": "req-413-logout"},
        )
        assert oversized_logout.status_code == 413
        assert oversized_logout.headers.get("x-request-id") == "req-413-logout"
        assert oversized_logout.json() == {
            "code": "PAYLOAD_TOO_LARGE",
            "message": "Request body is too large",
            "retryable": False,
        }

        # Logout returns 204 with empty body and revokes session immediately.
        logout = await client.post("/api/v1/identity/logout", headers=admin_auth)
        assert logout.status_code == 204 and logout.content == b""
        assert (await client.get("/api/v1/identity/me", headers=admin_auth)).status_code == 401


@pytest.mark.asyncio
async def test_registry_deployment_and_legacy_dataset_wire_contracts(components, actor, intent):
    binding, evaluation, approval = evidence(components, actor, intent)
    rejected_eval = Evaluation(
        evaluation_id="eval-rejected-1",
        model_binding_id=binding.binding_id,
        manifest_digest=binding.manifest_digest,
        dataset_digest=evaluation.dataset_digest,
        policy_version=evaluation.policy_version,
        evaluator_version=evaluation.evaluator_version,
        decision="REJECTED_BY_POLICY",
        metrics_json='{"accuracy":0.25}',
        report_digest="r" * 64,
    )
    components.registry.save_evaluation(rejected_eval)

    # Seed a legacy dataset with workload-specific extra summary_json fields.
    with components.database.transaction() as c:
        c.execute(
            insert(datasets).values(
                id="custom-extensible-ds",
                tenant_id=actor.tenant_id,
                dataset_key="synthetic-extensible",
                version="v1",
                content_digest="a" * 64,
                snapshot_ref="synthetic:extensible",
                created_at=100.0,
                summary_json=canonical_json(
                    {
                        "feature_schema_version": "ebm-spectrogram-input-v1",
                        "feature_shape": [7, 4, 9, 31],
                        "custom_workload_flag": True,
                    }
                ),
            )
        )

    approver_only = replace(actor, permissions=frozenset({"ml:model:approve"}))
    deploy_reader = replace(actor, permissions=frozenset({"ml:deployment:read"}))
    foreign = replace(actor, tenant_id="other-tenant")
    actors = {
        "owner": actor,
        "approver_only": approver_only,
        "deploy_reader": deploy_reader,
        "foreign": foreign,
    }

    class TestIdentity:
        async def resolve(self, token: str) -> Actor:
            return actors[token]

    app = create_management(services=components.services, identity=TestIdentity())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://management"
    ) as client:
        owner_hdr = {"Authorization": "Bearer owner"}
        foreign_hdr = {"Authorization": "Bearer foreign"}

        # Model listing, detail, versions preserve exact 4 public fields and omit artifact_ref.
        listed = await client.get("/api/v1/model_registry/models", headers=owner_hdr)
        assert listed.status_code == 200
        assert len(listed.json()) == 1
        expected_model = {
            "binding_id": binding.binding_id,
            "registered_name": binding.registered_name,
            "model_version": binding.version,
            "manifest_digest": binding.manifest_digest,
        }
        assert listed.json()[0] == expected_model
        assert binding.artifact_ref not in listed.text

        detail = await client.get(
            f"/api/v1/model_registry/bindings/{binding.binding_id}", headers=owner_hdr
        )
        assert detail.status_code == 200 and detail.json() == expected_model
        assert (
            await client.get(
                f"/api/v1/model_registry/bindings/{binding.binding_id}", headers=foreign_hdr
            )
        ).status_code == 404

        versions = await client.get(
            f"/api/v1/model_registry/models/{binding.registered_name}/versions", headers=owner_hdr
        )
        assert versions.status_code == 200 and versions.json() == [expected_model]
        empty_versions = await client.get(
            "/api/v1/model_registry/models/nonexistent-family/versions", headers=owner_hdr
        )
        assert empty_versions.status_code == 200 and empty_versions.json() == []

        # Legacy evaluations preserve metrics_json as a serialized JSON string.
        evals = await client.get(
            f"/api/v1/model_registry/bindings/{binding.binding_id}/evaluations", headers=owner_hdr
        )
        assert evals.status_code == 200
        assert len(evals.json()) == 2
        for item in evals.json():
            assert set(item) == {
                "evaluation_id",
                "model_binding_id",
                "manifest_digest",
                "dataset_digest",
                "policy_version",
                "evaluator_version",
                "decision",
                "metrics_json",
                "report_digest",
            }
            assert isinstance(item["metrics_json"], str)

        # Approval by binding ID succeeds (201) and rejects REJECTED_BY_POLICY (409).
        rejected_approval = await client.post(
            f"/api/v1/model_registry/bindings/{binding.binding_id}/approvals",
            json={"evaluation_id": rejected_eval.evaluation_id, "environment": "dev"},
            headers=owner_hdr,
        )
        assert rejected_approval.status_code == 409

        approved = await client.post(
            f"/api/v1/model_registry/bindings/{binding.binding_id}/approvals",
            json={"evaluation_id": evaluation.evaluation_id, "environment": "staging"},
            headers={"Authorization": "Bearer approver_only"},
        )
        assert approved.status_code == 201
        assert set(approved.json()) == {
            "approval_id",
            "tenant_id",
            "model_binding_id",
            "evaluation_id",
            "report_digest",
            "binding_digest",
            "environment",
            "approver_id",
        }
        assert approved.json()["environment"] == "staging"

        # Approval by name/version requires ml:model:read in addition to ml:model:approve.
        assert (
            await client.post(
                f"/api/v1/model_registry/models/{binding.registered_name}/versions/{binding.version}/approvals",
                json={"evaluation_id": evaluation.evaluation_id, "environment": "dev"},
                headers={"Authorization": "Bearer approver_only"},
            )
        ).status_code == 403
        approved_by_ver = await client.post(
            f"/api/v1/model_registry/models/{binding.registered_name}/versions/{binding.version}/approvals",
            json={"evaluation_id": evaluation.evaluation_id, "environment": "dev"},
            headers=owner_hdr,
        )
        assert approved_by_ver.status_code == 201
        assert approved_by_ver.json()["model_binding_id"] == binding.binding_id

        # Deployment create (202), detail (200 + private no-store), and rollback (202 new gen).
        deployed = await client.post(
            "/api/v1/deployments",
            json={
                "endpoint_id": "synthetic-endpoint",
                "model_binding_id": binding.binding_id,
                "approval_id": approval.approval_id,
            },
            headers=owner_hdr,
        )
        assert deployed.status_code == 202
        dep_body = deployed.json()
        assert set(dep_body) == {"deployment_id", "generation", "state"}
        assert dep_body["generation"] == 1 and dep_body["state"] == "REQUESTED"

        # Read-only deployment observer can read detail; cross-tenant gets 404.
        dep_detail = await client.get(
            f"/api/v1/deployments/{dep_body['deployment_id']}",
            headers={"Authorization": "Bearer deploy_reader"},
        )
        assert dep_detail.status_code == 200
        assert dep_detail.headers["cache-control"] == "private, no-store"
        assert dep_detail.json() == {
            "deployment_id": dep_body["deployment_id"],
            "endpoint_id": "synthetic-endpoint",
            "generation": 1,
            "state": "REQUESTED",
            "desired_state": "ACTIVE",
            "observed_state": "REQUESTED",
            "model_binding_id": binding.binding_id,
            "approval_id": approval.approval_id,
        }
        assert (
            await client.get(
                f"/api/v1/deployments/{dep_body['deployment_id']}", headers=foreign_hdr
            )
        ).status_code == 404

        # Transition deployment to ACTIVE in SQL so rollback can create generation 2.
        components.deployments.transition(dep_body["deployment_id"], "REQUESTED", "ACTIVE")
        rolled_back = await client.post(
            f"/api/v1/deployments/{dep_body['deployment_id']}/rollback", headers=owner_hdr
        )
        assert rolled_back.status_code == 202
        rb_body = rolled_back.json()
        assert set(rb_body) == {"deployment_id", "generation", "state"}
        assert rb_body["deployment_id"] != dep_body["deployment_id"]
        assert rb_body["generation"] == 2 and rb_body["state"] == "REQUESTED"

        # Legacy dataset lookup preserves both core fields and dynamic summary_json extras.
        builtin = await client.get(
            "/api/v1/datasets/versions/dataset-demo@2026-10-28-v1", headers=owner_hdr
        )
        assert builtin.status_code == 200
        assert builtin.json()["dataset_id"] == "dataset-demo"
        assert builtin.json()["features"] == ["sensor_a", "sensor_b"]
        assert builtin.json()["samples"] == {"training": 384, "validation": 64, "test": 64}

        extensible = await client.get(
            "/api/v1/datasets/versions/synthetic-extensible@v1", headers=owner_hdr
        )
        assert extensible.status_code == 200
        assert extensible.json()["dataset_id"] == "synthetic-extensible"
        assert extensible.json()["feature_shape"] == [7, 4, 9, 31]
        assert extensible.json()["custom_workload_flag"] is True
        assert (
            await client.get("/api/v1/datasets/versions/missing-at-separator", headers=owner_hdr)
        ).status_code == 404


@pytest.mark.asyncio
async def test_training_non_terminal_states_and_cancel_requested_serialization(
    components, actor, intent
):
    job = components.services.training.submit(actor, "lifecycle-key", intent)
    command = SQLOutboxRepository(components.database).lease(1)[0].command
    claim = components.training.claim(command)

    class SingleIdentity:
        async def resolve(self, _token: str) -> Actor:
            return actor

    app = create_management(services=components.services, identity=SingleIdentity())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, root_path="/management"),
        base_url="http://management",
        headers={"Authorization": "Bearer owner"},
    ) as client:
        # Cancel after claim enters CANCEL_REQUESTED (non-terminal).
        cancel = await client.post(f"/management/api/v1/training/jobs/{job.job_id}/cancel")
        assert cancel.status_code == 202
        assert cancel.json()["state"] == "CANCEL_REQUESTED"
        assert cancel.json()["status_url"] == f"/management/api/v1/training/jobs/{job.job_id}"

        # Unconfirmed stop transitions to NEEDS_RECONCILIATION with non-null error_code.
        components.training.stop(claim, "STOP_UNKNOWN", confirmed=False)
        reconciling = await client.get(cancel.json()["status_url"])
        assert reconciling.status_code == 200
        assert reconciling.json()["state"] == "NEEDS_RECONCILIATION"
        assert reconciling.json()["error_code"] == "STOP_UNKNOWN"

        # Non-null heartbeat_at serializes cleanly as float.
        att = await client.get(f"/management/api/v1/training/jobs/{job.job_id}/attempts")
        assert att.status_code == 200
        assert isinstance(att.json()[0]["heartbeat_at"], float)

        # Verify RETRY_WAIT also serializes cleanly.
        with components.database.transaction() as c:
            c.execute(
                update(jobs).where(jobs.c.id == job.job_id).values(state="RETRY_WAIT", phase="WAIT")
            )
            c.execute(
                update(attempts)
                .where(attempts.c.id == job.attempt_id)
                .values(state="LOST", phase="WAIT")
            )
        waiting = await client.get(cancel.json()["status_url"])
        assert waiting.status_code == 200 and waiting.json()["state"] == "RETRY_WAIT"
        assert waiting.json()["phase"] == "WAIT"

    # Empty registry list returns [] cleanly under ModelBindingResponse list validation.
    empty_actor = replace(actor, tenant_id="empty-tenant")

    class EmptyIdentity:
        async def resolve(self, _token: str) -> Actor:
            return empty_actor

    empty_app = create_management(services=components.services, identity=EmptyIdentity())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=empty_app),
        base_url="http://management",
        headers={"Authorization": "Bearer owner"},
    ) as client:
        # Empty registry list returns [] cleanly under ModelBindingResponse list validation.
        empty_models = await client.get("/api/v1/model_registry/models")
        assert empty_models.status_code == 200 and empty_models.json() == []

        # Test-injected factory without register_error_handlers returns HTTPException detail on 401.
        no_auth = await client.get(
            "/api/v1/model_registry/models", headers={"Authorization": ""}
        )
        assert no_auth.status_code == 401 and no_auth.json() == {
            "detail": "Authentication required"
        }


@pytest.mark.asyncio
async def test_identity_standalone_validation_envelope_and_owner_job_authorization(
    components, actor, intent
):
    import server

    # Standalone template wiring returns PlatformErrorEnvelope for Identity 422.
    repo, passwords = FakeRepository(), FakePasswords()
    codec = JwtTokenCodec(SECRET, "backend", "backend-api")
    identity_service = IdentityService(
        repo, passwords, codec, access_token_seconds=900, dummy_password_hash="dummy"
    )

    @asynccontextmanager
    async def id_lifespan(_ctx):
        yield ModuleExports(services=IdentityServices(identity_service))

    id_module = ModuleDefinition(
        name="identity", kind="platform", routers=(identity_router,), lifespan=id_lifespan
    )
    standalone = server.create_app(
        Settings(_env_file=None, environment="test", task_backend="memory"),
        modules=(id_module,),
    )
    async with (
        standalone.router.lifespan_context(standalone),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=standalone), base_url="http://standalone"
        ) as client,
    ):
        invalid = await client.post(
            "/api/v1/identity/login",
            json={"tenant_id": "tenant-one"},
            headers={"X-Request-ID": "standalone-422"},
        )
        assert invalid.status_code == 422
        assert invalid.json() == {
            "error": {"code": "validation_error", "message": "Request validation failed"},
            "request_id": "standalone-422",
        }

    # Owner visibility vs ml:jobs:read_all, actor-scoped idempotency key, and missing header 422.
    peer = replace(actor, actor_id="peer", permissions=frozenset({"ml:train"}))
    reader = replace(actor, actor_id="reader", permissions=frozenset({"ml:jobs:read_all"}))
    actors = {"owner": actor, "peer": peer, "reader": reader}

    class MultiIdentity:
        async def resolve(self, token: str) -> Actor:
            return actors[token]

    app = create_management(services=components.services, identity=MultiIdentity())
    spec_dict = json.loads(intent)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://management"
    ) as client:
        owner_hdr = {"Authorization": "Bearer owner"}
        peer_hdr = {"Authorization": "Bearer peer"}
        reader_hdr = {"Authorization": "Bearer reader"}

        # Missing Idempotency-Key returns 422 SCHEMA_MISMATCH.
        missing_key = await client.post(
            "/api/v1/training/jobs", json={"spec": spec_dict}, headers=owner_hdr
        )
        assert missing_key.status_code == 422 and missing_key.json()["code"] == "SCHEMA_MISMATCH"

        # Same Idempotency-Key from different actors creates distinct jobs.
        j1 = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict},
            headers={**owner_hdr, "Idempotency-Key": "shared-key"},
        )
        j2 = await client.post(
            "/api/v1/training/jobs",
            json={"spec": spec_dict},
            headers={**peer_hdr, "Idempotency-Key": "shared-key"},
        )
        assert j1.status_code == 202 and j2.status_code == 202
        assert j1.json()["job_id"] != j2.json()["job_id"]

        # Peer cannot see owner's job (404); reader with ml:jobs:read_all can read (200)
        # but lacks ml:cancel (403).
        job_id = j1.json()["job_id"]
        assert (
            await client.get(f"/api/v1/training/jobs/{job_id}", headers=peer_hdr)
        ).status_code == 404
        assert (
            await client.get(f"/api/v1/training/jobs/{job_id}/attempts", headers=peer_hdr)
        ).status_code == 404
        assert (
            await client.get(f"/api/v1/training/jobs/{job_id}", headers=reader_hdr)
        ).status_code == 200
        assert (
            await client.post(f"/api/v1/training/jobs/{job_id}/cancel", headers=reader_hdr)
        ).status_code == 403


@pytest.mark.asyncio
async def test_all_supported_job_and_deployment_enum_states_serialize_over_http(
    components, actor, intent
):
    binding, _, approval = evidence(components, actor, intent)
    job = components.services.training.submit(actor, "enum-states-key", intent)
    deployment = components.services.deployments.create(
        actor, "enum-endpoint", binding.binding_id, approval.approval_id
    )

    class SingleIdentity:
        async def resolve(self, _token: str) -> Actor:
            return actor

    app = create_management(services=components.services, identity=SingleIdentity())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://management",
        headers={"Authorization": "Bearer owner"},
    ) as client:
        for state in JobState:
            with components.database.transaction() as c:
                c.execute(update(jobs).where(jobs.c.id == job.job_id).values(state=state.value))
            resp = await client.get(f"/api/v1/training/jobs/{job.job_id}")
            assert resp.status_code == 200 and resp.json()["state"] == state.value

        deployment_states = (
            "REQUESTED",
            "VALIDATING",
            "STARTING",
            "WARMING",
            "READY",
            "ACTIVATING",
            "RECONCILING",
            "ACTIVE",
            "RETIRING",
            "RETIRED",
            "FAILED",
        )
        for dep_state in deployment_states:
            with components.database.transaction() as c:
                c.execute(
                    update(deployments)
                    .where(deployments.c.id == deployment.deployment_id)
                    .values(state=dep_state)
                )
            resp = await client.get(f"/api/v1/deployments/{deployment.deployment_id}")
            assert resp.status_code == 200
            body = resp.json()
            assert body["state"] == dep_state
            assert body["observed_state"] == dep_state
            assert body["desired_state"] == "ACTIVE"
