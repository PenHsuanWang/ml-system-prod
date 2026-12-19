"""Role settings are validated once, then passed as narrow constructor arguments."""

import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from src.infrastructure.mlflow.auth import AuthConfig, AuthFailure
from src.infrastructure.mlflow.environment import http_timeout, tracking_endpoint


class RuntimeSettingError(ValueError):
    def __init__(self, setting: str) -> None:
        self.setting = setting
        super().__init__(f"Invalid runtime setting {setting}")


def positive_seconds(
    environment: Mapping[str, str], setting: str, default: str, *, minimum: float = 0
) -> float:
    try:
        seconds = float(environment.get(setting, default))
        if math.isfinite(seconds) and seconds >= minimum and seconds > 0:
            return seconds
    except ValueError:
        pass
    raise RuntimeSettingError(setting) from None


def _validate_uri(value: str, setting: str, schemes: set[str]) -> None:
    try:
        parsed = urlsplit(value)
        has_address = parsed.scheme in {"sqlite", "sqlite+pysqlite"} or (
            parsed.hostname and parsed.port != 0
        )
        if (
            parsed.scheme in schemes
            and has_address
            and (parsed.scheme.startswith("sqlite") or not any(c.isspace() for c in value))
        ):
            return
    except ValueError:
        pass
    raise RuntimeSettingError(setting) from None


MLFLOW_DYNAMIC_SUFFIXES = (
    "OAUTH_ENDPOINT",
    "JWT_ENDPOINT",
    "CLIENT_ID",
    "SECRET_FILE",
    "CA_FILE",
    "PROXY",
)


def mlflow_dynamic_keys(role: str) -> frozenset[str]:
    return frozenset(f"ML_MLFLOW_{role}_{suffix}" for suffix in MLFLOW_DYNAMIC_SUFFIXES)


def mlflow_auth(environment: Mapping[str, str], role: str) -> AuthConfig | None:
    prefix = f"ML_MLFLOW_{role}_"
    required = ("OAUTH_ENDPOINT", "JWT_ENDPOINT", "CLIENT_ID", "SECRET_FILE")
    if not environment.keys() & mlflow_dynamic_keys(role):
        return None
    setting = next((prefix + key for key in required if not environment.get(prefix + key)), None)
    if setting is not None:
        raise RuntimeSettingError(setting)
    ca = environment.get(prefix + "CA_FILE")
    if ca == "":
        raise RuntimeSettingError(prefix + "CA_FILE")
    try:
        return AuthConfig(
            oauth_endpoint=environment[prefix + "OAUTH_ENDPOINT"],
            jwt_endpoint=environment[prefix + "JWT_ENDPOINT"],
            client_id=environment[prefix + "CLIENT_ID"],
            secret_file=Path(environment[prefix + "SECRET_FILE"]),
            ca_file=Path(ca) if ca is not None else None,
            proxy=environment.get(prefix + "PROXY"),
        )
    except AuthFailure:
        raise RuntimeSettingError(prefix + "AUTH") from None


@dataclass(frozen=True)
class MLSettings:
    role: str = "management"
    database_url: str = field(default="sqlite:///./var/ml.db", repr=False)
    artifact_root: Path = Path("var/artifacts")
    dataset_root: Path = Path("var/datasets")
    execution_root: Path = Path("var/executions")
    environment: str = "dev"
    tracker_backend: str = "local"
    tracking_uri: str = field(default="http://localhost:5000", repr=False)
    mlflow_writer_auth: AuthConfig | None = field(default=None, repr=False)
    mlflow_reader_auth: AuthConfig | None = field(default=None, repr=False)
    rabbitmq_url: str = field(default="amqp://guest:guest@localhost:5672/", repr=False)
    queue_name: str = "ml.training.v1"
    training_timeout: int = 300
    queue_timeout: int = 600
    cancel_grace: int = 5
    heartbeat_seconds: int = 2
    stale_after: int = 15
    retention_seconds: int = 86400
    max_pending: int = 100
    ack_timeout_ms: int = 1800000
    image_digest: str = "unqualified-development"
    code_revision: str = "development"
    serving_backend: str = "local"
    serving_namespace: str = ""
    serving_image_repository: str = ""
    training_backend: str = "local"
    training_namespace: str = ""
    training_pod_name: str = ""
    training_pod_uid: str = ""
    training_container: str = ""
    ebm_quality_policy_json: str = field(default="", repr=False)

    @classmethod
    def from_env(cls, environment: Mapping[str, str] | None = None) -> "MLSettings":
        environment = os.environ if environment is None else environment
        values: dict[str, Any] = {}
        names = {
            "role": "ML_DEPLOYMENT_ROLE",
            "database_url": "ML_DATABASE_URL",
            "artifact_root": "ML_ARTIFACT_ROOT",
            "dataset_root": "ML_DATASET_ROOT",
            "execution_root": "ML_EXECUTION_ROOT",
            "environment": "ML_MODEL_ENVIRONMENT",
            "tracker_backend": "ML_TRACKER_BACKEND",
            "tracking_uri": "ML_TRACKING_URI",
            "rabbitmq_url": "ML_RABBITMQ_URL",
            "queue_name": "ML_QUEUE_NAME",
            "training_timeout": "ML_TRAINING_TIMEOUT_SECONDS",
            "queue_timeout": "ML_QUEUE_TIMEOUT_SECONDS",
            "cancel_grace": "ML_CANCEL_GRACE_SECONDS",
            "heartbeat_seconds": "ML_HEARTBEAT_SECONDS",
            "stale_after": "ML_STALE_AFTER_SECONDS",
            "retention_seconds": "ML_IDEMPOTENCY_RETENTION_SECONDS",
            "max_pending": "ML_MAX_PENDING_JOBS_PER_TENANT",
            "ack_timeout_ms": "ML_ACK_TIMEOUT_MS",
            "image_digest": "ML_IMAGE_DIGEST",
            "code_revision": "ML_CODE_REVISION",
            "ebm_quality_policy_json": "ML_EBM_QUALITY_POLICY_JSON",
            "serving_backend": "ML_SERVING_BACKEND",
            "serving_namespace": "ML_SERVING_NAMESPACE",
            "serving_image_repository": "ML_SERVING_IMAGE_REPOSITORY",
            "training_backend": "ML_TRAINING_BACKEND",
            "training_namespace": "ML_TRAINING_NAMESPACE",
            "training_pod_name": "ML_TRAINING_POD_NAME",
            "training_pod_uid": "ML_TRAINING_POD_UID",
            "training_container": "ML_TRAINING_CONTAINER",
        }
        defaults = cls()
        for name, variable in names.items():
            if variable not in environment:
                continue
            raw = environment[variable]
            default = getattr(defaults, name)
            try:
                if isinstance(default, int):
                    if int(raw) <= 0:
                        raise ValueError
                    values[name] = int(raw)
                elif isinstance(default, Path):
                    if not raw.strip() or "\x00" in raw:
                        raise ValueError
                    values[name] = Path(raw)
                else:
                    values[name] = raw
            except ValueError:
                raise RuntimeSettingError(variable) from None
        result = cls(
            **values,
            mlflow_writer_auth=mlflow_auth(environment, "WRITER"),
            mlflow_reader_auth=mlflow_auth(environment, "READER"),
        )
        result.validate()
        if result.role != "serving":
            _validate_uri(
                result.database_url,
                "ML_DATABASE_URL",
                {"sqlite", "sqlite+pysqlite", "postgresql", "postgresql+psycopg"},
            )
        if result.role in {"supervisor", "relay"}:
            _validate_uri(result.rabbitmq_url, "ML_RABBITMQ_URL", {"amqp", "amqps"})
            if not result.queue_name.strip():
                raise RuntimeSettingError("ML_QUEUE_NAME")
        if result.role == "supervisor":
            _validate_uri(
                environment.get("ML_REDIS_URL", "redis://localhost:6379/0"),
                "ML_REDIS_URL",
                {"redis", "rediss"},
            )
        if result.tracker_backend == "mlflow" and result.role in {
            "supervisor",
            "control",
            "serving",
        }:
            try:
                endpoint = tracking_endpoint(result.tracking_uri)
            except ValueError:
                raise RuntimeSettingError("ML_TRACKING_URI") from None
            for key in ("MLFLOW_TRACKING_URI", "MLFLOW_REGISTRY_URI"):
                if key in environment and environment[key].rstrip("/") != endpoint:
                    raise RuntimeSettingError(key)
            try:
                http_timeout(environment)
            except ValueError:
                raise RuntimeSettingError("MLFLOW_HTTP_REQUEST_TIMEOUT") from None
        return result

    def validate(self) -> None:
        if (
            self.mlflow_writer_auth is not None
            and self.mlflow_reader_auth is not None
            and self.mlflow_writer_auth.shares_identity_with(self.mlflow_reader_auth)
        ):
            raise RuntimeSettingError("ML_MLFLOW_READER_AUTH")
        if self.training_backend not in {"local", "pod"}:
            raise RuntimeSettingError("ML_TRAINING_BACKEND")
        if self.training_backend == "pod" and self.role in {"supervisor", "control"}:
            if (
                re.fullmatch(r"[a-z0-9][-a-z0-9]{0,62}", self.training_namespace) is None
                or re.fullmatch(r"[a-z0-9][-a-z0-9.]{0,252}", self.training_pod_name) is None
                or re.fullmatch(r"[a-f0-9-]{36}", self.training_pod_uid) is None
                or self.training_container not in {"supervisor", "control"}
            ):
                raise ValueError("Pod Training requires explicit downward identity")
        if self.serving_backend not in {"local", "kubernetes"}:
            raise RuntimeSettingError("ML_SERVING_BACKEND")
        if self.serving_backend == "kubernetes" and (
            re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", self.serving_namespace) is None
            or re.fullmatch(r"[a-zA-Z0-9._:/-]+", self.serving_image_repository) is None
        ):
            raise ValueError(
                "Kubernetes Serving requires an explicit namespace and image repository"
            )
        if self.role not in {
            "management",
            "relay",
            "supervisor",
            "runner",
            "control",
            "serving",
            "gateway",
        }:
            raise RuntimeSettingError("ML_DEPLOYMENT_ROLE")
        if self.environment not in {"dev", "staging", "prod"}:
            raise RuntimeSettingError("ML_MODEL_ENVIRONMENT")
        if self.tracker_backend not in {"local", "mlflow"}:
            raise RuntimeSettingError("ML_TRACKER_BACKEND")
        if (
            min(
                self.training_timeout,
                self.queue_timeout,
                self.cancel_grace,
                self.heartbeat_seconds,
                self.stale_after,
                self.retention_seconds,
                self.max_pending,
            )
            <= 0
        ):
            raise ValueError("ML limits must be positive")
        if self.stale_after <= 2 * self.heartbeat_seconds:
            raise RuntimeSettingError("ML_STALE_AFTER_SECONDS")
        if self.ack_timeout_ms <= 1000 * (self.training_timeout + self.cancel_grace + 120):
            raise RuntimeSettingError("ML_ACK_TIMEOUT_MS")
        if self.environment != "dev" and (
            (self.role != "serving" and not self.database_url.startswith("postgresql"))
            or self.tracker_backend != "mlflow"
            or re.fullmatch(r"sha256:[a-f0-9]{64}", self.image_digest) is None
            or re.fullmatch(r"(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})", self.code_revision) is None
        ):
            raise ValueError(
                "Staging/production require PostgreSQL, MLflow and pinned source/image"
            )
