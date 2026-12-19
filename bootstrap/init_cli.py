"""Interactive, offline setup for bundled, external and Hybrid Compose."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import secrets
import shlex
import sys
import warnings
from collections.abc import Callable, Set
from functools import partial
from pathlib import Path
from typing import Any, NoReturn

from bootstrap.init_config import (
    CATALOG_CONFIG_FILES,
    DATABRICKS_ENV_KEYS,
    DISCOVERY_SECRET_PATH,
    HYBRID_KEYS,
    HYBRID_PASSWORDS,
    INGESTION_ENV_KEYS,
    LOCAL_PASSWORDS,
    OAUTH_CONTAINER_PATH,
    ROLE_SQL_INPUTS,
    ROLES,
    SOURCE_CONFIG_FILES,
    LocalUpgradeAssessment,
    SetupPlan,
    SetupSpec,
    assess_local_upgrade,
    build_plan,
    check_config_directory,
    connection_uri,
    credential,
    example_environment,
    https_uri,
    hybrid_contract_root,
    jwt_secret,
    load_object,
    local_defaults,
    local_password,
    project_name,
    single_line,
    validate_existing_local_passwords,
    validate_production_env,
)
from bootstrap.init_files import (
    PrivateFiles,
    SetupError,
    absolute_path,
    env_values,
    no_links,
    read_regular,
    referenced_keys,
)
from bootstrap.init_providers import load_providers
from bootstrap.mlflow_deployment_auth import (
    AUTH_DIR_KEYS,
    AUTH_ROOT,
    CA_NAME,
    DYNAMIC_KEYS,
    SECRET_NAME,
    validate_private_material,
)
from src.domain.ingestion.models import identifier
from src.domain.ml import MLError
from src.infrastructure.ingestion.adapters.databricks_contract import (
    parse_connections,
    parse_templates,
)


class Cancelled(Exception):
    pass


class SetupArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        self.exit(2, "Invalid setup arguments. Use --help; secrets belong in hidden prompts.\n")


def _uri(schemes: set[str]) -> Callable[[str], str]:
    return lambda value: connection_uri(value, schemes)


class Prompt:
    def ask(
        self,
        label: str,
        default: str | None = None,
        *,
        secret: bool = False,
        validate: Callable[[str], object] = single_line,
        allow_empty: bool = False,
    ) -> str:
        suffix = (
            (" [Enter keeps stored/generated value]" if secret else f" [{default}]")
            if default
            else ""
        )
        while True:
            if secret:
                with warnings.catch_warnings():
                    warnings.simplefilter("error", getpass.GetPassWarning)
                    value = getpass.getpass(label + suffix + ": ")
            else:
                value = input(label + suffix + ": ").strip()
            value = value if value else default or ""
            if not value and allow_empty:
                return ""
            try:
                validate(value)
                return value
            except (SetupError, MLError, ValueError, TypeError, OSError):
                print("Invalid value for this field; please try again.", file=sys.stderr)

    def choose(self, label: str, options: tuple[str, ...], default: str) -> str:
        def validate(value: str) -> None:
            if value.lower() not in options:
                raise SetupError("Choose one of the listed options.")

        return self.ask(
            label + " (" + "/".join(options) + ")",
            default,
            validate=validate,
        ).lower()

    def yes(self, label: str, *, default: bool = False) -> bool:
        return self.choose(label, ("y", "n"), "y" if default else "n") == "y"


def _saved_environment(files: PrivateFiles, path: Path, managed: Set[str]) -> dict[str, str]:
    original = files.read(path)
    if original:
        text = original.decode()
        if referenced_keys(text) & managed:
            raise SetupError(
                "Resolve variable references in managed settings before initialization."
            )
        return env_values(text)
    return {}


def _config_directory(
    saved: dict[str, str], key: str, legacy_keys: tuple[str, ...], names: frozenset[str]
) -> Path | None:
    value = saved.get(key)
    if not value:
        return None
    if any(saved.get(legacy) for legacy in legacy_keys):
        raise SetupError("Resolve conflicting legacy file paths and the configuration directory.")
    path = absolute_path(value)
    if not path.is_dir():
        raise SetupError("Create or restore the approved configuration directory first.")
    check_config_directory(path, names)
    return path


def _saved_json(
    files: PrivateFiles, fallback: Path, approved: Path | None = None, *, output: Path | None = None
) -> dict[str, Any]:
    if approved is not None:
        try:
            content = (
                files.read(approved) if approved == output else read_regular(approved, private=True)
            )
            if content is None:
                raise FileNotFoundError
            return load_object(content)
        except FileNotFoundError:
            raise SetupError(
                "A configured JSON file is missing. Restore it before migration."
            ) from None
    content = files.read(fallback)
    return load_object(content) if content is not None else {}


def _approved_json(directory: Path | None, name: str, legacy: str | None) -> Path | None:
    if directory is not None:
        return directory / name
    return absolute_path(legacy) if legacy and legacy != "/dev/null" else None


def _saved_oauth(files: PrivateFiles, root: Path, configured: str | None) -> bytes | None:
    if configured and configured != "/dev/null":
        path = absolute_path(configured)
        if path != root / "secrets/oauth-secret":
            return read_regular(path, private=True)
        content = files.read(path)
        if content is None:
            raise SetupError("Restore the configured OAuth secret before migration.")
        return content
    current = files.read(root / "secrets/oauth-secret")
    return current if current is not None else files.read(root / "oauth-secret")


def _sources(prompt: Prompt, alias: str, previous: dict[str, Any]) -> dict[str, Any]:
    mode = prompt.choose(
        "Source templates",
        ("runtime", "keep", "import", "create", "empty"),
        "keep" if previous else "runtime",
    )
    if mode == "runtime":
        return previous
    if mode == "keep":
        return previous
    if mode == "empty":
        return {}
    if mode == "import":

        def approved(value: str) -> dict[str, Any]:
            result = load_object(read_regular(absolute_path(value)))
            parse_templates(result)
            return result

        value = prompt.ask("Approved sources JSON file", validate=approved)
        return approved(value)
    ref = prompt.ask("Template reference", "approved-source-v1", validate=identifier)
    table = [
        prompt.ask(
            label,
            validate=lambda v: (
                bool(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", v))
                or (_ for _ in ()).throw(ValueError())
            ),
        )
        for label in ("Catalog", "Schema", "Table")
    ]
    delta = prompt.ask(
        "Fixed Delta version",
        validate=lambda v: 0 <= int(v) < 2**63 or (_ for _ in ()).throw(ValueError()),
    )
    projection = []
    while True:
        name = prompt.ask(
            "Projection column name",
            validate=lambda v: (
                bool(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", v))
                or (_ for _ in ()).throw(ValueError())
            ),
        )
        kind = prompt.choose(
            "Column type",
            ("boolean", "integer", "float", "decimal", "string", "date", "timestamp", "binary"),
            "string",
        )
        projection.append({"name": name, "type": kind})
        if len(projection) >= 128 or not prompt.yes("Add another projection column?"):
            break
    result = {
        ref: {
            "connection_ref": alias,
            "table": table,
            "delta_version": int(delta),
            "projection": projection,
            "predicates": [],
        }
    }
    parse_templates(result)
    return result


def _databricks(
    spec: SetupSpec, files: PrivateFiles, prompt: Prompt, saved: dict[str, str]
) -> None:
    root = spec.private / "databricks"
    directory = _config_directory(
        saved,
        "ML_DATABRICKS_CONFIG_DIR",
        (
            "ML_DATABRICKS_CONNECTIONS_CONFIG",
            "ML_DATABRICKS_SOURCES_CONFIG",
            "ML_DATABRICKS_POLICY_CONFIG",
        ),
        SOURCE_CONFIG_FILES,
    )
    previous = _saved_json(
        files,
        root / "connections.json",
        _approved_json(
            directory, "connections.json", saved.get("ML_DATABRICKS_CONNECTIONS_CONFIG")
        ),
        output=root / "config/connections.json",
    )
    if len(previous) > 1:
        raise SetupError(
            "This wizard manages one Warehouse connection; "
            "retain multi-connection configurations manually."
        )
    if previous:
        parse_connections(previous)
    alias = prompt.ask(
        "Databricks connection reference",
        next(iter(previous), "warehouse-main"),
        validate=identifier,
    )
    current: dict[str, Any] = next(iter(previous.values()), {})
    mode = prompt.choose(
        "Databricks authentication",
        ("oauth", "token"),
        "token" if "access_token_env" in current else "oauth",
    )
    connection = dict(
        server_hostname=current.get("server_hostname", ""), http_path=current.get("http_path", "")
    )

    def valid_connection(key: str, value: str) -> None:
        single_line(value)
        candidate = {**connection, key: value, "access_token_env": "DATABRICKS_TOKEN"}
        # Validate each field independently while the other has not been entered yet.
        candidate.setdefault("server_hostname", "")
        candidate.setdefault("http_path", "")
        if not candidate["server_hostname"]:
            candidate["server_hostname"] = "dbc-approved.cloud.databricks.com"
        if not candidate["http_path"]:
            candidate["http_path"] = "/sql/1.0/warehouses/0"
        parse_connections({alias: candidate})

    for key, label in (
        ("server_hostname", "Workspace hostname (without https://)"),
        ("http_path", "Warehouse HTTP path"),
    ):
        connection[key] = prompt.ask(
            label, connection[key] or None, validate=partial(valid_connection, key)
        )
    if mode == "token":
        connection["access_token_env"] = "DATABRICKS_TOKEN"
        spec.environment["DATABRICKS_TOKEN"] = prompt.ask(
            "Databricks access token",
            saved.get("DATABRICKS_TOKEN"),
            secret=True,
            validate=credential,
        )
    else:
        connection["client_id"] = prompt.ask(
            "OAuth client ID",
            current.get("client_id"),
            validate=lambda v: parse_connections(
                {alias: {**connection, "client_id": v, "client_secret_file": OAUTH_CONTAINER_PATH}}
            ),
        )
        connection["client_secret_file"] = OAUTH_CONTAINER_PATH
        secret = _saved_oauth(files, root, saved.get("ML_DATABRICKS_CLIENT_SECRET_FILE"))
        spec.oauth_secret = prompt.ask(
            "OAuth client secret",
            secret.decode().rstrip("\r\n") if secret else None,
            secret=True,
            validate=credential,
        )
    spec.connections = {alias: connection}
    prior_sources = _saved_json(
        files,
        root / "sources.json",
        _approved_json(directory, "sources.json", saved.get("ML_DATABRICKS_SOURCES_CONFIG")),
        output=root / "config/sources.json",
    )
    spec.templates = _sources(prompt, alias, prior_sources)
    spec.source_policy_enabled = not previous or bool(saved.get("ML_DATABRICKS_POLICY_FILE"))
    policy = _approved_json(
        directory, "access-policy.json", saved.get("ML_DATABRICKS_POLICY_CONFIG")
    )
    legacy_policy = saved.get("ML_DATABRICKS_POLICY_CONFIG")
    if policy is not None and (
        spec.source_policy_enabled
        or policy.exists()
        or legacy_policy not in {None, "", "/dev/null"}
    ):
        spec.source_policy = _saved_json(
            files, root / "access-policy.json", policy, output=root / "config/access-policy.json"
        )
    elif spec.source_policy_enabled:
        previous_policy = files.read(root / "access-policy.json")
        if previous and (
            previous_policy is None or saved.get("ML_DATABRICKS_POLICY_CONFIG") == "/dev/null"
        ):
            raise SetupError("Restore the enabled Databricks access policy before migration.")
        if previous_policy is not None:
            spec.source_policy = load_object(previous_policy)
    if spec.profile == "hybrid":
        approved = prompt.ask(
            "Approved extraction access policy JSON (blank keeps current)", allow_empty=True
        )
        if approved:
            spec.source_policy = load_object(read_regular(absolute_path(approved)))
            spec.source_policy_enabled = True
    if spec.profile == "compose":
        spec.environment["ML_INGESTION_INPUT_DIR"] = str(
            absolute_path(
                prompt.ask(
                    "Approved input directory (outside runtime storage)",
                    saved.get("ML_INGESTION_INPUT_DIR", str(spec.private / "ingestion-input")),
                    validate=absolute_path,
                )
            )
        )


def _discovery(spec: SetupSpec, files: PrivateFiles, prompt: Prompt, saved: dict[str, str]) -> None:
    if not prompt.yes(
        "Enable governed Catalog discovery?",
        default=bool(saved.get("ML_CATALOG_CONFIG_DIR") or saved.get("ML_CATALOG_POLICY_CONFIG")),
    ):
        return
    root = spec.private / "discovery"
    directory = _config_directory(
        saved,
        "ML_CATALOG_CONFIG_DIR",
        ("ML_CATALOG_CONNECTIONS_CONFIG", "ML_CATALOG_POLICY_CONFIG"),
        CATALOG_CONFIG_FILES,
    )
    for field, filename, key, label in (
        (
            "discovery_connections",
            "connections.json",
            "ML_CATALOG_CONNECTIONS_CONFIG",
            "Approved discovery OAuth connections JSON",
        ),
        (
            "discovery_policy",
            "policy.json",
            "ML_CATALOG_POLICY_CONFIG",
            "Approved discovery policy JSON",
        ),
    ):
        previous = _saved_json(
            files,
            root / filename,
            _approved_json(directory, filename, saved.get(key)),
            output=root / "config" / filename,
        )
        selected = prompt.ask(
            label,
            allow_empty=bool(previous),
            validate=lambda v: load_object(read_regular(absolute_path(v))),
        )
        setattr(
            spec,
            field,
            load_object(read_regular(absolute_path(selected))) if selected else previous,
        )
    assert spec.discovery_connections is not None
    if len(spec.discovery_connections) != 1:
        raise SetupError("This wizard configures one dedicated discovery OAuth connection.")
    connection = next(iter(spec.discovery_connections.values()))
    if (
        not isinstance(connection, dict)
        or connection.get("client_secret_file") != DISCOVERY_SECRET_PATH
    ):
        raise SetupError(
            "The discovery connection must reference /run/secrets/discovery_client_secret."
        )
    previous_secret = _saved_oauth(files, root, saved.get("ML_DISCOVERY_CLIENT_SECRET_FILE"))
    spec.discovery_secret = prompt.ask(
        "Discovery OAuth secret",
        previous_secret.decode() if previous_secret else None,
        secret=True,
        validate=credential,
    )


def _external(spec: SetupSpec, files: PrivateFiles, prompt: Prompt, saved: dict[str, str]) -> None:
    public = spec.environment
    hybrid = spec.profile == "hybrid"
    public["ML_RELEASE_IMAGE"] = prompt.ask(
        "Approved release image@sha256",
        saved.get("ML_RELEASE_IMAGE"),
        validate=lambda v: (
            bool(re.fullmatch(r"[A-Za-z0-9._:/-]+@sha256:[a-f0-9]{64}", v))
            or (_ for _ in ()).throw(ValueError())
        ),
    )
    public["ML_IMAGE_DIGEST"] = public["ML_RELEASE_IMAGE"].split("@", 1)[1]
    public["ML_CODE_REVISION"] = prompt.ask(
        "Approved image source revision (40 hex)",
        saved.get("ML_CODE_REVISION"),
        validate=lambda v: (
            bool(re.fullmatch(r"[a-f0-9]{40}", v)) or (_ for _ in ()).throw(ValueError())
        ),
    )
    public["ML_EXTERNAL_MLFLOW_URI"] = prompt.ask(
        "MLflow HTTPS endpoint", saved.get("ML_EXTERNAL_MLFLOW_URI"), validate=https_uri
    )
    public["ML_MLFLOW_CA_FILE"] = str(
        absolute_path(
            prompt.ask(
                "Approved MLflow CA PEM file",
                saved.get("ML_MLFLOW_CA_FILE"),
                validate=lambda v: read_regular(absolute_path(v)),
            )
        )
    )
    public["ML_RUNTIME_ROOT"] = str(
        absolute_path(
            prompt.ask(
                "Runtime storage directory",
                saved.get(
                    "ML_RUNTIME_ROOT", str(spec.project / ("var/hybrid" if hybrid else "var"))
                ),
                validate=absolute_path,
            )
        )
    )
    public["ML_OPERATOR_DEFINITIONS_DIR"] = str(
        absolute_path(
            prompt.ask(
                "Operator SourceDefinition directory",
                saved.get(
                    "ML_OPERATOR_DEFINITIONS_DIR", str(spec.private / "operator-definitions")
                ),
                validate=absolute_path,
            )
        )
    )
    public.update(ML_UID=str(os.geteuid()), ML_GID=str(os.getegid()))
    if hybrid:
        public["ML_HYBRID_PROJECT"] = prompt.ask(
            "Unique Compose project name",
            saved.get("ML_HYBRID_PROJECT") or "ml-hybrid-" + secrets.token_hex(4),
            validate=project_name,
        )
        runtime = Path(public["ML_RUNTIME_ROOT"])
        contract_root = saved.get("ML_FRONTEND_CONTRACTS_ROOT")
        if contract_root:
            try:
                hybrid_contract_root(contract_root, runtime)
            except SetupError:
                print("Choose a separate contract directory. Existing bundles stay in place.")
                contract_root = None
        public["ML_FRONTEND_CONTRACTS_ROOT"] = prompt.ask(
            "Contract export parent directory (outside shared runtime storage)",
            contract_root or str(runtime.parent / (runtime.name + "-contracts")),
            validate=lambda value: hybrid_contract_root(value, runtime),
        )
        for proxy in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
            key = "ML_EXTERNAL_" + proxy
            public[key] = prompt.ask(key, saved.get(key), allow_empty=True)
        validate_existing_local_passwords(saved, HYBRID_PASSWORDS)
        existing_hybrid_markers = {
            *HYBRID_PASSWORDS,
            "ML_HYBRID_PROJECT",
            "ML_DEPLOYMENT_CONFIG_DIR",
        } - {"ML_DB_PASSWORD"}
        if not saved.get("ML_DB_PASSWORD") and any(saved.get(k) for k in existing_hybrid_markers):
            raise SetupError(
                "Existing Hybrid configuration is missing ML_DB_PASSWORD; restore the retained "
                "bootstrap password before setup."
            )
        for key in HYBRID_PASSWORDS:
            public[key] = prompt.ask(
                key, saved.get(key) or secrets.token_hex(24), secret=True, validate=local_password
            )
    for key in ("ML_FRONTEND_PORT",) if hybrid else ("ML_MANAGEMENT_PORT", "ML_PREDICTION_PORT"):
        public[key] = prompt.ask(
            key,
            public[key],
            validate=lambda v: 1 <= int(v) <= 65535 or (_ for _ in ()).throw(ValueError()),
        )
    if prompt.yes("Review resource, concurrency and deadline defaults (not capacity approval)?"):
        for key in sorted(public):
            if key.endswith(("_CPUS", "_MEMORY", "_SECONDS", "_MS")) or key in {
                "ML_RUNTIME_PIDS_LIMIT",
                "ML_API_CONCURRENCY",
                "ML_GATEWAY_CONCURRENCY",
                "ML_MAX_PENDING_JOBS_PER_TENANT",
                "ML_QUEUE_NAME",
            }:
                public[key] = prompt.ask(key, public[key])
    policy = prompt.ask(
        "Approved EBM policy JSON file (blank keeps current policy)"
        if hybrid
        else "Approved EBM policy JSON file (blank retains current/unqualified policy)",
        allow_empty=not hybrid or bool(public.get("ML_EBM_QUALITY_POLICY_JSON")),
        validate=lambda v: load_object(read_regular(absolute_path(v))),
    )
    if policy:
        public["ML_EBM_QUALITY_POLICY_JSON"] = json.dumps(
            load_object(read_regular(absolute_path(policy)))
        )
    previous_values: dict[str, str] = {}
    for role in ROLES:
        alternate = (
            absolute_path(saved["ML_DEPLOYMENT_CONFIG_DIR"]) / (role + ".json")
            if saved.get("ML_DEPLOYMENT_CONFIG_DIR")
            else None
        )
        previous = _saved_json(files, spec.private / "roles" / (role + ".json"), alternate)
        if any(not isinstance(k, str) or not isinstance(v, str) for k, v in previous.items()):
            raise SetupError("Private role fields must be nonempty strings.")
        spec.existing_roles[role] = previous
        for key, value in previous.items():
            previous_values.setdefault(key, value)
    for key, schemes, label in (
        ("ML_DATABASE_URL", {"postgresql+psycopg"}, "App PostgreSQL URI"),
        ("ML_RABBITMQ_URL", {"amqp", "amqps"}, "RabbitMQ URI"),
        ("ML_REDIS_URL", {"redis", "rediss"}, "Redis URI"),
    ):
        if hybrid:
            continue
        spec.private_values[key] = prompt.ask(
            label + " (hidden; changing updates roles)",
            spec.existing_roles.get("management", {}).get(key) or previous_values.get(key),
            secret=True,
            validate=_uri(schemes),
        )
    if not hybrid:
        for role, (key, setting) in ROLE_SQL_INPUTS.items():
            if role == "contract-publisher":
                continue
            spec.private_values[setting] = prompt.ask(
                f"{role} PostgreSQL URI (hidden)",
                spec.existing_roles.get(role, {}).get(key),
                secret=True,
                validate=_uri({"postgresql+psycopg"}),
            )
    spec.private_values["APP_JWT_SECRET"] = prompt.ask(
        "JWT signing secret",
        previous_values.get("APP_JWT_SECRET") or secrets.token_hex(32),
        secret=True,
        validate=jwt_secret,
    )
    spec.changed_private = {
        k for k, v in spec.private_values.items() if previous_values.get(k) != v
    }
    for prefix, scope in (
        ("MLFLOW_TRACKING_", "writer"),
        ("ML_SERVING_MLFLOW_", "reader"),
    ):
        label = f"MLflow {scope}"
        dynamic_keys = DYNAMIC_KEYS[scope]
        token_key = prefix + "TOKEN"
        username_key = prefix + "USERNAME"
        password_key = prefix + "PASSWORD"
        saved_mode = "token" if previous_values.get(token_key) else "basic"
        saved_keys: tuple[str, ...] = (
            (token_key,) if saved_mode == "token" else (username_key, password_key)
        )
        saved_credentials = next(
            (
                values
                for values in spec.existing_roles.values()
                if all(values.get(key) for key in saved_keys)
            ),
            None,
        )
        saved_dynamic = {k: v for k, v in previous_values.items() if k in dynamic_keys}
        if saved_dynamic:
            saved_credentials = saved_dynamic
            saved_keys = tuple(saved_dynamic)
        mode = prompt.choose(
            label + " authentication",
            ("keep", "basic", "token", "dynamic")
            if saved_credentials
            else ("basic", "token", "dynamic"),
            "keep" if saved_credentials else saved_mode,
        )
        if mode == "keep" and saved_credentials is not None:
            # Use one stored credential set as the default for roles without credentials.
            spec.private_values.update({key: saved_credentials[key] for key in saved_keys})
            continue
        if mode == "dynamic":
            _import_mlflow_profile(spec, files, prompt, scope, saved_dynamic)
            continue
        if mode == "token":
            spec.private_values[token_key] = prompt.ask(
                label + " token", previous_values.get(token_key), secret=True
            )
            spec.changed_private.add(token_key)
        else:
            spec.private_values[username_key] = prompt.ask(
                label + " username", previous_values.get(username_key)
            )
            spec.private_values[password_key] = prompt.ask(
                label + " password", previous_values.get(password_key), secret=True
            )
            spec.changed_private.update((username_key, password_key))


def _import_mlflow_profile(
    spec: SetupSpec, files: PrivateFiles, prompt: Prompt, scope: str, saved: dict[str, str]
) -> None:
    label = f"MLflow {scope}"
    prefix = f"ML_MLFLOW_{scope.upper()}_"
    target = AUTH_ROOT / scope
    for suffix, description, validator in (
        ("OAUTH_ENDPOINT", "OAuth endpoint", https_uri),
        ("JWT_ENDPOINT", "JWT exchange endpoint", https_uri),
        ("CLIENT_ID", "client ID", single_line),
    ):
        key = prefix + suffix
        spec.private_values[key] = prompt.ask(
            f"{label} {description}", saved.get(key), secret=True, validate=validator
        )
    proxy = prompt.ask(
        f"{label} exchange proxy (enter direct to remove a saved proxy)",
        saved.get(prefix + "PROXY"),
        secret=True,
        allow_empty=True,
    )
    if proxy and proxy != "direct":
        spec.private_values[prefix + "PROXY"] = proxy

    def load(value: str, name: str) -> bytes:
        path = absolute_path(value)
        runtime = absolute_path(spec.environment["ML_RUNTIME_ROOT"])
        if path.is_relative_to(runtime):
            raise SetupError("MLflow private inputs must be outside runtime storage.")
        data = files.read(path)
        if data is None:
            raise SetupError("The private input file must already exist.")
        validate_private_material(name, data)
        return data

    secret = prompt.ask(
        f"{label} private client-secret file",
        secret=True,
        validate=lambda value: load(value, SECRET_NAME),
    )
    ca = prompt.ask(
        f"{label} private exchange CA file (blank retains saved CA, system uses system trust)",
        secret=True,
        allow_empty=True,
        validate=lambda value: None if value == "system" else load(value, CA_NAME),
    )
    spec.mlflow_material[scope] = {SECRET_NAME: load(secret, SECRET_NAME)}
    spec.private_values[prefix + "SECRET_FILE"] = str(target / SECRET_NAME)
    if ca and ca != "system":
        spec.mlflow_material[scope][CA_NAME] = load(ca, CA_NAME)
        spec.private_values[prefix + "CA_FILE"] = str(target / CA_NAME)
    elif not ca and prefix + "CA_FILE" in saved:
        spec.private_values[prefix + "CA_FILE"] = saved[prefix + "CA_FILE"]
    spec.changed_private.update(DYNAMIC_KEYS[scope])


def configure(
    project: Path,
    private: Path,
    profile: str,
    prompt: Prompt,
    *,
    provider_config: Path | None = None,
    without_databricks: bool = False,
    databricks_discovery: bool = False,
) -> SetupPlan:
    if os.geteuid() == 0:
        raise SetupError("Run setup as a non-root runtime user.")
    no_links(private)
    if private.is_relative_to(project) and not private.is_relative_to(project / ".local/ml-system"):
        raise SetupError(
            "Inside the checkout use .local/ml-system; custom private roots must be outside it."
        )
    if private.exists() and (
        not private.is_dir()
        or private.stat().st_uid != os.geteuid()
        or private.stat().st_mode & 0o077
    ):
        raise SetupError("The private output directory must be owned by this user with mode 0700.")
    if not (project / "pyproject.toml").is_file() or not (project / "compose.ml.yaml").is_file():
        raise SetupError("Select the repository checkout with --project-dir.")
    files = PrivateFiles(project)
    spec = SetupSpec(project, private, profile)
    external_keys = (
        set(env_values(read_regular(project / ".env.ml.production.example").decode()))
        | DATABRICKS_ENV_KEYS
        | set(AUTH_DIR_KEYS.values())
    )
    if profile == "hybrid":
        external_keys |= HYBRID_KEYS
    runtime_keys = (
        "ML_RUNTIME_ROOT",
        "ML_FRONTEND_VAR_DIR",
        "ML_ACCEPTANCE_VAR_DIR",
        "C2_RUNTIME_DIR",
    )
    local_keys = {
        *runtime_keys,
        *LOCAL_PASSWORDS,
        "APP_JWT_SECRET",
        "ML_UID",
        "ML_GID",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "ML_CATALOG_CONFIG_DIR",
        "ML_DISCOVERY_CLIENT_SECRET_FILE",
    }
    primary_env_path = (
        project
        / {"compose": ".env.ml", "external": ".env.ml.production", "hybrid": ".env.ml.hybrid"}[
            profile
        ]
    )
    saved = _saved_environment(
        files,
        primary_env_path,
        local_keys if profile == "compose" else external_keys,
    )
    had_existing_env = files.originals[primary_env_path] is not None
    upgrade_assessment: LocalUpgradeAssessment | None = None
    if profile == "compose":
        upgrade_assessment = assess_local_upgrade(
            saved, had_existing_env=had_existing_env, password_keys=LOCAL_PASSWORDS
        )
    elif profile == "hybrid":
        upgrade_assessment = assess_local_upgrade(
            saved, had_existing_env=had_existing_env, password_keys=HYBRID_PASSWORDS
        )
    if profile == "compose":
        spec.environment = local_defaults(saved)
        otlp = prompt.ask(
            "Optional OTLP HTTP collector URL",
            saved.get("OTEL_EXPORTER_OTLP_ENDPOINT"),
            allow_empty=True,
            validate=lambda v: connection_uri(v, {"http", "https"}),
        )
        spec.environment["OTEL_EXPORTER_OTLP_ENDPOINT"] = otlp
        ingestion = _saved_environment(
            files, project / ".env.ml.ingestion", INGESTION_ENV_KEYS | set(runtime_keys)
        )
        if ingestion.get("ML_INGESTION_INPUT_DIR") == str(private / "providers/unused-input"):
            ingestion.pop("ML_INGESTION_INPUT_DIR")
        if not without_databricks and prompt.yes(
            "Configure Databricks ingestion?",
            default=bool(
                ingestion.get("ML_DATABRICKS_CONFIG_DIR")
                or ingestion.get("ML_DATABRICKS_CONNECTIONS_CONFIG")
            ),
        ):
            _databricks(spec, files, prompt, ingestion)
        elif prompt.yes(
            "Configure File Batch ingestion?", default=bool(ingestion.get("ML_INGESTION_INPUT_DIR"))
        ):
            spec.environment["ML_INGESTION_INPUT_DIR"] = str(
                absolute_path(
                    prompt.ask(
                        "Approved input directory (outside runtime storage)",
                        ingestion.get("ML_INGESTION_INPUT_DIR", str(private / "ingestion-input")),
                        validate=absolute_path,
                    )
                )
            )
        # Compose applies the ingestion dotenv last when that overlay is selected.
        effective = (
            {**saved, **ingestion} if "ML_INGESTION_INPUT_DIR" in spec.environment else saved
        )
        for key in runtime_keys:
            if effective.get(key):
                spec.environment["ML_RUNTIME_ROOT"] = effective[key]
                break
    else:
        validate_production_env(saved)
        defaults = example_environment(project)
        if profile == "hybrid":
            defaults.update(
                ML_FRONTEND_PORT="18080", ML_DATASET_BUILD_CPUS="1", ML_DATASET_BUILD_MEMORY="2g"
            )
        spec.environment = {**defaults, **{k: v for k, v in saved.items() if k in external_keys}}
        _external(spec, files, prompt, saved)
        if not without_databricks and (
            saved.get("ML_DATABRICKS_ENABLED") != "false"
            or prompt.yes("Enable Databricks acquisition?", default=False)
        ):
            _databricks(spec, files, prompt, saved)
    if databricks_discovery or profile == "hybrid" or saved.get("ML_CATALOG_CONFIG_DIR"):
        _discovery(spec, files, prompt, saved)
    spec.manage_provider_selection = (
        provider_config is not None or (private / "providers/selection.json").exists()
    )
    if spec.manage_provider_selection:
        spec.providers = load_providers(private, files, provider_config)
        print("Approved provider capabilities:", ", ".join(sorted(spec.providers)) or "none")
    plan = build_plan(spec, files)
    plan.upgrade_assessment = upgrade_assessment
    print("\nPlanned private outputs (contents hidden):")
    for path in sorted(plan.outputs):
        print("  " + str(path))
    print("Runtime UID/GID:", os.geteuid(), os.getegid())
    choices = {}
    for path in plan.outputs:
        if files.originals[path] is not None:
            answer = prompt.choose(
                "Existing file " + str(path), ("overwrite", "backup", "cancel"), "cancel"
            )
            if answer == "cancel":
                raise Cancelled
            choices[path] = answer
        else:
            choices[path] = "overwrite"
    if not prompt.yes("Write these files now?"):
        raise Cancelled
    backups = files.write(
        plan.outputs, choices, plan.directories, backup_directory=private / "backups"
    )
    print("Private configuration written with mode 0600. Backups:", len(backups))
    if plan.pending_sources:
        print(
            "Connection configured; no extraction source is configured. "
            "Register sources through the Management API after startup. "
            "Deployment-owned access grants must be configured first."
        )
    if spec.connections is not None or "ML_INGESTION_INPUT_DIR" in spec.environment:
        print("Next: register a reviewed SourceDefinition before submitting ingestion.")
    command = ["docker", "compose"]
    if profile == "hybrid":
        command += ["--project-name", spec.environment["ML_HYBRID_PROJECT"]]
    for name in plan.env_files:
        command += ["--env-file", name]
    if profile == "compose" and len(plan.env_files) > 1:
        command += ["--profile", "ingestion"]
    for name in plan.compose_files:
        command += ["-f", name]
    preflight_cmd = ["python", "-m", "scripts.verify_local_upgrade", "--profile", profile]
    if profile == "hybrid":
        preflight_cmd += ["--project-name", spec.environment["ML_HYBRID_PROJECT"]]
    for name in plan.env_files:
        preflight_cmd += ["--env-file", name]
    if profile == "compose" and len(plan.env_files) > 1:
        preflight_cmd += ["--compose-profile", "ingestion"]
    for name in plan.compose_files:
        preflight_cmd += ["--compose-file", name]

    if upgrade_assessment is not None and upgrade_assessment.requires_upgrade_preflight:
        missing_names = [
            *(("ML_DB_PASSWORD",) if upgrade_assessment.missing_bootstrap_password else ()),
            *upgrade_assessment.missing_role_passwords,
        ]
        print(
            "\nUpgrade warning: existing configuration was missing required PostgreSQL "
            "role configuration fields (" + ", ".join(missing_names) + ")."
        )
        print(
            "New configuration fields were prepared, but existing persisted PostgreSQL "
            "passwords have not been changed and required roles may still be missing in "
            "an already-initialized volume."
        )
        print(
            "Retain existing PostgreSQL volumes (do not remove volumes) and run the "
            "read-only upgrade preflight before starting application services; explicit "
            "role enrollment and migration may be required."
        )
        print("Next, from the selected project directory:")
        print(shlex.join([*command, "config", "--quiet"]))
        print(shlex.join(preflight_cmd))
        print(
            "Existing-volume enrollment and migration procedure: "
            "docs/deployment/postgresql-identity-cutover.md#existing-local-application-volume"
        )
        return plan

    print("Next, from the selected project directory:")
    print(shlex.join([*command, "config", "--quiet"]))
    if upgrade_assessment is not None and upgrade_assessment.state == "complete":
        print(shlex.join(preflight_cmd))
        print(
            "Existing configuration detected. If attaching or upgrading an existing "
            "PostgreSQL volume, run the read-only preflight above and follow "
            "docs/deployment/postgresql-identity-cutover.md#existing-local-application-volume "
            "before starting application services."
        )
    if profile == "hybrid":
        if upgrade_assessment is None or upgrade_assessment.state == "fresh":
            for step in (
                [
                    "up",
                    "-d",
                    "--wait",
                    "--wait-timeout",
                    "180",
                    "postgres",
                    "rabbitmq",
                    "redis",
                ],
                ["up", "-d", "--wait", "--wait-timeout", "180"],
                ["ps", "--all", "migrate"],
                ["run", "--build", "--rm", "contract-export"],
                ["up", "--build", "-d", "--wait", "--wait-timeout", "180", "frontend"],
            ):
                print(shlex.join([*command, *step]))
            print(
                "Note: offline setup cannot confirm whether a PostgreSQL volume already "
                "exists; if attaching an existing volume, run "
                + shlex.join(preflight_cmd)
                + " first."
            )
        print(
            "External qualification and account enrollment: "
            "docs/deployment/hybrid-enterprise-compose-quickstart.md"
        )
        return plan
    if upgrade_assessment is not None and upgrade_assessment.state == "fresh":
        print(
            "Note: offline setup cannot confirm whether a PostgreSQL volume already "
            "exists; if attaching an existing volume, run " + shlex.join(preflight_cmd) + " first."
        )
    print(
        "External qualification and migrations: docs/deployment/day1-deployment-runbook.md"
        if profile == "external"
        else "Follow README.md for explicit startup and account provisioning."
    )
    return plan


def main(argv: list[str] | None = None) -> int:
    parser = SetupArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=("compose", "external", "hybrid"))
    parser.add_argument("--project-dir", type=Path, default=Path.cwd())
    parser.add_argument(
        "--provider-config", type=Path, help="Import an approved private provider selection JSON"
    )
    parser.add_argument(
        "--without-databricks", action="store_true", help="Disable Databricks acquisition"
    )
    parser.add_argument(
        "--databricks-discovery",
        action="store_true",
        help="Configure independent Databricks OAuth discovery",
    )
    parser.add_argument("--private-dir", type=Path, help="Default: PROJECT/.local/ml-system")
    args = parser.parse_args(argv)
    try:
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            raise SetupError(
                "Interactive setup requires a terminal; no credentials are accepted as arguments."
            )
        project = absolute_path(args.project_dir)
        prompt = Prompt()
        profile = args.profile or prompt.choose(
            "Deployment profile", ("compose", "external", "hybrid"), "compose"
        )
        default_private = ".local/ml-system/hybrid" if profile == "hybrid" else ".local/ml-system"
        private = absolute_path(args.private_dir or project / default_private)
        configure(
            project,
            private,
            profile,
            prompt,
            provider_config=args.provider_config,
            without_databricks=args.without_databricks,
            databricks_discovery=args.databricks_discovery,
        )
        return 0
    except (Cancelled, EOFError, KeyboardInterrupt):
        print("Setup cancelled.")
        return 130
    except getpass.GetPassWarning:
        print("Setup stopped: terminal cannot hide credentials.", file=sys.stderr)
        return 2
    except SetupError as error:
        print("Setup stopped: " + str(error), file=sys.stderr)
        return 2
    except (MLError, OSError, ValueError, TypeError, KeyError, RecursionError):
        print(
            "Setup stopped: configuration or file validation failed; no credentials are displayed.",
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
