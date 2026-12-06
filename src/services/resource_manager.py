from collections.abc import Mapping
from contextlib import AsyncExitStack
from types import MappingProxyType

from src.config.settings import Settings
from src.infrastructure.locking.resources import ResourceCoordinator
from src.infrastructure.persistence.identity_sql import IdentitySQL
from src.services.concurrency import BoundedThreadExecutor


async def open_resources(stack: AsyncExitStack, settings: Settings) -> Mapping[str, object]:
    resources: dict[str, object] = {}
    threads = BoundedThreadExecutor(settings)
    stack.push_async_callback(threads.aclose)
    await threads.start()
    resources["threads"] = threads
    if settings.identity_enabled and settings.identity_database_url is not None:
        identity_sql = IdentitySQL(
            settings.identity_database_url.get_secret_value(), role="management"
        )
        stack.push_async_callback(identity_sql.aclose)
        resources["identity-sql"] = identity_sql
    if settings.mongo_enabled:
        from src.infrastructure.persistence.mongo import MongoResource

        mongodb = MongoResource(settings)
        stack.push_async_callback(mongodb.aclose)
        await mongodb.start()
        resources["mongodb"] = mongodb
    coordinator = ResourceCoordinator(settings)
    stack.push_async_callback(coordinator.aclose)
    await coordinator.start()
    resources["leases"] = coordinator
    return MappingProxyType(resources)
