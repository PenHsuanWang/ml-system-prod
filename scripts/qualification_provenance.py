"""Candidate-bound provenance, image identity, and private evidence helpers.

Reuses the repository's existing provenance conventions to bind qualification
reports to an exact immutable Git candidate, Git tree, observed container
source revision, and image identity while explicitly distinguishing mutable
local tags, Docker image config IDs, and registry manifest digests.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA256_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
MANIFEST_REF_RE = re.compile(r"^[^\s@]+@(sha256:[0-9a-f]{64})$")

PROVENANCE_COMPLETE = "COMPLETE_CANDIDATE_BOUND"
PROVENANCE_INCOMPLETE_LOCAL = "INCOMPLETE_LOCAL_DIAGNOSTIC"
PROVENANCE_FAILED = "FAILED_MISMATCH"


class ProvenanceError(ValueError):
    """Raised when observed candidate or image provenance violates expectations."""


def canonical_json_bytes(payload: dict[str, Any]) -> bytes:
    """Serialize a report payload canonically for deterministic SHA-256 hashing.

    :param payload: JSON-serializable report dictionary.
    :return: UTF-8 canonical JSON byte sequence.
    """
    return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")


def evidence_sha256(payload: dict[str, Any]) -> str:
    """Compute the SHA-256 digest of a report excluding its self-digest field.

    :param payload: Qualification report dictionary.
    :return: Prefixed ``sha256:<64-hex>`` integrity digest.
    """
    body = {k: v for k, v in payload.items() if k != "evidence_sha256"}
    return "sha256:" + hashlib.sha256(canonical_json_bytes(body)).hexdigest()


def write_private_report(path: Path, payload: dict[str, Any]) -> str:
    """Attach an integrity digest and write a mode ``0600`` JSON report atomically.

    :param path: Destination file path for the JSON report.
    :param payload: Qualification report dictionary (mutated with ``evidence_sha256``).
    :return: Computed ``sha256:...`` integrity digest.
    """
    digest = evidence_sha256(payload)
    payload["evidence_sha256"] = digest
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return digest


def git_candidate_identity(repo_root: Path) -> dict[str, str]:
    """Read the exact HEAD commit SHA and tree identity from a Git checkout.

    :param repo_root: Root directory of the Git repository.
    :return: Dictionary containing ``candidate_sha`` and ``git_tree_id``.
    :raises ProvenanceError: If Git identity cannot be resolved or is malformed.
    """
    try:
        commit = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout.strip()
        tree = subprocess.run(
            ["git", "rev-parse", "HEAD^{tree}"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError) as exc:
        raise ProvenanceError("Unable to resolve Git candidate identity") from exc
    if not SHA40_RE.fullmatch(commit) or not SHA40_RE.fullmatch(tree):
        raise ProvenanceError("Resolved Git commit or tree SHA is invalid")
    return {"candidate_sha": commit, "git_tree_id": tree}


def execution_environment_info() -> dict[str, str]:
    """Collect sanitized non-secret host execution environment metadata.

    :return: Dictionary of OS, architecture, and Python version fields.
    """
    return {
        "os": platform.system(),
        "os_release": platform.release(),
        "architecture": platform.machine(),
        "python_version": sys.version.split()[0],
    }


def parse_registry_manifest_digest(reference: str | None) -> str | None:
    """Extract an immutable registry manifest digest from an image reference or imageID.

    Explicitly returns ``None`` for mutable local tags (such as ``image:local``)
    or raw Docker image config IDs without a registry ``@sha256:...`` digest.

    :param reference: Image reference, RepoDigest, or Kubernetes ``imageID``.
    :return: ``sha256:<64-hex>`` manifest digest, or ``None`` if absent.
    """
    if not isinstance(reference, str) or not reference.strip():
        return None
    cleaned = reference.strip().removeprefix("docker-pullable://")
    match = MANIFEST_REF_RE.fullmatch(cleaned)
    return match.group(1) if match else None


def inspect_docker_image_provenance(image_ref: str) -> dict[str, Any]:
    """Inspect a local Docker image to distinguish config ID vs. registry digest.

    :param image_ref: Requested Docker image reference (tag or digest).
    :return: Provenance dictionary with ``requested_image``,
        ``observed_docker_image_id``, ``registry_manifest_digest``,
        ``observed_source_revision``, and ``is_immutable_reference``.
    :raises ProvenanceError: If ``docker inspect`` fails or returns invalid data.
    """
    try:
        raw = subprocess.run(
            ["docker", "image", "inspect", image_ref],
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        ).stdout
        items = json.loads(raw)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise ProvenanceError(f"Unable to inspect Docker image '{image_ref}'") from exc
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        raise ProvenanceError("Unexpected docker image inspect payload")
    info = items[0]
    config_id = info.get("Id")
    if not isinstance(config_id, str) or not SHA256_DIGEST_RE.fullmatch(config_id):
        raise ProvenanceError("Observed Docker image config ID is missing or invalid")
    repo_digests = info.get("RepoDigests") or []
    manifest_digest = parse_registry_manifest_digest(image_ref)
    if manifest_digest is None and isinstance(repo_digests, list):
        for entry in repo_digests:
            parsed = parse_registry_manifest_digest(entry)
            if parsed is not None:
                manifest_digest = parsed
                break
    labels = (info.get("Config") or {}).get("Labels") or {}
    revision = labels.get("org.opencontainers.image.revision")
    if revision is not None and not (isinstance(revision, str) and SHA40_RE.fullmatch(revision)):
        revision = None
    return {
        "requested_image": image_ref,
        "observed_docker_image_id": config_id,
        "registry_manifest_digest": manifest_digest,
        "observed_source_revision": revision,
        "is_immutable_reference": parse_registry_manifest_digest(image_ref) is not None,
    }


def validate_candidate_and_image_identity(
    *,
    expected_candidate: str | None,
    observed_candidate: str | None,
    observed_source_revision: str | None,
    expected_image: str | None = None,
    observed_image_id: str | None = None,
    observed_image_ref: str | None = None,
    observed_manifest_digest: str | None = None,
    require_immutable_image: bool = False,
    strict: bool = False,
) -> list[str]:
    """Validate candidate revision and runtime image identity, failing closed on mismatch.

    Never treats a requested container image reference (``observed_image_ref``)
    as sufficient proof of an observed container ``imageID`` or registry manifest
    digest.

    :param expected_candidate: Enrolled 40-hex Git candidate SHA (if specified).
    :param observed_candidate: Observed checkout/report 40-hex Git SHA.
    :param observed_source_revision: Observed image/runtime source revision SHA.
    :param expected_image: Expected image reference or ``sha256:...`` digest.
    :param observed_image_id: Observed Docker config ID or Kubernetes ``imageID``.
    :param observed_image_ref: Observed container image reference string.
    :param observed_manifest_digest: Optional registry ``sha256:...`` manifest digest
        obtained independently from image metadata (e.g. Docker ``RepoDigests``).
    :param require_immutable_image: Require a registry ``@sha256:...`` manifest digest.
    :param strict: Fail closed when expected candidate, observed source revision,
        or observed image identity is absent.
    :return: List of violation codes (empty when provenance is valid).
    """
    violations: list[str] = []
    if strict and expected_candidate is None:
        violations.append("PROVENANCE:MISSING_EXPECTED_CANDIDATE")

    if expected_candidate is not None:
        if not SHA40_RE.fullmatch(expected_candidate):
            violations.append("PROVENANCE:INVALID_EXPECTED_CANDIDATE")
        elif observed_candidate != expected_candidate:
            violations.append("PROVENANCE:CANDIDATE_SHA_MISMATCH")
        if not isinstance(observed_source_revision, str) or not observed_source_revision.strip():
            violations.append("PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION")
        elif observed_source_revision.strip() != expected_candidate:
            violations.append("PROVENANCE:SOURCE_REVISION_MISMATCH")
    else:
        if strict and (
            not isinstance(observed_source_revision, str) or not observed_source_revision.strip()
        ):
            violations.append("PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION")
        elif observed_candidate is not None and observed_source_revision is not None:
            if observed_source_revision.strip() != observed_candidate:
                violations.append("PROVENANCE:SOURCE_REVISION_MISMATCH")

    clean_image_id = observed_image_id.strip() if isinstance(observed_image_id, str) else ""
    if (
        strict
        or expected_candidate is not None
        or expected_image is not None
        or require_immutable_image
    ) and not clean_image_id:
        violations.append("PROVENANCE:MISSING_OBSERVED_IMAGE_ID")

    # Derive registry manifest digest strictly from observed imageID (or explicit
    # RepoDigests metadata) — never fall back to the requested image reference.
    id_manifest = parse_registry_manifest_digest(clean_image_id)
    explicit_manifest = (
        observed_manifest_digest.strip()
        if isinstance(observed_manifest_digest, str)
        and SHA256_DIGEST_RE.fullmatch(observed_manifest_digest.strip())
        else None
    )
    observed_manifest = id_manifest or explicit_manifest

    if require_immutable_image and observed_manifest is None:
        violations.append("PROVENANCE:MUTABLE_IMAGE_REFERENCE_REJECTED")

    if expected_image is not None:
        expected_manifest = parse_registry_manifest_digest(expected_image)
        if expected_manifest is not None:
            if observed_manifest != expected_manifest:
                violations.append("PROVENANCE:IMAGE_MANIFEST_DIGEST_MISMATCH")
        elif SHA256_DIGEST_RE.fullmatch(expected_image):
            if clean_image_id != expected_image:
                violations.append("PROVENANCE:IMAGE_CONFIG_ID_MISMATCH")
        elif observed_image_ref != expected_image and clean_image_id != expected_image:
            violations.append("PROVENANCE:IMAGE_REFERENCE_MISMATCH")

    return violations


def classify_provenance_status(
    *,
    violations: list[str],
    expected_candidate: str | None,
    observed_candidate: str | None,
    observed_source_revision: str | None,
    observed_image_id: str | None,
    registry_manifest_digest: str | None,
    strict: bool = False,
) -> dict[str, Any]:
    """Classify qualification evidence as candidate-bound, local smoke, or failed.

    Local diagnostic and standalone verifier outputs are always marked
    ``is_protected_release_receipt = False`` so they cannot be mistaken for
    protected hosted release receipts.

    :param violations: Provenance violation codes collected during verification.
    :param expected_candidate: Enrolled 40-hex Git candidate SHA (if specified).
    :param observed_candidate: Local checkout 40-hex Git SHA.
    :param observed_source_revision: Runtime container/image source revision SHA.
    :param observed_image_id: Observed Docker config ID or Kubernetes ``imageID``.
    :param registry_manifest_digest: Observed registry ``sha256:...`` manifest digest.
    :param strict: Whether strict candidate-bound qualification mode was requested.
    :return: Explicit provenance classification dictionary.
    """
    missing: list[str] = []
    if not isinstance(expected_candidate, str) or not SHA40_RE.fullmatch(expected_candidate):
        missing.append("expected_candidate")
    if not isinstance(observed_candidate, str) or not SHA40_RE.fullmatch(observed_candidate):
        missing.append("observed_candidate")
    if not isinstance(observed_source_revision, str) or not SHA40_RE.fullmatch(
        observed_source_revision
    ):
        missing.append("observed_source_revision")
    if not isinstance(observed_image_id, str) or not observed_image_id.strip():
        missing.append("observed_image_id")
    if not isinstance(registry_manifest_digest, str) or not SHA256_DIGEST_RE.fullmatch(
        registry_manifest_digest
    ):
        missing.append("registry_manifest_digest")

    if violations:
        status = PROVENANCE_FAILED
        evidence_class = "INVALID_PROVENANCE"
    elif (
        not missing
        and observed_candidate == expected_candidate
        and observed_source_revision == expected_candidate
    ):
        status = PROVENANCE_COMPLETE
        evidence_class = "CANDIDATE_BOUND_RUNTIME_QUALIFICATION"
    else:
        status = PROVENANCE_INCOMPLETE_LOCAL
        evidence_class = "LOCAL_ENGINEERING_SMOKE"

    return {
        "provenance_status": status,
        "evidence_class": evidence_class,
        "strict_mode": strict,
        "missing_provenance_fields": missing,
        "is_protected_release_receipt": False,
    }
