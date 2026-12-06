"""Process readiness checks, independent of HTTP transport and application workflows."""

import asyncio
from collections.abc import Mapping

from src.domain.jobs.errors import DispatcherUnavailable
from src.domain.jobs.ports import JobDispatcher
from src.infrastructure.locking.resources import ResourceCoordinator


async def check_readiness(dispatcher: JobDispatcher, resources: Mapping[str, object]) -> bool:
    """Check the dispatcher and managed storage/lease resources within three seconds."""
    try:
        async with asyncio.timeout(3):
            healthy = await dispatcher.is_ready()
            if "mongodb" in resources:
                from src.infrastructure.persistence.mongo import MongoResource

                mongo = resources["mongodb"]
                if isinstance(mongo, MongoResource):
                    healthy = await mongo.is_ready() and healthy
            for resource in resources.values():
                if isinstance(resource, ResourceCoordinator):
                    healthy = await resource.is_ready() and healthy
    except (DispatcherUnavailable, OSError, TimeoutError):
        return False
    return healthy
