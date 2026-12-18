"""Opt-in Management discovery with a dedicated deployment-owned identity."""

import os
from functools import partial
from importlib.util import find_spec
from pathlib import Path
from typing import Any

from bootstrap.ingestion_enrollment import _paths, oracle_enrollment, private_mapping, s3_enrollment
from bootstrap.ingestion_wiring import _approved_mapping
from src.application.catalog.native import NativeCatalog, OracleDiscovery, S3Discovery
from src.application.catalog.service import CatalogService
from src.domain.ingestion.errors import IngestionError
from src.domain.ml import Forbidden
from src.infrastructure.catalog.databricks_metadata import DatabricksMetadataProvider
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.catalog.s3_metadata import S3ResponseKeyEncoding
from src.infrastructure.ingestion.adapters.databricks_contract import parse_connections
from src.infrastructure.ingestion.adapters.oracle.contract import (
    ConnectionConfig as OracleConnection,
)
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig as S3Connection


def build_catalog() -> CatalogService | None:
    enabled = os.environ.get("ML_CATALOG_ENABLED", "false").lower()
    if enabled not in {"true", "false", "1", "0"}:
        raise ValueError("ML_CATALOG_ENABLED must be an explicit boolean")
    if enabled in {"false", "0"}:
        return None
    if not all(
        os.environ.get(k) for k in ("ML_CATALOG_CONNECTIONS_FILE", "ML_CATALOG_POLICY_FILE")
    ):
        return None
    paths = []
    for key in ("ML_CATALOG_CONNECTIONS_FILE", "ML_CATALOG_POLICY_FILE"):
        path = Path(os.environ.get(key, ""))
        if not path.is_absolute() or ".." in path.parts:
            raise ValueError("Discovery requires separate approved absolute configuration files")
        paths.append(path)
    connections = parse_connections(_approved_mapping(paths[0]))
    ingestion = os.environ.get("ML_DATABRICKS_CONNECTIONS_FILE")
    worker_enabled = os.environ.get("ML_DATABRICKS_ENABLED", "true").lower() in {"true", "1"}
    worker_connections = (
        parse_connections(_approved_mapping(Path(ingestion)))
        if worker_enabled and ingestion
        else {}
    )
    for connection in connections.values():
        if connection.access_token_env not in {None, "ML_DISCOVERY_DATABRICKS_TOKEN"}:
            raise ValueError("Discovery requires its reserved dedicated token reference")
        if any(
            connection == worker
            or connection.client_id is not None
            and connection.client_id == worker.client_id
            or connection.client_secret_file is not None
            and connection.client_secret_file == worker.client_secret_file
            or connection.access_token_env is not None
            and connection.access_token_env == worker.access_token_env
            for worker in worker_connections.values()
        ):
            raise ValueError("Discovery and ingestion require distinct credential references")
    policy = DatabricksDiscoveryPolicy(connections, lambda: _approved_mapping(paths[1]))
    return CatalogService(policy, DatabricksMetadataProvider(connections))


def _native_files(provider: str) -> tuple[Path, Path] | None:
    prefix = f"ML_CATALOG_{provider.upper()}"
    flag = os.environ.get(prefix + "_ENABLED", "false").lower()
    if flag not in {"true", "false", "1", "0"}:
        raise ValueError("Native discovery requires explicit boolean enablement")
    if flag in {"false", "0"}:
        return None
    paths = (
        Path(os.environ.get(prefix + "_CONNECTIONS_FILE", "")),
        Path(os.environ.get(prefix + "_POLICY_FILE", "")),
    )
    if any(not path.is_absolute() or ".." in path.parts for path in paths):
        raise ValueError("Native discovery requires approved absolute enrollment and policy files")
    return paths


def parse_native_connections(raw: dict[str, Any], provider: str) -> dict[str, dict[str, Any]]:
    connections = raw.get("connections")
    if (
        set(raw) != {"contract", "connections"}
        or raw.get("contract") != f"{provider}-discovery-connections-v1"
        or not isinstance(connections, dict)
        or not 1 <= len(connections) <= 128
        or any(not isinstance(value, dict) for value in connections.values())
    ):
        raise ValueError("Invalid approved discovery connections")
    return connections


def parse_s3_discovery_connections(
    raw: dict[str, Any],
) -> tuple[dict[str, S3Connection], dict[str, S3ResponseKeyEncoding]]:
    connections = {}
    encodings = {}
    for key, value in parse_native_connections(raw, "s3").items():
        fields = _paths(
            value, "access_key_id_file", "secret_access_key_file", "session_token_file", "ca_file"
        )
        encodings[key] = S3ResponseKeyEncoding(
            fields.pop("response_key_encoding", S3ResponseKeyEncoding.STRICT_PERCENT)
        )
        connections[key] = S3Connection(reference=key, **fields)
    return connections, encodings


def validate_oracle_identity(
    connections: dict[str, OracleConnection], workers: dict[str, OracleConnection]
) -> None:
    if any(
        discovery.password_file == worker.password_file
        or (discovery.host.lower(), discovery.port, discovery.service.lower(), discovery.username)
        == (worker.host.lower(), worker.port, worker.service.lower(), worker.username)
        for discovery in connections.values()
        for worker in workers.values()
    ):
        raise ValueError("Oracle discovery requires dedicated identity and credential references")


def validate_s3_identity(
    connections: dict[str, S3Connection], workers: dict[str, S3Connection]
) -> None:
    def secret_paths(config: S3Connection) -> set[Path]:
        return {
            path
            for path in (
                config.access_key_id_file,
                config.secret_access_key_file,
                config.session_token_file,
            )
            if path is not None
        }

    if any(
        discovery.principal == worker.principal or secret_paths(discovery) & secret_paths(worker)
        for discovery in connections.values()
        for worker in workers.values()
    ):
        raise ValueError("S3 discovery requires dedicated identity and credential references")


def _oracle_discovery(paths: tuple[Path, Path], runtime: NativeRuntime) -> OracleDiscovery:
    from src.infrastructure.catalog.oracle_metadata import OracleMetadataProvider
    from src.infrastructure.ingestion.adapters.oracle.contract import ConnectionConfig

    if find_spec("oracledb") is None:
        raise ValueError("Enabled Oracle discovery requires the optional oracledb SDK")
    connections = {
        key: ConnectionConfig(reference=key, **_paths(value, "password_file", "ca_file"))
        for key, value in parse_native_connections(private_mapping(paths[0]), "oracle").items()
    }
    acquisition = os.environ.get("ML_ORACLE_ENROLLMENT_FILE")
    if acquisition:
        workers, _ = oracle_enrollment(Path(acquisition))
        validate_oracle_identity(connections, workers)
    policy = FileDiscoveryPolicy(
        "oracle-discovery-v1",
        connections,
        partial(private_mapping, paths[1]),
        oracle_scope,
    )
    return OracleDiscovery(policy, OracleMetadataProvider(connections, runtime))


def _s3_discovery(paths: tuple[Path, Path], runtime: NativeRuntime) -> S3Discovery:
    from src.infrastructure.catalog.s3_metadata import S3MetadataProvider

    if find_spec("boto3") is None or find_spec("botocore") is None:
        raise ValueError("Enabled S3 discovery requires optional boto3 and botocore SDKs")
    connections, encodings = parse_s3_discovery_connections(private_mapping(paths[0]))
    acquisition = os.environ.get("ML_S3_ENROLLMENT_FILE")
    if acquisition:
        workers, _ = s3_enrollment(Path(acquisition))
        validate_s3_identity(connections, workers)
    policy = FileDiscoveryPolicy(
        "s3-discovery-v1",
        connections,
        partial(private_mapping, paths[1]),
        object_scope,
    )
    return S3Discovery(
        policy, S3MetadataProvider(connections, runtime, response_key_encodings=encodings)
    )


def build_native_catalog() -> NativeCatalog | None:
    oracle, s3 = _native_files("oracle"), _native_files("s3")
    if oracle is None and s3 is None:
        return None
    runtime = NativeRuntime()
    try:
        return NativeCatalog(
            _oracle_discovery(oracle, runtime) if oracle else None,
            _s3_discovery(s3, runtime) if s3 else None,
        )
    except (IngestionError, TypeError, ValueError, Forbidden):
        raise ValueError("Invalid native discovery enrollment or SDK availability") from None
