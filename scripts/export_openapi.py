"""Export verified Management and Prediction Gateway OpenAPI contract bundles.

Collects OpenAPI schemas directly from running HTTP applications via
``GET /api/v1/platform/info`` and the service's advertised ``openapi_url``,
validates application roles and structural integrity, writes deterministic
JSON artifacts with SHA-256 digests, and publishes an all-or-nothing bundle.

A successful export does not by itself establish verified deployment provenance
or frontend readiness; provenance is marked ``UNVERIFIED`` unless supported
build/deployment evidence matching both exported endpoints is validated.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

MANIFEST_VERSION = 1
PROVENANCE_VERSION = 1
DEFAULT_TIMEOUT_SECONDS = 10.0
DEFAULT_MAX_BYTES = 10 * 1024 * 1024
MIN_MAX_BYTES = 1024
MAX_ALLOWED_BYTES = 50 * 1024 * 1024

MANAGEMENT_FILE = "management.openapi.json"
PREDICTION_FILE = "prediction.openapi.json"
MANIFEST_FILE = "manifest.json"
BUNDLE_FILES = frozenset({MANAGEMENT_FILE, PREDICTION_FILE, MANIFEST_FILE})

HTTP_METHODS = frozenset({"get", "post", "put", "patch", "delete", "options", "head"})
PROFILE_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
HEX_40_PATTERN = re.compile(r"^[a-f0-9]{40}$")
HEX_64_PATTERN = re.compile(r"^[a-f0-9]{64}$")
SAFE_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$")
ALLOWED_EVIDENCE_TYPES = frozenset({"ci-compose-build", "release-image-inspect"})
ALLOWED_IMAGE_IDENTITY_TYPES = frozenset({"local_docker_image_id", "registry_image_digest"})
FORBIDDEN_PROVENANCE_KEYS = frozenset(
    {
        "authorization",
        "connection_string",
        "credentials",
        "env",
        "password",
        "secret",
        "token",
    }
)
SENSITIVE_SCHEMA_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private_key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("bearer_token", re.compile(r"Authorization:\s*Bearer\s+[A-Za-z0-9._-]{16,}")),
    (
        "credential_uri",
        re.compile(
            r"(?:postgresql(?:\+psycopg)?|mongodb(?:\+srv)?|amqps?|rediss?)://[^/\s:@]+:[^/\s@]+@"
        ),
    ),
)

ROLE_ANCHOR_PATHS: dict[str, tuple[str, ...]] = {
    "management": (
        "/api/v1/platform/info",
        "/api/v1/platform/capabilities",
        "/api/v1/training/jobs",
        "/api/v1/model_registry/models",
        "/api/v1/deployments",
    ),
    "prediction-gateway": (
        "/api/v1/platform/info",
        "/api/v1/platform/capabilities",
        "/api/v1/prediction/predict",
        "/health/live",
        "/health/ready",
    ),
}

ROLE_PROTECTED_ANCHORS: dict[str, tuple[tuple[str, str], ...]] = {
    "management": (
        ("get", "/api/v1/platform/capabilities"),
        ("post", "/api/v1/training/jobs"),
    ),
    "prediction-gateway": (
        ("get", "/api/v1/platform/capabilities"),
        ("post", "/api/v1/prediction/predict"),
    ),
}


class ExportError(RuntimeError):
    """Raised when schema export, validation, provenance, or publication fails."""


@dataclass(frozen=True)
class ExportedContract:
    """Validated serialized OpenAPI artifact for a single application role."""

    key: str
    role: str
    filename: str
    endpoint_url: str
    openapi_url: str
    openapi_version: str
    operation_count: int
    path_count: int
    raw_bytes: bytes
    sha256: str


@dataclass(frozen=True)
class ServiceProvenance:
    """Allowlisted runtime provenance metadata for one exported service."""

    source_revision: str | None
    revision_verified: bool
    image_identity: str | None
    image_identity_type: str | None
    evidence_source: str | None


@dataclass(frozen=True)
class BundleProvenance:
    """Resolved provenance status and allowlisted metadata for the contract bundle."""

    status: str
    source_revision: str | None
    evidence_type: str | None
    checked_out_revision: str | None
    ci_run_id: str | None
    services: dict[str, ServiceProvenance]
    limitations: tuple[str, ...]


def validate_base_url(raw_url: str, label: str) -> str:
    """Validate an operator-supplied HTTP(S) base URL without credentials or query strings.

    :param raw_url: Candidate base URL string.
    :param label: Human-readable service label for safe error reporting.
    :return: Normalized base URL without a trailing slash.
    :raises ExportError: If the URL uses an unsupported scheme, credentials, or query/fragment.
    """
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ExportError(f"{label} URL must be a non-empty string")
    parsed = urlsplit(raw_url.strip())
    if parsed.scheme not in {"http", "https"}:
        raise ExportError(f"{label} URL must use http or https")
    if parsed.username is not None or parsed.password is not None:
        raise ExportError(f"{label} URL must not contain embedded credentials")
    if not parsed.hostname:
        raise ExportError(f"{label} URL must include a host")
    if parsed.query or parsed.fragment:
        raise ExportError(f"{label} URL must not contain query parameters or fragments")
    normalized_path = parsed.path.rstrip("/")
    return urlunsplit((parsed.scheme, parsed.netloc, normalized_path, "", ""))


def resolve_openapi_url(base_url: str, advertised_url: str, label: str) -> str:
    """Resolve an advertised ``openapi_url`` safely without cross-origin or prefix escape.

    :param base_url: Validated normalized service base URL.
    :param advertised_url: ``openapi_url`` returned by ``GET /api/v1/platform/info``.
    :param label: Human-readable service label for safe error reporting.
    :return: Validated same-origin OpenAPI URL preserving any proxy path prefix.
    :raises ExportError: If the advertised URL escapes origin, credentials, or base prefix.
    """
    if not isinstance(advertised_url, str) or not advertised_url.strip():
        raise ExportError(f"{label} platform info returned an invalid openapi_url")
    candidate = advertised_url.strip()
    if candidate.startswith("//"):
        raise ExportError(f"{label} advertised a protocol-relative openapi_url")
    base = urlsplit(base_url)
    base_prefix = base.path.rstrip("/")
    parsed = urlsplit(candidate)
    if parsed.username is not None or parsed.password is not None:
        raise ExportError(f"{label} advertised openapi_url with embedded credentials")
    if parsed.scheme or parsed.netloc:
        if parsed.scheme != base.scheme or parsed.netloc != base.netloc:
            raise ExportError(f"{label} advertised cross-origin openapi_url")
        path = parsed.path
        if base_prefix and not (path == base_prefix or path.startswith(base_prefix + "/")):
            raise ExportError(f"{label} advertised openapi_url outside configured base prefix")
        return urlunsplit((base.scheme, base.netloc, path, parsed.query, ""))
    if parsed.fragment:
        raise ExportError(f"{label} advertised openapi_url with fragment")
    if candidate.startswith("/"):
        if base_prefix and not (
            parsed.path == base_prefix or parsed.path.startswith(base_prefix + "/")
        ):
            path = base_prefix + parsed.path
        else:
            path = parsed.path
    else:
        path = (base_prefix + "/" if base_prefix else "/") + parsed.path.lstrip("/")
    return urlunsplit((base.scheme, base.netloc, path, parsed.query, ""))


def _reject_json_constant(token: str) -> Any:
    raise ExportError(f"Non-standard JSON numeric constant rejected: {token}")


def parse_strict_json_object(raw_bytes: bytes, label: str) -> dict[str, Any]:
    """Decode UTF-8 strict JSON and require a top-level JSON object.

    :param raw_bytes: Raw HTTP or file bytes.
    :param label: Context label for safe error reporting.
    :return: Parsed JSON dictionary.
    :raises ExportError: If decoding fails or the root value is not a JSON object.
    """
    try:
        text = raw_bytes.decode("utf-8")
        value = json.loads(text, parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ExportError(f"{label} is not valid UTF-8 JSON") from exc
    if not isinstance(value, dict):
        raise ExportError(f"{label} must be a JSON object")
    return value


def serialize_deterministic(document: dict[str, Any]) -> bytes:
    """Serialize a JSON object deterministically without altering semantics or array order.

    :param document: Validated JSON dictionary.
    :return: UTF-8 encoded JSON bytes with sorted keys, 2-space indent, and LF endings.
    :raises ExportError: If the document contains non-standard numeric values.
    """
    try:
        text = json.dumps(
            document,
            sort_keys=True,
            indent=2,
            ensure_ascii=False,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ExportError("Document cannot be serialized as strict deterministic JSON") from exc
    return (text + "\n").encode("utf-8")


def _fetch_bounded_json(
    client: httpx.Client,
    url: str,
    *,
    max_bytes: int,
    label: str,
) -> dict[str, Any]:
    """Fetch a bounded JSON object over HTTP requiring status 200 and no redirects."""
    try:
        with client.stream("GET", url, headers={"Accept": "application/json"}) as response:
            if 300 <= response.status_code < 400:
                raise ExportError(
                    f"{label} returned unexpected redirect HTTP {response.status_code}"
                )
            if response.status_code != 200:
                raise ExportError(f"{label} returned HTTP {response.status_code}")
            content_length = response.headers.get("content-length")
            if content_length is not None and content_length.isdigit():
                if int(content_length) > max_bytes:
                    raise ExportError(f"{label} exceeds maximum allowed size ({max_bytes} bytes)")
            chunks: list[bytes] = []
            total = 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > max_bytes:
                    raise ExportError(f"{label} exceeds maximum allowed size ({max_bytes} bytes)")
                chunks.append(chunk)
    except ExportError:
        raise
    except httpx.TimeoutException as exc:
        raise ExportError(f"{label} timed out") from exc
    except httpx.HTTPError as exc:
        raise ExportError(f"{label} request failed: {type(exc).__name__}") from exc
    return parse_strict_json_object(b"".join(chunks), label)


def _resolve_json_pointer(document: dict[str, Any], pointer: str) -> None:
    """Verify a local JSON Pointer reference resolves within ``document``."""
    if not pointer.startswith("#/"):
        raise ExportError(f"Non-local or unsupported $ref rejected: {pointer}")
    current: Any = document
    for raw_part in pointer[2:].split("/"):
        part = raw_part.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict) and part in current:
            current = current[part]
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            raise ExportError(f"Broken local $ref pointer: {pointer}")


def _scan_local_refs(node: Any, document: dict[str, Any]) -> None:
    """Recursively validate all ``$ref`` entries in an OpenAPI document."""
    if isinstance(node, dict):
        ref = node.get("$ref")
        if ref is not None:
            if not isinstance(ref, str):
                raise ExportError("OpenAPI $ref value must be a string")
            _resolve_json_pointer(document, ref)
        for value in node.values():
            _scan_local_refs(value, document)
    elif isinstance(node, list):
        for item in node:
            _scan_local_refs(item, document)


def validate_openapi_document(document: dict[str, Any], role: str) -> tuple[str, int, int]:
    """Validate required OpenAPI structure, role anchors, operation IDs, security, and refs.

    :param document: Parsed OpenAPI JSON dictionary.
    :param role: Expected service role (``management`` or ``prediction-gateway``).
    :return: Tuple of ``(openapi_version, path_count, operation_count)``.
    :raises ExportError: If structural, role, operation-ID, security, ref, or safety checks fail.
    """
    if role not in ROLE_ANCHOR_PATHS:
        raise ExportError(f"Unsupported application role: {role}")
    version = document.get("openapi")
    if not isinstance(version, str) or not (
        version.startswith("3.0.") or version.startswith("3.1.")
    ):
        raise ExportError(f"{role} OpenAPI document has unsupported or missing openapi version")
    info = document.get("info")
    if (
        not isinstance(info, dict)
        or not isinstance(info.get("title"), str)
        or not info["title"].strip()
        or not isinstance(info.get("version"), str)
        or not info["version"].strip()
    ):
        raise ExportError(f"{role} OpenAPI document has invalid info metadata")
    paths = document.get("paths")
    if not isinstance(paths, dict) or not paths:
        raise ExportError(f"{role} OpenAPI document has missing or empty paths")

    missing_anchors = [path for path in ROLE_ANCHOR_PATHS[role] if path not in paths]
    if missing_anchors:
        joined = ", ".join(missing_anchors)
        raise ExportError(f"{role} OpenAPI document is missing expected anchor routes: {joined}")

    seen_operation_ids: set[str] = set()
    operation_count = 0
    for path, methods in paths.items():
        if not isinstance(path, str) or not path.startswith("/") or not isinstance(methods, dict):
            raise ExportError(f"{role} OpenAPI document has invalid path entry: {path!r}")
        for method, operation in methods.items():
            if method.lower() not in HTTP_METHODS:
                continue
            if not isinstance(operation, dict):
                raise ExportError(f"{role} OpenAPI operation {method} {path} must be an object")
            op_id = operation.get("operationId")
            if not isinstance(op_id, str) or not op_id.strip():
                raise ExportError(
                    f"{role} OpenAPI operation {method} {path} is missing operationId"
                )
            if op_id in seen_operation_ids:
                raise ExportError(f"{role} OpenAPI document has duplicate operationId: {op_id}")
            seen_operation_ids.add(op_id)
            operation_count += 1

    components = document.get("components")
    security_schemes = components.get("securitySchemes") if isinstance(components, dict) else None
    if not isinstance(security_schemes, dict) or not security_schemes:
        raise ExportError(f"{role} OpenAPI document is missing components.securitySchemes")

    for method, path in ROLE_PROTECTED_ANCHORS[role]:
        operation = paths[path].get(method)
        if not isinstance(operation, dict):
            raise ExportError(f"{role} OpenAPI missing anchor operation {method.upper()} {path}")
        security = operation.get("security")
        if not isinstance(security, list) or not security:
            raise ExportError(
                f"{role} OpenAPI anchor {method.upper()} {path} is missing security declaration"
            )
        referenced = {
            scheme for entry in security if isinstance(entry, dict) for scheme in entry.keys()
        }
        if not referenced or not referenced.issubset(security_schemes):
            raise ExportError(
                f"{role} OpenAPI anchor {method.upper()} {path} references unknown security scheme"
            )

    _scan_local_refs(document, document)

    raw_text = serialize_deterministic(document).decode("utf-8")
    for kind, pattern in SENSITIVE_SCHEMA_PATTERNS:
        if pattern.search(raw_text):
            raise ExportError(
                f"{role} OpenAPI document triggered sensitive content guard ({kind}); "
                "publication blocked"
            )

    return version, len(paths), operation_count


def _check_no_forbidden_keys(node: Any) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if isinstance(key, str) and key.lower() in FORBIDDEN_PROVENANCE_KEYS:
                raise ExportError(f"Provenance file contains forbidden key: {key}")
            _check_no_forbidden_keys(value)
    elif isinstance(node, list):
        for item in node:
            _check_no_forbidden_keys(item)


def load_provenance(
    provenance_file: Path | None,
    *,
    management_url: str,
    prediction_url: str,
) -> BundleProvenance:
    """Load and validate optional deployment provenance evidence.

    :param provenance_file: Path to structured provenance JSON, or ``None``.
    :param management_url: Normalized Management base URL actually queried.
    :param prediction_url: Normalized Prediction Gateway base URL actually queried.
    :return: Resolved :class:`BundleProvenance` marking ``VERIFIED`` or ``UNVERIFIED``.
    :raises ExportError: If a supplied provenance file is malformed or violates schema rules.
    """
    if provenance_file is None:
        return BundleProvenance(
            status="UNVERIFIED",
            source_revision=None,
            evidence_type=None,
            checked_out_revision=None,
            ci_run_id=None,
            services={
                "management": ServiceProvenance(None, False, None, None, None),
                "prediction": ServiceProvenance(None, False, None, None, None),
            },
            limitations=(
                "Exported without deployment provenance evidence; HTTP OpenAPI retrieval "
                "alone does not prove the source revision loaded by running services.",
            ),
        )

    try:
        raw = provenance_file.read_bytes()
    except OSError as exc:
        raise ExportError(f"Unable to read provenance file: {provenance_file}") from exc
    data = parse_strict_json_object(raw, "provenance file")
    _check_no_forbidden_keys(data)

    if data.get("provenance_version") != PROVENANCE_VERSION:
        raise ExportError(f"Unsupported provenance_version (expected {PROVENANCE_VERSION})")
    evidence_type = data.get("evidence_type")
    if evidence_type not in ALLOWED_EVIDENCE_TYPES:
        raise ExportError("Provenance evidence_type is unsupported")

    checked_out = data.get("checked_out_revision")
    if checked_out is not None and (
        not isinstance(checked_out, str) or not HEX_40_PATTERN.fullmatch(checked_out)
    ):
        raise ExportError("Provenance checked_out_revision must be a 40-char lowercase Git SHA")

    ci_run_id = data.get("ci_run_id")
    if ci_run_id is not None and (
        not isinstance(ci_run_id, str) or not SAFE_TOKEN_PATTERN.fullmatch(ci_run_id)
    ):
        raise ExportError("Provenance ci_run_id is invalid")

    raw_services = data.get("services")
    if not isinstance(raw_services, dict) or set(raw_services) != {"management", "prediction"}:
        raise ExportError("Provenance services must define exactly 'management' and 'prediction'")

    expected_urls = {"management": management_url, "prediction": prediction_url}
    parsed_services: dict[str, ServiceProvenance] = {}
    limitations: list[str] = []

    for key in ("management", "prediction"):
        entry = raw_services[key]
        if not isinstance(entry, dict):
            raise ExportError(f"Provenance entry for {key} must be an object")
        endpoint = entry.get("endpoint")
        if not isinstance(endpoint, str):
            raise ExportError(f"Provenance entry for {key} is missing endpoint")
        normalized_endpoint = validate_base_url(endpoint, f"provenance.{key}")
        if normalized_endpoint != expected_urls[key]:
            raise ExportError(
                f"Provenance endpoint for {key} does not match the exported service URL"
            )

        rev = entry.get("source_revision")
        if rev is not None and (not isinstance(rev, str) or not HEX_40_PATTERN.fullmatch(rev)):
            raise ExportError(
                f"Provenance source_revision for {key} must be a 40-char lowercase Git SHA"
            )
        rev_verified = entry.get("revision_verified")
        if type(rev_verified) is not bool:
            raise ExportError(f"Provenance revision_verified for {key} must be boolean")

        img_id = entry.get("image_identity")
        img_type = entry.get("image_identity_type")
        if img_id is not None:
            if not isinstance(img_id, str) or not SAFE_TOKEN_PATTERN.fullmatch(img_id):
                raise ExportError(f"Provenance image_identity for {key} is invalid")
            if img_type not in ALLOWED_IMAGE_IDENTITY_TYPES:
                raise ExportError(f"Provenance image_identity_type for {key} is invalid")
        elif img_type is not None:
            raise ExportError(f"Provenance image_identity_type for {key} requires image_identity")

        evidence_source = entry.get("evidence_source")
        if evidence_source is not None and (
            not isinstance(evidence_source, str)
            or not SAFE_TOKEN_PATTERN.fullmatch(evidence_source)
        ):
            raise ExportError(f"Provenance evidence_source for {key} is invalid")
        if rev_verified and (rev is None or img_id is None or evidence_source is None):
            raise ExportError(
                f"Verified provenance for {key} requires source_revision, image_identity, "
                "and evidence_source"
            )
        if not rev_verified:
            limitations.append(f"Service '{key}' runtime source revision is unverified.")
        if img_type == "local_docker_image_id":
            limitations.append(
                f"Service '{key}' uses a local Docker image ID (not a published registry digest)."
            )
        parsed_services[key] = ServiceProvenance(
            source_revision=rev,
            revision_verified=rev_verified,
            image_identity=img_id,
            image_identity_type=img_type,
            evidence_source=evidence_source,
        )

    mgmt = parsed_services["management"]
    pred = parsed_services["prediction"]
    if (
        checked_out is not None
        and mgmt.revision_verified
        and pred.revision_verified
        and mgmt.source_revision == checked_out
        and pred.source_revision == checked_out
    ):
        return BundleProvenance(
            status="VERIFIED",
            source_revision=checked_out,
            evidence_type=evidence_type,
            checked_out_revision=checked_out,
            ci_run_id=ci_run_id,
            services=parsed_services,
            limitations=tuple(limitations),
        )

    if mgmt.source_revision != pred.source_revision:
        limitations.append(
            "Management and Prediction Gateway report differing source revisions; "
            "no shared verified revision can be assigned."
        )
    elif checked_out is not None and (
        mgmt.source_revision != checked_out or pred.source_revision != checked_out
    ):
        limitations.append("Observed service revisions do not match checked_out_revision.")

    return BundleProvenance(
        status="UNVERIFIED",
        source_revision=None,
        evidence_type=evidence_type,
        checked_out_revision=checked_out,
        ci_run_id=ci_run_id,
        services=parsed_services,
        limitations=tuple(dict.fromkeys(limitations))
        or ("Supplied provenance evidence did not establish a shared verified revision.",),
    )


def fetch_contract(
    client: httpx.Client,
    *,
    key: str,
    expected_role: str,
    filename: str,
    base_url: str,
    max_bytes: int,
) -> ExportedContract:
    """Discover, fetch, validate, and deterministically serialize one application's OpenAPI.

    :param client: Configured HTTP client with timeouts and redirects disabled.
    :param key: Logical manifest contract key (``management`` or ``prediction``).
    :param expected_role: Expected ``service`` field from ``/api/v1/platform/info``.
    :param filename: Target output filename within the bundle directory.
    :param base_url: Validated normalized service base URL.
    :param max_bytes: Maximum allowed HTTP response size in bytes.
    :return: Validated :class:`ExportedContract`.
    :raises ExportError: If role verification, fetching, or schema validation fails.
    """
    info_url = f"{base_url}/api/v1/platform/info"
    info = _fetch_bounded_json(client, info_url, max_bytes=max_bytes, label=f"{key} platform info")
    actual_role = info.get("service")
    if actual_role != expected_role:
        raise ExportError(
            f"{key} endpoint reported role {actual_role!r}; expected {expected_role!r}"
        )
    openapi_url = resolve_openapi_url(base_url, info.get("openapi_url", ""), key)
    spec = _fetch_bounded_json(client, openapi_url, max_bytes=max_bytes, label=f"{key} openapi")
    openapi_version, path_count, operation_count = validate_openapi_document(spec, expected_role)
    raw_bytes = serialize_deterministic(spec)
    digest = hashlib.sha256(raw_bytes).hexdigest()
    return ExportedContract(
        key=key,
        role=expected_role,
        filename=filename,
        endpoint_url=base_url,
        openapi_url=openapi_url,
        openapi_version=openapi_version,
        operation_count=operation_count,
        path_count=path_count,
        raw_bytes=raw_bytes,
        sha256=digest,
    )


def build_manifest(
    *,
    profile: str,
    provenance: BundleProvenance,
    management: ExportedContract,
    prediction: ExportedContract,
) -> dict[str, Any]:
    """Assemble the versioned contract bundle manifest.

    :param profile: Explicit deployment profile name.
    :param provenance: Validated provenance metadata.
    :param management: Validated Management OpenAPI contract.
    :param prediction: Validated Prediction Gateway OpenAPI contract.
    :return: Manifest dictionary ready for deterministic JSON serialization.
    """

    def contract_entry(item: ExportedContract) -> dict[str, Any]:
        svc = provenance.services[item.key]
        entry: dict[str, Any] = {
            "file": item.filename,
            "role": item.role,
            "bytes": len(item.raw_bytes),
            "sha256": item.sha256,
            "openapi_version": item.openapi_version,
            "path_count": item.path_count,
            "operation_count": item.operation_count,
            "provenance_status": "VERIFIED" if svc.revision_verified else "UNVERIFIED",
            "source_revision": svc.source_revision,
        }
        if svc.image_identity is not None:
            entry["image_identity"] = svc.image_identity
            entry["image_identity_type"] = svc.image_identity_type
        if svc.evidence_source is not None:
            entry["evidence_source"] = svc.evidence_source
        return entry

    manifest: dict[str, Any] = {
        "manifest_version": MANIFEST_VERSION,
        "deployment_profile": profile,
        "provenance_status": provenance.status,
        "source_revision": provenance.source_revision,
        "integrity_notice": (
            "SHA-256 digests establish artifact integrity relative to this manifest; "
            "they are not cryptographic signatures."
        ),
        "contracts": {
            "management": contract_entry(management),
            "prediction": contract_entry(prediction),
        },
        "limitations": list(provenance.limitations),
    }
    if provenance.evidence_type is not None:
        manifest["provenance_evidence_type"] = provenance.evidence_type
    if provenance.checked_out_revision is not None:
        manifest["checked_out_revision"] = provenance.checked_out_revision
    if provenance.ci_run_id is not None:
        manifest["ci_run_id"] = provenance.ci_run_id
    return manifest


def verify_bundle(output_dir: Path, *, require_verified_provenance: bool = False) -> dict[str, Any]:
    """Verify an exported contract bundle's manifest, SHA-256 digests, and OpenAPI structure.

    :param output_dir: Directory containing ``manifest.json`` and exported OpenAPI files.
    :param require_verified_provenance: Require ``provenance_status == "VERIFIED"``.
    :return: Parsed validated manifest dictionary.
    :raises ExportError: If any file, digest, schema check, or provenance gate fails.
    """
    manifest_path = output_dir / MANIFEST_FILE
    if not manifest_path.is_file():
        raise ExportError(f"Missing contract manifest: {manifest_path}")
    manifest = parse_strict_json_object(manifest_path.read_bytes(), "manifest.json")
    if manifest.get("manifest_version") != MANIFEST_VERSION:
        raise ExportError("Unsupported contract manifest_version")
    status = manifest.get("provenance_status")
    if status not in {"VERIFIED", "UNVERIFIED"}:
        raise ExportError("Invalid manifest provenance_status")
    if require_verified_provenance and status != "VERIFIED":
        raise ExportError("Contract bundle does not have VERIFIED provenance")

    contracts = manifest.get("contracts")
    if not isinstance(contracts, dict) or set(contracts) != {"management", "prediction"}:
        raise ExportError("Manifest contracts must contain 'management' and 'prediction'")

    expected_specs = {
        "management": ("management", MANAGEMENT_FILE),
        "prediction": ("prediction-gateway", PREDICTION_FILE),
    }
    for key, (expected_role, expected_filename) in expected_specs.items():
        entry = contracts[key]
        if not isinstance(entry, dict):
            raise ExportError(f"Manifest entry for {key} must be an object")
        if entry.get("file") != expected_filename or entry.get("role") != expected_role:
            raise ExportError(f"Manifest entry for {key} has unexpected file or role")
        expected_sha = entry.get("sha256")
        if not isinstance(expected_sha, str) or not HEX_64_PATTERN.fullmatch(expected_sha):
            raise ExportError(f"Manifest entry for {key} has invalid sha256")
        artifact_path = output_dir / expected_filename
        if not artifact_path.is_file():
            raise ExportError(f"Missing contract artifact: {artifact_path}")
        raw_bytes = artifact_path.read_bytes()
        actual_sha = hashlib.sha256(raw_bytes).hexdigest()
        if actual_sha != expected_sha:
            raise ExportError(
                f"Digest mismatch for {expected_filename}: "
                f"expected {expected_sha}, got {actual_sha}"
            )
        if entry.get("bytes") != len(raw_bytes):
            raise ExportError(f"Byte length mismatch for {expected_filename}")
        doc = parse_strict_json_object(raw_bytes, expected_filename)
        validate_openapi_document(doc, expected_role)
    return manifest


def _cleanup_bundle_dir(directory: Path) -> None:
    """Remove only known contract bundle files and an empty staging/backup directory."""
    if not directory.exists():
        return
    for name in BUNDLE_FILES:
        candidate = directory / name
        if candidate.is_file() or candidate.is_symlink():
            candidate.unlink()
    directory.rmdir()


def publish_bundle(
    output_dir: Path,
    *,
    management: ExportedContract,
    prediction: ExportedContract,
    manifest: dict[str, Any],
    replace: bool = False,
) -> None:
    """Publish a validated contract bundle atomically without corrupting existing bundles.

    :param output_dir: Destination directory for the contract bundle.
    :param management: Validated Management OpenAPI artifact.
    :param prediction: Validated Prediction Gateway OpenAPI artifact.
    :param manifest: Validated manifest dictionary.
    :param replace: Allow replacing an existing contract-only directory.
    :raises ExportError: If destination validation, writing, or atomic promotion fails.
    """
    dest = output_dir.resolve()
    if dest.is_symlink():
        raise ExportError(f"Refusing to publish into symlink destination: {dest}")
    if dest.exists() and not dest.is_dir():
        raise ExportError(f"Destination exists and is not a directory: {dest}")

    dest.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{dest.name}.staging-", dir=dest.parent))
    backup: Path | None = None
    promoted = False
    try:
        (staging / MANAGEMENT_FILE).write_bytes(management.raw_bytes)
        (staging / PREDICTION_FILE).write_bytes(prediction.raw_bytes)
        (staging / MANIFEST_FILE).write_bytes(serialize_deterministic(manifest))
        verify_bundle(staging)

        if dest.exists():
            existing_names = {entry.name for entry in dest.iterdir()}
            if existing_names:
                if not replace:
                    raise ExportError(
                        f"Output directory already contains files: {dest} "
                        "(pass --replace to replace an existing contract bundle)"
                    )
                unexpected = existing_names - BUNDLE_FILES
                if unexpected:
                    raise ExportError(
                        f"Refusing to replace directory containing non-contract entries: "
                        f"{', '.join(sorted(unexpected))}"
                    )
                backup = Path(tempfile.mkdtemp(prefix=f".{dest.name}.backup-", dir=dest.parent))
                backup.rmdir()
                os.rename(dest, backup)
            else:
                dest.rmdir()

        try:
            os.rename(staging, dest)
            promoted = True
        except OSError as exc:
            if backup is not None and backup.exists() and not dest.exists():
                os.rename(backup, dest)
                backup = None
            raise ExportError(f"Failed to promote contract bundle into {dest}") from exc
    except OSError as exc:
        raise ExportError(f"Failed to write contract bundle: {exc}") from exc
    finally:
        if not promoted and staging.exists():
            _cleanup_bundle_dir(staging)
        if backup is not None and backup.exists():
            _cleanup_bundle_dir(backup)


def export_contracts(
    *,
    management_url: str,
    prediction_url: str,
    output_dir: Path,
    profile: str = "unspecified",
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_bytes: int = DEFAULT_MAX_BYTES,
    provenance_file: Path | None = None,
    require_verified_provenance: bool = False,
    replace: bool = False,
    transport: httpx.BaseTransport | None = None,
) -> dict[str, Any]:
    """Export, validate, and atomically publish Management and Prediction OpenAPI contracts.

    :param management_url: Base URL of the Management HTTP application.
    :param prediction_url: Base URL of the Prediction Gateway HTTP application.
    :param output_dir: Target directory for the published contract bundle.
    :param profile: Deployment profile identifier recorded in ``manifest.json``.
    :param timeout: Bounded connect/read HTTP timeout in seconds.
    :param max_bytes: Maximum accepted byte size per HTTP response.
    :param provenance_file: Optional path to structured provenance evidence JSON.
    :param require_verified_provenance: Fail before publication unless provenance is ``VERIFIED``.
    :param replace: Allow atomic replacement of an existing contract-only bundle directory.
    :param transport: Optional ``httpx.BaseTransport`` for unit tests.
    :return: The published manifest dictionary.
    :raises ExportError: On any validation, HTTP, provenance, or publication failure.
    """
    if not PROFILE_PATTERN.fullmatch(profile):
        raise ExportError("Deployment profile name is invalid")
    if not 0.1 <= timeout <= 120.0:
        raise ExportError("Timeout must be between 0.1 and 120.0 seconds")
    if not MIN_MAX_BYTES <= max_bytes <= MAX_ALLOWED_BYTES:
        raise ExportError(f"max_bytes must be between {MIN_MAX_BYTES} and {MAX_ALLOWED_BYTES}")

    normalized_mgmt = validate_base_url(management_url, "management")
    normalized_pred = validate_base_url(prediction_url, "prediction")
    provenance = load_provenance(
        provenance_file,
        management_url=normalized_mgmt,
        prediction_url=normalized_pred,
    )
    if require_verified_provenance and provenance.status != "VERIFIED":
        raise ExportError("Verified deployment provenance is required but resolved to UNVERIFIED")

    with httpx.Client(
        timeout=httpx.Timeout(timeout),
        follow_redirects=False,
        verify=True,
        trust_env=False,
        transport=transport,
    ) as client:
        management = fetch_contract(
            client,
            key="management",
            expected_role="management",
            filename=MANAGEMENT_FILE,
            base_url=normalized_mgmt,
            max_bytes=max_bytes,
        )
        prediction = fetch_contract(
            client,
            key="prediction",
            expected_role="prediction-gateway",
            filename=PREDICTION_FILE,
            base_url=normalized_pred,
            max_bytes=max_bytes,
        )

    manifest = build_manifest(
        profile=profile,
        provenance=provenance,
        management=management,
        prediction=prediction,
    )
    publish_bundle(
        output_dir,
        management=management,
        prediction=prediction,
        manifest=manifest,
        replace=replace,
    )
    return manifest


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for OpenAPI contract export or bundle verification."""
    parser = argparse.ArgumentParser(
        description="Export and verify Management and Prediction Gateway OpenAPI contracts."
    )
    parser.add_argument(
        "--management-url",
        help="Management API base URL (for example http://localhost:8000).",
    )
    parser.add_argument(
        "--prediction-url",
        help="Prediction Gateway base URL (for example http://localhost:8001).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        required=True,
        help="Destination directory for exported OpenAPI artifacts and manifest.json.",
    )
    parser.add_argument(
        "--profile",
        default="unspecified",
        help="Deployment profile recorded in manifest.json (default: unspecified).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help="Bounded HTTP connect/read timeout in seconds (default: 10.0).",
    )
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=DEFAULT_MAX_BYTES,
        help="Maximum accepted response size per HTTP document in bytes (default: 10 MiB).",
    )
    parser.add_argument(
        "--provenance-file",
        type=Path,
        default=None,
        help="Optional path to allowlisted build/deployment provenance JSON.",
    )
    parser.add_argument(
        "--require-verified-provenance",
        action="store_true",
        help="Exit nonzero unless the bundle achieves VERIFIED provenance.",
    )
    parser.add_argument(
        "--replace",
        action="store_true",
        help="Atomically replace an existing contract-only bundle directory.",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify an existing contract bundle in --output-dir without HTTP export.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """Run the OpenAPI contract exporter CLI and return a standard exit code."""
    args = parse_args(argv)
    try:
        if args.verify_only:
            manifest = verify_bundle(
                args.output_dir,
                require_verified_provenance=args.require_verified_provenance,
            )
            summary = {
                "status": "VERIFIED_BUNDLE",
                "output_dir": str(args.output_dir),
                "deployment_profile": manifest["deployment_profile"],
                "provenance_status": manifest["provenance_status"],
                "source_revision": manifest["source_revision"],
            }
            print(json.dumps(summary, sort_keys=True))
            return 0

        if not args.management_url or not args.prediction_url:
            raise ExportError(
                "--management-url and --prediction-url are required unless --verify-only is set"
            )

        manifest = export_contracts(
            management_url=args.management_url,
            prediction_url=args.prediction_url,
            output_dir=args.output_dir,
            profile=args.profile,
            timeout=args.timeout,
            max_bytes=args.max_bytes,
            provenance_file=args.provenance_file,
            require_verified_provenance=args.require_verified_provenance,
            replace=args.replace,
        )
        summary = {
            "status": "EXPORTED",
            "output_dir": str(args.output_dir),
            "deployment_profile": manifest["deployment_profile"],
            "provenance_status": manifest["provenance_status"],
            "source_revision": manifest["source_revision"],
            "management_sha256": manifest["contracts"]["management"]["sha256"],
            "prediction_sha256": manifest["contracts"]["prediction"]["sha256"],
        }
        print(json.dumps(summary, sort_keys=True))
        return 0
    except ExportError as exc:
        print(json.dumps({"error": "OPENAPI_EXPORT_FAILED", "message": str(exc)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
