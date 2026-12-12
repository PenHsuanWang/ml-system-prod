"""Opt-in test against an explicitly enrolled, synthetic, read-only Oracle fixture."""

import json
import os
from pathlib import Path
from typing import Any

import pytest

from src.domain.ingestion.errors import SourceRejected
from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
from src.infrastructure.ingestion.adapters.oracle.client import OracleSQLClient, _read_private
from src.infrastructure.ingestion.adapters.oracle.contract import (
    SERIALIZATION,
    Column,
    ConnectionConfig,
    Predicate,
    Template,
    build_query,
)
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from tests.ml.ingestion.test_file_adapter import Control, extraction


def _fixture_template(definition: dict[str, Any]) -> Template:
    predicates = definition.get("predicates", [])
    if not isinstance(predicates, list) or any(not isinstance(item, dict) for item in predicates):
        raise SourceRejected("Oracle fixture predicates must be an array of objects")
    return Template(
        **{
            **definition,
            "columns": tuple(Column(**column) for column in definition["columns"]),
            "order_by": tuple(definition["order_by"]),
            "predicates": tuple(Predicate(**item) for item in predicates),
        }
    )


@pytest.mark.parametrize("case", ["omitted", "empty", "valid", "invalid-type", "invalid-operation"])
def test_live_fixture_deserializes_predicates_without_oracle(case):
    definition = {
        "reference": "synthetic-template",
        "connection_ref": "synthetic-reader",
        "owner": "APPROVED",
        "table": "SYNTHETIC_ROWS",
        "columns": [{"name": "ID", "field": "id", "kind": "integer"}],
        "order_by": ["ID"],
        "scn": 123,
    }
    if case == "empty":
        definition["predicates"] = []
    elif case == "valid":
        definition["predicates"] = [{"column": "ID", "operation": "ge", "value": 3}]
    elif case == "invalid-type":
        definition["predicates"] = {}
    elif case == "invalid-operation":
        definition["predicates"] = [{"column": "ID", "operation": "unsupported", "value": 3}]

    # Exercise JSON array representation, without loading the SDK or acquiring rows.
    definition = json.loads(json.dumps(definition))
    if case.startswith("invalid"):
        with pytest.raises(SourceRejected):
            _fixture_template(definition)
        return

    template = _fixture_template(definition)
    if case == "valid":
        assert template.predicates == (Predicate("ID", "ge", 3),)
        statement, binds = build_query(template, 16)
        assert '"ID" >= :filter_0' in statement and binds["filter_0"] == 3
    else:
        assert template.predicates == ()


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
    template = _fixture_template(approved["template"])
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
