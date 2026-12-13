"""Validate operator-approved provider configuration without SDKs or network calls."""

import re
import ssl
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from bootstrap.catalog_wiring import (
    parse_native_connections,
    validate_oracle_identity,
    validate_s3_identity,
)
from bootstrap.ingestion_enrollment import _paths, parse_oracle_enrollment, parse_s3_enrollment
from bootstrap.init_files import SetupError
from src.domain.ingestion.errors import IngestionError
from src.domain.ingestion.models import SourceDefinition
from src.domain.ml import Forbidden
from src.infrastructure.catalog.native_policy import FileDiscoveryPolicy, object_scope, oracle_scope
from src.infrastructure.ingestion.adapters.oracle import contract as oracle
from src.infrastructure.ingestion.adapters.s3 import contract as s3
from src.infrastructure.ingestion.adapters.template_approval import (
    ApprovedTemplate,
    ExactTemplateApproval,
)

RUNTIME_ROOT = Path("/run/private/config/providers")
CAPABILITIES = ("oracle-acquisition", "oracle-discovery", "s3-acquisition", "s3-discovery")
SECRET_FIELDS = {
    "oracle": ("password_file", "ca_file"),
    "s3": ("access_key_id_file", "secret_access_key_file", "session_token_file", "ca_file"),
}


def configuration_name(capability: str) -> str:
    return "enrollment.json" if capability.endswith("-acquisition") else "connections.json"


def provider_environment(capability: str) -> dict[str, str]:
    provider, scope = capability.split("-")
    root = RUNTIME_ROOT / provider / scope / "config"
    prefix = (
        f"ML_{provider.upper()}" if scope == "acquisition" else f"ML_CATALOG_{provider.upper()}"
    )
    path_key = "ENROLLMENT_FILE" if scope == "acquisition" else "CONNECTIONS_FILE"
    return {
        f"{prefix}_ENABLED": "true",
        f"{prefix}_{path_key}": str(root / configuration_name(capability)),
        f"{prefix}_POLICY_FILE": str(root / "policy.json"),
    }


@dataclass(repr=False)
class ProviderConfiguration:
    metadata: dict[str, Any]
    policy: dict[str, Any]
    secrets: dict[str, bytes]
    ports: frozenset[int]


def _validate_policy(
    adapter: str, serialization: str, templates: dict[str, ApprovedTemplate], policy: dict[str, Any]
) -> None:
    def unavailable(_source: SourceDefinition) -> None:
        raise RuntimeError("Offline enrollment validation cannot authorize a source")

    ExactTemplateApproval(adapter, serialization, templates, unavailable, lambda: policy)


def validate_providers(
    configurations: dict[str, tuple[dict[str, Any], dict[str, Any]]],
) -> dict[str, frozenset[int]]:
    oracle_acquisition: dict[str, oracle.ConnectionConfig] = {}
    oracle_discovery: dict[str, oracle.ConnectionConfig] = {}
    s3_acquisition: dict[str, s3.ConnectionConfig] = {}
    s3_discovery: dict[str, s3.ConnectionConfig] = {}
    ports = {}
    try:
        for cap, (metadata, policy) in configurations.items():
            if cap not in CAPABILITIES:
                raise ValueError
            if cap == "oracle-acquisition":
                oracle_acquisition, oracle_templates = parse_oracle_enrollment(metadata)
                _validate_policy(
                    "oracle-sql",
                    oracle.SERIALIZATION,
                    {
                        key: ApprovedTemplate(
                            t.connection_ref, t.digest(oracle_acquisition[t.connection_ref])
                        )
                        for key, t in oracle_templates.items()
                    },
                    policy,
                )
                ports[cap] = frozenset(
                    connection.port for connection in oracle_acquisition.values()
                )
            elif cap == "oracle-discovery":
                oracle_discovery = {
                    key: oracle.ConnectionConfig(
                        reference=key, **_paths(fields, *SECRET_FIELDS["oracle"])
                    )
                    for key, fields in parse_native_connections(metadata, "oracle").items()
                }
                FileDiscoveryPolicy(
                    "oracle-discovery-v1",
                    oracle_discovery,
                    lambda policy=policy: policy,
                    oracle_scope,
                )
                ports[cap] = frozenset(connection.port for connection in oracle_discovery.values())
            elif cap == "s3-acquisition":
                s3_acquisition, s3_templates = parse_s3_enrollment(metadata)
                _validate_policy(
                    "s3-object",
                    s3.SERIALIZATION,
                    {
                        key: ApprovedTemplate(
                            t.connection_ref, t.digest(s3_acquisition[t.connection_ref])
                        )
                        for key, t in s3_templates.items()
                    },
                    policy,
                )
                ports[cap] = frozenset(
                    urlsplit(c.endpoint_url).port or 443 for c in s3_acquisition.values()
                )
            else:
                s3_discovery = {
                    key: s3.ConnectionConfig(reference=key, **_paths(fields, *SECRET_FIELDS["s3"]))
                    for key, fields in parse_native_connections(metadata, "s3").items()
                }
                FileDiscoveryPolicy(
                    "s3-discovery-v1", s3_discovery, lambda policy=policy: policy, object_scope
                )
                ports[cap] = frozenset(
                    urlsplit(c.endpoint_url).port or 443 for c in s3_discovery.values()
                )
        validate_oracle_identity(oracle_discovery, oracle_acquisition)
        validate_s3_identity(s3_discovery, s3_acquisition)
    except (ValueError, TypeError, KeyError, IngestionError, Forbidden):
        raise SetupError("Invalid provider enrollment, policy, or identity separation.") from None
    return ports


def _validate_material(provider: str, field: str, data: bytes, maximum: int) -> None:
    try:
        if not 0 < len(data) <= maximum:
            raise ValueError
        if field == "ca_file":
            pem = data.decode("ascii")
            if not re.fullmatch(
                r"(?:\s*-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+"
                r"-----END CERTIFICATE-----\s*)+",
                pem,
            ):
                raise ValueError
            ssl.create_default_context(cadata=pem)
        elif provider == "oracle":
            value = data.decode("utf-8").rstrip("\r\n")
            if not value.strip() or any(ord(char) < 32 for char in value):
                raise ValueError
        else:
            value = data.decode("ascii").removesuffix("\n").removesuffix("\r")
            if not value or any(not 33 <= ord(char) <= 126 for char in value):
                raise ValueError
    except (ValueError, ssl.SSLError):
        raise SetupError("Invalid private provider credential or certificate file.") from None


def prepare_providers(
    configurations: dict[str, tuple[dict[str, Any], dict[str, Any]]],
    read: Callable[[str, Path, int], bytes],
) -> dict[str, ProviderConfiguration]:
    """Resolve private inputs before publication; logical template digests remain unchanged."""
    ports = validate_providers(configurations)
    result = {}
    for cap, (metadata, policy) in configurations.items():
        provider, scope = cap.split("-")
        secrets = {}
        connections = {}
        for index, (key, fields) in enumerate(sorted(metadata["connections"].items())):
            fields = dict(fields)
            for field in SECRET_FIELDS[provider]:
                if fields.get(field) is None:
                    continue
                filename = f"{index}-{field.replace('_', '-')}"
                maximum = 1024 * 1024 if field == "ca_file" else 16 * 1024
                data = read(cap, Path(fields[field]), maximum)
                _validate_material(provider, field, data, maximum)
                secrets[filename] = data
                fields[field] = str(RUNTIME_ROOT / provider / scope / "secrets" / filename)
            connections[key] = fields
        result[cap] = ProviderConfiguration(
            {**metadata, "connections": connections}, policy, secrets, ports[cap]
        )
    validate_providers({cap: (value.metadata, value.policy) for cap, value in result.items()})
    return result
