import time
from dataclasses import replace
from pathlib import Path

import pytest
from sqlalchemy import update

from bootstrap.ingestion_wiring import build_ingestion
from src.domain.ingestion.errors import SourceRejected
from src.domain.ingestion.models import IngestionRequest
from src.domain.ml import IdempotencyConflict, NotFound, digest
from src.infrastructure.ingestion.adapters.databricks_sql import DatabricksSQLBatchAdapter
from src.infrastructure.ingestion.adapters.file_batch import FileBatchAdapter
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.persistence.schema import ingestion_jobs, raw_snapshots
from src.infrastructure.mlflow.transport import MLflowTransport
from src.infrastructure.persistence.ml_database import datasets, jobs
from tests.ml.ingestion.multi_source_fixture import (
    allow_synthetic_clients_without_sdk,
    exact_enrollment,
)
from tests.ml.ingestion.s3.conftest import CONTENT_DIGEST, PAYLOAD, request_for
from tests.ml.ingestion.s3.test_s3_adapter import MemoryClient
from tests.ml.ingestion.test_service import count_rows, ingress_environment


@pytest.mark.parametrize("case", ["published", "corrupt", "owner-replaced"])
def test_existing_sql_ingress_supervisor(
    components, actor, tmp_path, connection, template, monkeypatch, case
):
    def unexpected(*args, **kwargs):
        pytest.fail("S3 workflow invoked an unrelated dependency")

    monkeypatch.setattr(FileBatchAdapter, "acquire", unexpected)
    monkeypatch.setattr(DatabricksSQLBatchAdapter, "acquire", unexpected)
    monkeypatch.setattr(MLflowTransport, "call", unexpected)
    base, settings, operator, file_source, _ = ingress_environment(components, actor, tmp_path)
    source = replace(
        file_source,
        source_id="object-events",
        adapter_type="s3-object",
        configuration_json=request_for(connection, template).source.configuration_json,
    )

    class ReplacedOwnerClient(MemoryClient):
        def stream(self, connection, template, limits, control, deadline):
            self.calls.append((connection, template))
            yield PAYLOAD[:17]
            with base.database.transaction() as sql:
                sql.execute(
                    update(ingestion_jobs)
                    .where(ingestion_jobs.c.source_id == source.source_id)
                    .values(owner_token="replacement-owner")
                )
            until = time.monotonic() + 3
            while time.monotonic() < until:
                control.check()
                time.sleep(0.02)
            pytest.fail("Lease check did not observe the changed SQL owner")

    client = (
        ReplacedOwnerClient()
        if case == "owner-replaced"
        else MemoryClient((PAYLOAD.replace(b"2", b"3"),))
        if case == "corrupt"
        else MemoryClient()
    )
    from src.infrastructure.ingestion.adapters.s3 import worker

    allow_synthetic_clients_without_sdk(monkeypatch)
    monkeypatch.setattr(worker, "S3ObjectClient", lambda: client)
    enrollment, _ = exact_enrollment(
        tmp_path,
        "s3-object",
        connection,
        template,
        operator.tenant_id,
        operator.actor_id,
        operator.actor_id,
    )
    extended = build_ingestion(replace(settings, s3=enrollment), database=base.database)
    adapter = extended.registry.resolve("s3-object", "1")
    assert isinstance(adapter, S3ObjectBatchAdapter)
    try:
        assert type(extended.service) is type(base.service)
        with pytest.raises(SourceRejected):
            base.registry.resolve("s3-object", "1")
        assert extended.registry.resolve("s3-object", "1") is adapter
        with pytest.raises(SourceRejected):
            extended.registry.resolve("s3-object", "1", "incremental_extract")
        extended.registry.validate_source(source)
        registered, _ = extended.source_management.register(
            operator,
            source.source_id,
            source.version,
            {"connection_ref": connection.reference, "template_ref": template.reference},
            source.limits,
            source.allowed_actor_ids,
            adapter_type="s3-object",
        )
        assert registered == source
        counts = [count_rows(extended.database, table) for table in (datasets, jobs)]
        request = IngestionRequest(source.source_id, source.version)
        job = extended.service.submit(operator, "s3-workflow", request)
        assert job.state == "QUEUED"
        assert extended.service.submit(operator, "s3-workflow", request).job_id == job.job_id
        with pytest.raises(IdempotencyConflict):
            extended.service.submit(operator, "s3-workflow", replace(request, max_records=1))
        completed = extended.supervisor().run_once(job_id=job.job_id)
        assert completed is not None
        assert client.calls == [(connection, template)]
        if case == "published":
            assert completed.state == "PUBLISHED"
            snapshot = extended.service.result(operator, job.job_id)
            assert snapshot.tenant_id == operator.tenant_id
            assert (snapshot.snapshot_id, snapshot.job_id) == (job.snapshot_id, job.job_id)
            assert (snapshot.source_id, snapshot.source_version) == (
                source.source_id,
                source.version,
            )
            assert snapshot.source_configuration_digest == source.configuration_digest
            assert snapshot.content_digest == CONTENT_DIGEST
            assert snapshot.source_revision == "s3:content:" + digest(
                {
                    "template_digest": template.digest(connection),
                    "revision_mode": "content",
                    "evidence": CONTENT_DIGEST,
                }
            )
            assert (snapshot.record_count, snapshot.size_bytes) == (2, len(PAYLOAD))
            assert (
                snapshot.data_format == "jsonl" and snapshot.schema_version == "raw-json-object-v1"
            )
            assert extended.store.verify(snapshot) == snapshot
            manifest = Path(snapshot.snapshot_ref)
            assert (manifest.parent / "data.jsonl").read_bytes() == PAYLOAD
            for confidential in (
                b"SYNTHETIC",
                b"127.0.0.1",
                template.bucket.encode(),
                template.key.encode(),
            ):
                assert confidential not in manifest.read_bytes()
                assert confidential not in source.configuration_json.encode()
            with pytest.raises(NotFound):
                extended.service.snapshot(
                    replace(operator, tenant_id="other"), snapshot.snapshot_id
                )
            assert count_rows(extended.database, raw_snapshots) == 1
        else:
            if case == "owner-replaced":
                assert completed.owner_token == "replacement-owner"
                assert completed.state != "PUBLISHED"
            else:
                assert completed.state == "FAILED" and completed.error_code == "SOURCE_CHANGED"
            assert count_rows(extended.database, raw_snapshots) == 0
            assert not list(base.store.root.rglob("data.jsonl"))
        assert [count_rows(extended.database, table) for table in (datasets, jobs)] == counts
    finally:
        extended.close()
        base.close()
