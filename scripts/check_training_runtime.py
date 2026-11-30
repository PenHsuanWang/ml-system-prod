"""Check Training runtime and discovery lint and formatting."""

import subprocess
import sys

FILES = [
    "bootstrap/ml_control_lanes.py",
    "bootstrap/ml_delivery_recovery.py",
    "bootstrap/ml_worker.py",
    "migrations/versions/0011_training_liveness.py",
    "bootstrap/ml_training_guardian.py",
    "bootstrap/ml_training_wiring.py",
    "src/infrastructure/execution/pod_process.py",
    "src/infrastructure/execution/training_records.py",
    "src/infrastructure/messaging/ml_topology.py",
    "src/infrastructure/messaging/training_ack.py",
    "src/infrastructure/persistence/ml_outbox.py",
    "src/application/training/delivery.py",
    "src/application/training/reconciliation.py",
    "src/application/training/supervisor.py",
    "src/application/training/service.py",
    "src/domain/training/workloads.py",
    "src/api/training_discovery.py",
    "tests/ml/test_pod_training_runtime.py",
    "tests/ml/test_reconciliation_liveness.py",
    "tests/ml/test_training_discovery.py",
    "scripts/check_training_runtime.py",
    "scripts/k8s_training_fixture.py",
    "scripts/k8s_training_fault.py",
    "scripts/verify_k8s_training.py",
]


def main() -> int:
    for command in ("check", "format"):
        args = [sys.executable, "-m", "ruff", command]
        if command == "format":
            args.append("--check")
        result = subprocess.run([*args, *FILES], check=False)
        if result.returncode:
            return result.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
