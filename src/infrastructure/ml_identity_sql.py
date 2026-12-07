"""Current actor resolution through the role's narrow Identity SQL view."""

import hmac
from collections.abc import Callable
from datetime import UTC, datetime

import jwt
from sqlalchemy import select

from src.domain.identity.errors import IdentityUnavailable
from src.domain.ml import (
    Actor,
    AuthenticationRequired,
    Forbidden,
    TransientDependency,
    Unavailable,
)
from src.infrastructure.persistence.identity_schema import active_actors, active_sessions
from src.infrastructure.persistence.identity_sql import (
    IdentityConnectionUnavailable,
    IdentitySQL,
    decode_identity_permissions,
)


class SQLActiveActorResolver:
    """Reauthorize an admitted background job against the current account."""

    def __init__(self, sql: IdentitySQL) -> None:
        self._sql = sql

    def resolve_active(self, tenant_id: str, user_id: str) -> Actor:
        try:
            with self._sql.transaction() as connection:
                permissions = connection.execute(
                    select(active_actors.c.permissions).where(
                        active_actors.c.tenant_id == tenant_id,
                        active_actors.c.user_id == user_id,
                    )
                ).first()
            if permissions is None:
                raise Forbidden("DatasetBuilder principal is unavailable")
            return Actor.from_identity(
                tenant_id, user_id, decode_identity_permissions(permissions[0])
            )
        except IdentityConnectionUnavailable:
            raise TransientDependency("Identity storage is unavailable") from None
        except IdentityUnavailable:
            raise Unavailable("Identity storage is unavailable") from None

    def ready(self) -> bool:
        return self._sql.ready(active_actors)

    def close(self) -> None:
        self._sql.close()


class SQLActorResolver:
    """Validate a signed token and fetch its active session and current account."""

    def __init__(
        self,
        sql: IdentitySQL,
        secret: str,
        issuer: str,
        audience: str,
        *,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        if len(secret.encode()) < 32:
            raise ValueError("JWT secret must contain at least 32 bytes")
        self._sql = sql
        self._secret, self._issuer, self._audience = secret, issuer, audience
        self._clock = clock

    async def resolve(self, token: str) -> Actor:
        try:
            claims = jwt.decode(
                token,
                self._secret,
                algorithms=["HS256"],
                issuer=self._issuer,
                audience=self._audience,
                options={"require": ["sub", "tenant", "session", "jti", "exp", "iat"]},
            )
        except (jwt.InvalidTokenError, TypeError, ValueError, OverflowError):
            raise AuthenticationRequired("Invalid credentials") from None
        if any(
            not isinstance(claims[key], str) or not claims[key]
            for key in ("sub", "tenant", "session", "jti")
        ):
            raise AuthenticationRequired("Invalid credentials")

        tenant_id, user_id = claims["tenant"], claims["sub"]
        try:
            return await self._sql.run(
                lambda: self._resolve(tenant_id, user_id, claims["session"], claims["jti"])
            )
        except IdentityUnavailable:
            raise Unavailable("Identity storage is unavailable") from None

    def _resolve(self, tenant_id: str, user_id: str, session_id: str, jti: str) -> Actor:
        view = active_sessions.c
        with self._sql.transaction() as connection:
            session = connection.execute(
                select(view.jti, view.expires_at, view.permissions).where(
                    view.tenant_id == tenant_id,
                    view.user_id == user_id,
                    view.session_id == session_id,
                )
            ).one_or_none()
        if (
            session is None
            or session.expires_at <= self._clock()
            or not hmac.compare_digest(session.jti.encode(), jti.encode())
        ):
            raise AuthenticationRequired("Invalid credentials")
        return Actor.from_identity(
            tenant_id, user_id, decode_identity_permissions(session.permissions)
        )

    async def ready(self) -> bool:
        try:
            return await self._sql.run(lambda: self._sql.ready(active_sessions))
        except IdentityUnavailable:
            return False

    def close(self) -> None:
        self._sql.close()

    async def aclose(self) -> None:
        await self._sql.aclose()
