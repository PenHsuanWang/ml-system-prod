"""Typed Identity tables and narrow authorization views."""

from datetime import UTC, datetime, timedelta
from typing import Any

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.engine import Dialect
from sqlalchemy.types import TypeDecorator, TypeEngine

IDENTITY_SCHEMA = "identity"
USERNAME_UNIQUE = "uq_identity_users_tenant_username"
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


class IdentityTimestamp(TypeDecorator[datetime]):
    """TIMESTAMPTZ in PostgreSQL, signed epoch microseconds in SQLite."""

    impl = sa.DateTime
    cache_ok = True

    def load_dialect_impl(self, dialect: Dialect) -> TypeEngine[Any]:
        if dialect.name == "sqlite":
            return dialect.type_descriptor(sa.BigInteger())
        return dialect.type_descriptor(sa.DateTime(timezone=True))

    def process_bind_param(self, value: datetime | None, dialect: Dialect) -> datetime | int | None:
        if value is None:
            return None
        if value.utcoffset() is None:
            raise ValueError("Identity timestamps must include a timezone")
        utc = value.astimezone(UTC)
        if dialect.name == "sqlite":
            delta = utc - _EPOCH
            return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
        return utc

    def process_result_value(
        self, value: datetime | int | None, dialect: Dialect
    ) -> datetime | None:
        if value is None:
            return None
        if isinstance(value, int):
            return _EPOCH + timedelta(microseconds=value)
        if value.utcoffset() is None:
            raise ValueError("Identity timestamps must include a timezone")
        return value.astimezone(UTC)


def _key() -> sa.Text:
    return sa.Text(collation="C").with_variant(sa.Text(collation="BINARY"), "sqlite")


def _permissions() -> TypeEngine[Any]:
    return ARRAY(sa.Text()).with_variant(sa.JSON(none_as_null=True), "sqlite")


def identity_tables(schema: str | None) -> tuple[sa.Table, sa.Table, sa.Table]:
    """Build the frozen 0012 table shape for Alembic and current adapters."""
    metadata = sa.MetaData(schema=schema)
    users = sa.Table(
        "users",
        metadata,
        sa.Column("user_id", _key(), primary_key=True),
        sa.Column("tenant_id", _key(), nullable=False),
        sa.Column("username", _key(), nullable=False),
        sa.Column("password_hash", sa.Text, nullable=False),
        sa.Column("permissions", _permissions(), nullable=False),
        sa.Column("active", sa.Boolean, nullable=False),
        sa.Column("created_at", IdentityTimestamp(), nullable=False),
        sa.UniqueConstraint("tenant_id", "username", name=USERNAME_UNIQUE),
        sa.UniqueConstraint("tenant_id", "user_id", name="uq_identity_users_tenant_user"),
        sa.CheckConstraint(
            "length(user_id) > 0 AND length(tenant_id) > 0 AND length(username) > 0 "
            "AND length(password_hash) > 0",
            name="ck_identity_users_nonempty",
        ),
    )
    qualified_users = f"{schema}.users" if schema else "users"
    sessions = sa.Table(
        "sessions",
        metadata,
        sa.Column("session_id", _key(), primary_key=True),
        sa.Column("tenant_id", _key(), nullable=False),
        sa.Column("user_id", _key(), nullable=False),
        sa.Column("jti", _key(), nullable=False),
        sa.Column("expires_at", IdentityTimestamp(), nullable=False),
        sa.Column("revoked", sa.Boolean, nullable=False),
        sa.Column("revoked_at", IdentityTimestamp()),
        sa.ForeignKeyConstraint(
            ["tenant_id", "user_id"],
            [f"{qualified_users}.tenant_id", f"{qualified_users}.user_id"],
            name="fk_identity_sessions_tenant_user",
        ),
        sa.CheckConstraint(
            "length(session_id) > 0 AND length(tenant_id) > 0 AND length(user_id) > 0 "
            "AND length(jti) > 0",
            name="ck_identity_sessions_nonempty",
        ),
        sa.Index("ix_identity_sessions_tenant_user", "tenant_id", "user_id"),
        sa.Index("ix_identity_sessions_expiry", "expires_at"),
    )
    attempts = sa.Table(
        "login_attempts",
        metadata,
        sa.Column("attempt_key", _key(), primary_key=True),
        sa.Column("tenant_id", _key(), nullable=False),
        sa.Column("count", sa.BigInteger, nullable=False),
        sa.Column("expires_at", IdentityTimestamp(), nullable=False),
        sa.CheckConstraint("count >= 1", name="ck_identity_attempts_positive"),
        sa.CheckConstraint(
            "length(attempt_key) > 0 AND length(tenant_id) > 0",
            name="ck_identity_attempts_nonempty",
        ),
        sa.Index("ix_identity_attempts_expiry", "expires_at"),
    )
    return users, sessions, attempts


users, sessions, login_attempts = identity_tables(IDENTITY_SCHEMA)

# Real views are created by Alembic. These projections are only for typed reads.
_view_metadata = sa.MetaData(schema=IDENTITY_SCHEMA)
active_sessions = sa.Table(
    "v_active_sessions",
    _view_metadata,
    sa.Column("session_id", _key()),
    sa.Column("tenant_id", _key()),
    sa.Column("user_id", _key()),
    sa.Column("jti", _key()),
    sa.Column("expires_at", IdentityTimestamp()),
    sa.Column("permissions", _permissions()),
)
active_actors = sa.Table(
    "v_active_actors",
    _view_metadata,
    sa.Column("user_id", _key()),
    sa.Column("tenant_id", _key()),
    sa.Column("permissions", _permissions()),
)
