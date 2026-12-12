"""Runtime contracts, tenant policy, immutable APIs and durable catalog behavior."""

import copy
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import select

from bootstrap.ingestion_wiring import IngestionSettings, build_ingestion
from bootstrap.ml_api import create_app
from src.domain.ingestion.errors import IngestionError, SourceRejected
from src.domain.ingestion.models import ExtractionLimits, IngestionRequest, SourceDefinition
from src.domain.ml import Actor, Conflict, Forbidden, canonical_json
from src.infrastructure.ingestion.adapters.databricks_contract import (
    SERIALIZATION_VERSION,
    build_query,
    parse_connections,
    parse_templates,
    validate_source,
)
from src.infrastructure.persistence.ml_database import audit
from tests.ml.test_api import Identity


@pytest.fixture
def runtime(components, actor, tmp_path):
    owner = replace(actor, permissions=actor.permissions | {"ml:source:manage", "ml:ingest"})
    template = {
        "connection_ref": "warehouse",
        "table": ["synthetic", "fdc", "trace"],
        "delta_version": 128,
        "projection": [{"name": "temperature", "type": "float"}],
        "predicates": [{"column": "temperature", "operator": "ge", "value": 0}],
    }
    connection = {
        "warehouse": {
            "server_hostname": "dbc-synthetic.cloud.databricks.com",
            "http_path": "/sql/1.0/warehouses/abcd",
            "access_token_env": "TEST_DBX_TOKEN",
        }
    }
    connections = tmp_path / "connections.json"
    connections.write_text(json.dumps(connection))
    policy = tmp_path / "policy.json"
    policy_data = {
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
    policy.write_text(json.dumps(policy_data))
    settings = IngestionSettings(
        database_url=components.settings.database_url,
        raw_root=tmp_path / "raw",
        databricks_enabled=True,
        databricks_require_runtime_contract=True,
        databricks_connections_file=connections,
        databricks_policy_file=policy,
    )
    ingress = build_ingestion(settings, database=components.database)
    body = {
        "source_id": "trace",
        "version": "v1",
        **template,
        "allowed_actor_ids": [owner.actor_id],
    }
    return ingress, owner, body, settings, policy_data


def register(runtime, body=None):
    ingress, owner, default, _, _ = runtime
    request = body or default
    from src.api.ingestion.source_schemas import SourceRegisterRequest

    dto = SourceRegisterRequest(**request)
    return ingress.source_management.register(
        owner,
        dto.source_id,
        dto.version,
        dto.configuration(),
        ExtractionLimits(**dto.limits.model_dump()),
        tuple(dto.allowed_actor_ids),
    )


def test_runtime_contract_identity_limits_and_connection_drift(runtime):
    ingress, owner, _, _, _ = runtime
    source, enabled = register(runtime)
    assert enabled
    adapter = ingress.registry.resolve("databricks-sql", "1")
    template = validate_source(source, adapter.templates, adapter.connections)
    query, params = build_query(template, 10)
    assert "VERSION AS OF 128" in query and params["predicate_0"] == 0
    assert ingress.sources.resolve(owner, "trace", "v1") == source
    with pytest.raises((IngestionError, Forbidden, ValidationError)):
        ingress.service.submit(owner, "wide", IngestionRequest("trace", "v1", max_records=100001))
    changed = replace(adapter.connections["warehouse"], http_path="/sql/1.0/warehouses/bbbb")
    with pytest.raises(SourceRejected):
        validate_source(source, {}, {"warehouse": changed})
    unknown = replace(
        source,
        configuration_json=source.configuration_json.replace(
            "databricks-runtime-v1", "databricks-runtime-v99"
        ),
    )
    with pytest.raises(SourceRejected):
        validate_source(unknown, {}, adapter.connections)


@pytest.mark.parametrize(
    "change",
    [
        {"table": ["synthetic", "fdc", "trace;DROP"]},
        {"table": ["synthetic", "private", "trace"]},
        {"connection_ref": "unknown"},
        {"projection": [{"name": "secret", "type": "string"}]},
        {"projection": [{"name": "temperature", "type": "sql_expression"}]},
        {"projection": [{"name": "x);SELECT", "type": "float"}]},
        {"delta_version": -1},
        {"delta_version": True},
        {"predicates": []},
        {"predicates": [{"column": "temperature", "operator": "execute", "value": "DROP"}]},
        {"allowed_actor_ids": ["ungranted"]},
        {"limits": {"max_records": 100001}},
    ],
)
def test_reject_invalid_or_unauthorized_configuration(runtime, change):
    request = {**runtime[2], **change}
    with pytest.raises((IngestionError, Forbidden, ValidationError)):
        register(runtime, request)


def test_policy_revocation_disable_and_queued_execution(runtime):
    ingress, owner, body, settings, policy_data = runtime
    source, _ = register(runtime)
    job = ingress.service.submit(owner, "queued", IngestionRequest("trace", "v1"))
    ingress.source_management.set_enabled(owner, "trace", "v1", False)
    with pytest.raises(SourceRejected):
        ingress.service.submit(owner, "new", IngestionRequest("trace", "v1"))
    with pytest.raises(SourceRejected):
        ingress.sources.for_execution(job)
    ingress.source_management.set_enabled(owner, "trace", "v1", True)
    policy_path = settings.databricks_policy_file
    approved = policy_path.read_bytes()
    replacement = policy_path.with_suffix(".new")
    policy_data["grants"][0]["actor_ids"] = ["replacement-scientist"]
    replacement.write_text(json.dumps(policy_data))
    replacement.replace(policy_path)
    with pytest.raises(Forbidden):
        ingress.sources.for_execution(job)
    with pytest.raises(Forbidden):
        ingress.service.submit(owner, "actor-revoked", IngestionRequest("trace", "v1"))
    policy_data["grants"] = []
    replacement.write_text(json.dumps(policy_data))
    replacement.replace(policy_path)
    with pytest.raises(Forbidden):
        ingress.sources.for_execution(job)
    with pytest.raises(Forbidden):
        ingress.service.submit(owner, "revoked", IngestionRequest("trace", "v1"))
    # Neither registration nor policy revocation touched the connection/template files.
    assert ingress.supervisor().run_once(job_id=job.job_id).state == "FAILED"
    assert not settings.databricks_sources_file
    replacement.write_bytes(approved)
    replacement.replace(policy_path)
    restored = ingress.sources.resolve(owner, "trace", "v1")
    assert restored.configuration_digest == source.configuration_digest


def test_kubernetes_policy_rejects_retained_legacy_sql_source_without_migrating_it(runtime):
    ingress, owner, _, settings, policy = runtime
    connections = parse_connections(json.loads(settings.databricks_connections_file.read_bytes()))
    approved_template = policy["grants"][0]["template"]
    template = parse_templates({"retained": approved_template})["retained"]
    template_file = settings.databricks_policy_file.with_name("legacy-templates.json")
    template_file.write_text(json.dumps({"retained": approved_template}))
    legacy = SourceDefinition(
        "retained-trace",
        "v1",
        owner.tenant_id,
        "databricks-sql",
        "1",
        canonical_json(
            {
                "template_ref": "retained",
                "template_digest": template.digest(connections[template.connection_ref]),
                "serialization_version": SERIALIZATION_VERSION,
            }
        ),
        ExtractionLimits(),
        allowed_actor_ids=(owner.actor_id,),
    )
    compatibility = build_ingestion(
        replace(
            settings,
            databricks_require_runtime_contract=False,
            databricks_sources_file=template_file,
        ),
        database=ingress.database,
    )
    assert compatibility.sources.register(owner, legacy) == legacy
    request = IngestionRequest(legacy.source_id, legacy.version)
    queued = compatibility.service.submit(owner, "before-site-enrollment", request)
    assert compatibility.sources.for_execution(queued) == legacy
    strict = build_ingestion(settings, database=ingress.database)
    with pytest.raises(Forbidden, match="governed Databricks"):
        strict.service.submit(owner, "after-site-enrollment", request)
    with pytest.raises(Forbidden, match="governed Databricks"):
        strict.sources.for_execution(queued)
    with pytest.raises(Forbidden, match="governed Databricks"):
        strict.sources.register(owner, legacy)
    assert strict.sources.list_metadata(owner, None, 20, 0) == [(legacy, True)]
    assert compatibility.sources.for_execution(queued) == legacy


def test_concurrent_versions_and_restart_resolution(runtime):
    ingress, owner, body, settings, _ = runtime
    with ThreadPoolExecutor(max_workers=4) as pool:
        sources = list(pool.map(lambda _: register(runtime)[0], range(4)))
    assert len({s.configuration_digest for s in sources}) == 1
    job = ingress.service.submit(owner, "pinned-v1", IngestionRequest("trace", "v1"))
    changed = {**body, "delta_version": 129}
    with pytest.raises(Conflict):
        register(runtime, changed)
    v2, _ = register(runtime, {**changed, "version": "v2"})
    other = build_ingestion(settings)
    assert other.sources.resolve(owner, "trace", "v1") == sources[0]
    assert other.sources.resolve(owner, "trace", "v2") == v2
    assert other.sources.for_execution(job) == sources[0]
    other.close()


@pytest.mark.asyncio
async def test_source_api_security_idempotency_queries_and_audit(runtime, components):
    ingress, owner, body, _, _ = runtime

    class SourceIdentities(Identity):
        async def resolve(self, token):
            if token == "ungranted":
                return replace(owner, actor_id="unapproved-manager")
            return await super().resolve(token)

    app = create_app(
        services=components.services,
        identity=SourceIdentities(owner),
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )
    headers = {"Authorization": "Bearer owner"}
    base = "/api/v1/ingestion"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        assert (await client.get(base + "/connections")).status_code == 401
        assert (await client.get(base + "/connections", headers=headers)).json() == [
            {"connection_ref": "warehouse"}
        ]
        first = await client.post(base + "/sources", headers=headers, json=body)
        assert first.status_code == 201, first.text
        assert first.json()["external_qualification"] == "not_verified"
        assert first.json()["allowed_actor_ids"] == [owner.actor_id]
        explicit = await client.post(
            base + "/sources", headers=headers, json={**body, "adapter_type": "databricks-sql"}
        )
        assert explicit.status_code == 201 and explicit.json() == first.json()
        filtered = await client.get(
            base + "/connections?adapter_type=databricks-sql", headers=headers
        )
        assert filtered.json() == [{"connection_ref": "warehouse"}]
        assert "hostname" not in first.text and "TEST_DBX_TOKEN" not in first.text
        ungranted = {"Authorization": "Bearer ungranted"}
        assert (await client.get(base + "/connections", headers=ungranted)).json() == []
        assert (
            await client.post(base + "/sources", headers=ungranted, json=body)
        ).status_code == 403
        denied = await client.post(
            base + "/jobs",
            headers={**ungranted, "Idempotency-Key": "ungranted-ingestion"},
            json={"source_id": body["source_id"], "source_version": body["version"]},
        )
        assert denied.status_code == 400 and denied.json()["code"] == "SOURCE_REJECTED"
        assert (
            await client.post(base + "/sources", headers=headers, json=body)
        ).json() == first.json()
        conflict = await client.post(
            base + "/sources", headers=headers, json={**body, "delta_version": 129}
        )
        assert conflict.status_code == 409
        v2 = copy.deepcopy(body)
        v2.pop("source_id")
        v2["version"] = "v2"
        assert (
            await client.post(base + "/sources/trace/versions", headers=headers, json=v2)
        ).status_code == 201
        for path in ("/sources", "/sources/trace/versions"):
            page = await client.get(base + path + "?limit=1&offset=1", headers=headers)
            assert page.json()["items"][0]["version"] == "v2"
            assert page.json()["next_offset"] == 2
        for action in ("disable", "enable"):
            result = await client.post(
                base + "/sources/trace/versions/v1/" + action, headers=headers
            )
            assert result.json()["enabled"] == (action == "enable")
        for field in ("tenant_id", "server_hostname", "access_token", "client_secret_file", "sql"):
            denied = await client.post(
                base + "/sources", headers=headers, json={**body, field: "private-test"}
            )
            assert denied.status_code == 422 and "private-test" not in denied.text
        assert (await client.get(base + "/sources?limit=101", headers=headers)).status_code == 422
        cross = await client.get(
            base + "/sources/trace/versions/v1", headers={"Authorization": "Bearer other"}
        )
        assert cross.status_code in (403, 404)
    with components.database.transaction() as connection:
        events = (
            connection.execute(select(audit).where(audit.c.action.like("ingestion.source.%")))
            .mappings()
            .all()
        )
    assert len(events) == 4
    assert {row["subject_id"] for row in events} == {
        first.json()["configuration_digest"],
        ingress.sources.metadata(owner, "trace", "v2")[0].configuration_digest,
    }
    with pytest.raises(Forbidden):
        ingress.source_management.connections(Actor(owner.tenant_id, "stranger", frozenset()))


def test_concurrent_conflicting_registration_is_atomic(runtime):
    bodies = [runtime[2], {**runtime[2], "delta_version": 129}]

    def attempt(body):
        try:
            return register(runtime, body)[0]
        except Conflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(attempt, bodies))
    assert sum(r is not None for r in results) == 1


def test_manager_permission_does_not_grant_infrastructure_access(runtime):
    ingress, owner, body, _, _ = runtime
    source, _ = register(runtime)
    stranger = replace(owner, actor_id="unapproved-manager")
    with pytest.raises(Forbidden):
        ingress.sources.register(stranger, replace(source, source_id="cli-bypass"))
    with pytest.raises(Forbidden):
        ingress.sources.set_enabled(stranger, source.source_id, source.version, False)
    assert ingress.source_management.connections(stranger) == []
    assert ingress.source_management.list(stranger, None, 50, 0) == []
    with pytest.raises(Forbidden):
        ingress.source_management.get(stranger, source.source_id, source.version)
    with pytest.raises(Forbidden):
        ingress.source_management.register(
            stranger,
            "another",
            "v1",
            {
                k: body[k]
                for k in ("connection_ref", "table", "delta_version", "projection", "predicates")
            },
            source.limits,
            source.allowed_actor_ids,
        )
    from src.domain.ml import NotFound

    with pytest.raises(NotFound):
        ingress.source_management.get(replace(owner, tenant_id="different-tenant"), "trace", "v1")


def test_disabled_registration_replay_does_not_reenable(runtime):
    ingress, owner, _, _, _ = runtime
    source, _ = register(runtime)
    ingress.source_management.set_enabled(owner, "trace", "v1", False)
    replay, enabled = register(runtime)
    assert replay == source and not enabled


@pytest.mark.asyncio
async def test_tampered_persisted_configuration_is_rejected(runtime, components):
    from sqlalchemy import update

    from src.infrastructure.ingestion.persistence.schema import source_definitions

    ingress, owner, _, _, _ = runtime
    source, _ = register(runtime)
    altered = source.to_dict()
    altered["configuration_json"] = source.configuration_json.replace(
        '"delta_version":128', '"delta_version":129'
    )
    with ingress.database.transaction() as connection:
        connection.execute(
            update(source_definitions)
            .where(
                source_definitions.c.tenant_id == owner.tenant_id,
                source_definitions.c.source_id == "trace",
            )
            .values(definition_json=canonical_json(altered))
        )
    with pytest.raises(SourceRejected):
        ingress.sources.resolve(owner, "trace", "v1")
    with pytest.raises(SourceRejected):
        ingress.source_management.get(owner, "trace", "v1")

    for source_id in (None, "trace"):
        with pytest.raises(SourceRejected, match="Source integrity verification failed"):
            ingress.source_management.list(owner, source_id, limit=10, offset=0)

    app = create_app(
        services=components.services,
        identity=Identity(owner),
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"Authorization": "Bearer owner"},
    ) as client:
        for path in ("/sources", "/sources/trace/versions"):
            response = await client.get("/api/v1/ingestion" + path)
            assert response.status_code == 400 and response.json()["code"] == "SOURCE_REJECTED"


@pytest.mark.parametrize("origin", ["repository", "approval"])
def test_unexpected_listing_errors_propagate(runtime, monkeypatch, origin):
    ingress, owner, _, _, _ = runtime
    register(runtime)
    service = ingress.source_management

    def unexpected(*args, **kwargs):
        raise RuntimeError("Unexpected listing failure")

    if origin == "repository":
        monkeypatch.setattr(service.repository, "list_metadata", unexpected)
    else:
        monkeypatch.setattr(service.approval, "authorize", unexpected)
    with pytest.raises(RuntimeError, match="Unexpected listing failure"):
        service.list(owner, None, limit=10, offset=0)
