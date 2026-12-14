"""Regression tests for candidate-bound qualification provenance (DIE-PR06-FIX F04)."""

from __future__ import annotations

import json
import stat
import subprocess

import pytest

from scripts import qualification_provenance
from scripts.qualification_provenance import (
    PROVENANCE_COMPLETE,
    PROVENANCE_FAILED,
    PROVENANCE_INCOMPLETE_LOCAL,
    ProvenanceError,
    classify_provenance_status,
    evidence_sha256,
    git_candidate_identity,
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


def test_requested_image_ref_never_satisfies_missing_observed_image_id():
    """Verify FIX2-10: missing container imageID fails closed even if requested image matches."""
    violations = validate_candidate_and_image_identity(
        expected_candidate=SHA_A,
        observed_candidate=SHA_A,
        observed_source_revision=SHA_A,
        expected_image=f"registry.example/ml@{DIGEST_1}",
        observed_image_id="",
        observed_image_ref=f"registry.example/ml@{DIGEST_1}",
        require_immutable_image=True,
        strict=True,
    )
    assert "PROVENANCE:MISSING_OBSERVED_IMAGE_ID" in violations
    assert "PROVENANCE:MUTABLE_IMAGE_REFERENCE_REJECTED" in violations
    assert "PROVENANCE:IMAGE_MANIFEST_DIGEST_MISMATCH" in violations


def test_strict_mode_rejects_missing_candidate_and_source_revision():
    """Verify FIX2-09: strict provenance rejects missing expected candidate or source revision."""
    violations = validate_candidate_and_image_identity(
        expected_candidate=None,
        observed_candidate=SHA_A,
        observed_source_revision=None,
        expected_image=None,
        observed_image_id=DIGEST_1,
        observed_image_ref="local/ml:dev",
        require_immutable_image=False,
        strict=True,
    )
    assert "PROVENANCE:MISSING_EXPECTED_CANDIDATE" in violations
    assert "PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION" in violations


def test_classify_provenance_status_separates_complete_local_smoke_and_failed():
    """Verify FIX2-09/10: incomplete local smoke never reports complete or protected receipt."""
    complete = classify_provenance_status(
        violations=[],
        expected_candidate=SHA_A,
        observed_candidate=SHA_A,
        observed_source_revision=SHA_A,
        observed_image_id=f"docker-pullable://registry.example/ml@{DIGEST_1}",
        registry_manifest_digest=DIGEST_1,
        strict=True,
    )
    assert complete["provenance_status"] == PROVENANCE_COMPLETE
    assert complete["evidence_class"] == "CANDIDATE_BOUND_RUNTIME_QUALIFICATION"
    assert complete["missing_provenance_fields"] == []
    assert complete["is_protected_release_receipt"] is False

    local_smoke = classify_provenance_status(
        violations=[],
        expected_candidate=None,
        observed_candidate=SHA_A,
        observed_source_revision=None,
        observed_image_id=DIGEST_1,
        registry_manifest_digest=None,
        strict=False,
    )
    assert local_smoke["provenance_status"] == PROVENANCE_INCOMPLETE_LOCAL
    assert local_smoke["evidence_class"] == "LOCAL_ENGINEERING_SMOKE"
    assert "expected_candidate" in local_smoke["missing_provenance_fields"]
    assert "observed_source_revision" in local_smoke["missing_provenance_fields"]
    assert "registry_manifest_digest" in local_smoke["missing_provenance_fields"]
    assert local_smoke["is_protected_release_receipt"] is False

    failed = classify_provenance_status(
        violations=["PROVENANCE:MISSING_OBSERVED_IMAGE_ID"],
        expected_candidate=SHA_A,
        observed_candidate=SHA_A,
        observed_source_revision=SHA_A,
        observed_image_id="",
        registry_manifest_digest=None,
        strict=True,
    )
    assert failed["provenance_status"] == PROVENANCE_FAILED
    assert failed["evidence_class"] == "INVALID_PROVENANCE"
    assert failed["is_protected_release_receipt"] is False


def test_git_candidate_identity_fails_closed_outside_git_repository(tmp_path, monkeypatch):
    """Verify AC08: real git_candidate_identity rejects directories without Git metadata."""
    non_git_dir = tmp_path / "no-git-tree"
    non_git_dir.mkdir()
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    with pytest.raises(ProvenanceError, match="Unable to resolve Git candidate identity"):
        git_candidate_identity(non_git_dir)


@pytest.mark.parametrize(
    ("outcome", "expected_message"),
    [
        ("missing_git", "Unable to resolve Git candidate identity"),
        ("failed_git", "Unable to resolve Git candidate identity"),
        ("malformed_sha", "Resolved Git commit or tree SHA is invalid"),
    ],
)
def test_git_candidate_identity_fails_closed_on_git_errors_and_malformed_output(
    tmp_path, monkeypatch, outcome, expected_message
):
    """Verify AC08: real git_candidate_identity rejects missing git, exit errors, and bad SHAs."""

    def fake_run(*_args, **_kwargs):
        if outcome == "missing_git":
            raise FileNotFoundError("git")
        if outcome == "failed_git":
            raise subprocess.CalledProcessError(128, ["git", "rev-parse", "HEAD"])
        return subprocess.CompletedProcess(["git", "rev-parse", "HEAD"], 0, "not-a-40-hex-sha\n")

    monkeypatch.setattr(qualification_provenance.subprocess, "run", fake_run)
    with pytest.raises(ProvenanceError, match=expected_message):
        git_candidate_identity(tmp_path)
