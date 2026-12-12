"""Pure and staged Oracle contracts plus the existing SQL workflow."""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import replace
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import pytest
from sqlalchemy import update

from bootstrap.ingestion_wiring import build_ingestion
from src.application.ingestion.ports import BatchSourceAdapter
from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    IngestionCancelled,
    SnapshotInvalid,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits, IngestionRequest
from src.domain.ml import Conflict, NotFound
from src.infrastructure.ingestion.adapters.databricks_sql import DatabricksSQLBatchAdapter
from src.infrastructure.ingestion.adapters.file_batch import FileBatchAdapter
from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
from src.infrastructure.ingestion.adapters.oracle.contract import (
    SERIALIZATION,
    Column,
    ConnectionConfig,
    Predicate,
    Template,
    build_query,
)
from src.infrastructure.ingestion.adapters.oracle.serialization import encode_row
from src.infrastructure.ingestion.persistence.schema import ingestion_jobs, raw_snapshots
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from src.infrastructure.mlflow.transport import MLflowTransport
from src.infrastructure.persistence.ml_database import datasets, jobs
from tests.ml.ingestion.multi_source_fixture import (
    allow_synthetic_clients_without_sdk,
    exact_enrollment,
)
from tests.ml.ingestion.test_file_adapter import Control, extraction
from tests.ml.ingestion.test_service import count_rows, ingress_environment

ROWS = [(1, "量測"), (2, None)]
EXPECTED = '{"id":1,"label":"量測"}\n{"id":2,"label":null}\n'.encode()


class FakeClient:
    def __init__(self, rows=ROWS) -> None:
        self.rows = rows
        self.requests = []
        self.closed = 0

    def stream(self, config, template, limits, control, deadline):
        self.requests.append((config.reference, template.scn))
        try:
            for row in self.rows:
                control.check()
                yield encode_row(template, row, limits.max_line_bytes)
        finally:
            self.closed += 1


def config_for(template, connection):
    return dict(
        template_ref=template.reference,
        template_digest=template.digest(connection),
        serialization_version=SERIALIZATION,
    )


@pytest.fixture
def approved(tmp_path):
    connection = ConnectionConfig(
        "reader", "oracle.example.invalid", 2484, "TESTPDB", "READER", tmp_path / "secret"
    )
    template = Template(
        "measurements",
        "reader",
        "APPROVED",
        "MEASUREMENTS",
        (Column("ID", "id", "integer"), Column("LABEL", "label", "text")),
        ("ID",),
        12345,
    )
    return connection, template


@pytest.fixture
def oracle(approved, tmp_path):
    connection, template = approved
    store = LocalRawSnapshotStore(tmp_path / "raw")
    client = FakeClient()
    adapter: BatchSourceAdapter = OracleSQLBatchAdapter((connection,), (template,), client, store)
    request = extraction(source_type="oracle-sql", config=config_for(template, connection))
    return adapter, client, request, store


@pytest.mark.parametrize(
    "case",
    ["valid", "unknown", "digest", "version", "password", "schema", "extra", "serialization"],
)
def test_pure_approved_source_validation(oracle, case):
    adapter, client, request, _ = oracle
    source = request.source
    if case == "valid":
        adapter.validate_source(source)
    else:
        config = json.loads(source.configuration_json)
        if case == "version":
            source = replace(source, adapter_version="2")
        elif case == "schema":
            source = replace(source, schema_version="other-v1")
        else:
            field, value = {
                "unknown": ("template_ref", "unknown"),
                "digest": ("template_digest", "0" * 64),
                "password": ("password", "synthetic-sentinel"),
                "extra": ("query", "unapproved"),
                "serialization": ("serialization_version", "other-v2"),
            }[case]
            config[field] = value
            source = replace(source, configuration_json=json.dumps(config))
        with pytest.raises(SourceRejected):
            adapter.validate_source(source)
    # No secret file exists and the client was not selected.
    assert client.requests == []


@pytest.mark.parametrize("case", ["missing", "duplicate-connection", "duplicate-template"])
def test_registry_inputs_fail_closed(approved, tmp_path, case):
    connection, template = approved
    connections = () if case == "missing" else (connection,)
    templates = (template,)
    if case == "duplicate-connection":
        connections = (connection, connection)
    elif case == "duplicate-template":
        templates = (template, template)
    with pytest.raises(SourceRejected):
        OracleSQLBatchAdapter(connections, templates, FakeClient(), LocalRawSnapshotStore(tmp_path))


@pytest.mark.parametrize("value", ["unquoted_lower", "A.B", 'A"B', "A B", "A\nB"])
def test_identifiers_cannot_change_query_structure(approved, value):
    _, template = approved
    for change in ({"owner": value}, {"table": value}, {"order_by": (value,)}):
        with pytest.raises(SourceRejected):
            replace(template, **change)
    with pytest.raises(SourceRejected):
        Column(value, "x", "integer")


@pytest.mark.parametrize(
    "change",
    [
        {"host": "https://oracle.example.invalid"},
        {"host": "oracle.example.invalid/x"},
        {"port": True},
        {"transport": "tcp"},
        {"password_file": Path("relative")},
        {"ca_file": Path("/approved/../elsewhere")},
        {"connect_timeout_seconds": float("nan")},
    ],
)
def test_connections_reject_nonapproved_transport_and_paths(approved, change):
    connection, _ = approved
    with pytest.raises(SourceRejected):
        replace(connection, **change)


def test_query_uses_limit_plus_one_pinned_revision_and_value_binds(approved):
    connection, template = approved
    value = "O'Reilly & 華"
    filtered = replace(template, predicates=(Predicate("LABEL", "eq", value),))
    statement, binds = build_query(filtered, 2)
    assert statement == (
        'SELECT "ID", "LABEL" FROM (SELECT "ID", "LABEL" FROM "APPROVED"."MEASUREMENTS" '
        'AS OF SCN :source_scn WHERE "LABEL" = :filter_0 ORDER BY "ID") '
        'WHERE ROWNUM <= :record_limit ORDER BY "ID"'
    )
    assert value not in statement and binds == dict(
        filter_0=value, source_scn=12345, record_limit=3
    )
    assert filtered.digest(connection) != template.digest(connection)
    assert template.digest(replace(connection, host="another.example.invalid")) != template.digest(
        connection
    )
    assert template.digest(replace(connection, username="OTHER")) != template.digest(connection)
    with pytest.raises(SourceRejected):
        replace(filtered, predicates=(Predicate("ID", "eq", "wrong-type"),))
    with pytest.raises(SourceRejected):
        replace(filtered, columns=filtered.columns + (Column("OTHER", "id", "integer"),))
    with pytest.raises(SourceRejected):
        replace(filtered, scn=True)


@pytest.fixture
def distinct_approvals(approved):
    primary, first = approved
    primary = replace(primary, username="SYNTHETIC_PRIMARY_READER")
    secondary = replace(
        primary,
        reference="secondary-reader",
        host="secondary.oracle.example.invalid",
        port=2485,
        service="OTHERPDB",
        username="SYNTHETIC_SECONDARY_READER",
        password_file=primary.password_file.with_name("secondary-secret"),
    )
    second = replace(
        first, reference="secondary-measurements", connection_ref=secondary.reference, scn=54321
    )
    for connection in (primary, secondary):
        connection.password_file.touch(mode=0o600)
        connection.password_file.write_text("synthetic-password-sentinel")
    return (primary, secondary), (first, second)


@pytest.mark.parametrize("reverse", [False, True], ids=["forward", "reverse"])
def test_each_template_uses_its_own_connection_and_snapshot_provenance(
    distinct_approvals, tmp_path, reverse
):
    connections, templates = distinct_approvals
    store = LocalRawSnapshotStore(tmp_path / "raw")
    selected = []

    class RecordingClient(FakeClient):
        def stream(self, config, template, limits, control, deadline):
            selected.append((config, template))
            yield from super().stream(config, template, limits, control, deadline)

    client = RecordingClient()
    adapter = OracleSQLBatchAdapter(
        tuple(reversed(connections)) if reverse else connections, templates, client, store
    )
    for index, (connection, template) in enumerate(zip(connections, templates, strict=True)):
        request = extraction(
            source_type="oracle-sql",
            config=config_for(template, connection),
            job=f"oracle-job-{index}",
            snapshot=f"oracle-snapshot-{index}",
        )
        request = replace(request, source=replace(request.source, source_id=f"oracle-{index}"))
        adapter.validate_source(request.source)
        staged = adapter.acquire(request, Control())
        assert selected[-1] == (connection, template)
        snapshot = store.publish(store.prepare(request, staged))
        assert store.verify(snapshot) == snapshot
        assert snapshot.source_id == request.source.source_id
        assert snapshot.source_version == request.source.version
        assert snapshot.source_configuration_digest == request.source.configuration_digest
        assert (
            snapshot.source_revision == f"oracle:scn:{template.scn}:{template.digest(connection)}"
        )
        manifest = Path(snapshot.snapshot_ref).read_text()
        public_evidence = request.source.configuration_json + manifest
        for private in (
            connection.username,
            connection.host,
            str(connection.password_file),
            "synthetic-password-sentinel",
        ):
            assert private not in public_evidence
        store.discard(staged)
    assert selected == list(zip(connections, templates, strict=True))


@pytest.mark.parametrize("reverse", [False, True], ids=["forward", "reverse"])
def test_wrong_connection_digest_is_rejected_before_external_io(
    distinct_approvals, tmp_path, reverse
):
    connections, templates = distinct_approvals
    ordered = tuple(reversed(connections)) if reverse else connections
    template = next(item for item in templates if item.connection_ref == ordered[0].reference)
    request = extraction(source_type="oracle-sql", config=config_for(template, ordered[1]))
    client = FakeClient()
    store = LocalRawSnapshotStore(tmp_path / "raw")
    adapter = OracleSQLBatchAdapter(ordered, templates, client, store)
    with pytest.raises(SourceRejected, match="template is unknown or has changed"):
        adapter.acquire(request, Control())
    assert not client.requests
    assert not list((store.root / ".staging").rglob("data.jsonl"))


def test_template_digest_excludes_password_rotation_and_file_relocation(approved):
    connection, template = approved
    secret = connection.password_file
    secret.touch(mode=0o600)
    secret.write_text("synthetic-original")
    before = template.digest(connection)
    secret.write_text("synthetic-rotated")
    assert template.digest(connection) == before
    moved = secret.rename(secret.with_name("relocated-secret"))
    assert template.digest(replace(connection, password_file=moved)) == before


def test_former_principal_digest_is_rejected_before_external_io(approved, tmp_path):
    connection, template = approved
    request = extraction(source_type="oracle-sql", config=config_for(template, connection))
    changed = replace(connection, username="SYNTHETIC_REPLACEMENT_READER")
    client = FakeClient()
    adapter = OracleSQLBatchAdapter(
        (changed,), (template,), client, LocalRawSnapshotStore(tmp_path)
    )
    with pytest.raises(SourceRejected, match="template is unknown or has changed"):
        adapter.acquire(request, Control())
    assert not client.requests


@pytest.mark.parametrize("field", ["tenant", "max_bytes", "max_records", "max_line_bytes", "time"])
def test_tenant_and_every_limit_are_checked_before_io(oracle, field):
    adapter, client, request, _ = oracle
    if field == "tenant":
        request = replace(request, execution=replace(request.execution, tenant_id="wrong"))
    elif field == "time":
        request = replace(request, limits=replace(request.limits, timeout_seconds=31))
    else:
        request = replace(
            request, limits=replace(request.limits, **{field: getattr(request.limits, field) + 1})
        )
    with pytest.raises(SourceRejected):
        adapter.acquire(request, Control())
    assert not client.requests


def test_invalid_limit_value_fails_in_existing_domain_contract():
    from src.domain.ingestion.errors import IngestionError

    with pytest.raises(IngestionError):
        ExtractionLimits(max_records=0)


@pytest.mark.parametrize("scn", [None, 12345])
def test_acquire_stages_exact_bytes_and_truthful_revision(approved, oracle, scn):
    connection, template = approved
    _, client, request, store = oracle
    template = replace(template, scn=scn)
    request = replace(
        request,
        source=replace(
            request.source, configuration_json=json.dumps(config_for(template, connection))
        ),
    )
    adapter = OracleSQLBatchAdapter((connection,), (template,), client, store)
    staged = adapter.acquire(request, Control())
    assert (Path(staged.staging_ref) / "data.jsonl").read_bytes() == EXPECTED
    assert staged.content_digest == hashlib.sha256(EXPECTED).hexdigest()
    assert staged.record_count == 2 and staged.size_bytes == len(EXPECTED)
    template_digest = template.digest(connection)
    if scn is None:
        assert staged.source_revision == f"oracle:current:{template_digest}:{staged.content_digest}"
        assert "AS OF SCN" not in build_query(template, 2)[0]
    else:
        assert staged.source_revision == f"oracle:scn:{scn}:{template_digest}"
    assert client.requests == [("reader", scn)] and client.closed == 1
    assert not any((store.root / "published").iterdir())
    store.discard(staged)


@pytest.mark.parametrize("error", [IngestionCancelled, Conflict, AcquisitionDeadline])
def test_late_control_failure_discards_and_preserves_error(approved, oracle, error):
    connection, template = approved
    _, client, request, store = oracle

    class LateControl:
        interrupted = False

        def check(self):
            if self.interrupted:
                raise error("synthetic control interruption")

    control = LateControl()

    class LateStager:
        def stage(self, extraction_request, chunks, checked_control):
            staged = store.stage(extraction_request, chunks, checked_control)
            control.interrupted = True
            return staged

        def discard(self, staged):
            store.discard(staged)
            raise OSError("synthetic cleanup failure")

    adapter = OracleSQLBatchAdapter((connection,), (template,), client, LateStager())
    with pytest.raises(error):
        adapter.acquire(request, control)
    assert not list((store.root / ".staging").rglob("data.jsonl"))
    assert not any((store.root / "published").iterdir())
    assert client.closed == 1


def test_empty_result_fails_existing_stager_contract(oracle):
    adapter, client, request, store = oracle
    client.rows = []
    with pytest.raises(SnapshotInvalid, match="Empty"):
        adapter.acquire(request, Control())
    assert client.closed == 1
    assert not list((store.root / ".staging").rglob("data.jsonl"))


@pytest.mark.parametrize(
    "kind,value,expected",
    [
        (
            "number",
            Decimal("1.1234567890123456789012345678901234567"),
            "1.1234567890123456789012345678901234567",
        ),
        ("integer", Decimal("12"), 12),
        ("float", 1.25, 1.25),
        ("date", date(2026, 1, 2), "2026-01-02"),
        ("date", datetime(2026, 1, 2, 3), "2026-01-02T03:00:00.000000"),
        ("timestamp", datetime(2026, 1, 2, 3), "2026-01-02T03:00:00.000000"),
        ("timestamp-tz", datetime(2026, 1, 2, 3, tzinfo=UTC), "2026-01-02T03:00:00.000000+00:00"),
    ],
)
def test_scalar_mapping_preserves_precision_and_temporal_meaning(approved, kind, value, expected):
    _, template = approved
    template = replace(template, columns=(Column("ID", "value", kind),))
    assert json.loads(encode_row(template, (value,), 1024)) == {"value": expected}


@pytest.mark.parametrize(
    "kind,value",
    [
        ("float", float("inf")),
        ("float", float("nan")),
        ("number", Decimal("NaN")),
        ("number", 1.2),
        ("text", b"bytes"),
        ("text", {"LOB": "unsupported"}),
        ("integer", True),
        ("timestamp-tz", datetime(2026, 1, 2)),
        ("timestamp", datetime(2026, 1, 2, tzinfo=UTC)),
    ],
)
def test_invalid_scalar_values_are_rejected(approved, kind, value):
    _, template = approved
    template = replace(template, columns=(Column("ID", "value", kind),))
    with pytest.raises(SourceRejected):
        encode_row(template, (value,), 1024)


def test_row_shape_and_utf8_line_limit_are_checked(approved):
    _, template = approved
    with pytest.raises(SourceRejected, match="projection"):
        encode_row(template, (1,), 1024)
    expected = encode_row(template, (1, "量測"), 1024)
    assert encode_row(template, (1, "量測"), len(expected)) == expected
    with pytest.raises(SourceRejected, match="line limit"):
        encode_row(template, (1, "量測"), len(expected) - 1)


@pytest.mark.parametrize("case", ["success", "invalid-row", "owner-replaced"])
def test_oracle_through_existing_sql_workflow(
    components, actor, tmp_path, approved, monkeypatch, case
):
    def unexpected(*args, **kwargs):
        pytest.fail("Oracle extraction invoked an unrelated dependency")

    monkeypatch.setattr(FileBatchAdapter, "acquire", unexpected)
    monkeypatch.setattr(DatabricksSQLBatchAdapter, "acquire", unexpected)
    monkeypatch.setattr(MLflowTransport, "call", unexpected)
    base, settings, operator, file_source, _ = ingress_environment(components, actor, tmp_path)
    connection, template = approved

    class ReplacedOwnerClient(FakeClient):
        def stream(self, config, template, limits, control, deadline):
            upstream = super().stream(config, template, limits, control, deadline)
            try:
                yield next(upstream)
                with base.database.transaction() as sql:
                    sql.execute(
                        update(ingestion_jobs)
                        .where(ingestion_jobs.c.source_id == "oracle-events")
                        .values(owner_token="replacement-owner")
                    )
                until = time.monotonic() + 3
                while time.monotonic() < until:
                    control.check()
                    time.sleep(0.02)
                pytest.fail("Lease check did not observe replacement ownership")
            finally:
                upstream.close()

    client = (
        ReplacedOwnerClient()
        if case == "owner-replaced"
        else FakeClient([(1, b"invalid")] if case == "invalid-row" else ROWS)
    )
    from src.infrastructure.ingestion.adapters.oracle import client as oracle_sdk

    allow_synthetic_clients_without_sdk(monkeypatch)
    monkeypatch.setattr(oracle_sdk, "OracleSQLClient", lambda: client)
    enrollment, _ = exact_enrollment(
        tmp_path,
        "oracle-sql",
        connection,
        template,
        operator.tenant_id,
        operator.actor_id,
        operator.actor_id,
    )
    ingress = build_ingestion(replace(settings, oracle=enrollment), database=base.database)
    adapter = ingress.registry.resolve("oracle-sql", "1")
    assert isinstance(adapter, OracleSQLBatchAdapter)
    source = replace(
        file_source,
        source_id="oracle-events",
        adapter_type="oracle-sql",
        configuration_json=json.dumps(config_for(template, connection)),
    )
    try:
        with pytest.raises(SourceRejected):
            base.registry.resolve("oracle-sql", "1")
        assert ingress.registry.resolve("oracle-sql", "1") is adapter
        with pytest.raises(SourceRejected):
            ingress.registry.resolve("oracle-sql", "2")
        with pytest.raises(SourceRejected):
            ingress.registry.resolve("oracle-sql", "1", "stream_consume")

        ingress.registry.validate_source(source)
        registered, _ = ingress.source_management.register(
            operator,
            source.source_id,
            source.version,
            {"connection_ref": connection.reference, "template_ref": template.reference},
            source.limits,
            source.allowed_actor_ids,
            adapter_type="oracle-sql",
        )
        assert registered == source
        counts_before = [count_rows(ingress.database, table) for table in (datasets, jobs)]
        request = IngestionRequest(source.source_id, source.version)
        job = ingress.service.submit(operator, "oracle-workflow", request)
        assert job.state == "QUEUED"
        assert ingress.service.submit(operator, "oracle-workflow", request).job_id == job.job_id
        completed = ingress.supervisor().run_once(job_id=job.job_id)
        assert completed is not None
        assert client.requests == [("reader", 12345)] and client.closed == 1
        if case != "success":
            if case == "owner-replaced":
                assert completed.owner_token == "replacement-owner"
                assert completed.state != "PUBLISHED"
            else:
                assert completed.state == "FAILED"
            assert count_rows(ingress.database, raw_snapshots) == 0
            assert not list((base.store.root / ".staging").rglob("data.jsonl"))
        else:
            assert completed.state == "PUBLISHED"
            snapshot = ingress.service.result(operator, job.job_id)
            assert snapshot.tenant_id == actor.tenant_id
            assert (snapshot.source_id, snapshot.source_version) == (
                source.source_id,
                source.version,
            )
            assert snapshot.source_configuration_digest == source.configuration_digest
            assert snapshot.source_revision == f"oracle:scn:12345:{template.digest(connection)}"
            assert (snapshot.record_count, snapshot.size_bytes) == (2, len(EXPECTED))
            assert snapshot.content_digest == hashlib.sha256(EXPECTED).hexdigest()
            assert (
                snapshot.data_format == "jsonl" and snapshot.schema_version == "raw-json-object-v1"
            )
            assert ingress.store.verify(snapshot) == snapshot
            assert (Path(snapshot.snapshot_ref).parent / "data.jsonl").read_bytes() == EXPECTED
            assert count_rows(ingress.database, raw_snapshots) == 1
            with pytest.raises(NotFound):
                ingress.service.snapshot(
                    replace(operator, tenant_id="unrelated"), snapshot.snapshot_id
                )
        assert [count_rows(ingress.database, table) for table in (datasets, jobs)] == counts_before
    finally:
        ingress.close()
        base.close()
