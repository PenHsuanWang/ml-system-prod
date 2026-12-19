"""Offline setup contracts and renderers for the existing Compose profiles."""

from __future__ import annotations

import json
import os
import re
import secrets
import ssl
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from bootstrap.deployment_entrypoint import DEPLOYMENT_PRIVATE_KEYS, REQUIRED
from bootstrap.init_files import (
    PrivateFiles,
    SetupError,
    absolute_path,
    compose_env_key,
    env_values,
    merge_env,
    no_links,
    read_regular,
)
from bootstrap.ml_config import MLSettings
from bootstrap.mlflow_deployment_auth import (
    AUTH_DIR_KEYS,
    CA_NAME,
    DYNAMIC_KEYS,
    DYNAMIC_ROLES,
    READER_DYNAMIC,
    READER_KEYS,
    SECRET_NAME,
    WRITER_DYNAMIC,
    WRITER_KEYS,
    expected_material,
    reserved_dynamic_key,
    role_auth_keys,
    validate_private_material,
    validate_role_auth,
)
from bootstrap.provider_configuration import CAPABILITIES, ProviderConfiguration, configuration_name
from src.config.identity import identity_database_url
from src.domain.ml import Actor
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.ingestion.adapters.databricks_contract import (
    parse_connections,
    parse_templates,
)
from src.infrastructure.ingestion.adapters.source_approval import DatabricksSourceApproval
from src.infrastructure.mlflow.auth import decode_client_secret
from src.infrastructure.mlflow.environment import validate_production_network

ROLES = tuple(role for role in REQUIRED if role != "serving")
POSTGRES_ROLE_PASSWORDS = (
    "ML_DB_MIGRATOR_PASSWORD",
    "ML_DB_RUNTIME_PASSWORD",
    "ML_IDENTITY_MANAGEMENT_PASSWORD",
    "ML_IDENTITY_OPERATOR_PASSWORD",
    "ML_IDENTITY_GATEWAY_PASSWORD",
    "ML_IDENTITY_SERVING_PASSWORD",
    "ML_IDENTITY_BUILDER_PASSWORD",
)
LOCAL_PASSWORDS = (
    "ML_DB_PASSWORD",
    *POSTGRES_ROLE_PASSWORDS,
    "MLFLOW_DB_PASSWORD",
    "ML_MQ_PASSWORD",
    "ML_S3_PASSWORD",
)
HYBRID_PASSWORDS = (
    "ML_DB_PASSWORD",
    *POSTGRES_ROLE_PASSWORDS,
    "ML_MQ_PASSWORD",
    "ML_REDIS_PASSWORD",
)
ROLE_SQL_INPUTS = {
    "migrate": ("ML_DATABASE_URL", "ML_MIGRATION_DATABASE_URL"),
    "management": ("APP_IDENTITY_DATABASE_URL", "ML_MANAGEMENT_IDENTITY_DATABASE_URL"),
    "operator": ("APP_IDENTITY_DATABASE_URL", "ML_OPERATOR_IDENTITY_DATABASE_URL"),
    "control": ("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL", "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"),
    "gateway": ("APP_IDENTITY_DATABASE_URL", "ML_GATEWAY_IDENTITY_DATABASE_URL"),
    "dataset-build-worker": ("APP_IDENTITY_DATABASE_URL", "ML_BUILDER_IDENTITY_DATABASE_URL"),
    "contract-publisher": ("APP_IDENTITY_DATABASE_URL", "ML_GATEWAY_IDENTITY_DATABASE_URL"),
}
HYBRID_KEYS = frozenset(
    {
        *HYBRID_PASSWORDS,
        "ML_HYBRID_PROJECT",
        "ML_FRONTEND_PORT",
        "ML_FRONTEND_CONTRACTS_ROOT",
        "ML_DATASET_BUILD_CPUS",
        "ML_DATASET_BUILD_MEMORY",
        "ML_CATALOG_CONFIG_DIR",
        "ML_CATALOG_CONNECTIONS_CONFIG",
        "ML_CATALOG_POLICY_CONFIG",
        "ML_DISCOVERY_CLIENT_SECRET_FILE",
    }
)
DISCOVERY_SECRET_PATH = "/run/secrets/discovery_client_secret"
OAUTH_CONTAINER_PATH = "/run/secrets/databricks_client_secret"
DATABRICKS_ENV_KEYS = frozenset(
    {
        "ML_DATABRICKS_ENABLED",
        "ML_DATABRICKS_CONFIG_DIR",
        "ML_DATABRICKS_CONNECTIONS_CONFIG",
        "ML_DATABRICKS_SOURCES_CONFIG",
        "ML_DATABRICKS_POLICY_CONFIG",
        "ML_DATABRICKS_POLICY_FILE",
        "ML_DATABRICKS_CLIENT_SECRET_FILE",
        "DATABRICKS_TOKEN",
    }
)
SOURCE_CONFIG_FILES = frozenset({"connections.json", "sources.json", "access-policy.json"})
CATALOG_CONFIG_FILES = frozenset({"connections.json", "policy.json"})
INGESTION_ENV_KEYS = DATABRICKS_ENV_KEYS | {"ML_INGESTION_INPUT_DIR"}


def single_line(value: str) -> str:
    if not value or len(value.encode()) > 16384 or any(c in value for c in "\x00\r\n"):
        raise SetupError("A nonempty single-line value is required.")
    return value


def connection_uri(value: str, schemes: set[str]) -> str:
    single_line(value)
    if any(c.isspace() for c in value):
        raise SetupError("Connection URIs cannot contain unescaped whitespace.")
    try:
        parsed = urlsplit(value)
        if (
            parsed.scheme not in schemes
            or not parsed.hostname
            or (parsed.port is not None and not 1 <= parsed.port <= 65535)
        ):
            raise ValueError
    except ValueError:
        raise SetupError("Connection scheme, hostname or port is invalid.") from None
    return value


def https_uri(value: str) -> str:
    connection_uri(value, {"https"})
    parsed = urlsplit(value)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SetupError("HTTPS endpoints cannot contain credentials, query or fragment.")
    return value


def credential(value: str) -> str:
    if not 1 <= len(value) <= 4096 or any(not 33 <= ord(c) <= 126 for c in value):
        raise SetupError("Use 1..4096 visible ASCII characters for this credential.")
    return value


def jwt_secret(value: str) -> str:
    single_line(value)
    if len(value.encode()) < 32:
        raise SetupError("JWT signing material must contain at least 32 bytes.")
    return value


def load_object(data: bytes) -> dict[str, Any]:
    def unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in pairs:
            if key in result:
                raise SetupError("Duplicate JSON keys are not allowed.")
            result[key] = value
        return result

    try:
        value = json.loads(data, object_pairs_hook=unique)
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (ValueError, UnicodeError, RecursionError):
        raise SetupError("Expected a bounded JSON object.") from None


def json_bytes(value: dict[str, Any]) -> bytes:
    return (json.dumps(value, indent=2, allow_nan=False) + "\n").encode()


def example_environment(project: Path) -> dict[str, str]:
    values = env_values(read_regular(project / ".env.ml.production.example").decode())
    # Invalid release/path placeholders are never usable defaults.
    return {
        k: v for k, v in values.items() if "REPLACE" not in v and not v.startswith("/absolute/")
    }


def validate_production_env(keys: Iterable[str]) -> None:
    if any(
        compose_env_key(key) in DEPLOYMENT_PRIVATE_KEYS
        or (
            reserved_dynamic_key(compose_env_key(key))
            and compose_env_key(key) not in AUTH_DIR_KEYS.values()
        )
        for key in keys
    ):
        raise SetupError(
            "Production credentials belong only in private role JSON. Remove the private "
            "keys from .env.ml.production before setup."
        )


@dataclass(repr=False)
class SetupSpec:
    project: Path
    private: Path
    profile: str
    environment: dict[str, str] = field(default_factory=dict, repr=False)
    connections: dict[str, Any] | None = field(default=None, repr=False)
    templates: dict[str, Any] = field(default_factory=dict, repr=False)
    source_policy_enabled: bool = True
    source_policy: dict[str, Any] = field(
        default_factory=lambda: {"contract": "databricks-access-v1", "grants": []}, repr=False
    )
    oauth_secret: str | None = field(default=None, repr=False)
    private_values: dict[str, str] = field(default_factory=dict, repr=False)
    existing_roles: dict[str, dict[str, str]] = field(default_factory=dict, repr=False)
    changed_private: set[str] = field(default_factory=set, repr=False)
    mlflow_material: dict[str, dict[str, bytes]] = field(default_factory=dict, repr=False)
    discovery_connections: dict[str, Any] | None = field(default=None, repr=False)
    discovery_policy: dict[str, Any] = field(default_factory=dict, repr=False)
    discovery_secret: str | None = field(default=None, repr=False)
    providers: dict[str, ProviderConfiguration] = field(default_factory=dict, repr=False)
    manage_provider_selection: bool = False


@dataclass(frozen=True)
class LocalUpgradeAssessment:
    state: str
    had_existing_env: bool
    missing_role_passwords: tuple[str, ...]
    empty_password_keys: tuple[str, ...]
    missing_bootstrap_password: bool

    @property
    def requires_upgrade_preflight(self) -> bool:
        return self.had_existing_env and (
            bool(self.missing_role_passwords)
            or bool(self.empty_password_keys)
            or self.missing_bootstrap_password
        )


def assess_local_upgrade(
    existing: Mapping[str, str],
    *,
    had_existing_env: bool,
    password_keys: tuple[str, ...],
) -> LocalUpgradeAssessment:
    """Classify offline local dotenv state without making claims about persisted volumes."""
    if not had_existing_env:
        return LocalUpgradeAssessment(
            state="fresh",
            had_existing_env=False,
            missing_role_passwords=(),
            empty_password_keys=(),
            missing_bootstrap_password=False,
        )
    empty = tuple(key for key in password_keys if key in existing and existing[key] == "")
    missing_roles = tuple(key for key in POSTGRES_ROLE_PASSWORDS if not existing.get(key))
    missing_bootstrap = not bool(existing.get("ML_DB_PASSWORD"))
    if empty:
        state = "empty_passwords"
    elif missing_roles or missing_bootstrap:
        state = "legacy_missing_roles"
    else:
        state = "complete"
    return LocalUpgradeAssessment(
        state=state,
        had_existing_env=True,
        missing_role_passwords=missing_roles,
        empty_password_keys=empty,
        missing_bootstrap_password=missing_bootstrap,
    )


def validate_existing_local_passwords(
    existing: Mapping[str, str], password_keys: tuple[str, ...]
) -> None:
    """Reject empty or non-URL-safe saved local passwords without silently rewriting them."""
    for key in password_keys:
        if key not in existing:
            continue
        value = existing[key]
        if value == "":
            raise SetupError(
                "Existing password fields cannot be empty; restore the retained credential "
                "or remove the blank entry before setup."
            )
        if not re.fullmatch(r"[A-Za-z0-9._~-]{1,256}", value):
            raise SetupError(
                "Local Compose passwords must be URL-safe; do not rewrite existing credentials."
            )


@dataclass(repr=False)
class SetupPlan:
    outputs: dict[Path, bytes] = field(repr=False)
    directories: tuple[Path, ...]
    compose_files: tuple[str, ...]
    env_files: tuple[str, ...]
    pending_sources: bool
    upgrade_assessment: LocalUpgradeAssessment | None = None


def role_configurations(spec: SetupSpec) -> dict[str, dict[str, str]]:
    result = {}
    for role in ROLES:
        role_sql = ROLE_SQL_INPUTS.get(role)
        required = set(REQUIRED[role])
        if role_sql is not None:
            required.add(role_sql[0])
        if role == "control":
            required.add("APP_JWT_SECRET")
        keys = required | role_auth_keys(role)
        previous = {
            k: v for k, v in spec.existing_roles.get(role, {}).items() if k != "APP_MONGO_URI"
        }
        if (
            role == "supervisor"
            and not (previous.keys() | spec.private_values.keys())
            & (WRITER_DYNAMIC | READER_DYNAMIC)
            and not previous.keys() & READER_KEYS
        ):
            keys -= READER_KEYS
        if set(previous) - keys:
            raise SetupError("Existing role file contains unsupported or overprivileged fields.")
        configuration = previous.copy()
        for group in (WRITER_KEYS, READER_KEYS):
            allowed = group & keys
            if allowed and (spec.changed_private & group or not configuration.keys() & group):
                configuration = {k: v for k, v in configuration.items() if k not in group}
                configuration.update({k: v for k, v in spec.private_values.items() if k in allowed})
        for key, value in spec.private_values.items():
            if key in required and (key not in configuration or key in spec.changed_private):
                configuration[key] = value
        if role_sql is not None:
            key, source = role_sql
            if source in spec.private_values:
                configuration[key] = spec.private_values[source]
        if not required <= set(configuration) or not set(configuration) <= keys:
            raise SetupError("Missing or unsupported role configuration fields.")
        try:
            validate_role_auth(configuration, role)
        except ValueError as error:
            raise SetupError(str(error)) from None
        for key, value in configuration.items():
            single_line(value)
            schemes = {
                "ML_DATABASE_URL": {"postgresql+psycopg"},
                "ML_RABBITMQ_URL": {"amqp", "amqps"},
                "ML_REDIS_URL": {"redis", "rediss"},
            }
            if key in schemes:
                connection_uri(value, schemes[key])
            if key in {"APP_IDENTITY_DATABASE_URL", "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"}:
                identity_database_url(value, setting=key)
            if key == "APP_JWT_SECRET":
                jwt_secret(value)
        if len(json_bytes(configuration)) > 65536:
            raise SetupError("Private role configuration exceeds 64 KiB.")
        result[role] = configuration
    application = urlsplit(result["management"]["ML_DATABASE_URL"])
    migration = urlsplit(result["migrate"]["ML_DATABASE_URL"])
    runtime = [
        urlsplit(config["ML_DATABASE_URL"]) for role, config in result.items() if role != "migrate"
    ]
    scoped = [
        urlsplit(result[role][key])
        for role, (key, _) in ROLE_SQL_INPUTS.items()
        if role not in {"migrate", "contract-publisher"}
    ]
    runtime_names = {unquote(uri.username or "") for uri in runtime}
    migration_name = unquote(migration.username or "")
    identity_names = {unquote(uri.username or "") for uri in scoped}
    if (
        any(
            (uri.hostname, uri.port or 5432, uri.path)
            != (application.hostname, application.port or 5432, application.path)
            for uri in [migration, *runtime, *scoped]
        )
        or "" in runtime_names
        or not migration_name
        or migration_name in runtime_names
        or len(identity_names) != len(scoped)
        or identity_names & (runtime_names | {migration_name})
    ):
        raise SetupError("Migration, runtime and Identity require distinct logins on one database.")
    return result


def _validate_external(spec: SetupSpec) -> None:
    values = spec.environment
    if (
        os.geteuid() == 0
        or values["ML_UID"] != str(os.geteuid())
        or values["ML_GID"] != str(os.getegid())
    ):
        raise SetupError(
            "Generate files as the non-root runtime UID/GID; setup does not sudo/chown."
        )
    release = values["ML_RELEASE_IMAGE"]
    if not re.fullmatch(r"[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}", release):
        raise SetupError("A pinned repository@sha256 release is required.")
    if values["ML_IMAGE_DIGEST"] != release.split("@", 1)[1]:
        raise SetupError("Release image and manifest digest must match.")
    if not re.fullmatch(r"[a-f0-9]{40}", values["ML_CODE_REVISION"]):
        raise SetupError("A complete approved 40-hex source revision is required.")
    https_uri(values["ML_EXTERNAL_MLFLOW_URI"])
    ca = absolute_path(values["ML_MLFLOW_CA_FILE"])
    read_regular(ca)
    ssl.create_default_context(cafile=str(ca))
    port_keys = (
        ("ML_FRONTEND_PORT",)
        if spec.profile == "hybrid"
        else ("ML_MANAGEMENT_PORT", "ML_PREDICTION_PORT")
    )
    for key in port_keys:
        if not values[key].isdigit() or not 1 <= int(values[key]) <= 65535:
            raise SetupError("Local ports must be integers in 1..65535.")
    if spec.profile == "external" and values["ML_MANAGEMENT_PORT"] == values["ML_PREDICTION_PORT"]:
        raise SetupError("Management and prediction ports must differ.")
    for key, value in values.items():
        if key.endswith("_CPUS"):
            if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value) or float(value) <= 0:
                raise SetupError("CPU limits must be positive finite numbers.")
        if key.endswith("_MEMORY") and not re.fullmatch(
            r"[1-9][0-9]*(?:[bkmg]|[KMGT]i?B?)?", value
        ):
            raise SetupError("Memory limits must be positive Compose size values.")
    mapping = {
        "ML_TRAINING_TIMEOUT_SECONDS": "training_timeout",
        "ML_QUEUE_TIMEOUT_SECONDS": "queue_timeout",
        "ML_CANCEL_GRACE_SECONDS": "cancel_grace",
        "ML_HEARTBEAT_SECONDS": "heartbeat_seconds",
        "ML_STALE_AFTER_SECONDS": "stale_after",
        "ML_IDEMPOTENCY_RETENTION_SECONDS": "retention_seconds",
        "ML_MAX_PENDING_JOBS_PER_TENANT": "max_pending",
        "ML_ACK_TIMEOUT_MS": "ack_timeout_ms",
    }
    MLSettings(
        database_url=spec.private_values["ML_DATABASE_URL"],
        environment="prod",
        tracker_backend="mlflow",
        code_revision=values["ML_CODE_REVISION"],
        image_digest=values["ML_IMAGE_DIGEST"],
        **{attribute: int(values[key]) for key, attribute in mapping.items()},
    ).validate()
    if any(
        int(values[k]) <= 0
        for k in ("ML_RUNTIME_PIDS_LIMIT", "ML_API_CONCURRENCY", "ML_GATEWAY_CONCURRENCY")
    ):
        raise SetupError("PID and concurrency limits must be positive integers.")
    timeout = float(values["ML_PREDICTION_TIMEOUT_SECONDS"])
    if not 0 < timeout < float("inf"):
        raise SetupError("Prediction timeout must be positive and finite.")
    if values.get("ML_EBM_QUALITY_POLICY_JSON"):
        from src.plugins.evaluation.ebm_v1 import EBMQualityPolicy

        policy = EBMQualityPolicy.from_dict(
            load_object(values["ML_EBM_QUALITY_POLICY_JSON"].encode())
        )
        if policy.policy_version == "ebm-unqualified-v1":
            raise SetupError("Reserved EBM quality policy version.")


def project_name(value: str) -> None:
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", value):
        raise SetupError("Use a unique Compose project name with lowercase letters and digits.")


def local_password(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9._~-]{1,256}", value):
        raise SetupError("Local Compose passwords must be URL-safe.")
    return value


def hybrid_connections(spec: SetupSpec) -> None:
    values = spec.environment
    for key in HYBRID_PASSWORDS:
        local_password(values[key])
    if len({values[key] for key in HYBRID_PASSWORDS}) != len(HYBRID_PASSWORDS):
        raise SetupError("Local services and PostgreSQL roles require distinct passwords.")

    def postgres(user: str, password: str) -> str:
        return f"postgresql+psycopg://{user}:{values[password]}@postgres:5432/ml"

    connections = {
        "ML_DATABASE_URL": postgres("ml_db_runtime", "ML_DB_RUNTIME_PASSWORD"),
        "ML_MIGRATION_DATABASE_URL": postgres("ml_db_migrator", "ML_DB_MIGRATOR_PASSWORD"),
        "ML_RABBITMQ_URL": f"amqp://ml:{values['ML_MQ_PASSWORD']}@rabbitmq:5672/",
        "ML_REDIS_URL": f"redis://:{values['ML_REDIS_PASSWORD']}@redis:6379/0",
    }
    for role, source in (
        ("management", "ML_MANAGEMENT_IDENTITY_DATABASE_URL"),
        ("operator", "ML_OPERATOR_IDENTITY_DATABASE_URL"),
        ("gateway", "ML_GATEWAY_IDENTITY_DATABASE_URL"),
        ("builder", "ML_BUILDER_IDENTITY_DATABASE_URL"),
        ("serving", "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"),
    ):
        connections[source] = postgres(
            f"ml_identity_{role}", f"ML_IDENTITY_{role.upper()}_PASSWORD"
        )
    spec.private_values.update(connections)
    spec.changed_private.update(connections)


def hybrid_contract_root(value: str, runtime: Path) -> Path:
    contracts = absolute_path(value)
    if contracts.is_relative_to(runtime) or runtime.is_relative_to(contracts):
        raise SetupError("Contract output must be outside shared runtime storage.")
    return contracts


def _configure_discovery(
    spec: SetupSpec, environment: dict[str, str], outputs: dict[Path, bytes]
) -> None:
    discovery = parse_connections(spec.discovery_connections or {})
    extraction = parse_connections(spec.connections or {})
    if (
        not discovery
        or any(
            str(connection.client_secret_file) != DISCOVERY_SECRET_PATH
            or any(connection.client_id == worker.client_id for worker in extraction.values())
            for connection in discovery.values()
        )
        or spec.discovery_secret in {spec.oauth_secret, environment.get("DATABRICKS_TOKEN")}
    ):
        raise SetupError("Discovery requires a separate OAuth identity and secret.")
    credential(spec.discovery_secret or "")
    policy = DatabricksDiscoveryPolicy(discovery, lambda: spec.discovery_policy)
    # The existing parser validates every grant before filtering by principal.
    policy.connections(Actor("setup-validation", "setup-validation", frozenset()))
    directory = spec.private / "discovery/config"
    check_config_directory(directory, CATALOG_CONFIG_FILES)
    outputs[directory / "connections.json"] = json_bytes(spec.discovery_connections or {})
    outputs[directory / "policy.json"] = json_bytes(spec.discovery_policy)
    secret = spec.private / "discovery/secrets/oauth-secret"
    outputs[secret] = (spec.discovery_secret or "").encode()
    environment["ML_CATALOG_CONFIG_DIR"] = str(directory)
    environment["ML_DISCOVERY_CLIENT_SECRET_FILE"] = str(secret)


def check_config_directory(path: Path, names: frozenset[str]) -> None:
    """Validate a dedicated initializer-owned configuration directory."""
    no_links(path)
    if not path.exists():
        return
    info = path.stat()
    if not path.is_dir() or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise SetupError("Use an owned configuration directory with mode 0700.")
    for entry in path.iterdir():
        if entry.name not in names:
            raise SetupError("Keep only the approved JSON files in the configuration directory.")
        read_regular(entry, private=True)


def build_plan(spec: SetupSpec, files: PrivateFiles) -> SetupPlan:
    if spec.profile not in {"compose", "external", "hybrid"}:
        raise SetupError("Unsupported setup profile.")
    hybrid = spec.profile == "hybrid"
    runtime = absolute_path(spec.project / spec.environment.get("ML_RUNTIME_ROOT", "var"))
    if spec.private.is_relative_to(runtime) or runtime.is_relative_to(spec.private):
        raise SetupError("Private configuration and runtime storage must be separate trees.")
    outputs: dict[Path, bytes] = {}
    directories = [runtime]
    compose = (
        ["compose.ml.yaml"] if spec.profile == "compose" else ["compose.ml.external-mlflow.yaml"]
    )
    env_paths = (
        [".env.ml"]
        if spec.profile == "compose"
        else [".env.ml.hybrid" if hybrid else ".env.ml.production"]
    )
    environment = dict(spec.environment)
    if (
        spec.profile == "compose"
        and spec.connections is None
        and "ML_INGESTION_INPUT_DIR" in environment
    ):
        input_path = absolute_path(environment["ML_INGESTION_INPUT_DIR"])
        if input_path.is_relative_to(runtime) or runtime.is_relative_to(input_path):
            raise SetupError("Approved ingestion inputs must be outside shared runtime storage.")
        directories.append(input_path)
        compose.append("compose.ml.ingestion.yaml")
        env_paths.append(".env.ml.ingestion")
    if spec.connections is not None:
        connections = parse_connections(spec.connections)
        templates = parse_templates(spec.templates)
        if any(t.connection_ref not in connections for t in templates.values()):
            raise SetupError("A source template references an unknown connection.")
        for connection in connections.values():
            if connection.access_token_env not in {None, "DATABRICKS_TOKEN"} or (
                connection.client_secret_file is not None
                and str(connection.client_secret_file) != OAUTH_CONTAINER_PATH
            ):
                raise SetupError(
                    "Connections must use the credential references mounted by this profile."
                )
        if spec.source_policy_enabled:
            DatabricksSourceApproval(
                connections, templates, lambda: spec.source_policy
            ).connections(Actor("setup-validation", "setup-validation", frozenset()))
        directory = spec.private / "databricks/config"
        check_config_directory(directory, SOURCE_CONFIG_FILES)
        outputs[directory / "connections.json"] = json_bytes(spec.connections)
        outputs[directory / "sources.json"] = json_bytes(spec.templates)
        outputs[directory / "access-policy.json"] = json_bytes(spec.source_policy)
        environment["ML_DATABRICKS_CONFIG_DIR"] = str(directory)
        environment["ML_DATABRICKS_POLICY_FILE"] = (
            "/app/config/databricks/access-policy.json" if spec.source_policy_enabled else ""
        )
        if any(c.access_token_env for c in connections.values()):
            credential(environment["DATABRICKS_TOKEN"])
            if spec.profile != "compose":
                environment["ML_DATABRICKS_CLIENT_SECRET_FILE"] = "/dev/null"
            else:
                environment.pop("ML_DATABRICKS_CLIENT_SECRET_FILE", None)
                compose.extend(["compose.ml.ingestion.yaml", "compose.ml.databricks-token.yaml"])
        else:
            credential(spec.oauth_secret or "")
            secret_path = spec.private / "databricks/secrets/oauth-secret"
            outputs[secret_path] = (spec.oauth_secret or "").encode()
            environment["ML_DATABRICKS_CLIENT_SECRET_FILE"] = str(secret_path)
            environment.pop("DATABRICKS_TOKEN", None)
            if spec.profile == "compose":
                compose.extend(["compose.ml.ingestion.yaml", "compose.ml.databricks.yaml"])
        if spec.profile == "compose":
            input_path = absolute_path(environment["ML_INGESTION_INPUT_DIR"])
            if input_path.is_relative_to(runtime) or runtime.is_relative_to(input_path):
                raise SetupError(
                    "Approved ingestion inputs must be outside shared runtime storage."
                )
            directories.append(input_path)
            env_paths.append(".env.ml.ingestion")
    if spec.discovery_connections is not None:
        _configure_discovery(spec, environment, outputs)
        compose.append("compose.ml.catalog.yaml")
        if spec.profile == "external":
            compose.append("compose.ml.prebuilt-management.yaml")
    if spec.profile != "compose":
        if not spec.connections:
            # The legacy external topology always binds these two targets.
            # Disabled acquisition mounts only an empty directory and /dev/null.
            inactive = spec.private / "databricks/disabled-config"
            check_config_directory(inactive, frozenset())
            directories.append(inactive)
            environment.update(
                ML_DATABRICKS_ENABLED="false",
                ML_DATABRICKS_CONFIG_DIR=str(inactive),
                ML_DATABRICKS_CLIENT_SECRET_FILE="/dev/null",
                ML_DATABRICKS_POLICY_FILE="",
            )
            environment.pop("DATABRICKS_TOKEN", None)
        else:
            environment["ML_DATABRICKS_ENABLED"] = "true"
        if hybrid:
            project_name(environment["ML_HYBRID_PROJECT"])
            validate_production_network(
                {
                    key: environment.get("ML_EXTERNAL_" + key, "")
                    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")
                }
            )
            if not environment.get("ML_EBM_QUALITY_POLICY_JSON"):
                raise SetupError("Hybrid requires an approved EBM quality policy.")
            hybrid_connections(spec)
            contracts = hybrid_contract_root(environment["ML_FRONTEND_CONTRACTS_ROOT"], runtime)
            roots = tuple(
                runtime / name for name in ("datasets", "executions", "raw-snapshots", "artifacts")
            )
            if contracts.is_relative_to(spec.private) or spec.private.is_relative_to(contracts):
                raise SetupError("Contract output must be separate from private configuration.")
            for path in (runtime, contracts):
                if path.is_relative_to(spec.project) and not path.is_relative_to(
                    spec.project / "var"
                ):
                    raise SetupError(
                        "Inside the checkout, generated runtime and contracts must be under var/."
                    )
            environment["ML_RUNTIME_ROOT"] = str(runtime)
            environment["ML_FRONTEND_CONTRACTS_ROOT"] = str(contracts)
            directories.extend((*roots, contracts))
            if spec.discovery_connections is None:
                for key in (
                    "ML_CATALOG_CONFIG_DIR",
                    "ML_CATALOG_CONNECTIONS_CONFIG",
                    "ML_CATALOG_POLICY_CONFIG",
                    "ML_DISCOVERY_CLIENT_SECRET_FILE",
                ):
                    environment.pop(key, None)
            compose.append("compose.ml.hybrid.yaml")
        _validate_external(spec)
        definitions = absolute_path(environment["ML_OPERATOR_DEFINITIONS_DIR"])
        if definitions.is_relative_to(runtime):
            raise SetupError("Operator definitions must be outside shared runtime storage.")
        if hybrid:
            contract_root = Path(environment["ML_FRONTEND_CONTRACTS_ROOT"])
            if definitions.is_relative_to(contract_root) or contract_root.is_relative_to(
                definitions
            ):
                raise SetupError("Keep operator definitions outside of the contract build context.")
            if definitions.is_relative_to(spec.project) and not definitions.is_relative_to(
                spec.project / ".local/ml-system"
            ):
                raise SetupError("Inside the checkout, operator definitions must be private.")
        directories.append(definitions)
        configurations = role_configurations(spec)
        scoped_secrets = set()
        for scope, directory_key in AUTH_DIR_KEYS.items():
            environment.pop(directory_key, None)
            required_material = {
                role: expected_material(configuration, scope)
                for role, configuration in configurations.items()
                if configuration.keys() & DYNAMIC_KEYS[scope]
            }
            if not required_material:
                continue
            # Compose mounts one identity for each scope; private role files must agree.
            if (
                required_material.keys() != DYNAMIC_ROLES[scope]
                or len(
                    {
                        tuple(
                            (key, configurations[role][key])
                            for key in sorted(DYNAMIC_KEYS[scope] & configurations[role].keys())
                        )
                        for role in required_material
                    }
                )
                != 1
            ):
                raise SetupError("Use one explicitly enrolled dynamic identity per MLflow scope.")
            directory = spec.private / "mlflow-auth" / scope
            if (
                directory == runtime
                or directory.is_relative_to(runtime)
                or runtime.is_relative_to(directory)
            ):
                raise SetupError(
                    "MLflow credential mounts must be separate from shared runtime storage."
                )
            check_config_directory(directory, frozenset({SECRET_NAME, CA_NAME}))
            if directory.exists() and directory.stat().st_mode & 0o077:
                raise SetupError("The MLflow credential directory must be private.")
            for name in next(iter(required_material.values())):
                path = directory / name
                previous = files.read(path)
                data = spec.mlflow_material.get(scope, {}).get(name, previous)
                if data is None:
                    raise SetupError("The selected MLflow credential files must be imported first.")
                validate_private_material(name, data)
                if name == SECRET_NAME:
                    secret = decode_client_secret(data)
                    if secret in scoped_secrets:
                        raise SetupError(
                            "MLflow reader and writer client secrets must be separate."
                        )
                    scoped_secrets.add(secret)
                if data != previous:
                    outputs[path] = data
            environment[directory_key] = str(directory)
            compose.append(f"compose.ml.mlflow-{scope}.yaml")
        for role, configuration in configurations.items():
            outputs[spec.private / "roles" / (role + ".json")] = json_bytes(configuration)
        environment["ML_DEPLOYMENT_CONFIG_DIR"] = str(spec.private / "roles")
    provider_env = {}
    provider_keys = {f"ML_{cap.upper().replace('-', '_')}_DIR" for cap in CAPABILITIES}
    if spec.manage_provider_selection:
        root = spec.private / "providers"
        outputs[root / "selection.json"] = json_bytes(dict.fromkeys(spec.providers, True))
        if spec.profile == "compose" and spec.providers:
            if any(cap.endswith("-acquisition") for cap in spec.providers):
                if "compose.ml.ingestion.yaml" not in compose:
                    # Use the existing worker envelope, with zero approved File Batch roots.
                    compose.append("compose.ml.ingestion.yaml")
                    env_paths.append(".env.ml.ingestion")
                    empty_input = spec.private / "providers/unused-input"
                    directories.append(empty_input)
                    environment["ML_INGESTION_INPUT_DIR"] = str(empty_input)
                    compose.append("compose.ml.native-source-only.yaml")
            compose.append("compose.ml.native-provider-runtime.yaml")
        for cap in CAPABILITIES:
            if cap not in spec.providers:
                continue
            value = spec.providers[cap]
            provider, scope = cap.split("-")
            directory = root / provider / scope
            name = configuration_name(cap)
            check_config_directory(directory / "config", frozenset({name, "policy.json"}))
            check_config_directory(directory / "secrets", frozenset(value.secrets))
            outputs[directory / "config" / name] = json_bytes(value.metadata)
            outputs[directory / "config/policy.json"] = json_bytes(value.policy)
            for filename, data in value.secrets.items():
                outputs[directory / "secrets" / filename] = data
            compose.append(f"compose.ml.{cap}.yaml")
            provider_env[f"ML_{cap.upper().replace('-', '_')}_DIR"] = str(directory)
        outputs = {
            path: data
            for path, data in outputs.items()
            if not path.is_relative_to(root) or files.read(path) != data
        }
        environment.update(provider_env)
    for key in (
        "ML_DATABRICKS_CONNECTIONS_CONFIG",
        "ML_DATABRICKS_SOURCES_CONFIG",
        "ML_DATABRICKS_POLICY_CONFIG",
        "ML_CATALOG_CONNECTIONS_CONFIG",
        "ML_CATALOG_POLICY_CONFIG",
    ):
        environment.pop(key, None)
    if spec.profile == "compose":
        local = {
            k: environment[k] for k in (*LOCAL_PASSWORDS, "APP_JWT_SECRET", "ML_UID", "ML_GID")
        }
        if "OTEL_EXPORTER_OTLP_ENDPOINT" in environment:
            local["OTEL_EXPORTER_OTLP_ENDPOINT"] = environment["OTEL_EXPORTER_OTLP_ENDPOINT"]
        if spec.discovery_connections is not None:
            for key in ("ML_CATALOG_CONFIG_DIR", "ML_DISCOVERY_CLIENT_SECRET_FILE"):
                local[key] = environment[key]
        values = {".env.ml": {**local, **provider_env}}
        if "ML_INGESTION_INPUT_DIR" in environment:
            values[".env.ml.ingestion"] = {
                k: v for k, v in environment.items() if k in INGESTION_ENV_KEYS
            }
    else:
        values = {env_paths[0]: environment}
    managed = {
        ".env.ml": provider_keys | {"ML_CATALOG_CONFIG_DIR", "ML_DISCOVERY_CLIENT_SECRET_FILE"},
        ".env.ml.ingestion": INGESTION_ENV_KEYS,
        ".env.ml.production": DATABRICKS_ENV_KEYS | provider_keys | set(AUTH_DIR_KEYS.values()),
        ".env.ml.hybrid": DATABRICKS_ENV_KEYS
        | HYBRID_KEYS
        | provider_keys
        | set(AUTH_DIR_KEYS.values())
        | {"MLFLOW_DB_PASSWORD", "ML_S3_PASSWORD"},
    }
    for name, updates in values.items():
        path = spec.project / name
        original = files.read(path)
        obsolete = managed.get(name, frozenset()) - updates.keys()
        merged = merge_env(original.decode() if original else "", updates, remove=obsolete)
        if name in {".env.ml.production", ".env.ml.hybrid"}:
            validate_production_env(env_values(merged))
        outputs[path] = merged.encode()
    for path in outputs:
        files.read(path)
    return SetupPlan(
        outputs,
        tuple(directories),
        tuple(compose),
        tuple(env_paths),
        spec.connections is not None and not spec.templates,
    )


def local_defaults(existing: dict[str, str]) -> dict[str, str]:
    validate_existing_local_passwords(existing, LOCAL_PASSWORDS)
    existing_credentials = {*LOCAL_PASSWORDS, "APP_JWT_SECRET"} - {"ML_DB_PASSWORD"}
    if not existing.get("ML_DB_PASSWORD") and any(existing.get(k) for k in existing_credentials):
        raise SetupError(
            "Existing configuration is missing ML_DB_PASSWORD; restore the retained bootstrap "
            "password before setup."
        )
    result = {k: existing.get(k) or secrets.token_hex(24) for k in LOCAL_PASSWORDS}
    # These interpolate into URIs as well as server passwords in the original Compose.
    if any(not re.fullmatch(r"[A-Za-z0-9._~-]{1,256}", value) for value in result.values()):
        raise SetupError(
            "Local Compose passwords must be URL-safe; do not rewrite existing credentials."
        )
    if len({result[k] for k in POSTGRES_ROLE_PASSWORDS}) != len(POSTGRES_ROLE_PASSWORDS):
        raise SetupError("Local PostgreSQL roles require distinct passwords.")
    if "APP_JWT_SECRET" in existing and existing["APP_JWT_SECRET"] == "":
        raise SetupError(
            "Existing APP_JWT_SECRET cannot be empty; restore the retained signing secret "
            "or remove the blank entry before setup."
        )
    result.update(
        APP_JWT_SECRET=jwt_secret(existing.get("APP_JWT_SECRET") or secrets.token_hex(32)),
        ML_UID=str(os.geteuid()),
        ML_GID=str(os.getegid()),
    )
    if os.geteuid() == 0:
        raise SetupError("Run setup as a non-root runtime user.")
    return result
