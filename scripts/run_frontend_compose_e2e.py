"""Reproducible isolated Docker Compose + Playwright E2E runner for FE-PR03 (S01–S08).

Executes the full non-circular Compose bootstrap sequence against an isolated project,
disposable credentials, isolated runtime/contracts directories, and the hardened read-only
Nginx Web container, then runs `frontend/e2e/integration-spike.spec.ts` and tears down
only this project's resources.

Fails closed when Docker or Docker Compose is unavailable.
"""

from __future__ import annotations

import argparse
import os
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
FRONTEND_DIR = REPO_ROOT / "frontend"


def _run(
    cmd: list[str],
    *,
    cwd: Path = REPO_ROOT,
    env: dict[str, str] | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, env=env, text=True, check=check)


def _check_docker_ready() -> None:
    for probe in (["docker", "info"], ["docker", "compose", "version"]):
        result = subprocess.run(
            probe,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"Docker runtime prerequisite failed ({' '.join(probe)}): "
                f"{result.stderr.strip() or 'daemon unavailable'}"
            )


def _wait_http(url: str, timeout_seconds: float = 90.0) -> None:
    deadline = time.monotonic() + timeout_seconds
    last_err: str = "no response"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=3.0) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:
            last_err = str(exc)
        time.sleep(1.0)
    raise TimeoutError(f"Timed out waiting for {url}: {last_err}")


def _compose_base(project: str, env_file: Path) -> list[str]:
    return [
        "docker",
        "compose",
        "--env-file",
        str(env_file),
        "-f",
        str(REPO_ROOT / "compose.ml.yaml"),
        "-f",
        str(REPO_ROOT / "compose.ml.frontend.yaml"),
        "-p",
        project,
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=18080, help="Host loopback port for Web proxy")
    parser.add_argument(
        "--report-json",
        type=Path,
        default=None,
        help="Optional output path for sanitized Playwright JSON report",
    )
    parser.add_argument(
        "--keep-stack",
        action="store_true",
        help="Keep isolated Compose stack running after exit for debugging",
    )
    args = parser.parse_args()

    try:
        _check_docker_ready()
    except RuntimeError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 2

    project = f"ml-fe-spike-{int(time.time())}-{secrets.token_hex(3)}"
    work_dir = REPO_ROOT / "var" / f"frontend-spike-{project}"
    var_dir = work_dir / "runtime"
    contracts_root = work_dir / "contracts-out"
    var_dir.mkdir(parents=True, exist_ok=True)
    contracts_root.mkdir(parents=True, exist_ok=True)

    # Generate isolated disposable credentials (never reuses repo .env.ml)
    _run([sys.executable, str(REPO_ROOT / "scripts" / "create_ml_env.py")], cwd=work_dir)
    env_file = work_dir / ".env.ml"

    compose_env = dict(os.environ)
    compose_env.update(
        {
            "ML_FRONTEND_VAR_DIR": str(var_dir),
            "ML_FRONTEND_CONTRACTS_ROOT": str(contracts_root),
            "ML_FRONTEND_PORT": str(args.port),
            "ML_UID": str(os.getuid()),
            "ML_GID": str(os.getgid()),
        }
    )

    compose = _compose_base(project, env_file)
    disposable_password = f"Spike-{secrets.token_hex(8)}!"
    base_url = f"http://127.0.0.1:{args.port}"

    try:
        # 1. Start full ML stack needed for Training + Serving + Gateway + Identity
        _run(
            [*compose, "up", "--build", "-d", "management", "gateway", "relay", "supervisor", "control"],
            env=compose_env,
        )

        # 2. Export & verify prefixed OpenAPI bundle into replaceable child directory
        _run(
            [*compose, "--profile", "contract-export", "run", "--build", "--rm", "--no-deps", "contract-export"],
            env=compose_env,
        )

        # 3. Build & start hardened read-only frontend Nginx Web container
        _run(
            [*compose, "--profile", "frontend", "up", "--build", "-d", "frontend"],
            env=compose_env,
        )

        # 4. Verify Web proxy readiness on both prefixed roles
        _wait_http(f"{base_url}/mgmt/health/ready")
        _wait_http(f"{base_url}/gateway/health/ready")

        # 5. Bootstrap tenant admins via operator CLI (--password-stdin; never passes password in argv)
        for tenant, admin_user in (("tenant-alpha", "alpha_admin"), ("tenant-beta", "beta_admin")):
            subprocess.run(
                [
                    *compose,
                    "exec",
                    "-T",
                    "management",
                    "python",
                    "manage.py",
                    "create-admin",
                    "--tenant-id",
                    tenant,
                    "--username",
                    admin_user,
                    "--password-stdin",
                    "--permission",
                    "ml.train",
                    "--permission",
                    "ml.dataset.read",
                    "--permission",
                    "ml.model.read",
                    "--permission",
                    "ml.model.approve",
                    "--permission",
                    "ml.deploy",
                    "--permission",
                    "ml.predict",
                ],
                cwd=REPO_ROOT,
                env=compose_env,
                input=f"{disposable_password}\n",
                text=True,
                check=True,
            )

        # 6. Execute Playwright Chromium E2E through actual Compose Nginx Web origin
        pw_env = dict(os.environ)
        pw_env.update(
            {
                "PLAYWRIGHT_BASE_URL": base_url,
                "SPIKE_TENANT_A": "tenant-alpha",
                "SPIKE_TENANT_B": "tenant-beta",
                "SPIKE_PREDICTOR_USER": "alpha_predictor",
                "SPIKE_TRAINER_USER": "alpha_trainer",
                "SPIKE_TENANT_B_USER": "beta_predictor",
                "SPIKE_PASSWORD": disposable_password,
            }
        )
        if args.report_json is not None:
            pw_env["PLAYWRIGHT_JSON_OUTPUT"] = str(args.report_json.resolve())

        _run(["npm", "run", "test:e2e"], cwd=FRONTEND_DIR, env=pw_env)
        return 0
    finally:
        if not args.keep_stack:
            subprocess.run(
                [
                    *compose,
                    "--profile",
                    "frontend",
                    "--profile",
                    "contract-export",
                    "down",
                    "--volumes",
                    "--remove-orphans",
                ],
                cwd=REPO_ROOT,
                env=compose_env,
                check=False,
            )
            shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
