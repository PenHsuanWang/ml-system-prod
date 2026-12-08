"""Management governance discovery against tenant SQL and the existing state writers."""

import hashlib
import json
from dataclasses import replace
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import update

from bootstrap.ml_api import create_app
from src.domain.ml import Actor, canonical_json, digest
from src.infrastructure.persistence.ml_database import (
    approvals,
    deployments,
    evaluations,
    jobs,
    routes,
)
from src.infrastructure.persistence.prediction_contract_schema import public_contracts
from tests.ml.test_model_governance import evidence, ready
from tests.ml.test_prediction_catalog import (
    active,
    catalog,
    nested_technical_json,
    predictor,
    publish,
)

REGISTRY = "/api/v1/model_registry"
DEPLOYMENTS = "/api/v1/deployments"


def auth(token):
    return {"Authorization": f"Bearer {token}"}


def http(components, **actors):
    class TestIdentity:
        async def resolve(self, token):
            return actors[token]

    app = create_app(services=components.services, identity=TestIdentity())
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://management")


async def test_binding_pagination_evaluation_and_approval_preserve_legacy(
    components, actor, intent
):
    first, evaluation, approval = evidence(components, actor, intent)
    second, _, _ = evidence(components, actor, intent, "next")
    foreign = replace(actor, tenant_id="foreign")
    evidence(components, foreign, intent, "foreign")
    reader = replace(actor, permissions=frozenset({"ml:model:read"}))
    with components.database.transaction() as connection:
        connection.execute(
            update(evaluations)
            .where(evaluations.c.id == evaluation.evaluation_id)
            .values(metrics_json='{"accuracy":0.9,"unknown":"PRIVATE_VALUE"}')
        )
    binding = f"{REGISTRY}/bindings/{first.binding_id}"
    headers = auth("reader")
    async with http(components, reader=reader, foreign=foreign) as client:
        assert (await client.get(f"{REGISTRY}/bindings")).status_code == 401
        legacy = (await client.get(f"{REGISTRY}/models", headers=headers)).json()
        assert isinstance(legacy, list) and {r["binding_id"] for r in legacy} == {
            first.binding_id,
            second.binding_id,
        }
        result = await client.get(f"{REGISTRY}/bindings", params={"limit": 1}, headers=headers)
        assert result.status_code == 200, result.text
        assert result.headers["cache-control"] == "private, no-store"
        page = result.json()
        assert page["next_offset"] == 1
        later = (
            await client.get(
                f"{REGISTRY}/bindings", params={"offset": 1, "limit": 1}, headers=headers
            )
        ).json()
        assert later["next_offset"] is None
        assert [r["model_version"] for r in page["items"] + later["items"]] == sorted(
            (first.version, second.version)
        )
        family = await client.get(f"{REGISTRY}/models/{first.registered_name}", headers=headers)
        assert family.json() == {"registered_name": first.registered_name, "version_count": 2}
        exact = await client.get(
            f"{REGISTRY}/bindings", params={"model_version": first.version}, headers=headers
        )
        assert [r["binding_id"] for r in exact.json()["items"]] == [first.binding_id]
        assert (
            await client.get(f"{REGISTRY}/bindings?tenant_id=foreign", headers=headers)
        ).status_code == 422
        records = await client.get(f"{binding}/evaluation-results", headers=headers)
        assert records.status_code == 200, records.text
        assert records.json()["items"][0]["metrics"] == {"accuracy": 0.9}
        assert records.json()["items"][0]["evaluation_id"] == evaluation.evaluation_id
        assert "PRIVATE_VALUE" not in records.text
        approvals = await client.get(f"{binding}/approvals", headers=headers)
        assert approvals.status_code == 200, approvals.text
        record = approvals.json()["items"][0]
        assert record["approval_id"] == approval.approval_id and record["environment"] == "dev"
        assert record["report_digest"] == approval.report_digest and "approver_id" not in record
        for suffix in ("evaluation-results", "approvals", "contract", "lineage"):
            invisible = await client.get(f"{binding}/{suffix}", headers=auth("foreign"))
            assert invisible.status_code == 404
        legacy = (await client.get(f"{binding}/evaluations", headers=headers)).json()
        assert legacy[0]["evaluation_id"] == evaluation.evaluation_id


async def test_binding_contract_integrity_and_lineage_permissions(components, actor, intent):
    binding, _, _ = evidence(components, actor, intent)
    peer = replace(actor, actor_id="peer", permissions=frozenset({"ml:model:read", "ml:train"}))
    job_reader = replace(peer, permissions=frozenset({"ml:model:read", "ml:jobs:read_all"}))
    reviewer = replace(peer, permissions=frozenset({"ml:model:read", "ml:model:approve"}))
    base = f"{REGISTRY}/bindings/{binding.binding_id}"
    async with http(
        components, owner=actor, peer=peer, job_reader=job_reader, reviewer=reviewer
    ) as client:
        legacy = await client.get(f"{base}/contract", headers=auth("owner"))
        assert legacy.status_code == 200 and legacy.json()["status"] == "incomplete"
        assert legacy.json()["contract"] is None
        publish(components, actor, binding)
        current = await client.get(f"{base}/contract", headers=auth("peer"))
        assert current.status_code == 200, current.text
        assert current.json()["status"] == "complete" and current.json()["usage_revision"] == 1
        assert current.json()["contract_digest"]
        owned = await client.get(f"{base}/lineage", headers=auth("owner"))
        assert owned.status_code == 200 and owned.json()["status"] == "complete"
        assert owned.json()["training"]["attempt_id"] == binding.attempt_id
        assert owned.json()["dataset"]["id"] == "dataset-demo"
        assert owned.json()["run_id"] == binding.run_id
        assert binding.artifact_ref not in owned.text and "snapshot_ref" not in owned.text
        partial = (await client.get(f"{base}/lineage", headers=auth("job_reader"))).json()
        assert partial["status"] == "incomplete" and partial["training"] == owned.json()["training"]
        assert partial["dataset"] is None
        hidden = (await client.get(f"{base}/lineage", headers=auth("peer"))).json()
        assert hidden["training"] is None and hidden["dataset"] is None
        review_view = await client.get(f"{base}/lineage", headers=auth("reviewer"))
        assert review_view.status_code == 200 and review_view.json() == hidden
        with components.database.transaction() as connection:
            connection.execute(
                update(public_contracts)
                .where(public_contracts.c.binding_id == binding.binding_id)
                .values(contract_digest="corrupt")
            )
            connection.execute(
                update(jobs)
                .where(jobs.c.id == owned.json()["training"]["job_id"])
                .values(spec_json="{}")
            )
        invalid_contract = (await client.get(f"{base}/contract", headers=auth("owner"))).json()
        invalid_lineage = (await client.get(f"{base}/lineage", headers=auth("owner"))).json()
        assert invalid_contract["status"] == "incomplete" and invalid_contract["contract"] is None
        assert invalid_lineage["status"] == "incomplete" and invalid_lineage["training"] is None
        # A digest-valid historical document can still lack the public schema types.
        document = current.json()["contract"]
        document["input_units"] = []
        historical_digest = digest(
            [document["contract_version"], binding.binding_id, binding.manifest_digest, document]
        )
        with components.database.transaction() as connection:
            connection.execute(
                update(public_contracts)
                .where(public_contracts.c.binding_id == binding.binding_id)
                .values(document_json=canonical_json(document), contract_digest=historical_digest)
            )
        response = await client.get(f"{base}/contract", headers=auth("owner"))
        assert response.status_code == 200 and response.json()["contract"] is None


@pytest.mark.parametrize("evaluator", ["classifier-v1", "ebm-neural-v1"])
async def test_evaluation_projection_reports_unverified_metadata(
    components, actor, intent, evaluator
):
    binding, template, _ = evidence(components, actor, intent)
    ebm = evaluator == "ebm-neural-v1"
    policy = "ebm-unqualified-v1" if ebm else "demo-accuracy-v1"
    decision = "REJECTED_BY_POLICY" if ebm else "APPROVED_BY_POLICY"
    original_metrics = {"samples": 64}
    report = {
        "model_binding_id": binding.binding_id,
        "manifest_digest": binding.manifest_digest,
        "dataset_digest": template.dataset_digest,
        "policy_version": policy,
        "evaluator_version": evaluator,
        "decision": decision,
        "metrics": original_metrics,
    }
    if ebm:
        report.update(policy_config_digest=digest(None), semantics="retrospective_replay")
    evaluation = components.registry.save_evaluation(
        replace(
            template,
            evaluation_id=str(uuid4()),
            evaluator_version=evaluator,
            policy_version=policy,
            decision=decision,
            report_digest=digest(report),
            metrics_json=canonical_json({"samples": 32, "internal_metric": 123}),
        )
    )
    url = f"{REGISTRY}/bindings/{binding.binding_id}/evaluation-results"
    async with http(components, reader=actor) as client:
        response = await client.get(url, headers=auth("reader"))
        assert response.status_code == 200, response.text
        item = next(
            r for r in response.json()["items"] if r["evaluation_id"] == evaluation.evaluation_id
        )
        assert item["metrics"] == {"samples": 32}
        assert item["report_digest"] == digest(report) == evaluation.report_digest
        schema = (await client.get("/openapi.json")).json()
        operation = schema["paths"][f"{REGISTRY}/bindings/{{binding_id}}/evaluation-results"]["get"]
        fields = schema["components"]["schemas"]["EvaluationRecord"]["properties"]
        assert "does not verify the original report digest" in operation["description"]
        assert "not independently verified" in fields["metrics"]["description"]
        assert "original evaluation report" in fields["report_digest"]["description"]
    assert components.registry.get_evaluation(evaluation.evaluation_id) == evaluation


@pytest.mark.parametrize("deeply_nested", [False, True], ids=["malformed", "nested"])
async def test_evaluation_page_projects_only_visible_rows(components, actor, intent, deeply_nested):
    binding, newest, _ = evidence(components, actor, intent)
    raw = (
        '{"accuracy":' + "[" * 10_000 + '"private-sentinel"' + "]" * 10_000 + "}"
        if deeply_nested
        else '{"private-sentinel":'
    )
    assert len(raw) < 65536
    oldest = components.registry.save_evaluation(
        replace(newest, evaluation_id=str(uuid4()), metrics_json=raw)
    )
    with components.database.transaction() as connection:
        for record, created in ((newest, 2.0), (oldest, 1.0)):
            connection.execute(
                update(evaluations)
                .where(evaluations.c.id == record.evaluation_id)
                .values(created_at=created)
            )
    path = f"{REGISTRY}/bindings/{binding.binding_id}/evaluation-results"
    headers = {**auth("reader"), "X-Request-ID": "evaluation-page"}
    async with http(components, reader=actor) as client:
        first = await client.get(path, params={"limit": 1}, headers=headers)
        assert first.status_code == 200, first.text
        assert [item["evaluation_id"] for item in first.json()["items"]] == [newest.evaluation_id]
        assert first.json()["next_offset"] == 1
        invalid = await client.get(path, params={"limit": 1, "offset": 1}, headers=headers)
        assert invalid.status_code == 503
        assert invalid.json() == {
            "code": "DEPENDENCY_UNAVAILABLE",
            "message": "Stored model evaluation is unavailable",
            "request_id": invalid.headers["X-Request-ID"],
            "retryable": True,
        }
        assert invalid.headers["X-Request-ID"] == "evaluation-page"
        assert "private-sentinel" not in invalid.text
        with components.database.transaction() as connection:
            connection.execute(
                update(evaluations)
                .where(evaluations.c.id == oldest.evaluation_id)
                .values(metrics_json='{"samples":64}')
            )
        last = await client.get(path, params={"limit": 1, "offset": 1}, headers=headers)
        assert last.status_code == 200
        assert last.json()["items"][0]["evaluation_id"] == oldest.evaluation_id
        assert last.json()["next_offset"] is None


@pytest.mark.parametrize("depth", [10_000, 600], ids=["decode", "canonicalize"])
async def test_historical_nested_contract_is_incomplete_in_both_discovery_paths(
    components, actor, intent, depth
):
    binding, _ = active(components, actor, intent)
    raw = nested_technical_json(binding, depth)
    with components.database.transaction() as connection:
        connection.execute(
            update(public_contracts)
            .where(public_contracts.c.binding_id == binding.binding_id)
            .values(document_json=raw)
        )
    path = f"{REGISTRY}/bindings/{binding.binding_id}/contract"
    async with http(components, reader=actor) as client:
        response = await client.get(path, headers=auth("reader"))
        assert response.status_code == 200
        assert response.json()["status"] == "incomplete"
        assert response.json()["contract"] is None
        assert response.json()["contract_digest"] is None
        assert "synthetic-nested-marker" not in response.text
    gateway = catalog(components)
    reader = predictor(actor)
    (summary,) = gateway.list(reader)["items"]
    assert summary["contract_status"] == "incomplete"
    assert summary["input_schema_version"] is None
    detail = gateway.get(reader, "quality")
    assert detail["contract_status"] == "incomplete"
    assert detail["contract"] is None and detail["contract_digest"] is None
    assert detail["request_example"] is None


async def test_stored_governance_schema_error_has_safe_response(components, actor, intent):
    binding, evaluation, approval = evidence(components, actor, intent)
    newest = components.services.registry.approve(
        actor, binding.binding_id, evaluation.evaluation_id, "staging"
    )
    with components.database.transaction() as connection:
        connection.execute(
            update(approvals)
            .where(approvals.c.id == approval.approval_id)
            .values(environment="private-invalid-environment", created_at=1.0)
        )
        connection.execute(
            update(approvals).where(approvals.c.id == newest.approval_id).values(created_at=2.0)
        )
    path = f"{REGISTRY}/bindings/{binding.binding_id}/approvals"
    headers = {**auth("reader"), "X-Request-ID": "stored-governance"}
    async with http(components, reader=actor) as client:
        first = await client.get(path, params={"limit": 1}, headers=headers)
        assert first.status_code == 200
        assert first.json()["items"][0]["approval_id"] == newest.approval_id
        assert first.json()["next_offset"] == 1
        corrupt = await client.get(path, params={"limit": 1, "offset": 1}, headers=headers)
        assert corrupt.status_code == 503 and "private-invalid-environment" not in corrupt.text
        assert corrupt.json() == {
            "code": "DEPENDENCY_UNAVAILABLE",
            "message": "Stored governance metadata is unavailable",
            "request_id": corrupt.headers["X-Request-ID"],
            "retryable": True,
        }
        assert corrupt.headers["X-Request-ID"] == "stored-governance"
        assert (await client.get(path, params={"limit": 101}, headers=headers)).status_code == 422


@pytest.mark.parametrize(
    ("stored", "visible"),
    [
        (64, True),
        (0.95, True),
        (True, True),
        (False, True),
        (None, True),
        (10**400, False),
        (-(10**400), False),
        (float("nan"), False),
        (float("inf"), False),
        (float("-inf"), False),
        ("hidden", False),
        ({"hidden": 1}, False),
        ([1], False),
    ],
)
async def test_evaluation_metric_projection_filters_without_changing_finite_types(
    components, actor, intent, stored, visible
):
    binding, evaluation, _ = evidence(components, actor, intent)
    raw = json.dumps({"accuracy": stored, "lots": 2, "internal_metric": 42})
    with components.database.transaction() as connection:
        connection.execute(
            update(evaluations)
            .where(evaluations.c.id == evaluation.evaluation_id)
            .values(metrics_json=raw)
        )
    url = f"{REGISTRY}/bindings/{binding.binding_id}/evaluation-results"
    async with http(components, reader=actor) as client:
        response = await client.get(url, headers=auth("reader"))
    assert response.status_code == 200, response.text
    (item,) = response.json()["items"]
    expected = {"lots": 2, "accuracy": stored} if visible else {"lots": 2}
    assert item["metrics"] == expected
    if visible:
        assert type(item["metrics"]["accuracy"]) is type(stored)
    assert item["report_digest"] == evaluation.report_digest
    assert item["decision"] == evaluation.decision
    assert components.registry.get_evaluation(evaluation.evaluation_id).metrics_json == raw


@pytest.mark.parametrize(
    "corruption",
    [
        "digest",
        "invalid-json",
        "endpoint_id",
        "model_binding_id",
        "registered_name",
        "model_version",
        "manifest_digest",
    ],
)
async def test_deployment_discovery_hides_invalid_assignments(
    components, actor, intent, corruption
):
    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "quality", binding.binding_id, approval.approval_id
    )
    ready(components, deployment)
    components.deployments.activate(deployment)
    row = {"spec_json": deployment.spec_json, "spec_digest": deployment.spec_digest}
    if corruption == "digest":
        row["spec_digest"] = "0" * 64
    elif corruption == "invalid-json":
        row["spec_json"] = "{"
        row["spec_digest"] = hashlib.sha256(row["spec_json"].encode()).hexdigest()
    else:
        spec = json.loads(deployment.spec_json)
        spec[corruption] = "other"
        row = {"spec_json": canonical_json(spec), "spec_digest": digest(spec)}
    with components.database.transaction() as connection:
        connection.execute(
            update(deployments).where(deployments.c.id == deployment.deployment_id).values(**row)
        )
    reader = Actor.from_identity(actor.tenant_id, "reader", frozenset({"ml.deployment.read"}))
    async with http(components, reader=reader) as client:
        headers = auth("reader")
        route = f"{DEPLOYMENTS}/endpoints/quality"
        detail = await client.get(route, headers=headers)
        listing = await client.get(f"{DEPLOYMENTS}/endpoints", headers=headers)
        assert detail.status_code == listing.status_code == 200
        assignment = detail.json()
        assert listing.json()["items"] == [assignment]
        assert assignment["route_state"] == "inconsistent" and assignment["readiness"] == "unknown"
        for field in (
            "deployment_id",
            "generation",
            "model_binding_id",
            "model_version",
            "manifest_digest",
            "registered_name",
            "approval_id",
            "environment",
        ):
            assert assignment[field] is None
        for path in (DEPLOYMENTS, f"{route}/history"):
            response = await client.get(path, headers=headers)
            assert response.status_code == 200, response.text
            record = response.json()["items"][0]
            assert record["state"] == "ACTIVE" and record["routed"] is False
            assert "spec_json" not in record and "tenant_id" not in record


async def test_deployment_read_scope_observes_rollout_and_rollback(components, actor, intent):
    existing, _, first_approval = evidence(components, actor, intent)
    replacement, _, next_approval = evidence(components, actor, intent, "replacement")
    first = components.services.deployments.create(
        actor, "quality", existing.binding_id, first_approval.approval_id
    )
    route = f"{DEPLOYMENTS}/endpoints/quality"
    read_only = Actor.from_identity(actor.tenant_id, "reader", frozenset({"ml.deployment.read"}))
    foreign = replace(read_only, tenant_id="foreign")
    predictor = replace(actor, permissions=frozenset({"ml:predict"}))
    headers = auth("reader")
    async with http(
        components, reader=read_only, writer=actor, foreign=foreign, predictor=predictor
    ) as client:
        initial = await client.get(route, headers=headers)
        assert initial.status_code == 200, initial.text
        assert initial.json()["route_state"] == "unassigned"
        ready(components, first)
        components.deployments.activate(first)
        second = components.services.deployments.create(
            actor, "quality", replacement.binding_id, next_approval.approval_id
        )
        pending = (await client.get(route, headers=headers)).json()
        assert pending["deployment_id"] == first.deployment_id and pending["readiness"] == "unknown"
        ready(components, second)
        components.deployments.activate(second)
        observed = await client.get(f"{DEPLOYMENTS}/endpoints", headers=auth("writer"))
        assert observed.status_code == 200, observed.text
        assert observed.json()["items"][0]["deployment_id"] == second.deployment_id
        assert observed.json()["items"][0]["model_version"] == replacement.version
        history = await client.get(f"{route}/history", params={"limit": 1}, headers=headers)
        assert history.status_code == 200, history.text
        assert history.json()["next_offset"] == 1 and history.json()["items"][0]["routed"]
        earlier = (
            await client.get(f"{route}/history", params={"offset": 1, "limit": 1}, headers=headers)
        ).json()["items"][0]
        assert earlier["deployment_id"] == first.deployment_id and not earlier["routed"]
        records = await client.get(
            DEPLOYMENTS,
            params={"state": "ACTIVE", "environment": "dev", "endpoint_id": "quality"},
            headers=headers,
        )
        assert records.status_code == 200, records.text
        assert [row["deployment_id"] for row in records.json()["items"]] == [second.deployment_id]
        first_url = f"{DEPLOYMENTS}/{first.deployment_id}"
        assert (await client.get(first_url, headers=headers)).status_code == 200
        events = await client.get(f"{first_url}/events", headers=headers)
        assert events.status_code == 200, events.text
        assert [row["action"] for row in events.json()["items"]] == ["deployment.create"]
        assert "actor_id" not in events.text
        for path in (route, f"{route}/history", f"{first_url}/events"):
            assert (await client.get(path, headers=auth("foreign"))).status_code == 404
        assert (await client.get(DEPLOYMENTS, headers=auth("foreign"))).json()["items"] == []
        assert (await client.get(DEPLOYMENTS, headers=auth("predictor"))).status_code == 403
        payload = {
            "endpoint_id": "other",
            "model_binding_id": existing.binding_id,
            "approval_id": first_approval.approval_id,
        }
        assert (await client.post(DEPLOYMENTS, json=payload, headers=headers)).status_code == 403
        assert (await client.post(f"{first_url}/rollback", headers=headers)).status_code == 403
        components.deployments.release(first)
        components.deployments.transition(first.deployment_id, "RETIRING", "RETIRED")
        rollback = await client.post(f"{first_url}/rollback", headers=auth("writer"))
        assert rollback.status_code == 202, rollback.text
        assert rollback.json()["generation"] == 3
        unchanged = (await client.get(route, headers=headers)).json()
        assert unchanged["deployment_id"] == second.deployment_id
        generation = components.deployments.get(actor, rollback.json()["deployment_id"])
        ready(components, generation)
        components.deployments.activate(generation)
        restored = (await client.get(route, headers=headers)).json()
        assert restored["generation"] == 3 and restored["model_version"] == existing.version
        assert restored["route_revision"] > unchanged["route_revision"]
        with components.database.transaction() as connection:
            connection.execute(
                update(routes).where(routes.c.endpoint_id == "quality").values(generation=999)
            )
        inconsistent = (await client.get(route, headers=headers)).json()
        assert (
            inconsistent["route_state"] == "inconsistent" and inconsistent["deployment_id"] is None
        )
        schema = (await client.get("/openapi.json")).json()
        assert schema["paths"][DEPLOYMENTS]["get"]["security"]
        assert schema["paths"][DEPLOYMENTS]["get"]["operationId"] == "list_deployments"
