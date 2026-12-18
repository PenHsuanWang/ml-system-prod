"""Fail-closed provider-enabled Docker Compose runtime qualification (DIE-PR06-FIX F02).

Generates a real provider-enabled Compose project through the existing
``bootstrap.init_config`` and ``bootstrap.init_providers`` entrypoints without
hand-editing generated Compose or environment files, starts isolated containers,
and verifies:

- Candidate SHA, Git tree ID, observed image config ID, and registry manifest digest.
- Actual Docker container mount metadata (``Type == "bind"``, ``RW is False``)
  for provider roles and zero provider mounts/env keys on unrelated services.
- Non-root UID/GID matching setup identity, symlink-free restricted directories,
  complete config and derived credential inventories, regular-file checks, owner
  and private-mode (``0400``/``0600``) checks, and actual file readability.
- Pinned provider SDK versions (``oracledb==3.4.2``, ``boto3==1.42.42``,
  ``botocore==1.42.42``).
- Distinct positive, unauthorized same-tenant, and cross-tenant Management HTTP
  API authorization checks using real provisioned actor IDs.
- Approved template review, stale-digest rejection, source registration,
  immutable SourceVersion readback, available-sources discovery, and (when
  ``--with-disposable-minio`` is enabled) live TLS-verified MinIO ingestion
  publication vs. explicit ``NOT_VERIFIED`` reporting for unavailable remote endpoints.
- Strict Compose resource cleanup verification (failure fails overall acceptance).
"""

from __future__ import annotations

import argparse
import hashlib
import inspect
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import asdict, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

from bootstrap.init_config import SetupSpec, build_plan, local_defaults
from bootstrap.init_files import PrivateFiles, env_values
from bootstrap.init_providers import load_providers
from bootstrap.provider_configuration import CAPABILITIES, provider_environment
from scripts.create_ml_env import operator_identity_url
from scripts.qualification_provenance import (
    classify_provenance_status,
    execution_environment_info,
    git_candidate_identity,
    inspect_docker_image_provenance,
    parse_registry_manifest_digest,
    validate_candidate_and_image_identity,
    write_private_report,
)
from scripts.verify_init_compose import ROOT, compose_command
from src.infrastructure.ingestion.adapters.oracle import contract as oracle_contract
from src.infrastructure.ingestion.adapters.s3 import contract as s3_contract
from tests.ml.ingestion.multi_source_fixture import exact_enrollment, write_private_json

EXPECTED_SDK_PINS = {
    "oracledb": "3.4.2",
    "boto3": "1.42.42",
    "botocore": "1.42.42",
}

SANITIZED_ENV_PREFIXES = (
    "ML_",
    "MLFLOW_",
    "APP_",
    "COMPOSE_",
    "OTEL_",
    "AWS_",
    "DATABRICKS_",
    "DIE_",
)

PROVIDER_ENV_PREFIXES = (
    "ML_ORACLE_",
    "ML_S3_",
    "ML_CATALOG_ORACLE_",
    "ML_CATALOG_S3_",
)

DEFAULT_MINIO_IMAGE = "minio/minio:latest"
DEFAULT_MC_IMAGE = "minio/mc:latest"

MINIO_SAMPLE_PAYLOAD = (
    b'{"schema_version":"ebm-raw-input-v1","id":1,"signal":"voltage","value":1.25}\n'
    b'{"schema_version":"ebm-raw-input-v1","id":2,"signal":"voltage","value":2.5}\n'
)
MINIO_DISCOVERY_KEYS = (
    "equipment/trace file.parquet",
    "equipment/trace+file.parquet",
    "equipment/trace%2Bfile.parquet",
    "equipment/trace%2Ffile.parquet",
    "equipment/trace%25file.parquet",
    "equipment/測試 資料+.parquet",
    "equipment/trace-e\u0301.parquet",
    "equipment/folder marker/",
    "equipment/folder+marker/",
    "equipment/virtual space/nested.parquet",
    "equipment-other/private.parquet",
    "scope +/trace file.parquet",
)


def _verify_minio_reader(reader, keys):
    """Run from the candidate image using the pinned SDK and discovery principal."""
    from urllib.parse import quote_plus

    from botocore.exceptions import ClientError

    page = reader.list_objects_v2(
        Bucket="fixture-bucket", Prefix="equipment/", Delimiter="/", MaxKeys=25, EncodingType="url"
    )
    expected = {
        quote_plus(key, safe="/")
        for key in keys
        if key.startswith("equipment/") and "/" not in key.removeprefix("equipment/")
    }
    wire_keys = {obj["Key"] for obj in page.get("Contents", [])}
    assert page.get("EncodingType") == "url" and not page["IsTruncated"]
    assert expected == wire_keys, "Disposable MinIO did not return the approved form encoding"
    key = "equipment/trace file.parquet"
    assert quote_plus(key, safe="/") in wire_keys, "Missing exact discovery object positive control"
    negatives = {
        "unrelated_prefix": ("list_objects_v2", {"Prefix": "equipment-other/", "MaxKeys": 1}),
        "discovery_head": ("head_object", {"Key": key}),
        "discovery_get": ("get_object", {"Key": key}),
        "acquisition_sample_head": ("head_object", {"Key": "fixture/sample.ndjson"}),
        "version_listing": ("list_object_versions", {"Prefix": "equipment/", "MaxKeys": 1}),
    }
    evidence = {}
    for label, (operation, params) in negatives.items():
        try:
            result = getattr(reader, operation)(Bucket="fixture-bucket", **params)
        except ClientError as error:
            status = error.response["ResponseMetadata"]["HTTPStatusCode"]
            code = error.response["Error"]["Code"]
            # HEAD has no error body; pinned botocore can only recover the status code.
            allowed = {"AccessDenied", "403"} if operation == "head_object" else {"AccessDenied"}
            assert status == 403 and code in allowed, f"{label}: not an IAM denial"
            evidence[label] = {"status": status, "code": code}
        else:
            if operation == "get_object":
                result["Body"].close()
            raise AssertionError(f"{label}: discovery principal unexpectedly authorized")
    return {"existing_discovery_object_listed": True, "denials": evidence}


MINIO_DISCOVERY_SETUP = (
    inspect.getsource(_verify_minio_reader)
    + "\n"
    + """
import json
import sys
from tempfile import NamedTemporaryFile
import boto3
from botocore.config import Config

fixture = json.load(sys.stdin)
with NamedTemporaryFile() as ca:
    ca.write(fixture["ca"].encode("ascii"))
    ca.flush()

    def client(identity):
        access, secret = fixture[identity]
        return boto3.client(
            "s3", endpoint_url="https://minio-compose-qual:9000", verify=ca.name,
            region_name="us-east-1", aws_access_key_id=access, aws_secret_access_key=secret,
            config=Config(signature_version="s3v4", proxies={},
                          retries={"total_max_attempts": 1},
                          s3={"addressing_style": "path"}),
        )

    with client("provisioner") as provisioner:
        for index, key in enumerate(fixture["keys"], 1):
            provisioner.put_object(Bucket="fixture-bucket", Key=key, Body=b"x" * index)
    with client("reader") as reader:
        print(json.dumps(_verify_minio_reader(reader, fixture["keys"])))
"""
)

INSPECT_CONTAINER_SCRIPT = r"""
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
entries = {}
for provider in ("oracle", "s3"):
    for role in ("acquisition", "discovery"):
        config_name = "enrollment.json" if role == "acquisition" else "connections.json"
        cfg_path = root / provider / role / "config" / config_name
        expected_creds = derive_expected_credentials(cfg_path)
        for kind in ("config", "secrets"):
            target = root / provider / role / kind
            key = f"{provider}/{role}/{kind}"
            if not target.exists():
                entries[key] = {"exists": False}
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
                "writable": os.access(target, os.W_OK),
                "files": files,
            }
            if kind == "secrets":
                entry["derived_required_files"] = expected_creds
            entries[key] = entry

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

print(json.dumps({
    "uid": os.getuid(),
    "gid": os.getgid(),
    "sdks": sdks,
    "source_revision": source_revision,
    "mounts": entries,
}))
"""


def sanitized_env(base: dict[str, str] | None = None) -> dict[str, str]:
    """Return a copy of the environment with inherited ML/Compose/cloud keys stripped.

    :param base: Optional base environment mapping (defaults to ``os.environ``).
    :return: Sanitized environment dictionary.
    """
    source = os.environ if base is None else base
    return {k: v for k, v in source.items() if not k.startswith(SANITIZED_ENV_PREFIXES)}


def _parse_mode(value: object) -> int | None:
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value, 8) if value.startswith("0o") else int(value, 0)
        except ValueError:
            return None
    return None


def validate_compose_isolation(
    management: dict[str, Any],
    worker: dict[str, Any] | None,
    *,
    expected_uid: int,
    expected_gid: int,
    management_docker_mounts: list[dict[str, Any]],
    worker_docker_mounts: list[dict[str, Any]],
    unrelated_containers: dict[str, dict[str, Any]],
    enabled_capabilities: set[str] | None = None,
) -> list[str]:
    """Fail-closed validation of Compose runtime isolation, Docker mounts, and private files.

    :param management: In-container inspection payload from ``management``.
    :param worker: In-container inspection payload from ``ingestion-worker``.
    :param expected_uid: Expected non-root runtime UID.
    :param expected_gid: Expected non-root runtime GID.
    :param management_docker_mounts: Docker ``.Mounts`` metadata list for ``management``.
    :param worker_docker_mounts: Docker ``.Mounts`` metadata list for ``ingestion-worker``.
    :param unrelated_containers: Mapping ``service -> {"mounts": [...], "env_keys": [...]}``.
    :param enabled_capabilities: Set of enabled native provider capabilities.
    :return: List of violation codes (empty when compliant).
    """
    caps = set(CAPABILITIES) if enabled_capabilities is None else set(enabled_capabilities)
    violations: list[str] = []

    if not unrelated_containers:
        violations.append("UNRELATED_SERVICES:MISSING_ISOLATION_OBSERVATION")

    roles = [("management", management, management_docker_mounts)]
    if worker is not None:
        roles.append(("ingestion-worker", worker, worker_docker_mounts))
    elif any(cap.endswith("-acquisition") for cap in caps):
        violations.append("ACQUISITION_WORKER_MISSING")
    for role_name, data, dmounts in roles:
        if data.get("uid") != expected_uid or expected_uid <= 0:
            violations.append(f"{role_name}:UID_MISMATCH")
        if data.get("gid") != expected_gid or expected_gid <= 0:
            violations.append(f"{role_name}:GID_MISMATCH")
        if data.get("sdks") != EXPECTED_SDK_PINS:
            violations.append(f"{role_name}:SDK_PIN_MISMATCH")

        # Validate actual Docker mount metadata for all provider bind mounts.
        mount_by_dest = {str(m.get("Destination", "")): m for m in dmounts if isinstance(m, dict)}
        mounts = data.get("mounts")
        if not isinstance(mounts, dict):
            violations.append(f"{role_name}:MISSING_IN_CONTAINER_MOUNTS")
            continue

        for provider in ("oracle", "s3"):
            acq_on = f"{provider}-acquisition" in caps
            disc_on = f"{provider}-discovery" in caps
            if role_name == "management":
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

            for key, (should_exist, required_files) in expectations.items():
                dest = f"/run/private/config/providers/{key}"
                docker_mount = mount_by_dest.get(dest)
                info = mounts.get(key)
                exists = isinstance(info, dict) and bool(info.get("exists"))

                if should_exist:
                    if docker_mount is None:
                        violations.append(f"{role_name}:{key}:MISSING_DOCKER_MOUNT")
                    else:
                        if docker_mount.get("Type") != "bind":
                            violations.append(f"{role_name}:{key}:NON_BIND_DOCKER_MOUNT")
                        if docker_mount.get("RW") is not False:
                            violations.append(f"{role_name}:{key}:WRITABLE_DOCKER_MOUNT")
                elif docker_mount is not None:
                    violations.append(f"{role_name}:{key}:UNEXPECTED_DOCKER_MOUNT")

                if exists != should_exist:
                    tag = "SECRET_LEAKED" if exists else "MISSING_MOUNT"
                    violations.append(f"{role_name}:{key}:{tag}")
                    continue
                if not should_exist or not isinstance(info, dict):
                    continue

                if info.get("path_has_symlink"):
                    violations.append(f"{role_name}:{key}:SYMLINK_IN_DIRECTORY_PATH")
                dir_mode = _parse_mode(info.get("dir_mode"))
                if dir_mode is None or (dir_mode & 0o077) != 0:
                    violations.append(f"{role_name}:{key}:UNSAFE_DIR_MODE")
                if info.get("dir_uid") is not None and info.get("dir_uid") != expected_uid:
                    violations.append(f"{role_name}:{key}:WRONG_DIR_OWNER")

                entries = info.get("files") or []
                present_names = {entry.get("name") for entry in entries if isinstance(entry, dict)}
                for req in sorted(required_files - present_names):
                    violations.append(f"{role_name}:{key}/{req}:MISSING_REQUIRED_FILE")

                if key.endswith("/secrets"):
                    if not entries:
                        violations.append(f"{role_name}:{key}:EMPTY_REQUIRED_SECRET_DIR")
                    derived = set(info.get("derived_required_files") or [])
                    for req in sorted(derived - present_names):
                        violations.append(f"{role_name}:{key}/{req}:MISSING_DERIVED_CREDENTIAL")

                for entry in entries:
                    fname = entry.get("name", "unknown")
                    if not entry.get("is_regular") or entry.get("is_symlink"):
                        violations.append(f"{role_name}:{key}/{fname}:UNSAFE_FILE")
                    fmode = _parse_mode(entry.get("mode"))
                    if fmode not in {0o400, 0o600}:
                        violations.append(f"{role_name}:{key}/{fname}:UNSAFE_FILE_MODE")
                    if entry.get("uid") != expected_uid:
                        violations.append(f"{role_name}:{key}/{fname}:WRONG_FILE_OWNER")
                    if entry.get("readable") is not True:
                        violations.append(f"{role_name}:{key}/{fname}:UNREADABLE_FILE")

    # Verify unrelated services receive neither provider mounts nor provider env keys.
    for svc_name, svc_info in unrelated_containers.items():
        for mount in svc_info.get("mounts") or []:
            dest = str(mount.get("Destination", ""))
            if "/providers/" in dest:
                violations.append(f"{svc_name}:{dest}:UNRELATED_PROVIDER_MOUNT")
        for env_key in svc_info.get("env_keys") or []:
            if any(str(env_key).startswith(prefix) for prefix in PROVIDER_ENV_PREFIXES):
                violations.append(f"{svc_name}:{env_key}:UNRELATED_PROVIDER_ENV")

    return violations


def _free_loopback_port() -> int:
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
    result = subprocess.run(
        command,
        cwd=cwd,
        env=sanitized_env() if env is None else env,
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


def _setup_disposable_tls_minio(
    workspace: Path,
    network_name: str,
    container_name: str,
    compose_cmd: list[str],
    *,
    minio_image: str,
    mc_image: str,
) -> dict[str, Any]:
    """Start a TLS-verified disposable MinIO container with separate read-only IAM users.

    :param workspace: Disposable root directory.
    :param network_name: Docker network name shared with the Compose project.
    :param container_name: Owned container name for teardown tracking.
    :param compose_cmd: Existing project with the provider-ready Management image.
    :param minio_image: Preloaded MinIO server image reference.
    :param mc_image: Preloaded MinIO Client image reference.
    :return: Dictionary containing endpoint URL, CA path, IAM credentials, and payload digest.
    """
    server_provenance = inspect_docker_image_provenance(minio_image)
    mc_provenance = inspect_docker_image_provenance(mc_image)
    # Use the inspected config IDs so movement of a diagnostic tag cannot change the run.
    server_id = server_provenance["observed_docker_image_id"]
    mc_id = mc_provenance["observed_docker_image_id"]
    mc_version = _run(["docker", "run", "--rm", "--entrypoint", "mc", mc_id, "--version"])
    minio_dir = workspace / "minio"
    certs_dir = minio_dir / "certs"
    (certs_dir / "CAs").mkdir(parents=True)

    _run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=DIE-PR06-FIX Disposable MinIO CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-keyout",
            str(minio_dir / "ca.key"),
            "-out",
            str(minio_dir / "ca.crt"),
        ]
    )
    _run(
        [
            "openssl",
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=minio-compose-qual",
            "-keyout",
            str(certs_dir / "private.key"),
            "-out",
            str(minio_dir / "server.csr"),
        ]
    )
    san = minio_dir / "san.ext"
    san.write_text(
        f"subjectAltName=DNS:minio-compose-qual,DNS:{container_name},IP:127.0.0.1\n"
        "extendedKeyUsage=serverAuth\n",
        encoding="utf-8",
    )
    _run(
        [
            "openssl",
            "x509",
            "-req",
            "-in",
            str(minio_dir / "server.csr"),
            "-CA",
            str(minio_dir / "ca.crt"),
            "-CAkey",
            str(minio_dir / "ca.key"),
            "-CAcreateserial",
            "-out",
            str(certs_dir / "public.crt"),
            "-days",
            "1",
            "-extfile",
            str(san),
        ]
    )
    shutil.copyfile(minio_dir / "ca.crt", certs_dir / "CAs" / "ca.crt")
    os.chmod(minio_dir / "ca.crt", 0o600)

    root_pw = secrets.token_hex(12)
    acq_secret = secrets.token_hex(12)
    disc_secret = secrets.token_hex(12)

    _run(
        [
            "docker",
            "run",
            "-d",
            "--name",
            container_name,
            "--network",
            network_name,
            "--network-alias",
            "minio-compose-qual",
            "-e",
            "MINIO_ROOT_USER=minioadmin",
            "-e",
            f"MINIO_ROOT_PASSWORD={root_pw}",
            "-v",
            f"{certs_dir}:/root/.minio/certs:ro",
            server_id,
            "server",
            "/data",
        ]
    )

    sample = minio_dir / "sample.jsonl"
    sample.write_bytes(MINIO_SAMPLE_PAYLOAD)
    sample_sha = hashlib.sha256(MINIO_SAMPLE_PAYLOAD).hexdigest()

    acq_policy = minio_dir / "acq-policy.json"
    acq_policy.write_text(
        json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Action": ["s3:GetObject"],
                        "Resource": ["arn:aws:s3:::fixture-bucket/fixture/sample.ndjson"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    disc_policy = minio_dir / "disc-policy.json"
    disc_policy.write_text(
        json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Action": ["s3:ListBucket"],
                        "Resource": ["arn:aws:s3:::fixture-bucket"],
                        "Condition": {
                            "StringLike": {"s3:prefix": ["fixture/*", "equipment/*", "scope +/*"]}
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    for _ in range(30):
        probe = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                network_name,
                "-v",
                f"{minio_dir / 'ca.crt'}:/tmp/mc/certs/CAs/ca.crt:ro",
                "--entrypoint",
                "sh",
                mc_id,
                "-c",
                f"mc --config-dir /tmp/mc alias set local "
                f"https://minio-compose-qual:9000 minioadmin {root_pw} >/dev/null 2>&1",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if probe.returncode == 0:
            break
        time.sleep(1)
    else:
        raise RuntimeError("Disposable MinIO did not become ready")

    _run(
        [
            "docker",
            "run",
            "--rm",
            "--network",
            network_name,
            "-v",
            f"{minio_dir / 'ca.crt'}:/tmp/mc/certs/CAs/ca.crt:ro",
            "-v",
            f"{sample}:/tmp/sample.ndjson:ro",
            "-v",
            f"{acq_policy}:/tmp/acq-policy.json:ro",
            "-v",
            f"{disc_policy}:/tmp/disc-policy.json:ro",
            "--entrypoint",
            "sh",
            mc_id,
            "-c",
            "set -eu; "
            f"mc --config-dir /tmp/mc alias set local "
            f"https://minio-compose-qual:9000 minioadmin {root_pw}; "
            "mc --config-dir /tmp/mc mb local/fixture-bucket; "
            "mc --config-dir /tmp/mc cp /tmp/sample.ndjson "
            "local/fixture-bucket/fixture/sample.ndjson; "
            "mc --config-dir /tmp/mc admin policy create local die-acq-ro /tmp/acq-policy.json; "
            "mc --config-dir /tmp/mc admin policy create local die-disc-ro /tmp/disc-policy.json; "
            f"mc --config-dir /tmp/mc admin user add local die-acq-reader {acq_secret}; "
            f"mc --config-dir /tmp/mc admin user add local die-disc-reader {disc_secret}; "
            "mc --config-dir /tmp/mc admin policy attach local die-acq-ro --user die-acq-reader; "
            "mc --config-dir /tmp/mc admin policy attach local die-disc-ro --user die-disc-reader",
        ]
    )

    iam_evidence = json.loads(
        _run(
            [*compose_cmd, "exec", "-T", "management", "python", "-c", MINIO_DISCOVERY_SETUP],
            data=json.dumps(
                {
                    "ca": (minio_dir / "ca.crt").read_text(encoding="ascii"),
                    "provisioner": ["minioadmin", root_pw],
                    "reader": ["die-disc-reader", disc_secret],
                    "keys": MINIO_DISCOVERY_KEYS,
                }
            ),
        ).stdout
    )
    minio_image_id = _run(["docker", "inspect", "-f", "{{.Image}}", container_name]).stdout.strip()
    if minio_image_id != server_id:
        raise RuntimeError("Disposable MinIO server image differs from preflight")
    version = _run(["docker", "exec", container_name, "minio", "--version"]).stdout.splitlines()[0]
    return {
        "endpoint_url": "https://minio-compose-qual:9000",
        "ca_file": minio_dir / "ca.crt",
        "acq_id": "die-acq-reader",
        "acq_secret": acq_secret,
        "disc_id": "die-disc-reader",
        "disc_secret": disc_secret,
        "payload_sha256": sample_sha,
        "discovery_evidence": {
            "server_version": version,
            "image_provenance": server_provenance,
            "mc_image_provenance": mc_provenance,
            "mc_version": mc_version.stdout.splitlines()[0],
            "distinct_fixture_principals": True,
            "iam_enforcement": iam_evidence,
            "response_key_encoding": "form_urlencoded",
            "addressing_style": "path",
            "tls_ca_sha256": hashlib.sha256((minio_dir / "ca.crt").read_bytes()).hexdigest(),
            "wire_form_encoding_verified": True,
            "list_only_principal_verified": True,
        },
    }


def _build_provider_inputs_for_actors(
    inputs_dir: Path,
    *,
    tenant_id: str,
    manager_id: str,
    actor_id: str,
    minio_info: dict[str, Any] | None,
    catalog_reader_id: str | None = None,
) -> tuple[Path, dict[str, str]]:
    """Build private synthetic provider enrollment inputs bound to real provisioned actor IDs.

    :param inputs_dir: Private directory for synthetic enrollment input files.
    :param tenant_id: Tenant ID.
    :param manager_id: Real provisioned Source Manager ``user_id``.
    :param actor_id: Real provisioned Ingestion Actor ``user_id``.
    :param minio_info: Optional disposable TLS MinIO configuration for live S3 acquisition.
    :param catalog_reader_id: Additional actor with the same discovery scope.
    :return: Tuple of ``(manifest_path, expected_template_digests)``.
    """
    inputs_dir.mkdir(mode=0o700, exist_ok=True)

    def cred(name: str, value: bytes) -> Path:
        p = inputs_dir / name
        p.touch(mode=0o600)
        p.write_bytes(value)
        os.chmod(p, 0o600)
        return p

    ora_db = oracle_contract.ConnectionConfig(
        "reader",
        "sandbox.example.test",
        2484,
        "APP",
        "READER",
        cred("oracle-password", b"fixture-oracle-password"),
    )
    ora_tpl = oracle_contract.Template(
        "measurements",
        ora_db.reference,
        "APP",
        "MEASUREMENTS",
        (oracle_contract.Column("ID", "id", "integer"),),
        ("ID",),
        12345,
    )

    if minio_info is not None:
        ca_copy = cred("minio-ca.pem", Path(minio_info["ca_file"]).read_bytes())
        s3_obj = s3_contract.ConnectionConfig(
            "reader",
            minio_info["endpoint_url"],
            "us-east-1",
            "path",
            minio_info["acq_id"],
            cred("s3-id", minio_info["acq_id"].encode()),
            cred("s3-secret", minio_info["acq_secret"].encode()),
            ca_file=ca_copy,
        )
        s3_disc = replace(
            s3_obj,
            principal=minio_info["disc_id"],
            access_key_id_file=cred("s3-discovery-id", minio_info["disc_id"].encode()),
            secret_access_key_file=cred("s3-discovery-secret", minio_info["disc_secret"].encode()),
        )
        s3_expected_sha = minio_info["payload_sha256"]
    else:
        s3_obj = s3_contract.ConnectionConfig(
            "reader",
            "https://sandbox.example.test",
            "us-east-1",
            "path",
            "reader",
            cred("s3-id", b"fixture-s3-id"),
            cred("s3-secret", b"fixture-s3-secret"),
        )
        s3_disc = replace(
            s3_obj,
            principal="browser",
            access_key_id_file=cred("s3-discovery-id", b"fixture-s3-disc-id"),
            secret_access_key_file=cred("s3-discovery-secret", b"fixture-s3-disc-secret"),
        )
        s3_expected_sha = hashlib.sha256(MINIO_SAMPLE_PAYLOAD).hexdigest()

    s3_tpl = s3_contract.Template(
        "measurements",
        s3_obj.reference,
        "fixture-bucket",
        "fixture/sample.ndjson",
        "content",
        expected_sha256=s3_expected_sha,
    )

    selection: dict[str, dict[str, str]] = {}
    expected_digests: dict[str, str] = {}
    for name, adapter, conn, tpl, disc_conn, scope in (
        (
            "oracle",
            "oracle-sql",
            ora_db,
            ora_tpl,
            replace(
                ora_db,
                username="BROWSER",
                password_file=cred("oracle-discovery-password", b"fixture-ora-disc-pw"),
            ),
            {"owner": "APP", "table": "MEASUREMENTS", "columns": ["ID"]},
        ),
        (
            "s3",
            "s3-object",
            s3_obj,
            s3_tpl,
            s3_disc,
            {"bucket": "fixture-bucket", "prefix": "fixture/", "operations": ["list"]},
        ),
    ):
        cfg, grant = exact_enrollment(
            inputs_dir, adapter, conn, tpl, tenant_id, manager_id, actor_id
        )
        expected_digests[adapter] = grant["template_digest"]
        selection[f"{name}-acquisition"] = {
            "configuration": str(cfg.enrollment_file),
            "policy": str(cfg.policy_file),
        }
        disc_meta = inputs_dir / f"{name}-discovery-connections.json"
        disc_pol = inputs_dir / f"{name}-discovery-policy.json"
        fields = asdict(disc_conn)
        fields.pop("reference")
        scopes = [scope]
        if name == "s3" and minio_info is not None:
            fields["response_key_encoding"] = "form_urlencoded"
            scopes.extend(dict(scope, prefix=prefix) for prefix in ("equipment/", "scope +/"))
        write_private_json(
            disc_meta,
            {
                "contract": f"{name}-discovery-connections-v1",
                "connections": {disc_conn.reference: fields},
            },
        )
        write_private_json(
            disc_pol,
            {
                "contract": f"{name}-discovery-v1",
                "grants": [
                    {
                        "tenant_id": tenant_id,
                        "actor_ids": [manager_id]
                        + ([catalog_reader_id] if catalog_reader_id else []),
                        "connection_ref": disc_conn.reference,
                        "scope": approved_scope,
                    }
                    for approved_scope in scopes
                ],
            },
        )
        selection[f"{name}-discovery"] = {
            "configuration": str(disc_meta),
            "policy": str(disc_pol),
        }

    manifest = inputs_dir / "providers.json"
    write_private_json(manifest, selection)
    return manifest, expected_digests


def _init_project_skeleton(
    workspace: Path, image: str, port: int, postgres_image: str
) -> tuple[Path, Path]:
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
    for sub in ("datasets", "executions", "raw-snapshots"):
        (project / "var" / sub).mkdir(parents=True, exist_ok=True)

    override = workspace / "runtime-override.yaml"
    _write_runtime_override(override, image, port, postgres_image)
    return project, override


def _write_runtime_override(
    override: Path,
    image: str,
    port: int,
    postgres_image: str,
    *,
    discovery_only: bool = False,
) -> None:
    lines = [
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
    ]
    if discovery_only:
        # The initializer selects the official discovery overlays. Make its default-off
        # ingestion setting explicit in the owned harness, with no worker service override.
        lines.extend(["    environment:", '      ML_INGESTION_ENABLED: "false"'])
    else:
        lines.extend(
            [
                "  ingestion-worker:",
                f"    image: {image}",
                "    build: !reset null",
                f'    user: "{os.geteuid()}:{os.getegid()}"',
            ]
        )
    override.write_text("\n".join([*lines, ""]), encoding="utf-8")


def _apply_initializer_plan(
    project: Path,
    manifest: Path | None,
) -> tuple[list[str], list[str]]:
    private = project / ".local/ml-system"
    files = PrivateFiles(project)
    env_path = project / ".env.ml"
    existing_env = env_values(env_path.read_text(encoding="utf-8")) if env_path.is_file() else {}
    spec = SetupSpec(project, private, "compose", local_defaults(existing_env))
    if manifest is not None:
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
    return list(plan.env_files), list(plan.compose_files)


def _compose_cmd(
    project: Path,
    project_name: str,
    env_files: list[str],
    compose_files: list[str],
    override: Path,
    *,
    include_ingestion: bool,
) -> list[str]:
    cmd = [
        *compose_command(),
        "--project-directory",
        str(project),
        "--project-name",
        project_name,
    ]
    if include_ingestion:
        cmd.extend(["--profile", "ingestion"])
    for env_file in env_files:
        cmd.extend(["--env-file", str(project / env_file)])
    for name in compose_files:
        cmd.extend(["-f", str(project / name)])
    cmd.extend(["-f", str(override)])
    return cmd


def _wait_ready(client: httpx.Client, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            resp = client.get("/health/ready")
            if resp.status_code == 200 and resp.json().get("ready") is True:
                return
        except (httpx.TransportError, ValueError):
            pass
        time.sleep(0.5)
    raise RuntimeError("Management did not become ready within deadline")


def _provision_real_identities(
    compose_cmd: list[str],
    project: Path,
    port: int,
) -> dict[str, dict[str, str]]:
    """Provision distinct real identities and inspect their effective Identity grants."""
    env_map = env_values((project / ".env.ml").read_text(encoding="utf-8"))
    op_env = {**sanitized_env(), "APP_IDENTITY_DATABASE_URL": operator_identity_url(env_map)}

    identities: dict[str, dict[str, str]] = {}
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=10.0) as client:
        _wait_ready(client)
        for tenant, users in (
            (
                "tenant",
                (
                    ("manager", ["ml.catalog.read", "ml.source.manage"]),
                    ("catalog_reader", ["ml.catalog.read"]),
                    ("data_scientist", ["ml.ingest", "ml.ingestion.read"]),
                    ("unauthorized_user", ["ml.catalog.read", "ml.source.manage", "ml.ingest"]),
                ),
            ),
            (
                "other-tenant",
                (("other_tenant_user", ["ml.catalog.read", "ml.source.manage", "ml.ingest"]),),
            ),
        ):
            admin_pw = secrets.token_urlsafe(20)
            all_perms = sorted({p for _, perms in users for p in perms})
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
                    tenant,
                    "--username",
                    "qual-admin",
                    "--password-stdin",
                    *(arg for p in all_perms for arg in ("--permission", p)),
                ],
                env=op_env,
                data=admin_pw + "\n",
            )
            admin_login = client.post(
                "/api/v1/identity/login",
                json={"tenant_id": tenant, "username": "qual-admin", "password": admin_pw},
            )
            assert admin_login.status_code == 200
            admin_headers = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}

            for username, perms in users:
                user_pw = secrets.token_urlsafe(20)
                reg = client.post(
                    "/api/v1/identity/register",
                    headers=admin_headers,
                    json={"username": username, "password": user_pw, "permissions": perms},
                )
                assert reg.status_code == 201, f"Register {username} failed: {reg.status_code}"
                login_resp = client.post(
                    "/api/v1/identity/login",
                    json={"tenant_id": tenant, "username": username, "password": user_pw},
                )
                assert login_resp.status_code == 200
                token = login_resp.json()["access_token"]
                me = client.get("/api/v1/identity/me", headers={"Authorization": f"Bearer {token}"})
                assert me.status_code == 200 and set(me.json()["permissions"]) == set(perms)
                assert me.json()["tenant_id"] == tenant
                identities[username] = {
                    "tenant_id": tenant,
                    "user_id": me.json()["user_id"],
                    "password": user_pw,
                }
    return identities


def _inspect_docker_container(compose_cmd: list[str], service: str) -> dict[str, Any]:
    cid = _run([*compose_cmd, "ps", "-q", service]).stdout.strip()
    if not cid:
        raise RuntimeError(f"Container for service '{service}' not found")
    info = json.loads(_run(["docker", "inspect", cid]).stdout)[0]
    env_values_raw = (info.get("Config") or {}).get("Env") or []
    env_keys = [
        item.split("=", 1)[0] for item in env_values_raw if isinstance(item, str) and "=" in item
    ]
    return {
        "container_id": cid,
        "image_id": info.get("Image"),
        "mounts": info.get("Mounts") or [],
        "env_keys": sorted(env_keys),
        "ingestion_explicitly_disabled": "ML_INGESTION_ENABLED=false" in env_values_raw,
    }


def _verify_minio_discovery(
    client: httpx.Client,
    headers: dict[str, str],
    peer_headers: dict[str, str],
) -> dict[str, Any]:
    root = "/api/v1/catalog/native/s3/reader"

    def get(path: str, *, actor: dict[str, str] = headers, **params: str | int) -> Any:
        response = client.get(
            f"{root}/{path}", headers=actor, params={"bucket": "fixture-bucket", **params}
        )
        assert response.status_code == 200, f"MinIO discovery {path} HTTP {response.status_code}"
        return response.json()

    sizes = {key: index for index, key in enumerate(MINIO_DISCOVERY_KEYS, 1)}
    files = {
        key
        for key in sizes
        if key.startswith("equipment/") and "/" not in key.removeprefix("equipment/")
    }
    prefixes = {
        "equipment/folder marker/",
        "equipment/folder+marker/",
        "equipment/virtual space/",
    }
    browse = get("objects", prefix="equipment/", limit=2)
    items = {}
    observed_prefixes = set()
    browse_cursor = browse["next_cursor"]
    assert browse_cursor is not None, "MinIO fixture did not exercise pagination"
    for _ in range(len(files) + len(prefixes)):
        for item in browse["objects"]:
            assert item["key"] not in items, "MinIO browse returned a duplicate identity"
            items[item["key"]] = item
        observed_prefixes.update(browse["prefixes"])
        if browse["next_cursor"] is None:
            break
        browse = get("objects", prefix="equipment/", limit=2, cursor=browse["next_cursor"])
    else:
        raise RuntimeError("MinIO browse did not terminate within the fixture bound")
    assert set(items) == files and observed_prefixes == prefixes

    nested = get("objects", prefix="scope +/")["objects"]
    assert [item["key"] for item in nested] == ["scope +/trace file.parquet"]
    for item in [*items.values(), *nested]:
        key = item["key"]
        assert item["size"] == sizes[key]
        lookup = get("object", key=key)
        assert lookup["status"] == "found" and lookup["item"] == item
        prefix, _, name = key.rpartition("/")
        search = get("objects/search", prefix=prefix + "/", name_prefix=name)
        assert search["objects"] == [item] and not search["has_more"]

    search_query = {"prefix": "equipment/", "name_prefix": "trace", "limit": 1}
    browse_query = {"prefix": "equipment/", "limit": 2}
    search = get("objects/search", **search_query)
    search_cursor = search["next_cursor"]
    assert search_cursor is not None
    contexts = (
        ("browse_to_search", "objects/search", search_query, browse_cursor, headers),
        ("search_to_browse", "objects", browse_query, search_cursor, headers),
        (
            "search_prefix",
            "objects/search",
            search_query | {"name_prefix": "trace+"},
            search_cursor,
            headers,
        ),
        ("search_limit", "objects/search", search_query | {"limit": 2}, search_cursor, headers),
        ("browse_limit", "objects", browse_query | {"limit": 1}, browse_cursor, headers),
        (
            "browse_directory",
            "objects",
            browse_query | {"prefix": "scope +/"},
            browse_cursor,
            headers,
        ),
        (
            "search_directory",
            "objects/search",
            search_query | {"prefix": "scope +/"},
            search_cursor,
            headers,
        ),
        ("search_actor", "objects/search", search_query, search_cursor, peer_headers),
    )
    assert headers != peer_headers
    rejected = {}
    for label, route, query, cursor, actor in contexts:
        # First-page positive control isolates context binding from access denial.
        assert isinstance(get(route, actor=actor, **query)["objects"], list)
        response = client.get(
            f"{root}/{route}",
            headers=actor,
            params={"bucket": "fixture-bucket", **query, "cursor": cursor},
        )
        assert response.status_code == 422 and response.json().get("code") == "SCHEMA_MISMATCH", (
            label
        )
        rejected[label] = {"status": 422, "code": "SCHEMA_MISMATCH"}
    assert get("objects", **browse_query)["objects"]
    assert get("objects", **browse_query, cursor=browse_cursor)["objects"]
    assert get("objects/search", **search_query)["objects"] == search["objects"]
    seen = set()
    for _ in range(len(files)):
        for item in search["objects"]:
            assert item["key"] not in seen and item == items[item["key"]]
            seen.add(item["key"])
        if not search["has_more"]:
            assert search["next_cursor"] is None
            break
        assert search["next_cursor"] is not None
        search = get(
            "objects/search",
            prefix="equipment/",
            name_prefix="trace",
            limit=1,
            cursor=search["next_cursor"],
        )
    else:
        raise RuntimeError("MinIO search did not terminate within the fixture bound")
    assert seen == {key for key in files if key.startswith("equipment/trace")}

    for marker in ("equipment/folder marker/", "equipment/folder+marker/"):
        evidence = get("object", key=marker)
        assert evidence["status"] == "found"
        assert evidence["item"]["key"] == marker and evidence["item"]["size"] == sizes[marker]
        assert get("objects", prefix=marker)["objects"] == [evidence["item"]]
    virtual = get("object", key="equipment/virtual space/")
    assert virtual["status"] in {"not_visible", "inconclusive"} and virtual["item"] is None
    denied = client.get(
        f"{root}/object",
        headers=headers,
        params={"bucket": "fixture-bucket", "key": "equipment-other/private.parquet"},
    )
    assert denied.status_code == 403
    return {
        "status": "PASSED_DISPOSABLE_TLS_MINIO",
        "verified_object_identities": len(files) + len(nested),
        "pagination_verified": True,
        "browse_cursor_rejected_by_search": True,
        "cursor_context_denials": rejected,
        "fresh_and_continued_reads_after_denial": True,
        "folder_markers_and_virtual_prefixes_verified": True,
        "authorized_encoded_prefix_and_sibling_denial_verified": True,
    }


def _actor_headers(
    client: httpx.Client,
    identities: dict[str, dict[str, str]],
    username: str,
) -> dict[str, str]:
    info = identities[username]
    response = client.post(
        "/api/v1/identity/login",
        json={"tenant_id": info["tenant_id"], "username": username, "password": info["password"]},
    )
    assert response.status_code == 200, f"Fixture login failed: HTTP {response.status_code}"
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


def _verify_management_apis(
    port: int,
    identities: dict[str, dict[str, str]],
    expected_digests: dict[str, str],
    *,
    live_minio_sha: str | None,
) -> dict[str, Any]:
    """Execute distinct positive, unauthorized, cross-tenant, registration, and ingestion checks."""
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=15.0) as client:
        _wait_ready(client)

        mgr_h = _actor_headers(client, identities, "manager")
        ds_h = _actor_headers(client, identities, "data_scientist")
        unauth_h = _actor_headers(client, identities, "unauthorized_user")
        other_h = _actor_headers(client, identities, "other_tenant_user")

        # 1. Provider capability advertisement.
        caps_resp = client.get("/api/v1/catalog/native/providers", headers=mgr_h)
        assert caps_resp.status_code == 200
        native_caps = caps_resp.json()
        assert native_caps == {"databricks": False, "oracle": True, "s3": True}

        # 2. Positive authorized manager: exact connections & exact template digests.
        for adapter_type in ("oracle-sql", "s3-object"):
            conns = client.get(
                "/api/v1/ingestion/connections",
                params={"adapter_type": adapter_type},
                headers=mgr_h,
            )
            assert conns.status_code == 200
            assert conns.json() == [{"connection_ref": "reader"}]

            tpls = client.get(
                "/api/v1/ingestion/templates",
                params={"adapter_type": adapter_type, "connection_ref": "reader"},
                headers=mgr_h,
            )
            assert tpls.status_code == 200
            items = tpls.json()
            assert len(items) == 1
            assert items[0]["template_ref"] == "measurements"
            assert items[0]["template_digest"] == expected_digests[adapter_type]

        # 3. Negative unauthorized same-tenant & cross-tenant authorization separation.
        for label, hdrs in (("unauthorized_same_tenant", unauth_h), ("other_tenant", other_h)):
            denied_conns = client.get(
                "/api/v1/ingestion/connections",
                params={"adapter_type": "oracle-sql"},
                headers=hdrs,
            )
            assert denied_conns.status_code == 200 and denied_conns.json() == [], (
                f"{label} saw unauthorized connections: {denied_conns.text}"
            )
            denied_tpls = client.get(
                "/api/v1/ingestion/templates",
                params={"adapter_type": "oracle-sql", "connection_ref": "reader"},
                headers=hdrs,
            )
            assert (
                denied_tpls.status_code == 200
                and denied_tpls.json() == []
                or (denied_tpls.status_code == 403)
            ), f"{label} unexpectedly authorized templates: {denied_tpls.status_code}"
            denied_reg = client.post(
                "/api/v1/ingestion/sources",
                headers=hdrs,
                json={
                    "source_id": f"denied-{label}",
                    "version": "v1",
                    "adapter_type": "oracle-sql",
                    "connection_ref": "reader",
                    "template_ref": "measurements",
                    "expected_template_digest": expected_digests["oracle-sql"],
                    "allowed_actor_ids": [identities["data_scientist"]["user_id"]],
                },
            )
            assert denied_reg.status_code == 403, f"{label} registration not denied"

        # 4. Stale template digest rejection.
        stale_reg = client.post(
            "/api/v1/ingestion/sources",
            headers=mgr_h,
            json={
                "source_id": "stale-oracle",
                "version": "v1",
                "adapter_type": "oracle-sql",
                "connection_ref": "reader",
                "template_ref": "measurements",
                "expected_template_digest": "0" * 64,
                "allowed_actor_ids": [identities["data_scientist"]["user_id"]],
            },
        )
        assert stale_reg.status_code in {400, 409}

        # 5. Source registration & immutable SourceVersion readback for Oracle & S3.
        registered_sources: dict[str, dict[str, Any]] = {}
        for source_id, adapter_type in (("oracle-qual", "oracle-sql"), ("s3-qual", "s3-object")):
            reg_resp = client.post(
                "/api/v1/ingestion/sources",
                headers=mgr_h,
                json={
                    "source_id": source_id,
                    "version": "v1",
                    "adapter_type": adapter_type,
                    "connection_ref": "reader",
                    "template_ref": "measurements",
                    "expected_template_digest": expected_digests[adapter_type],
                    "allowed_actor_ids": [identities["data_scientist"]["user_id"]],
                },
            )
            assert reg_resp.status_code == 201, f"Register {source_id} failed: {reg_resp.text}"
            readback = client.get(
                f"/api/v1/ingestion/sources/{source_id}/versions/v1", headers=mgr_h
            )
            assert readback.status_code == 200
            rb = readback.json()
            assert rb["source_id"] == source_id and rb["adapter_type"] == adapter_type
            registered_sources[source_id] = {
                "adapter_type": adapter_type,
                "version": rb["version"],
                "configuration_digest": rb["configuration_digest"],
            }

        # 6. Available sources visibility (positive data_scientist vs cross-tenant isolation).
        avail_ds = client.get("/api/v1/ingestion/available-sources", headers=ds_h)
        assert avail_ds.status_code == 200
        ds_ids = {item["source_id"] for item in avail_ds.json()["items"]}
        assert {"oracle-qual", "s3-qual"} <= ds_ids

        avail_other = client.get("/api/v1/ingestion/available-sources", headers=other_h)
        assert avail_other.status_code == 200
        assert avail_other.json()["items"] == []

        # 7. Ingestion admission vs. publication (never fire uncontrolled remote jobs).
        s3_stage: dict[str, Any]
        if live_minio_sha is not None:
            submit = client.post(
                "/api/v1/ingestion/jobs",
                headers={**ds_h, "Idempotency-Key": f"compose-s3-{secrets.token_hex(4)}"},
                json={"source_id": "s3-qual", "source_version": "v1"},
            )
            assert submit.status_code == 202, submit.text
            job_id = submit.json()["job_id"]
            deadline = time.monotonic() + 45.0
            final_state = "UNKNOWN"
            while time.monotonic() < deadline:
                st = client.get(f"/api/v1/ingestion/jobs/{job_id}", headers=ds_h)
                assert st.status_code == 200
                final_state = st.json()["state"]
                if final_state == "PUBLISHED":
                    break
                if final_state in {"FAILED", "CANCELLED"}:
                    raise RuntimeError(f"S3 MinIO ingestion job terminated: {final_state}")
                time.sleep(0.5)
            assert final_state == "PUBLISHED", f"S3 job did not publish: {final_state}"
            res = client.get(f"/api/v1/ingestion/jobs/{job_id}/result", headers=ds_h)
            assert res.status_code == 200
            snap = res.json()
            assert snap["content_digest"] == live_minio_sha
            s3_stage = {
                "admission_status": "PASSED",
                "publication_status": "PASSED_DISPOSABLE_TLS_MINIO",
                "job_id": job_id,
                "snapshot_id": snap["snapshot_id"],
                "manifest_digest": snap["manifest_digest"],
                "content_digest": snap["content_digest"],
                "source_revision": snap["source_revision"],
            }
        else:
            s3_stage = {
                "admission_status": "NOT_EXECUTED_SYNTHETIC_ENDPOINT",
                "publication_status": "NOT_VERIFIED_SYNTHETIC_ENDPOINT",
            }

        oracle_stage = {
            "admission_status": "NOT_EXECUTED_SYNTHETIC_ENDPOINT",
            "publication_status": "NOT_VERIFIED_NO_LIVE_ORACLE",
        }
        discovery = (
            _verify_minio_discovery(
                client, mgr_h, _actor_headers(client, identities, "catalog_reader")
            )
            if live_minio_sha is not None
            else {"status": "NOT_EXECUTED_SYNTHETIC_ENDPOINT"}
        )

        return {
            "health_ready": True,
            "native_providers": native_caps,
            "authorized_manager_verified": True,
            "unauthorized_same_tenant_rejected": True,
            "cross_tenant_rejected": True,
            "stale_template_digest_rejected": True,
            "registered_sources": registered_sources,
            "available_sources_verified": True,
            "s3_ingestion": s3_stage,
            "s3_discovery": discovery,
            "oracle_ingestion": oracle_stage,
        }


_DISCOVERY_CAPS = {"oracle-discovery", "s3-discovery"}
_DISCOVERY_MOUNTS = {
    f"/run/private/config/providers/{provider}/discovery/{kind}"
    for provider in ("oracle", "s3")
    for kind in ("config", "secrets")
}
_BUSINESS_WITNESS = """
import json, os
from sqlalchemy import create_engine, text
tables = (
    "ingestion_source_definitions", "ingestion_jobs", "raw_snapshots", "dataset_versions",
    "dataset_build_jobs", "training_jobs", "model_version_bindings", "deployments",
    "endpoint_routes", "outbox_events", "evaluation_results", "promotion_approvals",
)
engine = create_engine(os.environ["ML_DATABASE_URL"])
with engine.begin() as conn:
    conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
    evidence = {}
    for table in tables:
        statement = text(
            "SELECT count(*), md5(coalesce(string_agg(digest, '' ORDER BY digest), '')) "
            "FROM (SELECT md5(row_to_json(t)::text) AS digest "
            f"FROM public.{table} AS t) AS observed_rows"
        )
        evidence[table] = list(conn.execute(statement).one())
    print(json.dumps(evidence))
engine.dispose()
"""


def _catalog_only_profile(
    project: Path,
    manifest: Path,
    project_name: str,
    image: str,
    port: int,
    postgres_image: str,
) -> list[str]:
    selected = json.loads(manifest.read_text(encoding="utf-8"))
    discovery = manifest.with_name("catalog-only-providers.json")
    write_private_json(discovery, {cap: selected[cap] for cap in sorted(_DISCOVERY_CAPS)})
    env_files, compose_files = _apply_initializer_plan(project, discovery)
    assert "compose.ml.ingestion.yaml" not in compose_files
    override = project.parent / "catalog-only-override.yaml"
    _write_runtime_override(override, image, port, postgres_image, discovery_only=True)
    return _compose_cmd(
        project, project_name, env_files, compose_files, override, include_ingestion=False
    )


def _verify_catalog_only_topology(
    config: dict[str, Any],
    running: set[str],
    management: dict[str, Any],
    *,
    expected_image_id: str,
    former_management: str,
) -> None:
    services = config["services"]
    assert "ingestion-worker" not in services and "ingestion-worker" not in running
    assert running == {"postgres", "management"}
    service = services["management"]
    environment = service["environment"]
    assert environment["ML_INGESTION_ENABLED"] == "false"
    assert all(
        environment[f"ML_CATALOG_{provider}_ENABLED"] == "true" for provider in ("ORACLE", "S3")
    )
    targets = {mount["target"] for mount in service["volumes"] if "target" in mount}
    providers = {target for target in targets if "/providers/" in target}
    assert providers == _DISCOVERY_MOUNTS
    acquisition_keys = {
        key
        for cap in CAPABILITIES
        if cap.endswith("-acquisition")
        for key in provider_environment(cap)
    }
    assert not acquisition_keys.intersection(environment)
    assert not acquisition_keys.intersection(management["env_keys"])
    assert management["ingestion_explicitly_disabled"] is True
    assert management["image_id"] == expected_image_id
    assert management["container_id"] != former_management


class UnexpectedCatalogWrite(AssertionError):
    """A disposable Catalog-only probe returned a successful business write response."""


def _verify_catalog_only_apis(
    client: httpx.Client,
    *,
    identities: dict[str, dict[str, str]],
    live_minio: bool,
    read_business_state: Callable[[], dict[str, Any]],
) -> dict[str, Any]:
    _wait_ready(client)
    actor = _actor_headers(client, identities, "catalog_reader")
    peer = _actor_headers(client, identities, "manager")
    unprivileged = _actor_headers(client, identities, "data_scientist")
    me = client.get("/api/v1/identity/me", headers=actor)
    assert me.status_code == 200 and me.json()["permissions"] == ["ml.catalog.read"]
    assert me.json()["user_id"] == identities["catalog_reader"]["user_id"]
    assert me.json()["tenant_id"] == identities["catalog_reader"]["tenant_id"]

    ledger: list[dict[str, Any]] = []

    def record(response: httpx.Response) -> None:
        ledger.append(
            {
                "method": response.request.method,
                "path": response.request.url.path,
                "status": response.status_code,
            }
        )

    before = read_business_state()
    client.event_hooks["response"].append(record)
    try:
        caps = client.get("/api/v1/platform/capabilities", headers=actor)
        assert caps.status_code == 200
        assert {entry["id"] for entry in caps.json()["items"]} == {"catalog"}
        providers = "/api/v1/catalog/native/providers"
        enabled = client.get(providers, headers=actor)
        assert enabled.status_code == 200 and enabled.json() == {
            "databricks": False,
            "oracle": True,
            "s3": True,
        }
        assert client.get(providers).status_code == 401
        assert client.get(providers, headers=unprivileged).status_code == 403
        for provider in ("oracle", "s3"):
            listing = client.get(f"/api/v1/catalog/native/{provider}/connections", headers=actor)
            assert listing.status_code == 200 and listing.json() == ["reader"]
        root = "/api/v1/catalog/native/s3/reader"
        buckets = client.get(f"{root}/buckets", headers=actor)
        assert buckets.status_code == 200 and buckets.json() == ["fixture-bucket"]
        prefixes = client.get(
            f"{root}/prefixes", headers=actor, params={"bucket": "fixture-bucket"}
        )
        assert prefixes.status_code == 200
        assert set(prefixes.json()) == (
            {"fixture/", "equipment/", "scope +/"} if live_minio else {"fixture/"}
        )
        denied = client.get(
            f"{root}/object",
            headers=actor,
            params={
                "bucket": "fixture-bucket",
                "key": "equipment-other/private.parquet",
            },
        )
        assert denied.status_code == 403 and denied.json()["code"] == "FORBIDDEN"
        for endpoint in ("sources", "jobs"):
            path = f"/api/v1/ingestion/{endpoint}"
            assert client.get(path, headers=actor).status_code == 404
            # Empty body cannot register or submit a valid resource even if the route regresses.
            probe = client.post(path, headers=actor, json={})
            if probe.is_success:
                raise UnexpectedCatalogWrite(
                    "Catalog-only acquisition probe unexpectedly succeeded"
                )
            assert probe.status_code == 404
        discovery = (
            _verify_minio_discovery(client, actor, peer)
            if live_minio
            else {"status": "NOT_EXECUTED_SYNTHETIC_ENDPOINT"}
        )
    finally:
        client.event_hooks["response"].remove(record)
        after = read_business_state()
    assert before and before == after
    for event in ledger:
        if event["method"] != "GET":
            assert event["method"] == "POST" and event["status"] == 404
            assert event["path"] in {"/api/v1/ingestion/sources", "/api/v1/ingestion/jobs"}
    return {
        "permissions": ["ml.catalog.read"],
        "discovery": discovery,
        "oracle_external_metadata": "NOT_EXECUTED_SYNTHETIC_ENDPOINT",
        "business_records_unchanged": sorted(before),
        "observation": "read-only PostgreSQL row counts and row digests before and after",
        "queue_activity": "NOT_OBSERVED",
        "requests": ledger,
    }


def _business_state(compose_cmd: list[str]) -> dict[str, Any]:
    return json.loads(
        _run(
            [*compose_cmd, "exec", "-T", "management", "python", "-c", _BUSINESS_WITNESS],
        ).stdout
    )


def _collect_container_stats(compose_cmd: list[str]) -> dict[str, dict[str, str]]:
    stats: dict[str, dict[str, str]] = {}
    for service in ("postgres", "management", "ingestion-worker"):
        cid = _run([*compose_cmd, "ps", "-q", service]).stdout.strip()
        if not cid:
            continue
        line = _run(
            ["docker", "stats", "--no-stream", "--format", "{{.CPUPerc}}|{{.MemUsage}}", cid]
        ).stdout.strip()
        cpu, mem = (line.split("|", 1) + [""])[:2]
        stats[service] = {"cpu_percent": cpu, "mem_usage": mem}
    return stats


def _cleanup_command(command: list[str], timeout: int) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            command,
            env=sanitized_env(),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def _verify_project_cleanup(
    project_name: str, extra_container: str | None
) -> tuple[bool, list[str]]:
    """Verify scoped teardown without relying on a removal command's exit alone."""
    label = f"label=com.docker.compose.project={project_name}"
    commands = {
        "containers": ["docker", "ps", "-aq", "--filter", label],
        "volumes": ["docker", "volume", "ls", "--quiet", "--filter", label],
        "networks": ["docker", "network", "ls", "--quiet", "--filter", label],
    }
    if extra_container:
        commands["disposable_minio"] = [
            "docker",
            "ps",
            "-aq",
            "--filter",
            f"name=^/{extra_container}$",
        ]
    leftovers = []
    for resource, command in commands.items():
        result = _cleanup_command(command, 15)
        if result is None or result.returncode:
            leftovers.append(f"{resource}:CHECK_FAILED")
        elif result.stdout.strip():
            leftovers.append(f"{resource}:STILL_PRESENT")
    return not leftovers, leftovers


def _require_disposable_image_provenance(minio_image: str, mc_image: str) -> None:
    if not all(parse_registry_manifest_digest(ref) for ref in (minio_image, mc_image)):
        raise ValueError(
            "Strict MinIO qualification requires digest-pinned --minio-image and --mc-image"
        )


def qualify(
    *,
    image: str,
    output: Path,
    postgres_image: str = "postgres:17-alpine",
    expected_candidate: str | None = None,
    require_immutable_image: bool = False,
    strict_provenance: bool = False,
    with_disposable_minio: bool = False,
    minio_image: str = DEFAULT_MINIO_IMAGE,
    mc_image: str = DEFAULT_MC_IMAGE,
) -> dict[str, Any]:
    """Execute fail-closed provider-enabled Compose runtime qualification.

    :param image: Prebuilt provider-enabled Docker image tag or digest.
    :param output: Destination path for the private mode ``0600`` JSON report.
    :param postgres_image: PostgreSQL image tag.
    :param expected_candidate: Optional 40-hex Git candidate SHA.
    :param require_immutable_image: Reject mutable image tags if ``True``.
    :param strict_provenance: Fail closed if expected candidate, observed source
        revision, or observed image identity is missing.
    :param with_disposable_minio: Start a disposable TLS-verified MinIO container
        on the Compose network to qualify live S3 publication end-to-end.
    :param minio_image: Preloaded MinIO server reference, pinned in strict mode.
    :param mc_image: Preloaded MinIO Client reference, pinned in strict mode.
    :return: Structured candidate-bound qualification report.
    """
    effective_strict = strict_provenance or (expected_candidate is not None)
    if with_disposable_minio and (effective_strict or require_immutable_image):
        _require_disposable_image_provenance(minio_image, mc_image)
    started_at = datetime.now(UTC).isoformat()
    t0 = time.monotonic()
    git_id = git_candidate_identity(ROOT)
    image_prov = inspect_docker_image_provenance(image)
    project_name = f"die-pr06-compose-{secrets.token_hex(4)}"
    minio_container = f"{project_name}-minio" if with_disposable_minio else None
    port = _free_loopback_port()

    report: dict[str, Any] = {
        "schema": "die-pr06-provider-compose-qualification-v2",
        "started_at": started_at,
        "candidate_sha": git_id["candidate_sha"],
        "git_tree_id": git_id["git_tree_id"],
        "expected_candidate": expected_candidate,
        "image_provenance": image_prov,
        "execution_environment": execution_environment_info(),
        "project_name": project_name,
        "capabilities": list(CAPABILITIES),
        "with_disposable_minio": with_disposable_minio,
        "test_scope": "provider-enabled-compose-runtime",
        "command": " ".join(sys.argv),
        "is_protected_release_receipt": False,
        "cleanup_status": "PENDING",
        "status": "FAILED",
        "provider_enabled_integrated": {"status": "NOT_RUN"},
        "catalog_only_discovery": {"status": "NOT_RUN"},
        "minio_disposable_provider": {"status": "NOT_RUN"},
    }

    base_tmp = Path("/private/tmp") if Path("/private/tmp").is_dir() else None
    compose_cmd: list[str] | None = None
    core_passed = False
    violations: list[str] = []

    with tempfile.TemporaryDirectory(
        prefix="die-pr06-c2-",
        dir=base_tmp,
        ignore_cleanup_errors=True,
    ) as tmp_dir:
        workspace = Path(tmp_dir)
        project, override = _init_project_skeleton(workspace, image, port, postgres_image)
        try:
            report["failure_stage"] = "identity_initialization"
            # Phase 1: Initialize disabled baseline, start postgres+migrate+management,
            # and provision real identities through public Identity APIs.
            env_files_0, compose_files_0 = _apply_initializer_plan(project, None)
            compose_cmd = _compose_cmd(
                project,
                project_name,
                env_files_0,
                compose_files_0,
                override,
                include_ingestion=False,
            )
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
                ],
                timeout=180,
            )
            identities = _provision_real_identities(compose_cmd, project, port)

            # Optional: attach disposable TLS-verified MinIO to the owned project network.
            minio_info = None
            if with_disposable_minio and minio_container is not None:
                report["failure_stage"] = "disposable_minio_iam_and_wire"
                network_name = f"{project_name}_default"
                minio_info = _setup_disposable_tls_minio(
                    workspace,
                    network_name,
                    minio_container,
                    compose_cmd,
                    minio_image=minio_image,
                    mc_image=mc_image,
                )
                report["minio_discovery_fixture"] = minio_info["discovery_evidence"]
                report["minio_disposable_provider"] = {
                    "status": "IAM_AND_WIRE_VERIFIED",
                    **minio_info["discovery_evidence"],
                }

            # Phase 2: Generate approved provider enrollment with REAL provisioned actor IDs
            # via the official initializer, then start provider-enabled management + worker.
            report["failure_stage"] = "provider_enabled_integrated"
            manifest, expected_digests = _build_provider_inputs_for_actors(
                workspace / "inputs",
                tenant_id="tenant",
                manager_id=identities["manager"]["user_id"],
                actor_id=identities["data_scientist"]["user_id"],
                minio_info=minio_info,
                catalog_reader_id=identities["catalog_reader"]["user_id"],
            )
            env_files_1, compose_files_1 = _apply_initializer_plan(project, manifest)
            compose_cmd = _compose_cmd(
                project,
                project_name,
                env_files_1,
                compose_files_1,
                override,
                include_ingestion=True,
            )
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

            worker_health = json.loads(
                _run(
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
            )
            if worker_health.get("ready") is not True:
                violations.append("INGESTION_WORKER_NOT_READY")

            mgmt_in = json.loads(
                _run(
                    [
                        *compose_cmd,
                        "exec",
                        "-T",
                        "management",
                        "python",
                        "-c",
                        INSPECT_CONTAINER_SCRIPT,
                    ]
                ).stdout
            )
            worker_in = json.loads(
                _run(
                    [
                        *compose_cmd,
                        "exec",
                        "-T",
                        "ingestion-worker",
                        "python",
                        "-c",
                        INSPECT_CONTAINER_SCRIPT,
                    ]
                ).stdout
            )
            mgmt_docker = _inspect_docker_container(compose_cmd, "management")
            worker_docker = _inspect_docker_container(compose_cmd, "ingestion-worker")
            pg_docker = _inspect_docker_container(compose_cmd, "postgres")

            # Candidate & image provenance check.
            observed_rev = mgmt_in.get("source_revision") or image_prov.get(
                "observed_source_revision"
            )
            prov_violations = validate_candidate_and_image_identity(
                expected_candidate=expected_candidate,
                observed_candidate=git_id["candidate_sha"],
                observed_source_revision=observed_rev,
                expected_image=image,
                observed_image_id=mgmt_docker.get("image_id"),
                observed_image_ref=image,
                observed_manifest_digest=image_prov.get("registry_manifest_digest"),
                require_immutable_image=require_immutable_image,
                strict=effective_strict,
            )
            violations.extend(prov_violations)
            if mgmt_docker.get("image_id") != image_prov["observed_docker_image_id"]:
                violations.append("PROVENANCE:MANAGEMENT_IMAGE_ID_DRIFT")
            if worker_docker.get("image_id") != image_prov["observed_docker_image_id"]:
                violations.append("PROVENANCE:WORKER_IMAGE_ID_DRIFT")

            prov_classification = classify_provenance_status(
                violations=[v for v in violations if v.startswith("PROVENANCE:")],
                expected_candidate=expected_candidate,
                observed_candidate=git_id["candidate_sha"],
                observed_source_revision=observed_rev,
                observed_image_id=mgmt_docker.get("image_id"),
                registry_manifest_digest=image_prov.get("registry_manifest_digest"),
                strict=effective_strict,
            )
            report.update(prov_classification)

            # Fail-closed isolation validation (Docker mounts + unrelated postgres).
            violations.extend(
                validate_compose_isolation(
                    mgmt_in,
                    worker_in,
                    expected_uid=os.geteuid(),
                    expected_gid=os.getegid(),
                    management_docker_mounts=mgmt_docker["mounts"],
                    worker_docker_mounts=worker_docker["mounts"],
                    unrelated_containers={"postgres": pg_docker},
                    enabled_capabilities=set(CAPABILITIES),
                )
            )

            api_summary = _verify_management_apis(
                port,
                identities,
                expected_digests,
                live_minio_sha=minio_info["payload_sha256"] if minio_info else None,
            )

            report.update(
                {
                    "worker_health": worker_health,
                    "management_isolation": mgmt_in,
                    "worker_isolation": worker_in,
                    "docker_mount_summary": {
                        "management_provider_mounts": [
                            {
                                "destination": m.get("Destination"),
                                "rw": m.get("RW"),
                                "type": m.get("Type"),
                            }
                            for m in mgmt_docker["mounts"]
                            if "/providers/" in str(m.get("Destination", ""))
                        ],
                        "worker_provider_mounts": [
                            {
                                "destination": m.get("Destination"),
                                "rw": m.get("RW"),
                                "type": m.get("Type"),
                            }
                            for m in worker_docker["mounts"]
                            if "/providers/" in str(m.get("Destination", ""))
                        ],
                        "unrelated_postgres_provider_mounts": [
                            m.get("Destination")
                            for m in pg_docker["mounts"]
                            if "/providers/" in str(m.get("Destination", ""))
                        ],
                    },
                    "api_qualification": api_summary,
                    "provider_env_keys": {
                        cap: sorted(provider_environment(cap)) for cap in CAPABILITIES
                    },
                    "resource_stats": _collect_container_stats(compose_cmd),
                }
            )
            report["provider_enabled_integrated"] = {
                "status": "PASSED" if not violations else "FAILED",
                "source_revision": observed_rev,
                "image_id": mgmt_docker["image_id"],
                "capabilities": list(CAPABILITIES),
                "actor_roles_verified": ["manager", "data_scientist"],
            }
            assert not violations, "Integrated stage violations"

            # Keep only the owned database and MinIO, then create a fresh Management
            # container from the initializer's discovery-only selection.
            report["failure_stage"] = "catalog_only_discovery"
            report["catalog_only_discovery"] = {"status": "FAILED"}
            _run([*compose_cmd, "rm", "--stop", "--force", "management", "ingestion-worker"])
            compose_cmd = _catalog_only_profile(
                project, manifest, project_name, image, port, postgres_image
            )
            config = json.loads(_run([*compose_cmd, "config", "--format", "json"]).stdout)
            assert "ingestion-worker" not in config["services"]
            _run(
                [
                    *compose_cmd,
                    "up",
                    "--no-build",
                    "-d",
                    "--wait",
                    "--wait-timeout",
                    "120",
                    "management",
                ],
                timeout=180,
            )
            running = set(
                _run(
                    [*compose_cmd, "ps", "--status", "running", "--format", "{{.Service}}"]
                ).stdout.splitlines()
            )
            fresh_management = _inspect_docker_container(compose_cmd, "management")
            _verify_catalog_only_topology(
                config,
                running,
                fresh_management,
                expected_image_id=image_prov["observed_docker_image_id"],
                former_management=mgmt_docker["container_id"],
            )
            inspected = json.loads(
                _run(
                    [
                        *compose_cmd,
                        "exec",
                        "-T",
                        "management",
                        "python",
                        "-c",
                        INSPECT_CONTAINER_SCRIPT,
                    ],
                ).stdout
            )
            violations.extend(
                validate_compose_isolation(
                    inspected,
                    None,
                    expected_uid=os.geteuid(),
                    expected_gid=os.getegid(),
                    management_docker_mounts=fresh_management["mounts"],
                    worker_docker_mounts=[],
                    unrelated_containers={
                        "postgres": _inspect_docker_container(compose_cmd, "postgres")
                    },
                    enabled_capabilities=_DISCOVERY_CAPS,
                )
            )
            violations.extend(
                validate_candidate_and_image_identity(
                    expected_candidate=expected_candidate,
                    observed_candidate=git_id["candidate_sha"],
                    observed_source_revision=inspected.get("source_revision"),
                    expected_image=image,
                    observed_image_id=fresh_management["image_id"],
                    observed_image_ref=image,
                    observed_manifest_digest=image_prov.get("registry_manifest_digest"),
                    require_immutable_image=require_immutable_image,
                    strict=effective_strict,
                )
            )
            assert not violations, "Catalog-only isolation or provenance violations"
            with httpx.Client(
                base_url=f"http://127.0.0.1:{port}", timeout=35, trust_env=False
            ) as client:
                evidence = _verify_catalog_only_apis(
                    client,
                    identities=identities,
                    live_minio=minio_info is not None,
                    read_business_state=lambda: _business_state(compose_cmd),
                )
            report["catalog_only_discovery"] = {
                **evidence,
                "status": "PASSED" if minio_info else "INCOMPLETE_NO_PROVIDER",
                "source_revision": inspected.get("source_revision"),
                "image_id": fresh_management["image_id"],
                "capabilities": sorted(_DISCOVERY_CAPS),
                "management_isolation": inspected,
                "running_services": sorted(running),
            }
            if minio_info:
                report["minio_disposable_provider"]["status"] = "PASSED"
            else:
                violations.append("DISPOSABLE_PROVIDER_NOT_EXECUTED")
            core_passed = not violations
            report.pop("failure_stage")
        except UnexpectedCatalogWrite:
            report["failure_category"] = "CATALOG_ONLY_BUSINESS_MUTATION_ACCEPTED"
            violations.append(report["failure_category"])
        except (Exception, KeyboardInterrupt) as error:
            report["failure_category"] = (
                "INTERRUPTED" if isinstance(error, KeyboardInterrupt) else "QUALIFICATION_FAILED"
            )
            violations.append(report["failure_category"])
        finally:
            if minio_container is not None:
                _cleanup_command(["docker", "rm", "-f", minio_container], 30)
            teardown_ok = True
            if compose_cmd is not None:
                down = _cleanup_command([*compose_cmd, "down", "--volumes", "--remove-orphans"], 60)
                teardown_ok = down is not None and down.returncode == 0
            clean_ok, leftovers = _verify_project_cleanup(project_name, minio_container)
            if not teardown_ok or not clean_ok:
                report["cleanup_status"] = "FAILED"
                report["cleanup_leftovers"] = leftovers
                violations.append("CLEANUP_VERIFICATION_FAILED")
            else:
                report["cleanup_status"] = "CLEANED"

            report["violations"] = sorted(set(violations))
            passed = core_passed and not violations and report["cleanup_status"] == "CLEANED"
            report["status"] = "PASSED" if passed else "FAILED"
            report["exit_code"] = (
                0 if passed else 130 if report.get("failure_category") == "INTERRUPTED" else 1
            )
            report["finished_at"] = datetime.now(UTC).isoformat()
            report["elapsed_seconds"] = round(time.monotonic() - t0, 3)
    report["private_fixture_removed"] = not workspace.exists()
    if not report["private_fixture_removed"]:
        report.update(status="FAILED", exit_code=1, cleanup_status="FAILED")
        report["violations"].append("PRIVATE_FIXTURE_NOT_REMOVED")
    for stage in (
        "provider_enabled_integrated",
        "catalog_only_discovery",
        "minio_disposable_provider",
    ):
        if report[stage]["status"] != "NOT_RUN":
            report[stage]["cleanup_status"] = report["cleanup_status"]
    write_private_report(output, report)
    return report


def main() -> int:
    """CLI entry point for fail-closed provider-enabled Compose runtime qualification.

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
        "--expected-candidate",
        default=None,
        help="Optional 40-hex Git candidate SHA verified against image source revision",
    )
    parser.add_argument(
        "--require-immutable-image",
        action="store_true",
        help="Reject mutable local tags without a registry @sha256:... manifest digest",
    )
    parser.add_argument(
        "--strict-provenance",
        action="store_true",
        help="Fail closed when expected candidate, source revision, or image ID is missing",
    )
    parser.add_argument(
        "--with-disposable-minio",
        action="store_true",
        help="Attach disposable TLS-verified MinIO for live S3 publication and discovery",
    )
    parser.add_argument(
        "--minio-image", default=DEFAULT_MINIO_IMAGE, help="Preloaded MinIO server image"
    )
    parser.add_argument("--mc-image", default=DEFAULT_MC_IMAGE, help="Preloaded MinIO Client image")
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT / "var/acceptance/provider-compose-runtime.json",
        help="Destination path for private JSON qualification report",
    )
    args = parser.parse_args()
    report = qualify(
        image=args.image,
        output=args.output,
        postgres_image=args.postgres_image,
        expected_candidate=args.expected_candidate,
        require_immutable_image=args.require_immutable_image,
        strict_provenance=args.strict_provenance,
        with_disposable_minio=args.with_disposable_minio,
        minio_image=args.minio_image,
        mc_image=args.mc_image,
    )
    print(f"PROVIDER_COMPOSE_RUNTIME: {report['status']} -> {args.output}")
    return int(report["exit_code"])


if __name__ == "__main__":
    raise SystemExit(main())
