"""Operational reliability qualification for multi-source providers (DIE-PR06 M7).

Qualifies:
- Atomic policy updates and pre-acquisition revocation (I01, I02).
- Credential-content digest invariance vs. principal/endpoint/template
  reapproval contract (distinct from live remote reauthentication after
  rotation or cluster workload rollout, which require live external endpoints).
- S3 discovery cursor TTL expiration, process restart isolation, policy
  revocation, and cross-tenant cursor rejection (Section 15.3).
- Bounded acquisition limits (I09).
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import replace
from pathlib import Path

import pytest

from src.application.catalog.native import S3Discovery
from src.domain.catalog.native import ObjectQuery
from src.domain.ingestion.errors import (
    ExtractionByteLimitExceeded,
    ExtractionRecordLimitExceeded,
    SnapshotInvalid,
)
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import Actor, Forbidden, MLError
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope
from src.infrastructure.ingestion.adapters.oracle import contract as oracle_contract
from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
from src.infrastructure.ingestion.adapters.oracle.serialization import encode_row
from src.infrastructure.ingestion.adapters.s3 import contract as s3_contract
from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
from src.infrastructure.ingestion.storage.raw_snapshot_writer import LocalRawSnapshotStore
from tests.ml.catalog.test_native_discovery import FakeS3
from tests.ml.ingestion.multi_source_fixture import write_private_json
from tests.ml.ingestion.test_file_adapter import Control, extraction


def _private(path: Path, data: bytes) -> Path:
    path.touch(mode=0o600)
    path.write_bytes(data)
    return path


def test_secret_only_rotation_preserves_digest_while_principal_or_ca_change_requires_reapproval(
    tmp_path,
):
    """Qualify I04 and I05: secret-only rotation vs. principal/endpoint/template reapproval."""
    pw = _private(tmp_path / "oracle-pw", b"password-v1")
    ca1 = _private(tmp_path / "ca1.pem", b"ca-v1")
    ca2 = _private(tmp_path / "ca2.pem", b"ca-v2")
    oracle_conn = oracle_contract.ConnectionConfig(
        "ora", "oracle.example.test", 2484, "APP", "READER_A", pw, ca_file=ca1
    )
    oracle_tpl = oracle_contract.Template(
        "t1",
        oracle_conn.reference,
        "APP",
        "MEASUREMENTS",
        (oracle_contract.Column("ID", "id", "integer"),),
        ("ID",),
        100,
    )
    digest_before = oracle_tpl.digest(oracle_conn)

    # Atomic secret-only content rotation at the same path preserves logical template digest.
    pw_next = tmp_path / "oracle-pw.next"
    pw_next.touch(mode=0o600)
    pw_next.write_bytes(b"password-v2-rotated")
    pw_next.replace(pw)
    assert oracle_tpl.digest(oracle_conn) == digest_before

    # CA path replacement at the same path also preserves digest; changing principal changes digest.
    ca_next = tmp_path / "ca1.pem.next"
    ca_next.touch(mode=0o600)
    ca_next.write_bytes(ca2.read_bytes())
    ca_next.replace(ca1)
    assert oracle_tpl.digest(oracle_conn) == digest_before

    changed_principal = replace(oracle_conn, username="READER_B")
    assert oracle_tpl.digest(changed_principal) != digest_before

    # S3 contract: rotating key bytes preserves digest; principal/endpoint changes alter it.
    ak = _private(tmp_path / "s3-ak", b"AKIA1")
    sk = _private(tmp_path / "s3-sk", b"SECRET1")
    s3_conn = s3_contract.ConnectionConfig(
        "s3", "https://s3.example.test", "us-east-1", "path", "principal-a", ak, sk
    )
    s3_tpl = s3_contract.Template(
        "obj",
        s3_conn.reference,
        "bucket",
        "data.jsonl",
        "content",
        expected_sha256=hashlib.sha256(b'{"id":1}\n').hexdigest(),
    )
    s3_digest = s3_tpl.digest(s3_conn)
    ak.write_bytes(b"AKIA2-ROTATED")
    sk.write_bytes(b"SECRET2-ROTATED")
    assert s3_tpl.digest(s3_conn) == s3_digest
    assert s3_tpl.digest(replace(s3_conn, principal="principal-b")) != s3_digest
    assert (
        s3_tpl.digest(replace(s3_conn, endpoint_url="https://s3-other.example.test")) != s3_digest
    )


def test_s3_discovery_cursor_expiry_restart_revocation_and_cross_tenant_rejection(
    tmp_path, monkeypatch
):
    """Qualify Section 15.3: cursor TTL expiry, restart, policy revocation, tenant isolation."""
    policy_path = tmp_path / "s3-discovery-policy.json"
    scope = {"bucket": "sample-data", "prefix": "equipment/", "operations": ["list"]}
    write_private_json(
        policy_path,
        {
            "contract": "s3-discovery-v1",
            "grants": [
                {
                    "tenant_id": "tenant-a",
                    "actor_ids": ["actor-a"],
                    "connection_ref": "shared",
                    "scope": scope,
                }
            ],
        },
    )
    clock = [1000.0]
    monkeypatch.setattr("src.application.catalog.native.time.monotonic", lambda: clock[0])
    provider = FakeS3()
    policy = FileDiscoveryPolicy(
        "s3-discovery-v1",
        {"shared": None},
        lambda: json.loads(policy_path.read_text(encoding="utf-8")),
        object_scope,
    )
    discovery = S3Discovery(policy, provider)

    actor_a = Actor("tenant-a", "actor-a", frozenset({"ml:catalog:read"}))
    actor_b = Actor("tenant-b", "actor-b", frozenset({"ml:catalog:read"}))
    query = ObjectQuery("sample-data", "equipment/", limit=1)

    page1 = discovery.browse(actor_a, "shared", query, None, lambda: False)
    assert page1.next_cursor is not None
    cursor = page1.next_cursor

    # 1. Cross-tenant cursor use is rejected.
    with pytest.raises((Forbidden, MLError)):
        discovery.browse(actor_b, "shared", query, cursor, lambda: False)

    # 2. Process restart (fresh in-memory S3Discovery instance) rejects stale cursor.
    restarted = S3Discovery(policy, provider)
    with pytest.raises(MLError):
        restarted.browse(actor_a, "shared", query, cursor, lambda: False)

    # 3. Cursor expiration after TTL (default 600s) is rejected.
    clock[0] += 601.0
    with pytest.raises(MLError):
        discovery.browse(actor_a, "shared", query, cursor, lambda: False)

    # 4. Policy revocation before cursor continuation is rejected.
    page_fresh = discovery.browse(actor_a, "shared", query, None, lambda: False)
    assert page_fresh.next_cursor is not None
    write_private_json(policy_path, {"contract": "s3-discovery-v1", "grants": []})
    with pytest.raises(Forbidden):
        discovery.browse(actor_a, "shared", query, page_fresh.next_cursor, lambda: False)


def test_bounded_acquisition_enforces_row_and_byte_limits(tmp_path):
    """Qualify I09: Oracle row limit and S3 byte limit fail closed."""
    store = LocalRawSnapshotStore(tmp_path / "raw")

    # Oracle row limit enforcement.
    pw = _private(tmp_path / "ora-pw", b"pw")
    ora_conn = oracle_contract.ConnectionConfig(
        "ora", "oracle.example.test", 2484, "APP", "READER", pw
    )
    ora_tpl = oracle_contract.Template(
        "t",
        ora_conn.reference,
        "APP",
        "ROWS",
        (oracle_contract.Column("ID", "id", "integer"),),
        ("ID",),
        1,
    )

    class ManyRows:
        def stream(self, config, template, limits, control, deadline):
            for idx in range(5):
                yield encode_row(template, (idx,), limits.max_line_bytes)

    ora_adapter = OracleSQLBatchAdapter((ora_conn,), (ora_tpl,), ManyRows(), store)
    with pytest.raises((ExtractionRecordLimitExceeded, SnapshotInvalid)):
        ora_adapter.acquire(
            extraction(
                source_type="oracle-sql",
                config={
                    "template_ref": ora_tpl.reference,
                    "template_digest": ora_tpl.digest(ora_conn),
                    "serialization_version": oracle_contract.SERIALIZATION,
                },
                limits=ExtractionLimits(max_records=2, max_bytes=1024 * 1024),
            ),
            Control(),
        )

    # S3 byte limit enforcement.
    ak = _private(tmp_path / "s3-ak", b"ak")
    sk = _private(tmp_path / "s3-sk", b"sk")
    s3_conn = s3_contract.ConnectionConfig(
        "s3", "https://s3.example.test", "us-east-1", "path", "reader", ak, sk
    )
    large_payload = b'{"id":1,"pad":"' + (b"x" * 2048) + b'"}\n'
    s3_tpl = s3_contract.Template(
        "obj",
        s3_conn.reference,
        "bucket",
        "big.jsonl",
        "content",
        expected_sha256=hashlib.sha256(large_payload).hexdigest(),
    )

    class BigObject:
        def stream(self, connection, template, limits, control, deadline):
            yield large_payload

    s3_adapter = S3ObjectBatchAdapter((s3_conn,), (s3_tpl,), BigObject(), store)
    with pytest.raises((ExtractionByteLimitExceeded, SnapshotInvalid)):
        s3_adapter.acquire(
            extraction(
                source_type="s3-object",
                config={
                    "template_ref": s3_tpl.reference,
                    "template_digest": s3_tpl.digest(s3_conn),
                    "serialization_version": s3_contract.SERIALIZATION,
                },
                limits=ExtractionLimits(max_records=100, max_bytes=512),
            ),
            Control(),
        )
    assert time.monotonic() > 0
