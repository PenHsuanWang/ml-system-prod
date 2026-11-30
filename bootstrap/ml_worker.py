"""Taskiq delivery with terminal-only ACK and durable, paced SQL deferral."""

import asyncio
import json
import logging
import os
import signal
import threading
from time import monotonic

from redis.asyncio import Redis
from taskiq import Context, TaskiqDepends, TaskiqEvents

from bootstrap.ml_config import MLSettings
from bootstrap.ml_telemetry import configure_telemetry
from bootstrap.ml_wiring import build_components
from src.application.training.delivery import acknowledge_terminal
from src.domain.ml import CapacityExceeded, Conflict, NotFound, Unavailable
from src.domain.training.models import TERMINAL, TrainingCommand
from src.infrastructure.messaging.ml_rabbitmq import TASK_NAME
from src.infrastructure.messaging.ml_topology import TRANSPORT_FAILURES, training_command
from src.infrastructure.messaging.training_ack import RedisAcknowledgementStore
from src.infrastructure.ml_tracing import operation
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.shared_models.context import bind_job_context
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)


def build_broker():
    from src.infrastructure.messaging.ml_topology import build_training_broker

    settings = MLSettings.from_env()
    broker = build_training_broker(
        settings.rabbitmq_url, settings.queue_name, settings.ack_timeout_ms
    )
    state = {}
    draining = threading.Event()
    active = set()

    @broker.on_event(TaskiqEvents.WORKER_STARTUP)
    async def startup(_):
        configure_telemetry("supervisor")
        # Taskiq's receiver debug logging includes the whole decoded message.
        logging.getLogger("taskiq.receiver.receiver").setLevel(logging.INFO)
        logger.info("Training worker starting", extra={"event": "training.worker.started"})
        components = build_components(settings)
        for signum in (signal.SIGTERM, signal.SIGINT):
            previous = signal.getsignal(signum)

            def drain(signum, frame, previous=previous):
                draining.set()
                if callable(previous):
                    previous(signum, frame)

            signal.signal(signum, drain)
        snapshots = Redis.from_url(
            os.environ.get("ML_REDIS_URL", "redis://localhost:6379/0"),
            socket_timeout=5,
            socket_connect_timeout=5,
        )
        state.update(
            components=components,
            supervisor=components.supervisor(draining=draining.is_set),
            outbox=SQLOutboxRepository(components.database),
            snapshots=snapshots,
            acknowledgement=RedisAcknowledgementStore(snapshots, settings.retention_seconds),
        )

    @broker.on_event(TaskiqEvents.WORKER_SHUTDOWN)
    async def shutdown(_):
        draining.set()
        if active:
            await asyncio.gather(*active, return_exceptions=True)
        state["components"].database.close()
        await state["snapshots"].aclose()
        logger.info("Training worker stopped", extra={"event": "training.worker.stopped"})

    def uncertain(phase: str) -> None:
        logger.warning(
            "Training broker disposition is uncertain",
            extra={
                "event": "training.delivery.disposition_failed",
                "phase": phase,
            },
        )
        # Close this consumer through Taskiq's existing drain. No retry on this channel.
        if not draining.is_set():
            os.kill(os.getpid(), signal.SIGTERM)

    async def reject(delivery, *, requeue: bool, event: str, started: float) -> bool:
        try:
            await asyncio.wait_for(delivery.reject(requeue=requeue), timeout=5)
        except TRANSPORT_FAILURES:
            uncertain("reject")
            return False
        else:
            logger.info(
                "Training delivery negatively disposed",
                extra={
                    "event": event,
                    "elapsed_ms": (monotonic() - started) * 1000,
                },
            )
            return True

    async def run(command: TrainingCommand, context: Context, delivery) -> dict:
        started = monotonic()
        components = state["components"]
        try:
            job = await asyncio.to_thread(components.training.validate_delivery, command)
        except (Conflict, NotFound):
            await reject(
                delivery, requeue=False, event="training.delivery.quarantined", started=started
            )
            return {"state": "INVALID"}
        except Unavailable:
            await asyncio.sleep(settings.heartbeat_seconds)
            await reject(
                delivery, requeue=True, event="training.delivery.requeued", started=started
            )
            return {"state": "SQL_UNAVAILABLE"}

        if not draining.is_set() and job.state in {"ACCEPTED", "QUEUED", "RETRY_WAIT"}:
            try:
                supervisor = state["supervisor"]
                if settings.training_backend == "pod" and not await asyncio.to_thread(
                    supervisor.executor.capacity_available
                ):
                    raise CapacityExceeded("Physical Pod training slot is occupied")
                await asyncio.to_thread(supervisor.execute, command)
            except CapacityExceeded:
                logger.info(
                    "Physical training slot is occupied",
                    extra={
                        "event": "training.capacity.blocked",
                    },
                )
            except Exception:
                # The committed claim, launch intent and result remain authoritative.
                # An unexpected handler error is visible and still needs safe disposition.
                logger.warning(
                    "Training requires reconciliation",
                    extra={
                        "event": "training.reconciliation.pending",
                    },
                )

        attempted_ack = False

        async def ack() -> None:
            nonlocal attempted_ack
            attempted_ack = True
            await asyncio.wait_for(context.ack(), timeout=5)

        if not draining.is_set() or job.state in TERMINAL:
            try:
                snapshot = await acknowledge_terminal(
                    components.training, command, state["acknowledgement"], ack
                )
                if snapshot is not None:
                    try:
                        await asyncio.to_thread(state["outbox"].settle, command)
                    except Unavailable:
                        logger.warning(
                            "Training ACK replay may still be scheduled",
                            extra={
                                "event": "training.ack.settlement_pending",
                            },
                        )
                    return snapshot
            except (Conflict, NotFound):
                await reject(
                    delivery, requeue=False, event="training.delivery.quarantined", started=started
                )
                return {"state": "INVALID"}
            except (Unavailable, *TRANSPORT_FAILURES):
                if attempted_ack:
                    uncertain("ack")
                    return {"state": "ACK_UNCERTAIN"}

        try:
            await asyncio.to_thread(state["outbox"].defer, command, settings.stale_after)
        except Unavailable:
            await asyncio.sleep(settings.heartbeat_seconds)
            await reject(
                delivery, requeue=True, event="training.delivery.requeued", started=started
            )
            return {"state": "SQL_UNAVAILABLE"}
        except Conflict:
            await reject(
                delivery, requeue=False, event="training.delivery.quarantined", started=started
            )
            return {"state": "INVALID"}
        logger.info(
            "Training delivery replay schedule committed",
            extra={
                "event": "training.recovery.handoff_committed",
            },
        )
        deferred = await reject(
            delivery, requeue=False, event="training.delivery.deferred", started=started
        )
        return {"state": "DEFERRED" if deferred else "DISPOSITION_UNCERTAIN"}

    @broker.task(task_name=TASK_NAME, ack_type="manual")
    async def execute(
        payload: dict,
        context: Context = TaskiqDepends(),  # noqa: B008 - Taskiq injects this dependency.
    ) -> dict:
        command = training_command(payload)
        delivery = broker.original(command.command_id)
        carrier = json.loads(command.context_json)
        with (
            bind_job_context(command.job_id, carrier.get("x-request-id")),
            diagnostic_context(attempt_id=command.attempt_id, outbox_event_id=command.command_id),
            operation(
                "ml.training.execute",
                carrier=carrier,
                attributes={
                    "ml.job_id": command.job_id,
                    "ml.attempt_id": command.attempt_id,
                    "ml.command_id": command.command_id,
                },
            ),
        ):
            logger.info("Training command received", extra={"event": "training.delivery.received"})
            task = asyncio.create_task(run(command, context, delivery))
            active.add(task)
            task.add_done_callback(active.discard)
            return await asyncio.shield(task)

    return broker


broker = build_broker()
