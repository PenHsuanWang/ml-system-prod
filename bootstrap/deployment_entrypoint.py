"""Load one private role configuration before starting a pinned production runtime."""

from __future__ import annotations

import json
import os
import re
import ssl
import stat
import sys
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import unquote, urlsplit

from bootstrap.init_files import SetupError
from bootstrap.ml_config import MLSettings, RuntimeSettingError, positive_seconds
from bootstrap.mlflow_deployment_auth import (
    AUTH_ROOT,
    DYNAMIC_KEYS,
    READER_DYNAMIC,
    READER_REQUIRED_ROLES,
    STATIC_READER_KEYS,
    STATIC_WRITER_KEYS,
    WRITER_DYNAMIC,
    WRITER_ROLES,
    expected_material,
    read_scope_material,
    reserved_dynamic_key,
    role_auth_keys,
    static_identity,
    validate_role_auth,
)
from src.config.identity import identity_database_url
from src.infrastructure.mlflow.environment import (
    NETWORK_KEYS,
    http_timeout,
    serving_authentication,
    static_authentication,
    validate_production_network,
)
from src.infrastructure.storage_errors import check_directory_path

SOURCE_REVISION_FILE = Path("/etc/ml-system-source-revision")
SDK_SETTINGS = frozenset(NETWORK_KEYS) | {
    "MLFLOW_TRACKING_URI",
    "MLFLOW_REGISTRY_URI",
    "MLFLOW_TRACKING_INSECURE_TLS",
    "MLFLOW_HTTP_REQUEST_MAX_RETRIES",
}


class ReleaseIdentityError(ValueError):
    pass


def verify_release_revision(environment: Mapping[str, str]) -> None:
    try:
        descriptor = os.open(SOURCE_REVISION_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as record:
            info = os.fstat(record.fileno())
            source = record.read(42)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != 0
            or info.st_mode & 0o222
            or re.fullmatch(rb"[a-f0-9]{40}\n", source) is None
            or source[:-1].decode() != environment.get("ML_CODE_REVISION")
        ):
            raise ReleaseIdentityError("Release source revision does not match")
    except OSError:
        raise ReleaseIdentityError("Release source revision is unavailable") from None


ROLES = {
    "migrate": "management",
    "management": "management",
    "relay": "relay",
    "supervisor": "supervisor",
    "control": "control",
    "gateway": "gateway",
    "ingestion-worker": "management",
    "dataset-build-worker": "management",
    "operator": "management",
    "contract-publisher": "management",
    "serving": "serving",
}
CONNECTION_KEYS = frozenset(
    {
        "ML_DATABASE_URL",
        "ML_RABBITMQ_URL",
        "ML_REDIS_URL",
        "APP_IDENTITY_DATABASE_URL",
        "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL",
        "APP_JWT_SECRET",
    }
)
# Keep the native Kubernetes generator's private role schema static.
WRITER_KEYS = STATIC_WRITER_KEYS
READER_KEYS = STATIC_READER_KEYS
PRIVATE_KEYS = CONNECTION_KEYS | WRITER_KEYS | READER_KEYS
DEPLOYMENT_PRIVATE_KEYS = PRIVATE_KEYS | WRITER_DYNAMIC | READER_DYNAMIC
REQUIRED = {
    "migrate": {"ML_DATABASE_URL"},
    "management": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
    "relay": {"ML_DATABASE_URL", "ML_RABBITMQ_URL"},
    "supervisor": {"ML_DATABASE_URL", "ML_RABBITMQ_URL", "ML_REDIS_URL"},
    "control": {"ML_DATABASE_URL"},
    "gateway": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
    "ingestion-worker": {"ML_DATABASE_URL"},
    "dataset-build-worker": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL"},
    "operator": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
    "serving": {"APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
    "contract-publisher": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
}


def _pairs(items: list[tuple[str, object]]) -> dict[str, object]:
    value: dict[str, object] = {}
    for key, item in items:
        if key in value:
            raise ValueError("Duplicate role configuration key")
        value[key] = item
    return value


def _read_configuration(path: Path) -> dict[str, str]:
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("Role configuration must be an absolute regular file")
    if any(item.is_symlink() for item in (path, *path.parents)):
        raise ValueError("Role configuration links are forbidden")
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) not in {0o400, 0o600}
            or info.st_uid != os.geteuid()
            or info.st_size > 65536
        ):
            raise ValueError("Role configuration ownership, mode or size is invalid")
        data = stream.read(65537)
    if len(data) > 65536:
        raise ValueError("Role configuration exceeds its limit")
    value = json.loads(data, object_pairs_hook=_pairs)
    if not isinstance(value, dict) or not value:
        raise ValueError("Expected a nonempty role configuration object")
    result: dict[str, str] = {}
    for key, item in value.items():
        if (
            key not in DEPLOYMENT_PRIVATE_KEYS
            or not isinstance(item, str)
            or not item
            or len(item.encode()) > 16384
            or any(c in item for c in "\x00\r\n")
        ):
            raise ValueError("Invalid private role configuration field")
        result[key] = item
    return result


def _credential_identity(value: Mapping[str, str], prefix: str) -> tuple[str, str]:
    """Resolve an approved static identity for the native Kubernetes generator."""
    auth = serving_authentication(value) if prefix == "ML_SERVING_MLFLOW_" else value
    identity = static_identity(static_authentication(auth))
    if identity is None:
        raise ValueError("Exactly one complete credential mechanism is required")
    return identity


def required_private_fields(role: str, serving_backend: str = "local") -> set[str]:
    required = set(REQUIRED[role])
    if role == "control" and serving_backend == "local":
        required.update(("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"))
    return required


def validate_private_role_configuration(
    private: Mapping[str, str], role: str, environment: Mapping[str, str]
) -> None:
    """Validate role fields independently of the namespace containing their mounts."""
    if (
        environment.get("ML_SERVING_BACKEND") == "kubernetes"
        or environment.get("ML_TRAINING_BACKEND") == "pod"
    ) and (private.keys() & (WRITER_DYNAMIC | READER_DYNAMIC)):
        raise ValueError("Native Kubernetes requires static MLflow enrollment")
    required = required_private_fields(role, environment.get("ML_SERVING_BACKEND", "local"))
    if not required <= private.keys() <= required | role_auth_keys(role):
        raise ValueError("Role configuration has missing or overprivileged fields")
    validate_role_auth(private, role)
    for key, schemes in (
        ("ML_DATABASE_URL", {"postgresql+psycopg"}),
        ("ML_RABBITMQ_URL", {"amqp", "amqps"}),
        ("ML_REDIS_URL", {"redis", "rediss"}),
    ):
        if key in private:
            try:
                uri = urlsplit(private[key])
                if uri.scheme in schemes and uri.hostname and uri.port != 0:
                    continue
            except ValueError:
                pass
            raise ValueError(f"Invalid connection configuration {key}") from None
    for key in ("APP_IDENTITY_DATABASE_URL", "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"):
        if key in private:
            identity_database_url(private[key], setting=key)
            if "ML_DATABASE_URL" in private:
                app_db, identity_db = map(urlsplit, (private["ML_DATABASE_URL"], private[key]))
                if unquote(app_db.username or "") == unquote(identity_db.username or "") or (
                    app_db.hostname,
                    app_db.port or 5432,
                    app_db.path,
                ) != (identity_db.hostname, identity_db.port or 5432, identity_db.path):
                    raise ValueError(
                        "Use a distinct scoped Identity login on the application database"
                    )
    if "APP_JWT_SECRET" in private and len(private["APP_JWT_SECRET"].encode()) < 32:
        raise ValueError("JWT signing material is too short")


def load_runtime_environment(environ: Mapping[str, str]) -> dict[str, str]:
    """Return resolved configuration without printing secrets or mutating the caller."""
    environment = {
        key: value
        for key, value in environ.items()
        if not key.startswith("MLFLOW_") or key in SDK_SETTINGS or key in WRITER_KEYS
    }
    role = environment.get("ML_RUNTIME_ROLE", "")
    if role not in ROLES:
        raise ValueError("Unknown production runtime role")
    if any(key in DEPLOYMENT_PRIVATE_KEYS or reserved_dynamic_key(key) for key in environ):
        raise ValueError("Private values must come from the role configuration file")
    private = _read_configuration(Path(environment.get("ML_RUNTIME_CONFIG_FILE", "")))
    validate_private_role_configuration(private, role, environment)
    client_secrets = set()
    for scope in DYNAMIC_KEYS:
        directory = AUTH_ROOT / scope
        names = expected_material(private, scope)
        if not names and (directory.exists() or directory.is_symlink()):
            raise ValueError("Unexpected MLflow credential mount for runtime role")
        if names:
            try:
                secret = read_scope_material(directory, names)
            except (OSError, SetupError):
                raise ValueError("Scoped MLflow credential mount is invalid") from None
            if secret in client_secrets:
                raise ValueError("MLflow reader and writer client secrets must be separate")
            client_secrets.add(secret)
    if (
        environment.get("ML_MODEL_ENVIRONMENT") != "prod"
        or environment.get("ML_TRACKER_BACKEND") != "mlflow"
        or re.fullmatch(r"sha256:[a-f0-9]{64}", environment.get("ML_IMAGE_DIGEST", "")) is None
        or re.fullmatch(r"[a-f0-9]{40}", environment.get("ML_CODE_REVISION", "")) is None
    ):
        raise ValueError("Production requires a pinned MLflow release")
    if role in WRITER_ROLES or role in READER_REQUIRED_ROLES:
        _validate_tracking_environment(environment)
    environment.update(private)
    if role in {"serving", "contract-publisher"}:
        for suffix in ("USERNAME", "PASSWORD", "TOKEN"):
            key = "ML_SERVING_MLFLOW_" + suffix
            if key in private:
                environment["MLFLOW_TRACKING_" + suffix] = private[key]
    environment["ML_DEPLOYMENT_ROLE"] = ROLES[role]
    return environment


def _validate_tracking_environment(environment: Mapping[str, str]) -> None:
    endpoint = environment.get("ML_TRACKING_URI", "")
    try:
        uri = urlsplit(endpoint)
        valid = (
            uri.scheme == "https"
            and uri.hostname
            and uri.port != 0
            and uri.username is None
            and uri.password is None
            and not uri.query
            and not uri.fragment
            and len(endpoint) <= 4096
            and not any(c.isspace() for c in endpoint)
        )
    except ValueError:
        valid = False
    if (
        not valid
        or environment.get("MLFLOW_TRACKING_URI") != endpoint
        or environment.get("MLFLOW_REGISTRY_URI", endpoint) != endpoint
        or environment.get("MLFLOW_TRACKING_INSECURE_TLS", "").lower() != "false"
    ):
        raise ValueError("Production MLflow requires matching verified HTTPS endpoints")
    validate_production_network(environment)
    http_timeout(environment)
    certificate = Path(environment.get("MLFLOW_TRACKING_SERVER_CERT_PATH", ""))
    if (
        not certificate.is_absolute()
        or not certificate.is_file()
        or any(path.is_symlink() for path in (certificate, *certificate.parents))
    ):
        raise ValueError("Approved MLflow CA bundle is required")
    ssl.create_default_context(cafile=str(certificate))


def configure_runtime_home(environment: dict[str, str]) -> None:
    root = Path(environment.get("ML_RUNTIME_HOME_ROOT", environment.get("ML_EXECUTION_ROOT", "")))
    if not root.is_absolute() or ".." in root.parts:
        raise ValueError("Production execution root must be absolute")
    home = root / "runtime-homes" / environment["ML_RUNTIME_ROLE"]
    if any(path.is_symlink() for path in (home, *home.parents)):
        raise ValueError("Runtime home links are forbidden")
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    if home.stat().st_uid != os.geteuid():
        raise ValueError("Runtime home has a different owner")
    home.chmod(0o700)
    environment["HOME"] = str(home)
    # Prevent requests and the AWS credential chain from consulting inherited
    # per-user files when running explicit one-shot operator commands.
    environment["NETRC"] = "/dev/null"
    for key in tuple(environment):
        if key.startswith(("AWS_", "AZURE_", "GOOGLE_")):
            del environment[key]
    environment["AWS_EC2_METADATA_DISABLED"] = "true"
    environment["MLFLOW_ALLOW_HTTP_REDIRECTS"] = "false"
    environment["MLFLOW_HTTP_REQUEST_MAX_RETRIES"] = "0"
    environment["MLFLOW_HTTP_RESPECT_RETRY_AFTER_HEADER"] = "false"


def main() -> int:
    try:
        if not sys.argv[1:]:
            raise ValueError("A runtime command is required")
        environment = load_runtime_environment(os.environ)
        verify_release_revision(environment)
        settings = MLSettings.from_env(environment)
        role = environment["ML_RUNTIME_ROLE"]
        if role in {"relay", "supervisor", "control", "ingestion-worker", "dataset-build-worker"}:
            positive_seconds(environment, "ML_LOG_HEALTH_INTERVAL_SECONDS", "60", minimum=1)
        if role in {"serving", "control"}:
            positive_seconds(environment, "ML_PREDICTION_TIMEOUT_SECONDS", "5")
        try:
            configure_runtime_home(environment)
        except (OSError, ValueError):
            setting = (
                "ML_RUNTIME_HOME_ROOT"
                if "ML_RUNTIME_HOME_ROOT" in environment
                else "ML_EXECUTION_ROOT"
            )
            print(
                json.dumps(
                    {"error": "STORAGE_ACCESS_DENIED", "setting": setting}, separators=(",", ":")
                ),
                file=sys.stderr,
            )
            return 2
        if role in {"supervisor", "dataset-build-worker"}:
            access = os.R_OK | os.X_OK
            if role == "dataset-build-worker":
                access |= os.W_OK
            try:
                check_directory_path(settings.dataset_root.absolute(), access=access)
            except (OSError, ValueError):
                print(
                    '{"error":"STORAGE_ACCESS_DENIED","setting":"ML_DATASET_ROOT"}',
                    file=sys.stderr,
                )
                return 2
        os.execvpe(sys.argv[1], sys.argv[1:], environment)
    except ReleaseIdentityError:
        print('{"error":"RELEASE_REVISION_MISMATCH","setting":"ML_CODE_REVISION"}', file=sys.stderr)
        return 2
    except RuntimeSettingError as error:
        print(
            json.dumps({"error": "INVALID_RUNTIME_CONFIGURATION", "setting": error.setting}),
            file=sys.stderr,
        )
        return 2
    except ssl.SSLError:
        print('{"error":"TLS_VERIFICATION_FAILURE"}', file=sys.stderr)
        return 2
    except Exception:
        print('{"error":"DEPLOYMENT_CONFIGURATION_REJECTED"}', file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
