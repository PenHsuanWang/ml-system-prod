"""At-least-once relay: leases are separate from network publication."""

import asyncio
import json
import logging
from time import monotonic
from typing import Protocol

from src.application.training.ports import CommandPublisher
from src.domain.training.models import LeasedCommand
from src.shared_models.context import bind_job_context
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)


class OutboxRepository(Protocol):
    def lease(self, limit: int) -> tuple[LeasedCommand, ...]: ...
    def published(self, item: LeasedCommand) -> None: ...
    def retry(self, item: LeasedCommand) -> None: ...


class OutboxRelay:
    def __init__(self, repository: OutboxRepository, publisher: CommandPublisher) -> None:
        self.repository, self.publisher = repository, publisher

    async def run_once(self, limit: int = 10) -> int:
        try:
            items = await asyncio.to_thread(self.repository.lease, limit)
        except Exception:
            logger.error(
                "Outbox lease acquisition failed",
                exc_info=True,
                extra={"event": "relay.lease.failed", "phase": "lease"},
            )
            raise
        logger.debug(
            "Outbox lease acquired", extra={"event": "relay.outbox.leased", "processed": len(items)}
        )
        published = 0
        for item in items:
            command = item.command
            try:
                carrier = json.loads(command.context_json)
            except (ValueError, TypeError, RecursionError):
                carrier = {}
            if not isinstance(carrier, dict):
                carrier = {}
            with (
                bind_job_context(
                    command.job_id,
                    carrier.get("x-request-id")
                    if isinstance(carrier.get("x-request-id"), str)
                    else None,
                ),
                diagnostic_context(
                    attempt_id=command.attempt_id,
                    outbox_event_id=command.command_id,
                ),
            ):
                started = monotonic()
                try:
                    await self.publisher.publish(command)
                except Exception:
                    logger.warning(
                        "Command publication failed",
                        exc_info=True,
                        extra={"event": "relay.publish.failed", "phase": "broker"},
                    )
                    try:
                        await asyncio.to_thread(self.repository.retry, item)
                    except Exception:
                        logger.error(
                            "Outbox retry handling failed",
                            exc_info=True,
                            extra={"event": "relay.retry.failed", "phase": "retry"},
                        )
                        raise
                    logger.warning(
                        "Outbox retry handling returned", extra={"event": "relay.retry.completed"}
                    )
                else:
                    logger.info(
                        "Broker publication confirmed",
                        extra={
                            "event": "relay.publish.succeeded",
                            "elapsed_ms": (monotonic() - started) * 1000,
                        },
                    )
                    try:
                        await asyncio.to_thread(self.repository.published, item)
                    except Exception:
                        logger.error(
                            "Outbox finalization failed",
                            exc_info=True,
                            extra={"event": "relay.outbox.finalization.failed", "phase": "sql"},
                        )
                        raise
                    logger.info(
                        "Outbox finalization committed",
                        extra={"event": "relay.outbox.marked_published"},
                    )
                    published += 1
        return published
