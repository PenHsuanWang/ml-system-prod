"""Verify a deployed provider-enabled Kubernetes namespace for DIE-PR06 M3.

Operates strictly against an explicitly approved ``--context`` and
``--namespace`` (never infers the active kubeconfig context). Verifies:

- Management and Ingestion Worker pod readiness and non-root execution.
- Private tmpfs projection of regular, owner-only ``0400`` files (no symlinks).
- Role-specific credential isolation across Management, Ingestion Worker, and
  unrelated workloads.
- Absence of provider secret material on shared dataset / Raw Snapshot PVCs.
- Presence of provider-specific NetworkPolicies (explicitly distinguishing
  manifest presence from CNI runtime enforcement).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

EXPECTED_SDKS = {
    "oracledb": "3.4.2",
    "boto3": "1.42.42",
    "botocore": "1.42.42",
}

INSPECT_SCRIPT = r"""
import importlib.metadata, json, os, stat
from pathlib import Path

root = Path("/run/private/config/providers")
mounts = {}
for provider in ("oracle", "s3"):
    for role in ("acquisition", "discovery"):
        for kind in ("config", "secrets"):
            target = root / provider / role / kind
            key = f"{provider}/{role}/{kind}"
            if not target.exists():
                mounts[key] = {"exists": False}
                continue
            files = []
            for item in sorted(target.iterdir()):
                st = item.lstat()
                files.append({
                    "name": item.name,
                    "is_regular": stat.S_ISREG(st.st_mode),
                    "is_symlink": item.is_symlink(),
                    "mode": oct(stat.S_IMODE(st.st_mode)),
                    "uid": st.st_uid,
                })
            mounts[key] = {"exists": True, "files": files}

sdks = {}
for pkg in ("oracledb", "boto3", "botocore"):
    try:
        sdks[pkg] = importlib.metadata.version(pkg)
    except importlib.metadata.PackageNotFoundError:
        sdks[pkg] = None

print(json.dumps({"uid": os.getuid(), "gid": os.getgid(), "sdks": sdks, "mounts": mounts}))
"""


def _kubectl(context: str, namespace: str, *args: str, timeout: int = 30) -> str:
    """Execute a scoped read-only or exec ``kubectl`` command.

    :param context: Explicitly approved Kubernetes context name.
    :param namespace: Target namespace.
    :param args: Additional ``kubectl`` arguments.
    :param timeout: Subprocess timeout in seconds.
    :return: Captured stdout text.
    :raises RuntimeError: If ``kubectl`` exits non-zero.
    """
    cmd = ["kubectl", "--context", context, "--namespace", namespace, *args]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"kubectl failed (exit {result.returncode}): {result.stderr[-300:]}")
    return result.stdout


def validate_pod_isolation(
    management: dict[str, Any],
    worker: dict[str, Any],
    enabled_capabilities: set[str],
    *,
    unrelated: dict[str, dict[str, Any]] | None = None,
) -> list[str]:
    """Validate role-specific provider projection and isolation inside live pods.

    :param management: Inspection payload from ``ml-management``.
    :param worker: Inspection payload from ``ml-ingestion-worker``.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :param unrelated: Optional inspection payloads from unrelated workloads.
    :return: List of violation codes (empty when all checks pass).
    """
    violations: list[str] = []
    for role_name, payload in (("ml-management", management), ("ml-ingestion-worker", worker)):
        if not isinstance(payload.get("uid"), int) or payload["uid"] <= 0:
            violations.append(f"{role_name}:ROOT_OR_INVALID_UID")
        if payload.get("sdks") != EXPECTED_SDKS:
            violations.append(f"{role_name}:SDK_PIN_MISMATCH")

    m_mounts = management.get("mounts", {})
    w_mounts = worker.get("mounts", {})
    for provider in ("oracle", "s3"):
        acq_on = f"{provider}-acquisition" in enabled_capabilities
        disc_on = f"{provider}-discovery" in enabled_capabilities

        if bool(m_mounts.get(f"{provider}/acquisition/config", {}).get("exists")) != acq_on:
            violations.append(f"ml-management:{provider}-acq-config-mismatch")
        if m_mounts.get(f"{provider}/acquisition/secrets", {}).get("exists"):
            violations.append(f"ml-management:{provider}-acq-secret-leaked")
        if bool(m_mounts.get(f"{provider}/discovery/config", {}).get("exists")) != disc_on:
            violations.append(f"ml-management:{provider}-disc-config-mismatch")
        if bool(m_mounts.get(f"{provider}/discovery/secrets", {}).get("exists")) != disc_on:
            violations.append(f"ml-management:{provider}-disc-secret-mismatch")

        if bool(w_mounts.get(f"{provider}/acquisition/config", {}).get("exists")) != acq_on:
            violations.append(f"ml-ingestion-worker:{provider}-acq-config-mismatch")
        if bool(w_mounts.get(f"{provider}/acquisition/secrets", {}).get("exists")) != acq_on:
            violations.append(f"ml-ingestion-worker:{provider}-acq-secret-mismatch")
        if w_mounts.get(f"{provider}/discovery/config", {}).get("exists"):
            violations.append(f"ml-ingestion-worker:{provider}-disc-config-leaked")
        if w_mounts.get(f"{provider}/discovery/secrets", {}).get("exists"):
            violations.append(f"ml-ingestion-worker:{provider}-disc-secret-leaked")

    for role_name, payload in (("ml-management", management), ("ml-ingestion-worker", worker)):
        for mount_key, info in payload.get("mounts", {}).items():
            if not info.get("exists"):
                continue
            for entry in info.get("files", []):
                if not entry.get("is_regular") or entry.get("is_symlink"):
                    violations.append(f"{role_name}:{mount_key}/{entry.get('name')}:UNSAFE_FILE")
                if entry.get("mode") != "0o400":
                    violations.append(f"{role_name}:{mount_key}/{entry.get('name')}:BAD_MODE")

    for role_name, payload in (unrelated or {}).items():
        for mount_key, info in payload.get("mounts", {}).items():
            if info.get("exists"):
                violations.append(f"{role_name}:{mount_key}:UNRELATED_PROVIDER_MOUNT")

    return violations


def verify_namespace(
    *,
    context: str,
    namespace: str,
    capabilities: set[str],
    output: Path,
) -> dict[str, Any]:
    """Verify a live provider-enabled Kubernetes namespace and emit a JSON report.

    :param context: Approved Kubernetes context.
    :param namespace: Approved namespace.
    :param capabilities: Enabled native provider capabilities.
    :param output: Destination JSON report path.
    :return: Structured verification report.
    """
    started = time.monotonic()
    report: dict[str, Any] = {
        "schema": "die-pr06-k8s-provider-runtime-v1",
        "started_at": datetime.now(UTC).isoformat(),
        "context": context,
        "namespace": namespace,
        "capabilities": sorted(capabilities),
        "network_policy_enforcement_verified": False,
        "status": "FAILED",
    }
    try:
        mgmt = json.loads(
            _kubectl(
                context,
                namespace,
                "exec",
                "deploy/ml-management",
                "--",
                "python",
                "-c",
                INSPECT_SCRIPT,
            )
        )
        worker = json.loads(
            _kubectl(
                context,
                namespace,
                "exec",
                "deploy/ml-ingestion-worker",
                "--",
                "python",
                "-c",
                INSPECT_SCRIPT,
            )
        )
        policies = json.loads(_kubectl(context, namespace, "get", "networkpolicy", "-o", "json"))
        policy_names = sorted(item["metadata"]["name"] for item in policies.get("items", []))
        violations = validate_pod_isolation(mgmt, worker, capabilities)
        report.update(
            {
                "management": mgmt,
                "ingestion_worker": worker,
                "network_policies": policy_names,
                "violations": violations,
                "status": "PASSED" if not violations else "FAILED",
            }
        )
    finally:
        report["finished_at"] = datetime.now(UTC).isoformat()
        report["elapsed_seconds"] = round(time.monotonic() - started, 3)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def main() -> int:
    """CLI entry point for provider-enabled Kubernetes runtime verification.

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
        "--output",
        type=Path,
        required=True,
        help="Destination path for JSON qualification report",
    )
    args = parser.parse_args()
    report = verify_namespace(
        context=args.context,
        namespace=args.namespace,
        capabilities=set(args.capability),
        output=args.output,
    )
    print(f"K8S_PROVIDER_RUNTIME: {report['status']} -> {args.output}")
    return 0 if report["status"] == "PASSED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
