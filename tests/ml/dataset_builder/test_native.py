"""Native EBM qualification with the generic Databricks codec and durable builds."""

import hashlib
import json
import os
import resource
import sys
from dataclasses import asdict, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from time import monotonic
from unittest.mock import patch
from uuid import uuid4

import numpy as np
import pytest

from bootstrap import dataset_builder_cli
from bootstrap.dataset_build_wiring import build_worker
from bootstrap.ingestion_wiring import IngestionSettings, build_ingestion
from src.application.datasets.build_jobs import DatasetBuildService
from src.application.datasets.builder import RawSnapshotSetResolver
from src.domain.datasets.build_jobs import MAX_INPUT_BYTES, DatasetBuildSpec
from src.domain.datasets.ebm_builder import (
    EBMBuildInputLimitExceeded,
    EBMBuildInputRejected,
    EBMDatasetBuilderConfig,
    EBMRawSnapshotReference,
)
from src.domain.datasets.ebm_native import EBM_NATIVE_BUILDER_VERSION, NATIVE_ROWS
from src.domain.datasets.lineage import DatasetBuildReceipt
from src.domain.ingestion.models import (
    ExtractionLimits,
    IngestionRequest,
    SourceDefinition,
)
from src.domain.ml import Conflict, MLError, NotFound, SchemaMismatch, canonical_json
from src.infrastructure.datasets.ebm_snapshots import EBMFileDatasetSource
from src.infrastructure.ingestion.adapters.databricks_contract import (
    Column,
    Predicate,
    Template,
    encode_row,
)
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from src.infrastructure.persistence.dataset_build_jobs import SQLDatasetBuildJobs
from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
from src.plugins.features.ebm_canonical_transform_v1 import EBMNativeDatasetBuilder, canonicalize
from src.plugins.features.ebm_dataset_builder_v1 import EBMDatasetBuilderV1
from tests.ml.dataset_builder.conftest import jsonl, raw_records, verified_snapshot_set
from tests.ml.ingestion.multi_source_fixture import write_private_json

CONFIG = EBMDatasetBuilderConfig("recipe-a", 1, split_seed=17)
BUILDER = "ebm-dataset-builder"
FDC_COLUMNS = (
    ("lot_id", "string"),
    ("recipe_id", "string"),
    ("segment_id", "integer"),
    ("signal", "string"),
    ("pad", "string"),
    ("observed_at", "timestamp"),
    ("value", "decimal"),
)
WAFER_COLUMNS = (
    ("sample_id", "string"),
    ("lot_id", "string"),
    ("recipe_id", "string"),
    ("segment_id", "integer"),
    ("wafer_id", "string"),
    ("event_time", "timestamp"),
    ("available_at", "timestamp"),
    ("cdf_target", "decimal"),
    *((f"pad_count_{index}", "decimal") for index in range(1, 5)),
)


def _native_fdc(traces):
    for trace in traces:
        keys = {name: trace[name] for name, _ in FDC_COLUMNS[:5]}
        for point in trace["observations"]:
            yield {**keys, "observed_at": point["timestamp"], "value": str(point["value"])}


def _native_wafers(samples):
    for sample in samples:
        row = {name: sample[name] for name, _ in WAFER_COLUMNS[:8]}
        row["cdf_target"] = str(row["cdf_target"])
        if sample.get("pad_counts") is not None:
            row.update(
                {f"pad_count_{i}": str(value) for i, value in enumerate(sample["pad_counts"], 1)}
            )
        yield row


def _bounded_records():
    fdc, wafers = raw_records(lot_count=10, wafers_per_lot=52)
    wafers = wafers[:512]
    # The first three complete Lots have a full 256-observation trace window.
    remaining, remainder = divmod(NATIVE_ROWS - len(wafers) - 84 * 256, len(fdc) - 84)
    for index, trace in enumerate(fdc):
        start = datetime.fromisoformat(trace["observations"][0]["timestamp"])
        count = 256 if index < 84 else remaining + int(index - 84 < remainder)
        base = trace["observations"][0]["value"]
        trace["observations"] = [
            {
                "timestamp": (start + timedelta(seconds=step)).isoformat(),
                "value": round(base + ((step * (int(base) + 1)) % 29) / 100, 6),
            }
            for step in range(count)
        ]
    for sample in wafers:
        lot, wafer = map(int, sample["sample_id"].split("-")[1:])
        sample["cdf_target"] = round(0.1 + lot * 0.06 + wafer * 0.002, 6)
        start = datetime.fromisoformat(sample["event_time"]) - timedelta(seconds=4)
        sample["event_time"] = (start + timedelta(seconds=256)).isoformat()
        sample["available_at"] = (start + timedelta(seconds=257)).isoformat()
    return fdc, wafers


def _publish(components, actor, root, fdc, wafers):
    columns = {"fdc": FDC_COLUMNS, "wafer": WAFER_COLUMNS}
    rows = {"fdc": lambda: _native_fdc(fdc), "wafer": lambda: _native_wafers(wafers)}
    templates = {
        role: Template(
            "fixture",
            ("synthetic", "fixture", role),
            42,
            tuple(Column(name, kind) for name, kind in fields),
            (Predicate("segment_id", "eq", 1),),
        )
        for role, fields in columns.items()
    }

    class SyntheticRows:
        def stream(self, _connection, template, limits, control):
            for row in rows[template.table[-1]]():
                control.check()
                values = []
                for column in template.projection:
                    value = row.get(column.name)
                    if value is not None and column.type == "decimal":
                        value = Decimal(value)
                    if value is not None and column.type == "timestamp":
                        value = datetime.fromisoformat(value)
                    values.append(value)
                yield encode_row(template, values, limits.max_line_bytes)

    operator = replace(
        actor,
        permissions=actor.permissions
        | {
            "ml:source:manage",
            "ml:ingest",
            "ml:ingestion:read",
            "ml:dataset:manage",
        },
    )
    requests = {
        role: json.loads(canonical_json(asdict(template))) for role, template in templates.items()
    }
    limits = ExtractionLimits(MAX_INPUT_BYTES, NATIVE_ROWS, 4096)
    connections = root / "connections.json"
    policy = root / "access-policy.json"
    write_private_json(
        connections,
        {
            "fixture": {
                "server_hostname": "synthetic.cloud.databricks.com",
                "http_path": "/sql/1.0/warehouses/000000",
                "access_token_env": "ML_SYNTHETIC_DATABRICKS_TOKEN",
            }
        },
    )
    write_private_json(
        policy,
        {
            "contract": "databricks-access-v1",
            "grants": [
                {
                    "tenant_id": operator.tenant_id,
                    "manager_ids": [operator.actor_id],
                    "actor_ids": [operator.actor_id],
                    "template": request,
                    "limits": limits.to_dict(),
                }
                for request in requests.values()
            ],
        },
    )
    directory = root / "canonical"
    directory.mkdir(parents=True)
    with patch(
        "src.infrastructure.ingestion.adapters.databricks_client.DatabricksSQLClient",
        SyntheticRows,
    ):
        ingress = build_ingestion(
            IngestionSettings(
                database_url=components.settings.database_url,
                raw_root=root / "raw",
                file_roots=(("fixture", directory),),
                databricks_enabled=True,
                databricks_require_runtime_contract=True,
                databricks_connections_file=connections,
                databricks_policy_file=policy,
            ),
            database=components.database,
        )
    assert ingress.source_management is not None
    sources = {}
    for role, records in (("fdc", fdc), ("wafer", wafers)):
        source, enabled = ingress.source_management.register(
            operator, "native-" + role, "v1", requests[role], limits, (operator.actor_id,)
        )
        assert enabled
        sources[role] = source
        (directory / (role + ".jsonl")).write_bytes(jsonl(records))
        sources["canonical-" + role] = SourceDefinition(
            "canonical-" + role,
            "v1",
            actor.tenant_id,
            "file",
            "1",
            canonical_json({"root_key": "fixture", "relative_path": role + ".jsonl"}),
        )
    snapshots = {}
    for key, source in sources.items():
        ingress.registry.validate_source(source)
        if source.adapter_type == "file":
            ingress.sources.register(operator, source)
        job = ingress.service.submit(operator, key, IngestionRequest(source.source_id, "v1"))
        assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
        snapshots[key] = ingress.service.result(operator, job.job_id)
    return operator, ingress, snapshots


def _references(snapshots, *, prefix=""):
    return tuple(
        EBMRawSnapshotReference(
            role, snapshots[prefix + role].snapshot_id, snapshots[prefix + role].manifest_digest
        )
        for role in ("fdc", "wafer")
    )


def _build(components, operator, ingress, references, version, dataset_id, *, resolve_actor=None):
    queue = SQLDatasetBuildJobs(components.database)
    service = DatasetBuildService(queue, ingress.jobs)
    spec = DatasetBuildSpec(BUILDER, version, dataset_id, "v1", references, CONFIG)
    job = service.submit(operator, dataset_id, spec)
    assert DatasetBuildSpec.verified(job.spec_json, job.spec_digest) == replace(
        spec,
        inputs=tuple(sorted(spec.inputs, key=lambda item: item.role)),
    )
    worker = build_worker(
        components.settings, queue, ingress.store.root, resolve_actor or (lambda *_: operator)
    )
    assert worker.run_once(job.job_id) == job.job_id
    finished = queue.get(operator, job.job_id)
    assert finished.state == "SUCCEEDED", finished.error_code
    assert service.submit(operator, dataset_id, replace(spec, inputs=references[::-1])) == finished
    dataset = components.services.training.recipes.catalog.resolve(operator, dataset_id, "v1")
    evidence = components.services.datasets.lineage(operator, dataset_id, "v1")
    assert (
        evidence["status"] == "complete" and evidence["receipt_digest"] == finished.receipt_digest
    )
    document = evidence["receipt"]
    DatasetBuildReceipt(canonical_json(document), finished.receipt_digest)
    assert document["builder"] == {"id": BUILDER, "version": version}
    return dataset, document, finished


def test_operator_cli_requires_authoritative_native_receipt(
    components, actor, tmp_path, monkeypatch, capsys
):
    operator, ingress, snapshots = _publish(components, actor, tmp_path, *raw_records(lot_count=3))
    settings = components.settings
    for name, value in {
        "ML_DATABASE_URL": settings.database_url,
        "ML_DATASET_ROOT": settings.dataset_root,
        "ML_EXECUTION_ROOT": settings.execution_root,
        "ML_RAW_SNAPSHOT_ROOT": ingress.store.root,
    }.items():
        monkeypatch.setenv(name, str(value))

    def build(dataset_id, *, native=False):
        args = [
            "dataset_builder_cli",
            "--tenant-id",
            operator.tenant_id,
            "--dataset-id",
            dataset_id,
            "--version",
            "v1",
            "--recipe-id",
            CONFIG.recipe_id,
            "--segment-id",
            str(CONFIG.segment_id),
            "--split-seed",
            str(CONFIG.split_seed),
        ]
        if native:
            args.extend(("--builder-version", EBM_NATIVE_BUILDER_VERSION))
        for ref in _references(snapshots, prefix="" if native else "canonical-"):
            args.extend((f"--{ref.role}-snapshot-id", ref.snapshot_id))
            args.extend((f"--{ref.role}-manifest-digest", ref.manifest_digest))
        monkeypatch.setattr(sys, "argv", args)
        dataset_builder_cli.main()
        return json.loads(capsys.readouterr().out)

    catalog = SQLDatasetCatalog(components.database, settings.dataset_root)
    canonical = build("cli-canonical")
    artifact = Path(catalog.resolve(operator, "cli-canonical", "v1").snapshot_ref).parent
    legacy = catalog.register_ebm(
        operator, "cli-legacy", "v1", artifact / "metadata.json", artifact / "spectrograms.npz"
    )
    assert build("cli-legacy")["content_digest"] == legacy.content_digest
    with pytest.raises(Conflict, match="no verified build lineage"):
        build("cli-legacy", native=True)
    assert capsys.readouterr().out == ""
    assert catalog.resolve(operator, "cli-legacy", "v1") == legacy
    assert catalog.lineage(operator, "cli-legacy", "v1")["receipt"] is None

    published = build("cli-native", native=True)
    assert published["content_digest"] == canonical["content_digest"]
    assert build("cli-native", native=True) == published
    lineage = catalog.lineage(operator, "cli-native", "v1")
    assert lineage["status"] == "complete"
    assert lineage["receipt_digest"] == published["receipt_digest"]
    with pytest.raises(Conflict, match="provenance is immutable"):
        build("cli-canonical", native=True)
    assert capsys.readouterr().out == ""
    assert (
        catalog.lineage(operator, "cli-canonical", "v1")["receipt_digest"]
        == canonical["receipt_digest"]
    )


def test_native_boundary_build_matches_canonical_and_preserves_source(
    components,
    actor,
    tmp_path,
    caplog,
):
    fdc, wafers = _bounded_records()
    operator, ingress, snapshots = _publish(components, actor, tmp_path, fdc, wafers)
    native = _references(snapshots)
    del fdc, wafers
    assert sum(snapshots[role].record_count for role in ("fdc", "wafer")) == NATIVE_ROWS
    files = [
        part
        for role in ("fdc", "wafer")
        for part in Path(snapshots[role].snapshot_ref).parent.iterdir()
        if part.is_file()
    ]
    before = {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
    started = monotonic()
    with caplog.at_level("INFO"):
        v2, receipt, job = _build(
            components,
            operator,
            ingress,
            native,
            EBM_NATIVE_BUILDER_VERSION,
            "native-boundary",
        )
    elapsed = monotonic() - started
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024
    assert before == {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in files}
    v1, _, _ = _build(
        components,
        operator,
        ingress,
        _references(snapshots, prefix="canonical-"),
        "1.0.0",
        "canonical-equivalent",
    )
    assert v1.content_digest == v2.content_digest
    source = EBMFileDatasetSource(components.settings.dataset_root)
    arrays = [
        source.load(
            {"snapshot_ref": dataset.snapshot_ref, "content_digest": dataset.content_digest}
        )
        for dataset in (v1, v2)
    ]
    canonical, native_data = arrays
    assert native_data.metadata == canonical.metadata
    assert np.array_equal(native_data.spectrograms, canonical.spectrograms)
    assert native_data.spectrograms.shape == (512, 7, 4, 9, 31)
    assert native_data.spectrograms.dtype == np.float32
    for item in receipt["inputs"]:
        original = snapshots[item["role"]]
        assert item["source_revision"] == original.source_revision
        assert item["record_count"] == original.record_count
        assert item["manifest_digest"] == original.manifest_digest
        assert item["content_digest"] == original.content_digest
    evidence = receipt["transformation"]
    assert evidence["native_fdc_rows"] == evidence["selected_observations"] == 49_488
    assert evidence["native_wafer_rows"] == evidence["selected_wafers"] == 512
    assert evidence["selected_lots"] == 10 and evidence["canonical_traces"] == 280
    (transformed,) = [
        entry
        for entry in caplog.records
        if getattr(entry, "event", "") == "dataset.build.native.completed"
    ]
    assert peak < 2 * 1024**3
    report = os.getenv("ML_TEST_NATIVE_BUILD_EVIDENCE")
    if report:
        Path(report).write_text(
            json.dumps(
                {
                    **evidence,
                    "snapshot_bytes": sum(item["size_bytes"] for item in receipt["inputs"]),
                    "dataset_digest": v2.content_digest,
                    "receipt_digest": job.receipt_digest,
                    "feature_shape": native_data.spectrograms.shape,
                    "feature_dtype": str(native_data.spectrograms.dtype),
                    "feature_array_bytes": native_data.spectrograms.nbytes,
                    "split_counts": [
                        len(native_data.metadata.train),
                        len(native_data.metadata.validation),
                        len(native_data.metadata.test),
                    ],
                    "split_lots": {
                        split: sorted({native_data.metadata.samples[i].lot_id for i in indices})
                        for split, indices in {
                            "train": native_data.metadata.train,
                            "validation": native_data.metadata.validation,
                            "test": native_data.metadata.test,
                        }.items()
                    },
                    "build_seconds": elapsed,
                    "transform_through_features_seconds": transformed.args[-1] / 1000,
                    "peak_process_rss_bytes": peak,
                },
                indent=2,
            )
            + "\n"
        )

    class OverLimitCatalog:
        def __init__(self, changes):
            self.changes = changes

        def snapshot(self, _actor, snapshot_id):
            item = next(
                snapshot for snapshot in snapshots.values() if snapshot.snapshot_id == snapshot_id
            )
            return replace(item, **self.changes) if item == snapshots["fdc"] else item

    class NoRead:
        def read_records(self, *_args, **_kwargs):
            pytest.fail("Oversized SQL metadata must be rejected before reading raw data")

    for changes in (
        {"record_count": snapshots["fdc"].record_count + 1},
        {"size_bytes": MAX_INPUT_BYTES + 1},
    ):
        with pytest.raises(EBMBuildInputLimitExceeded, match="bounded input profile"):
            RawSnapshotSetResolver(OverLimitCatalog(changes), NoRead()).resolve(
                operator,
                native,
                builder_version=EBM_NATIVE_BUILDER_VERSION,
            )
    with pytest.raises(Conflict, match="different dataset build"):
        _build(
            components,
            operator,
            ingress,
            _references(snapshots, prefix="canonical-"),
            "1.0.0",
            "native-boundary",
        )  # identical bytes, conflicting build intent


def test_native_canonical_content_is_independent_of_record_and_snapshot_order():
    fdc, wafers = raw_records(lot_count=3)
    native = list(_native_fdc(fdc)), list(_native_wafers(wafers))
    first, evidence = canonicalize(verified_snapshot_set(*native), CONFIG, lambda: None)
    second, reordered = canonicalize(
        verified_snapshot_set(native[0][::-1], native[1][::-1], reverse=True),
        CONFIG,
        lambda: None,
    )
    assert first == second and evidence == reordered
    assert first[0].observations[0].value == float(fdc[0]["observations"][0]["value"])
    assert first[-1].sample.pad_counts == tuple(wafers[-1]["pad_counts"])


@pytest.mark.parametrize(
    "scenario,reason",
    [
        ("missing", "NATIVE_SCHEMA_MISMATCH"),
        ("extra", "NATIVE_SCHEMA_MISMATCH"),
        ("invalid_decimal", "INVALID_NUMERIC_VALUE"),
        ("overflow", "INVALID_NUMERIC_VALUE"),
        ("nan", "INVALID_NUMERIC_VALUE"),
        ("bool", "INVALID_NUMERIC_VALUE"),
        ("timezone", "INVALID_TIMESTAMP"),
        ("duplicate", "DUPLICATE_OBSERVATION"),
        ("conflicting", "DUPLICATE_OBSERVATION"),
        ("partial_pad", "NATIVE_SCHEMA_MISMATCH"),
        ("cdf", "INVALID_NUMERIC_VALUE"),
        ("grid", "INCOMPLETE_TRACE_GRID"),
        ("interval", "NO_COMMON_TRACE_INTERVAL"),
        ("orphan", "ORPHAN_LOTS"),
        ("few_lots", "INSUFFICIENT_LOTS"),
        ("timing", "TARGET_BEFORE_TRACE_END"),
        ("role", "NATIVE_SCHEMA_MISMATCH"),
        ("availability", "NATIVE_SCHEMA_MISMATCH"),
        ("pad_negative", "INVALID_NUMERIC_VALUE"),
        ("duplicate_wafer", None),
    ],
)
def test_native_data_quality_rejects_whole_build(scenario, reason):
    fdc, wafer = raw_records(lot_count=2 if scenario == "few_lots" else 3)
    if scenario == "grid":
        fdc.pop(0)
    native, targets = list(_native_fdc(fdc)), list(_native_wafers(wafer))
    if scenario == "missing":
        native[0].pop("observed_at")
    elif scenario == "extra":
        native[0]["unsupported"] = "example"
    elif scenario == "invalid_decimal":
        native[0]["value"] = "1e-3"
    elif scenario == "overflow":
        native[0]["value"] = "9" * 75
    elif scenario == "nan":
        native[0]["value"] = "NaN"
    elif scenario == "bool":
        native[0]["value"] = True
    elif scenario == "timezone":
        native[0]["observed_at"] = "2026-01-01T00:00:00-00:00"
    elif scenario in {"duplicate", "conflicting"}:
        duplicate = {**native[0], "observed_at": "2026-01-01T01:00:00+01:00"}
        if scenario == "conflicting":
            duplicate["value"] = "99"
        native.append(duplicate)
    elif scenario == "partial_pad":
        targets[0].pop("pad_count_1")
    elif scenario == "cdf":
        targets[0]["cdf_target"] = "1.000000000000000000001"
    elif scenario == "interval":
        for row in native[:3]:
            row["observed_at"] = (
                datetime.fromisoformat(row["observed_at"]) + timedelta(hours=1)
            ).isoformat()
    elif scenario == "orphan":
        targets.pop()
        targets.pop()
    elif scenario == "timing":
        targets[0]["event_time"] = "2026-01-01T00:00:00Z"
    elif scenario == "role":
        native[0] = targets[0]
    elif scenario == "availability":
        targets[0]["available_at"] = "2026-01-01T00:00:00Z"
    elif scenario == "pad_negative":
        targets[0]["pad_count_1"] = "-0.1"
    elif scenario == "duplicate_wafer":
        targets.append({**targets[0], "sample_id": "alternate-sample"})
    with pytest.raises(MLError) as failure:
        EBMNativeDatasetBuilder().build(
            verified_snapshot_set(native, targets), CONFIG, checkpoint=lambda: None
        )
    if reason is not None:
        assert failure.value.reason == reason
    else:
        assert "Duplicate or conflicting EBM wafer target" in str(failure.value)


def test_builder_version_contracts_are_explicit():
    fdc, wafers = raw_records(lot_count=3)
    with pytest.raises(MLError):
        EBMDatasetBuilderV1().build(
            verified_snapshot_set(list(_native_fdc(fdc)), list(_native_wafers(wafers))),
            CONFIG,
        )
    with pytest.raises(EBMBuildInputRejected, match="Invalid native"):
        EBMNativeDatasetBuilder().build(
            verified_snapshot_set(fdc, wafers), CONFIG, checkpoint=lambda: None
        )
    with pytest.raises(SchemaMismatch, match="Unsupported DatasetBuilder"):
        DatasetBuildSpec(BUILDER, "3.0.0", "unknown", "v1", (), CONFIG)


def test_native_publication_checks_fresh_authority_and_original_receipt(
    components,
    actor,
    tmp_path,
    monkeypatch,
):
    fdc, wafers = raw_records(lot_count=3)
    operator, ingress, snapshots = _publish(components, actor, tmp_path, fdc, wafers)
    refs = _references(snapshots)
    queue = SQLDatasetBuildJobs(components.database)
    service = DatasetBuildService(queue, ingress.jobs)
    spec = DatasetBuildSpec(
        BUILDER, EBM_NATIVE_BUILDER_VERSION, "fenced-native", "v1", refs, CONFIG
    )
    accepted = service.submit(operator, "first", spec)
    calls = 0

    def authorize(_tenant, _actor):
        nonlocal calls
        calls += 1
        return (
            operator
            if calls == 1
            else replace(
                operator,
                permissions=operator.permissions - {"ml:dataset:manage"},
            )
        )

    worker = build_worker(components.settings, queue, ingress.store.root, authorize)
    worker.run_once(accepted.job_id)
    assert queue.get(operator, accepted.job_id).error_code == "BUILD_INPUT_ACCESS_DENIED"
    with pytest.raises(NotFound):
        components.services.training.recipes.catalog.resolve(
            operator, spec.dataset_id, spec.version
        )

    dataset, receipt, completed = _build(
        components,
        operator,
        ingress,
        refs,
        EBM_NATIVE_BUILDER_VERSION,
        spec.dataset_id,
    )
    for overrides in ({"version": "1.1.0"}, {"native_fdc_rows": 1}, {"canonical_traces": 3}):
        replacement = {**receipt, "transformation": {**receipt["transformation"], **overrides}}
        raw = canonical_json(replacement)
        with pytest.raises(SchemaMismatch):
            DatasetBuildReceipt(raw, hashlib.sha256(raw.encode()).hexdigest())

    alternate = replace(
        spec, inputs=_references(snapshots, prefix="canonical-"), builder_version="1.0.0"
    )
    conflicting = service.submit(operator, "same-dataset-new-origin", alternate)
    build_worker(components.settings, queue, ingress.store.root, lambda *_: operator).run_once(
        conflicting.job_id,
    )
    assert queue.get(operator, conflicting.job_id).state == "FAILED"
    assert (
        components.services.datasets.lineage(operator, dataset.dataset_id, dataset.version)[
            "receipt_digest"
        ]
        == completed.receipt_digest
    )


@pytest.mark.integration
def test_native_dataset_trains_registers_and_serves_through_authenticated_gateway(
    components,
    actor,
    tmp_path,
    monkeypatch,
):
    import asyncio

    import httpx
    import jwt
    from mlflow import MlflowClient

    from bootstrap.ml_wiring import build_components
    from src.application.deployments.service import DeploymentController
    from src.domain.datasets.ebm import EBM_PAD_ORDER, EBM_SIGNAL_ORDER
    from src.domain.identity.models import User
    from src.infrastructure.deployment.endpoints import LocalEndpointResolver
    from src.infrastructure.deployment.local_serving import LocalServingExecutor
    from src.infrastructure.ml_identity_sql import SQLActiveActorResolver
    from src.infrastructure.persistence.identity_sql import IdentitySQL, SQLIdentityRepository
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
    from tests.ml.ebm.test_platform_training import ebm_intent
    from tests.ml.serving_fixture import (
        authenticated_gateway,
        await_condition,
        disposable_sql_urls,
    )
    from tests.ml.tracking_fixture import require_tracking_server, verify_experiment

    uri = require_tracking_server()
    disposable_sql_urls(required=os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1")
    # Reuse the existing synthetic quality policy from the EBM platform fixture.
    policy = {
        "policy_version": "engineering-test-only-v1",
        "max_anchor_loss": 1_000_000.0,
        "minimum_lot_correlation": -1.0,
        "minimum_lots": 2,
    }
    runtime = build_components(
        replace(
            components.settings,
            tracker_backend="mlflow",
            tracking_uri=uri,
            ebm_quality_policy_json=canonical_json(policy),
        )
    )
    executor = LocalServingExecutor(
        runtime.settings.execution_root / "serving",
        authority=runtime.deployments.runtime_guard,
    )
    try:
        fdc, wafers = raw_records(lot_count=10)
        operator, ingress, sources = _publish(
            runtime, replace(actor, actor_id=uuid4().hex), tmp_path, fdc, wafers
        )
        identity_writer = IdentitySQL(
            os.environ["ML_TEST_WRITER_IDENTITY_DATABASE_URL"], role="management"
        )
        builder_identity = SQLActiveActorResolver(
            IdentitySQL(os.environ["ML_TEST_BUILDER_IDENTITY_DATABASE_URL"], role="dataset-build")
        )
        try:
            asyncio.run(
                SQLIdentityRepository(identity_writer).create_user(
                    User(
                        user_id=operator.actor_id,
                        tenant_id=operator.tenant_id,
                        username="native-dataset-" + operator.actor_id[:8],
                        password_hash="unused-fixture",
                        permissions=frozenset(
                            scope.replace(":", ".") for scope in operator.permissions
                        ),
                        active=True,
                        created_at=datetime.now(UTC),
                    )
                )
            )
            assert builder_identity.ready()
            dataset, receipt, built = _build(
                runtime,
                operator,
                ingress,
                _references(sources),
                EBM_NATIVE_BUILDER_VERSION,
                "native-lifecycle",
                resolve_actor=builder_identity.resolve_active,
            )
        finally:
            builder_identity.close()
            identity_writer.close()
        job = runtime.services.training.submit(
            operator,
            "native-train",
            canonical_json(ebm_intent(dataset.dataset_id, dataset.version)),
        )
        assert json.loads(job.spec_json)["dataset"]["content_digest"] == dataset.content_digest
        supervisor = runtime.supervisor()
        command = SQLOutboxRepository(runtime.database).lease(1)[0].command
        supervisor.execute(command)
        completed = runtime.training.get(job.job_id)
        assert completed.state == "SUCCEEDED", completed.error_code
        binding = runtime.registry.get_model(operator, completed.model_binding_id)
        (evaluation,) = runtime.registry.list_evaluations(binding.binding_id)
        assert evaluation.decision == "APPROVED_BY_POLICY"
        assert evaluation.dataset_digest == dataset.content_digest
        assert supervisor.reconcile_tracking() == (1, False)
        remote = MlflowClient(tracking_uri=uri, registry_uri=uri)
        evidence = verify_experiment(remote, runtime, completed, binding, parameter_count=27)
        run = remote.get_run(binding.run_id)
        assert run.info.status == "FINISHED"
        assert run.data.tags["dataset_digest"] == dataset.content_digest
        assert run.data.tags["dataset_version"] == dataset.version
        approval = runtime.services.registry.approve(
            operator,
            binding.binding_id,
            evaluation.evaluation_id,
            "dev",
        )
        snapshot = EBMFileDatasetSource(runtime.settings.dataset_root).load(
            {
                "content_digest": dataset.content_digest,
                "snapshot_ref": dataset.snapshot_ref,
            }
        )
        controller = DeploymentController(
            runtime.deployments,
            executor,
            rollout_deadline=executor.rollout_deadline,
        )
        for key, value in {
            "ML_TRACKER_BACKEND": "mlflow",
            "ML_TRACKING_URI": uri,
            "ML_CODE_REVISION": runtime.settings.code_revision,
            "ML_IMAGE_DIGEST": runtime.settings.image_digest,
        }.items():
            monkeypatch.setenv(key, value)
        with authenticated_gateway(
            runtime.settings, operator, monkeypatch, tmp_path, required=True
        ) as gateway:
            candidate = runtime.services.deployments.create(
                operator,
                "native-ebm",
                binding.binding_id,
                approval.approval_id,
            )

            def activate():
                current = runtime.deployments.get(operator, candidate.deployment_id)
                if current.state == "ACTIVE":
                    return current
                assert current.state not in {"FAILED", "RETIRED"}, current
                controller.reconcile(current)
                return None

            active = await_condition(activate)
            endpoint = "/api/v1/prediction/predict"
            payload = {
                "schema_version": "ebm-spectrogram-input-v1",
                "endpoint_id": active.endpoint_id,
                "signal_order": list(EBM_SIGNAL_ORDER),
                "pad_order": list(EBM_PAD_ORDER),
                "instances": [{"features": snapshot.spectrograms[0].tolist()}],
            }
            response = gateway.post(endpoint, json=payload)
            assert response.status_code == 200, response.text
            provenance = response.json()["provenance"]
            assert provenance["deployment_id"] == active.deployment_id
            assert provenance["model_version"] == binding.version
            assert response.json()["predictions"]
            address = LocalEndpointResolver(runtime.settings.execution_root / "serving").resolve(
                active
            )
            token = gateway.headers["Authorization"].removeprefix("Bearer ")
            claims = jwt.decode(
                token,
                os.environ["APP_JWT_SECRET"],
                algorithms=["HS256"],
                issuer="backend",
                audience="backend-api",
            )
            with httpx.Client(base_url=address, timeout=5, trust_env=False) as serving:
                assert serving.post(endpoint, json=payload).status_code == 401
                identity = IdentitySQL(
                    os.environ["ML_TEST_WRITER_IDENTITY_DATABASE_URL"],
                    role="management",
                )
                try:
                    asyncio.run(
                        SQLIdentityRepository(identity).revoke_session(
                            claims["tenant"],
                            claims["session"],
                        )
                    )
                finally:
                    identity.close()
                assert (
                    serving.post(
                        endpoint,
                        json=payload,
                        headers={"Authorization": f"Bearer {token}"},
                    ).status_code
                    == 401
                )
                assert gateway.post(endpoint, json=payload).status_code == 401
            if target := os.getenv("ML_TEST_NATIVE_LIFECYCLE_EVIDENCE"):
                Path(target).write_text(
                    json.dumps(
                        {
                            "build_job": built.job_id,
                            "dataset": dataset.dataset_id,
                            "dataset_version": dataset.version,
                            "dataset_digest": dataset.content_digest,
                            "receipt_version": receipt["receipt_version"],
                            "training_job": job.job_id,
                            "spec_digest": job.spec_digest,
                            "evaluation": evaluation.decision,
                            "mlflow_run": binding.run_id,
                            "run_status": run.info.status,
                            "metrics": evidence,
                            "model_version": binding.version,
                            "model_binding": binding.binding_id,
                            "approval": approval.approval_id,
                            "deployment": active.deployment_id,
                            "prediction_http": response.status_code,
                            "gateway_after_revocation": 401,
                            "serving_after_revocation": 401,
                        },
                        indent=2,
                    )
                    + "\n"
                )
    finally:
        for process in executor._processes.values():
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
        runtime.database.close()


@pytest.mark.asyncio
async def test_native_version_discovery_submission_and_receipt_http(components, actor, tmp_path):
    import httpx

    from bootstrap.ml_api import create_app
    from tests.ml.test_api import Identity

    fdc, wafers = raw_records(lot_count=3)
    operator, ingress, sources = _publish(components, actor, tmp_path, fdc, wafers)
    app = create_app(
        services=components.services, identity=Identity(operator), ingestion_service=ingress.service
    )
    prefix = "/api/v1/datasets"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://fixture"
    ) as client:
        client.headers.update({"Authorization": "Bearer owner", "Idempotency-Key": "native-http"})
        listed = (await client.get(prefix + "/builders")).json()
        assert {entry["builder_version"]: entry["input_schema_version"] for entry in listed} == {
            "1.0.0": "ebm-raw-input-v1",
            "2.0.0": "ebm-native-row-v1",
        }
        detail = (await client.get(prefix + "/builders/" + BUILDER + "/versions/2.0.0")).json()
        assert detail["max_input_records"] == NATIVE_ROWS
        assert detail["native_limits"]["selected_lots"] == 10
        assert detail["request_schema"]["properties"]["builder_version"]["const"] == "2.0.0"
        body = detail["submit_example"]
        body["inputs"] = [item.to_dict() for item in _references(sources)]
        accepted = await client.post(prefix + "/build-jobs", json=body)
        assert accepted.status_code == 202, accepted.text
        changed_version = await client.post(
            prefix + "/build-jobs", json={**body, "builder_version": "1.0.0"}
        )
        assert changed_version.status_code == 409
        job = accepted.json()
        queue = SQLDatasetBuildJobs(components.database)
        build_worker(components.settings, queue, ingress.store.root, lambda *_: operator).run_once(
            job["job_id"]
        )
        completed = await client.get(job["status_url"])
        assert completed.json()["state"] == "SUCCEEDED"
        response = await client.get(
            prefix + f"/{body['dataset_id']}/versions/{body['version']}/lineage"
        )
        assert response.status_code == 200, response.text
        assert response.json()["receipt"]["transformation"]["input_contract"] == "ebm-native-row-v1"


@pytest.mark.parametrize("failure", ["lease", "storage", "corruption"])
def test_native_failure_keeps_catalog_authoritative(
    components, actor, tmp_path, monkeypatch, failure
):
    from time import time

    from src.domain.ml import TransientDependency
    from src.infrastructure.persistence.dataset_build_jobs import BUILD_LEASE_SECONDS

    fdc, wafers = raw_records(lot_count=3)
    operator, ingress, snapshots = _publish(components, actor, tmp_path, fdc, wafers)
    now = [time()]
    queue = SQLDatasetBuildJobs(components.database, clock=lambda: now[0])
    service = DatasetBuildService(queue, ingress.jobs)
    spec = DatasetBuildSpec(
        BUILDER, "2.0.0", "publication-failure", "v1", _references(snapshots), CONFIG
    )
    job = service.submit(operator, "publication-failure", spec)
    worker = build_worker(components.settings, queue, ingress.store.root, lambda *_: operator)
    with monkeypatch.context() as injected:
        if failure == "lease":
            original = EBMNativeDatasetBuilder.build

            def after_transform(*args, **kwargs):
                value = original(*args, **kwargs)
                now[0] += BUILD_LEASE_SECONDS + 1
                return value

            injected.setattr(EBMNativeDatasetBuilder, "build", after_transform)
        elif failure == "storage":

            def retryable(*_args, **_kwargs):
                raise TransientDependency("Synthetic temporary storage unavailability")

            injected.setattr(LocalRawSnapshotStore, "read_records", retryable)
        else:
            manifest = Path(snapshots["fdc"].snapshot_ref)
            manifest.write_text("{}")
        worker.run_once(job.job_id)
    with pytest.raises(NotFound):
        components.services.training.recipes.catalog.resolve(
            operator, spec.dataset_id, spec.version
        )
    current = queue.get(operator, job.job_id)
    if failure == "corruption":
        assert current.state == "FAILED"
    else:
        assert current.state == ("RUNNING" if failure == "lease" else "QUEUED")
        now[0] += 6
        assert worker.run_once(job.job_id) == job.job_id
        completed = queue.get(operator, job.job_id)
        assert completed.state == "SUCCEEDED" and completed.attempt_count == 2
