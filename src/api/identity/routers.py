from typing import Annotated

from fastapi import APIRouter, Body, Path, Query, Request, Response, status

from src.api.auth import (
    IdentityDependency,
    PrincipalDependency,
    identity_http_error,
)
from src.api.identity.schemas import (
    LoginRequest,
    PrincipalResponse,
    RegisterRequest,
    TokenResponse,
    UpdateUserRequest,
    UserResponse,
)
from src.api.ml_error_schemas import identity_responses
from src.domain.identity.errors import IdentityError

router = APIRouter(tags=["identity"])

_LOGIN_EXAMPLES = {
    "login": {
        "summary": "Synthetic tenant login credentials",
        "value": {
            "tenant_id": "synthetic-tenant",
            "username": "synthetic-user",
            "password": "synthetic-example-passphrase",
        },
    },
}

_REGISTER_EXAMPLES = {
    "default_member": {
        "summary": "Register a member with default permissions in caller's tenant",
        "value": {
            "username": "synthetic-member",
            "password": "synthetic-example-passphrase",
        },
    },
    "explicit_permissions": {
        "summary": "Register a user with explicit dotted permissions held by caller",
        "value": {
            "username": "synthetic-trainer",
            "password": "synthetic-example-passphrase",
            "permissions": ["ml.train", "ml.dataset.read"],
        },
    },
}

_UPDATE_USER_EXAMPLES = {
    "update_permissions": {
        "summary": "Replace a tenant user's dotted permissions",
        "value": {
            "permissions": ["ml.model.read", "ml.deployment.read"],
        },
    },
    "deactivate": {
        "summary": "Deactivate a tenant user account",
        "value": {
            "active": False,
        },
    },
}


@router.post(
    "/login",
    operation_id="login_api_v1_identity_login_post",
    response_model=TokenResponse,
    summary="Sign in and obtain a session-backed access token",
    description=(
        "Unauthenticated credential exchange scoped to `tenant_id`. Validates `username` "
        "(case-insensitively) and `password`, enforces login-attempt rate limits, creates a "
        "server-side session, and returns a short-lived HS256 JWT (`access_token`, "
        "`token_type='bearer'`, `expires_in` seconds).\n\n"
        "Responses set `Cache-Control: no-store` and `Pragma: no-cache`. Store the token only in "
        "volatile memory and pass it as `Authorization: Bearer <access_token>`. Unknown users, "
        "wrong passwords, inactive accounts, and exceeded attempt limits all return 401 "
        "`Invalid credentials`. Not idempotent: each successful login creates a distinct session. "
        "Call `GET /api/v1/identity/me` or `GET /api/v1/platform/capabilities` next."
    ),
    responses=identity_responses(
        authenticated=False,
        unauthorized=(
            "Invalid tenant/username/password, inactive account, or exceeded login-attempt "
            "limit. Includes WWW-Authenticate: Bearer."
        ),
        validation="Invalid or unknown credential fields.",
    ),
)
async def login(
    body: Annotated[LoginRequest, Body(openapi_examples=_LOGIN_EXAMPLES)],
    response: Response,
    services: IdentityDependency,
) -> TokenResponse:
    try:
        result = await services.service.login(
            body.tenant_id, body.username, body.password.get_secret_value()
        )
    except IdentityError as error:
        raise identity_http_error(error) from None
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    return TokenResponse(access_token=result.access_token, expires_in=result.expires_in)


@router.get(
    "/me",
    operation_id="me_api_v1_identity_me_get",
    response_model=PrincipalResponse,
    summary="Inspect the authenticated account and permissions",
    description=(
        "Requires a valid, non-revoked, non-expired Bearer session. Synchronous read-only query "
        "(safe for bounded retry on transient 503). Re-validates the server-side session and "
        "reloads the active user's current permissions from Identity storage on every call.\n\n"
        "**Permission representation:** Returns sorted dot-separated Identity permission names "
        "(for example `identity.users.read`, `ml.train`). On ML Management and Prediction "
        "Gateway routes, known `ml.*` dotted permissions are mapped to colon-delimited ML scopes "
        "(`ml:train`, `ml:model:read`, etc.) when resolving an ML `Actor`; dotted names and "
        "colon scopes are not generally interchangeable. Use `GET /api/v1/platform/capabilities` "
        "to discover enabled ML entry points for the current account."
    ),
    responses=identity_responses(authenticated=True),
)
async def me(principal: PrincipalDependency) -> PrincipalResponse:
    return PrincipalResponse.from_principal(principal)


@router.post(
    "/logout",
    operation_id="logout_api_v1_identity_logout_post",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Revoke the current authenticated session",
    description=(
        "Requires a valid Bearer session. Immediately revokes only the presented token's "
        "server-side session and returns HTTP 204 No Content with an empty response body "
        "(no JSON envelope). Subsequent requests using the revoked token return 401. Other "
        "active sessions for the same account remain unaffected until they expire or log out."
    ),
    responses={
        204: {"description": "Current session revoked; response body is empty."},
        **identity_responses(authenticated=True),
    },
)
async def logout(
    request: Request, principal: PrincipalDependency, services: IdentityDependency
) -> Response:
    try:
        await services.service.logout(principal, request.state.access_token)
    except IdentityError as error:
        raise identity_http_error(error) from None
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/register",
    operation_id="register_api_v1_identity_register_post",
    response_model=UserResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Register a user in the caller's tenant",
    description=(
        "Requires `identity.users.create`. Creates an active user inside the authenticated "
        "administrator's `tenant_id` (cross-tenant registration is unsupported and extra fields "
        "such as `tenant_id` are rejected with 422).\n\n"
        "**Constraints:** `username` (3–64 characters) is case-folded and unique within the "
        "tenant. `password` must be 12–128 characters. If `permissions` is omitted or null, "
        "default member permissions (`data.read`, `kernel.read`) are granted; otherwise all "
        "requested permissions must be dot-separated (`a.b`) and already held by the caller. "
        "Not idempotent: repeating registration for an existing username returns 409."
    ),
    responses=identity_responses(
        authenticated=True,
        bad_request="Invalid username, password length, or dot-separated permission format.",
        forbidden=(
            "Caller lacks identity.users.create or attempted to grant permissions not held "
            "by the caller."
        ),
        conflict="Username already exists in the caller's tenant.",
        validation="Invalid or unknown fields in the registration request body.",
    ),
)
async def register(
    body: Annotated[RegisterRequest, Body(openapi_examples=_REGISTER_EXAMPLES)],
    principal: PrincipalDependency,
    services: IdentityDependency,
) -> UserResponse:
    try:
        user = await services.service.register(
            principal,
            body.username,
            body.password.get_secret_value(),
            frozenset(body.permissions) if body.permissions is not None else None,
        )
    except IdentityError as error:
        raise identity_http_error(error) from None
    return UserResponse.from_user(user)


@router.get(
    "/users",
    operation_id="list_users_api_v1_identity_users_get",
    response_model=list[UserResponse],
    summary="List users in the caller's tenant",
    description=(
        "Requires `identity.users.read`. Synchronous read-only query (safe for bounded retry on "
        "transient 503) returning users belonging strictly to the caller's tenant, ordered by "
        "ascending `username` and capped by `limit` (1–100, default 100). Password hashes are "
        "never returned. This endpoint does not provide cursor/offset pagination."
    ),
    responses=identity_responses(
        authenticated=True,
        bad_request="Invalid limit value.",
        forbidden="Caller lacks identity.users.read.",
        validation="Invalid limit query parameter.",
    ),
)
async def list_users(
    principal: PrincipalDependency,
    services: IdentityDependency,
    limit: Annotated[
        int,
        Query(
            ge=1,
            le=100,
            description="Maximum number of tenant users to return (1–100, default 100).",
        ),
    ] = 100,
) -> list[UserResponse]:
    try:
        users = await services.service.list_users(principal, limit)
    except IdentityError as error:
        raise identity_http_error(error) from None
    return [UserResponse.from_user(user) for user in users]


@router.patch(
    "/users/{user_id}",
    operation_id="update_user_api_v1_identity_users__user_id__patch",
    response_model=UserResponse,
    summary="Update a tenant user's active status or permissions",
    description=(
        "Requires `identity.users.manage`. Synchronous tenant-scoped account update. Provide at "
        "least one of `active` or `permissions` (an empty payload returns 400). Administrators "
        "cannot modify their own account (403) and cannot grant permissions they do not hold "
        "(403).\n\n"
        "Deactivating an account (`active=false`) immediately blocks subsequent session "
        "authentication. Updating `permissions` replaces the user's permission set for "
        "subsequent requests.\n\n"
        "**Retry semantics:** Repeating the same update may produce the same state in the "
        "absence of concurrent changes, but this operation has no idempotency-key or "
        "conditional-revision contract; replaying an ambiguous request can overwrite an "
        "intervening update by another authorized administrator. Re-read the current user "
        "state before retrying after an ambiguous outcome. Authorization is re-enforced on "
        "every request."
    ),
    responses=identity_responses(
        authenticated=True,
        bad_request="Neither active nor permissions was provided, or permission format is invalid.",
        forbidden=(
            "Caller lacks identity.users.manage, attempted to modify their own account, or "
            "attempted to grant permissions they do not hold."
        ),
        not_found="User does not exist in the caller's tenant.",
        validation="Invalid user_id path format or invalid/unknown request body fields.",
    ),
)
async def update_user(
    user_id: Annotated[
        str,
        Path(
            pattern=r"^[a-f0-9]{32}$",
            description="32-character lowercase hexadecimal user identifier within the tenant.",
        ),
    ],
    body: Annotated[UpdateUserRequest, Body(openapi_examples=_UPDATE_USER_EXAMPLES)],
    principal: PrincipalDependency,
    services: IdentityDependency,
) -> UserResponse:
    try:
        user = await services.service.update_user(
            principal,
            user_id,
            active=body.active,
            permissions=frozenset(body.permissions) if body.permissions is not None else None,
        )
    except IdentityError as error:
        raise identity_http_error(error) from None
    return UserResponse.from_user(user)
