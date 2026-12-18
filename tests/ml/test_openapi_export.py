"""Unit, failure-path, and live network HTTP tests for scripts/export_openapi.py."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import stat
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from unittest.mock import patch
from urllib import request as urllib_request

import httpx
import pytest

from scripts.export_openapi import (
    MANAGEMENT_FILE,
    MANIFEST_FILE,
    PREDICTION_FILE,
    ExportError,
    export_contracts,
    main,
    resolve_openapi_url,
    verify_bundle,
)
from tests.ml.test_data_api_contract import (
    EXPECTED_DATASET_AUDIT_OPERATION_IDS,
    EXPECTED_PRB_OPERATION_IDS,
)
from tests.ml.test_openapi_contract import EXPECTED_CORE_AND_IDENTITY_OPERATION_IDS

REPO_ROOT = Path(__file__).resolve().parents[2]
SYNTHETIC_REV_A = "a" * 40
SYNTHETIC_REV_B = "b" * 40
IMG_ID_A = "sha256:" + "1" * 64
IMG_ID_B = "sha256:" + "2" * 64
IMG_ID_MISMATCH = "sha256:" + "9" * 64
REGISTRY_DIGEST_A = "registry.example.invalid/ml-system/app@sha256:" + "3" * 64
REGISTRY_DIGEST_B = "registry.example.invalid/ml-system/app@sha256:" + "4" * 64


def _minimal_openapi(role: str, *, extra_paths: dict[str, Any] | None = None) -> dict[str, Any]:
    if role == "management":
        paths: dict[str, Any] = {
            "/api/v1/platform/info": {
                "get": {
                    "operationId": "get_platform_info",
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/api/v1/platform/capabilities": {
                "get": {
                    "operationId": "list_platform_capabilities",
                    "security": [{"HTTPBearer": []}],
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/api/v1/training/jobs": {
                "post": {
                    "operationId": "submit_training_job",
                    "security": [{"HTTPBearer": []}],
                    "responses": {
                        "202": {
                            "description": "accepted",
                            "content": {
                                "application/json": {
                                    "schema": {"$ref": "#/components/schemas/JobResponse"}
                                }
                            },
                        }
                    },
                }
            },
            "/api/v1/model_registry/models": {
                "get": {
                    "operationId": "list_models",
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/api/v1/deployments": {
                "get": {
                    "operationId": "list_deployments",
                    "responses": {"200": {"description": "ok"}},
                }
            },
        }
    else:
        paths = {
            "/api/v1/platform/info": {
                "get": {
                    "operationId": "get_platform_info",
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/api/v1/platform/capabilities": {
                "get": {
                    "operationId": "list_platform_capabilities",
                    "security": [{"HTTPBearer": []}],
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/api/v1/prediction/predict": {
                "post": {
                    "operationId": "predict_api_v1_prediction_predict_post",
                    "security": [{"HTTPBearer": []}],
                    "responses": {
                        "200": {
                            "description": "ok",
                            "content": {
                                "application/json": {
                                    "schema": {"$ref": "#/components/schemas/JobResponse"}
                                }
                            },
                        }
                    },
                }
            },
            "/health/live": {
                "get": {
                    "operationId": "live_health_live_get",
                    "responses": {"200": {"description": "ok"}},
                }
            },
            "/health/ready": {
                "get": {
                    "operationId": "ready_health_ready_get",
                    "responses": {"200": {"description": "ok"}},
                }
            },
        }
    if extra_paths:
        paths.update(extra_paths)
    return {
        "openapi": "3.1.0",
        "info": {"title": f"Synthetic {role}", "version": "0.1.0"},
        "servers": [{"url": "/"}],
        "paths": paths,
        "components": {
            "securitySchemes": {"HTTPBearer": {"type": "http", "scheme": "bearer"}},
            "schemas": {
                "JobResponse": {
                    "type": "object",
                    "properties": {"order": {"type": "array", "items": {"enum": ["z", "a"]}}},
                }
            },
        },
    }


def _mock_transport(
    routes: dict[str, httpx.Response | Exception],
) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        key = str(request.url)
        outcome = routes.get(key)
        if outcome is None:
            return httpx.Response(404, json={"detail": f"unmocked {key}"})
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    return httpx.MockTransport(handler)


def _standard_routes(
    *,
    mgmt_base: str = "http://management.local:8000",
    pred_base: str = "http://prediction.local:8001",
    mgmt_openapi_url: str = "/openapi.json",
    pred_openapi_url: str = "/openapi.json",
    mgmt_spec: dict[str, Any] | None = None,
    pred_spec: dict[str, Any] | None = None,
) -> dict[str, httpx.Response | Exception]:
    mgmt_doc = mgmt_spec if mgmt_spec is not None else _minimal_openapi("management")
    pred_doc = pred_spec if pred_spec is not None else _minimal_openapi("prediction-gateway")
    mgmt_resolved = resolve_openapi_url(mgmt_base, mgmt_openapi_url, "management")
    pred_resolved = resolve_openapi_url(pred_base, pred_openapi_url, "prediction")
    return {
        f"{mgmt_base}/api/v1/platform/info": httpx.Response(
            200, json={"service": "management", "openapi_url": mgmt_openapi_url}
        ),
        mgmt_resolved: httpx.Response(200, json=mgmt_doc),
        f"{pred_base}/api/v1/platform/info": httpx.Response(
            200, json={"service": "prediction-gateway", "openapi_url": pred_openapi_url}
        ),
        pred_resolved: httpx.Response(200, json=pred_doc),
    }


def _write_kubernetes_observation(
    path,
    provenance_path,
    *,
    revision=SYNTHETIC_REV_A,
    image=REGISTRY_DIGEST_A,
    plan_digest=IMG_ID_B,
    exporter_image=REGISTRY_DIGEST_B,
):
    provenance = json.loads(provenance_path.read_bytes())
    receipt = {
        "schema_version": "production-qualification-v1",
        "purpose": "k8s-contract-export",
        "ci_run_id": provenance["ci_run_id"],
        "release_revision": revision,
        "runtime_digest": image.rsplit("@", 1)[1],
        "plan_digest": plan_digest,
        "exporter_image": exporter_image,
        "storage": "BOUND_CSI_CONTRACT_MATCHED",
        "network_inventory_matched": True,
        "workloads": {},
        "services": {},
    }
    for key, role, port, suffix in (
        ("management", "ml-management", 8000, "1"),
        ("prediction", "ml-gateway", 8001, "2"),
    ):
        uid = "00000000-0000-0000-0000-00000000000" + suffix
        provenance["services"][key]["pod_uid"] = uid
        receipt["workloads"][role] = {"pods": [{"uid": uid}]}
        receipt["services"][role] = {"port": port, "ready_pod_uids": [uid]}
    provenance_path.write_text(json.dumps(provenance))
    path.write_text(json.dumps(receipt))
    path.chmod(0o600)
    return path


def _write_provenance(
    path: Path,
    *,
    mgmt_url: str = "http://management.local:8000",
    pred_url: str = "http://prediction.local:8001",
    evidence_type: str = "ci-compose-build",
    checked_out: str | None = SYNTHETIC_REV_A,
    ci_run_id: str | None = "123456",
    mgmt_rev: str | None = SYNTHETIC_REV_A,
    pred_rev: str | None = SYNTHETIC_REV_A,
    mgmt_img: str = IMG_ID_A,
    mgmt_built_img: str | None = IMG_ID_A,
    pred_img: str = IMG_ID_B,
    pred_built_img: str | None = IMG_ID_B,
    image_type: str = "local_docker_image_id",
    evidence_source: str = "ci-single-checkout-docker-compose-build",
    extra_service_fields: dict[str, Any] | None = None,
) -> Path:
    mgmt_entry: dict[str, Any] = {
        "endpoint": mgmt_url,
        "source_revision": mgmt_rev,
        "image_identity": mgmt_img,
        "built_image_identity": mgmt_built_img,
        "image_identity_type": image_type,
        "evidence_source": evidence_source,
    }
    pred_entry: dict[str, Any] = {
        "endpoint": pred_url,
        "source_revision": pred_rev,
        "image_identity": pred_img,
        "built_image_identity": pred_built_img,
        "image_identity_type": image_type,
        "evidence_source": evidence_source,
    }
    if extra_service_fields:
        mgmt_entry.update(extra_service_fields)
        pred_entry.update(extra_service_fields)
    payload: dict[str, Any] = {
        "provenance_version": 1,
        "evidence_type": evidence_type,
        "checked_out_revision": checked_out,
        "ci_run_id": ci_run_id,
        "services": {"management": mgmt_entry, "prediction": pred_entry},
    }
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_successful_export_deterministic_hashes_and_unverified_default(tmp_path: Path) -> None:
    transport = _mock_transport(_standard_routes())
    out_a = tmp_path / "bundle-a"
    out_b = tmp_path / "bundle-b"

    manifest_a = export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=out_a,
        profile="local-dev",
        transport=transport,
    )
    export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=out_b,
        profile="local-dev",
        transport=transport,
    )

    assert {p.name for p in out_a.iterdir()} == {MANAGEMENT_FILE, PREDICTION_FILE, MANIFEST_FILE}
    assert (out_a / MANAGEMENT_FILE).read_bytes() == (out_b / MANAGEMENT_FILE).read_bytes()
    assert (out_a / PREDICTION_FILE).read_bytes() == (out_b / PREDICTION_FILE).read_bytes()
    assert (out_a / MANIFEST_FILE).read_bytes() == (out_b / MANIFEST_FILE).read_bytes()

    mgmt_bytes = (out_a / MANAGEMENT_FILE).read_bytes()
    pred_bytes = (out_a / PREDICTION_FILE).read_bytes()
    assert manifest_a["provenance_status"] == "UNVERIFIED"
    assert manifest_a["source_revision"] is None
    assert manifest_a["deployment_profile"] == "local-dev"
    assert manifest_a["contracts"]["management"]["sha256"] == hashlib.sha256(mgmt_bytes).hexdigest()
    assert manifest_a["contracts"]["prediction"]["sha256"] == hashlib.sha256(pred_bytes).hexdigest()
    mgmt_doc = json.loads(mgmt_bytes)
    assert mgmt_doc["servers"] == [{"url": "/"}]
    assert mgmt_doc["components"]["schemas"]["JobResponse"]["properties"]["order"]["items"][
        "enum"
    ] == ["z", "a"]

    verified = verify_bundle(out_a)
    assert verified["provenance_status"] == "UNVERIFIED"
    with pytest.raises(ExportError, match="VERIFIED provenance"):
        verify_bundle(out_a, require_verified_provenance=True)


def test_provenance_trust_boundary_rejects_self_declared_files_and_validates_ci_and_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("GITHUB_RUN_ID", raising=False)
    transport = _mock_transport(_standard_routes())
    prov_file = _write_provenance(tmp_path / "self-declared.json")

    # Outside a matching trusted CI context, a self-declared JSON cannot satisfy VERIFIED.
    unverified_manifest = export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=tmp_path / "self-declared-out",
        profile="local-dev",
        provenance_file=prov_file,
        transport=transport,
    )
    assert unverified_manifest["provenance_status"] == "UNVERIFIED"
    assert unverified_manifest["source_revision"] is None
    assert any(
        "unverified operator declaration" in note for note in unverified_manifest["limitations"]
    )

    with pytest.raises(ExportError, match="VERIFIED"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "self-declared-blocked",
            profile="local-dev",
            provenance_file=prov_file,
            require_verified_provenance=True,
            transport=transport,
        )
    assert not (tmp_path / "self-declared-blocked").exists()

    # Inside a matching trusted CI run with matching built and running image IDs -> VERIFIED.
    out_ok = tmp_path / "verified-bundle"
    manifest = export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=out_ok,
        profile="compose-acceptance",
        provenance_file=prov_file,
        require_verified_provenance=True,
        trusted_ci_run_id="123456",
        transport=transport,
    )
    assert manifest["provenance_status"] == "VERIFIED"
    assert manifest["source_revision"] == SYNTHETIC_REV_A
    assert manifest["contracts"]["management"]["image_identity_type"] == "local_docker_image_id"
    assert any("local Docker image ID" in note for note in manifest["limitations"])
    assert (
        verify_bundle(out_ok, require_verified_provenance=True)["source_revision"]
        == SYNTHETIC_REV_A
    )

    # Mismatched built vs running container image ID downgrades to UNVERIFIED.
    prov_img_drift = _write_provenance(
        tmp_path / "prov-img-drift.json", pred_built_img=IMG_ID_MISMATCH
    )
    with pytest.raises(ExportError, match="VERIFIED"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "img-drift-out",
            profile="compose-acceptance",
            provenance_file=prov_img_drift,
            require_verified_provenance=True,
            trusted_ci_run_id="123456",
            transport=transport,
        )

    # Differing service revisions must never receive a shared VERIFIED source_revision.
    prov_split = _write_provenance(
        tmp_path / "prov-split.json", mgmt_rev=SYNTHETIC_REV_A, pred_rev=SYNTHETIC_REV_B
    )
    split_manifest = export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=tmp_path / "split-bundle",
        profile="compose-acceptance",
        provenance_file=prov_split,
        trusted_ci_run_id="123456",
        transport=transport,
    )
    assert split_manifest["provenance_status"] == "UNVERIFIED"
    assert split_manifest["source_revision"] is None

    # Release-image provenance reuses OCI label + /etc/ml-system-source-revision + registry digest.
    prov_release = _write_provenance(
        tmp_path / "prov-release.json",
        evidence_type="release-image-inspect",
        mgmt_img=REGISTRY_DIGEST_A,
        mgmt_built_img=REGISTRY_DIGEST_A,
        pred_img=REGISTRY_DIGEST_B,
        pred_built_img=REGISTRY_DIGEST_B,
        image_type="registry_image_digest",
        evidence_source="oci-label-and-etc-revision",
        extra_service_fields={
            "oci_revision_label": SYNTHETIC_REV_A,
            "etc_source_revision": SYNTHETIC_REV_A,
        },
    )
    release_manifest = export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=tmp_path / "release-bundle",
        profile="production",
        provenance_file=prov_release,
        require_verified_provenance=True,
        trusted_ci_run_id="123456",
        transport=transport,
    )
    assert release_manifest["provenance_status"] == "VERIFIED"
    assert release_manifest["contracts"]["management"]["image_identity_type"] == (
        "registry_image_digest"
    )

    # Mislabeling a local Docker image ID as a registry digest is rejected.
    prov_mislabeled = _write_provenance(
        tmp_path / "prov-mislabeled.json",
        mgmt_img=IMG_ID_A,
        mgmt_built_img=IMG_ID_A,
        pred_img=IMG_ID_B,
        pred_built_img=IMG_ID_B,
        image_type="registry_image_digest",
    )
    with pytest.raises(ExportError, match="registry_image_digest"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "mislabeled-out",
            provenance_file=prov_mislabeled,
            trusted_ci_run_id="123456",
            transport=transport,
        )


def test_verify_bundle_rejects_forged_or_inconsistent_verified_manifests(tmp_path: Path) -> None:
    transport = _mock_transport(_standard_routes())

    # 1. Relabeling an UNVERIFIED manifest as VERIFIED must fail verify_bundle().
    unverified_dir = tmp_path / "relabel"
    export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=unverified_dir,
        profile="local-dev",
        transport=transport,
    )
    manifest_path = unverified_dir / MANIFEST_FILE
    relabelled = json.loads(manifest_path.read_text(encoding="utf-8"))
    relabelled["provenance_status"] = "VERIFIED"
    manifest_path.write_text(json.dumps(relabelled, indent=2) + "\n", encoding="utf-8")
    with pytest.raises(ExportError, match="source_revision"):
        verify_bundle(unverified_dir)

    # Start from a genuinely valid VERIFIED manifest to test each individual corruption vector.
    base_dir = tmp_path / "verified-base"
    prov_file = _write_provenance(tmp_path / "prov.json")
    export_contracts(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=base_dir,
        profile="compose-acceptance",
        provenance_file=prov_file,
        require_verified_provenance=True,
        trusted_ci_run_id="123456",
        transport=transport,
    )
    valid_manifest = json.loads((base_dir / MANIFEST_FILE).read_text(encoding="utf-8"))

    def assert_mutation_rejected(mutator: Any, match: str) -> None:
        mutated = json.loads(json.dumps(valid_manifest))
        mutator(mutated)
        (base_dir / MANIFEST_FILE).write_text(
            json.dumps(mutated, indent=2) + "\n", encoding="utf-8"
        )
        with pytest.raises(ExportError, match=match):
            verify_bundle(base_dir)

    # 2. Missing verified source_revision.
    assert_mutation_rejected(
        lambda m: m.__setitem__("source_revision", None), "40-char source_revision"
    )
    # 3. Mismatched service revisions.
    assert_mutation_rejected(
        lambda m: m["contracts"]["prediction"].__setitem__("source_revision", SYNTHETIC_REV_B),
        "does not match top-level source_revision",
    )
    # 4. Inconsistent per-service provenance_status.
    assert_mutation_rejected(
        lambda m: m["contracts"]["management"].__setitem__("provenance_status", "UNVERIFIED"),
        "requires management provenance_status to be VERIFIED",
    )
    # 5. Invalid image identity format.
    assert_mutation_rejected(
        lambda m: m["contracts"]["management"].__setitem__("image_identity", "not-a-sha256"),
        "local_docker_image_id",
    )
    # 6. Built image identity mismatch.
    assert_mutation_rejected(
        lambda m: m["contracts"]["prediction"].__setitem__("built_image_identity", IMG_ID_MISMATCH),
        "built_image_identity must match image_identity",
    )


def test_proxy_prefixed_url_resolution_preserves_prefix_and_blocks_dot_segment_escape(
    tmp_path: Path,
) -> None:
    assert (
        resolve_openapi_url(
            "https://ml.example.invalid/management", "/management/openapi.json", "management"
        )
        == "https://ml.example.invalid/management/openapi.json"
    )
    assert (
        resolve_openapi_url("https://ml.example.invalid/management", "/openapi.json", "management")
        == "https://ml.example.invalid/management/openapi.json"
    )
    for bad_url, match in (
        ("https://evil.example.invalid/openapi.json", "cross-origin"),
        ("//evil.example.invalid/openapi.json", "protocol-relative"),
        ("https://ml.example.invalid/other/openapi.json", "outside configured base prefix"),
        ("/management/../other/openapi.json", "dot-segment traversal"),
        ("../other/openapi.json", "dot-segment traversal"),
        ("/management/./../other/openapi.json", "dot-segment traversal"),
        ("/management/%2e%2e/other/openapi.json", "dot-segment traversal"),
        ("https://ml.example.invalid/management/../other/openapi.json", "dot-segment traversal"),
        ("/management\\..\\other/openapi.json", "invalid path separator"),
    ):
        with pytest.raises(ExportError, match=match):
            resolve_openapi_url("https://ml.example.invalid/management", bad_url, "management")

    routes = _standard_routes(
        mgmt_base="https://ml.example.invalid/management",
        pred_base="https://ml.example.invalid/prediction",
        mgmt_openapi_url="/management/openapi.json",
        pred_openapi_url="/prediction/openapi.json",
    )
    manifest = export_contracts(
        management_url="https://ml.example.invalid/management",
        prediction_url="https://ml.example.invalid/prediction",
        output_dir=tmp_path / "proxy-bundle",
        profile="proxy-dev",
        transport=_mock_transport(routes),
    )
    assert manifest["contracts"]["management"]["role"] == "management"
    assert manifest["contracts"]["prediction"]["role"] == "prediction-gateway"


@pytest.mark.parametrize(
    ("case_name", "mutator", "expected_match"),
    [
        (
            "unreachable_management",
            lambda r: r.__setitem__(
                "http://management.local:8000/api/v1/platform/info",
                httpx.ConnectError("connection refused"),
            ),
            "request failed",
        ),
        (
            "unreachable_prediction",
            lambda r: r.__setitem__(
                "http://prediction.local:8001/api/v1/platform/info",
                httpx.ConnectError("connection refused"),
            ),
            "request failed",
        ),
        (
            "http_500",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json", httpx.Response(500, text="boom")
            ),
            "HTTP 500",
        ),
        (
            "timeout",
            lambda r: r.__setitem__(
                "http://prediction.local:8001/openapi.json", httpx.ReadTimeout("timed out")
            ),
            "timed out",
        ),
        (
            "redirect",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(302, headers={"Location": "http://other.invalid/openapi.json"}),
            ),
            "redirect HTTP 302",
        ),
        (
            "malformed_json",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(200, content=b"{not-valid-json"),
            ),
            "not valid UTF-8 JSON",
        ),
        (
            "nan_json",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(200, content=b'{"openapi": "3.1.0", "x": NaN}'),
            ),
            "Non-standard JSON numeric constant",
        ),
        (
            "swapped_roles",
            lambda r: r.__setitem__(
                "http://management.local:8000/api/v1/platform/info",
                httpx.Response(
                    200, json={"service": "prediction-gateway", "openapi_url": "/openapi.json"}
                ),
            ),
            "reported role 'prediction-gateway'",
        ),
        (
            "invalid_openapi_version",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(200, json={**_minimal_openapi("management"), "openapi": "2.0"}),
            ),
            "unsupported or missing openapi version",
        ),
        (
            "duplicate_operation_id",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(
                    200,
                    json=_minimal_openapi(
                        "management",
                        extra_paths={
                            "/api/v1/dup": {
                                "get": {
                                    "operationId": "list_models",
                                    "responses": {"200": {"description": "ok"}},
                                }
                            }
                        },
                    ),
                ),
            ),
            "duplicate operationId",
        ),
        (
            "broken_local_ref",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(
                    200,
                    json=_minimal_openapi(
                        "management",
                        extra_paths={
                            "/api/v1/broken": {
                                "get": {
                                    "operationId": "broken_ref_op",
                                    "responses": {
                                        "200": {
                                            "description": "ok",
                                            "content": {
                                                "application/json": {
                                                    "schema": {
                                                        "$ref": "#/components/schemas/Missing"
                                                    }
                                                }
                                            },
                                        }
                                    },
                                }
                            }
                        },
                    ),
                ),
            ),
            "Broken local \\$ref pointer",
        ),
        (
            "external_ref",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(
                    200,
                    json=_minimal_openapi(
                        "management",
                        extra_paths={
                            "/api/v1/ext": {
                                "get": {
                                    "operationId": "external_ref_op",
                                    "responses": {
                                        "200": {
                                            "description": "ok",
                                            "content": {
                                                "application/json": {
                                                    "schema": {
                                                        "$ref": "https://evil.invalid/s.json"
                                                    }
                                                }
                                            },
                                        }
                                    },
                                }
                            }
                        },
                    ),
                ),
            ),
            "Non-local or unsupported \\$ref",
        ),
        (
            "sensitive_secret_in_schema",
            lambda r: r.__setitem__(
                "http://management.local:8000/openapi.json",
                httpx.Response(
                    200,
                    json=_minimal_openapi(
                        "management",
                        extra_paths={
                            "/api/v1/leak": {
                                "get": {
                                    "operationId": "leak_op",
                                    "description": "postgresql+psycopg://user:supersecret@db:5432/ml",
                                    "responses": {"200": {"description": "ok"}},
                                }
                            }
                        },
                    ),
                ),
            ),
            "sensitive content guard",
        ),
    ],
)
def test_exporter_rejects_failure_conditions(
    tmp_path: Path, case_name: str, mutator: Any, expected_match: str
) -> None:
    routes = _standard_routes()
    mutator(routes)
    dest = tmp_path / case_name
    with pytest.raises(ExportError, match=expected_match):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=dest,
            transport=_mock_transport(routes),
        )
    assert not dest.exists()


def test_oversized_response_url_credentials_and_invalid_provenance(tmp_path: Path) -> None:
    routes = _standard_routes()
    routes["http://management.local:8000/openapi.json"] = httpx.Response(
        200, content=b"{" + b" " * 4096 + b"}"
    )
    with pytest.raises(ExportError, match="exceeds maximum allowed size"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "oversized",
            max_bytes=2048,
            transport=_mock_transport(routes),
        )

    with pytest.raises(ExportError, match="embedded credentials"):
        export_contracts(
            management_url="http://user:pass@management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "creds",
            transport=_mock_transport(_standard_routes()),
        )

    bad_prov = tmp_path / "bad-prov.json"
    bad_prov.write_text(json.dumps({"provenance_version": 1, "env": {"SECRET": "x"}}))
    with pytest.raises(ExportError, match="forbidden key"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "bad-prov-out",
            provenance_file=bad_prov,
            transport=_mock_transport(_standard_routes()),
        )

    wrong_ep = _write_provenance(tmp_path / "wrong-ep.json", mgmt_url="http://different-host:8000")
    with pytest.raises(ExportError, match="does not match the exported service URL"):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=tmp_path / "wrong-ep-out",
            provenance_file=wrong_ep,
            transport=_mock_transport(_standard_routes()),
        )


@pytest.mark.parametrize("kubernetes", [False, True], ids=["compose", "kubernetes"])
def test_atomic_publication_symlink_rejection_and_backup_recovery(
    tmp_path: Path, kubernetes: bool
) -> None:
    options: dict[str, Any] = {}
    if kubernetes:
        provenance = _write_provenance(
            tmp_path / "evidence.json",
            evidence_type="release-image-inspect",
            mgmt_img=REGISTRY_DIGEST_A,
            mgmt_built_img=REGISTRY_DIGEST_A,
            pred_img=REGISTRY_DIGEST_A,
            pred_built_img=REGISTRY_DIGEST_A,
            image_type="registry_image_digest",
            evidence_source="oci-label-and-etc-revision",
            extra_service_fields={
                "oci_revision_label": SYNTHETIC_REV_A,
                "etc_source_revision": SYNTHETIC_REV_A,
            },
        )
        options = {
            "provenance_file": provenance,
            "kubernetes_observation": _write_kubernetes_observation(
                tmp_path / "observation.json", provenance
            ),
            "trusted_ci_run_id": "123456",
        }

    def publish(*, profile: str = "unspecified", **kwargs: Any) -> dict[str, Any]:
        return export_contracts(
            profile="k8s-production" if kubernetes else profile,
            **options,
            **kwargs,
        )

    # 1. Symlink destination must be rejected BEFORE resolving paths.
    real_target = tmp_path / "real-target"
    real_target.mkdir()
    link_dest = tmp_path / "symlink-contracts"
    link_dest.symlink_to(real_target, target_is_directory=True)
    with pytest.raises(ExportError, match="symlink destination"):
        publish(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=link_dest,
            replace=True,
            transport=_mock_transport(_standard_routes()),
        )
    assert list(real_target.iterdir()) == []

    # 2. Create initial valid bundle.
    dest = tmp_path / "contracts"
    publish(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=dest,
        profile="initial",
        transport=_mock_transport(_standard_routes()),
    )
    original_mgmt = (dest / MANAGEMENT_FILE).read_bytes()
    original_manifest = (dest / MANIFEST_FILE).read_bytes()

    # Without --replace, existing non-empty bundle is refused and preserved.
    with pytest.raises(ExportError, match="already contains files"):
        publish(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=dest,
            profile="second",
            transport=_mock_transport(_standard_routes()),
        )
    assert (dest / MANAGEMENT_FILE).read_bytes() == original_mgmt

    # Partial failure (management OK, prediction fails) preserves prior bundle.
    failing_routes = _standard_routes()
    failing_routes["http://prediction.local:8001/openapi.json"] = httpx.Response(503, text="down")
    with pytest.raises(ExportError, match="HTTP 503"):
        publish(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=dest,
            profile="broken",
            replace=True,
            transport=_mock_transport(failing_routes),
        )
    assert (dest / MANAGEMENT_FILE).read_bytes() == original_mgmt
    assert (dest / MANIFEST_FILE).read_bytes() == original_manifest

    # 3. Promotion rename failure restores previous valid bundle automatically.
    real_rename = os.rename
    calls = {"count": 0}

    def fail_second_rename(src: Any, dst: Any) -> None:
        calls["count"] += 1
        if calls["count"] == 2:
            raise OSError("simulated promotion failure")
        real_rename(src, dst)

    with patch("scripts.export_openapi.os.rename", side_effect=fail_second_rename):
        with pytest.raises(ExportError, match="Failed to promote"):
            publish(
                management_url="http://management.local:8000",
                prediction_url="http://prediction.local:8001",
                output_dir=dest,
                profile="failed-promote",
                replace=True,
                transport=_mock_transport(_standard_routes()),
            )
    assert (dest / MANAGEMENT_FILE).read_bytes() == original_mgmt
    assert (dest / MANIFEST_FILE).read_bytes() == original_manifest

    # 4. If both promotion AND backup restoration fail, backup is preserved intact on disk.
    calls_both = {"count": 0}

    def fail_promote_and_restore(src: Any, dst: Any) -> None:
        calls_both["count"] += 1
        if calls_both["count"] >= 2:
            raise OSError("simulated double failure")
        real_rename(src, dst)

    with patch("scripts.export_openapi.os.rename", side_effect=fail_promote_and_restore):
        with pytest.raises(ExportError, match="recoverable backup preserved at") as exc_info:
            publish(
                management_url="http://management.local:8000",
                prediction_url="http://prediction.local:8001",
                output_dir=dest,
                profile="failed-restore",
                replace=True,
                transport=_mock_transport(_standard_routes()),
            )
    backup_dirs = list(tmp_path.glob(".contracts.backup-*"))
    assert len(backup_dirs) == 1
    assert str(backup_dirs[0]) in str(exc_info.value)
    assert (backup_dirs[0] / MANAGEMENT_FILE).read_bytes() == original_mgmt
    assert (backup_dirs[0] / MANIFEST_FILE).read_bytes() == original_manifest
    # Restore manually for subsequent assertions.
    real_rename(backup_dirs[0], dest)

    # 5. Refuses to replace a directory with arbitrary non-contract files.
    user_dir = tmp_path / "user-files"
    user_dir.mkdir()
    (user_dir / "keep.txt").write_text("important", encoding="utf-8")
    with pytest.raises(ExportError, match="non-contract entries"):
        publish(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=user_dir,
            replace=True,
            transport=_mock_transport(_standard_routes()),
        )
    assert (user_dir / "keep.txt").read_text(encoding="utf-8") == "important"

    # 6. Explicit --replace updates contract-only directory cleanly, and tampering is detected.
    replaced = publish(
        management_url="http://management.local:8000",
        prediction_url="http://prediction.local:8001",
        output_dir=dest,
        profile="replaced",
        replace=True,
        transport=_mock_transport(_standard_routes()),
    )
    assert replaced["deployment_profile"] == ("k8s-production" if kubernetes else "replaced")
    if kubernetes:
        assert stat.S_IMODE(dest.stat().st_mode) == 0o700
        assert all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in dest.iterdir())

    (dest / PREDICTION_FILE).write_bytes(b'{"tampered": true}\n')
    with pytest.raises(ExportError, match="Digest mismatch"):
        verify_bundle(dest)
    assert main(["--verify-only", "--output-dir", str(dest)]) == 1


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_http_ok(url: str, proc: subprocess.Popen[str], timeout_seconds: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=3)
            raise RuntimeError(f"Server exited early rc={proc.returncode}\n{out}\n{err}")
        try:
            with urllib_request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise TimeoutError(f"Timed out waiting for {url}")


def test_live_network_http_export_against_real_management_and_gateway_factories(
    tmp_path: Path,
) -> None:
    """Exercise scripts/export_openapi.py over real TCP sockets against both app factories."""
    resolved_tmp = tmp_path.resolve()
    mgmt_port = _free_port()
    pred_port = _free_port()
    server_script = resolved_tmp / "run_live_pair.py"
    server_script.write_text(
        f"""
import threading
from contextlib import asynccontextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import uvicorn

import server as server_mod
from bootstrap.components import ModuleDefinition, ModuleExports
from bootstrap.ml_api import create_app as create_management
from bootstrap.ml_config import MLSettings
from bootstrap.ml_gateway import create_app as create_gateway
from bootstrap.ml_wiring import build_components
from src.api.auth import IdentityServices
from src.api.identity.routers import router as identity_router
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.ml import Actor
from src.infrastructure.persistence.ml_database import metadata
from src.infrastructure.security import JwtTokenCodec
from tests.ml.test_api import Identity
from tests.test_identity import SECRET, FakePasswords, FakeRepository

def main() -> None:
    tmp = Path({str(resolved_tmp)!r})
    ml_settings = MLSettings(
        database_url=f"sqlite:///{{tmp / 'ml.db'}}",
        artifact_root=tmp / "artifacts",
        dataset_root=tmp / "datasets",
    )
    components = build_components(ml_settings)
    metadata.create_all(components.database.engine)

    repo, passwords = FakeRepository(), FakePasswords()
    codec = JwtTokenCodec(SECRET, "backend", "backend-api")
    identity_service = IdentityService(
        repo, passwords, codec, access_token_seconds=900, dummy_password_hash="dummy"
    )

    @asynccontextmanager
    async def id_lifespan(_ctx):
        yield ModuleExports(services=IdentityServices(identity_service))

    id_module = ModuleDefinition(
        name="identity", kind="platform", routers=(identity_router,), lifespan=id_lifespan
    )
    config = Settings(
        _env_file=None,
        task_backend="disabled",
        identity_enabled=True,
        identity_database_url="postgresql+psycopg://identity@fixture/ml",
        jwt_secret=SECRET,
    )
    no_mongo = Settings(
        _env_file=None, task_backend="disabled", mongo_enabled=False, identity_enabled=False
    )
    real_open = server_mod.open_resources

    async def open_without_mongo(stack, _cfg):
        return await real_open(stack, no_mongo)

    fake_ingress = SimpleNamespace(service=SimpleNamespace(), source_management=SimpleNamespace())
    with (
        patch("bootstrap.config.load_settings", return_value=config),
        patch("bootstrap.wiring.build_modules", return_value=[id_module]),
        patch("bootstrap.ml_api.build_components", return_value=components),
        patch("bootstrap.ml_api.MLSettings.from_env", return_value=ml_settings),
        patch("bootstrap.ingestion_wiring.ingress_enabled", return_value=True),
        patch("bootstrap.ingestion_wiring.build_ingestion", return_value=fake_ingress),
        patch("bootstrap.catalog_wiring.build_catalog", return_value=SimpleNamespace()),
        patch("server.open_resources", side_effect=open_without_mongo),
    ):
        mgmt_app = create_management()
        gw_app = create_gateway(
            components=components,
            identity=Identity(Actor("tenant-live", "actor-live", frozenset())),
        )
        t1 = threading.Thread(
            target=uvicorn.run,
            kwargs={{
                "app": mgmt_app,
                "host": "127.0.0.1",
                "port": {mgmt_port},
                "log_level": "error",
            }},
            daemon=True,
        )
        t1.start()
        uvicorn.run(gw_app, host="127.0.0.1", port={pred_port}, log_level="error")

if __name__ == "__main__":
    main()
""",
        encoding="utf-8",
    )

    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT)
    env.pop("GITHUB_ACTIONS", None)
    env.pop("GITHUB_RUN_ID", None)
    proc = subprocess.Popen(
        [sys.executable, str(server_script)],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        mgmt_url = f"http://127.0.0.1:{mgmt_port}"
        pred_url = f"http://127.0.0.1:{pred_port}"
        _wait_http_ok(f"{mgmt_url}/api/v1/platform/info", proc)
        _wait_http_ok(f"{pred_url}/api/v1/platform/info", proc)

        bundle_dir = resolved_tmp / "exported-contracts"
        cli = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts" / "export_openapi.py"),
                "--management-url",
                mgmt_url,
                "--prediction-url",
                pred_url,
                "--output-dir",
                str(bundle_dir),
                "--profile",
                "local-full-factory",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert cli.returncode == 0, f"CLI failed: {cli.stderr}"
        summary = json.loads(cli.stdout)
        assert summary["status"] == "EXPORTED"
        assert summary["provenance_status"] == "UNVERIFIED"
        assert summary["source_revision"] is None

        verify_cli = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts" / "export_openapi.py"),
                "--verify-only",
                "--output-dir",
                str(bundle_dir),
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert verify_cli.returncode == 0, f"Verify failed: {verify_cli.stderr}"

        # Assert required PR A, PR B, Dataset, and Gateway operation IDs (no brittle path counts).
        mgmt_spec = json.loads((bundle_dir / MANAGEMENT_FILE).read_text(encoding="utf-8"))
        pred_spec = json.loads((bundle_dir / PREDICTION_FILE).read_text(encoding="utf-8"))

        schemas = mgmt_spec["components"]["schemas"]
        for provider in ("Oracle", "S3"):
            for action in ("Register", "Version"):
                schema = schemas[f"{provider}Source{action}Request"]
                assert "expected_template_digest" not in schema["required"]
                digest = schema["properties"]["expected_template_digest"]["anyOf"][0]
                assert digest["type"] == "string" and digest["pattern"] == r"^[0-9a-f]{64}$"
        for schema in ("SourceRegisterRequest", "SourceVersionRequest"):
            assert "expected_template_digest" not in schemas[schema]["properties"]

        for (method, path), op_id in {
            **EXPECTED_CORE_AND_IDENTITY_OPERATION_IDS,
            **EXPECTED_PRB_OPERATION_IDS,
            **EXPECTED_DATASET_AUDIT_OPERATION_IDS,
        }.items():
            assert path in mgmt_spec["paths"], f"Missing required Management path: {path}"
            assert mgmt_spec["paths"][path][method]["operationId"] == op_id

        for suffix, op_id, dto, required in (
            (
                "table",
                "verify_catalog_table",
                "TableLookupResponse",
                {"catalog", "schema", "table"},
            ),
            (
                "tables/search",
                "search_catalog_tables",
                "TableSearchResponse",
                {"catalog", "schema", "prefix"},
            ),
        ):
            path = f"/api/v1/catalog/{{connection_ref}}/{suffix}"
            operation = mgmt_spec["paths"][path]["get"]
            assert operation["operationId"] == op_id
            assert {
                p["name"] for p in operation["parameters"] if p["in"] == "query" and p["required"]
            } == required
            responses = operation["responses"]
            assert responses["200"]["content"]["application/json"]["schema"]["$ref"] == (
                f"#/components/schemas/{dto}"
            )
            assert responses["422"]["content"]["application/json"]["schema"]["$ref"] == (
                "#/components/schemas/CollectionError"
            )
            assert {"401", "403", "429", "503", "504"} <= responses.keys()
            assert path not in pred_spec["paths"]

        for suffix, op_id, dto, expected_params in (
            (
                "table",
                "verify_oracle_catalog_table",
                "OracleTableLookupResponse",
                {"owner", "table"},
            ),
            (
                "tables/search",
                "search_oracle_catalog_tables",
                "OracleTableSearchResponse",
                {"owner", "prefix", "limit", "offset"},
            ),
        ):
            path = f"/api/v1/catalog/native/oracle/{{connection}}/{suffix}"
            operation = mgmt_spec["paths"][path]["get"]
            assert operation["operationId"] == op_id
            parameters = {p["name"]: p for p in operation["parameters"] if p["in"] == "query"}
            assert parameters.keys() == expected_params
            if suffix.endswith("search"):
                assert parameters["limit"]["schema"]["default"] == 25
            responses = operation["responses"]
            assert responses["200"]["content"]["application/json"]["schema"]["$ref"] == (
                f"#/components/schemas/{dto}"
            )
            for status in ("404", "422"):
                assert responses[status]["content"]["application/json"]["schema"]["$ref"] == (
                    "#/components/schemas/CollectionError"
                )
            assert path not in pred_spec["paths"]

        for suffix, operation_id, schema, required, optional in (
            (
                "object",
                "verify_s3_catalog_object",
                "ObjectLookupResponse",
                {"bucket", "key"},
                set(),
            ),
            (
                "objects/search",
                "search_s3_catalog_objects",
                "ObjectSearchResponse",
                {"bucket", "prefix", "name_prefix"},
                {"limit", "cursor"},
            ),
        ):
            path = f"/api/v1/catalog/native/s3/{{connection}}/{suffix}"
            operation = mgmt_spec["paths"][path]["get"]
            assert operation["operationId"] == operation_id
            params = {p["name"]: p for p in operation["parameters"] if p["in"] == "query"}
            assert params.keys() == required | optional
            assert {name for name, p in params.items() if p["required"]} == required
            if optional:
                assert params["limit"]["schema"]["default"] == 25
            responses = operation["responses"]
            assert responses["200"]["content"]["application/json"]["schema"]["$ref"] == (
                f"#/components/schemas/{schema}"
            )
            for status in ("404", "422"):
                assert responses[status]["content"]["application/json"]["schema"]["$ref"] == (
                    "#/components/schemas/CollectionError"
                )
            assert path not in pred_spec["paths"]

        expected_gateway_ops = {
            ("get", "/api/v1/platform/info"): "get_platform_info",
            ("get", "/api/v1/platform/capabilities"): "list_platform_capabilities",
            ("post", "/api/v1/prediction/predict"): "predict_api_v1_prediction_predict_post",
            ("get", "/api/v1/prediction/endpoints"): "list_prediction_endpoints",
            ("get", "/health/live"): "live_health_live_get",
            ("get", "/health/ready"): "ready_health_ready_get",
        }
        for (method, path), op_id in expected_gateway_ops.items():
            assert path in pred_spec["paths"], f"Missing required Gateway path: {path}"
            assert pred_spec["paths"][path][method]["operationId"] == op_id

        # Verify integrated PR #36 Dataset Builder v1/v2 and lineage receipt union schemas.
        schemas = mgmt_spec["components"]["schemas"]
        builder_ver = schemas["BuildRequest"]["properties"]["builder_version"]
        assert builder_ver["enum"] == ["1.0.0", "2.0.0"]
        assert builder_ver["default"] == "1.0.0"
        assert "native_limits" in schemas["BuilderDetail"]["properties"]
        assert "NativeBuildReceipt" in schemas
        assert "TransformationEvidence" in schemas
        receipt_refs = {
            item.get("$ref")
            for item in schemas["DatasetLineage"]["properties"]["receipt"]["anyOf"]
            if "$ref" in item
        }
        assert receipt_refs == {
            "#/components/schemas/BuildReceipt",
            "#/components/schemas/NativeBuildReceipt",
        }
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3)


@pytest.mark.parametrize("trusted", [True, False])
def test_prefixed_bridge_requires_trusted_release_provenance(tmp_path, monkeypatch, trusted):
    from scripts.export_prefixed_compose_contracts import main as bridge_cli

    def start(role, prefix):
        class FixtureHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                response = {
                    "/health/live": {"status": "alive"},
                    "/api/v1/platform/info": {
                        "service": role,
                        "openapi_url": prefix + "/openapi.json",
                    },
                    "/openapi.json": {**_minimal_openapi(role), "servers": [{"url": prefix}]},
                }.get(self.path)
                self.send_response(200 if response is not None else 404)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, thread

    management, mt = start("management", "/mgmt")
    gateway, gt = start("prediction-gateway", "/gateway")
    bridge_port = _free_port()
    base = f"http://127.0.0.1:{bridge_port}"
    bundle = tmp_path / "bundle"
    try:
        provenance = _write_provenance(
            tmp_path / "evidence.json",
            mgmt_url=base + "/mgmt",
            pred_url=base + "/gateway",
            evidence_type="release-image-inspect",
            mgmt_img=REGISTRY_DIGEST_A,
            mgmt_built_img=REGISTRY_DIGEST_A,
            pred_img=REGISTRY_DIGEST_A,
            pred_built_img=REGISTRY_DIGEST_A,
            image_type="registry_image_digest",
            evidence_source="oci-label-and-etc-revision",
            extra_service_fields={
                "oci_revision_label": SYNTHETIC_REV_A,
                "etc_source_revision": SYNTHETIC_REV_A,
            },
        )
        observation = _write_kubernetes_observation(tmp_path / "observation.json", provenance)
        monkeypatch.setenv("GITHUB_ACTIONS", "true" if trusted else "false")
        monkeypatch.setenv("GITHUB_RUN_ID", "123456")
        status = bridge_cli(
            [
                "--management-upstream",
                f"http://127.0.0.1:{management.server_port}",
                "--prediction-upstream",
                f"http://127.0.0.1:{gateway.server_port}",
                "--bridge-port",
                str(bridge_port),
                "--profile",
                "k8s-production",
                "--output-dir",
                str(bundle),
                "--provenance-file",
                str(provenance),
                "--kubernetes-observation",
                str(observation),
                "--require-verified-provenance",
            ]
        )
        if trusted:
            assert status == 0
            verified = verify_bundle(bundle, require_verified_provenance=True)
            assert verified["deployment_profile"] == "k8s-production"
            assert verified["kubernetes"] == {
                "backend_plan_digest": IMG_ID_B,
                "exporter_image": REGISTRY_DIGEST_B,
                "observation_digest": "sha256:"
                + hashlib.sha256(observation.read_bytes()).hexdigest(),
            }
            assert verified["contracts"]["prediction"]["image_identity"] == REGISTRY_DIGEST_A
        else:
            assert status == 1
            assert not bundle.exists()
    finally:
        for server, thread in ((management, mt), (gateway, gt)):
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


@pytest.mark.parametrize("drift", ["missing", "release", "image", "pod", "ci-run", "hard-link"])
def test_kubernetes_export_rejects_missing_or_contradictory_observation(tmp_path, drift):
    evidence = _write_provenance(
        tmp_path / "provenance.json",
        evidence_type="release-image-inspect",
        mgmt_img=REGISTRY_DIGEST_A,
        mgmt_built_img=REGISTRY_DIGEST_A,
        pred_img=REGISTRY_DIGEST_A,
        pred_built_img=REGISTRY_DIGEST_A,
        image_type="registry_image_digest",
        evidence_source="oci-label-and-etc-revision",
        extra_service_fields={
            "oci_revision_label": SYNTHETIC_REV_A,
            "etc_source_revision": SYNTHETIC_REV_A,
        },
    )
    observation = _write_kubernetes_observation(tmp_path / "observation.json", evidence)
    receipt = json.loads(observation.read_bytes())
    if drift == "release":
        receipt["release_revision"] = SYNTHETIC_REV_B
    elif drift == "image":
        receipt["runtime_digest"] = IMG_ID_MISMATCH
    elif drift == "pod":
        receipt["services"]["ml-gateway"]["ready_pod_uids"] = []
    elif drift == "ci-run":
        receipt["ci_run_id"] = "different-ci-run"
    elif drift == "hard-link":
        os.link(observation, tmp_path / "unexpected-link")
    observation.write_text(json.dumps(receipt))
    output = tmp_path / "bundle"
    message = {
        "missing": "backend observation",
        "release": "does not match the exported release",
        "ci-run": "does not match the exported release",
        "hard-link": "must be a private regular file",
    }.get(drift, "observed ready Pod")
    with pytest.raises(ExportError, match=message):
        export_contracts(
            management_url="http://management.local:8000",
            prediction_url="http://prediction.local:8001",
            output_dir=output,
            profile="k8s-production",
            provenance_file=evidence,
            kubernetes_observation=None if drift == "missing" else observation,
            trusted_ci_run_id="123456",
            transport=_mock_transport(_standard_routes()),
        )
    assert not output.exists()
