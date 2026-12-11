"""Opt-in test against an explicitly enrolled, synthetic, read-only Oracle fixture."""

import json
import os
from pathlib import Path

import pytest

from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
from src.infrastructure.ingestion.adapters.oracle.client import OracleSQLClient, _read_private
from src.infrastructure.ingestion.adapters.oracle.contract import (
    SERIALIZATION,
    Column,
    ConnectionConfig,
    Template,
)
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from tests.ml.ingestion.test_file_adapter import Control, extraction


@pytest.mark.integration
def test_live_oracle_enrolled_read_only_fixture(tmp_path):
    fixture_path = os.environ.get("DIE_ORACLE_LIVE_CONFIG")
    if not fixture_path:
        pytest.skip("DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture")
    pytest.importorskip("oracledb")
    approved = json.loads(_read_private(Path(fixture_path), 16384, secret=True))
    options = approved["connection"]
    connection = ConnectionConfig(
        **{
            **options,
            "password_file": Path(options["password_file"]),
            "ca_file": Path(options["ca_file"]) if options.get("ca_file") else None,
        }
    )
    definition = approved["template"]
    template = Template(
        **{
            **definition,
            "columns": tuple(Column(**column) for column in definition["columns"]),
            "order_by": tuple(definition["order_by"]),
        }
    )
    assert approved["expected_records"] > 16, "Enroll enough synthetic rows for two fetches"
    store = LocalRawSnapshotStore(tmp_path / "raw")
    adapter = OracleSQLBatchAdapter((connection,), (template,), OracleSQLClient(), store)
    request = extraction(
        source_type="oracle-sql",
        config={
            "template_ref": template.reference,
            "template_digest": template.digest(connection),
            "serialization_version": SERIALIZATION,
        },
    )
    staged = adapter.acquire(request, Control())
    try:
        assert staged.record_count == approved["expected_records"]
        assert staged.content_digest == approved["expected_content_digest"]
        snap = store.publish(store.prepare(request, staged))
        assert store.verify(snap) == snap
        if template.scn is not None:
            assert (
                snap.source_revision == f"oracle:scn:{template.scn}:{template.digest(connection)}"
            )
        else:
            assert snap.source_revision.startswith("oracle:current:")
    finally:
        store.discard(staged)
