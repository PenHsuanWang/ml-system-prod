"""Training quorum topology and a single original AMQP delivery for manual disposition."""

import asyncio
import json
import logging
from hashlib import sha256
from string import hexdigits
from uuid import UUID

from aio_pika.exceptions import AMQPException
from taskiq.acks import AckableMessage, AcknowledgeType
from taskiq_aio_pika import AioPikaBroker, Exchange, Queue, QueueType

from src.domain.training.models import TrainingCommand
from src.infrastructure.messaging.ml_rabbitmq import TASK_NAME
from src.utils.validation import is_valid_request_id

TRANSPORT_FAILURES = (AMQPException, OSError, RuntimeError)
logger = logging.getLogger(__name__)


def training_command(payload: dict) -> TrainingCommand:
    command = TrainingCommand(**payload)
    if (
        command.schema_version != "1"
        or not all(
            isinstance(key, str) and len(key) == 36 and str(UUID(key)) == key
            for key in (
                command.command_id,
                command.job_id,
                command.attempt_id,
            )
        )
        or not isinstance(command.spec_digest, str)
        or len(command.spec_digest) != 64
        or any(character not in hexdigits for character in command.spec_digest)
        or not isinstance(command.context_json, str)
        or len(command.context_json) > 8192
    ):
        raise ValueError("Invalid training command")
    carrier = json.loads(command.context_json)
    if (
        not isinstance(carrier, dict)
        or any(
            key not in {"traceparent", "tracestate", "x-request-id"}
            or not isinstance(value, str)
            or len(value) > 512
            for key, value in carrier.items()
        )
        or ("x-request-id" in carrier and not is_valid_request_id(carrier["x-request-id"]))
    ):
        raise ValueError("Invalid training delivery context")
    return command


class TrainingBroker(AioPikaBroker):
    def __init__(self, url: str, queue_name: str, ack_timeout_ms: int):
        super().__init__(
            url,
            exchange=Exchange(name=queue_name + ".exchange", durable=True),
            task_queues=[
                Queue(
                    name=queue_name,
                    type=QueueType.QUORUM,
                    durable=True,
                    routing_key=queue_name,
                    arguments={"x-consumer-timeout": ack_timeout_ms},
                )
            ],
            qos=1,
        )
        self.training_queue = queue_name
        self.delivery = None

    def _valid(self, delivery) -> bool:
        if len(delivery.body) > 16384:
            return False
        try:
            envelope = json.loads(delivery.body)
            args = envelope["args"]
            labels = envelope["labels"]
            return (
                envelope["task_name"] == TASK_NAME
                and isinstance(args, list)
                and len(args) == 1
                and envelope["kwargs"] == {}
                and labels == {"ack_type": "manual", "queue_name": self.training_queue}
                and envelope["task_id"]
                == delivery.message_id
                == training_command(args[0]).command_id
            )
        except (ValueError, KeyError, TypeError, RecursionError):
            return False

    async def listen(self):
        if self.read_channel is None:
            raise RuntimeError("Training broker is not started")
        await self.read_channel.set_qos(prefetch_count=1)
        queue = await self.read_channel.get_queue(self.training_queue)
        async with queue.iterator() as incoming:
            async for delivery in incoming:
                if not self._valid(delivery):
                    await asyncio.wait_for(delivery.reject(requeue=False), timeout=5)
                    logger.warning(
                        "Invalid training envelope dead-lettered",
                        extra={
                            "event": "training.delivery.quarantined",
                            "content_digest": sha256(delivery.body).hexdigest(),
                        },
                    )
                    continue
                # QoS 1 keeps this packet current until ACK or negative disposition.
                self.delivery = delivery
                yield AckableMessage(data=delivery.body, ack=delivery.ack)

    def original(self, command_id: str):
        delivery = self.delivery
        if delivery is None or delivery.message_id != command_id or delivery.processed:
            raise RuntimeError("Training broker delivery is no longer current")
        return delivery


def build_training_broker(url: str, queue_name: str, ack_timeout_ms: int) -> TrainingBroker:
    if not hasattr(AcknowledgeType, "MANUAL"):
        raise RuntimeError("Installed Taskiq lacks the required manual ACK contract")
    return TrainingBroker(url, queue_name, ack_timeout_ms)
