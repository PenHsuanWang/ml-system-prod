from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, SecretStr

from src.domain.identity.models import Principal, User


class StrictRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class LoginRequest(StrictRequest):
    tenant_id: str = Field(
        min_length=1,
        max_length=64,
        pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$",
        description="Tenant identifier scoping the account lookup and issued session.",
    )
    username: str = Field(
        min_length=3,
        max_length=64,
        pattern=r"^[a-zA-Z0-9_.@-]+$",
        description="Tenant-scoped username (matched case-insensitively).",
    )
    password: SecretStr = Field(
        min_length=1,
        max_length=128,
        description="Account password; never echoed in logs or error responses.",
    )


class RegisterRequest(StrictRequest):
    username: str = Field(
        min_length=3,
        max_length=64,
        pattern=r"^[a-zA-Z0-9_.@-]+$",
        description=(
            "Unique username within the authenticated administrator's tenant (case-folded)."
        ),
    )
    password: SecretStr = Field(
        min_length=12,
        max_length=128,
        description="Initial account password (12–128 characters).",
    )
    permissions: set[str] | None = Field(
        default=None,
        max_length=100,
        description=(
            "Optional set of dot-separated permission names (maximum 100) that must be "
            "a subset of the caller's own permissions. When omitted or null, defaults to "
            "member permissions (data.read, kernel.read)."
        ),
    )


class UpdateUserRequest(StrictRequest):
    active: bool | None = Field(
        default=None,
        strict=True,
        description=(
            "Optional account activation flag (strict boolean). Setting false immediately "
            "blocks subsequent session authentication for the user."
        ),
    )
    permissions: set[str] | None = Field(
        default=None,
        max_length=100,
        description=(
            "Optional replacement set of dot-separated permission names (maximum 100), "
            "restricted to permissions held by the calling administrator."
        ),
    )


class TokenResponse(BaseModel):
    access_token: str = Field(
        description=(
            "Session-backed HS256 JWT access token. Send as "
            "'Authorization: Bearer <access_token>' and keep only in volatile memory."
        )
    )
    token_type: str = Field(
        default="bearer",
        description="OAuth2-style token scheme identifier ('bearer').",
    )
    expires_in: int = Field(
        description="Access token and server-side session lifetime in seconds."
    )


class PrincipalResponse(BaseModel):
    user_id: str = Field(description="Hexadecimal unique user identifier within the tenant.")
    tenant_id: str = Field(description="Authenticated tenant boundary derived from the session.")
    username: str = Field(description="Normalized lowercase username.")
    permissions: list[str] = Field(
        description=(
            "Sorted dot-separated Identity permission names currently granted to the account "
            "(for example identity.users.read, ml.train). On ML Management and Gateway routes, "
            "known ml.* names are mapped to colon-delimited ML scopes (such as ml:train); "
            "dotted names and colon scopes are not generally interchangeable."
        )
    )

    @classmethod
    def from_principal(cls, principal: Principal) -> "PrincipalResponse":
        return cls(
            user_id=principal.user_id,
            tenant_id=principal.tenant_id,
            username=principal.username,
            permissions=sorted(principal.permissions),
        )


class UserResponse(PrincipalResponse):
    active: bool = Field(
        description="Whether the account is active and permitted to authenticate."
    )
    created_at: datetime = Field(
        description="UTC ISO-8601 account creation timestamp."
    )

    @classmethod
    def from_user(cls, user: User) -> "UserResponse":
        return cls(
            user_id=user.user_id,
            tenant_id=user.tenant_id,
            username=user.username,
            permissions=sorted(user.permissions),
            active=user.active,
            created_at=user.created_at,
        )
