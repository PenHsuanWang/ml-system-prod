"""Offline verifier regression tests for Kubernetes provider runtime qualification.

NOTE: These tests exercise ``validate_pod_isolation``, ``validate_network_policies``,
and the live ``verify_namespace`` orchestration function using controlled mocked
``kubectl`` responses. Passing these offline regression tests proves verifier
correctness (fail-closed behavior), NOT actual live Kubernetes cluster qualification.
"""

from __future__ import annotations

import copy
import json
import stat
from typing import Any

import pytest

from scripts.qualification_provenance import evidence_sha256, git_candidate_identity
from scripts.verify_k8s_provider_runtime import (
    DEFAULT_UNRELATED_WORKLOADS,
    EXPECTED_SDKS,
    ROOT,
    validate_pod_isolation,
    verify_namespace,
)

ALL_CAPS = {"oracle-acquisition", "oracle-discovery", "s3-acquisition", "s3-discovery"}
IMMUTABLE_DIGEST = "sha256:" + "a" * 64
IMMUTABLE_IMAGE = f"registry.example/ml@{IMMUTABLE_DIGEST}"
IMMUTABLE_IMAGE_ID = f"docker-pullable://{IMMUTABLE_IMAGE}"
UNRELATED_ROLES = (
    "ml-gateway",
    "ml-supervisor",
    "ml-control",
    "ml-dataset-build-worker",
    "ml-relay",
)


def _mount(
    files: list[str],
    *,
    mode: str = "0o400",
    uid: int = 10001,
    symlink: bool = False,
    readable: bool = True,
    dir_mode: str = "0o700",
    dir_uid: int = 10001,
    path_has_symlink: bool = False,
    derived_required_files: list[str] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "exists": True,
        "dir_mode": dir_mode,
        "dir_uid": dir_uid,
        "path_has_symlink": path_has_symlink,
        "files": [
            {
                "name": name,
                "is_regular": not symlink,
                "is_symlink": symlink,
                "mode": mode,
                "uid": uid,
                "gid": uid,
                "readable": readable,
            }
            for name in files
        ],
    }
    if derived_required_files is not None:
        entry["derived_required_files"] = derived_required_files
    return entry


def _absent() -> dict[str, Any]:
    return {"exists": False}


def _compliant_inspect_payload(role: str, candidate_sha: str) -> dict[str, Any]:
    if role == "ml-management":
        mounts = {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _absent(),
            "oracle/discovery/config": _mount(["connections.json", "policy.json"]),
            "oracle/discovery/secrets": _mount(
                ["0-password-file"], derived_required_files=["0-password-file"]
            ),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _absent(),
            "s3/discovery/config": _mount(["connections.json", "policy.json"]),
            "s3/discovery/secrets": _mount(
                ["0-access-key-id-file", "0-secret-access-key-file"],
                derived_required_files=["0-access-key-id-file", "0-secret-access-key-file"],
            ),
        }
    elif role == "ml-ingestion-worker":
        mounts = {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _mount(
                ["0-password-file"], derived_required_files=["0-password-file"]
            ),
            "oracle/discovery/config": _absent(),
            "oracle/discovery/secrets": _absent(),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _mount(
                ["0-access-key-id-file", "0-secret-access-key-file"],
                derived_required_files=["0-access-key-id-file", "0-secret-access-key-file"],
            ),
            "s3/discovery/config": _absent(),
            "s3/discovery/secrets": _absent(),
        }
    else:
        mounts = {
            f"{p}/{r}/{k}": _absent()
            for p in ("oracle", "s3")
            for r in ("acquisition", "discovery")
            for k in ("config", "secrets")
        }
    return {
        "uid": 10001,
        "gid": 10001,
        "sdks": dict(EXPECTED_SDKS),
        "source_revision": candidate_sha,
        "mounts": mounts,
    }


def _compliant_cluster_state(candidate_sha: str) -> dict[str, Any]:
    all_roles = ("ml-management", "ml-ingestion-worker", *UNRELATED_ROLES)
    deployments: dict[str, dict[str, Any]] = {}
    pods_by_selector: dict[str, list[dict[str, Any]]] = {}
    exec_by_pod: dict[str, dict[str, Any]] = {}

    for role in all_roles:
        replicas = 2 if role == "ml-management" else 1
        deployments[role] = {
            "metadata": {"name": role, "generation": 3},
            "spec": {"replicas": replicas, "selector": {"matchLabels": {"app": role}}},
            "status": {
                "observedGeneration": 3,
                "readyReplicas": replicas,
                "updatedReplicas": replicas,
                "availableReplicas": replicas,
            },
        }
        pods = []
        for idx in range(replicas):
            pod_name = f"{role}-pod-{idx}"
            pods.append(
                {
                    "metadata": {"name": pod_name},
                    "spec": {
                        "volumes": [
                            {"name": "shared-raw", "persistentVolumeClaim": {"claimName": "raw"}}
                        ],
                        "containers": [
                            {
                                "name": "app",
                                "volumeMounts": [
                                    {"name": "shared-raw", "mountPath": "/app/var/raw-snapshots"}
                                ],
                            }
                        ],
                    },
                    "status": {
                        "phase": "Running",
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "containerStatuses": [
                            {
                                "name": "app",
                                "ready": True,
                                "image": IMMUTABLE_IMAGE,
                                "imageID": IMMUTABLE_IMAGE_ID,
                            }
                        ],
                    },
                }
            )
            exec_by_pod[pod_name] = _compliant_inspect_payload(role, candidate_sha)
        pods_by_selector[f"app={role}"] = pods

    policies = [
        {
            "metadata": {"name": "production-management"},
            "spec": {
                "podSelector": {"matchLabels": {"app": "ml-management"}},
                "policyTypes": ["Egress"],
                "egress": [
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.10/32"}}],
                        "ports": [{"protocol": "TCP", "port": 2484}],
                    },
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.20/32"}}],
                        "ports": [{"protocol": "TCP", "port": 443}],
                    },
                ],
            },
        },
        {
            "metadata": {"name": "production-ingestion-worker"},
            "spec": {
                "podSelector": {"matchLabels": {"app": "ml-ingestion-worker"}},
                "policyTypes": ["Egress"],
                "egress": [
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.11/32"}}],
                        "ports": [{"protocol": "TCP", "port": 2484}],
                    },
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.21/32"}}],
                        "ports": [{"protocol": "TCP", "port": 443}],
                    },
                ],
            },
        },
    ]

    return {
        "namespace": {
            "metadata": {"name": "ml-prod-test", "uid": "11111111-2222-3333-4444-555555555555"}
        },
        "deployments": deployments,
        "pods_by_selector": pods_by_selector,
        "exec_by_pod": exec_by_pod,
        "policies": policies,
    }


def _mock_kubectl(state: dict[str, Any]):
    def runner(context: str, namespace: str, *args: str, timeout: int = 30) -> str:
        if args[:2] == ("get", "namespace"):
            return json.dumps(state["namespace"])
        if args[:2] == ("get", "deployment"):
            name = args[2]
            if name not in state["deployments"]:
                raise RuntimeError(f"deployment {name} not found")
            return json.dumps(state["deployments"][name])
        if args[:2] == ("get", "pods"):
            selector = args[args.index("-l") + 1]
            return json.dumps({"items": state["pods_by_selector"].get(selector, [])})
        if args[:2] == ("get", "networkpolicy"):
            return json.dumps({"items": state["policies"]})
        if args[0] == "exec":
            pod_name = args[1].removeprefix("pod/")
            if pod_name not in state["exec_by_pod"]:
                raise RuntimeError(f"exec failed on {pod_name}")
            return json.dumps(state["exec_by_pod"][pod_name])
        raise RuntimeError(f"Unexpected kubectl call: {args}")

    return runner


def test_verify_namespace_passes_only_with_complete_multi_replica_and_unrelated_evidence(tmp_path):
    """Verify verify_namespace passes with complete multi-replica, policy, and provenance data."""
    sha = git_candidate_identity(ROOT)["candidate_sha"]
    state = _compliant_cluster_state(sha)
    out = tmp_path / "k8s-report.json"
    expected_egress = {
        "oracle-discovery": {"cidrs": ["192.0.2.10/32"], "ports": [2484]},
        "s3-discovery": {"cidrs": ["192.0.2.20/32"], "ports": [443]},
        "oracle-acquisition": {"cidrs": ["192.0.2.11/32"], "ports": [2484]},
        "s3-acquisition": {"cidrs": ["192.0.2.21/32"], "ports": [443]},
    }
    report = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=out,
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        expected_egress=expected_egress,
        kubectl_runner=_mock_kubectl(state),
    )
    assert report["status"] == "PASSED", report["violations"]
    assert len(report["management_replicas"]) == 2
    assert set(report["unrelated_replicas"]) == set(DEFAULT_UNRELATED_WORKLOADS)
    assert report["network_policy_manifests_verified"] is True
    # Manifest verification never claims CNI enforcement without an active probe.
    assert report["network_policy_cni_enforcement_status"] == "NOT_VERIFIED_UNAVAILABLE"
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    assert evidence_sha256(report) == report["evidence_sha256"]


@pytest.mark.parametrize(
    ("fault", "expected_fragment"),
    [
        ("missing_unrelated_deployment", "ml-gateway:DEPLOYMENT_UNAVAILABLE"),
        ("unready_pod", "ml-management/ml-management-pod-1:POD_NOT_READY"),
        ("incomplete_rollout", "ml-management:ROLLOUT_INCOMPLETE"),
        ("root_runtime", "ml-management/ml-management-pod-0:ROOT_OR_INVALID_UID"),
        (
            "wrong_file_owner",
            "ml-ingestion-worker/ml-ingestion-worker-pod-0:oracle/acquisition/secrets/0-password-file:WRONG_FILE_OWNER",
        ),
        (
            "unsafe_file_mode",
            "ml-ingestion-worker/ml-ingestion-worker-pod-0:oracle/acquisition/secrets/0-password-file:BAD_MODE",
        ),
        (
            "empty_secret_dir",
            "ml-ingestion-worker/ml-ingestion-worker-pod-0:oracle/acquisition/secrets:EMPTY_REQUIRED_SECRET_DIR",
        ),
        (
            "missing_config_file",
            "ml-management/ml-management-pod-0:oracle/acquisition/config/policy.json:MISSING_REQUIRED_FILE",
        ),
        (
            "unsafe_symlink",
            "ml-ingestion-worker/ml-ingestion-worker-pod-0:s3/acquisition/secrets/0-access-key-id-file:UNSAFE_FILE",
        ),
        (
            "symlink_parent_dir",
            "ml-management/ml-management-pod-0:oracle/discovery/secrets:SYMLINK_IN_DIRECTORY_PATH",
        ),
        ("acq_secret_in_mgmt", "ml-management/ml-management-pod-0:oracle-acq-secret-leaked"),
        ("disc_secret_in_worker", "ml-ingestion-worker/ml-ingestion-worker-pod-0:s3-disc-leaked"),
        (
            "unrelated_secret_leak",
            "ml-gateway/ml-gateway-pod-0:oracle/acquisition/secrets:UNRELATED_PROVIDER_MOUNT",
        ),
        (
            "shared_pvc_secret",
            "ml-ingestion-worker/ml-ingestion-worker-pod-0:provider-secret-vol:PROVIDER_SECRET_ON_SHARED_PVC",
        ),
        ("wrong_image_identity", "PROVENANCE:IMAGE_MANIFEST_DIGEST_MISMATCH"),
        ("wrong_candidate_revision", "PROVENANCE:SOURCE_REVISION_MISMATCH"),
        (
            "missing_policy_scope",
            "NETWORK_POLICY:oracle-acquisition:MISSING_EGRESS_POLICY_FOR_ml-ingestion-worker",
        ),
    ],
)
def test_verify_namespace_fails_closed_on_every_f01_negative_case(
    tmp_path, fault, expected_fragment
):
    """Verify FIX01-FIX08 & FIX21: incomplete, unsafe, or mismatched cluster checks fail."""
    sha = git_candidate_identity(ROOT)["candidate_sha"]
    state = _compliant_cluster_state(sha)

    if fault == "missing_unrelated_deployment":
        del state["deployments"]["ml-gateway"]
    elif fault == "unready_pod":
        state["pods_by_selector"]["app=ml-management"][1]["status"]["conditions"][0]["status"] = (
            "False"
        )
    elif fault == "incomplete_rollout":
        state["deployments"]["ml-management"]["status"]["readyReplicas"] = 1
    elif fault == "root_runtime":
        state["exec_by_pod"]["ml-management-pod-0"]["uid"] = 0
    elif fault == "wrong_file_owner":
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["oracle/acquisition/secrets"][
            "files"
        ][0]["uid"] = 0
    elif fault == "unsafe_file_mode":
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["oracle/acquisition/secrets"][
            "files"
        ][0]["mode"] = "0o600"
    elif fault == "empty_secret_dir":
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["oracle/acquisition/secrets"][
            "files"
        ] = []
    elif fault == "missing_config_file":
        state["exec_by_pod"]["ml-management-pod-0"]["mounts"]["oracle/acquisition/config"][
            "files"
        ] = [
            f
            for f in state["exec_by_pod"]["ml-management-pod-0"]["mounts"][
                "oracle/acquisition/config"
            ]["files"]
            if f["name"] != "policy.json"
        ]
    elif fault == "unsafe_symlink":
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["s3/acquisition/secrets"][
            "files"
        ][0]["is_symlink"] = True
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["s3/acquisition/secrets"][
            "files"
        ][0]["is_regular"] = False
    elif fault == "symlink_parent_dir":
        state["exec_by_pod"]["ml-management-pod-0"]["mounts"]["oracle/discovery/secrets"][
            "path_has_symlink"
        ] = True
    elif fault == "acq_secret_in_mgmt":
        state["exec_by_pod"]["ml-management-pod-0"]["mounts"]["oracle/acquisition/secrets"] = (
            _mount(["0-password-file"])
        )
    elif fault == "disc_secret_in_worker":
        state["exec_by_pod"]["ml-ingestion-worker-pod-0"]["mounts"]["s3/discovery/secrets"] = (
            _mount(["0-secret-access-key-file"])
        )
    elif fault == "unrelated_secret_leak":
        state["exec_by_pod"]["ml-gateway-pod-0"]["mounts"]["oracle/acquisition/secrets"] = _mount(
            ["0-password-file"]
        )
    elif fault == "shared_pvc_secret":
        pod = state["pods_by_selector"]["app=ml-ingestion-worker"][0]
        pod["spec"]["volumes"].append(
            {"name": "provider-secret-vol", "secret": {"secretName": "ora"}}
        )
        pod["spec"]["containers"][0]["volumeMounts"].append(
            {"name": "provider-secret-vol", "mountPath": "/app/var/raw-snapshots/leaked"}
        )
    elif fault == "wrong_image_identity":
        other = "docker-pullable://registry.example/ml@sha256:" + "f" * 64
        state["pods_by_selector"]["app=ml-management"][0]["status"]["containerStatuses"][0][
            "imageID"
        ] = other
    elif fault == "wrong_candidate_revision":
        state["exec_by_pod"]["ml-management-pod-0"]["source_revision"] = "0" * 40
    elif fault == "missing_policy_scope":
        state["policies"] = [
            p for p in state["policies"] if p["metadata"]["name"] != "production-ingestion-worker"
        ]

    report = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / f"{fault}.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        kubectl_runner=_mock_kubectl(state),
    )
    assert report["status"] == "FAILED"
    assert any(expected_fragment in v for v in report["violations"]), report["violations"]


def test_validate_pod_isolation_fails_closed_when_unrelated_observations_are_omitted():
    """Verify FIX05 & FIX06: omitting unrelated workload evidence never produces a clean pass."""
    sha = "a" * 40
    mgmt = _compliant_inspect_payload("ml-management", sha)
    worker = _compliant_inspect_payload("ml-ingestion-worker", sha)
    violations = validate_pod_isolation(mgmt, worker, ALL_CAPS, unrelated=None)
    assert "UNRELATED_WORKLOADS:MISSING_OBSERVATIONS" in violations

    partial_unrelated = copy.deepcopy({"ml-gateway": _compliant_inspect_payload("ml-gateway", sha)})
    violations_partial = validate_pod_isolation(mgmt, worker, ALL_CAPS, unrelated=partial_unrelated)
    assert "ml-supervisor:MISSING_UNRELATED_OBSERVATION" in violations_partial
