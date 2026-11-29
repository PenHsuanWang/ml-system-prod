"""Real operator processes reject unsafe definitions and expose safe readiness."""

import json
import os
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from sqlalchemy import update

from src.domain.ingestion.models import IngestionRequest
from src.domain.ml import Unavailable
from src.infrastructure.ingestion.persistence.schema import raw_snapshots
from tests.ml.ingestion.test_service import ingress_environment


def cli(components, tmp_path, *arguments, database_url=None):
    return subprocess.run(
        [sys.executable, "-m", "bootstrap.ingestion_cli", *arguments],
        env={
            **os.environ,
            "ML_DATABASE_URL": database_url or components.settings.database_url,
            "ML_RAW_SNAPSHOT_ROOT": str(tmp_path / "raw"),
            "ML_DATABRICKS_ENABLED": "false",
            "ML_INGESTION_FILE_ROOTS_JSON": "{}",
        },
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )


@pytest.mark.parametrize("kind", ["fifo", "symlink", "oversize", "malformed"])
def test_operator_definition_is_regular_bounded_and_errors_are_sanitized(
    components, tmp_path, kind
):
    definition = tmp_path / "definition.json"
    if kind == "fifo":
        os.mkfifo(definition)
    elif kind == "symlink":
        other = tmp_path / "private.json"
        other.write_text("SECRET-MARKER")
        definition.symlink_to(other)
    elif kind == "oversize":
        definition.write_bytes(b" " * 65537)
    else:
        definition.write_text('{"SECRET-MARKER":')
    result = cli(
        components,
        tmp_path,
        "register-source",
        "--definition-path",
        str(definition),
        "--tenant-id",
        "tenant-one",
    )
    assert result.returncode == 1
    assert json.loads(result.stderr) == {"error": "INGESTION_COMMAND_FAILED"}
    assert "SECRET-MARKER" not in result.stdout + result.stderr
    assert "Traceback" not in result.stderr


def test_worker_health_requires_migrated_schema_and_never_runs_provider(components, tmp_path):
    from src.infrastructure.ingestion.persistence.schema import metadata

    metadata.create_all(components.database.engine)
    healthy = cli(components, tmp_path, "health")
    assert healthy.returncode == 0
    assert json.loads(healthy.stdout) == {"ready": True, "databricks_enabled": False}
    missing = cli(
        components, tmp_path, "health", database_url="sqlite:///" + str(tmp_path / "unmigrated.db")
    )
    assert missing.returncode == 1
    assert json.loads(missing.stderr) == {"error": "INGESTION_COMMAND_FAILED"}


def test_verify_snapshot_reads_published_payload_and_keeps_failures_safe(
    components, actor, tmp_path
):
    ingress, _, operator, source, _ = ingress_environment(components, actor, tmp_path)
    job = ingress.service.submit(
        operator, "verify-snapshot", IngestionRequest(source.source_id, source.version)
    )
    assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
    snapshot = ingress.service.result(operator, job.job_id)
    arguments = ("verify-snapshot", "--snapshot-id", snapshot.snapshot_id)

    verified = cli(
        components,
        tmp_path,
        *arguments,
        "--tenant-id",
        actor.tenant_id,
        "--manifest-digest",
        snapshot.manifest_digest,
    )
    assert verified.returncode == 0, verified.stderr
    assert json.loads(verified.stdout) == {
        "verified": True,
        "job_id": job.job_id,
        "snapshot_id": snapshot.snapshot_id,
        "source_id": source.source_id,
        "source_version": source.version,
        "source_configuration_digest": snapshot.source_configuration_digest,
        "source_revision": snapshot.source_revision,
        "manifest_digest": snapshot.manifest_digest,
        "content_digest": snapshot.content_digest,
        "record_count": snapshot.record_count,
        "size_bytes": snapshot.size_bytes,
    }

    mismatches = ((actor.tenant_id, "0" * 64), ("other-tenant", snapshot.manifest_digest))
    for tenant_id, digest in mismatches:
        rejected = cli(
            components,
            tmp_path,
            *arguments,
            "--tenant-id",
            tenant_id,
            "--manifest-digest",
            digest,
        )
        assert rejected.returncode == 1 and not rejected.stdout

    manifest = Path(snapshot.snapshot_ref)
    original = manifest.read_bytes()
    manifest.write_bytes(original + b" ")
    tampered = cli(
        components,
        tmp_path,
        *arguments,
        "--tenant-id",
        actor.tenant_id,
        "--manifest-digest",
        snapshot.manifest_digest,
    )
    assert tampered.returncode == 1 and not tampered.stdout
    assert json.loads(tampered.stderr) == {"error": "INGESTION_COMMAND_FAILED"}
    manifest.write_bytes(original)
    manifest.with_name("data.jsonl").write_bytes(b'{"value":"PRIVATE-MARKER"}\n')
    tampered = cli(
        components,
        tmp_path,
        *arguments,
        "--tenant-id",
        actor.tenant_id,
        "--manifest-digest",
        snapshot.manifest_digest,
    )
    assert tampered.returncode == 1 and not tampered.stdout
    assert json.loads(tampered.stderr) == {"error": "INGESTION_COMMAND_FAILED"}


@pytest.mark.parametrize("second_tenant", ["tenant-one", "other-tenant"])
def test_verify_snapshot_rejects_substitution_of_another_valid_snapshot(
    components, actor, tmp_path, second_tenant
):
    ingress, _, operator, source, _ = ingress_environment(components, actor, tmp_path)
    other = replace(operator, tenant_id=second_tenant)
    if other != operator:
        ingress.sources.register(other, replace(source, tenant_id=second_tenant))
    snapshots = []
    for key, owner in (("snapshot-a", operator), ("snapshot-b", other)):
        job = ingress.service.submit(owner, key, IngestionRequest(source.source_id, source.version))
        assert ingress.supervisor().run_once(job_id=job.job_id).state == "PUBLISHED"
        snapshots.append(ingress.service.result(owner, job.job_id))
    first, second = snapshots
    assert ingress.store.verify(second) == second
    with ingress.database.transaction() as connection:
        connection.execute(
            update(raw_snapshots)
            .where(raw_snapshots.c.id == first.snapshot_id)
            .values(snapshot_json=json.dumps(second.to_dict()))
        )

    with pytest.raises(Unavailable, match="Stored snapshot metadata is unavailable"):
        ingress.service.snapshot(operator, first.snapshot_id)
    result = cli(
        components,
        tmp_path,
        "verify-snapshot",
        "--tenant-id",
        actor.tenant_id,
        "--snapshot-id",
        first.snapshot_id,
        "--manifest-digest",
        second.manifest_digest,
    )
    assert result.returncode == 1 and not result.stdout
    assert json.loads(result.stderr) == {"error": "INGESTION_COMMAND_FAILED"}
