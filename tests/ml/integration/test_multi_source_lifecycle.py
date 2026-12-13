"""Integrated multi-source Data-to-ML lifecycle qualification (DIE-PR06 M5 & M6).

Qualifies cross-provider Raw Snapshot convergence (File Batch, Controlled Oracle,
Controlled S3, and Cross-Provider Oracle FDC + S3 Wafer) through the existing
governed Management HTTP API, Dataset Build, real CPU EBM Training, Evaluation,
Role-Separated Governance, Deployment, and HTTP Serving Prediction.

Controlled provider adapters are explicitly labeled and kept separate from live
external-provider wire-protocol qualification.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import numpy as np
import pytest

from bootstrap.dataset_build_wiring import build_worker
from bootstrap.ingestion_wiring import (
    IngestionSettings,
    build_ingestion,
)
from bootstrap.ml_api import create_app as create_management_app
from bootstrap.ml_config import MLSettings
from bootstrap.ml_serving import create_app as create_serving_app
from bootstrap.ml_wiring import build_components
from src.application.datasets.build_jobs import DatasetBuildService
from src.domain.datasets.build_jobs import DatasetBuildSpec
from src.domain.datasets.ebm import (
    EBM_FEATURE_SHAPE,
    EBM_PAD_ORDER,
    EBM_SIGNAL_ORDER,
)
from src.domain.datasets.ebm_builder import (
    EBM_DATASET_BUILDER_ID,
    EBM_DATASET_BUILDER_VERSION,
    EBMDatasetBuilderConfig,
    EBMRawSnapshotReference,
)
from src.domain.datasets.ebm_native import EBM_NATIVE_BUILDER_VERSION
from src.domain.ingestion.errors import SourceChanged, SourceRejected
from src.domain.ingestion.models import (
    ExtractionLimits,
    IngestionRequest,
    RawSnapshot,
    SourceDefinition,
)
from src.domain.ml import Actor, Conflict, MLError, NotFound, canonical_json
from src.infrastructure.datasets.ebm_snapshots import EBMFileDatasetSource
from src.infrastructure.ingestion.adapters.oracle import contract as oracle_contract
from src.infrastructure.ingestion.adapters.oracle.serialization import encode_row
from src.infrastructure.ingestion.adapters.s3 import contract as s3_contract
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from src.infrastructure.persistence.dataset_build_jobs import SQLDatasetBuildJobs
from src.infrastructure.persistence.ml_database import metadata
from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.serving.ebm_runtime import EBMRuntime
from src.plugins.models.ebm_cnn_v1 import build_ebm_cnn
from tests.ml.dataset_builder.conftest import jsonl, raw_records
from tests.ml.ebm.test_platform_training import ebm_intent
from tests.ml.ingestion.multi_source_fixture import (
    allow_synthetic_clients_without_sdk,
    exact_enrollment,
    replace_grants,
)

ENGINEERING_QUALITY_POLICY = {
    "policy_version": "engineering-test-only-v1",
    "max_anchor_loss": 1_000_000.0,
    "minimum_lot_correlation": -1.0,
    "minimum_lots": 2,
}

ORACLE_FDC_COLUMNS = (
    oracle_contract.Column("LOT_ID", "lot_id", "text"),
    oracle_contract.Column("RECIPE_ID", "recipe_id", "text"),
    oracle_contract.Column("SEGMENT_ID", "segment_id", "integer"),
    oracle_contract.Column("SIGNAL", "signal", "text"),
    oracle_contract.Column("PAD", "pad", "text"),
    oracle_contract.Column("OBSERVED_AT", "observed_at", "timestamp-tz"),
    oracle_contract.Column("VALUE", "value", "float"),
)

ORACLE_WAFER_COLUMNS = (
    oracle_contract.Column("SAMPLE_ID", "sample_id", "text"),
    oracle_contract.Column("LOT_ID", "lot_id", "text"),
    oracle_contract.Column("RECIPE_ID", "recipe_id", "text"),
    oracle_contract.Column("SEGMENT_ID", "segment_id", "integer"),
    oracle_contract.Column("WAFER_ID", "wafer_id", "text"),
    oracle_contract.Column("EVENT_TIME", "event_time", "timestamp-tz"),
    oracle_contract.Column("AVAILABLE_AT", "available_at", "timestamp-tz"),
    oracle_contract.Column("CDF_TARGET", "cdf_target", "number"),
    *(
        oracle_contract.Column(f"PAD_COUNT_{index}", f"pad_count_{index}", "number")
        for index in range(1, 5)
    ),
)


class RoleIdentity:
    """Multi-actor test identity mapping distinct bearer tokens to distinct roles."""

    def __init__(self, actors: dict[str, Actor]) -> None:
        self._actors = dict(actors)

    async def resolve(self, token: str) -> Actor:
        """Resolve a bearer token to its configured Actor.

        :param token: Bearer token value.
        :return: Authenticated actor.
        :raises MLError: If the token is unknown.
        """
        actor = self._actors.get(token)
        if actor is None:
            raise MLError("Unknown test bearer token")
        return actor


class ControlledOracleClient:
    """Deterministic controlled Oracle row client returning native EBM rows."""

    def __init__(self, rows_by_template: dict[str, list[tuple[Any, ...]]]) -> None:
        self._rows_by_template = rows_by_template

    def stream(
        self,
        config: oracle_contract.ConnectionConfig,
        template: oracle_contract.Template,
        limits: ExtractionLimits,
        control: Any,
        deadline: float,
    ):
        """Yield pre-enrolled synthetic rows for the requested Oracle template.

        :param config: Approved Oracle connection configuration.
        :param template: Approved Oracle query template.
        :param limits: Extraction row/byte limits.
        :param control: Cooperative cancellation handle.
        :param deadline: Monotonic acquisition deadline.
        """
        control.check()
        for row in self._rows_by_template[template.reference]:
            control.check()
            yield encode_row(template, row, limits.max_line_bytes)


class ControlledS3Client:
    """Deterministic controlled S3 object client streaming native EBM JSONL bytes."""

    def __init__(self, objects_by_key: dict[tuple[str, str], bytes]) -> None:
        self._objects_by_key = objects_by_key

    def stream(
        self,
        connection: s3_contract.ConnectionConfig,
        template: s3_contract.Template,
        limits: ExtractionLimits,
        control: Any,
        deadline: float,
    ):
        """Yield pre-enrolled synthetic JSONL payload bytes for the S3 template.

        :param connection: Approved S3 connection configuration.
        :param template: Approved S3 object template.
        :param limits: Extraction row/byte limits.
        :param control: Cooperative cancellation handle.
        :param deadline: Monotonic acquisition deadline.
        """
        control.check()
        payload = self._objects_by_key[(template.bucket, template.key)]
        chunk_size = 4096
        for offset in range(0, len(payload), chunk_size):
            control.check()
            yield payload[offset : offset + chunk_size]


def _canonical_ebm_records(
    lot_count: int = 8,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Generate deterministic EBM FDC and Wafer records with distinct per-lot signals.

    :param lot_count: Number of synthetic lots.
    :return: Tuple of ``(fdc_traces, wafer_targets)``.
    """
    fdc, wafers = raw_records(lot_count=lot_count)
    for trace in fdc:
        amplitude = 1.0 + int(str(trace["lot_id"]).rsplit("-", 1)[1]) / 5.0
        for point in trace["observations"]:
            point["value"] *= amplitude
    for target in wafers:
        target["cdf_target"] = float(target["cdf_target"]) / 2.0
    return fdc, wafers


def _fdc_native_rows(traces: list[dict[str, Any]]) -> list[tuple[Any, ...]]:
    """Flatten canonical FDC traces into Oracle native tabular row tuples.

    :param traces: Canonical EBM FDC trace documents.
    :return: Ordered list of Oracle row tuples matching ``ORACLE_FDC_COLUMNS``.
    """
    rows: list[tuple[Any, ...]] = []
    for trace in traces:
        for point in trace["observations"]:
            rows.append(
                (
                    trace["lot_id"],
                    trace["recipe_id"],
                    int(trace["segment_id"]),
                    trace["signal"],
                    trace["pad"],
                    datetime.fromisoformat(str(point["timestamp"])),
                    float(point["value"]),
                )
            )
    return rows


def _wafer_native_rows(wafers: list[dict[str, Any]]) -> list[tuple[Any, ...]]:
    """Flatten canonical Wafer targets into Oracle native tabular row tuples.

    :param wafers: Canonical EBM Wafer target documents.
    :return: Ordered list of Oracle row tuples matching ``ORACLE_WAFER_COLUMNS``.
    """
    rows: list[tuple[Any, ...]] = []
    for wafer in wafers:
        pad_counts = [Decimal(str(v)) for v in wafer["pad_counts"]]
        rows.append(
            (
                wafer["sample_id"],
                wafer["lot_id"],
                wafer["recipe_id"],
                int(wafer["segment_id"]),
                wafer["wafer_id"],
                datetime.fromisoformat(str(wafer["event_time"])),
                datetime.fromisoformat(str(wafer["available_at"])),
                Decimal(str(wafer["cdf_target"])),
                *pad_counts,
            )
        )
    return rows


def _wafer_native_jsonl(wafers: list[dict[str, Any]]) -> bytes:
    """Serialize canonical Wafer targets as native tabular JSONL for S3 acquisition.

    :param wafers: Canonical EBM Wafer target documents.
    :return: UTF-8 encoded JSONL payload bytes.
    """
    native_docs = []
    for wafer in wafers:
        doc: dict[str, Any] = {
            "sample_id": wafer["sample_id"],
            "lot_id": wafer["lot_id"],
            "recipe_id": wafer["recipe_id"],
            "segment_id": int(wafer["segment_id"]),
            "wafer_id": wafer["wafer_id"],
            "event_time": wafer["event_time"],
            "available_at": wafer["available_at"],
            "cdf_target": str(wafer["cdf_target"]),
        }
        for idx, count in enumerate(wafer["pad_counts"], start=1):
            doc[f"pad_count_{idx}"] = str(count)
        native_docs.append(doc)
    return jsonl(native_docs)


def _fdc_native_jsonl(traces: list[dict[str, Any]]) -> bytes:
    """Serialize canonical FDC traces as native tabular JSONL for S3 acquisition.

    :param traces: Canonical EBM FDC trace documents.
    :return: UTF-8 encoded JSONL payload bytes.
    """
    native_docs = []
    for trace in traces:
        for point in trace["observations"]:
            native_docs.append(
                {
                    "lot_id": trace["lot_id"],
                    "recipe_id": trace["recipe_id"],
                    "segment_id": int(trace["segment_id"]),
                    "signal": trace["signal"],
                    "pad": trace["pad"],
                    "observed_at": point["timestamp"],
                    "value": str(point["value"]),
                }
            )
    return jsonl(native_docs)


def _private_file(path: Path, data: bytes) -> Path:
    path.touch(mode=0o600)
    path.write_bytes(data)
    return path


def _build_platform(root: Path) -> Any:
    """Construct isolated SQLite-backed ML platform components with engineering policy.

    :param root: Disposable test directory.
    :return: Platform components bundle.
    """
    root.mkdir(parents=True, exist_ok=True)
    settings = MLSettings(
        database_url=f"sqlite:///{root / 'platform.db'}",
        dataset_root=root / "datasets",
        artifact_root=root / "artifacts",
        execution_root=root / "executions",
        ebm_quality_policy_json=canonical_json(ENGINEERING_QUALITY_POLICY),
    )
    components = build_components(settings)
    metadata.create_all(components.database.engine)
    return components


def _run_dataset_build(
    components: Any,
    ingress_jobs: Any,
    raw_root: Path,
    actor: Actor,
    dataset_id: str,
    version: str,
    fdc_snapshot: RawSnapshot,
    wafer_snapshot: RawSnapshot,
    *,
    builder_version: str = EBM_NATIVE_BUILDER_VERSION,
) -> Any:
    """Execute the durable Dataset Build worker against two published Raw Snapshots.

    :param components: Platform components bundle.
    :param ingress_jobs: Ingestion job repository for snapshot lookup.
    :param raw_root: Root directory containing published Raw Snapshots.
    :param actor: Authorized dataset-management actor.
    :param dataset_id: Target dataset identifier.
    :param version: Target immutable dataset version.
    :param fdc_snapshot: Authoritative FDC Raw Snapshot.
    :param wafer_snapshot: Authoritative Wafer Raw Snapshot.
    :param builder_version: EBM Dataset Builder version (1.0.0 canonical, 1.1.0 native).
    :return: Registered ``DatasetVersion`` and completed ``DatasetBuildJob``.
    """
    jobs_repo = SQLDatasetBuildJobs(components.database)
    catalog = SQLDatasetCatalog(components.database, components.settings.dataset_root)
    service = DatasetBuildService(jobs_repo, ingress_jobs)
    spec = DatasetBuildSpec(
        builder_id=EBM_DATASET_BUILDER_ID,
        builder_version=builder_version,
        dataset_id=dataset_id,
        version=version,
        inputs=(
            EBMRawSnapshotReference("fdc", fdc_snapshot.snapshot_id, fdc_snapshot.manifest_digest),
            EBMRawSnapshotReference(
                "wafer", wafer_snapshot.snapshot_id, wafer_snapshot.manifest_digest
            ),
        ),
        config=EBMDatasetBuilderConfig("recipe-a", 1, split_seed=17),
    )
    job = service.submit(actor, f"build-{uuid4().hex[:8]}", spec)
    worker = build_worker(components.settings, jobs_repo, raw_root, lambda _tenant, _actor: actor)
    ran_id = worker.run_once(job_id=job.job_id)
    assert ran_id == job.job_id
    completed = jobs_repo.get(actor, job.job_id)
    assert completed is not None and completed.state == "SUCCEEDED", completed
    registered = catalog.resolve(actor, dataset_id, version)
    return registered, completed


@pytest.mark.parametrize("scenario_id", ["DATA-01", "DATA-02", "DATA-03"])
def test_provider_convergence_to_ebm_dataset_build(tmp_path, monkeypatch, scenario_id):
    """Qualify DATA-01 (File), DATA-02 (Oracle), and DATA-03 (S3) Raw Snapshot convergence."""
    allow_synthetic_clients_without_sdk(monkeypatch)
    components = _build_platform(tmp_path)
    raw_root = tmp_path / "raw-snapshots"
    fdc, wafers = _canonical_ebm_records(lot_count=6)
    tenant = f"tenant-{scenario_id.lower()}"
    actor = Actor(
        tenant,
        "data-scientist",
        frozenset(
            {
                "ml:source:manage",
                "ml:ingest",
                "ml:ingestion:read",
                "ml:dataset:manage",
                "ml:dataset:read",
            }
        ),
    )

    try:
        if scenario_id == "DATA-01":
            inbox = tmp_path / "inbox"
            inbox.mkdir()
            (inbox / "fdc.jsonl").write_bytes(jsonl(fdc))
            (inbox / "wafer.jsonl").write_bytes(jsonl(wafers))
            ingress = build_ingestion(
                IngestionSettings(
                    database_url=components.settings.database_url,
                    raw_root=raw_root,
                    file_roots=(("inbox", inbox),),
                ),
                database=components.database,
            )
            snaps = {}
            for role in ("fdc", "wafer"):
                source = SourceDefinition(
                    f"file-{role}",
                    "v1",
                    tenant,
                    "file",
                    "1",
                    canonical_json({"root_key": "inbox", "relative_path": f"{role}.jsonl"}),
                    allowed_actor_ids=(actor.actor_id,),
                )
                ingress.sources.register(actor, source)
                job = ingress.service.submit(
                    actor, f"job-{role}", IngestionRequest(source.source_id, "v1")
                )
                assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
                snaps[role] = ingress.service.result(actor, job.job_id)
            dataset, build_job = _run_dataset_build(
                components,
                ingress.jobs,
                raw_root,
                actor,
                "ebm-data01",
                "v1",
                snaps["fdc"],
                snaps["wafer"],
                builder_version=EBM_DATASET_BUILDER_VERSION,
            )
            ingress.close()
        elif scenario_id == "DATA-02":
            pw = _private_file(tmp_path / "oracle-pw", b"synthetic-oracle-password")
            conn = oracle_contract.ConnectionConfig(
                "oracle-reader", "oracle.example.test", 2484, "APP", "READER", pw
            )
            fdc_tpl = oracle_contract.Template(
                "fdc-rows",
                conn.reference,
                "APP",
                "FDC_OBSERVATIONS",
                ORACLE_FDC_COLUMNS,
                ("LOT_ID", "SIGNAL", "PAD", "OBSERVED_AT"),
                1001,
            )
            wafer_tpl = oracle_contract.Template(
                "wafer-rows",
                conn.reference,
                "APP",
                "WAFER_TARGETS",
                ORACLE_WAFER_COLUMNS,
                ("SAMPLE_ID",),
                1002,
            )
            ora_client = ControlledOracleClient(
                {"fdc-rows": _fdc_native_rows(fdc), "wafer-rows": _wafer_native_rows(wafers)}
            )
            monkeypatch.setattr(
                "src.infrastructure.ingestion.adapters.oracle.client.OracleSQLClient",
                lambda: ora_client,
            )
            from dataclasses import asdict

            from tests.ml.ingestion.multi_source_fixture import write_private_json

            conn_row = asdict(conn)
            conn_ref = conn_row.pop("reference")
            enr_file = tmp_path / "oracle-enr.json"
            pol_file = tmp_path / "oracle-pol.json"
            tpl_rows = {}
            grants_list = []
            for tpl in (fdc_tpl, wafer_tpl):
                row = asdict(tpl)
                ref = row.pop("reference")
                tpl_rows[ref] = row
                grants_list.append(
                    {
                        "tenant_id": tenant,
                        "manager_ids": [actor.actor_id],
                        "actor_ids": [actor.actor_id],
                        "adapter_type": "oracle-sql",
                        "adapter_version": "1",
                        "connection_ref": conn_ref,
                        "template_ref": ref,
                        "template_digest": tpl.digest(conn),
                        "limits": ExtractionLimits().to_dict(),
                    }
                )
            write_private_json(
                enr_file,
                {
                    "contract": "oracle-ingestion-enrollment-v1",
                    "connections": {conn_ref: conn_row},
                    "templates": tpl_rows,
                },
            )
            write_private_json(
                pol_file, {"contract": "exact-source-access-v1", "grants": grants_list}
            )
            from bootstrap.ingestion_wiring import ExactSourceEnrollment

            ingress = build_ingestion(
                IngestionSettings(
                    database_url=components.settings.database_url,
                    raw_root=raw_root,
                    oracle=ExactSourceEnrollment(True, enr_file, pol_file),
                ),
                database=components.database,
            )
            snaps = {}
            for role, tpl in (("fdc", fdc_tpl), ("wafer", wafer_tpl)):
                source = SourceDefinition(
                    f"oracle-{role}",
                    "v1",
                    tenant,
                    "oracle-sql",
                    "1",
                    canonical_json(
                        {
                            "template_ref": tpl.reference,
                            "template_digest": tpl.digest(conn),
                            "serialization_version": oracle_contract.SERIALIZATION,
                        }
                    ),
                    allowed_actor_ids=(actor.actor_id,),
                )
                ingress.sources.register(actor, source)
                job = ingress.service.submit(
                    actor, f"oracle-{role}", IngestionRequest(source.source_id, "v1")
                )
                assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
                snaps[role] = ingress.service.result(actor, job.job_id)
                assert snaps[role].source_revision.startswith(f"oracle:scn:{tpl.scn}:")
            dataset, build_job = _run_dataset_build(
                components,
                ingress.jobs,
                raw_root,
                actor,
                "ebm-data02",
                "v1",
                snaps["fdc"],
                snaps["wafer"],
                builder_version=EBM_NATIVE_BUILDER_VERSION,
            )
            ingress.close()
        else:
            ak = _private_file(tmp_path / "s3-ak", b"synthetic-s3-key")
            sk = _private_file(tmp_path / "s3-sk", b"synthetic-s3-secret")
            conn = s3_contract.ConnectionConfig(
                "s3-reader",
                "https://s3.example.test",
                "us-east-1",
                "path",
                "reader",
                ak,
                sk,
            )
            fdc_bytes = _fdc_native_jsonl(fdc)
            wafer_bytes = _wafer_native_jsonl(wafers)
            fdc_tpl = s3_contract.Template(
                "s3-fdc",
                conn.reference,
                "ebm-bucket",
                "fdc/native.jsonl",
                "content",
                expected_sha256=hashlib.sha256(fdc_bytes).hexdigest(),
            )
            wafer_tpl = s3_contract.Template(
                "s3-wafer",
                conn.reference,
                "ebm-bucket",
                "wafer/native.jsonl",
                "content",
                expected_sha256=hashlib.sha256(wafer_bytes).hexdigest(),
            )
            s3_client = ControlledS3Client(
                {
                    ("ebm-bucket", "fdc/native.jsonl"): fdc_bytes,
                    ("ebm-bucket", "wafer/native.jsonl"): wafer_bytes,
                }
            )
            monkeypatch.setattr(
                "src.infrastructure.ingestion.adapters.s3.worker.S3ObjectClient",
                lambda: s3_client,
            )
            from dataclasses import asdict

            from bootstrap.ingestion_wiring import ExactSourceEnrollment
            from tests.ml.ingestion.multi_source_fixture import write_private_json

            conn_row = asdict(conn)
            conn_ref = conn_row.pop("reference")
            enr_file = tmp_path / "s3-enr.json"
            pol_file = tmp_path / "s3-pol.json"
            tpl_rows = {}
            grants_list = []
            for tpl in (fdc_tpl, wafer_tpl):
                row = asdict(tpl)
                ref = row.pop("reference")
                tpl_rows[ref] = row
                grants_list.append(
                    {
                        "tenant_id": tenant,
                        "manager_ids": [actor.actor_id],
                        "actor_ids": [actor.actor_id],
                        "adapter_type": "s3-object",
                        "adapter_version": "1",
                        "connection_ref": conn_ref,
                        "template_ref": ref,
                        "template_digest": tpl.digest(conn),
                        "limits": ExtractionLimits().to_dict(),
                    }
                )
            write_private_json(
                enr_file,
                {
                    "contract": "s3-ingestion-enrollment-v1",
                    "connections": {conn_ref: conn_row},
                    "templates": tpl_rows,
                },
            )
            write_private_json(
                pol_file, {"contract": "exact-source-access-v1", "grants": grants_list}
            )
            ingress = build_ingestion(
                IngestionSettings(
                    database_url=components.settings.database_url,
                    raw_root=raw_root,
                    s3=ExactSourceEnrollment(True, enr_file, pol_file),
                ),
                database=components.database,
            )
            snaps = {}
            for role, tpl in (("fdc", fdc_tpl), ("wafer", wafer_tpl)):
                source = SourceDefinition(
                    f"s3-{role}",
                    "v1",
                    tenant,
                    "s3-object",
                    "1",
                    canonical_json(
                        {
                            "template_ref": tpl.reference,
                            "template_digest": tpl.digest(conn),
                            "serialization_version": s3_contract.SERIALIZATION,
                        }
                    ),
                    allowed_actor_ids=(actor.actor_id,),
                )
                ingress.sources.register(actor, source)
                job = ingress.service.submit(
                    actor, f"s3-{role}", IngestionRequest(source.source_id, "v1")
                )
                assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
                snaps[role] = ingress.service.result(actor, job.job_id)
                assert snaps[role].source_revision.startswith("s3:content:")
            dataset, build_job = _run_dataset_build(
                components,
                ingress.jobs,
                raw_root,
                actor,
                "ebm-data03",
                "v1",
                snaps["fdc"],
                snaps["wafer"],
                builder_version=EBM_NATIVE_BUILDER_VERSION,
            )
            ingress.close()

        assert build_job.content_digest == dataset.content_digest
        loaded = EBMFileDatasetSource(components.settings.dataset_root).load(
            {"snapshot_ref": dataset.snapshot_ref, "content_digest": dataset.content_digest}
        )
        assert loaded.spectrograms.shape == (12, *EBM_FEATURE_SHAPE)
        assert len(loaded.metadata.samples) == 12
    finally:
        components.database.close()


async def _run_data04_cross_provider_full_ml_lifecycle(
    root: Path,
    monkeypatch: pytest.MonkeyPatch,
    tenant: str,
) -> dict[str, Any]:
    """Execute DATA-04 (Oracle FDC + S3 Wafer) through real CPU EBM training & serving.

    :param root: Isolated workspace directory.
    :param monkeypatch: Pytest monkeypatch fixture.
    :param tenant: Tenant identifier for this isolated execution.
    :return: Complete verified immutable lineage dictionary.
    """
    allow_synthetic_clients_without_sdk(monkeypatch)
    components = _build_platform(root)
    raw_root = root / "raw-snapshots"
    fdc, wafers = _canonical_ebm_records(lot_count=10)

    # Distinct role-separated identities (Section 13.3).
    source_manager = Actor(
        tenant, "source-manager", frozenset({"ml:catalog:read", "ml:source:manage"})
    )
    data_scientist = Actor(
        tenant,
        "data-scientist",
        frozenset(
            {
                "ml:ingest",
                "ml:ingestion:read",
                "ml:dataset:manage",
                "ml:dataset:read",
                "ml:train",
                "ml:model:read",
            }
        ),
    )
    model_reviewer = Actor(
        tenant, "model-reviewer", frozenset({"ml:model:read", "ml:model:approve"})
    )
    deployment_operator = Actor(
        tenant, "deployment-operator", frozenset({"ml:deploy", "ml:deployment:read"})
    )
    inference_consumer = Actor(tenant, "inference-consumer", frozenset({"ml:predict"}))
    other_tenant = Actor("other-tenant", "outsider", frozenset({"ml:predict", "ml:ingest"}))

    identity = RoleIdentity(
        {
            "mgr": source_manager,
            "ds": data_scientist,
            "rev": model_reviewer,
            "dep": deployment_operator,
            "inf": inference_consumer,
            "other": other_tenant,
        }
    )

    # Enroll Oracle FDC + S3 Wafer via exact policy files.
    oracle_pw = _private_file(root / "oracle-pw", b"synthetic-oracle-password")
    oracle_conn = oracle_contract.ConnectionConfig(
        "oracle-fdc-conn", "oracle.example.test", 2484, "APP", "FDC_READER", oracle_pw
    )
    oracle_tpl = oracle_contract.Template(
        "oracle-fdc-template",
        oracle_conn.reference,
        "APP",
        "FDC_OBSERVATIONS",
        ORACLE_FDC_COLUMNS,
        ("LOT_ID", "SIGNAL", "PAD", "OBSERVED_AT"),
        42001,
    )
    oracle_enrollment, oracle_grant = exact_enrollment(
        root,
        "oracle-sql",
        oracle_conn,
        oracle_tpl,
        tenant,
        source_manager.actor_id,
        data_scientist.actor_id,
    )

    s3_ak = _private_file(root / "s3-ak", b"synthetic-s3-key")
    s3_sk = _private_file(root / "s3-sk", b"synthetic-s3-secret")
    s3_conn = s3_contract.ConnectionConfig(
        "s3-wafer-conn",
        "https://s3.example.test",
        "us-east-1",
        "path",
        "wafer-reader",
        s3_ak,
        s3_sk,
    )
    wafer_bytes = _wafer_native_jsonl(wafers)
    wafer_sha = hashlib.sha256(wafer_bytes).hexdigest()
    s3_tpl = s3_contract.Template(
        "s3-wafer-template",
        s3_conn.reference,
        "wafer-bucket",
        "ebm/wafer-targets.jsonl",
        "content",
        expected_sha256=wafer_sha,
    )
    s3_enrollment, s3_grant = exact_enrollment(
        root,
        "s3-object",
        s3_conn,
        s3_tpl,
        tenant,
        source_manager.actor_id,
        data_scientist.actor_id,
    )

    store = LocalRawSnapshotStore(raw_root)
    oracle_client = ControlledOracleClient({"oracle-fdc-template": _fdc_native_rows(fdc)})
    s3_client = ControlledS3Client({("wafer-bucket", "ebm/wafer-targets.jsonl"): wafer_bytes})
    monkeypatch.setattr(
        "src.infrastructure.ingestion.adapters.oracle.client.OracleSQLClient",
        lambda: oracle_client,
    )
    monkeypatch.setattr(
        "src.infrastructure.ingestion.adapters.s3.worker.S3ObjectClient",
        lambda: s3_client,
    )

    ingress = build_ingestion(
        IngestionSettings(
            database_url=components.settings.database_url,
            raw_root=raw_root,
            oracle=oracle_enrollment,
            s3=s3_enrollment,
        ),
        database=components.database,
    )

    app = create_management_app(
        services=components.services,
        identity=identity,
        ingestion_service=ingress.service,
        source_management=ingress.source_management,
    )

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://management"
        ) as http:
            mgr_h = {"Authorization": "Bearer mgr"}
            ds_h = {"Authorization": "Bearer ds"}
            rev_h = {"Authorization": "Bearer rev"}
            dep_h = {"Authorization": "Bearer dep"}

            # 1. Governed connection & template discovery + digest verification.
            o_conns = await http.get(
                "/api/v1/ingestion/connections",
                params={"adapter_type": "oracle-sql"},
                headers=mgr_h,
            )
            assert o_conns.status_code == 200
            assert o_conns.json() == [{"connection_ref": "oracle-fdc-conn"}]

            o_tpls = await http.get(
                "/api/v1/ingestion/templates",
                params={"adapter_type": "oracle-sql", "connection_ref": "oracle-fdc-conn"},
                headers=mgr_h,
            )
            assert o_tpls.status_code == 200
            assert o_tpls.json()[0]["template_digest"] == oracle_grant["template_digest"]

            s_tpls = await http.get(
                "/api/v1/ingestion/templates",
                params={"adapter_type": "s3-object", "connection_ref": "s3-wafer-conn"},
                headers=mgr_h,
            )
            assert s_tpls.status_code == 200
            assert s_tpls.json()[0]["template_digest"] == s3_grant["template_digest"]

            # Negative: data_scientist cannot register sources (403).
            denied_reg = await http.post(
                "/api/v1/ingestion/sources",
                headers=ds_h,
                json={
                    "source_id": "denied-src",
                    "version": "v1",
                    "adapter_type": "oracle-sql",
                    "connection_ref": "oracle-fdc-conn",
                    "template_ref": "oracle-fdc-template",
                    "expected_template_digest": oracle_grant["template_digest"],
                    "allowed_actor_ids": [data_scientist.actor_id],
                },
            )
            assert denied_reg.status_code == 403

            # Negative: stale template digest is rejected.
            stale_reg = await http.post(
                "/api/v1/ingestion/sources",
                headers=mgr_h,
                json={
                    "source_id": "stale-src",
                    "version": "v1",
                    "adapter_type": "oracle-sql",
                    "connection_ref": "oracle-fdc-conn",
                    "template_ref": "oracle-fdc-template",
                    "expected_template_digest": "0" * 64,
                    "allowed_actor_ids": [data_scientist.actor_id],
                },
            )
            assert stale_reg.status_code in {400, 409}

            # 2. Register Oracle FDC & S3 Wafer immutable SourceDefinitions.
            reg_oracle = await http.post(
                "/api/v1/ingestion/sources",
                headers=mgr_h,
                json={
                    "source_id": "oracle-fdc",
                    "version": "v1",
                    "adapter_type": "oracle-sql",
                    "connection_ref": "oracle-fdc-conn",
                    "template_ref": "oracle-fdc-template",
                    "expected_template_digest": oracle_grant["template_digest"],
                    "allowed_actor_ids": [data_scientist.actor_id],
                },
            )
            assert reg_oracle.status_code == 201, reg_oracle.text

            reg_s3 = await http.post(
                "/api/v1/ingestion/sources",
                headers=mgr_h,
                json={
                    "source_id": "s3-wafer",
                    "version": "v1",
                    "adapter_type": "s3-object",
                    "connection_ref": "s3-wafer-conn",
                    "template_ref": "s3-wafer-template",
                    "expected_template_digest": s3_grant["template_digest"],
                    "allowed_actor_ids": [data_scientist.actor_id],
                },
            )
            assert reg_s3.status_code == 201, reg_s3.text

            # Readback via available-sources as data_scientist.
            avail = await http.get("/api/v1/ingestion/available-sources", headers=ds_h)
            assert avail.status_code == 200
            avail_ids = {item["source_id"] for item in avail.json()["items"]}
            assert {"oracle-fdc", "s3-wafer"} <= avail_ids

            # 3. Submit authorized ingestion jobs & run supervisor worker.
            job_o = await http.post(
                "/api/v1/ingestion/jobs",
                headers={**ds_h, "Idempotency-Key": f"ing-oracle-{tenant}"},
                json={"source_id": "oracle-fdc", "source_version": "v1"},
            )
            assert job_o.status_code == 202, job_o.text
            job_o_id = job_o.json()["job_id"]

            job_s = await http.post(
                "/api/v1/ingestion/jobs",
                headers={**ds_h, "Idempotency-Key": f"ing-s3-{tenant}"},
                json={"source_id": "s3-wafer", "source_version": "v1"},
            )
            assert job_s.status_code == 202, job_s.text
            job_s_id = job_s.json()["job_id"]

            supervisor = ingress.supervisor()
            assert supervisor.run_once(job_id=job_o_id).state == "PUBLISHED"
            assert supervisor.run_once(job_id=job_s_id).state == "PUBLISHED"

            fdc_snap = ingress.service.result(data_scientist, job_o_id)
            wafer_snap = ingress.service.result(data_scientist, job_s_id)
            assert fdc_snap.tenant_id == tenant
            assert fdc_snap.source_revision == (
                f"oracle:scn:42001:{oracle_grant['template_digest']}"
            )
            assert wafer_snap.source_revision.startswith("s3:content:")
            assert wafer_snap.content_digest == wafer_sha
            assert store.verify(fdc_snap) == fdc_snap
            assert store.verify(wafer_snap) == wafer_snap

            # 4. Cross-provider EBM Dataset Build (Oracle FDC + S3 Wafer -> ONE DatasetVersion).
            dataset, build_job = _run_dataset_build(
                components,
                ingress.jobs,
                raw_root,
                data_scientist,
                "cross-provider-ebm",
                "v1",
                fdc_snap,
                wafer_snap,
                builder_version=EBM_NATIVE_BUILDER_VERSION,
            )
            loaded = EBMFileDatasetSource(components.settings.dataset_root).load(
                {"snapshot_ref": dataset.snapshot_ref, "content_digest": dataset.content_digest}
            )
            assert loaded.spectrograms.shape == (20, *EBM_FEATURE_SHAPE)

            # 5. Real CPU EBM Training against the cross-provider DatasetVersion (M6).
            train_resp = await http.post(
                "/api/v1/training/jobs",
                headers={**ds_h, "Idempotency-Key": f"train-{tenant}"},
                json={"spec": ebm_intent(dataset_id="cross-provider-ebm", version="v1")},
            )
            assert train_resp.status_code == 202, train_resp.text
            train_job_id = train_resp.json()["job_id"]

            outbox_cmd = SQLOutboxRepository(components.database).lease(1)[0].command
            components.supervisor().execute(outbox_cmd)

            trained = (await http.get(train_resp.json()["status_url"], headers=ds_h)).json()
            assert trained["state"] == "SUCCEEDED", trained
            binding_id = trained["model_binding_id"]
            binding = components.registry.get_model(data_scientist, binding_id)
            manifest = json.loads((Path(binding.artifact_ref) / "manifest.json").read_text())
            assert manifest["lineage"]["dataset_digest"] == dataset.content_digest
            assert manifest["producer"]["job_id"] == train_job_id

            evals = (
                await http.get(
                    f"/api/v1/model_registry/bindings/{binding_id}/evaluations",
                    headers=rev_h,
                )
            ).json()
            (evaluation,) = evals
            assert evaluation["decision"] == "APPROVED_BY_POLICY"
            assert evaluation["dataset_digest"] == dataset.content_digest

            # 6. Separation of duties: data_scientist cannot approve or deploy.
            ds_approve = await http.post(
                f"/api/v1/model_registry/bindings/{binding_id}/approvals",
                headers=ds_h,
                json={"evaluation_id": evaluation["evaluation_id"], "environment": "dev"},
            )
            assert ds_approve.status_code == 403

            approved = await http.post(
                f"/api/v1/model_registry/bindings/{binding_id}/approvals",
                headers=rev_h,
                json={"evaluation_id": evaluation["evaluation_id"], "environment": "dev"},
            )
            assert approved.status_code == 201, approved.text
            approval_id = approved.json()["approval_id"]

            ds_deploy = await http.post(
                "/api/v1/deployments",
                headers=ds_h,
                json={
                    "endpoint_id": "cross-provider-ebm",
                    "model_binding_id": binding_id,
                    "approval_id": approval_id,
                },
            )
            assert ds_deploy.status_code == 403

            created = await http.post(
                "/api/v1/deployments",
                headers=dep_h,
                json={
                    "endpoint_id": "cross-provider-ebm",
                    "model_binding_id": binding_id,
                    "approval_id": approval_id,
                },
            )
            assert created.status_code == 202, created.text
            deployment_id = created.json()["deployment_id"]

        # 7. Serving readiness and prediction with independent consumer identity.
        deployment = components.deployments.get(deployment_operator, deployment_id)
        spec_path = root / "serving.json"
        spec_path.write_text(deployment.spec_json)
        monkeypatch.setenv("ML_ARTIFACT_ROOT", str(components.settings.artifact_root))
        monkeypatch.setenv("ML_CODE_REVISION", components.settings.code_revision)
        monkeypatch.setenv("ML_IMAGE_DIGEST", components.settings.image_digest)

        values = np.random.default_rng(42).uniform(0, 3, (1, *EBM_FEATURE_SHAPE)).astype(np.float32)
        payload = {
            "schema_version": "ebm-spectrogram-input-v1",
            "endpoint_id": "cross-provider-ebm",
            "signal_order": list(EBM_SIGNAL_ORDER),
            "pad_order": list(EBM_PAD_ORDER),
            "instances": [{"features": values[0].tolist()}],
        }
        runtime = EBMRuntime(
            Path(binding.artifact_ref),
            binding.manifest_digest,
            build_ebm_cnn,
            expected_code_digest=components.settings.code_revision,
        )
        try:
            expected_preds = runtime.predict(
                values, signal_order=EBM_SIGNAL_ORDER, pad_order=EBM_PAD_ORDER
            )
        finally:
            runtime.close()

        serving = create_serving_app(
            spec_path=spec_path, expected_digest=deployment.spec_digest, identity=identity
        )
        async with (
            serving.router.lifespan_context(serving),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(serving), base_url="http://serving"
            ) as srv,
        ):
            ready = await srv.get("/health/ready")
            assert ready.status_code == 200 and ready.json()["ready"] is True
            assert ready.json()["manifest_digest"] == binding.manifest_digest

            pred = await srv.post(
                "/api/v1/prediction/predict",
                headers={"Authorization": "Bearer inf", "Content-Type": "application/json"},
                content=json.dumps(payload).encode(),
            )
            assert pred.status_code == 200, pred.text
            body = pred.json()
            assert body["predictions"] == expected_preds
            assert body["provenance"]["model_version"] == binding.version
            assert body["provenance"]["deployment_id"] == deployment.deployment_id
            assert body["request_id"] == pred.headers["x-request-id"]

            # Unauthorized cross-tenant prediction rejected.
            denied = await srv.post(
                "/api/v1/prediction/predict",
                headers={"Authorization": "Bearer other", "Content-Type": "application/json"},
                content=json.dumps(payload).encode(),
            )
            assert denied.status_code == 404

        return {
            "tenant": tenant,
            "oracle_template_digest": oracle_grant["template_digest"],
            "s3_template_digest": s3_grant["template_digest"],
            "oracle_job_id": job_o_id,
            "s3_job_id": job_s_id,
            "fdc_snapshot_id": fdc_snap.snapshot_id,
            "fdc_manifest_digest": fdc_snap.manifest_digest,
            "wafer_snapshot_id": wafer_snap.snapshot_id,
            "wafer_manifest_digest": wafer_snap.manifest_digest,
            "dataset_build_job_id": build_job.job_id,
            "dataset_digest": dataset.content_digest,
            "training_job_id": train_job_id,
            "model_binding_id": binding_id,
            "model_manifest_digest": binding.manifest_digest,
            "evaluation_id": evaluation["evaluation_id"],
            "approval_id": approval_id,
            "deployment_id": deployment_id,
            "prediction_request_id": body["request_id"],
        }
    finally:
        ingress.close()
        components.database.close()


@pytest.mark.torch
@pytest.mark.asyncio
async def test_data04_cross_provider_full_ml_lifecycle_and_isolated_repeat(tmp_path, monkeypatch):
    """Qualify DATA-04 + M6 end-to-end lineage and fresh isolated reproducibility."""
    pytest.importorskip("torch")
    run_one = await _run_data04_cross_provider_full_ml_lifecycle(
        tmp_path / "run-1", monkeypatch, "tenant-die-run1"
    )
    run_two = await _run_data04_cross_provider_full_ml_lifecycle(
        tmp_path / "run-2", monkeypatch, "tenant-die-run2"
    )
    # Fresh isolated repeat produces independent immutable resource identities
    # while converging on identical deterministic dataset content.
    assert run_one["fdc_snapshot_id"] != run_two["fdc_snapshot_id"]
    assert run_one["wafer_snapshot_id"] != run_two["wafer_snapshot_id"]
    assert run_one["training_job_id"] != run_two["training_job_id"]
    assert run_one["model_binding_id"] != run_two["model_binding_id"]
    assert run_one["deployment_id"] != run_two["deployment_id"]
    assert run_one["dataset_digest"] == run_two["dataset_digest"]


def test_m5_negative_cases_authorization_revocation_tampering_and_schema(tmp_path, monkeypatch):
    """Qualify F14, F15, F16: cross-tenant, revocation, content mismatch, invalid manifest."""
    allow_synthetic_clients_without_sdk(monkeypatch)
    components = _build_platform(tmp_path)
    raw_root = tmp_path / "raw"
    tenant_a = "tenant-a"
    tenant_b = "tenant-b"
    actor_a = Actor(
        tenant_a,
        "actor-a",
        frozenset({"ml:source:manage", "ml:ingest", "ml:ingestion:read", "ml:dataset:manage"}),
    )
    actor_b = Actor(
        tenant_b,
        "actor-b",
        frozenset({"ml:source:manage", "ml:ingest", "ml:ingestion:read", "ml:dataset:manage"}),
    )

    try:
        # 1. Unsupported Oracle column kind is rejected (F15/Section 12.7).
        with pytest.raises(SourceRejected):
            oracle_contract.Column("BAD_COL", "bad_col", "blob")

        # 2. S3 expected-content mismatch is rejected with SourceChanged.
        ak = _private_file(tmp_path / "s3-ak", b"k")
        sk = _private_file(tmp_path / "s3-sk", b"s")
        conn = s3_contract.ConnectionConfig(
            "s3-neg", "https://s3.example.test", "us-east-1", "path", "reader", ak, sk
        )
        good_bytes = b'{"id":1}\n'
        tampered_bytes = b'{"id":2}\n'
        tpl = s3_contract.Template(
            "s3-neg-tpl",
            conn.reference,
            "bucket",
            "obj.jsonl",
            "content",
            expected_sha256=hashlib.sha256(good_bytes).hexdigest(),
        )
        s3_enr, grant = exact_enrollment(
            tmp_path, "s3-object", conn, tpl, tenant_a, actor_a.actor_id, actor_a.actor_id
        )
        store = LocalRawSnapshotStore(raw_root)
        adapter = S3ObjectBatchAdapter(
            (conn,), (tpl,), ControlledS3Client({("bucket", "obj.jsonl"): tampered_bytes}), store
        )
        from tests.ml.ingestion.test_file_adapter import Control, extraction

        with pytest.raises(SourceChanged):
            adapter.acquire(
                extraction(
                    source_type="s3-object",
                    config={
                        "template_ref": tpl.reference,
                        "template_digest": grant["template_digest"],
                        "serialization_version": s3_contract.SERIALIZATION,
                    },
                ),
                Control(),
            )

        # 3. Revoked policy before acquisition rejects job execution.
        good_s3_client = ControlledS3Client({("bucket", "obj.jsonl"): good_bytes})
        monkeypatch.setattr(
            "src.infrastructure.ingestion.adapters.s3.worker.S3ObjectClient",
            lambda: good_s3_client,
        )
        ingress = build_ingestion(
            IngestionSettings(
                database_url=components.settings.database_url,
                raw_root=raw_root,
                s3=s3_enr,
            ),
            database=components.database,
        )
        src = SourceDefinition(
            "s3-revoked",
            "v1",
            tenant_a,
            "s3-object",
            "1",
            canonical_json(
                {
                    "template_ref": tpl.reference,
                    "template_digest": grant["template_digest"],
                    "serialization_version": s3_contract.SERIALIZATION,
                }
            ),
            allowed_actor_ids=(actor_a.actor_id,),
        )
        ingress.sources.register(actor_a, src)
        job = ingress.service.submit(actor_a, "rev-job", IngestionRequest("s3-revoked", "v1"))

        # Revoke all grants before worker runs.
        replace_grants(s3_enr)
        failed = ingress.supervisor().run_once(job_id=job.job_id)
        assert failed is not None and failed.state == "FAILED"

        # 4. Cross-tenant source use is rejected.
        with pytest.raises((NotFound, Conflict, MLError)):
            ingress.service.submit(actor_b, "cross-tenant", IngestionRequest("s3-revoked", "v1"))

        # 5. Disabled source version is rejected.
        replace_grants(s3_enr, grant)
        disabled_src = replace(src, version="v2")
        ingress.sources.register(actor_a, disabled_src)
        ingress.source_management.set_enabled(actor_a, "s3-revoked", "v2", enabled=False)
        with pytest.raises((Conflict, MLError)):
            ingress.service.submit(actor_a, "disabled-job", IngestionRequest("s3-revoked", "v2"))

        # 6. Dataset Build with mismatched manifest digest fails closed (F16).
        job2 = ingress.service.submit(actor_a, "ok-job", IngestionRequest("s3-revoked", "v1"))
        assert ingress.supervisor().run_once(job_id=job2.job_id).state == "PUBLISHED"
        snap = ingress.service.result(actor_a, job2.job_id)
        bad_spec = DatasetBuildSpec(
            builder_id=EBM_DATASET_BUILDER_ID,
            builder_version=EBM_NATIVE_BUILDER_VERSION,
            dataset_id="bad-manifest-ds",
            version="v1",
            inputs=(
                EBMRawSnapshotReference("fdc", snap.snapshot_id, "f" * 64),
                EBMRawSnapshotReference("wafer", snap.snapshot_id + "-other", "f" * 64),
            ),
            config=EBMDatasetBuilderConfig("recipe-a", 1, split_seed=17),
        )
        jobs_repo = SQLDatasetBuildJobs(components.database)
        with pytest.raises((Conflict, MLError)):
            DatasetBuildService(jobs_repo, ingress.jobs).submit(actor_a, "bad-manifest", bad_spec)
        ingress.close()
    finally:
        components.database.close()
