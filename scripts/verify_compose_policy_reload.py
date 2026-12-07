"""Exercise mounted policy replacement on an owned Compose project without a Warehouse."""

import hashlib
import json
import os
import re
import secrets
import socket
import tempfile
from contextlib import ExitStack
from pathlib import Path

from bootstrap.init_files import PrivateFiles, env_values
from scripts.create_ml_env import operator_identity_url
from scripts.fixtures.ebm_public_api import Failure, login, public, require, safe, wait_ready
from scripts.run_ebm_public_api_e2e import ROOT, Stack, client
from src.domain.ingestion.models import ExtractionLimits


def write(path: Path, content: bytes) -> None:
    files = PrivateFiles(ROOT)
    files.read(path)
    files.write({path: content}, {path: "overwrite"})


def configure(stack: Stack, port: int) -> tuple[Path, Path]:
    stack.compose = [
        *stack.compose[: stack.compose.index("--profile")],
        "--profile",
        "ingestion",
        *(
            flag
            for name in ("", ".ingestion", ".databricks", ".catalog")
            for flag in ("-f", str(ROOT / f"compose.ml{name}.yaml"))
        ),
    ]
    # Give Management an owned loopback port while preserving the profile mounts.
    override = stack.work / "loopback.yaml"
    override.write_text(
        f'services:\n  management:\n    ports: !override ["127.0.0.1:{port}:8000"]\n'
    )
    stack.compose.extend(["-f", str(override)])
    stack.env = {
        key: value
        for key, value in stack.env.items()
        if not key.startswith(("DATABRICKS_", "AWS_"))
    }
    configs = []
    for name, alias, variable, policy, contract in (
        ("databricks", "extraction", "ML_DATABRICKS", "access-policy.json", "databricks-access-v1"),
        ("catalog", "metadata", "ML_CATALOG", "policy.json", "databricks-discovery-v1"),
    ):
        directory = stack.work / name
        credential = stack.work / (name + "-credential")
        credential.write_text(secrets.token_urlsafe(24))
        secret_name = "databricks" if name == "databricks" else "discovery"
        credential_var = "ML_" + secret_name.upper() + "_CLIENT_SECRET_FILE"
        stack.env.update(
            {variable + "_CONFIG_DIR": str(directory), credential_var: str(credential)}
        )
        write(
            directory / "connections.json",
            json.dumps(
                {
                    alias: {
                        "server_hostname": "dbc-synthetic.cloud.databricks.com",
                        "http_path": "/sql/1.0/warehouses/abcd",
                        "client_id": alias + "-synthetic",
                        "client_secret_file": f"/run/secrets/{secret_name}_client_secret",
                    }
                }
            ).encode(),
        )
        write(directory / policy, json.dumps({"contract": contract, "grants": []}).encode())
        configs.append(directory / policy)
    write(configs[0].with_name("sources.json"), b"{}")
    stack.env["ML_DATABRICKS_POLICY_FILE"] = "/app/config/databricks/access-policy.json"
    stack.configure()
    return configs[0], configs[1]


def principal(stack: Stack, port: int, clients: ExitStack):
    base = f"http://127.0.0.1:{port}"
    manager = client(clients, base)
    wait_ready(manager, "/health/ready")
    password = secrets.token_urlsafe(24)
    url = operator_identity_url(env_values((stack.work / ".env.ml").read_text()))
    stack.env["APP_IDENTITY_DATABASE_URL"] = url
    try:
        stack.command(
            "IDENTITY_ENROLLMENT",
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
            stack.project,
            "--username",
            "fixture-admin",
            "--password-stdin",
            "--permission",
            "ml.catalog.read",
            "--permission",
            "ml.source.manage",
            data=password + "\n",
        )
    finally:
        stack.env.pop("APP_IDENTITY_DATABASE_URL")
    api = client(clients, base, login(manager, stack.project, "fixture-admin", password))
    actor = public(api, "GET", "/api/v1/identity/me")
    require(actor["tenant_id"] == stack.project, "WRONG_TENANT")
    return api, safe(actor["user_id"])


def containers(stack: Stack) -> dict[str, str]:
    result = {}
    for role in ("management", "ingestion-worker"):
        container = safe(
            stack.command("OWNED_CONTAINER", "ps", "-q", role).strip(),
            re.compile(r"[a-f0-9]{64}"),
        )
        result[role] = stack.run(
            "START_AND_RESTART_COUNT",
            [
                "docker",
                "inspect",
                "--format",
                "{{.Id}} {{.State.StartedAt}} {{.RestartCount}}",
                container,
            ],
            seconds=10,
        ).strip()
    return result


def check_contents(stack: Stack, role: str, policy: Path, expected: bytes) -> int:
    path = f"/app/config/{policy.parent.name}/{policy.name}"
    raw = stack.command(
        "VISIBLE_POLICY",
        "exec",
        "-T",
        role,
        "python",
        "-c",
        "import hashlib, pathlib, sys; p = pathlib.Path(sys.argv[1]); "
        "print(p.stat().st_ino, hashlib.sha256(p.read_bytes()).hexdigest())",
        path,
    )
    inode, digest = raw.split()
    require(digest == hashlib.sha256(expected).hexdigest(), "CONTAINER_POLICY_DIGEST_MISMATCH")
    return int(inode)


def check_secrets(stack: Stack) -> None:
    for role, own, forbidden in (
        ("management", "discovery", "databricks"),
        ("ingestion-worker", "databricks", "discovery"),
    ):
        stack.command(
            "PRIVATE_MOUNT_SCOPE",
            "exec",
            "-T",
            role,
            "sh",
            "-ec",
            f"test -r /run/secrets/{own}_client_secret && "
            f"test ! -e /run/secrets/{forbidden}_client_secret && "
            "test ! -w /app/config/databricks && "
            + (
                "test ! -w /app/config/catalog"
                if role == "management"
                else "test ! -e /app/config/catalog"
            ),
        )


def exercise(stack: Stack, port: int, source: Path, catalog: Path) -> None:
    with ExitStack() as clients:
        api, actor = principal(stack, port, clients)
        identity = containers(stack)
        check_secrets(stack)
        policies = [json.loads(path.read_bytes()) for path in (source, catalog)]
        grants = (
            {
                "tenant_id": stack.project,
                "manager_ids": [actor],
                "actor_ids": [actor],
                "template": {
                    "connection_ref": "extraction",
                    "table": ["synthetic", "fdc", "trace"],
                    "delta_version": 1,
                    "projection": [{"name": "temperature", "type": "float"}],
                    "predicates": [],
                },
                "table_scope": ["synthetic", "fdc"],
                "limits": ExtractionLimits().to_dict(),
            },
            {
                "tenant_id": stack.project,
                "actor_ids": [actor],
                "connection_ref": "metadata",
                "table_scope": ["synthetic", "fdc"],
                "columns": ["temperature"],
            },
        )
        previous = {}
        for phase in ("initial", "grant", "revoked", "malformed", "restored"):
            allow = phase in {"grant", "restored"}
            for index, path in enumerate((source, catalog)):
                content = (
                    b"{invalid"
                    if phase == "malformed"
                    else json.dumps(
                        {**policies[index], "grants": [grants[index]] if allow else []}
                    ).encode()
                )
                if phase != "initial":
                    write(path, content)
                host_inode = path.stat().st_ino
                require(previous.get(path) != host_inode, "HOST_FILE_NOT_REPLACED")
                previous[path] = host_inode
                roles = ("management", "ingestion-worker") if path == source else ("management",)
                inodes = {role: check_contents(stack, role, path, content) for role in roles}
                print(
                    json.dumps(
                        {
                            "phase": phase,
                            "policy": path.name,
                            "host_inode": host_inode,
                            "container_inodes": inodes,
                            "sha256": hashlib.sha256(content).hexdigest(),
                        }
                    )
                )
            discovery = api.get("/api/v1/catalog/connections")
            extraction = api.get("/api/v1/ingestion/connections")
            if phase == "malformed":
                require(discovery.status_code == 403, "CATALOG_MALFORMED_POLICY_EXPOSED")
                require(extraction.status_code in {403, 500}, "INGESTION_MALFORMED_POLICY_EXPOSED")
            else:
                require(
                    discovery.status_code == extraction.status_code == 200, "CONNECTION_READ_FAILED"
                )
                require(
                    discovery.json()["items"] == (["metadata"] if allow else []),
                    "DISCOVERY_POLICY_RESULT",
                )
                require(
                    extraction.json() == ([{"connection_ref": "extraction"}] if allow else []),
                    "INGESTION_POLICY_RESULT",
                )
            print(
                json.dumps(
                    {
                        "phase": phase,
                        "catalog_http": discovery.status_code,
                        "ingestion_http": extraction.status_code,
                        "grant_visible": allow,
                    }
                )
            )
        require(containers(stack) == identity, "UNEXPECTED_CONTAINER_RESTART")
        print(json.dumps({"unchanged_containers": identity, "status": "PASS"}))


def main() -> None:
    os.umask(0o077)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    work = Path(tempfile.mkdtemp(prefix="ml-mount-regression-")).resolve()
    stack = Stack(work, "ml-mount-regression-" + secrets.token_hex(8), [port, 18011, 18012], {})
    try:
        paths = configure(stack, port)
        stack.command(
            "IMAGE_BUILD", "build", "migrate", "management", "ingestion-worker", seconds=1200
        )
        stack.started = True
        stack.command(
            "BACKEND_START",
            "up",
            "--no-build",
            "-d",
            "--wait",
            "--wait-timeout",
            "180",
            "management",
            "ingestion-worker",
            seconds=210,
        )
        exercise(stack, port, *paths)
    except (Failure, OSError, ValueError, KeyError) as error:
        code = str(error) if isinstance(error, Failure) else type(error).__name__
        raise SystemExit(f"Policy mount regression failed ({code}).") from None
    finally:
        stack.cleanup()


if __name__ == "__main__":
    main()
