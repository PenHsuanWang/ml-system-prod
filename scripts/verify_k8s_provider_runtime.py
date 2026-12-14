"""Fail-closed Kubernetes provider runtime qualification verifier (DIE-PR06-FIX F01).

Operates strictly against an explicitly approved ``--context`` and
``--namespace`` (never infers the active kubeconfig context). Verifies:

- Namespace existence and UID identity.
- Deployment rollout completion and Ready status for every applicable Pod
  across Management, Ingestion Worker, and unrelated workloads.
- Candidate source revision and immutable container ``imageID`` provenance.
- Non-root runtime UID/GID, pinned SDK versions, symlink-free restricted
  private directories, exact config + derived credential inventories, regular
  files owned by the runtime UID with mode ``0400``, and actual readability.
- Role-specific credential isolation across Management, Ingestion Worker,
  unrelated workloads, and shared dataset / Raw Snapshot PVCs.
- NetworkPolicy workload selectors and egress rules, explicitly separating
  manifest verification from CNI runtime enforcement.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import subprocess
import sys
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from scripts.qualification_provenance import (
    PROVENANCE_COMPLETE,
    PROVENANCE_FAILED,
    PROVENANCE_INCOMPLETE_LOCAL,
    SHA40_RE,
    SHA256_DIGEST_RE,
    classify_provenance_status,
    execution_environment_info,
    git_candidate_identity,
    parse_registry_manifest_digest,
    validate_candidate_and_image_identity,
    write_private_report,
)

ROOT = Path(__file__).resolve().parents[1]

EXPECTED_SDKS = {
    "oracledb": "3.4.2",
    "boto3": "1.42.42",
    "botocore": "1.42.42",
}

DEFAULT_UNRELATED_WORKLOADS = (
    "ml-gateway",
    "ml-supervisor",
    "ml-control",
    "ml-dataset-build-worker",
    "ml-relay",
)

DYNAMIC_SERVING_POD_SELECTOR = "ml-system/stage=serving"

CREDENTIAL_PATH_KEYS = (
    "password_file",
    "access_key_id_file",
    "secret_access_key_file",
    "session_token_file",
    "ca_file",
)

SHARED_STORAGE_MARKERS = ("raw-snapshots", "datasets", "raw_snapshots", "shared-data")

INSPECT_SCRIPT = r"""
import importlib.metadata, json, os, stat
from pathlib import Path

CRED_KEYS = (
    "password_file",
    "access_key_id_file",
    "secret_access_key_file",
    "session_token_file",
    "ca_file",
)

def has_symlink_component(path: Path) -> bool:
    current = Path("/")
    for part in path.parts[1:]:
        current = current / part
        if current.is_symlink():
            return True
    return False

def derive_expected_credentials(config_path: Path) -> list[str]:
    if not config_path.is_file() or config_path.is_symlink():
        return []
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    expected = set()
    conns = data.get("connections") if isinstance(data, dict) else None
    if isinstance(conns, dict):
        for conn in conns.values():
            if not isinstance(conn, dict):
                continue
            for key in CRED_KEYS:
                val = conn.get(key)
                if isinstance(val, str) and val:
                    expected.add(Path(val).name)
    return sorted(expected)

root = Path("/run/private/config/providers")
mounts = {}
for provider in ("oracle", "s3"):
    for role in ("acquisition", "discovery"):
        config_name = "enrollment.json" if role == "acquisition" else "connections.json"
        cfg_path = root / provider / role / "config" / config_name
        expected_creds = derive_expected_credentials(cfg_path)
        for kind in ("config", "secrets"):
            target = root / provider / role / kind
            key = f"{provider}/{role}/{kind}"
            if not target.exists():
                mounts[key] = {"exists": False}
                continue
            dir_st = target.lstat()
            files = []
            for item in sorted(target.iterdir()):
                st = item.lstat()
                readable = False
                if stat.S_ISREG(st.st_mode) and not item.is_symlink():
                    try:
                        with item.open("rb") as fh:
                            fh.read(1)
                        readable = True
                    except OSError:
                        readable = False
                files.append({
                    "name": item.name,
                    "is_regular": stat.S_ISREG(st.st_mode),
                    "is_symlink": item.is_symlink(),
                    "mode": oct(stat.S_IMODE(st.st_mode)),
                    "uid": st.st_uid,
                    "gid": st.st_gid,
                    "readable": readable,
                })
            entry = {
                "exists": True,
                "dir_mode": oct(stat.S_IMODE(dir_st.st_mode)),
                "dir_uid": dir_st.st_uid,
                "path_has_symlink": has_symlink_component(target),
                "files": files,
            }
            if kind == "secrets":
                entry["derived_required_files"] = expected_creds
            mounts[key] = entry

sdks = {}
for pkg in ("oracledb", "boto3", "botocore"):
    try:
        sdks[pkg] = importlib.metadata.version(pkg)
    except importlib.metadata.PackageNotFoundError:
        sdks[pkg] = None

rev_path = Path("/etc/ml-system-source-revision")
source_revision = None
if rev_path.is_file() and not rev_path.is_symlink():
    try:
        source_revision = rev_path.read_text(encoding="utf-8").strip()
    except OSError:
        source_revision = None

serving_provenance = None
runtime_role = os.environ.get("ML_RUNTIME_ROLE")
env_img_digest = os.environ.get("ML_IMAGE_DIGEST")
env_code_rev = os.environ.get("ML_CODE_REVISION")
env_spec_digest = os.environ.get("ML_DEPLOYMENT_SPEC_DIGEST")
spec_path_raw = os.environ.get("ML_DEPLOYMENT_SPEC_PATH")
if runtime_role == "serving" or env_img_digest or spec_path_raw:
    import hashlib
    serving_provenance = {
        "runtime_role": runtime_role,
        "env_image_digest": env_img_digest,
        "env_code_revision": env_code_rev,
        "env_spec_digest": env_spec_digest,
        "spec_file_sha256": None,
        "spec_runtime_image_digest": None,
        "spec_runtime_code_revision": None,
        "deployment_id": None,
        "generation": None,
    }
    if spec_path_raw:
        sp = Path(spec_path_raw)
        if sp.is_file() and not sp.is_symlink() and not has_symlink_component(sp):
            try:
                raw_spec = sp.read_bytes()
                if len(raw_spec) <= 1024 * 1024:
                    serving_provenance["spec_file_sha256"] = hashlib.sha256(raw_spec).hexdigest()
                    parsed = json.loads(raw_spec.decode("utf-8"))
                    if isinstance(parsed, dict):
                        serving_provenance["spec_runtime_image_digest"] = parsed.get(
                            "runtime_image_digest"
                        )
                        serving_provenance["spec_runtime_code_revision"] = parsed.get(
                            "runtime_code_revision"
                        )
                        serving_provenance["deployment_id"] = parsed.get("deployment_id")
                        serving_provenance["generation"] = parsed.get("generation")
            except (OSError, ValueError):
                pass

print(json.dumps({
    "uid": os.getuid(),
    "gid": os.getgid(),
    "sdks": sdks,
    "source_revision": source_revision,
    "serving_provenance": serving_provenance,
    "mounts": mounts,
}))
"""

KubectlRunner = Callable[..., str]


def _default_kubectl(context: str, namespace: str, *args: str, timeout: int = 30) -> str:
    """Execute a scoped ``kubectl`` command against an explicit context/namespace.

    :param context: Explicitly approved Kubernetes context name.
    :param namespace: Target namespace (empty string for cluster-scoped calls).
    :param args: Additional ``kubectl`` arguments.
    :param timeout: Subprocess timeout in seconds.
    :return: Captured stdout text.
    :raises RuntimeError: If ``kubectl`` exits non-zero.
    """
    cmd = ["kubectl", "--context", context]
    if namespace:
        cmd.extend(["--namespace", namespace])
    cmd.extend(args)
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"kubectl failed (exit {result.returncode}): {result.stderr[-300:]}")
    return result.stdout


def _parse_mode(value: object) -> int | None:
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value, 8) if value.startswith("0o") else int(value, 0)
        except ValueError:
            return None
    return None


def _is_pod_ready(pod: dict[str, Any]) -> tuple[bool, list[str]]:
    """Verify Pod Running phase, Ready condition, and container readiness.

    :param pod: Kubernetes Pod object dictionary.
    :return: Tuple of ``(is_ready, reasons)``.
    """
    reasons: list[str] = []
    status = pod.get("status") or {}
    if status.get("phase") != "Running":
        reasons.append(f"PHASE_{status.get('phase', 'UNKNOWN')}")
    conditions = status.get("conditions") or []
    ready_cond = next((c for c in conditions if c.get("type") == "Ready"), None)
    if not ready_cond or ready_cond.get("status") != "True":
        reasons.append("POD_NOT_READY")
    container_statuses = status.get("containerStatuses") or []
    if not container_statuses:
        reasons.append("NO_CONTAINER_STATUSES")
    for cs in container_statuses:
        if not cs.get("ready"):
            reasons.append(f"CONTAINER_NOT_READY:{cs.get('name', 'unknown')}")
    return (not reasons), reasons


def _check_shared_pvc_provider_isolation(pod: dict[str, Any], role_name: str) -> list[str]:
    """Ensure provider secrets are never mounted into shared dataset/raw-snapshot PVCs.

    :param pod: Kubernetes Pod manifest dictionary.
    :param role_name: Workload name for diagnostic labeling.
    :return: List of violation codes.
    """
    violations: list[str] = []
    spec = pod.get("spec") or {}
    pvc_volumes = {
        v["name"]
        for v in (spec.get("volumes") or [])
        if isinstance(v, dict) and v.get("persistentVolumeClaim")
    }
    secret_volumes = {
        v["name"]
        for v in (spec.get("volumes") or [])
        if isinstance(v, dict) and (v.get("secret") or "provider" in str(v.get("name", "")).lower())
    }
    for container in spec.get("containers") or []:
        for mount in container.get("volumeMounts") or []:
            vol_name = str(mount.get("name", ""))
            mount_path = str(mount.get("mountPath", ""))
            if vol_name in secret_volumes and any(
                marker in mount_path.lower() for marker in SHARED_STORAGE_MARKERS
            ):
                violations.append(f"{role_name}:{vol_name}:PROVIDER_SECRET_ON_SHARED_PVC")
            if vol_name in pvc_volumes and "/providers/" in mount_path:
                violations.append(f"{role_name}:{vol_name}:PROVIDER_PATH_ON_PVC")
    return violations


def _validate_single_pod_files(
    *,
    role_name: str,
    pod_name: str,
    payload: dict[str, Any],
    enabled_capabilities: set[str],
    is_provider_role: bool,
) -> list[str]:
    """Validate UID/GID, SDKs, directory safety, file inventory, owner, and modes on one pod.

    :param role_name: Workload role name (e.g. ``ml-management``).
    :param pod_name: Concrete Pod name.
    :param payload: Parsed output from ``INSPECT_SCRIPT``.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :param is_provider_role: ``True`` for Management / Ingestion Worker; ``False`` for unrelated.
    :return: List of violation codes.
    """
    label = f"{role_name}/{pod_name}"
    violations: list[str] = []
    uid = payload.get("uid")
    gid = payload.get("gid")
    if type(uid) is not int or uid <= 0:
        violations.append(f"{label}:ROOT_OR_INVALID_UID")
    if type(gid) is not int or gid <= 0:
        violations.append(f"{label}:ROOT_OR_INVALID_GID")

    mounts = payload.get("mounts")
    if not isinstance(mounts, dict):
        return [*violations, f"{label}:MISSING_MOUNT_OBSERVATION"]

    if not is_provider_role:
        for mount_key, info in mounts.items():
            if isinstance(info, dict) and info.get("exists"):
                violations.append(f"{label}:{mount_key}:UNRELATED_PROVIDER_MOUNT")
        return violations

    if payload.get("sdks") != EXPECTED_SDKS:
        violations.append(f"{label}:SDK_PIN_MISMATCH")

    for provider in ("oracle", "s3"):
        acq_on = f"{provider}-acquisition" in enabled_capabilities
        disc_on = f"{provider}-discovery" in enabled_capabilities

        if role_name == "ml-management":
            expectations = {
                f"{provider}/acquisition/config": (acq_on, {"enrollment.json", "policy.json"}),
                f"{provider}/acquisition/secrets": (False, set()),
                f"{provider}/discovery/config": (disc_on, {"connections.json", "policy.json"}),
                f"{provider}/discovery/secrets": (disc_on, set()),
            }
        else:
            expectations = {
                f"{provider}/acquisition/config": (acq_on, {"enrollment.json", "policy.json"}),
                f"{provider}/acquisition/secrets": (acq_on, set()),
                f"{provider}/discovery/config": (False, set()),
                f"{provider}/discovery/secrets": (False, set()),
            }

        for mount_key, (should_exist, required_files) in expectations.items():
            info = mounts.get(mount_key)
            exists = isinstance(info, dict) and bool(info.get("exists"))
            if exists != should_exist:
                if exists and not should_exist:
                    suffix = (
                        "acq-secret-leaked"
                        if mount_key.endswith("acquisition/secrets")
                        else "disc-leaked"
                    )
                    violations.append(f"{label}:{provider}-{suffix}")
                else:
                    violations.append(f"{label}:{mount_key}:MISSING_REQUIRED_MOUNT")
                continue
            if not should_exist or not isinstance(info, dict):
                continue

            if info.get("path_has_symlink"):
                violations.append(f"{label}:{mount_key}:SYMLINK_IN_DIRECTORY_PATH")
            dir_mode = _parse_mode(info.get("dir_mode"))
            if dir_mode is None or (dir_mode & 0o077) != 0:
                violations.append(f"{label}:{mount_key}:UNSAFE_DIR_MODE")
            if info.get("dir_uid") is not None and info.get("dir_uid") != uid:
                violations.append(f"{label}:{mount_key}:WRONG_DIR_OWNER")

            entries = info.get("files") or []
            present_names = {entry.get("name") for entry in entries if isinstance(entry, dict)}

            # Check required configuration files.
            missing_cfg = sorted(required_files - present_names)
            for name in missing_cfg:
                violations.append(f"{label}:{mount_key}/{name}:MISSING_REQUIRED_FILE")

            # Check required credential files: directory must never be empty and must
            # include every credential path derived from approved config.
            if mount_key.endswith("/secrets"):
                if not entries:
                    violations.append(f"{label}:{mount_key}:EMPTY_REQUIRED_SECRET_DIR")
                derived = set(info.get("derived_required_files") or [])
                for name in sorted(derived - present_names):
                    violations.append(f"{label}:{mount_key}/{name}:MISSING_DERIVED_CREDENTIAL")

            for entry in entries:
                fname = entry.get("name", "unknown")
                if not entry.get("is_regular") or entry.get("is_symlink"):
                    violations.append(f"{label}:{mount_key}/{fname}:UNSAFE_FILE")
                if entry.get("mode") != "0o400":
                    violations.append(f"{label}:{mount_key}/{fname}:BAD_MODE")
                if entry.get("uid") != uid:
                    violations.append(f"{label}:{mount_key}/{fname}:WRONG_FILE_OWNER")
                if entry.get("readable") is not True:
                    violations.append(f"{label}:{mount_key}/{fname}:UNREADABLE_FILE")

    return violations


def validate_pod_isolation(
    management: dict[str, Any] | list[dict[str, Any]] | None,
    worker: dict[str, Any] | list[dict[str, Any]] | None,
    enabled_capabilities: set[str],
    *,
    unrelated: dict[str, dict[str, Any] | list[dict[str, Any]]] | None = None,
    required_unrelated_roles: tuple[str, ...] = DEFAULT_UNRELATED_WORKLOADS,
) -> list[str]:
    """Validate role-specific provider isolation across Management, Worker, and unrelated roles.

    Fails closed when required Management, Worker, or unrelated workload
    observations are missing or empty.

    :param management: Inspection payload (or list of per-replica payloads) for Management.
    :param worker: Inspection payload (or list of per-replica payloads) for Ingestion Worker.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :param unrelated: Mapping of unrelated workload name to inspection payload(s).
    :param required_unrelated_roles: Unrelated workloads required to be inspected.
    :return: List of violation codes (empty when all checks pass).
    """
    violations: list[str] = []

    def _as_list(item: dict[str, Any] | list[dict[str, Any]] | None) -> list[dict[str, Any]]:
        if item is None:
            return []
        return item if isinstance(item, list) else [item]

    mgmt_pods = _as_list(management)
    worker_pods = _as_list(worker)
    if not mgmt_pods:
        violations.append("ml-management:MISSING_WORKLOAD_OBSERVATION")
    if not worker_pods:
        violations.append("ml-ingestion-worker:MISSING_WORKLOAD_OBSERVATION")

    for idx, payload in enumerate(mgmt_pods):
        pod_name = str(payload.get("pod_name", f"replica-{idx}"))
        violations.extend(
            _validate_single_pod_files(
                role_name="ml-management",
                pod_name=pod_name,
                payload=payload,
                enabled_capabilities=enabled_capabilities,
                is_provider_role=True,
            )
        )

    for idx, payload in enumerate(worker_pods):
        pod_name = str(payload.get("pod_name", f"replica-{idx}"))
        violations.extend(
            _validate_single_pod_files(
                role_name="ml-ingestion-worker",
                pod_name=pod_name,
                payload=payload,
                enabled_capabilities=enabled_capabilities,
                is_provider_role=True,
            )
        )

    if not required_unrelated_roles:
        violations.append("UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY")

    if unrelated is None:
        if required_unrelated_roles:
            violations.append("UNRELATED_WORKLOADS:MISSING_OBSERVATIONS")
        return violations

    for role_name in required_unrelated_roles:
        pods = _as_list(unrelated.get(role_name))
        if not pods:
            violations.append(f"{role_name}:MISSING_UNRELATED_OBSERVATION")
            continue
        for idx, payload in enumerate(pods):
            pod_name = str(payload.get("pod_name", f"replica-{idx}"))
            violations.extend(
                _validate_single_pod_files(
                    role_name=role_name,
                    pod_name=pod_name,
                    payload=payload,
                    enabled_capabilities=enabled_capabilities,
                    is_provider_role=False,
                )
            )

    # Also validate any additional unrelated workloads observed (e.g. serving pods).
    for role_name, raw_pods in unrelated.items():
        if role_name in required_unrelated_roles:
            continue
        for idx, payload in enumerate(_as_list(raw_pods)):
            pod_name = str(payload.get("pod_name", f"replica-{idx}"))
            violations.extend(
                _validate_single_pod_files(
                    role_name=role_name,
                    pod_name=pod_name,
                    payload=payload,
                    enabled_capabilities=enabled_capabilities,
                    is_provider_role=False,
                )
            )

    return violations


VALID_PROTOCOLS = frozenset({"TCP", "UDP", "SCTP"})


def evaluate_network_policies(
    policies: list[dict[str, Any]],
    enabled_capabilities: set[str],
    *,
    expected_egress: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[str], dict[str, Any]]:
    """Evaluate NetworkPolicy selectors and complete per-rule destination/port/protocol triples.

    Evaluates each Kubernetes ``egress`` rule individually as ``(cidr, port, protocol)``
    combinations rather than independently unioning CIDRs, ports, or protocols across
    unrelated rules. Requires nonempty valid expected rules for every enabled capability
    before declaring ``required_rules_verified = True``. Explicitly distinguishes
    required-rule presence from proof of absence of broader unauthorized egress and
    never claims live CNI enforcement without active connectivity probes.

    :param policies: List of Kubernetes ``NetworkPolicy`` objects.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :param expected_egress: Optional mapping ``capability -> {"cidrs": [...], "ports": [...],
        "protocol": "TCP"}`` or ``capability -> {"rules": [{"cidrs": [...], "ports": [...],
        "protocol": "TCP"}, ...]}``.
    :return: Tuple of ``(violations, evaluation_summary)``.
    """
    violations: list[str] = []
    summary: dict[str, Any] = {
        "manifests_verified": False,
        "required_rules_verified": False,
        "no_broader_egress_proven": False,
        "expected_egress_complete": False,
        "verified_capabilities": [],
        "scope_limitation": (
            "VERIFIES_REQUIRED_PROVIDER_EGRESS_COMBINATIONS_ONLY_"
            "NOT_PROOF_OF_ABSENCE_OF_BROADER_EGRESS"
        ),
        "cni_enforcement_status": "NOT_VERIFIED_UNAVAILABLE",
    }
    if not enabled_capabilities:
        summary["manifests_verified"] = True
        return violations, summary

    def _matches_role(policy: dict[str, Any], role: str) -> bool:
        spec = policy.get("spec") or {}
        labels = (spec.get("podSelector") or {}).get("matchLabels") or {}
        short = role.removeprefix("ml-")
        return (
            labels.get("app") == role
            or labels.get("app.kubernetes.io/name") == role
            or labels.get("app.kubernetes.io/component") == short
            or labels.get("role") == short
        )

    def _normalize_cidr(raw: object) -> str | None:
        if not isinstance(raw, str) or not raw.strip():
            return None
        try:
            return str(ipaddress.ip_network(raw.strip(), strict=False))
        except ValueError:
            return None

    def _normalize_port(raw: object) -> int | None:
        if type(raw) is int and 1 <= raw <= 65535:
            return raw
        return None

    def _normalize_protocol(raw: object) -> str | None:
        if raw is None:
            return "TCP"
        if isinstance(raw, str) and raw.upper() in VALID_PROTOCOLS:
            return raw.upper()
        return None

    def _egress_rule_triples(policy: dict[str, Any]) -> set[tuple[str, int, str]]:
        triples: set[tuple[str, int, str]] = set()
        for rule in (policy.get("spec") or {}).get("egress") or []:
            rule_cidrs: set[str] = set()
            rule_port_protos: set[tuple[int, str]] = set()
            for peer in rule.get("to") or []:
                cidr = _normalize_cidr((peer.get("ipBlock") or {}).get("cidr"))
                if cidr is not None:
                    rule_cidrs.add(cidr)
            for port_entry in rule.get("ports") or []:
                port_val = _normalize_port(port_entry.get("port"))
                proto = _normalize_protocol(port_entry.get("protocol"))
                if port_val is not None and proto is not None:
                    rule_port_protos.add((port_val, proto))
            for cidr in rule_cidrs:
                for port_val, proto in rule_port_protos:
                    triples.add((cidr, port_val, proto))
        return triples

    def _parse_required_triples(spec: object) -> tuple[set[tuple[str, int, str]], bool]:
        if not isinstance(spec, dict):
            return set(), False
        triples: set[tuple[str, int, str]] = set()
        entries = spec.get("rules") if "rules" in spec else [spec]
        if not isinstance(entries, list) or not entries:
            return set(), False
        for entry in entries:
            if not isinstance(entry, dict):
                return set(), False
            raw_cidrs = entry.get("cidrs")
            raw_ports = entry.get("ports")
            raw_protos = (
                entry.get("protocols") if "protocols" in entry else [entry.get("protocol", "TCP")]
            )
            if (
                not isinstance(raw_cidrs, list)
                or not raw_cidrs
                or not isinstance(raw_ports, list)
                or not raw_ports
                or not isinstance(raw_protos, list)
                or not raw_protos
            ):
                return set(), False
            for raw_cidr in raw_cidrs:
                cidr = _normalize_cidr(raw_cidr)
                if cidr is None:
                    return set(), False
                for raw_port in raw_ports:
                    port_val = _normalize_port(raw_port)
                    if port_val is None:
                        return set(), False
                    for raw_proto in raw_protos:
                        proto = _normalize_protocol(raw_proto)
                        if proto is None:
                            return set(), False
                        triples.add((cidr, port_val, proto))
        return triples, bool(triples)

    role_expectations: list[tuple[str, str]] = []
    for cap in sorted(enabled_capabilities):
        target_role = "ml-ingestion-worker" if cap.endswith("-acquisition") else "ml-management"
        role_expectations.append((cap, target_role))

    if expected_egress is not None and not isinstance(expected_egress, dict):
        violations.append("NETWORK_POLICY:INVALID_EXPECTED_EGRESS_MAPPING")

    complete_expected_count = 0
    verified_caps: list[str] = []

    for cap, target_role in role_expectations:
        matching = [
            p
            for p in policies
            if _matches_role(p, target_role)
            and "Egress" in ((p.get("spec") or {}).get("policyTypes") or [])
        ]
        if not matching:
            violations.append(f"NETWORK_POLICY:{cap}:MISSING_EGRESS_POLICY_FOR_{target_role}")
            continue
        observed_triples: set[tuple[str, int, str]] = set()
        for pol in matching:
            observed_triples |= _egress_rule_triples(pol)
        if not observed_triples:
            violations.append(f"NETWORK_POLICY:{cap}:EMPTY_EGRESS_RULES_FOR_{target_role}")

        if isinstance(expected_egress, dict):
            if cap not in expected_egress:
                violations.append(f"NETWORK_POLICY:{cap}:MISSING_EXPECTED_EGRESS_SPEC")
                continue
            req_triples, valid_spec = _parse_required_triples(expected_egress[cap])
            if not valid_spec or not req_triples:
                violations.append(f"NETWORK_POLICY:{cap}:EMPTY_OR_INVALID_EXPECTED_EGRESS_SPEC")
                continue
            complete_expected_count += 1
            missing_triples = sorted(req_triples - observed_triples)
            if missing_triples:
                violations.append(f"NETWORK_POLICY:{cap}:MISSING_APPROVED_EGRESS_RULE_PAIR")
            else:
                verified_caps.append(cap)

    all_expected_complete = (
        isinstance(expected_egress, dict)
        and len(role_expectations) > 0
        and complete_expected_count == len(role_expectations)
    )
    summary["manifests_verified"] = len(violations) == 0
    summary["expected_egress_complete"] = all_expected_complete
    summary["required_rules_verified"] = len(violations) == 0 and all_expected_complete
    summary["verified_capabilities"] = verified_caps
    if expected_egress is None:
        summary["required_rules_limitation"] = "EXPECTED_EGRESS_SPEC_NOT_SUPPLIED"
    return violations, summary


def validate_network_policies(
    policies: list[dict[str, Any]],
    enabled_capabilities: set[str],
    *,
    expected_egress: dict[str, dict[str, Any]] | None = None,
) -> list[str]:
    """Verify NetworkPolicy workload selectors and complete per-rule egress combinations.

    :param policies: List of Kubernetes ``NetworkPolicy`` objects.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :param expected_egress: Optional mapping of capability -> approved egress rules.
    :return: List of policy violation codes.
    """
    violations, _ = evaluate_network_policies(
        policies, enabled_capabilities, expected_egress=expected_egress
    )
    return violations


def _container_env_map(pod: dict[str, Any], container_name: str) -> dict[str, str]:
    """Extract literal env key/value bindings from a Pod's container spec."""
    containers = (pod.get("spec") or {}).get("containers") or []
    target = next((c for c in containers if c.get("name") == container_name), None)
    if target is None and containers:
        target = containers[0]
    if not isinstance(target, dict):
        return {}
    result: dict[str, str] = {}
    for entry in target.get("env") or []:
        if (
            isinstance(entry, dict)
            and isinstance(entry.get("name"), str)
            and isinstance(entry.get("value"), str)
        ):
            result[entry["name"]] = entry["value"]
    return result


def _validate_serving_pod_provenance(
    *,
    pod: dict[str, Any],
    pod_name: str,
    container_name: str,
    image_ref: str,
    image_id: str,
    inspected: dict[str, Any],
    expected_serving_image: str | None,
    expected_serving_candidate: str | None,
    observed_candidate: str | None,
    require_immutable_image: bool,
    strict_provenance: bool,
) -> list[str]:
    """Validate dynamic Serving Pod provenance using the Serving Deployment Spec contract.

    Does NOT apply the Backend image digest to Serving Pods and does NOT require
    ``/etc/ml-system-source-revision`` when the independent ``serving`` image target
    is used; validates observed ``imageID`` and ``runtime_code_revision`` against the
    approved Deployment Spec (``ML_IMAGE_DIGEST``, ``ML_CODE_REVISION``,
    ``ML_DEPLOYMENT_SPEC_DIGEST``, ``ml-system/spec-digest``, ``/run/model/spec.json``)
    and any explicitly supplied ``expected_serving_image``.
    """
    violations: list[str] = []
    env_map = _container_env_map(pod, container_name)
    annotations = (pod.get("metadata") or {}).get("annotations") or {}
    pod_spec_digest = annotations.get("ml-system/spec-digest")
    serving_prov = (
        inspected.get("serving_provenance")
        if isinstance(inspected.get("serving_provenance"), dict)
        else {}
    )

    env_img_digest = serving_prov.get("env_image_digest") or env_map.get("ML_IMAGE_DIGEST")
    spec_img_digest = serving_prov.get("spec_runtime_image_digest")
    env_code_rev = serving_prov.get("env_code_revision") or env_map.get("ML_CODE_REVISION")
    spec_code_rev = serving_prov.get("spec_runtime_code_revision")
    env_spec_digest = serving_prov.get("env_spec_digest") or env_map.get(
        "ML_DEPLOYMENT_SPEC_DIGEST"
    )
    spec_file_sha = serving_prov.get("spec_file_sha256")

    if (
        isinstance(env_img_digest, str)
        and isinstance(spec_img_digest, str)
        and env_img_digest != spec_img_digest
    ):
        violations.append(f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:IMAGE_DIGEST_CONFLICT")
    if (
        isinstance(env_code_rev, str)
        and isinstance(spec_code_rev, str)
        and env_code_rev != spec_code_rev
    ):
        violations.append(
            f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:CODE_REVISION_CONFLICT"
        )
    if (
        isinstance(pod_spec_digest, str)
        and isinstance(env_spec_digest, str)
        and pod_spec_digest != env_spec_digest
    ):
        violations.append(
            f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:DEPLOYMENT_SPEC_DIGEST_MISMATCH"
        )
    if isinstance(spec_file_sha, str):
        for ref_digest in (env_spec_digest, pod_spec_digest):
            if isinstance(ref_digest, str) and spec_file_sha != ref_digest:
                violations.append(
                    f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:DEPLOYMENT_SPEC_DIGEST_MISMATCH"
                )
                break

    approved_spec_digest = spec_img_digest or env_img_digest
    approved_spec_rev = spec_code_rev or env_code_rev
    file_rev = inspected.get("source_revision")

    if (
        isinstance(file_rev, str)
        and isinstance(approved_spec_rev, str)
        and file_rev.strip() != approved_spec_rev.strip()
    ):
        violations.append(
            f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:SOURCE_REVISION_CONFLICT"
        )

    effective_rev = (
        file_rev.strip()
        if isinstance(file_rev, str) and file_rev.strip()
        else (
            approved_spec_rev.strip()
            if isinstance(approved_spec_rev, str) and approved_spec_rev.strip()
            else None
        )
    )
    inspected["effective_source_revision"] = effective_rev
    inspected["source_revision_origin"] = (
        "/etc/ml-system-source-revision"
        if isinstance(file_rev, str) and file_rev.strip()
        else (
            "deployment-spec:runtime_code_revision"
            if isinstance(approved_spec_rev, str) and approved_spec_rev.strip()
            else None
        )
    )
    inspected["provenance_role"] = "serving"

    # Determine role-specific expected image for this Serving Pod.
    role_expected_image = expected_serving_image
    if role_expected_image is None and isinstance(approved_spec_digest, str):
        if SHA256_DIGEST_RE.fullmatch(approved_spec_digest):
            role_expected_image = f"serving-spec@{approved_spec_digest}"
        else:
            violations.append(
                f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:INVALID_SPEC_IMAGE_DIGEST"
            )
    elif (
        role_expected_image is not None
        and isinstance(approved_spec_digest, str)
        and SHA256_DIGEST_RE.fullmatch(approved_spec_digest)
    ):
        exp_manifest = parse_registry_manifest_digest(role_expected_image)
        if exp_manifest is not None and exp_manifest != approved_spec_digest:
            violations.append(
                f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:SPEC_IMAGE_EXPECTED_MISMATCH"
            )

    if (
        strict_provenance
        and role_expected_image is None
        and require_immutable_image
        and parse_registry_manifest_digest(image_id) is None
    ):
        violations.append(
            f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:MISSING_APPROVED_IMAGE_DIGEST"
        )

    # Validate actual observed container imageID & revision against role-specific expectations.
    target_candidate = expected_serving_candidate
    if target_candidate is None and isinstance(approved_spec_rev, str):
        if SHA40_RE.fullmatch(approved_spec_rev):
            target_candidate = approved_spec_rev
        else:
            violations.append(
                f"ml-serving-dynamic/{pod_name}:SERVING_PROVENANCE:INVALID_SPEC_CODE_REVISION"
            )

    prov_violations = validate_candidate_and_image_identity(
        expected_candidate=target_candidate,
        observed_candidate=target_candidate or observed_candidate,
        observed_source_revision=effective_rev,
        expected_image=role_expected_image,
        observed_image_id=image_id,
        observed_image_ref=image_ref,
        require_immutable_image=require_immutable_image,
        strict=strict_provenance and (target_candidate is not None),
    )
    for pv in prov_violations:
        violations.append(f"ml-serving-dynamic/{pod_name}:{pv}")
    return violations


def _inspect_pods(
    *,
    kubectl: KubectlRunner,
    context: str,
    namespace: str,
    workload: str,
    pods: list[dict[str, Any]],
    expected_candidate: str | None,
    observed_candidate: str | None,
    expected_image: str | None,
    require_immutable_image: bool,
    strict_provenance: bool,
    is_serving_workload: bool = False,
    expected_serving_image: str | None = None,
    expected_serving_candidate: str | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Inspect Pods for readiness, PVC isolation, exec files, and role-specific provenance.

    :param kubectl: Subprocess runner (or controlled mock in unit tests).
    :param context: Approved Kubernetes context.
    :param namespace: Approved namespace.
    :param workload: Workload label used in diagnostics.
    :param pods: List of Kubernetes Pod manifest dictionaries.
    :param expected_candidate: Optional enrolled 40-hex Git candidate SHA for Backend roles.
    :param observed_candidate: Local checkout Git SHA.
    :param expected_image: Optional enrolled immutable Backend image reference.
    :param require_immutable_image: Require ``@sha256:...`` registry digest on ``imageID``.
    :param strict_provenance: Require exact candidate SHA, source revision, and ``imageID``.
    :param is_serving_workload: Apply Serving Deployment Spec provenance instead of Backend image.
    :param expected_serving_image: Optional role-specific expected Serving image reference.
    :param expected_serving_candidate: Optional role-specific expected Serving code revision SHA.
    :return: Tuple of ``(per_pod_payloads, violations)``.
    """
    violations: list[str] = []
    payloads: list[dict[str, Any]] = []

    for pod in pods:
        pod_name = str((pod.get("metadata") or {}).get("name", "unknown"))
        ready, reasons = _is_pod_ready(pod)
        if not ready:
            for reason in reasons:
                violations.append(f"{workload}/{pod_name}:{reason}")
            continue

        violations.extend(_check_shared_pvc_provider_isolation(pod, f"{workload}/{pod_name}"))

        container_statuses = (pod.get("status") or {}).get("containerStatuses") or []
        primary = container_statuses[0]
        container_name = str(primary.get("name", ""))
        image_ref = str(primary.get("image", ""))
        image_id = str(primary.get("imageID", ""))

        exec_args = ["exec", f"pod/{pod_name}"]
        if container_name:
            exec_args.extend(["-c", container_name])
        exec_args.extend(["--", "python", "-c", INSPECT_SCRIPT])
        try:
            inspected = json.loads(kubectl(context, namespace, *exec_args))
        except (RuntimeError, ValueError):
            violations.append(f"{workload}/{pod_name}:EXEC_INSPECTION_FAILED")
            continue

        inspected["pod_name"] = pod_name
        inspected["container_name"] = container_name
        inspected["image"] = image_ref
        inspected["image_id"] = image_id
        # Derive manifest digest strictly from observed container imageID, never image ref.
        inspected["registry_manifest_digest"] = parse_registry_manifest_digest(image_id)

        if is_serving_workload:
            violations.extend(
                _validate_serving_pod_provenance(
                    pod=pod,
                    pod_name=pod_name,
                    container_name=container_name,
                    image_ref=image_ref,
                    image_id=image_id,
                    inspected=inspected,
                    expected_serving_image=expected_serving_image,
                    expected_serving_candidate=expected_serving_candidate,
                    observed_candidate=observed_candidate,
                    require_immutable_image=require_immutable_image,
                    strict_provenance=strict_provenance,
                )
            )
        else:
            inspected["effective_source_revision"] = inspected.get("source_revision")
            inspected["source_revision_origin"] = (
                "/etc/ml-system-source-revision" if inspected.get("source_revision") else None
            )
            inspected["provenance_role"] = "backend"
            prov_violations = validate_candidate_and_image_identity(
                expected_candidate=expected_candidate,
                observed_candidate=observed_candidate,
                observed_source_revision=inspected.get("source_revision"),
                expected_image=expected_image,
                observed_image_id=image_id,
                observed_image_ref=image_ref,
                require_immutable_image=require_immutable_image,
                strict=strict_provenance,
            )
            for pv in prov_violations:
                violations.append(f"{workload}/{pod_name}:{pv}")

        payloads.append(inspected)

    return payloads, violations


def _inspect_workload(
    *,
    kubectl: KubectlRunner,
    context: str,
    namespace: str,
    workload: str,
    expected_candidate: str | None,
    observed_candidate: str | None,
    expected_image: str | None,
    require_immutable_image: bool,
    strict_provenance: bool,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Verify Deployment rollout, Pod readiness, provenance, and exec inspection for all replicas.

    :param kubectl: Subprocess runner (or controlled mock in unit tests).
    :param context: Approved Kubernetes context.
    :param namespace: Approved namespace.
    :param workload: Deployment name.
    :param expected_candidate: Optional enrolled 40-hex Git candidate SHA.
    :param observed_candidate: Local checkout Git SHA.
    :param expected_image: Optional enrolled immutable image reference.
    :param require_immutable_image: Require ``@sha256:...`` registry digest.
    :param strict_provenance: Require exact candidate SHA, source revision, and ``imageID``.
    :return: Tuple of ``(per_pod_payloads, violations)``.
    """
    violations: list[str] = []

    try:
        dep = json.loads(kubectl(context, namespace, "get", "deployment", workload, "-o", "json"))
    except (RuntimeError, ValueError):
        return [], [f"{workload}:DEPLOYMENT_UNAVAILABLE"]

    meta = dep.get("metadata") or {}
    spec = dep.get("spec") or {}
    status = dep.get("status") or {}
    desired = spec.get("replicas", 1)
    if (
        not isinstance(desired, int)
        or desired < 1
        or status.get("observedGeneration") != meta.get("generation")
        or status.get("readyReplicas") != desired
        or status.get("updatedReplicas") != desired
        or status.get("availableReplicas") != desired
    ):
        violations.append(f"{workload}:ROLLOUT_INCOMPLETE")

    selector_labels = (spec.get("selector") or {}).get("matchLabels") or {}
    if not selector_labels:
        return [], [*violations, f"{workload}:MISSING_POD_SELECTOR"]
    selector = ",".join(f"{k}={v}" for k, v in sorted(selector_labels.items()))

    try:
        pod_list = json.loads(
            kubectl(context, namespace, "get", "pods", "-l", selector, "-o", "json")
        )
    except (RuntimeError, ValueError):
        return [], [*violations, f"{workload}:POD_LIST_FAILED"]

    pods = pod_list.get("items") or []
    if len(pods) < desired:
        violations.append(f"{workload}:INSUFFICIENT_RUNNING_PODS")

    payloads, pod_violations = _inspect_pods(
        kubectl=kubectl,
        context=context,
        namespace=namespace,
        workload=workload,
        pods=pods,
        expected_candidate=expected_candidate,
        observed_candidate=observed_candidate,
        expected_image=expected_image,
        require_immutable_image=require_immutable_image,
        strict_provenance=strict_provenance,
    )
    violations.extend(pod_violations)
    return payloads, violations


def verify_namespace(
    *,
    context: str,
    namespace: str,
    capabilities: set[str],
    output: Path,
    expected_candidate: str | None = None,
    expected_image: str | None = None,
    expected_serving_image: str | None = None,
    expected_serving_candidate: str | None = None,
    expected_role_images: dict[str, str] | None = None,
    require_immutable_image: bool = True,
    strict_provenance: bool | None = None,
    unrelated_workloads: tuple[str, ...] = DEFAULT_UNRELATED_WORKLOADS,
    expected_egress: dict[str, dict[str, Any]] | None = None,
    kubectl_runner: KubectlRunner = _default_kubectl,
) -> dict[str, Any]:
    """Verify a live provider-enabled Kubernetes namespace and emit a private JSON report.

    :param context: Explicitly approved Kubernetes context.
    :param namespace: Explicitly approved target namespace.
    :param capabilities: Enabled native provider capabilities.
    :param output: Destination JSON report path (written atomically mode ``0600``).
    :param expected_candidate: Optional 40-hex Git SHA expected on Backend pods.
    :param expected_image: Optional immutable Backend image reference.
    :param expected_serving_image: Optional role-specific immutable Serving image reference.
    :param expected_serving_candidate: Optional 40-hex Git SHA expected on Serving pods.
    :param expected_role_images: Optional mapping of workload name -> expected image reference.
    :param require_immutable_image: Require registry ``@sha256:...`` digest on pod ``imageID``.
    :param strict_provenance: Enforce strict candidate/revision/imageID checks; defaults to
        ``True`` when ``expected_candidate`` is provided.
    :param unrelated_workloads: Tuple of unrelated Deployment names required to be verified.
    :param expected_egress: Optional approved per-capability egress CIDR/port/protocol rules.
    :param kubectl_runner: Subprocess runner (injectable for offline negative tests).
    :return: Structured candidate-bound verification report.
    """
    started = time.monotonic()
    git_id = git_candidate_identity(ROOT)
    role_images = dict(expected_role_images or {})
    effective_serving_image = expected_serving_image or role_images.get("ml-serving-dynamic")
    effective_strict = (
        strict_provenance if strict_provenance is not None else (expected_candidate is not None)
    )
    report: dict[str, Any] = {
        "schema": "die-pr06-k8s-provider-runtime-v2",
        "started_at": datetime.now(UTC).isoformat(),
        "candidate_sha": git_id["candidate_sha"],
        "git_tree_id": git_id["git_tree_id"],
        "expected_candidate": expected_candidate,
        "requested_image": expected_image,
        "requested_serving_image": effective_serving_image,
        "execution_environment": execution_environment_info(),
        "context": context,
        "namespace": namespace,
        "capabilities": sorted(capabilities),
        "test_scope": "live-kubernetes-provider-runtime",
        "command": " ".join(sys.argv),
        "is_protected_release_receipt": False,
        "network_policy_manifests_verified": False,
        "network_policy_required_rules_verified": False,
        "network_policy_no_broader_egress_proven": False,
        "network_policy_scope_limitation": (
            "VERIFIES_REQUIRED_PROVIDER_EGRESS_COMBINATIONS_ONLY_"
            "NOT_PROOF_OF_ABSENCE_OF_BROADER_EGRESS"
        ),
        "network_policy_cni_enforcement_status": "NOT_VERIFIED_UNAVAILABLE",
        "cleanup_status": "NOT_APPLICABLE_READ_ONLY_VERIFIER",
        "status": "FAILED",
    }
    violations: list[str] = []
    try:
        # 1. Verify namespace exists and capture immutable namespace UID.
        try:
            ns_obj = json.loads(
                kubectl_runner(context, "", "get", "namespace", namespace, "-o", "json")
            )
            ns_meta = ns_obj.get("metadata") or {}
            report["namespace_uid"] = ns_meta.get("uid")
            if ns_meta.get("name") != namespace or not ns_meta.get("uid"):
                violations.append("NAMESPACE:IDENTITY_MISMATCH")
        except (RuntimeError, ValueError):
            violations.append("NAMESPACE:UNAVAILABLE")

        # 2. Inspect Management and Ingestion Worker across all replicas.
        mgmt_pods, mgmt_v = _inspect_workload(
            kubectl=kubectl_runner,
            context=context,
            namespace=namespace,
            workload="ml-management",
            expected_candidate=expected_candidate,
            observed_candidate=git_id["candidate_sha"],
            expected_image=role_images.get("ml-management", expected_image),
            require_immutable_image=require_immutable_image,
            strict_provenance=effective_strict,
        )
        violations.extend(mgmt_v)

        worker_pods, worker_v = _inspect_workload(
            kubectl=kubectl_runner,
            context=context,
            namespace=namespace,
            workload="ml-ingestion-worker",
            expected_candidate=expected_candidate,
            observed_candidate=git_id["candidate_sha"],
            expected_image=role_images.get("ml-ingestion-worker", expected_image),
            require_immutable_image=require_immutable_image,
            strict_provenance=effective_strict,
        )
        violations.extend(worker_v)

        # 3. Inspect every required unrelated workload + any active dynamic serving pods.
        unrelated_observations: dict[str, list[dict[str, Any]]] = {}
        for role in unrelated_workloads:
            pods, role_v = _inspect_workload(
                kubectl=kubectl_runner,
                context=context,
                namespace=namespace,
                workload=role,
                expected_candidate=expected_candidate,
                observed_candidate=git_id["candidate_sha"],
                expected_image=role_images.get(role, expected_image),
                require_immutable_image=require_immutable_image,
                strict_provenance=effective_strict,
            )
            unrelated_observations[role] = pods
            violations.extend(role_v)

        dynamic_serving_pods: list[dict[str, Any]] = []
        try:
            serving_list = json.loads(
                kubectl_runner(
                    context,
                    namespace,
                    "get",
                    "pods",
                    "-l",
                    DYNAMIC_SERVING_POD_SELECTOR,
                    "-o",
                    "json",
                )
            )
            raw_serving = serving_list.get("items") or []
            if raw_serving:
                dynamic_serving_pods, serving_v = _inspect_pods(
                    kubectl=kubectl_runner,
                    context=context,
                    namespace=namespace,
                    workload="ml-serving-dynamic",
                    pods=raw_serving,
                    expected_candidate=expected_candidate,
                    observed_candidate=git_id["candidate_sha"],
                    expected_image=None,
                    require_immutable_image=require_immutable_image,
                    strict_provenance=effective_strict,
                    is_serving_workload=True,
                    expected_serving_image=effective_serving_image,
                    expected_serving_candidate=expected_serving_candidate,
                )
                unrelated_observations["ml-serving-dynamic"] = dynamic_serving_pods
                violations.extend(serving_v)
        except (RuntimeError, ValueError):
            violations.append("ml-serving-dynamic:POD_LIST_FAILED")

        # 4. Run fail-closed isolation validation with ALL observations.
        violations.extend(
            validate_pod_isolation(
                mgmt_pods,
                worker_pods,
                capabilities,
                unrelated=unrelated_observations,
                required_unrelated_roles=unrelated_workloads,
            )
        )

        # 5. Inspect NetworkPolicy specs (per-rule destination/port/protocol combinations).
        try:
            netpol_list = json.loads(
                kubectl_runner(context, namespace, "get", "networkpolicy", "-o", "json")
            )
            policy_items = netpol_list.get("items") or []
            policy_names = sorted(
                str((item.get("metadata") or {}).get("name", "")) for item in policy_items
            )
            np_violations, np_summary = evaluate_network_policies(
                policy_items, capabilities, expected_egress=expected_egress
            )
            violations.extend(np_violations)
            report["network_policies"] = policy_names
            report["network_policy_manifests_verified"] = np_summary["manifests_verified"]
            report["network_policy_required_rules_verified"] = np_summary["required_rules_verified"]
            report["network_policy_no_broader_egress_proven"] = np_summary[
                "no_broader_egress_proven"
            ]
            report["network_policy_evaluation"] = np_summary
        except (RuntimeError, ValueError):
            violations.append("NETWORK_POLICY:LIST_FAILED")

        # 6. Classify role-specific provenance status across Backend and active Serving pods.
        backend_pods = [*mgmt_pods, *worker_pods]
        for role_name, role_pods in unrelated_observations.items():
            if role_name != "ml-serving-dynamic":
                backend_pods.extend(role_pods)

        def _classify_role_group(
            group_pods: list[dict[str, Any]],
            *,
            group_expected_candidate: str | None,
            group_violations: list[str],
        ) -> dict[str, Any]:
            revs = {p.get("effective_source_revision") for p in group_pods}
            img_ids = {p.get("image_id") for p in group_pods}
            manifests = {p.get("registry_manifest_digest") for p in group_pods}
            origins = sorted(
                {
                    str(p.get("source_revision_origin"))
                    for p in group_pods
                    if p.get("source_revision_origin")
                }
            )
            agg_rev = next(iter(revs)) if len(revs) == 1 else None
            agg_img_id = next(iter(img_ids)) if len(img_ids) == 1 else None
            agg_manifest = next(iter(manifests)) if len(manifests) == 1 else None
            classification = classify_provenance_status(
                violations=group_violations,
                expected_candidate=group_expected_candidate,
                observed_candidate=group_expected_candidate or git_id["candidate_sha"],
                observed_source_revision=agg_rev if isinstance(agg_rev, str) else None,
                observed_image_id=agg_img_id if isinstance(agg_img_id, str) else None,
                registry_manifest_digest=agg_manifest if isinstance(agg_manifest, str) else None,
                strict=effective_strict,
            )
            classification["observed_image_ids"] = sorted(
                str(i) for i in img_ids if isinstance(i, str) and i
            )
            classification["observed_manifest_digests"] = sorted(
                str(m) for m in manifests if isinstance(m, str) and m
            )
            classification["source_revision_origins"] = origins
            return classification

        backend_prov_violations = [
            v for v in violations if "PROVENANCE:" in v and not v.startswith("ml-serving-dynamic/")
        ]
        serving_prov_violations = [
            v for v in violations if "PROVENANCE:" in v and v.startswith("ml-serving-dynamic/")
        ]
        role_provenance: dict[str, Any] = {
            "backend": _classify_role_group(
                backend_pods,
                group_expected_candidate=expected_candidate,
                group_violations=backend_prov_violations,
            )
        }
        if dynamic_serving_pods:
            serving_target_cand = expected_serving_candidate
            if serving_target_cand is None:
                serving_revs = {
                    p.get("effective_source_revision")
                    for p in dynamic_serving_pods
                    if isinstance(p.get("effective_source_revision"), str)
                    and SHA40_RE.fullmatch(str(p.get("effective_source_revision")))
                }
                if len(serving_revs) == 1:
                    serving_target_cand = next(iter(serving_revs))
            role_provenance["serving"] = _classify_role_group(
                dynamic_serving_pods,
                group_expected_candidate=serving_target_cand,
                group_violations=serving_prov_violations,
            )

        all_prov_violations = [*backend_prov_violations, *serving_prov_violations]
        if all_prov_violations:
            agg_status = PROVENANCE_FAILED
            agg_class = "INVALID_PROVENANCE"
        elif all(
            entry["provenance_status"] == PROVENANCE_COMPLETE for entry in role_provenance.values()
        ):
            agg_status = PROVENANCE_COMPLETE
            agg_class = "CANDIDATE_BOUND_RUNTIME_QUALIFICATION"
        else:
            agg_status = PROVENANCE_INCOMPLETE_LOCAL
            agg_class = "LOCAL_ENGINEERING_SMOKE"

        missing_fields = sorted(
            {
                field
                for entry in role_provenance.values()
                for field in entry.get("missing_provenance_fields", [])
            }
        )
        report.update(
            {
                "provenance_status": agg_status,
                "evidence_class": agg_class,
                "strict_mode": effective_strict,
                "missing_provenance_fields": missing_fields,
                "role_provenance": role_provenance,
                "is_protected_release_receipt": False,
            }
        )

        dynamic_names = [str(p.get("pod_name", "")) for p in dynamic_serving_pods]
        report.update(
            {
                "management_replicas": mgmt_pods,
                "ingestion_worker_replicas": worker_pods,
                "unrelated_replicas": unrelated_observations,
                "workload_observation_scope": {
                    "enrolled_provider_workloads": ["ml-management", "ml-ingestion-worker"],
                    "enrolled_unrelated_workloads": list(unrelated_workloads),
                    "dynamic_serving_selector": DYNAMIC_SERVING_POD_SELECTOR,
                    "observed_dynamic_serving_pods": dynamic_names,
                    "dynamic_serving_scope": (
                        "INSPECTED_ACTIVE_SERVING_PODS"
                        if dynamic_names
                        else "NONE_ACTIVE_AT_INSPECTION_TIME"
                    ),
                    "complete_unrelated_inventory_verified": bool(unrelated_workloads)
                    and all(bool(unrelated_observations.get(role)) for role in unrelated_workloads),
                },
                "violations": sorted(set(violations)),
                "status": "PASSED" if not violations else "FAILED",
                "exit_code": 0 if not violations else 1,
            }
        )
    finally:
        report["finished_at"] = datetime.now(UTC).isoformat()
        report["elapsed_seconds"] = round(time.monotonic() - started, 3)
        write_private_report(output, report)
    return report


def main() -> int:
    """CLI entry point for fail-closed Kubernetes provider runtime verification.

    :return: Process exit code (0 on pass, 1 on failure).
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True, help="Explicitly approved kubeconfig context")
    parser.add_argument("--namespace", required=True, help="Explicitly approved target namespace")
    parser.add_argument(
        "--capability",
        action="append",
        default=[],
        choices=[
            "oracle-acquisition",
            "oracle-discovery",
            "s3-acquisition",
            "s3-discovery",
        ],
        help="Enabled native provider capability (repeatable)",
    )
    parser.add_argument(
        "--expected-candidate",
        default=None,
        help="Enrolled 40-hex Git candidate SHA verified against container source revisions",
    )
    parser.add_argument(
        "--expected-image",
        default=None,
        help="Enrolled immutable Backend image reference (registry/repo@sha256:...)",
    )
    parser.add_argument(
        "--expected-serving-image",
        default=None,
        help="Optional enrolled immutable Serving image reference (independent of Backend)",
    )
    parser.add_argument(
        "--expected-serving-candidate",
        default=None,
        help="Optional 40-hex Git revision expected on Serving Deployment Specs",
    )
    parser.add_argument(
        "--strict-provenance",
        action="store_true",
        help="Fail closed when expected candidate, observed source revision, or imageID is missing",
    )
    parser.add_argument(
        "--unrelated-workloads",
        nargs="*",
        default=list(DEFAULT_UNRELATED_WORKLOADS),
        help="Unrelated workload Deployment names required to be verified isolated",
    )
    parser.add_argument(
        "--expected-egress-json",
        type=Path,
        default=None,
        help="Optional JSON file mapping every enabled capability -> approved egress rules",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Destination path for private JSON qualification report",
    )
    args = parser.parse_args()
    expected_egress = None
    if args.expected_egress_json is not None:
        expected_egress = json.loads(args.expected_egress_json.read_text(encoding="utf-8"))
    report = verify_namespace(
        context=args.context,
        namespace=args.namespace,
        capabilities=set(args.capability),
        output=args.output,
        expected_candidate=args.expected_candidate,
        expected_image=args.expected_image,
        expected_serving_image=args.expected_serving_image,
        expected_serving_candidate=args.expected_serving_candidate,
        strict_provenance=args.strict_provenance or (args.expected_candidate is not None),
        unrelated_workloads=tuple(args.unrelated_workloads),
        expected_egress=expected_egress,
    )
    print(f"K8S_PROVIDER_RUNTIME: {report['status']} -> {args.output}")
    return 0 if report["status"] == "PASSED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
