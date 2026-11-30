"""Leased confirmed publication of initial and deferred training commands."""

import logging
import random
import time
from uuid import uuid4

from sqlalchemy import and_, case, func, or_, select, update

from src.domain.ml import Conflict
from src.domain.training.models import TERMINAL, LeasedCommand, TrainingCommand
from src.infrastructure.persistence.ml_database import Database, attempts, jobs, outbox

logger = logging.getLogger(__name__)


class SQLOutboxRepository:
    def __init__(
        self, database: Database, *, lease_seconds: int = 30, delivery_timeout: float = 1800
    ) -> None:
        self.db = database
        self.lease_seconds = lease_seconds
        self.delivery_timeout = delivery_timeout

    def lease(self, limit: int) -> tuple[LeasedCommand, ...]:
        now = time.time()
        result = []
        initial = and_(outbox.c.state.not_in(("PUBLISHED", "DEAD")), outbox.c.next_retry_at <= now)
        eligible_job = (
            select(jobs.c.id)
            .where(
                jobs.c.id == outbox.c.job_id,
                jobs.c.current_attempt_id == outbox.c.attempt_id,
                jobs.c.state.in_([*TERMINAL, "ACCEPTED", "QUEUED", "RETRY_WAIT"]),
            )
            .exists()
        )
        deferred = and_(
            outbox.c.state.in_(("PUBLISHED", "DEAD")),
            outbox.c.delivery_due <= now,
            eligible_job,
        )
        with self.db.transaction() as c:
            rows = (
                c.execute(
                    select(outbox)
                    .where(
                        outbox.c.lease_until <= now,
                        outbox.c.delivery_settled.is_(False),
                        or_(initial, deferred),
                    )
                    .order_by(
                        case((initial, outbox.c.next_retry_at), else_=outbox.c.delivery_due),
                        outbox.c.id,
                    )
                    .limit(limit)
                    .with_for_update(skip_locked=True)
                )
                .mappings()
                .all()
            )
            for row in rows:
                token = str(uuid4())
                redelivery = row["state"] in {"PUBLISHED", "DEAD"}
                values = (
                    {"delivery_due": now + self.delivery_timeout}
                    if redelivery
                    else {
                        "tries": outbox.c.tries + 1,
                        # A confirmed publication may lose its response before marking PUBLISHED.
                        "delivery_due": func.coalesce(
                            outbox.c.delivery_due, now + self.delivery_timeout
                        ),
                    }
                )
                c.execute(
                    update(outbox)
                    .where(outbox.c.id == row["id"])
                    .values(lease_token=token, lease_until=now + self.lease_seconds, **values)
                )
                result.append(
                    LeasedCommand(
                        TrainingCommand(
                            row["id"],
                            row["job_id"],
                            row["attempt_id"],
                            row["spec_digest"],
                            context_json=row["context_json"],
                        ),
                        token,
                        redelivery,
                    )
                )
        return tuple(result)

    @staticmethod
    def _lease(item: LeasedCommand):
        return and_(
            outbox.c.id == item.command.command_id,
            outbox.c.lease_token == item.lease_token,
        )

    def published(self, item: LeasedCommand) -> None:
        with self.db.transaction() as c:
            values = {"lease_until": 0, "lease_token": None}
            if not item.redelivery:
                values.update(
                    state="PUBLISHED",
                    delivery_due=case(
                        (outbox.c.delivery_settled.is_(True), None),
                        else_=func.coalesce(
                            outbox.c.delivery_due, time.time() + self.delivery_timeout
                        ),
                    ),
                )
            result = c.execute(update(outbox).where(self._lease(item)).values(**values))
            if result.rowcount != 1:
                raise Conflict("Outbox publication lease expired")
            if not item.redelivery:
                c.execute(
                    update(jobs)
                    .where(
                        jobs.c.id == item.command.job_id,
                        jobs.c.state.in_(["ACCEPTED", "RETRY_WAIT"]),
                    )
                    .values(state="QUEUED", revision=jobs.c.revision + 1)
                )

    def retry(self, item: LeasedCommand) -> None:
        with self.db.transaction() as c:
            row = (
                c.execute(select(outbox).where(self._lease(item)).with_for_update())
                .mappings()
                .first()
            )
            if row is None:
                return
            if item.redelivery:
                retry_at = time.time() + self.lease_seconds
                values = {
                    "delivery_due": (
                        min(row["delivery_due"], retry_at)
                        if row["delivery_due"] is not None
                        else None
                    )
                }
            else:
                values = {
                    "state": "DEAD" if row["tries"] >= 20 else "PENDING",
                    "next_retry_at": time.time()
                    + min(300, 2 ** min(row["tries"], 8))
                    + random.random(),
                }
            c.execute(
                update(outbox)
                .where(self._lease(item))
                .values(lease_until=0, lease_token=None, **values)
            )

    @staticmethod
    def _identity(command: TrainingCommand):
        return and_(
            outbox.c.id == command.command_id,
            outbox.c.job_id == command.job_id,
            outbox.c.attempt_id == command.attempt_id,
            outbox.c.spec_digest == command.spec_digest,
        )

    def defer(self, command: TrainingCommand, delay: int) -> None:
        with self.db.transaction() as c:
            result = c.execute(
                update(outbox)
                .where(self._identity(command))
                .values(
                    delivery_due=case(
                        (outbox.c.delivery_settled.is_(True), None),
                        else_=time.time() + delay,
                    )
                )
            )
            if result.rowcount != 1:
                raise Conflict("Delivery deferral does not match durable intent")

    def enroll_historical_terminal(self, command: TrainingCommand) -> None:
        """Schedule one operator-qualified command without resetting settlement evidence."""
        if command.schema_version != "1":
            raise Conflict("Unsupported historical command schema")
        terminal_identity = (
            select(jobs.c.id)
            .join(attempts, attempts.c.id == jobs.c.current_attempt_id)
            .where(
                jobs.c.id == command.job_id,
                jobs.c.current_attempt_id == command.attempt_id,
                jobs.c.spec_digest == command.spec_digest,
                jobs.c.state.in_(TERMINAL),
                attempts.c.job_id == jobs.c.id,
                attempts.c.state == jobs.c.state,
            )
            .exists()
        )
        now = time.time()
        with self.db.transaction() as c:
            result = c.execute(
                update(outbox)
                .where(
                    self._identity(command),
                    outbox.c.state.in_(("PUBLISHED", "DEAD")),
                    outbox.c.delivery_settled.is_(False),
                    outbox.c.delivery_due.is_(None),
                    outbox.c.lease_until <= now,
                    terminal_identity,
                )
                .values(delivery_due=now)
            )
            if result.rowcount != 1:
                raise Conflict("No matching unscheduled terminal delivery with unknown settlement")
        logger.info(
            "Operator scheduled historical terminal delivery",
            extra={
                "event": "training.delivery.historical_enrolled",
                "job_id": command.job_id,
                "attempt_id": command.attempt_id,
                "outbox_event_id": command.command_id,
            },
        )

    def settle(self, command: TrainingCommand) -> None:
        with self.db.transaction() as c:
            c.execute(
                update(outbox)
                .where(self._identity(command))
                .values(delivery_settled=True, delivery_due=None)
            )
