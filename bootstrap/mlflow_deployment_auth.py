"""Trusted MLflow role enrollment for the Compose deployment boundary."""

from __future__ import annotations

import os
import ssl
from collections.abc import Mapping
from pathlib import Path

from bootstrap.init_files import no_links, read_regular
from bootstrap.ml_config import mlflow_auth, mlflow_dynamic_keys
from src.infrastructure.mlflow.auth import AuthConfig, decode_client_secret
from src.infrastructure.mlflow.environment import (
    AUTH_KEYS,
    serving_authentication,
    static_authentication,
)

WRITER_DYNAMIC = mlflow_dynamic_keys("WRITER")
READER_DYNAMIC = mlflow_dynamic_keys("READER")
DYNAMIC_KEYS = {"writer": WRITER_DYNAMIC, "reader": READER_DYNAMIC}
STATIC_WRITER_KEYS = frozenset(AUTH_KEYS)
WRITER_KEYS = STATIC_WRITER_KEYS | WRITER_DYNAMIC
STATIC_READER_KEYS = frozenset(
    f"ML_SERVING_MLFLOW_{suffix}" for suffix in ("USERNAME", "PASSWORD", "TOKEN")
)
READER_KEYS = STATIC_READER_KEYS | READER_DYNAMIC
WRITER_ROLES = frozenset({"supervisor", "control", "operator"})
READER_REQUIRED_ROLES = frozenset({"control", "operator", "serving", "contract-publisher"})
READER_DYNAMIC_ROLES = (READER_REQUIRED_ROLES | {"supervisor"}) - {"serving"}
DYNAMIC_ROLES = {"writer": WRITER_ROLES, "reader": READER_DYNAMIC_ROLES}
AUTH_ROOT = Path("/run/mlflow-auth")
AUTH_DIR_KEYS = {scope: f"ML_MLFLOW_{scope.upper()}_DIR" for scope in DYNAMIC_KEYS}
SECRET_NAME = "client-secret"
CA_NAME = "exchange-ca.pem"


def reserved_dynamic_key(key: str) -> bool:
    return key.startswith(("ML_MLFLOW_WRITER_", "ML_MLFLOW_READER_"))


def role_auth_keys(role: str) -> frozenset[str]:
    keys = WRITER_KEYS if role in WRITER_ROLES else frozenset()
    if role == "serving":
        return keys | STATIC_READER_KEYS
    return keys | READER_KEYS if role in READER_DYNAMIC_ROLES else keys


def auth_profile(
    values: Mapping[str, str], scope: str, *, required: bool = False
) -> tuple[AuthConfig | None, dict[str, str]]:
    dynamic = mlflow_auth(values, scope.upper())
    auth = static_authentication(serving_authentication(values) if scope == "reader" else values)
    if (dynamic and auth) or (required and not (dynamic or auth)):
        raise ValueError("Exactly one complete credential mechanism is required")
    return dynamic, auth


def static_identity(auth: Mapping[str, str]) -> tuple[str, str] | None:
    if "MLFLOW_TRACKING_TOKEN" in auth:
        return "token", auth["MLFLOW_TRACKING_TOKEN"]
    if "MLFLOW_TRACKING_USERNAME" in auth:
        return "basic", auth["MLFLOW_TRACKING_USERNAME"]
    return None


def validate_role_auth(values: Mapping[str, str], role: str) -> None:
    writer, writer_auth = auth_profile(values, "writer", required=role in WRITER_ROLES)
    reader, reader_auth = auth_profile(
        values, "reader", required=writer is not None or role in READER_REQUIRED_ROLES
    )
    if (
        writer is not None
        and reader is not None
        and writer.shares_identity_with(reader)
        or writer_auth
        and reader_auth
        and static_identity(writer_auth) == static_identity(reader_auth)
    ):
        raise ValueError("Writer and serving identities must be distinct")


def validate_private_material(name: str, data: bytes) -> None:
    if name == SECRET_NAME and decode_client_secret(data) is not None:
        return
    if name == CA_NAME and b"PRIVATE KEY" not in data:
        try:
            ssl.create_default_context(cadata=data.decode("ascii"))
            return
        except (UnicodeError, ssl.SSLError, ValueError):
            pass
    raise ValueError("Invalid MLflow private credential or exchange CA file")


def expected_material(values: Mapping[str, str], scope: str) -> tuple[str, ...]:
    if not (values.keys() & DYNAMIC_KEYS[scope]):
        return ()
    prefix = f"ML_MLFLOW_{scope.upper()}_"
    target = AUTH_ROOT / scope
    names = [SECRET_NAME]
    if values.get(prefix + "SECRET_FILE") != str(target / SECRET_NAME):
        raise ValueError("Use the scoped MLflow credential mount")
    if prefix + "CA_FILE" in values:
        if values[prefix + "CA_FILE"] != str(target / CA_NAME):
            raise ValueError("Use the scoped MLflow exchange CA mount")
        names.append(CA_NAME)
    return tuple(names)


def read_scope_material(directory: Path, names: tuple[str, ...]) -> str:
    no_links(directory)
    if (
        directory.stat().st_uid != os.geteuid()
        or directory.stat().st_mode & 0o077
        or set(path.name for path in directory.iterdir()) - {SECRET_NAME, CA_NAME}
    ):
        raise ValueError("The scoped MLflow mount must contain only private credential files")
    files = {name: read_regular(directory / name, private=True) for name in names}
    if CA_NAME in files:
        validate_private_material(CA_NAME, files[CA_NAME])
    secret = decode_client_secret(files[SECRET_NAME])
    if secret is None:
        raise ValueError("Invalid MLflow private credential file")
    return secret
