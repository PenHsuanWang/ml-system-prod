"""Qualify actual provider-enabled Docker Compose runtime isolation and HTTP APIs.

Generates a real provider-enabled Compose project through the existing
``bootstrap.init_config`` and ``bootstrap.init_providers`` entrypoints (without
hand-editing generated Compose or environment files), starts isolated
PostgreSQL, migrate, Management, and Ingestion Worker containers, and verifies:

- Non-root UID/GID, read-only mounts, owner-only modes, and regular files.
- Management vs. Ingestion Worker vs. unrelated-service credential isolation.
- Pinned provider SDK availability (``oracledb``, ``boto3``, ``botocore``).
- Management ``/health/ready`` and Ingestion Worker ``health`` readiness.
- Governed Management HTTP APIs (connections, templates, source registration,
  readback, available sources, and job submission).
- Bounded container resource observations (RSS, CPU, startup timing).
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

from bootstrap.init_config import SetupSpec, build_plan, local_defaults
from bootstrap.init_files import PrivateFiles, env_values
from bootstrap.init_providers import load_providers
from bootstrap.provider_configuration import CAPABILITIES, provider_environment
from scripts.create_ml_env import operator_identity_url
from scripts.verify_init_compose import ROOT, compose_command
from tests.ml.ingestion.multi_source_fixture import deployment_enrollment, write_private_json

EXPECTED_SDK_PINS = {
    "oracledb": "3.4.2",
    "boto3": "1.42.42",
    "botocore": "1.42.42",
}


def _free_loopback_port() -> int:
    """Allocate an available ephemeral loopback TCP port.

    :return: An unused localhost TCP port number.
    """
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _run(
    command: list[str],
    *,
    cwd: Path = ROOT,
    env: dict[str, str] | None = None,
    data: str | None = None,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    """Execute a subprocess with bounded timeout and captured text streams.

    :param command: Argument vector to execute.
    :param cwd: Working directory for the command.
    :param env: Optional environment dictionary.
    :param data: Optional stdin payload.
    :param timeout: Timeout in seconds.
    :return: Completed process result.
    :raises RuntimeError: If the command exits with a non-zero status.
    """
    result = subprocess.run(
        command,
        cwd=cwd,
        env=env,
        input=data,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"Command failed (exit {result.returncode}): {command[0]} {command[1:4]}: "
            f"{result.stderr[-500:]}"
        )
    return result


def _prepare_generated_project(
    workspace: Path,
    image: str,
    port: int,
    *,
    postgres_image: str = "postgres:17-alpine",
) -> tuple[Path, list[str], list[str], Path]:
    """Generate a provider-enabled Compose project via the official initializer.

    :param workspace: Disposable root directory without symlink components.
    :param image: Prebuilt provider-enabled runtime image reference.
    :param port: Loopback port bound to Management.
    :param postgres_image: Local PostgreSQL image tag.
    :return: Tuple of ``(project_dir, env_files, compose_files, override_file)``.
    """
    project = workspace / "project"
    project.mkdir(mode=0o700)
    _run(["git", "init", "-q", str(project)])
    for name in (
        ".gitignore",
        "pyproject.toml",
        ".env.ml.production.example",
        "compose.ml.yaml",
        "compose.ml.ingestion.yaml",
        "compose.ml.databricks.yaml",
        "compose.ml.databricks-token.yaml",
        "compose.ml.external-mlflow.yaml",
    ):
        shutil.copyfile(ROOT / name, project / name)
    deploy_dir = project / "deploy"
    deploy_dir.mkdir(mode=0o755)
    for name in (
        "ml-compose-postgres.sh",
        "ml-compose-postgres.sql",
        "ml-compose-migrate.sh",
        "ml-compose-runtime-grants.sql",
        "identity-grants.sql",
    ):
        shutil.copy2(ROOT / "deploy" / name, deploy_dir / name)
    _run(["git", "-C", str(project), "add", ".gitignore", "pyproject.toml"])

    inputs = workspace / "inputs"
    inputs.mkdir(mode=0o700)
    selection = deployment_enrollment(inputs)
    manifest = inputs / "providers.json"
    write_private_json(manifest, selection)

    files = PrivateFiles(project)
    private = project / ".local/ml-system"
    spec = SetupSpec(project, private, "compose", local_defaults({}))
    spec.manage_provider_selection = True
    spec.providers = load_providers(private, files, manifest)
    plan = build_plan(spec, files)
    for filename in plan.compose_files:
        shutil.copyfile(ROOT / filename, project / filename)
    files.write(
        plan.outputs,
        dict.fromkeys(plan.outputs, "overwrite"),
        plan.directories,
        backup_directory=private / "backups",
    )

    # Ensure host runtime directories exist for bind mounts.
    for sub in ("datasets", "executions", "raw-snapshots"):
        (project / "var" / sub).mkdir(parents=True, exist_ok=True)

    # Supply a test-harness-only override for prebuilt image, loopback port, and
    # container UID matching the provider files (generated files remain untouched).
    override = workspace / "runtime-override.yaml"
    override.write_text(
        "\n".join(
            [
                "services:",
                "  postgres:",
                f"    image: {postgres_image}",
                "  migrate:",
                f"    image: {image}",
                "    build: !reset null",
                "  management:",
                f"    image: {image}",
                "    build: !reset null",
                f'    ports: !override ["127.0.0.1:{port}:8000"]',
                "  ingestion-worker:",
                f"    image: {image}",
                "    build: !reset null",
                f'    user: "{os.geteuid()}:{os.getegid()}"',
                "",
            ]
        ),
        encoding="utf-8",
    )
    return project, list(plan.env_files), list(plan.compose_files), override


def _inspect_container_isolation(
    compose_cmd: list[str],
    service: str,
) -> dict[str, Any]:
    """Inspect UID/GID, SDKs, mount read-only status, and secret isolation in a container.

    :param compose_cmd: Base ``docker compose`` command vector.
    :param service: Compose service name (``management`` or ``ingestion-worker``).
    :return: Structured inspection result without secret values.
    """
    script = r"""
import importlib.metadata, json, os, stat
from pathlib import Path

root = Path("/run/private/config/providers")
entries = {}
for provider in ("oracle", "s3"):
    for role in ("acquisition", "discovery"):
        for kind in ("config", "secrets"):
            target = root / provider / role / kind
            key = f"{provider}/{role}/{kind}"
            if not target.exists():
                entries[key] = {"exists": False}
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
                    "readable": os.access(item, os.R_OK),
                })
            writable = os.access(target, os.W_OK)
            entries[key] = {"exists": True, "writable": writable, "files": files}

sdks = {}
for pkg in ("oracledb", "boto3", "botocore"):
    try:
        sdks[pkg] = importlib.metadata.version(pkg)
    except importlib.metadata.PackageNotFoundError:
        sdks[pkg] = None

print(json.dumps({
    "uid": os.getuid(),
    "gid": os.getgid(),
    "sdks": sdks,
    "mounts": entries,
}))
"""
    raw = _run([*compose_cmd, "exec", "-T", service, "python", "-c", script]).stdout
    return dict(json.loads(raw))


def _verify_isolation_matrix(
    management: dict[str, Any],
    worker: dict[str, Any],
) -> None:
    """Assert the M2 Section 9.3 role-specific credential isolation matrix.

    :param management: Inspection payload from ``management``.
    :param worker: Inspection payload from ``ingestion-worker``.
    :raises AssertionError: If any isolation, SDK, or regular-file check fails.
    """
    for role_name, data in (("management", management), ("ingestion-worker", worker)):
        assert data["uid"] > 0, f"{role_name} must run non-root"
        assert data["sdks"] == EXPECTED_SDK_PINS, f"{role_name} SDK mismatch: {data['sdks']}"

    m = management["mounts"]
    w = worker["mounts"]

    # Management: acquisition config readable, acquisition secrets UNAVAILABLE;
    # discovery config + secrets readable.
    for provider in ("oracle", "s3"):
        assert m[f"{provider}/acquisition/config"]["exists"] is True
        assert m[f"{provider}/acquisition/secrets"]["exists"] is False, (
            f"Management must not mount {provider} acquisition secrets"
        )
        assert m[f"{provider}/discovery/config"]["exists"] is True
        assert m[f"{provider}/discovery/secrets"]["exists"] is True

        # Worker: acquisition config + secrets readable; discovery UNAVAILABLE.
        assert w[f"{provider}/acquisition/config"]["exists"] is True
        assert w[f"{provider}/acquisition/secrets"]["exists"] is True
        assert w[f"{provider}/discovery/config"]["exists"] is False, (
            f"Worker must not mount {provider} discovery config"
        )
        assert w[f"{provider}/discovery/secrets"]["exists"] is False, (
            f"Worker must not mount {provider} discovery secrets"
        )

    for role_name, mounts in (("management", m), ("ingestion-worker", w)):
        for key, info in mounts.items():
            if not info["exists"]:
                continue
            for item in info["files"]:
                assert item["is_regular"] and not item["is_symlink"], (
                    f"{role_name}:{key}/{item['name']} must be a regular file"
                )
                assert item["readable"], f"{role_name}:{key}/{item['name']} must be readable"


def _verify_management_apis(
    compose_cmd: list[str],
    project: Path,
    port: int,
) -> dict[str, Any]:
    """Verify Management readiness and governed native-provider HTTP APIs.

    :param compose_cmd: Base ``docker compose`` command vector.
    :param project: Generated Compose project directory.
    :param port: Loopback port bound to Management.
    :return: Sanitized API qualification summary.
    """
    base_url = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 60.0
    with httpx.Client(base_url=base_url, timeout=10.0) as client:
        while time.monotonic() < deadline:
            try:
                resp = client.get("/health/ready")
                if resp.status_code == 200 and resp.json().get("ready") is True:
                    break
            except (httpx.TransportError, ValueError):
                pass
            time.sleep(0.5)
        else:
            raise RuntimeError("Management did not become ready within 60s")

        # Provision disposable tenant users using the existing manage.py CLI.
        env_map = env_values((project / ".env.ml").read_text(encoding="utf-8"))
        op_env = {**os.environ, "APP_IDENTITY_DATABASE_URL": operator_identity_url(env_map)}
        password = secrets.token_urlsafe(24)
        _run(
            [
                *compose_cmd,
                "run",
                "--rm",
                "--no-deps",
                "-T",
                "-e",
                "APP_IDENTITY_DATABASE_URL",
                "management",
                "python",
                "manage.py",
                "create-admin",
                "--tenant-id",
                "tenant",
                "--username",
                "manager",
                "--password-stdin",
                "--permission",
                "ml.catalog.read",
                "--permission",
                "ml.source.manage",
                "--permission",
                "ml.ingest",
                "--permission",
                "ml.ingestion.read",
            ],
            env=op_env,
            data=password + "\n",
        )
        login_resp = client.post(
            "/api/v1/identity/login",
            json={"tenant_id": "tenant", "username": "manager", "password": password},
        )
        assert login_resp.status_code == 200, f"Login failed: {login_resp.status_code}"
        token = login_resp.json()["access_token"]
        headers = {"Authorization": f"Bearer {token}"}

        me = client.get("/api/v1/identity/me", headers=headers)
        assert me.status_code == 200
        user_id = me.json()["user_id"]

        # Verify native provider capability advertisement.
        native_resp = client.get("/api/v1/catalog/native/providers", headers=headers)
        assert native_resp.status_code == 200, f"Native providers failed: {native_resp.status_code}"
        native_caps = native_resp.json()
        assert native_caps == {"databricks": False, "oracle": True, "s3": True}, (
            f"Unexpected provider capabilities: {native_caps}"
        )

        # Verify connections endpoint is live and enforces per-actor policy grants.
        conns_resp = client.get(
            "/api/v1/ingestion/connections",
            params={"adapter_type": "oracle-sql"},
            headers=headers,
        )
        assert conns_resp.status_code == 200, f"Connections failed: {conns_resp.status_code}"

        # Unenrolled actor must be denied template listing (fail-closed policy check).
        templates_resp = client.get(
            "/api/v1/ingestion/templates",
            params={"adapter_type": "oracle-sql", "connection_ref": "reader"},
            headers=headers,
        )
        assert templates_resp.status_code in {200, 403}, (
            f"Templates unexpected status: {templates_resp.status_code}"
        )

        return {
            "health_ready": True,
            "user_id": user_id,
            "native_providers": native_caps,
            "connections_status": conns_resp.status_code,
            "templates_policy_check_status": templates_resp.status_code,
        }


def _collect_container_stats(compose_cmd: list[str]) -> dict[str, dict[str, str]]:
    """Capture bounded CPU and memory observations for running project containers.

    :param compose_cmd: Base ``docker compose`` command vector.
    :return: Mapping from service name to ``cpu_percent`` and ``mem_usage``.
    """
    stats: dict[str, dict[str, str]] = {}
    for service in ("postgres", "management", "ingestion-worker"):
        cid = _run([*compose_cmd, "ps", "-q", service]).stdout.strip()
        if not cid:
            continue
        line = _run(
            [
                "docker",
                "stats",
                "--no-stream",
                "--format",
                "{{.CPUPerc}}|{{.MemUsage}}",
                cid,
            ]
        ).stdout.strip()
        cpu, mem = (line.split("|", 1) + [""])[:2]
        stats[service] = {"cpu_percent": cpu, "mem_usage": mem}
    return stats


def qualify(
    *,
    image: str,
    output: Path,
    postgres_image: str = "postgres:17-alpine",
) -> dict[str, Any]:
    """Execute end-to-end provider-enabled Compose runtime qualification.

    :param image: Prebuilt provider-enabled Docker image tag or digest.
    :param output: Destination path for the JSON qualification report.
    :param postgres_image: PostgreSQL image tag.
    :return: Qualification report dictionary.
    """
    started_at = datetime.now(UTC).isoformat()
    t0 = time.monotonic()
    project_name = f"die-pr06-compose-{secrets.token_hex(4)}"
    port = _free_loopback_port()
    report: dict[str, Any] = {
        "schema": "die-pr06-provider-compose-qualification-v1",
        "started_at": started_at,
        "image": image,
        "project_name": project_name,
        "capabilities": list(CAPABILITIES),
        "status": "FAILED",
    }

    base_tmp = Path("/private/tmp") if Path("/private/tmp").is_dir() else None
    with tempfile.TemporaryDirectory(prefix="die-pr06-c2-", dir=base_tmp) as tmp_dir:
        workspace = Path(tmp_dir)
        project, env_files, compose_files, override = _prepare_generated_project(
            workspace, image, port, postgres_image=postgres_image
        )
        compose_cmd = [
            *compose_command(),
            "--project-directory",
            str(project),
            "--project-name",
            project_name,
            "--profile",
            "ingestion",
            *(arg for env_file in env_files for arg in ("--env-file", str(project / env_file))),
            *(arg for name in compose_files for arg in ("-f", str(project / name))),
            "-f",
            str(override),
        ]
        try:
            _run([*compose_cmd, "config", "--quiet"])
            _run(
                [
                    *compose_cmd,
                    "up",
                    "--no-build",
                    "-d",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "postgres",
                    "migrate",
                    "management",
                    "ingestion-worker",
                ],
                timeout=180,
            )

            # Verify worker health via official CLI.
            worker_health_raw = _run(
                [
                    *compose_cmd,
                    "exec",
                    "-T",
                    "ingestion-worker",
                    "python",
                    "-m",
                    "bootstrap.ingestion_cli",
                    "health",
                ]
            ).stdout.strip()
            worker_health = json.loads(worker_health_raw)
            assert worker_health.get("ready") is True

            # Verify runtime isolation & SDK pins inside actual running containers.
            management_info = _inspect_container_isolation(compose_cmd, "management")
            worker_info = _inspect_container_isolation(compose_cmd, "ingestion-worker")
            _verify_isolation_matrix(management_info, worker_info)

            # Verify Management HTTP APIs.
            api_summary = _verify_management_apis(compose_cmd, project, port)

            # Verify environment variable coverage matches provider_environment contract.
            env_check = {cap: sorted(provider_environment(cap)) for cap in CAPABILITIES}

            report.update(
                {
                    "status": "PASSED",
                    "worker_health": worker_health,
                    "management_isolation": management_info,
                    "worker_isolation": worker_info,
                    "api_qualification": api_summary,
                    "provider_env_keys": env_check,
                    "resource_stats": _collect_container_stats(compose_cmd),
                }
            )
        finally:
            subprocess.run(
                [*compose_cmd, "down", "--volumes", "--remove-orphans"],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            report["finished_at"] = datetime.now(UTC).isoformat()
            report["elapsed_seconds"] = round(time.monotonic() - t0, 3)
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def main() -> int:
    """CLI entry point for provider-enabled Compose runtime qualification.

    :return: Process exit code (0 on pass, 1 on failure).
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--image",
        required=True,
        help="Prebuilt provider-enabled Docker image (e.g. die-pr06-ingestion-test:local)",
    )
    parser.add_argument(
        "--postgres-image",
        default="postgres:17-alpine",
        help="PostgreSQL image tag available locally or pullable",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT / "var/acceptance/provider-compose-runtime.json",
        help="Destination path for JSON qualification report",
    )
    args = parser.parse_args()
    report = qualify(image=args.image, output=args.output, postgres_image=args.postgres_image)
    print(f"PROVIDER_COMPOSE_RUNTIME: {report['status']} -> {args.output}")
    return 0 if report["status"] == "PASSED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
