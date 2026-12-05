"""Construct the existing Identity SQL adapters at ML runtime boundaries."""

import os

from src.config.identity import identity_database_url
from src.infrastructure.ml_identity_sql import SQLActorResolver
from src.infrastructure.persistence.identity_sql import IdentityRole, IdentitySQL


def identity_sql(role: IdentityRole, url: str | None = None) -> IdentitySQL:
    return IdentitySQL(
        identity_database_url(
            url if url is not None else os.environ.get("APP_IDENTITY_DATABASE_URL", "")
        ),
        role=role,
    )


def session_resolver(role: IdentityRole) -> SQLActorResolver:
    secret = os.environ.get("APP_JWT_SECRET", "")
    if len(secret.encode()) < 32:
        raise ValueError("JWT signing material is too short")
    return SQLActorResolver(
        identity_sql(role),
        secret,
        os.environ.get("APP_JWT_ISSUER", "backend"),
        os.environ.get("APP_JWT_AUDIENCE", "backend-api"),
    )
