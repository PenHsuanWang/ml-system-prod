"""Observe existing MLflow operations without retaining remote error messages."""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from time import monotonic

from src.domain.ml import Conflict, MLError

logger = logging.getLogger(__name__)

_SDK_CODES = {
    "UNAUTHENTICATED": "AUTHENTICATION_FAILURE",
    "CUSTOMER_UNAUTHORIZED": "AUTHENTICATION_FAILURE",
    "PERMISSION_DENIED": "AUTHORIZATION_FAILURE",
    "RESOURCE_DOES_NOT_EXIST": "REMOTE_NOT_FOUND",
    "RESOURCE_ALREADY_EXISTS": "REMOTE_ALREADY_EXISTS",
    "DEADLINE_EXCEEDED": "DEPENDENCY_TIMEOUT",
    "TEMPORARILY_UNAVAILABLE": "DEPENDENCY_UNAVAILABLE",
    "REQUEST_LIMIT_EXCEEDED": "RATE_LIMITED",
    "TOO_MANY_REQUESTS": "RATE_LIMITED",
    "BAD_REQUEST": "REQUEST_REJECTED",
    "INVALID_PARAMETER_VALUE": "REQUEST_REJECTED",
}
_HTTP_CODES = {
    400: "REQUEST_REJECTED",
    401: "AUTHENTICATION_FAILURE",
    403: "AUTHORIZATION_FAILURE",
    404: "REMOTE_NOT_FOUND",
    408: "DEPENDENCY_TIMEOUT",
    409: "REQUEST_REJECTED",
    429: "RATE_LIMITED",
    500: "DEPENDENCY_UNAVAILABLE",
    502: "DEPENDENCY_UNAVAILABLE",
    503: "DEPENDENCY_UNAVAILABLE",
    504: "DEPENDENCY_TIMEOUT",
}
TRANSIENT_CODES = frozenset(
    {
        "DEPENDENCY_TIMEOUT",
        "DEPENDENCY_UNAVAILABLE",
        "CONNECTION_FAILURE",
        "RATE_LIMITED",
    }
)


def error_code(error: Exception) -> str:
    from mlflow.exceptions import MlflowException
    from requests.exceptions import ConnectionError as RequestsConnectionError
    from requests.exceptions import Timeout as RequestsTimeout
    from urllib3.exceptions import (
        ConnectTimeoutError,
        MaxRetryError,
        NewConnectionError,
        ReadTimeoutError,
    )

    pending: list[BaseException] = [error]
    seen: set[int] = set()
    if isinstance(error, Conflict):
        return "REGISTRATION_CONFLICT"
    transport_code = None
    sdk_code = None
    while pending and len(seen) < 16:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        response = getattr(current, "response", None)
        http_status = getattr(current, "mlflow_http_status", getattr(response, "status_code", None))
        current_sdk_code = (
            _SDK_CODES.get(current.error_code) if isinstance(current, MlflowException) else None
        )
        if isinstance(http_status, int) and (status := _HTTP_CODES.get(http_status)):
            # Some MLflow releases encode a named uniqueness collision as 400.
            # Only this exact application code refines a generic 400/409.
            if http_status in {400, 409} and current_sdk_code == "REMOTE_ALREADY_EXISTS":
                return current_sdk_code
            return status
        sdk_code = sdk_code or current_sdk_code
        if isinstance(current, NewConnectionError):
            transport_code = "CONNECTION_FAILURE"
        elif isinstance(
            current, (TimeoutError, RequestsTimeout, ConnectTimeoutError, ReadTimeoutError)
        ):
            transport_code = "DEPENDENCY_TIMEOUT"
        elif isinstance(current, (ConnectionError, RequestsConnectionError)) and not transport_code:
            transport_code = "CONNECTION_FAILURE"
        if isinstance(current, MaxRetryError) and isinstance(current.reason, BaseException):
            pending.append(current.reason)
        for cause in (current.__context__, current.__cause__):
            if cause is not None:
                pending.append(cause)
    return transport_code or sdk_code or "UNEXPECTED_ERROR"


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
            else error_code(error)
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
