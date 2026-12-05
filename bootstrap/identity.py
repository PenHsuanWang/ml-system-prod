import asyncio
import logging
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import cast

from bootstrap.components import ModuleContext, ModuleDefinition, ModuleExports
from src.api.identity.routers import router
from src.application.identity.facade import IdentityServices
from src.application.identity.service import IdentityService
from src.config.settings import Settings
from src.domain.identity.errors import IdentityUnavailable
from src.domain.identity.ports import IdentityRepository, ThreadRunner
from src.infrastructure.persistence.identity_sql import IdentitySQL, SQLIdentityRepository
from src.infrastructure.security import Argon2PasswordHasher, JwtTokenCodec

logger = logging.getLogger(__name__)


async def build_identity_services(
    settings: Settings, repository: IdentityRepository, runner: ThreadRunner
) -> IdentityServices:
    secret = settings.jwt_secret
    if secret is None:
        raise ValueError("JWT secret is required when identity is enabled")
    await repository.ensure_indexes()
    passwords = Argon2PasswordHasher(runner, settings.password_hash_concurrency)
    dummy_hash = await passwords.hash(secrets.token_urlsafe(32))
    service = IdentityService(
        repository,
        passwords,
        JwtTokenCodec(secret.get_secret_value(), settings.jwt_issuer, settings.jwt_audience),
        access_token_seconds=settings.access_token_seconds,
        dummy_password_hash=dummy_hash,
    )
    return IdentityServices(service)


async def _cleanup(repository: SQLIdentityRepository) -> None:
    while True:
        await asyncio.sleep(300)
        try:
            await repository.cleanup_expired(datetime.now(UTC))
        except IdentityUnavailable:
            logger.warning(
                "Identity cleanup could not complete", extra={"event": "identity.cleanup.failed"}
            )


def build_identity_module(settings: Settings) -> ModuleDefinition:
    @asynccontextmanager
    async def lifespan(context: ModuleContext) -> AsyncIterator[ModuleExports]:
        runner = context.resources.get("threads")
        if runner is None:
            raise RuntimeError("Identity requires a bounded thread executor")
        typed_runner = cast(ThreadRunner, runner)
        if settings.identity_database_url is None:
            from src.infrastructure.persistence.identity import MongoIdentityRepository
            from src.infrastructure.persistence.mongo import MongoResource

            mongo = context.resources.get("mongodb")
            if not isinstance(mongo, MongoResource):
                raise RuntimeError("Generic Identity requires MongoDB")
            services = await build_identity_services(
                settings,
                MongoIdentityRepository(mongo.database),
                typed_runner,
            )
            yield ModuleExports(services=services)
            return
        resource = context.resources.get("identity-sql")
        if not isinstance(resource, IdentitySQL):
            raise RuntimeError("SQL Identity requires an owned SQL resource")
        repository = SQLIdentityRepository(resource)
        services = await build_identity_services(settings, repository, typed_runner)
        cleanup = asyncio.create_task(_cleanup(repository))
        try:
            yield ModuleExports(services=services)
        finally:
            cleanup.cancel()
            await asyncio.gather(cleanup, return_exceptions=True)

    return ModuleDefinition(name="identity", routers=(router,), lifespan=lifespan, kind="platform")
