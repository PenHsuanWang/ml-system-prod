"""Real HTTP, SQL and operator enrollment around isolated acquisition boundaries."""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import httpx
import pytest
from sqlalchemy import select, update

from bootstrap.ingestion_wiring import IngestionSettings, build_ingestion
from bootstrap.ml_api import create_app
from src.domain.ingestion.errors import SourceRejected
from src.domain.ingestion.models import AdapterDescriptor, ExtractionLimits, IngestionRequest
from src.domain.ml import Actor, Conflict, Forbidden, canonical_json
from src.infrastructure.ingestion.adapters.oracle import contract as oracle
from src.infrastructure.ingestion.adapters.s3 import contract as s3
from src.infrastructure.ingestion.persistence.schema import source_definitions
from src.infrastructure.ingestion.persistence.source_catalog import SQLSourceCatalog
from src.infrastructure.persistence.ml_database import audit
from tests.ml.ingestion.multi_source_fixture import (
    allow_synthetic_clients_without_sdk,
    exact_enrollment,
    replace_grants,
    write_private_json,
)
from tests.ml.test_api import Identity

PAYLOAD = b'{"id":1}\n'
PROVIDERS = {"oracle": "oracle-sql", "s3": "s3-object"}
PATH = "/api/v1/ingestion"


@pytest.fixture
def enrolled(tmp_path, actor, monkeypatch):
    from hashlib import sha256

    allow_synthetic_clients_without_sdk(monkeypatch)
    manager = Actor(actor.tenant_id, "source-admin", frozenset({"ml:source:manage"}))
    reader = Actor(actor.tenant_id, "data-reader", frozenset({"ml:ingest", "ml:ingestion:read"}))
    oracle_conn = oracle.ConnectionConfig(
        "warehouse",
        "private-oracle.example.org",
        2484,
        "APP",
        "READER",
        tmp_path / "secret-oracle",
    )
    s3_conn = s3.ConnectionConfig(
        "warehouse",
        "https://private-objects.example.org",
        "us-east-1",
        "path",
        "reader",
        tmp_path / "id-s3",
        tmp_path / "secret-s3",
    )
    templates = {
        "oracle": oracle.Template(
            "exact",
            "warehouse",
            "APP",
            "PRIVATE_ROWS",
            (oracle.Column("ID", "id", "integer"),),
            ("ID",),
            12345,
        ),
        "s3": s3.Template(
            "exact",
            "warehouse",
            "private-bucket",
            "private/object",
            "content",
            expected_sha256=sha256(PAYLOAD).hexdigest(),
        ),
    }
    definitions = {
        name: (connection, templates[name])
        for name, connection in (("oracle", oracle_conn), ("s3", s3_conn))
    }
    enrollments = {
        name: exact_enrollment(
            tmp_path,
            PROVIDERS[name],
            connection,
            template,
            actor.tenant_id,
            manager.actor_id,
            reader.actor_id,
        )
        for name, (connection, template) in definitions.items()
    }
    return manager, reader, definitions, enrollments


def build(components, tmp_path, **kwargs):
    settings = IngestionSettings(
        database_url=components.settings.database_url,
        raw_root=tmp_path / "raw",
        **kwargs,
    )
    return build_ingestion(settings, database=components.database)


def register(ingress, manager, reader, provider, *, version="v1", **changes):
    args = {
        "source_id": provider,
        "version": version,
        "configuration": {"connection_ref": "warehouse", "template_ref": "exact"},
        "limits": ExtractionLimits(),
        "allowed_actor_ids": (reader.actor_id,),
        "adapter_type": PROVIDERS[provider],
    }
    return ingress.source_management.register(manager, **(args | changes))


@pytest.mark.parametrize(
    "providers",
    [
        (),
        ("databricks",),
        ("oracle",),
        ("s3",),
        ("databricks", "oracle"),
        ("databricks", "s3"),
        ("oracle", "s3"),
        ("databricks", "oracle", "s3"),
    ],
)
def test_provider_compositions(components, tmp_path, enrolled, providers):
    manager, reader, definitions, enrollments = enrolled
    enabled = {key: item[0] for key, item in enrollments.items() if key in providers}
    if "databricks" in providers:
        connections = tmp_path / "databricks.json"
        policy = tmp_path / "databricks-policy.json"
        table = {
            "connection_ref": "warehouse",
            "table": ["synthetic", "schema", "events"],
            "delta_version": 11,
            "projection": [{"name": "reading", "type": "integer"}],
            "predicates": [],
        }
        write_private_json(
            connections,
            {
                "warehouse": {
                    "server_hostname": "dbc-synthetic.cloud.databricks.com",
                    "http_path": "/sql/1.0/warehouses/abcd",
                    "access_token_env": "TEST_BOGUS",
                },
            },
        )
        write_private_json(
            policy,
            {
                "contract": "databricks-access-v1",
                "grants": [
                    {
                        "tenant_id": manager.tenant_id,
                        "manager_ids": [manager.actor_id],
                        "actor_ids": [reader.actor_id],
                        "template": table,
                        "limits": ExtractionLimits().to_dict(),
                    }
                ],
            },
        )
        enabled.update(
            databricks_enabled=True,
            databricks_connections_file=connections,
            databricks_policy_file=policy,
        )
    ingress = build(components, tmp_path, **enabled)
    assert ingress.registry.resolve("file", "1")
    assert (ingress.source_management is not None) == bool(providers)
    if not providers:
        return
    sources = []
    for kind in ("oracle", "s3"):
        adapter_type = PROVIDERS[kind]
        if kind not in providers:
            with pytest.raises(Forbidden):
                register(ingress, manager, reader, kind)
            continue
        assert ingress.source_management.connections(manager, adapter_type=adapter_type) == [
            "warehouse"
        ]
        source, _ = register(ingress, manager, reader, kind)
        assert json.loads(source.configuration_json)["template_digest"] == definitions[kind][
            1
        ].digest(definitions[kind][0])
        assert ingress.sources.resolve(reader, source.source_id, "v1") == source
        sources.append(source)
    if "databricks" in providers:
        assert ingress.source_management.connections(manager) == ["warehouse"]
        source, _ = ingress.source_management.register(
            manager, "db", "v1", table, ExtractionLimits(), (reader.actor_id,)
        )
        assert source.adapter_type == "databricks-sql"
        sources.append(source)
    else:
        assert ingress.source_management.connections(manager) == []
    assert len({source.configuration_digest for source in sources}) == len(providers)


@pytest.mark.parametrize("kind", ["oracle", "s3"])
def test_single_grant_tenant_scope_and_replay(components, tmp_path, enrolled, kind):
    manager, reader, _, enrollments = enrolled
    enrollment, grant = enrollments[kind]
    ingress = build(components, tmp_path, **{kind: enrollment})
    for denied in (
        replace(manager, permissions=frozenset()),
        replace(manager, actor_id="ungranted"),
        replace(manager, tenant_id="outsider"),
    ):
        with pytest.raises(Forbidden):
            register(ingress, denied, reader, kind)
    for changes in (
        {"configuration": {"connection_ref": "unknown", "template_ref": "exact"}},
        {"configuration": {"connection_ref": "warehouse", "template_ref": "unknown"}},
        {
            "configuration": {
                "connection_ref": "warehouse",
                "template_ref": "exact",
                "sql": "injected",
            }
        },
        {"allowed_actor_ids": ()},
        {"allowed_actor_ids": (reader.actor_id, "extra")},
        {"limits": ExtractionLimits(max_records=100001)},
    ):
        with pytest.raises(Forbidden):
            register(ingress, manager, reader, kind, **changes)
    replace_grants(
        enrollment,
        {**grant, "actor_ids": ["unrelated"]},
        {**grant, "manager_ids": ["other-manager"]},
        {**grant, "limits": ExtractionLimits(max_bytes=123).to_dict()},
    )
    with pytest.raises(Forbidden):
        register(ingress, manager, reader, kind)
    replace_grants(enrollment, grant)
    with ThreadPoolExecutor(max_workers=4) as pool:
        same = list(pool.map(lambda _: register(ingress, manager, reader, kind)[0], range(8)))
    assert all(source == same[0] for source in same)

    def competing(records):
        try:
            return register(
                ingress,
                manager,
                reader,
                kind,
                version="v2",
                limits=ExtractionLimits(max_records=records),
            )[0]
        except Conflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(competing, (10, 20)))
    assert sum(result is not None for result in results) == 1
    wrong = replace(reader, actor_id="ungranted")
    with pytest.raises(SourceRejected):
        ingress.sources.resolve(wrong, kind, "v1")
    ingress.source_management.set_enabled(manager, kind, "v1", False)
    assert register(ingress, manager, reader, kind) == (same[0], False)
    with pytest.raises(Conflict):
        register(ingress, manager, reader, kind, limits=ExtractionLimits(max_records=1))
    with ingress.database.transaction() as sql:
        actions = sql.scalars(
            select(audit.c.action).where(audit.c.action.like("ingestion.source.%"))
        ).all()
    assert sorted(actions) == [
        "ingestion.source.disable",
        "ingestion.source.register",
        "ingestion.source.register",
    ]


@pytest.mark.parametrize(
    "fault",
    [
        "missing",
        "duplicate",
        "wrong-provider",
        "wrong-version",
        "bad-limits",
        "permissions",
        "unknown-connection",
    ],
)
def test_bad_enrollment_and_policy_fail_closed(components, tmp_path, enrolled, fault):
    _, _, _, enrollments = enrolled
    enrollment, grant = enrollments["oracle"]
    if fault == "missing":
        enrollment.policy_file.unlink()
    elif fault == "duplicate":
        enrollment.policy_file.write_text(
            '{"contract":"bad","contract":"exact-source-access-v1","grants":[]}'
        )
    elif fault == "permissions":
        enrollment.policy_file.chmod(0o644)
    elif fault == "unknown-connection":
        config = json.loads(enrollment.enrollment_file.read_text())
        config["templates"]["exact"]["connection_ref"] = "unapproved"
        write_private_json(enrollment.enrollment_file, config)
    else:
        field, value = {
            "wrong-provider": ("adapter_type", "s3-object"),
            "wrong-version": ("adapter_version", "2"),
            "bad-limits": ("limits", {"max_records": True}),
        }[fault]
        replace_grants(enrollment, {**grant, field: value})
    with pytest.raises((Forbidden, ValueError)):
        build(components, tmp_path, oracle=enrollment)


@pytest.mark.parametrize(
    "kind,revision",
    [("oracle", "username"), ("oracle", "scn"), ("s3", "endpoint_url"), ("s3", "expected_sha256")],
)
def test_identity_drift_and_secret_rotation(components, tmp_path, enrolled, kind, revision):
    manager, reader, definitions, enrollments = enrolled
    enrollment, _ = enrollments[kind]
    connection, template = definitions[kind]
    ingress = build(components, tmp_path, **{kind: enrollment})
    source, _ = register(ingress, manager, reader, kind)
    path_key = "password_file" if kind == "oracle" else "secret_access_key_file"
    rotated = replace(connection, **{path_key: tmp_path / "rotated-credential"})
    args = (manager.tenant_id, manager.actor_id, reader.actor_id)
    rotated_enrollment, _ = exact_enrollment(tmp_path, PROVIDERS[kind], rotated, template, *args)
    restarted = build(components, tmp_path, **{kind: rotated_enrollment})
    assert restarted.sources.resolve(reader, kind, "v1") == source
    assert register(restarted, manager, reader, kind) == (source, True)
    value = {
        "username": "NEWREADER",
        "scn": 12346,
        "endpoint_url": "https://moved.example.org",
        "expected_sha256": "f" * 64,
    }[revision]
    if revision in ("username", "endpoint_url"):
        rotated = replace(rotated, **{revision: value})
    else:
        template = replace(template, **{revision: value})
    changed, _ = exact_enrollment(tmp_path, PROVIDERS[kind], rotated, template, *args)
    worker = build(components, tmp_path, **{kind: changed})
    with pytest.raises(SourceRejected):
        worker.sources.resolve(reader, kind, "v1")
    with pytest.raises(Conflict):
        register(worker, manager, reader, kind)
    assert (
        register(worker, manager, reader, kind, version="v2")[0].configuration_digest
        != source.configuration_digest
    )


@pytest.fixture
def stale_source_page(components, tmp_path, enrolled, kind, replacement):
    original_manager, reader, definitions, enrollments = enrolled
    old_enrollment, _ = enrollments[kind]
    original = build(components, tmp_path, **{kind: old_enrollment})
    stale, _ = register(original, original_manager, reader, kind)
    queued = original.service.submit(reader, "before-change", IngestionRequest(kind, "v1"))
    assert queued.state == "QUEUED"
    original.close()

    connection, template = definitions[kind]
    if replacement == "removed":
        template = replace(template, reference="new-exact")
    elif kind == "oracle":
        template = replace(template, scn=12346)
    else:
        template = replace(template, expected_sha256="b" * 64)

    # The new manager belongs to the same tenant and has only the replacement grant.
    manager = replace(original_manager, actor_id="replacement-admin")
    new_enrollment, grant = exact_enrollment(
        tmp_path,
        PROVIDERS[kind],
        connection,
        template,
        manager.tenant_id,
        manager.actor_id,
        reader.actor_id,
    )
    stale_digest = json.loads(stale.configuration_json)["template_digest"]
    assert grant["template_digest"] != stale_digest

    current = build(components, tmp_path, **{kind: new_enrollment})
    configuration = {"connection_ref": connection.reference, "template_ref": template.reference}
    valid, enabled = register(
        current, manager, reader, kind, version="v2", configuration=configuration
    )
    assert enabled
    unrelated, _ = register(
        current,
        manager,
        reader,
        kind,
        source_id="z-other",
        configuration=configuration,
    )
    assert current.source_management.set_enabled(manager, "z-other", "v1", False) == (
        unrelated,
        False,
    )
    return current, manager, reader, queued, valid, unrelated


@pytest.mark.parametrize("kind", ["oracle", "s3"])
@pytest.mark.parametrize("replacement", ["changed", "removed"])
@pytest.mark.parametrize("family", [True, False], ids=["versions", "collection"])
def test_list_filters_stale_source_versions(stale_source_page, kind, family):
    current, manager, _, _, valid, unrelated = stale_source_page
    management = current.source_management
    source_id = kind if family else None
    expected = [(valid, True)] if family else [(valid, True), (unrelated, False)]
    assert management.list(manager, source_id, limit=10, offset=0) == expected
    assert management.list(manager, source_id, limit=1, offset=0) == []
    assert management.list(manager, source_id, limit=1, offset=1) == [(valid, True)]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["oracle", "s3"])
@pytest.mark.parametrize("replacement", ["changed", "removed"])
@pytest.mark.parametrize("family", [True, False], ids=["versions", "collection"])
async def test_http_lists_filter_stale_source_versions(components, stale_source_page, kind, family):
    current, manager, _, _, valid, unrelated = stale_source_page
    app = create_app(
        services=components.services,
        identity=Identity(manager),
        ingestion_service=current.service,
        source_management=current.source_management,
    )
    path = PATH + (f"/sources/{kind}/versions" if family else "/sources")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"Authorization": "Bearer owner"},
    ) as http:
        page = await http.get(path, params={"limit": 10, "offset": 0})
        assert page.status_code == 200, page.json()
        expected = [(kind, "v2", valid.configuration_digest, True)]
        if not family:
            expected.append(("z-other", "v1", unrelated.configuration_digest, False))
        assert [
            (item["source_id"], item["version"], item["configuration_digest"], item["enabled"])
            for item in page.json()["items"]
        ] == expected
        assert page.json()["next_offset"] == 10

        stale_only = await http.get(path, params={"limit": 1, "offset": 0})
        assert stale_only.status_code == 200
        assert stale_only.json() == {"items": [], "limit": 1, "offset": 0, "next_offset": 1}
        following = await http.get(path, params={"limit": 1, "offset": 1})
        assert following.status_code == 200
        assert [row["version"] for row in following.json()["items"]] == ["v2"]
        assert following.json()["next_offset"] == 2

        direct = await http.get(PATH + f"/sources/{kind}/versions/v1")
        assert direct.status_code == 400 and direct.json()["code"] == "SOURCE_REJECTED"


@pytest.mark.parametrize("kind", ["oracle", "s3"])
@pytest.mark.parametrize("replacement", ["changed", "removed"])
def test_stale_source_remains_rejected_outside_listing(stale_source_page, kind, monkeypatch):
    current, manager, reader, queued, _, _ = stale_source_page

    def unexpected_acquisition(*_args, **_kwargs):
        pytest.fail("Stale source reached acquisition")

    adapter = current.registry.resolve(PROVIDERS[kind], "1")
    monkeypatch.setattr(adapter, "acquire", unexpected_acquisition)
    with pytest.raises(SourceRejected):
        current.source_management.get(manager, kind, "v1")
    with pytest.raises(SourceRejected):
        current.source_management.set_enabled(manager, kind, "v1", False)
    with pytest.raises(SourceRejected):
        current.service.submit(reader, "after-change", IngestionRequest(kind, "v1"))

    completed = current.supervisor().run_once(job_id=queued.job_id)
    assert completed.state == "FAILED" and completed.error_code == "SOURCE_REJECTED"
    assert not list((current.store.root / "published").iterdir())


@pytest.mark.asyncio
async def test_provider_http_shapes_redaction_and_tenant_visibility(
    components, tmp_path, enrolled, monkeypatch
):
    manager, reader, _, enrollments = enrolled
    from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
    from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter

    def unexpected(*args, **kwargs):
        pytest.fail("Source management attempted acquisition")

    monkeypatch.setattr(OracleSQLBatchAdapter, "acquire", unexpected)
    monkeypatch.setattr(S3ObjectBatchAdapter, "acquire", unexpected)
    ingress = build(components, tmp_path, **{kind: item[0] for kind, item in enrollments.items()})

    class Identity:
        async def resolve(self, token):
            if token == "other":
                return replace(manager, tenant_id="unrelated")
            return reader if token == "readonly" else manager

    app = create_app(
        services=components.services,
        identity=Identity(),
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )
    contract = app.openapi()
    paths = contract["paths"]
    parameters = paths[PATH + "/connections"]["get"]["parameters"]
    provider = next(item for item in parameters if item["name"] == "adapter_type")
    assert provider["schema"]["default"] == "databricks-sql"
    for path, names in (
        (
            "/sources",
            {"SourceRegisterRequest", "OracleSourceRegisterRequest", "S3SourceRegisterRequest"},
        ),
        (
            "/sources/{source_id}/versions",
            {"SourceVersionRequest", "OracleSourceVersionRequest", "S3SourceVersionRequest"},
        ),
    ):
        alternatives = paths[PATH + path]["post"]["requestBody"]["content"]["application/json"][
            "schema"
        ]
        assert {item["$ref"].rsplit("/", 1)[1] for item in alternatives["anyOf"]} == names
    headers = {"Authorization": "Bearer owner"}
    foreign = {"Authorization": "Bearer other"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test", headers=headers
    ) as http:
        assert (await http.get(PATH + "/connections")).json() == []
        assert (await http.get(PATH + "/connections?adapter_type=unknown")).status_code == 422
        for kind, adapter_type in PROVIDERS.items():
            query = PATH + "/connections?adapter_type=" + adapter_type
            assert (await http.get(query)).json() == [{"connection_ref": "warehouse"}]
            assert (await http.get(query, headers=foreign)).json() == []
            body = {
                "source_id": kind,
                "version": "v1",
                "adapter_type": adapter_type,
                "connection_ref": "warehouse",
                "template_ref": "exact",
                "allowed_actor_ids": [reader.actor_id],
            }
            response = await http.post(PATH + "/sources", json=body)
            assert response.status_code == 201, response.text
            assert response.json()["external_qualification"] == "not_verified"
            assert set(response.json()["configuration"]) == {
                "template_ref",
                "template_digest",
                "serialization_version",
            }
            assert all(
                marker not in response.text
                for marker in ("private-", "PRIVATE_ROWS", "secret-", "endpoint", "hostname")
            )
            assert (
                await http.post(PATH + "/sources", json=body, headers=foreign)
            ).status_code == 403
            assert (
                await http.post(
                    PATH + "/sources", json=body, headers={"Authorization": "Bearer readonly"}
                )
            ).status_code == 403
            assert (
                await http.get(PATH + f"/sources/{kind}/versions/v1", headers=foreign)
            ).status_code == 404
            for key in (
                "sql",
                "table",
                "bucket",
                "key",
                "secret_access_key",
                "password",
                "adapter_version",
                "template_digest",
            ):
                invalid = await http.post(
                    PATH + "/sources", json={**body, key: "SYNTHETIC_DO_NOT_ECHO"}
                )
                assert invalid.status_code == 422 and "SYNTHETIC_DO_NOT_ECHO" not in invalid.text
            second = {key: value for key, value in body.items() if key != "source_id"}
            assert (
                await http.post(
                    PATH + f"/sources/{kind}/versions", json={**second, "version": "v2"}
                )
            ).status_code == 201
        page = (await http.get(PATH + "/sources?limit=2&offset=2")).json()
        assert page["next_offset"] == 4 and [item["source_id"] for item in page["items"]] == [
            "s3",
            "s3",
        ]
        replace_grants(enrollments["s3"][0])
        body = {
            "source_id": "substitute",
            "version": "v1",
            "adapter_type": "s3-object",
            "connection_ref": "warehouse",
            "template_ref": "exact",
            "allowed_actor_ids": [reader.actor_id],
        }
        assert (await http.post(PATH + "/sources", json=body)).status_code == 403


@pytest.mark.parametrize("kind", ["oracle", "s3"])
def test_sql_and_cli_cannot_register_without_provider_approval(
    components, tmp_path, enrolled, kind, monkeypatch
):
    manager, reader, _, enrollments = enrolled
    enrollment, grant = enrollments[kind]
    ingress = build(components, tmp_path, **{kind: enrollment})
    source, _ = register(ingress, manager, reader, kind)
    adapter = ingress.registry.resolve(PROVIDERS[kind], "1")
    acquisition_only = build_ingestion(
        IngestionSettings(raw_root=tmp_path / "raw-other"),
        database=components.database,
        additional_registrations=(
            (AdapterDescriptor(PROVIDERS[kind], "1"), adapter, adapter.validate_source),
        ),
    )
    with pytest.raises(Forbidden):
        acquisition_only.sources.register(manager, source)
    with pytest.raises(Forbidden):
        acquisition_only.sources.resolve(reader, kind, "v1")
    with pytest.raises(SourceRejected):
        SQLSourceCatalog(components.database).register(manager, source)
    job = ingress.service.submit(reader, "wrong-worker", IngestionRequest(kind, "v1"))
    completed = acquisition_only.supervisor().run_once(job_id=job.job_id)
    assert completed.state == "FAILED" and completed.error_code == "FORBIDDEN"
    assert not list((acquisition_only.store.root / "published").iterdir())

    monkeypatch.setattr("bootstrap.ingestion_cli.build_ingestion", lambda _: ingress)
    path = tmp_path / "source.json"
    args = [
        "ingestion",
        "register-source",
        "--definition-path",
        str(path),
        "--tenant-id",
        source.tenant_id,
    ]
    monkeypatch.setattr(sys, "argv", args)
    from bootstrap.ingestion_cli import _main

    different = replace(source, source_id="cli")
    write_private_json(path, different.to_dict())
    with pytest.raises(Forbidden):
        _main()
    replace_grants(enrollment, {**grant, "manager_ids": ["ingestion-operator"]})
    _main()
    assert ingress.sources.resolve(reader, "cli", "v1") == different
    forged = replace(
        different,
        configuration_json=canonical_json(
            {
                **json.loads(different.configuration_json),
                "template_digest": "f" * 64,
            }
        ),
    )
    write_private_json(path, forged.to_dict())
    with pytest.raises(SourceRejected):
        _main()

    substituted = replace(different, source_id="substitution")
    with ingress.database.transaction() as sql:
        sql.execute(
            update(source_definitions)
            .where(source_definitions.c.source_id == "cli")
            .values(
                definition_json=canonical_json(substituted.to_dict()),
                configuration_digest=substituted.configuration_digest,
            )
        )
    with pytest.raises(SourceRejected):
        ingress.sources.resolve(reader, "cli", "v1")


def test_optional_sdk_availability(components, tmp_path, enrolled, monkeypatch):
    _, _, _, enrollments = enrolled
    monkeypatch.setattr("bootstrap.ingestion_wiring.find_spec", lambda name: None)
    assert build(components, tmp_path).registry.resolve("file", "1")
    for kind, (config, _) in enrollments.items():
        with pytest.raises(ValueError, match="requires the optional"):
            build(components, tmp_path, **{kind: config})


@pytest.mark.parametrize("kind", ["oracle", "s3"])
@pytest.mark.parametrize("outcome", ["published", "revoked", "disabled", "drift"])
def test_worker_process_revalidates_after_admission(components, tmp_path, enrolled, kind, outcome):
    manager, reader, definitions, enrollments = enrolled
    enrollment, grant = enrollments[kind]
    ingress = build(components, tmp_path, **{kind: enrollment})
    source, _ = register(ingress, manager, reader, kind)
    job = ingress.service.submit(reader, "workflow", IngestionRequest(kind, "v1"))
    assert job.state == "QUEUED" and job.source_digest == source.configuration_digest
    if outcome == "revoked":
        replace_grants(enrollment)
        with pytest.raises(Forbidden):
            ingress.sources.resolve(reader, kind, "v1")
    if outcome == "disabled":
        ingress.sources.set_enabled(manager, kind, "v1", False)

    if outcome == "drift":
        connection, template = definitions[kind]
        changes = {"scn": 12346} if kind == "oracle" else {"expected_sha256": "a" * 64}
        enrollment, _ = exact_enrollment(
            tmp_path,
            PROVIDERS[kind],
            connection,
            replace(template, **changes),
            manager.tenant_id,
            manager.actor_id,
            reader.actor_id,
        )

    trace = tmp_path / "executed"
    env = {
        **os.environ,
        "ML_DATABASE_URL": components.settings.database_url,
        "ML_RAW_SNAPSHOT_ROOT": str(ingress.store.root),
        "ML_DATABRICKS_ENABLED": "false",
        "ML_ORACLE_ENABLED": "false",
        "ML_S3_ENABLED": "false",
        "FIXTURE_EXACT_TRACE": str(trace),
    }
    prefix = "ML_" + kind.upper()
    env.update(
        {
            prefix + "_ENABLED": "true",
            prefix + "_ENROLLMENT_FILE": str(enrollment.enrollment_file),
            prefix + "_POLICY_FILE": str(enrollment.policy_file),
        }
    )
    worker = subprocess.run(
        [
            sys.executable,
            "-m",
            "tests.ml.ingestion.runtime_source_fixture",
            "exact-worker",
            job.job_id,
        ],
        env=env,
        capture_output=True,
        timeout=15,
        check=False,
    )
    assert worker.returncode == 0
    completed = ingress.jobs.get(job.job_id)
    if outcome == "published":
        assert trace.read_text() == kind and completed.state == "PUBLISHED"
        assert (
            ingress.service.result(reader, job.job_id).source_configuration_digest
            == source.configuration_digest
        )
    else:
        assert not trace.exists() and completed.state == "FAILED"
        assert completed.error_code == ("FORBIDDEN" if outcome == "revoked" else "SOURCE_REJECTED")
        assert not list((ingress.store.root / "published").iterdir())
        if outcome == "revoked":
            replace_grants(enrollment, grant)
            assert ingress.sources.resolve(reader, kind, "v1") == source


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["oracle", "s3"])
async def test_approved_template_discovery_reloads_independent_policy(
    components,
    tmp_path,
    enrolled,
    kind,
):
    manager, reader, _, enrollments = enrolled
    actor = replace(reader, permissions=frozenset({"ml:catalog:read"}))
    enrollment, grant = enrollments[kind]
    ingress = build(components, tmp_path, **{kind: enrollment})

    class Identities:
        async def resolve(self, token):
            if token == "manager":
                return manager
            if token == "observer":
                return actor
            return replace(manager, tenant_id="foreign")

    app = create_app(
        services=components.services,
        identity=Identities(),
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )
    params = {"adapter_type": PROVIDERS[kind], "connection_ref": "warehouse"}
    body = {
        "source_id": kind,
        "version": "v1",
        **params,
        "template_ref": "exact",
        "allowed_actor_ids": [reader.actor_id],
    }
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app),
        base_url="http://test",
        headers={"Authorization": "Bearer manager"},
    ) as client:
        response = await client.get(PATH + "/templates", params=params)
        assert response.status_code == 200
        assert response.json() == [
            {
                **params,
                "template_ref": "exact",
                "template_digest": grant["template_digest"],
                "external_qualification": "not_verified",
            }
        ]
        assert (
            await client.get(PATH + "/templates", params={**params, "connection_ref": "ungranted"})
        ).json() == []
        assert (
            await client.get(
                PATH + "/templates", params=params, headers={"Authorization": "Bearer other"}
            )
        ).json() == []
        observer = {"Authorization": "Bearer observer"}
        assert (
            await client.get(PATH + "/templates", params=params, headers=observer)
        ).status_code == 403
        assert (
            await client.post(PATH + "/sources", json=body, headers=observer)
        ).status_code == 403
        replace_grants(enrollment)
        assert (await client.get(PATH + "/templates", params=params)).json() == []
        assert (await client.post(PATH + "/sources", json=body)).status_code == 403
        replace_grants(enrollment, grant)
        assert (await client.post(PATH + "/sources", json=body)).status_code == 201


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["oracle", "s3"])
@pytest.mark.parametrize("new_version", [False, True], ids=["registration", "version"])
async def test_reviewed_template_precondition_rejects_replacement(
    components, tmp_path, enrolled, kind, new_version
):
    manager, reader, definitions, enrollments = enrolled
    old_enrollment, old_grant = enrollments[kind]
    old = build(components, tmp_path, **{kind: old_enrollment})
    provider = PROVIDERS[kind]
    family = "reviewed-source"

    def app(ingress):
        return httpx.ASGITransport(
            create_app(
                services=components.services,
                identity=Identity(manager),
                source_management=ingress.source_management,
            )
        )

    async with httpx.AsyncClient(
        transport=app(old), base_url="http://test", headers={"Authorization": "Bearer owner"}
    ) as browser:
        listed = await browser.get(
            PATH + "/templates", params={"adapter_type": provider, "connection_ref": "warehouse"}
        )
        assert listed.status_code == 200
        reviewed = listed.json()[0]
        assert reviewed["template_digest"] == old_grant["template_digest"]
        if new_version:
            register(old, manager, reader, kind, source_id=family)
    old.close()

    connection, template = definitions[kind]
    replacement = (
        replace(template, scn=12346)
        if kind == "oracle"
        else replace(template, expected_sha256="b" * 64)
    )
    enrollment, current_grant = exact_enrollment(
        tmp_path,
        provider,
        connection,
        replacement,
        manager.tenant_id,
        manager.actor_id,
        reader.actor_id,
    )
    assert current_grant["template_digest"] != reviewed["template_digest"]
    current = build(components, tmp_path, **{kind: enrollment})
    version = "v2" if new_version else "v1"
    path = f"{PATH}/sources/{family}/versions" if new_version else f"{PATH}/sources"
    body = {
        "adapter_type": provider,
        "version": version,
        "connection_ref": reviewed["connection_ref"],
        "template_ref": reviewed["template_ref"],
        "allowed_actor_ids": [reader.actor_id],
        **({} if new_version else {"source_id": family}),
    }
    exact_path = f"{PATH}/sources/{family}/versions/{version}"
    async with httpx.AsyncClient(
        transport=app(current), base_url="http://test", headers={"Authorization": "Bearer owner"}
    ) as browser:
        replay = {**body, "expected_template_digest": reviewed["template_digest"]}
        outcome = await browser.post(path, json=replay)
        assert outcome.status_code == 400
        assert outcome.json()["code"] == "SOURCE_CHANGED"
        assert "Reload templates" in outcome.json()["message"]
        assert (await browser.get(exact_path)).status_code == 404

        for malformed in ("A" * 64, "a" * 63, "a" * 64 + "\n", 123):
            rejected = await browser.post(
                path, json={**body, "expected_template_digest": malformed}
            )
            assert rejected.status_code == 422
        assert (await browser.get(exact_path)).status_code == 404

        revised = {**body, "expected_template_digest": current_grant["template_digest"]}
        replace_grants(enrollment)
        assert (await browser.post(path, json=revised)).status_code == 403
        assert (await browser.get(exact_path)).status_code == 404
        replace_grants(enrollment, current_grant)

        matching = await browser.post(path, json=revised)
        assert matching.status_code == 201
        definition = matching.json()
        assert definition["configuration"]["template_digest"] == current_grant["template_digest"]
        assert "expected_template_digest" not in definition["configuration"]
        assert (await browser.post(exact_path + "/disable")).status_code == 200
        for replay_body in (revised, body):
            equivalent = await browser.post(path, json=replay_body)
            assert equivalent.status_code == 201
            assert equivalent.json() == {**definition, "enabled": False}
