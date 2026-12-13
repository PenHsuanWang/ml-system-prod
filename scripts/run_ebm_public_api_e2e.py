"""Run the opt-in EBM public HTTP acceptance suite on an owned disposable Compose project."""

import argparse
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import yaml  # type: ignore[import-untyped]

from bootstrap.ingestion_enrollment import (
    _unique_keys,
    parse_oracle_enrollment,
    parse_s3_enrollment,
)
from bootstrap.init_files import SetupError, env_values, no_links, read_regular
from scripts.create_ml_env import operator_identity_url, publisher_identity_environment
from scripts.fixtures.ebm_public_api import (
    GRANTS,
    NATIVE_BUILDER,
    NATIVE_INPUT_SCHEMA,
    REVIEW,
    SHA,
    SOURCE_MANAGER_GRANTS,
    SPLIT_SEED,
    WEB,
    Failure,
    assemble_distributed_lineage,
    build_dataset,
    deploy_and_predict,
    fixture_sources,
    governance,
    ingest,
    login,
    match,
    native_provider_sources,
    object_json,
    public,
    require,
    safe,
    scenario,
    train,
    url_request,
    wait_ready,
)
from scripts.prepare_backend_acceptance import SERVICES, ready, service_states
from scripts.qualification_provenance import evidence_sha256, git_candidate_identity
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import digest

ROOT = Path(__file__).resolve().parents[1]
BUNDLED_MLFLOW_PORT = 5000
PROFILES = (
    "compose.ml.yaml",
    "compose.ml.ingestion.yaml",
    "compose.ml.dataset-build.yaml",
    "scripts/fixtures/ebm-public-api.compose.yaml",
)
NATIVE_PROVIDER_OVERLAYS = (
    "compose.ml.native-provider-runtime.yaml",
    "compose.ml.oracle-acquisition.yaml",
    "compose.ml.s3-acquisition.yaml",
)
WORKERS = ("ingestion-worker", "dataset-build-worker")
MODELS = ("migrate", "management", "relay", "supervisor", "control", "gateway")
BUILD = (*MODELS, *WORKERS, "mlflow", "minio", "minio-init")
SCENARIOS = tuple(f"S{i:02}" for i in range(1, 21))
FAILURE_CATEGORIES = {
    "S01": "DEPENDENCY_STARTUP_FAILURE",
    "S02": "AUTHORIZATION_FAILURE",
    "S03": "INGESTION_FAILURE",
    "S04": "DATASET_BUILD_FAILURE",
    "S05": "LINEAGE_MISMATCH",
    "S06": "TRAINING_FAILURE",
    "S07": "MLFLOW_INTEGRATION_FAILURE",
    "S08": "EVALUATION_FAILURE",
    "S09": "APPROVAL_FAILURE",
    "S10": "CONTRACT_PUBLICATION_FAILURE",
    "S11": "DEPLOYMENT_FAILURE",
    "S12": "AUTHORIZATION_FAILURE",
    "S13": "PREDICTION_FAILURE",
    "S14": "LINEAGE_MISMATCH",
    "S17": "APPROVAL_FAILURE",
    "S18": "AUTHORIZATION_FAILURE",
    "S19": "PREDICTION_FAILURE",
}


def policy_fixture() -> str:
    # Keep the existing thresholds as a single source of truth.
    services = yaml.safe_load((ROOT / "compose.ml.acceptance.yaml").read_text())["services"]
    values = {
        services[name]["environment"]["ML_EBM_QUALITY_POLICY_JSON"]
        for name in ("management", "supervisor", "acceptance")
    }
    require(len(values) == 1, "INCONSISTENT_ENGINEERING_QUALITY_POLICY")
    raw = values.pop()
    if not isinstance(raw, str) or not json.loads(raw)["policy_version"].startswith(
        "engineering-test-only-"
    ):
        raise Failure("ENGINEERING_QUALITY_POLICY_REQUIRED")
    return raw


def check_ports(ports: list[int]) -> None:
    require(
        len(set(ports)) == len(ports) and all(1024 <= port <= 65535 for port in ports),
        "INVALID_LOOPBACK_PORT",
    )
    for port in ports:
        with socket.socket() as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                raise Failure(f"LOOPBACK_PORT_UNAVAILABLE_{port}") from None


GRANT_REQUIRED_KEYS = frozenset(
    {
        "tenant_id",
        "manager_ids",
        "actor_ids",
        "adapter_type",
        "adapter_version",
        "connection_ref",
        "template_ref",
        "template_digest",
        "limits",
    }
)


def _write_private_bytes_atomic(path: Path, data: bytes) -> None:
    """Atomically publish private mode ``0600`` file bytes without mutating external files."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _write_private_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    """Atomically write a mode ``0600`` JSON document without modifying external files."""
    raw = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    _write_private_bytes_atomic(path, raw)


def _read_private_bytes(path: Path) -> bytes:
    """Read a bounded, owner-validated, symlink-free private file (``0400``/``0600``, nlink=1)."""
    try:
        data = read_regular(path, private=True)
    except (SetupError, OSError):
        raise Failure("NATIVE_PRIVATE_FILE_INVALID") from None
    require(len(data) > 0, "NATIVE_PRIVATE_FILE_EMPTY")
    return data


def _read_private_json(path: Path) -> dict[str, Any]:
    """Read a bounded private JSON object, rejecting duplicate JSON keys and unsafe files."""
    raw = _read_private_bytes(path)
    try:
        decoded = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_keys)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Failure("NATIVE_PRIVATE_JSON_INVALID") from None
    require(isinstance(decoded, dict), "NATIVE_PRIVATE_JSON_INVALID")
    return decoded


def _required_credential_names(provider: str, connection: Any) -> list[str]:
    """Extract only the credential filenames referenced by the approved connection DTO."""
    attrs = (
        ("password_file", "ca_file")
        if provider == "oracle"
        else ("access_key_id_file", "secret_access_key_file", "session_token_file", "ca_file")
    )
    names: list[str] = []
    for attr in attrs:
        value = getattr(connection, attr, None)
        if value is None:
            continue
        path = Path(value)
        require(".." not in path.parts and bool(path.name), "NATIVE_CREDENTIAL_PATH_INVALID")
        if path.name not in names:
            names.append(path.name)
    require(bool(names), "NATIVE_CREDENTIALS_REQUIRED")
    return names


def _copy_required_private_credentials(
    source_dir: Path, dest_dir: Path, required_names: list[str]
) -> list[str]:
    """Copy ONLY required private credential files using bounded owner/link/mode validation."""
    try:
        no_links(source_dir)
    except SetupError:
        raise Failure("NATIVE_PROVIDER_DIR_INVALID") from None
    require(source_dir.is_dir(), "NATIVE_PROVIDER_DIR_INVALID")
    dest_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest_dir, 0o700)
    copied: list[str] = []
    for name in sorted(required_names):
        require(
            name not in {".", ".."} and "/" not in name and "\\" not in name,
            "NATIVE_CREDENTIAL_PATH_INVALID",
        )
        src_file = source_dir / name
        data = _read_private_bytes(src_file)
        _write_private_bytes_atomic(dest_dir / name, data)
        copied.append(name)
    return copied


def prepare_disposable_native_providers(
    work: Path,
    native_provider_config: dict[str, Any],
    *,
    allow_empty_sources_for_config_check: bool = False,
) -> dict[str, Any]:
    """Create disposable copies of approved Oracle & S3 enrollment without mutating operator files.

    Reuses bounded, owner-validated, symlink-safe private file readers and
    duplicate-key-rejecting JSON parsing. Copies ONLY the credential files
    referenced by the approved connection, validates the requested template
    digest against both enrollment and policy, rejects ambiguous policy grants,
    and requires explicit ``allow_disposable_identity_binding: true`` opt-in.

    :param work: Disposable run workspace directory.
    :param native_provider_config: Approved private native provider configuration.
    :param allow_empty_sources_for_config_check: Allow empty ``sources`` list ONLY
        during ``--check-config`` Compose rendering without execution.
    :return: Materialization descriptor containing disposable directory paths and
        preapproved grant templates for identity binding.
    """
    require(isinstance(native_provider_config, dict), "NATIVE_PROVIDER_CONFIG_REQUIRED")
    sources = native_provider_config.get("sources")
    require(isinstance(sources, list), "NATIVE_PROVIDER_SOURCES_INVALID")
    if not allow_empty_sources_for_config_check:
        require(len(sources) == 2, "NATIVE_PROVIDER_PAIR_REQUIRED")
        adapters = {item.get("adapter_type") for item in sources if isinstance(item, dict)}
        roles = {item.get("role") for item in sources if isinstance(item, dict)}
        require(roles == {"fdc", "wafer"}, "NATIVE_PROVIDER_ROLES_REQUIRED")
        require(adapters == {"oracle-sql", "s3-object"}, "FILE_BATCH_SUBSTITUTION_FORBIDDEN")

    if sources:
        require(
            native_provider_config.get("allow_disposable_identity_binding") is True,
            "NATIVE_DISPOSABLE_BINDING_NOT_AUTHORIZED",
        )

    source_tenant_id = native_provider_config.get("source_tenant_id")
    if source_tenant_id is not None:
        require(
            isinstance(source_tenant_id, str) and bool(source_tenant_id), "NATIVE_TENANT_INVALID"
        )

    provider_dirs: dict[str, Path] = {}
    approved_grants: dict[str, list[dict[str, Any]]] = {"oracle": [], "s3": []}
    copied_credentials: dict[str, list[str]] = {"oracle": [], "s3": []}
    source_map = {("oracle-sql" if p == "oracle" else "s3-object"): p for p in ("oracle", "s3")}

    for provider, cfg_key in (
        ("oracle", "oracle_acquisition_dir"),
        ("s3", "s3_acquisition_dir"),
    ):
        raw_dir = native_provider_config.get(cfg_key)
        require(isinstance(raw_dir, str) and bool(raw_dir), f"MISSING_{cfg_key.upper()}")
        src_root = Path(raw_dir)
        try:
            no_links(src_root)
        except SetupError:
            raise Failure("NATIVE_PROVIDER_DIR_INVALID") from None
        require(src_root.is_dir(), "NATIVE_PROVIDER_DIR_INVALID")

        disposable_root = work / "native-providers" / provider
        disposable_config = disposable_root / "config"
        disposable_secrets = disposable_root / "secrets"
        disposable_config.mkdir(mode=0o700, parents=True)
        os.chmod(disposable_root, 0o700)
        os.chmod(disposable_config, 0o700)

        if allow_empty_sources_for_config_check and not sources:
            disposable_secrets.mkdir(mode=0o700, parents=True)
            os.chmod(disposable_secrets, 0o700)
            provider_dirs[provider] = disposable_root
            continue

        src_config = src_root / "config"
        src_secrets = src_root / "secrets"
        enr_src = src_config / "enrollment.json"
        pol_src = src_config / "policy.json"

        # Read and validate operator enrollment + policy (bounded, owner-only, unique keys).
        enr_raw = _read_private_bytes(enr_src)
        orig_enrollment = _read_private_json(enr_src)
        orig_policy = _read_private_json(pol_src)
        require(
            set(orig_policy) == {"contract", "grants"}
            and orig_policy.get("contract") == "exact-source-access-v1"
            and isinstance(orig_policy.get("grants"), list),
            "NATIVE_POLICY_CONTRACT_INVALID",
        )

        adapter_type = "oracle-sql" if provider == "oracle" else "s3-object"
        requested = [
            item
            for item in sources
            if isinstance(item, dict) and item.get("adapter_type") == adapter_type
        ]
        require(len(requested) == 1, "NATIVE_PROVIDER_PAIR_REQUIRED")
        req_item = requested[0]
        req_conn = safe(str(req_item.get("connection_ref", "")))
        req_tpl = safe(str(req_item.get("template_ref", "")))
        req_digest_raw = req_item.get("template_digest") or req_item.get("expected_template_digest")
        req_digest = safe(str(req_digest_raw), SHA) if req_digest_raw is not None else None

        # Parse enrollment DTOs and derive authoritative digest + required credentials only.
        try:
            if provider == "oracle":
                conns, tpls = parse_oracle_enrollment(orig_enrollment)
            else:
                conns, tpls = parse_s3_enrollment(orig_enrollment)
        except ValueError:
            raise Failure("NATIVE_ENROLLMENT_CONTRACT_INVALID") from None

        require(req_conn in conns, "NATIVE_CONNECTION_NOT_ENROLLED")
        require(
            req_tpl in tpls and tpls[req_tpl].connection_ref == req_conn,
            "NATIVE_TEMPLATE_NOT_ENROLLED",
        )
        enrolled_digest = tpls[req_tpl].digest(conns[req_conn])
        if req_digest is not None:
            require(req_digest == enrolled_digest, "NATIVE_TEMPLATE_DIGEST_MISMATCH")

        # Match exact unambiguous grant from operator policy (never pick arbitrarily).
        matching_grants = [
            g
            for g in orig_policy["grants"]
            if isinstance(g, dict)
            and g.get("adapter_type") == adapter_type
            and g.get("connection_ref") == req_conn
            and g.get("template_ref") == req_tpl
            and (source_tenant_id is None or g.get("tenant_id") == source_tenant_id)
        ]
        require(len(matching_grants) >= 1, "NATIVE_TEMPLATE_NOT_PREAPPROVED")
        if req_digest is not None:
            digest_matched = [g for g in matching_grants if g.get("template_digest") == req_digest]
            require(len(digest_matched) >= 1, "NATIVE_TEMPLATE_DIGEST_MISMATCH")
            matching_grants = digest_matched
        require(len(matching_grants) == 1, "NATIVE_TEMPLATE_APPROVAL_AMBIGUOUS")

        base_grant = matching_grants[0]
        require(set(base_grant) == GRANT_REQUIRED_KEYS, "NATIVE_GRANT_CONTRACT_INVALID")
        require(base_grant.get("adapter_version") == "1", "NATIVE_GRANT_CONTRACT_INVALID")
        grant_digest = safe(str(base_grant.get("template_digest", "")), SHA)
        require(grant_digest == enrolled_digest, "NATIVE_TEMPLATE_DIGEST_MISMATCH")
        require(
            isinstance(base_grant.get("tenant_id"), str)
            and bool(base_grant["tenant_id"])
            and isinstance(base_grant.get("manager_ids"), list)
            and bool(base_grant["manager_ids"])
            and isinstance(base_grant.get("actor_ids"), list)
            and bool(base_grant["actor_ids"]),
            "NATIVE_GRANT_CONTRACT_INVALID",
        )
        try:
            ExtractionLimits.parse(base_grant["limits"])
        except Exception:
            raise Failure("NATIVE_GRANT_CONTRACT_INVALID") from None

        # Copy ONLY required credentials for req_conn and publish enrollment.json atomically.
        req_cred_names = _required_credential_names(provider, conns[req_conn])
        copied_credentials[provider] = _copy_required_private_credentials(
            src_secrets, disposable_secrets, req_cred_names
        )
        _write_private_bytes_atomic(disposable_config / "enrollment.json", enr_raw)

        approved_grants[provider].append(
            {
                "adapter_type": adapter_type,
                "adapter_version": "1",
                "connection_ref": req_conn,
                "template_ref": req_tpl,
                "template_digest": grant_digest,
                "limits": dict(base_grant["limits"]),
            }
        )

        # Initialize disposable policy with zero grants until real test identities are provisioned.
        _write_private_json_atomic(
            disposable_config / "policy.json",
            {"contract": "exact-source-access-v1", "grants": []},
        )
        provider_dirs[provider] = disposable_root

    return {
        "oracle_dir": provider_dirs["oracle"],
        "s3_dir": provider_dirs["s3"],
        "approved_grants": approved_grants,
        "copied_credentials": copied_credentials,
        "adapter_to_provider": source_map,
    }


def bind_disposable_native_identities(
    materialized: dict[str, Any],
    *,
    tenant_id: str,
    source_manager_id: str,
    producer_id: str,
) -> dict[str, Path]:
    """Atomically bind disposable exact-source policies to newly provisioned test identities.

    Grants strictly ``tenant_id``, ``[source_manager_id]``, and ``[producer_id]``
    on the preapproved template digest and limits—no wildcard access and zero
    mutation of the operator's original policy files.

    :param materialized: Output from ``prepare_disposable_native_providers``.
    :param tenant_id: Newly generated isolated test tenant ID.
    :param source_manager_id: Newly provisioned Source Manager ``user_id``.
    :param producer_id: Newly provisioned Producer ``user_id``.
    :return: Mapping of provider name to updated disposable ``policy.json`` path.
    """
    safe(tenant_id)
    safe(source_manager_id)
    safe(producer_id)
    updated: dict[str, Path] = {}
    for provider in ("oracle", "s3"):
        policy_path = Path(materialized[f"{provider}_dir"]) / "config" / "policy.json"
        grants = [
            {
                "tenant_id": tenant_id,
                "manager_ids": [source_manager_id],
                "actor_ids": [producer_id],
                **base,
            }
            for base in materialized["approved_grants"][provider]
        ]
        require(len(grants) == 1, "NATIVE_BIND_GRANT_REQUIRED")
        _write_private_json_atomic(
            policy_path,
            {"contract": "exact-source-access-v1", "grants": grants},
        )
        updated[provider] = policy_path
    return updated


class Stack:
    """Only this invocation's project, credential file and absolute bind source paths."""

    def __init__(
        self,
        work: Path,
        project: str,
        ports: list[int],
        report: dict[str, Any],
        *,
        provider_mode: str = "file",
        native_provider_config: dict[str, Any] | None = None,
        check_config_only: bool = False,
    ):
        self.project = project
        self.work = work
        self.report = report
        self.provider_mode = provider_mode
        self.native_provider_config = native_provider_config
        self.native_materialized: dict[str, Any] | None = None
        self.runtime = work / "runtime"
        self.inbox = work / "inbox"
        for path in (
            self.inbox,
            *(self.runtime / sub for sub in ("datasets", "executions", "raw-snapshots")),
        ):
            path.mkdir(parents=True)
        self.env = {
            key: val
            for key, val in os.environ.items()
            if not key.startswith(("ML_", "MLFLOW_", "APP_", "COMPOSE_", "OTEL_", "C2_"))
        }
        self.env.update(
            ML_RUNTIME_ROOT=str(self.runtime),
            C2_MANAGEMENT_PORT=str(ports[0]),
            C2_GATEWAY_PORT=str(ports[1]),
            C2_MLFLOW_PORT=str(ports[2]),
            ML_INGESTION_INPUT_DIR=str(self.inbox),
            ML_EBM_QUALITY_POLICY_JSON=policy_fixture(),
            OTEL_EXPORTER_OTLP_ENDPOINT="",
        )
        active_profiles = list(PROFILES)
        if provider_mode == "native-cross-provider":
            require(
                isinstance(native_provider_config, dict),
                "NATIVE_PROVIDER_CONFIG_REQUIRED",
            )
            self.native_materialized = prepare_disposable_native_providers(
                work,
                native_provider_config,
                allow_empty_sources_for_config_check=check_config_only,
            )
            self.env.update(
                ML_UID=str(os.geteuid()),
                ML_GID=str(os.getegid()),
                ML_ORACLE_ACQUISITION_DIR=str(self.native_materialized["oracle_dir"]),
                ML_S3_ACQUISITION_DIR=str(self.native_materialized["s3_dir"]),
            )
            active_profiles.extend(NATIVE_PROVIDER_OVERLAYS)
        self.compose = [
            "docker",
            "compose",
            "--project-directory",
            str(ROOT),
            "--project-name",
            project,
            "--env-file",
            str(work / ".env.ml"),
            "--profile",
            "ingestion",
            "--profile",
            "dataset-build",
            *(argument for name in active_profiles for argument in ("-f", str(ROOT / name))),
        ]
        self.started = False

    def run(
        self,
        label: str,
        command: list[str],
        *,
        seconds: int,
        data: str | None = None,
        cwd: Path = ROOT,
    ) -> str:
        started = time.monotonic()
        try:
            result = subprocess.run(
                command,
                cwd=cwd,
                env=self.env,
                input=data,
                capture_output=True,
                text=True,
                timeout=seconds,
                check=False,
            )
        except subprocess.TimeoutExpired:
            raise Failure(label + "_DEADLINE") from None
        except OSError:
            raise Failure(label + "_UNAVAILABLE") from None
        self.report.setdefault("runtime_operations", {})[label] = {
            "exit_code": result.returncode,
            "elapsed_seconds": round(time.monotonic() - started, 3),
        }
        if result.returncode and "no space left on device" in result.stderr.lower():
            raise Failure(label + "_STORAGE_EXHAUSTED")
        require(result.returncode == 0, f"{label}_EXIT_{result.returncode}")
        return result.stdout

    def command(
        self, label: str, *arguments: str, seconds: int = 35, data: str | None = None
    ) -> str:
        return self.run(label, [*self.compose, *arguments], seconds=seconds, data=data)

    def configure(self) -> None:
        self.run(
            "DISPOSABLE_ENV",
            [sys.executable, str(ROOT / "scripts/create_ml_env.py")],
            seconds=10,
            cwd=self.work,
        )
        self.command("COMPOSE_MODEL", "config", "--quiet")

    def startup(self) -> None:
        self.command("IMAGE_BUILD", "build", *BUILD, seconds=1200)
        self.started = True
        self.start_backend()

    def start_backend(self) -> None:
        self.command(
            "BACKEND_START",
            "up",
            "--no-build",
            "-d",
            "--wait",
            "--wait-timeout",
            "180",
            "mlflow",
            "management",
            "relay",
            "supervisor",
            "control",
            "gateway",
            "redis",
            *WORKERS,
            seconds=210,
        )
        snapshot = self.command("COMPOSE_DEPENDENCIES", "ps", "-a", "--format", "json")
        states = service_states(snapshot)
        require(ready(states), "BACKEND_DEPENDENCIES_NOT_READY")
        self.report["services"] = states
        self.command(
            "INGESTION_WORKER_HEALTH",
            "exec",
            "-T",
            "ingestion-worker",
            "python",
            "-m",
            "bootstrap.ingestion_cli",
            "health",
        )
        redis = self.command("REDIS_HEALTH", "exec", "-T", "redis", "redis-cli", "ping").strip()
        require(redis == "PONG", "REDIS_READINESS")
        runtime = self.command(
            "SUPPORTED_COMPUTE_RUNTIME",
            "exec",
            "-T",
            "supervisor",
            "python",
            "-c",
            "import json,os,sys,torch; "
            "print(json.dumps({'python':sys.version.split()[0],'torch':torch.__version__,"
            "'uid':os.getuid(),'torch_cuda':torch.version.cuda}))",
        )
        version = object_json(json.loads(runtime))
        require(
            version["python"].startswith("3.12.")
            and version["torch"].split("+")[0] == "2.6.0"
            and version["torch_cuda"] is None
            and type(version["uid"]) is int
            and version["uid"] > 0,
            "UNSUPPORTED_COMPUTE_RUNTIME",
        )
        self.report["compute_runtime"] = {
            "python": safe(version["python"]),
            "torch": version["torch"],
            "uid": version["uid"],
        }
        self.report["runtime_image_ids"] = {}
        for service in sorted(SERVICES | set(WORKERS)):
            (cid,) = self.command("RUNTIME_CONTAINER", "ps", "-aq", service).splitlines()
            state = self.run(
                "RUNTIME_IMAGE",
                ["docker", "inspect", "--format", "{{.Image}} {{.State.Status}}", safe(cid)],
                seconds=10,
            ).split()
            image_id, status = state
            require(
                image_id.startswith("sha256:")
                and len(image_id) == 71
                and status == ("exited" if service in {"minio-init", "migrate"} else "running"),
                "RUNTIME_CONTAINER_STATE",
            )
            self.report["runtime_image_ids"][service] = safe(image_id)

    def admin(self, tenant: str, password: str, users: list[str]) -> None:
        role_grants = {**GRANTS, "source_manager": SOURCE_MANAGER_GRANTS}
        permissions = sorted({permission for name in users for permission in role_grants[name]})
        self.env["APP_IDENTITY_DATABASE_URL"] = operator_identity_url(
            env_values((self.work / ".env.ml").read_text())
        )
        try:
            self.command(
                "TENANT_ADMIN_SETUP",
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
                "c2-admin",
                "--password-stdin",
                *(item for permission in permissions for item in ("--permission", permission)),
                data=password + "\n",
            )
        finally:
            self.env.pop("APP_IDENTITY_DATABASE_URL")

    def bind_native_identities(
        self, tenant_id: str, source_manager_id: str, producer_id: str
    ) -> dict[str, Path]:
        """Bind disposable exact-source policies to the real provisioned test identities."""
        require(self.native_materialized is not None, "NATIVE_PROVIDER_CONFIG_REQUIRED")
        return bind_disposable_native_identities(
            self.native_materialized,
            tenant_id=tenant_id,
            source_manager_id=source_manager_id,
            producer_id=producer_id,
        )

    def register_source(self, tenant: str, role: str) -> dict[str, Any]:
        output = self.command(
            "FILE_SOURCE_ENROLLMENT",
            "exec",
            "-T",
            "ingestion-worker",
            "python",
            "-m",
            "bootstrap.ingestion_cli",
            "register-source",
            "--tenant-id",
            tenant,
            "--definition-path",
            f"/app/ingestion-input/{role}.json",
        )
        return object_json(json.loads(output))

    def verify_snapshot(self, tenant: str, snapshot: str, manifest: str) -> dict[str, Any]:
        output = self.command(
            "RAW_SNAPSHOT_VERIFICATION",
            "exec",
            "-T",
            "ingestion-worker",
            "python",
            "-m",
            "bootstrap.ingestion_cli",
            "verify-snapshot",
            "--tenant-id",
            tenant,
            "--snapshot-id",
            snapshot,
            "--manifest-digest",
            manifest,
        )
        return object_json(json.loads(output))

    def publish_contract(self, binding: str, token: str) -> dict[str, Any]:
        identity = publisher_identity_environment(env_values((self.work / ".env.ml").read_text()))

        token_path = self.runtime / ".c2-token"
        review_path = self.runtime / ".c2-review.json"
        try:
            with token_path.open("x", encoding="utf-8") as stream:
                stream.write(token + "\n")
            with review_path.open("x", encoding="utf-8") as stream:
                json.dump(REVIEW, stream)
            self.env.update(identity)
            result = self.command(
                "TECHNICAL_PUBLICATION",
                "run",
                "--rm",
                "--no-deps",
                "-T",
                "-e",
                "APP_IDENTITY_DATABASE_URL",
                "-e",
                "APP_JWT_SECRET",
                "supervisor",
                "python",
                "-m",
                "bootstrap.prediction_contract_cli",
                "--binding-id",
                binding,
                "--token-file",
                "/app/var/.c2-token",
                "--review-file",
                "/app/var/.c2-review.json",
                seconds=90,
            )
            return object_json(json.loads(result))
        finally:
            for key in identity:
                self.env.pop(key, None)
            token_path.unlink(missing_ok=True)
            review_path.unlink(missing_ok=True)

    def cleanup(self) -> None:
        if self.started:
            self.command("COMPOSE_TEARDOWN", "down", "--volumes", "--remove-orphans", seconds=150)
            label = f"label=com.docker.compose.project={self.project}"
            for resource, flag in (("ps", "-aq"), ("volume", "ls"), ("network", "ls")):
                cmd = ["docker", resource, flag, "--filter", label]
                if resource != "ps":
                    cmd.append("--quiet")
                require(
                    not self.run("PROJECT_RESOURCES", cmd, seconds=15).strip(),
                    "COMPOSE_RESOURCES_REMAIN",
                )
        shutil.rmtree(self.work)

    def diagnose(self) -> None:
        # Retain status and known safe failure codes only. Raw role logs may contain secrets.
        try:
            status = self.command("FAILED_SERVICE_STATUS", "ps", "-a", "--format", "json")
            self.report["failed_service_states"] = service_states(status)
            logs = self.command("FAILED_SERVICE_LOG_CHECK", "logs", "--no-color", "--tail", "30")
            if "no space left on device" in logs.lower():
                self.report.update(
                    status="BLOCKED",
                    failure={
                        **self.report["failure"],
                        "category": "RESOURCE_LIMITATION",
                        "code": "COMPOSE_STORAGE_EXHAUSTED",
                    },
                )
        except (Failure, ValueError, KeyError):
            self.report["failed_service_diagnostics"] = "unavailable"


def client(stack: ExitStack, origin: str, token: str | None = None) -> httpx.Client:
    headers = {"Authorization": "Bearer " + token} if token else {}
    return stack.enter_context(
        httpx.Client(
            base_url=origin,
            headers=headers,
            timeout=15,
            trust_env=False,
            follow_redirects=False,
        )
    )


def exercise(stack: Stack, ports: list[int], report: dict[str, Any]) -> None:
    management, gateway, tracking = [f"http://127.0.0.1:{port}" for port in ports]
    tenant, foreign = stack.project, stack.project + "-foreign"
    dataset_id, endpoint = "dataset-" + stack.project, "endpoint-" + stack.project
    policy = json.loads(stack.env["ML_EBM_QUALITY_POLICY_JSON"])
    report["evaluation_policy"] = {"version": policy["policy_version"], "digest": digest(policy)}
    with ExitStack() as clients:
        with scenario(report, "S01"):
            stack.startup()
            manager = client(clients, management)
            prediction_api = client(clients, gateway)
            flow = client(clients, tracking)
            wait_ready(flow, "/health", readiness_json=False)
            contract_hashes = {}
            for role, api in (("management", manager), ("prediction-gateway", prediction_api)):
                wait_ready(api, "/health/ready")
                info = public(api, "GET", WEB + "/platform/info")
                match(
                    info, {"service": role, "openapi_url": "/openapi.json"}, "HTTP_SERVICE_IDENTITY"
                )
                document = api.get(info["openapi_url"])
                require(
                    document.status_code == 200 and document.json()["openapi"].startswith("3.1."),
                    "HTTP_OPENAPI_CONTRACT",
                )
                contract_hashes[role] = digest(document.json())
            report["openapi_document_digests"] = contract_hashes

        role_grants = {**GRANTS, "source_manager": SOURCE_MANAGER_GRANTS}
        tenant_roles = (
            [*GRANTS, "source_manager"]
            if stack.provider_mode == "native-cross-provider"
            else list(GRANTS)
        )
        roles: dict[str, httpx.Client] = {}
        actors: dict[str, str] = {}
        reviewer_token = ""
        for scope, names in ((tenant, tenant_roles), (foreign, ["predictor"])):
            password = secrets.token_urlsafe(24)
            stack.admin(scope, password, names)
            admin = client(clients, management, login(manager, scope, "c2-admin", password))
            for name in names:
                password = secrets.token_urlsafe(24)
                public(
                    admin,
                    "POST",
                    WEB + "/identity/register",
                    201,
                    json={
                        "username": name,
                        "password": password,
                        "permissions": sorted(role_grants[name]),
                    },
                )
                token = login(manager, scope, name, password)
                principal_client = client(clients, management, token)
                identity = public(principal_client, "GET", WEB + "/identity/me")
                match(
                    identity,
                    {
                        "tenant_id": scope,
                        "username": name,
                        "permissions": sorted(role_grants[name]),
                    },
                    "ROLE_ISOLATION",
                )
                if scope == tenant:
                    actors[name] = safe(identity["user_id"])
                if name == "reviewer":
                    reviewer_token = token
                key = "foreign" if scope == foreign else name
                roles[key] = (
                    client(clients, gateway, token) if name == "predictor" else principal_client
                )
                if name == "predictor":
                    url_request(principal_client, "GET", WEB + "/datasets", 403)
        require(len(set(actors.values())) == len(tenant_roles), "DISTINCT_SYNTHETIC_ACTORS")
        report["actors"] = actors
        producer = roles["producer"]
        if stack.provider_mode == "native-cross-provider":
            assert stack.native_provider_config is not None
            stack.bind_native_identities(tenant, actors["source_manager"], actors["producer"])
            definitions = native_provider_sources(
                roles["source_manager"],
                tenant,
                actors["producer"],
                stack.native_provider_config["sources"],
                report,
            )
            snapshots = ingest(
                producer,
                definitions,
                lambda sid, value: stack.verify_snapshot(tenant, sid, value),
                report,
            )
            dataset, held_out = build_dataset(
                producer,
                snapshots,
                stack.runtime,
                tenant,
                dataset_id,
                report,
                builder_spec=NATIVE_BUILDER,
                input_schema=NATIVE_INPUT_SCHEMA,
            )
        else:
            definitions = fixture_sources(stack.inbox, tenant, actors["producer"])
            for role, definition, _ in definitions:
                match(
                    stack.register_source(tenant, role),
                    {
                        "source_id": definition.source_id,
                        "version": "v1",
                        "configuration_digest": definition.configuration_digest,
                    },
                    "ENROLLED_SOURCE",
                )
            snapshots = ingest(
                producer,
                definitions,
                lambda sid, value: stack.verify_snapshot(tenant, sid, value),
                report,
            )
            dataset, held_out = build_dataset(
                producer, snapshots, stack.runtime, tenant, dataset_id, report
            )
        binding = train(
            producer,
            dataset,
            policy,
            report,
            tracking_origin=tracking,
            bundle_cache=stack.work / "bundle-readback",
        )
        reviewer = roles["reviewer"]
        deployer = roles["deployer"]
        approval = governance(
            producer,
            reviewer,
            deployer,
            binding,
            dataset,
            held_out,
            policy,
            actors["reviewer"],
            tenant,
            endpoint,
            report,
        )
        with scenario(report, "S10"):
            published = stack.publish_contract(binding["binding_id"], reviewer_token)
            contract = public(
                reviewer, "GET", f"{WEB}/model_registry/bindings/{binding['binding_id']}/contract"
            )
            match(
                contract,
                {
                    "binding_id": binding["binding_id"],
                    "manifest_digest": binding["manifest_digest"],
                    "status": "complete",
                    "usage": REVIEW,
                    "usage_revision": published["usage_revision"],
                },
                "VERIFIED_TECHNICAL_CONTRACT",
            )
            contract_digest = digest(
                [
                    "prediction-contract-v1",
                    binding["binding_id"],
                    binding["manifest_digest"],
                    contract["contract"],
                ]
            )
            match(contract, {"contract_digest": contract_digest}, "TECHNICAL_CONTRACT_DIGEST")
            report["technical_contract"] = {
                "digest": contract_digest,
                "usage_revision": contract["usage_revision"],
            }
        deploy_and_predict(
            deployer,
            roles["predictor"],
            roles["foreign"],
            binding,
            approval["approval_id"],
            contract_digest,
            endpoint,
            report,
        )
        require(len(report["idempotency"]) == 4, "IDEMPOTENCY_EVIDENCE_INCOMPLETE")
        assemble_distributed_lineage(
            report,
            require_native_providers=(stack.provider_mode == "native-cross-provider"),
        )
        report["scenarios"]["S15"] = {
            "status": "PASS",
            "verified": "admission_replay_and_conflicts",
            "referenced_regression": "nonidempotent transport-loss readback; no retry",
        }


def interrupted(_signal: int, _frame: object) -> None:
    raise KeyboardInterrupt


def failure(report: dict[str, Any], stage: str, error: BaseException) -> None:
    failed = next(
        (name for name, entry in report["scenarios"].items() if entry["status"] == "FAIL"),
        None,
    )
    category = FAILURE_CATEGORIES.get(failed, stage) if failed else stage
    if failed == "S07":
        category = {
            "training": "TRAINING_FAILURE",
            "model_binding": "MODEL_BINDING_VERIFICATION_FAILURE",
            "model_bundle": "MODEL_BUNDLE_VERIFICATION_FAILURE",
        }.get(report["scenarios"][failed].get("stage"), category)
    code = str(error) if isinstance(error, Failure) else type(error).__name__
    if code.endswith("_STORAGE_EXHAUSTED"):
        category = "RESOURCE_LIMITATION"
    report.update(
        status="BLOCKED" if category in {"ENVIRONMENT_BLOCKER", "RESOURCE_LIMITATION"} else "FAIL",
        failure={"category": category, "scenario": failed, "code": code},
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--report", type=Path, required=True, help="New JSON path outside the checkout"
    )
    parser.add_argument("--management-port", type=int, default=18010)
    parser.add_argument("--gateway-port", type=int, default=18011)
    parser.add_argument(
        "--mlflow-port",
        type=int,
        choices=(BUNDLED_MLFLOW_PORT,),
        default=BUNDLED_MLFLOW_PORT,
        help="Reserved loopback port allowed by the bundled tracker",
    )
    parser.add_argument(
        "--check-config", action="store_true", help="Render only; start no services"
    )
    parser.add_argument(
        "--provider-mode",
        choices=("file", "native-cross-provider"),
        default="file",
        help="Input acquisition mode: default File Batch reference or native Oracle FDC + S3 Wafer",
    )
    parser.add_argument(
        "--native-provider-config",
        type=Path,
        default=None,
        help="Approved private JSON file for --provider-mode native-cross-provider",
    )
    args = parser.parse_args()
    if args.report.resolve().is_relative_to(ROOT):
        parser.error("--report must be outside the checkout")
    native_cfg: dict[str, Any] | None = None
    if args.provider_mode == "native-cross-provider":
        if args.native_provider_config is None:
            parser.error("--native-provider-config is required for native-cross-provider mode")
        try:
            native_cfg = _read_private_json(args.native_provider_config)
        except Failure as err:
            parser.error(f"Invalid private --native-provider-config: {err.code}")
    os.umask(0o077)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, interrupted)
    for name in tuple(os.environ):
        if name.startswith("MLFLOW_"):
            del os.environ[name]
    os.environ.update(MLFLOW_HTTP_REQUEST_TIMEOUT="5", MLFLOW_HTTP_REQUEST_MAX_RETRIES="1")
    project = "ml-c2-" + secrets.token_hex(8)
    report: dict[str, Any] = {
        "report_version": "ebm-public-api-c2-v1",
        "fixture_version": (
            "ebm-native-cross-provider-ten-lot-v1"
            if args.provider_mode == "native-cross-provider"
            else "ebm-canonical-ten-lot-v1"
        ),
        "provider_mode": args.provider_mode,
        "test_seed": SPLIT_SEED,
        "project": project,
        "execution_profile": (
            "compose-ebm-native-cross-provider-http"
            if args.provider_mode == "native-cross-provider"
            else "compose-ebm-public-http"
        ),
        "started_at": datetime.now(UTC).isoformat(),
        "production_accepted": False,
        "status": "NOT_RUN",
        "scenarios": {name: {"status": "NOT_RUN"} for name in SCENARIOS},
    }
    ports = [args.management_port, args.gateway_port, args.mlflow_port]
    with args.report.open("x", encoding="utf-8") as destination:
        work = None
        stack = None
        stage = "ENVIRONMENT_BLOCKER"
        try:
            git_id = git_candidate_identity(ROOT)
            report["source_revision"] = git_id["candidate_sha"]
            report["git_tree_id"] = git_id["git_tree_id"]
            require(os.getuid() > 0, "RUN_AS_NON_ROOT")
            if not args.check_config:
                status = subprocess.check_output(
                    ["git", "status", "--porcelain"],
                    cwd=ROOT,
                    text=True,
                    timeout=10,
                )
                require(not status, "QUALIFICATION_REQUIRES_CLEAN_CHECKOUT")
                check_ports(ports)
            work = Path(tempfile.mkdtemp(prefix=f".{project}-", dir=args.report.absolute().parent))
            stack = Stack(
                work,
                project,
                ports,
                report,
                provider_mode=args.provider_mode,
                native_provider_config=native_cfg,
                check_config_only=args.check_config,
            )
            stack.configure()
            report["compose_config"] = "PASS"
            if not args.check_config:
                stage = "TEST_HARNESS_DEFECT"
                exercise(stack, ports, report)
                require(
                    all(report["scenarios"][name]["status"] == "PASS" for name in SCENARIOS[:-1]),
                    "MANDATORY_SCENARIO_INCOMPLETE",
                )
                report["status"] = "PASS"
        except (KeyboardInterrupt, Exception) as error:
            # Do not serialize exception text, URLs, process arguments or response bodies.
            failure(report, stage, error)
            if stack and stack.started and report["failure"]["scenario"] == "S01":
                stack.diagnose()
        finally:
            try:
                if stack:
                    stack.cleanup()
                elif work:
                    shutil.rmtree(work)
                report["cleanup"] = "PASS"
            except (OSError, Failure) as error:
                report.update(status="FAIL", cleanup="FAIL", cleanup_error=type(error).__name__)
            if not args.check_config:
                report["scenarios"]["S20"] = {"status": report["cleanup"]}
            report["completed_at"] = datetime.now(UTC).isoformat()
            report["evidence_sha256"] = evidence_sha256(report)
            json.dump(report, destination, indent=2, allow_nan=False)
            destination.write("\n")
    print(
        json.dumps({"status": report["status"], "cleanup": report["cleanup"], "project": project})
    )
    return {"PASS": 0, "NOT_RUN": 0, "BLOCKED": 2, "FAIL": 1}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
