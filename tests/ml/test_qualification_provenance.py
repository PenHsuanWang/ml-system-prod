"""Regression tests for candidate-bound qualification provenance (DIE-PR06-FIX F04)."""

from __future__ import annotations

import json
import stat

from scripts.qualification_provenance import (
    evidence_sha256,
    parse_registry_manifest_digest,
    validate_candidate_and_image_identity,
    write_private_report,
)

SHA_A = "a" * 40
SHA_B = "b" * 40
DIGEST_1 = "sha256:" + "1" * 64
DIGEST_2 = "sha256:" + "2" * 64


def test_parse_registry_manifest_digest_distinguishes_mutable_tags_and_config_ids():
    """Verify mutable tags and raw Docker config IDs are not treated as registry digests."""
    assert parse_registry_manifest_digest("die-pr06-ingestion-test:local") is None
    assert parse_registry_manifest_digest(DIGEST_1) is None
    assert parse_registry_manifest_digest(f"registry.example/ml@{DIGEST_1}") == DIGEST_1
    assert (
        parse_registry_manifest_digest(f"docker-pullable://registry.example/ml@{DIGEST_1}")
        == DIGEST_1
    )


def test_validate_candidate_and_image_identity_accepts_matching_immutable_provenance():
    """Verify matching candidate SHA, source revision, and manifest digest pass."""
    violations = validate_candidate_and_image_identity(
        expected_candidate=SHA_A,
        observed_candidate=SHA_A,
        observed_source_revision=SHA_A,
        expected_image=f"registry.example/ml@{DIGEST_1}",
        observed_image_id=f"docker-pullable://registry.example/ml@{DIGEST_1}",
        observed_image_ref=f"registry.example/ml@{DIGEST_1}",
        require_immutable_image=True,
    )
    assert violations == []


def test_validate_candidate_and_image_identity_rejects_mismatches_and_mutable_refs():
    """Verify FIX21: mismatched candidate SHA, source revision, and image identity fail closed."""
    violations = validate_candidate_and_image_identity(
        expected_candidate=SHA_A,
        observed_candidate=SHA_B,
        observed_source_revision=SHA_B,
        expected_image=f"registry.example/ml@{DIGEST_1}",
        observed_image_id=f"docker-pullable://registry.example/ml@{DIGEST_2}",
        observed_image_ref="registry.example/ml:latest",
        require_immutable_image=True,
    )
    assert "PROVENANCE:CANDIDATE_SHA_MISMATCH" in violations
    assert "PROVENANCE:SOURCE_REVISION_MISMATCH" in violations
    assert "PROVENANCE:IMAGE_MANIFEST_DIGEST_MISMATCH" in violations

    mutable_violations = validate_candidate_and_image_identity(
        expected_candidate=SHA_A,
        observed_candidate=SHA_A,
        observed_source_revision=None,
        expected_image="local/ml:dev",
        observed_image_id=DIGEST_1,
        observed_image_ref="local/ml:dev",
        require_immutable_image=True,
    )
    assert "PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION" in mutable_violations
    assert "PROVENANCE:MUTABLE_IMAGE_REFERENCE_REJECTED" in mutable_violations


def test_write_private_report_sets_0600_mode_and_verifiable_sha256(tmp_path):
    """Verify qualification reports are written atomically with mode 0600 and valid digest."""
    report_path = tmp_path / "report.json"
    payload: dict[str, object] = {"status": "PASSED", "candidate_sha": SHA_A}
    digest = write_private_report(report_path, payload)
    assert stat.S_IMODE(report_path.stat().st_mode) == 0o600
    loaded = json.loads(report_path.read_text(encoding="utf-8"))
    assert loaded["evidence_sha256"] == digest
    assert evidence_sha256(loaded) == digest
