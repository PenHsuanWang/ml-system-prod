"""Public HTTP error schemas for Core Management and Identity OpenAPI contracts.

These models document the existing runtime error wire representations without
modifying exception handlers or normalizing envelopes across application roles.
"""

from typing import Any, Literal

from pydantic import BaseModel, Field

from src.api.collection_schemas import CollectionAuthenticationError, CollectionError


class PlatformErrorDetail(BaseModel):
    """Error payload inside the inherited backend platform error envelope."""

    code: str = Field(description="Machine-readable error code emitted by the platform handler.")
    message: str = Field(description="Sanitized human-readable explanation of the failure.")


class PlatformErrorEnvelope(BaseModel):
    """Inherited backend error envelope emitted by ``src.api.exceptions``."""

    error: PlatformErrorDetail = Field(description="Structured error code and sanitized message.")
    request_id: str = Field(
        description=(
            "Request correlation identifier recorded by RequestContextMiddleware. "
            "On Management requests without a caller-provided X-Request-ID header, "
            "this value may differ from the outer X-Request-ID response header."
        )
    )


class PayloadTooLargeError(BaseModel):
    """Body-limit rejection emitted by ``BodyLimitMiddleware`` (HTTP 413).

    Omits ``request_id`` from the JSON body; correlate using the ``X-Request-ID``
    response header.
    """

    code: Literal["PAYLOAD_TOO_LARGE"] = Field(
        description="Stable error code for payloads exceeding the configured byte limit."
    )
    message: str = Field(description="Sanitized explanation of the body-limit rejection.")
    retryable: bool = Field(
        description="Always false until the caller reduces the request payload size."
    )


MANAGEMENT_AUTH_ERROR = CollectionAuthenticationError | CollectionError | PlatformErrorEnvelope
MANAGEMENT_UNAVAILABLE_ERROR = CollectionError | PlatformErrorEnvelope
IDENTITY_HTTP_ERROR = PlatformErrorEnvelope | CollectionAuthenticationError
IDENTITY_VALIDATION_ERROR = CollectionError | PlatformErrorEnvelope


def management_responses(
    *,
    bad_request: str | None = None,
    forbidden: str | None = None,
    not_found: str | None = None,
    conflict: str | None = None,
    validation: str | None = None,
    capacity_exceeded: str | None = None,
    unavailable: str | None = None,
    gateway_timeout: str | None = None,
) -> dict[int | str, dict[str, Any]]:
    """Build an accurate OpenAPI error-response map for a Core Management route.

    :param bad_request: Description when HTTP 400 domain errors can occur.
    :param forbidden: Description when HTTP 403 permission denial can occur.
    :param not_found: Description when HTTP 404 missing/invisible errors can occur.
    :param conflict: Description when HTTP 409 state or idempotency conflicts can occur.
    :param validation: Description when HTTP 422 ``SCHEMA_MISMATCH`` responses can occur.
    :param capacity_exceeded: Description when HTTP 429 ``CAPACITY_EXCEEDED`` can occur.
    :param unavailable: Custom HTTP 503 description overriding the default read-retry guidance.
    :param gateway_timeout: Description when HTTP 504 timeout errors (such as Catalog) can occur.
    :return: FastAPI ``responses`` mapping documenting only supported error statuses.
    """
    responses: dict[int | str, dict[str, Any]] = {
        401: {
            "description": (
                "Missing, invalid, expired, or revoked Bearer session; sign in again via "
                "Identity. Production Management returns PlatformErrorEnvelope; test-injected "
                "factories may return CollectionAuthenticationError or CollectionError."
            ),
            "model": MANAGEMENT_AUTH_ERROR,
        },
        413: {
            "description": (
                "Request body exceeds the application-wide 64 KiB BodyLimitMiddleware limit "
                "(applies to all ML Management routes, including routes without declared JSON "
                "request bodies). Reduce the payload; correlate via the X-Request-ID header."
            ),
            "model": PayloadTooLargeError,
        },
        503: {
            "description": unavailable
            or "Identity or SQL storage is unavailable. Retry with bounded backoff.",
            "model": MANAGEMENT_UNAVAILABLE_ERROR,
        },
    }
    if bad_request is not None:
        responses[400] = {"description": bad_request, "model": CollectionError}
    if forbidden is not None:
        responses[403] = {"description": forbidden, "model": CollectionError}
    if not_found is not None:
        responses[404] = {"description": not_found, "model": CollectionError}
    if conflict is not None:
        responses[409] = {"description": conflict, "model": CollectionError}
    if validation is not None:
        responses[422] = {"description": validation, "model": CollectionError}
    if capacity_exceeded is not None:
        responses[429] = {"description": capacity_exceeded, "model": CollectionError}
    if gateway_timeout is not None:
        responses[504] = {"description": gateway_timeout, "model": CollectionError}
    return responses


def identity_responses(
    *,
    authenticated: bool = True,
    bad_request: str | None = None,
    unauthorized: str | None = None,
    forbidden: str | None = None,
    not_found: str | None = None,
    conflict: str | None = None,
    validation: str | None = None,
) -> dict[int | str, dict[str, Any]]:
    """Build an accurate OpenAPI error-response map for an Identity route.

    :param authenticated: Whether missing/invalid Bearer sessions return HTTP 401.
    :param bad_request: Description when HTTP 400 input errors can occur.
    :param unauthorized: Custom HTTP 401 description (for example, login failures).
    :param forbidden: Description when HTTP 403 permission/policy denial can occur.
    :param not_found: Description when HTTP 404 user-not-found errors can occur.
    :param conflict: Description when HTTP 409 conflict errors can occur.
    :param validation: Description when HTTP 422 schema/parameter validation errors can occur.
    :return: FastAPI ``responses`` mapping matching runtime exception handlers.
    """
    responses: dict[int | str, dict[str, Any]] = {
        413: {
            "description": (
                "When mounted on ML Management, requests exceeding the application-wide 64 KiB "
                "BodyLimitMiddleware limit (including routes without declared request bodies) "
                "return PayloadTooLargeError and correlate via X-Request-ID. Standalone template "
                "wiring (server:create_app) does not install BodyLimitMiddleware."
            ),
            "model": PayloadTooLargeError,
        },
        503: {
            "description": (
                "Identity storage or module services are unavailable. Retry with backoff."
            ),
            "model": IDENTITY_HTTP_ERROR,
        },
    }
    if authenticated or unauthorized is not None:
        responses[401] = {
            "description": unauthorized
            or (
                "Missing, invalid, expired, or revoked Bearer session, or deactivated account. "
                "Includes WWW-Authenticate: Bearer. Sign in again."
            ),
            "model": IDENTITY_HTTP_ERROR,
        }
    if bad_request is not None:
        responses[400] = {"description": bad_request, "model": IDENTITY_HTTP_ERROR}
    if forbidden is not None:
        responses[403] = {"description": forbidden, "model": IDENTITY_HTTP_ERROR}
    if not_found is not None:
        responses[404] = {"description": not_found, "model": IDENTITY_HTTP_ERROR}
    if conflict is not None:
        responses[409] = {"description": conflict, "model": IDENTITY_HTTP_ERROR}
    if validation is not None:
        responses[422] = {
            "description": (
                f"{validation} ML Management returns CollectionError (SCHEMA_MISMATCH); "
                "standalone template wiring returns PlatformErrorEnvelope (validation_error)."
            ),
            "model": IDENTITY_VALIDATION_ERROR,
        }
    return responses
