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

from scripts.qualification_provenance import (
    PROVENANCE_COMPLETE,
    PROVENANCE_INCOMPLETE_LOCAL,
    evidence_sha256,
    git_candidate_identity,
)
from scripts.verify_k8s_provider_runtime import (
    DEFAULT_UNRELATED_WORKLOADS,
    DYNAMIC_SERVING_POD_SELECTOR,
    EXPECTED_SDKS,
    ROOT,
    validate_network_policies,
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
    assert report["network_policy_required_rules_verified"] is True
    assert report["network_policy_no_broader_egress_proven"] is False
    # Manifest verification never claims CNI enforcement without an active probe.
    assert report["network_policy_cni_enforcement_status"] == "NOT_VERIFIED_UNAVAILABLE"
    assert report["provenance_status"] == PROVENANCE_COMPLETE
    assert report["evidence_class"] == "CANDIDATE_BOUND_RUNTIME_QUALIFICATION"
    assert report["is_protected_release_receipt"] is False
    scope = report["workload_observation_scope"]
    assert scope["enrolled_unrelated_workloads"] == list(DEFAULT_UNRELATED_WORKLOADS)
    assert scope["dynamic_serving_scope"] == "NONE_ACTIVE_AT_INSPECTION_TIME"
    assert scope["complete_unrelated_inventory_verified"] is True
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

    # FIX2-12: deliberately empty required unrelated inventory fails closed.
    violations_empty = validate_pod_isolation(
        mgmt, worker, ALL_CAPS, unrelated={}, required_unrelated_roles=()
    )
    assert "UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY" in violations_empty


def test_validate_network_policies_rejects_swapped_cidr_port_pairs():
    """Verify FIX2-11: egress CIDRs and ports are verified per-rule, never independently unioned."""
    # Swap the ports between the Oracle CIDR (192.0.2.10/32) and S3 CIDR (192.0.2.20/32).
    # An independent-union check would falsely pass because both CIDRs and both ports appear.
    swapped_policies = [
        {
            "metadata": {"name": "production-management"},
            "spec": {
                "podSelector": {"matchLabels": {"app": "ml-management"}},
                "policyTypes": ["Egress"],
                "egress": [
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.10/32"}}],
                        "ports": [{"protocol": "TCP", "port": 443}],
                    },
                    {
                        "to": [{"ipBlock": {"cidr": "192.0.2.20/32"}}],
                        "ports": [{"protocol": "TCP", "port": 2484}],
                    },
                ],
            },
        }
    ]
    expected = {
        "oracle-discovery": {"cidrs": ["192.0.2.10/32"], "ports": [2484]},
        "s3-discovery": {"cidrs": ["192.0.2.20/32"], "ports": [443]},
    }
    violations = validate_network_policies(
        swapped_policies, {"oracle-discovery", "s3-discovery"}, expected_egress=expected
    )
    assert "NETWORK_POLICY:oracle-discovery:MISSING_APPROVED_EGRESS_RULE_PAIR" in violations
    assert "NETWORK_POLICY:s3-discovery:MISSING_APPROVED_EGRESS_RULE_PAIR" in violations


def test_verify_namespace_inspects_dynamic_serving_pods_and_rejects_empty_inventory(tmp_path):
    """Verify FIX2-12: active dynamic serving pods are inspected and empty inventory fails."""
    sha = git_candidate_identity(ROOT)["candidate_sha"]
    state = _compliant_cluster_state(sha)

    serving_pod = {
        "metadata": {"name": "ml-serve-v1-pod"},
        "spec": {"volumes": [], "containers": [{"name": "serving", "volumeMounts": []}]},
        "status": {
            "phase": "Running",
            "conditions": [{"type": "Ready", "status": "True"}],
            "containerStatuses": [
                {
                    "name": "serving",
                    "ready": True,
                    "image": IMMUTABLE_IMAGE,
                    "imageID": IMMUTABLE_IMAGE_ID,
                }
            ],
        },
    }
    state["pods_by_selector"][DYNAMIC_SERVING_POD_SELECTOR] = [serving_pod]
    state["exec_by_pod"]["ml-serve-v1-pod"] = _compliant_inspect_payload("ml-serving", sha)

    clean_report = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "clean-serving.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        kubectl_runner=_mock_kubectl(state),
    )
    assert clean_report["status"] == "PASSED", clean_report["violations"]
    assert (
        clean_report["workload_observation_scope"]["dynamic_serving_scope"]
        == "INSPECTED_ACTIVE_SERVING_PODS"
    )
    assert clean_report["workload_observation_scope"]["observed_dynamic_serving_pods"] == [
        "ml-serve-v1-pod"
    ]

    # Now leak an acquisition secret into the dynamic serving pod -> must fail closed.
    leaked_state = copy.deepcopy(state)
    leaked_state["exec_by_pod"]["ml-serve-v1-pod"]["mounts"]["oracle/acquisition/secrets"] = _mount(
        ["0-password-file"]
    )
    leaked_report = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "leaked-serving.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        kubectl_runner=_mock_kubectl(leaked_state),
    )
    assert leaked_report["status"] == "FAILED"
    assert any(
        "ml-serving-dynamic/ml-serve-v1-pod:oracle/acquisition/secrets:UNRELATED_PROVIDER_MOUNT"
        in v
        for v in leaked_report["violations"]
    ), leaked_report["violations"]

    # Deliberately passing empty unrelated_workloads must fail closed.
    empty_inv_report = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "empty-inventory.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        unrelated_workloads=(),
        kubectl_runner=_mock_kubectl(state),
    )
    assert empty_inv_report["status"] == "FAILED"
    assert "UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY" in empty_inv_report["violations"]


def test_verify_namespace_fails_closed_on_missing_image_id_and_missing_source_revision(tmp_path):
    """Verify FIX2-09/10: missing imageID or source revision fails; local smoke is incomplete."""
    sha = git_candidate_identity(ROOT)["candidate_sha"]

    # Case 1: requested image matches immutable digest, but actual container imageID is empty.
    missing_id_state = _compliant_cluster_state(sha)
    missing_id_state["pods_by_selector"]["app=ml-management"][0]["status"]["containerStatuses"][0][
        "imageID"
    ] = ""
    rep_id = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "missing-image-id.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        kubectl_runner=_mock_kubectl(missing_id_state),
    )
    assert rep_id["status"] == "FAILED"
    assert any("PROVENANCE:MISSING_OBSERVED_IMAGE_ID" in v for v in rep_id["violations"]), rep_id[
        "violations"
    ]

    # Case 2: missing source_revision in strict mode fails closed.
    missing_rev_state = _compliant_cluster_state(sha)
    missing_rev_state["exec_by_pod"]["ml-management-pod-0"]["source_revision"] = None
    rep_rev = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "missing-source-rev.json",
        expected_candidate=sha,
        expected_image=IMMUTABLE_IMAGE,
        kubectl_runner=_mock_kubectl(missing_rev_state),
    )
    assert rep_rev["status"] == "FAILED"
    assert any("PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION" in v for v in rep_rev["violations"]), (
        rep_rev["violations"]
    )

    # Case 3: non-strict local smoke with mutable image records INCOMPLETE_LOCAL_DIAGNOSTIC.
    local_state = _compliant_cluster_state(sha)
    for pods in local_state["pods_by_selector"].values():
        for pod in pods:
            pod["status"]["containerStatuses"][0]["image"] = "local/ml:dev"
            pod["status"]["containerStatuses"][0]["imageID"] = "sha256:" + "9" * 64
    for payload in local_state["exec_by_pod"].values():
        payload["source_revision"] = None
    rep_local = verify_namespace(
        context="approved-ctx",
        namespace="ml-prod-test",
        capabilities=ALL_CAPS,
        output=tmp_path / "local-smoke.json",
        expected_candidate=None,
        expected_image="local/ml:dev",
        require_immutable_image=False,
        strict_provenance=False,
        kubectl_runner=_mock_kubectl(local_state),
    )
    assert rep_local["status"] == "PASSED", rep_local["violations"]
    assert rep_local["provenance_status"] == PROVENANCE_INCOMPLETE_LOCAL
    assert rep_local["evidence_class"] == "LOCAL_ENGINEERING_SMOKE"
    assert rep_local["is_protected_release_receipt"] is False
