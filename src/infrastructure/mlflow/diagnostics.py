"""Observe existing MLflow operations without retaining remote error messages."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from time import monotonic

from src.domain.ml import Conflict, MLError

logger = logging.getLogger(__name__)

_SDK_CODES = {
    "UNAUTHENTICATED": "AUTHENTICATION_FAILURE",
    "PERMISSION_DENIED": "AUTHORIZATION_FAILURE",
    "DEADLINE_EXCEEDED": "DEPENDENCY_TIMEOUT",
    "TEMPORARILY_UNAVAILABLE": "DEPENDENCY_UNAVAILABLE",
}


def _error_code(error: Exception) -> str:
    from mlflow.exceptions import MlflowException
    from requests.exceptions import ConnectionError as RequestsConnectionError
    from requests.exceptions import Timeout as RequestsTimeout

    if isinstance(error, Conflict):
        return "REGISTRATION_CONFLICT"
    if isinstance(error, (TimeoutError, RequestsTimeout)):
        return "DEPENDENCY_TIMEOUT"
    if isinstance(error, (ConnectionError, RequestsConnectionError)):
        return "CONNECTION_FAILURE"
    if isinstance(error, MlflowException):
        return _SDK_CODES.get(error.error_code, "UNEXPECTED_ERROR")
    return "UNEXPECTED_ERROR"


@contextmanager
def observe_mlflow(phase: str, **identity: str) -> Iterator[None]:
    started = monotonic()
    fields = {**identity, "phase": phase, "dependency": "mlflow"}
    try:
        yield
    except Exception as error:
        code = (
            "ARTIFACT_VERIFICATION_FAILURE"
            if phase == "artifact.verify"
            and isinstance(error, (MLError, ValueError, FileNotFoundError))
            else _error_code(error)
        )
        logger.warning(
            "MLflow operation failed",
            extra={
                **fields,
                "event": "mlflow.operation.failed",
                "error_code": code,
                "elapsed_ms": (monotonic() - started) * 1000,
            },
        )
        raise
    else:
        logger.debug(
            "MLflow operation returned",
            extra={
                **fields,
                "event": "mlflow.operation.completed",
                "elapsed_ms": (monotonic() - started) * 1000,
            },
        )
