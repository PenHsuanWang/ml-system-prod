"""Fenced MLflow mutation evidence and terminal synchronization, separate from the outbox."""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from sqlalchemy import insert, select, update
from sqlalchemy.engine import Connection

from src.domain.ml import Conflict, canonical_json
from src.domain.training.models import Claim
from src.infrastructure.persistence.ml_database import (
    attempts,
    evaluations,
    jobs,
    models,
)
from src.infrastructure.persistence.ml_database import (
    tracking_operations as ledger,
)

logger = logging.getLogger(__name__)

LEASE_SECONDS = 60
MAX_TRIES = 12


def operation(attempt_id: str, kind: str) -> Any:
    return (ledger.c.attempt_id == attempt_id) & (ledger.c.kind == kind)


def row(connection: Connection, attempt_id: str, kind: str) -> Any:
    return connection.execute(select(ledger).where(operation(attempt_id, kind))).mappings().first()


@dataclass(frozen=True)
class TrackingJournal:
    repository: Any
    claim: Claim
    store: str

    def _current(self, connection: Connection) -> Any:
        current = self.repository._owned(connection, self.claim)
        if current["cancel_requested"] or current["deadline"] <= time.time():
            raise Conflict("Training no longer authorizes tracking mutations")
        return current

    def check(self) -> None:
        with self.repository.db.transaction() as connection:
            self._current(connection)

    def begin(self) -> None:
        with self.repository.db.transaction() as connection:
            self._current(connection)
            attempt_id = self.claim.job.attempt_id
            original = row(connection, attempt_id, "ATTEMPT")
            if original is not None:
                if original["store_id"] != self.store:
                    raise Conflict("Tracking store identity changed")
                return
            previous = connection.scalar(
                select(attempts.c.result_json).where(attempts.c.id == attempt_id)
            )
            connection.execute(
                insert(ledger).values(
                    attempt_id=attempt_id,
                    kind="ATTEMPT",
                    store_id=self.store,
                    state="MANAGED" if previous is None else "LEGACY",
                )
            )

    def dispatch(self, kind: str, identity: str, *, evidence: str | None = None) -> bool:
        with self.repository.db.transaction() as connection:
            self._current(connection)
            attempt = self.claim.job.attempt_id
            previous = row(connection, attempt, kind)
            if previous is not None:
                self._compare(previous, identity)
                if previous["state"] != "NOT_DISPATCHED":
                    return False
                if previous["evidence"] not in (None, evidence):
                    raise Conflict("Tracking operation evidence changed")
                connection.execute(
                    update(ledger)
                    .where(operation(attempt, kind))
                    .values(state="DISPATCH_POSSIBLE", evidence=evidence)
                )
                return True
            if row(connection, attempt, "ATTEMPT")["state"] == "LEGACY":
                return False
            connection.execute(
                insert(ledger).values(
                    attempt_id=attempt,
                    kind=kind,
                    store_id=self.store,
                    identity=identity,
                    evidence=evidence,
                    state="DISPATCH_POSSIBLE",
                )
            )
            return True

    def check_new_version(self, identity: str) -> None:
        with self.repository.db.transaction() as connection:
            self._current(connection)
            attempt = self.claim.job.attempt_id
            previous = row(connection, attempt, "VERSION")
            if previous is not None:
                self._compare(previous, identity)
                allowed = previous["state"] == "NOT_DISPATCHED"
            else:
                allowed = row(connection, attempt, "ATTEMPT")["state"] == "MANAGED"
            if not allowed:
                raise Conflict("Model version outcome requires observation before another upload")

    def _compare(self, previous: Any, identity: str) -> None:
        if previous["identity"] != identity or previous["store_id"] != self.store:
            raise Conflict("Tracking operation identity changed")

    def confirm(
        self, kind: str, identity: str, remote_id: str, *, evidence: str | None = None
    ) -> None:
        with self.repository.db.transaction() as connection:
            self._current(connection)
            attempt = self.claim.job.attempt_id
            previous = row(connection, attempt, kind)
            if previous is not None:
                self._compare(previous, identity)
                if previous["remote_id"] not in (None, remote_id):
                    raise Conflict("Previously confirmed MLflow identity changed")
                if previous["evidence"] not in (None, evidence):
                    raise Conflict("Tracking operation evidence changed")
                connection.execute(
                    update(ledger)
                    .where(operation(attempt, kind))
                    .values(
                        state="CONFIRMED",
                        remote_id=remote_id,
                        evidence=evidence,
                    )
                )
            else:
                connection.execute(
                    insert(ledger).values(
                        attempt_id=attempt,
                        kind=kind,
                        store_id=self.store,
                        identity=identity,
                        state="CONFIRMED",
                        remote_id=remote_id,
                        evidence=evidence,
                    )
                )
            if kind == "RUN":
                prior = connection.scalar(select(attempts.c.run_id).where(attempts.c.id == attempt))
                if prior not in (None, remote_id):
                    raise Conflict("Previously confirmed attempt run changed")
                connection.execute(
                    update(attempts).where(attempts.c.id == attempt).values(run_id=remote_id)
                )

    def record_non_dispatch(self, kind: str, identity: str) -> None:
        self._record_dispatch_result(kind, identity, "NOT_DISPATCHED")

    def reject(self, kind: str, identity: str) -> None:
        self._record_dispatch_result(kind, identity, "REJECTED")

    def _record_dispatch_result(self, kind: str, identity: str, state: str) -> None:
        with self.repository.db.transaction() as connection:
            self._current(connection)
            attempt = self.claim.job.attempt_id
            previous = row(connection, attempt, kind)
            self._compare(previous, identity)
            if previous["state"] == "DISPATCH_POSSIBLE":
                connection.execute(
                    update(ledger).where(operation(attempt, kind)).values(state=state)
                )


def enqueue_completion(connection: Connection, claim: Claim, binding: Any, evaluation: Any) -> None:
    attempt = claim.job.attempt_id
    tracking = row(connection, attempt, "ATTEMPT")
    if tracking is None:
        return
    run = row(connection, attempt, "RUN")
    version = row(connection, attempt, "VERSION")
    if (
        run is None
        or version is None
        or run["state"] != "CONFIRMED"
        or version["state"] != "CONFIRMED"
        or run["store_id"] != tracking["store_id"]
        or version["store_id"] != tracking["store_id"]
        or run["remote_id"] != binding["run_id"]
        or version["remote_id"] != binding["version"]
        or binding["tenant_id"] != claim.job.tenant_id
        or binding["artifact_ref"] != f"runs:/{binding['run_id']}/bundle"
    ):
        raise Conflict("SQL success requires confirmed MLflow origin")
    enqueue(connection, attempt, tracking["store_id"], claim.job.job_id, binding, evaluation)


def enqueue(
    connection: Connection, attempt: str, store: str, job: str, binding: Any, evaluation: Any
) -> None:
    evidence = canonical_json(
        {
            "job_id": job,
            "binding_id": binding["id"],
            "evaluation_id": evaluation["id"],
            "manifest_digest": binding["manifest_digest"],
            "binding_digest": binding["binding_digest"],
            "report_digest": evaluation["report_digest"],
        }
    )
    connection.execute(
        insert(ledger).values(
            attempt_id=attempt,
            kind="FINISH",
            store_id=store,
            remote_id=binding["run_id"],
            evidence=evidence,
            state="PENDING",
            next_at=time.time(),
            tries=0,
        )
    )


@dataclass(frozen=True)
class SyncClaim:
    attempt_id: str
    job_id: str
    spec_digest: str
    binding_id: str
    run_id: str
    token: str
    lease_until: float
    tries: int


class SQLTrackingSync:
    def __init__(self, database: Any, store: str) -> None:
        self.database = database
        self.store = store

    def claim(self) -> tuple[SyncClaim | None, bool]:
        now = time.time()
        with self.database.transaction() as connection:
            pending = (
                connection.execute(
                    select(ledger)
                    .where(
                        ledger.c.kind == "FINISH",
                        ledger.c.store_id == self.store,
                        ledger.c.state == "PENDING",
                        ledger.c.next_at <= now,
                        ledger.c.lease_until <= now,
                    )
                    .order_by(ledger.c.next_at, ledger.c.attempt_id)
                    .limit(1)
                    .with_for_update(skip_locked=True)
                )
                .mappings()
                .first()
            )
            if pending is None:
                return None, False
            attempt = pending["attempt_id"]
            evidence = json.loads(pending["evidence"])
            result = connection.execute(
                select(jobs.c.spec_digest)
                .select_from(
                    jobs.join(attempts, attempts.c.job_id == jobs.c.id)
                    .join(models, models.c.id == jobs.c.model_binding_id)
                    .join(evaluations, evaluations.c.model_binding_id == models.c.id)
                )
                .where(
                    jobs.c.id == evidence["job_id"],
                    jobs.c.current_attempt_id == attempt,
                    jobs.c.state == "SUCCEEDED",
                    attempts.c.id == attempt,
                    attempts.c.state == "SUCCEEDED",
                    attempts.c.run_id == pending["remote_id"],
                    models.c.id == evidence["binding_id"],
                    models.c.attempt_id == attempt,
                    models.c.tenant_id == jobs.c.tenant_id,
                    models.c.run_id == pending["remote_id"],
                    models.c.artifact_ref == f"runs:/{pending['remote_id']}/bundle",
                    models.c.manifest_digest == evidence["manifest_digest"],
                    models.c.binding_digest == evidence["binding_digest"],
                    evaluations.c.id == evidence["evaluation_id"],
                    evaluations.c.report_digest == evidence["report_digest"],
                    evaluations.c.manifest_digest == models.c.manifest_digest,
                )
            ).scalar_one_or_none()
            if result is None or pending["tries"] >= MAX_TRIES:
                error = "TRACKING_EVIDENCE_CONFLICT" if result is None else "RETRY_LIMIT"
                connection.execute(
                    update(ledger)
                    .where(operation(attempt, "FINISH"))
                    .values(
                        state="BLOCKED",
                        last_error=error,
                    )
                )
            else:
                token = uuid4().hex
                lease = now + LEASE_SECONDS
                tries = pending["tries"] + 1
                connection.execute(
                    update(ledger)
                    .where(operation(attempt, "FINISH"))
                    .values(
                        lease_token=token,
                        lease_until=lease,
                        tries=tries,
                    )
                )
                claim = SyncClaim(
                    attempt,
                    evidence["job_id"],
                    result,
                    evidence["binding_id"],
                    pending["remote_id"],
                    token,
                    lease,
                    tries,
                )
                return claim, False
        logger.warning(
            "Tracking synchronization blocked",
            extra={
                "event": "training.tracking.sync_blocked",
                "outcome": "BLOCKED",
                "job_id": evidence["job_id"],
                "attempt_id": attempt,
                "model_binding_id": evidence["binding_id"],
                "run_id": pending["remote_id"],
                "error_code": error,
            },
        )
        return None, True

    def complete(
        self, claim: SyncClaim, error: str | None = None, *, retryable: bool = False
    ) -> str | None:
        state = (
            "DONE"
            if error is None
            else "PENDING"
            if retryable and claim.tries < MAX_TRIES
            else "BLOCKED"
        )
        owned = (
            operation(claim.attempt_id, "FINISH"),
            ledger.c.store_id == self.store,
            ledger.c.state == "PENDING",
            ledger.c.lease_token == claim.token,
        )
        with self.database.transaction() as connection:
            lease_until = connection.scalar(
                select(ledger.c.lease_until).where(*owned).with_for_update()
            )
            # Check expiry after any connection, transaction or row lock wait.
            now = time.time()
            if lease_until is None or lease_until <= now:
                return None
            result = connection.execute(
                update(ledger)
                .where(*owned)
                .values(
                    state=state,
                    last_error=error,
                    lease_token=None,
                    lease_until=0,
                    next_at=now + min(300, 2 ** min(claim.tries, 9)),
                )
            )
            return state if result.rowcount == 1 else None

    @staticmethod
    def _historical(
        connection: Connection, job_id: str, evaluation_id: str
    ) -> tuple[Any, Any, Any]:
        job = (
            connection.execute(select(jobs).where(jobs.c.id == job_id).with_for_update())
            .mappings()
            .first()
        )
        if job is None or job["state"] != "SUCCEEDED" or job["cancel_requested"]:
            raise Conflict("Historical tracking recovery requires a succeeded SQL job")
        attempt = (
            connection.execute(
                select(attempts).where(
                    attempts.c.id == job["current_attempt_id"],
                    attempts.c.job_id == job_id,
                    attempts.c.state == "SUCCEEDED",
                )
            )
            .mappings()
            .first()
        )
        binding = (
            connection.execute(
                select(models).where(
                    models.c.id == job["model_binding_id"],
                    models.c.tenant_id == job["tenant_id"],
                    models.c.attempt_id == job["current_attempt_id"],
                )
            )
            .mappings()
            .first()
        )
        if (
            attempt is None
            or binding is None
            or attempt["run_id"] not in (None, binding["run_id"])
            or binding["artifact_ref"] != f"runs:/{binding['run_id']}/bundle"
        ):
            raise Conflict("Historical tracking origin is inconsistent")
        candidates = (
            connection.execute(
                select(evaluations)
                .where(
                    evaluations.c.model_binding_id == binding["id"],
                    evaluations.c.manifest_digest == binding["manifest_digest"],
                )
                .limit(2)
            )
            .mappings()
            .all()
        )
        finish = row(connection, attempt["id"], "FINISH")
        if finish is None:
            if len(candidates) != 1 or candidates[0]["id"] != evaluation_id:
                raise Conflict("Historical completion evaluation is ambiguous")
            evaluation = candidates[0]
        else:
            if json.loads(finish["evidence"])["evaluation_id"] != evaluation_id:
                raise Conflict("Tracking synchronization evaluation changed")
            evaluation = (
                connection.execute(
                    select(evaluations).where(
                        evaluations.c.id == evaluation_id,
                        evaluations.c.model_binding_id == binding["id"],
                        evaluations.c.manifest_digest == binding["manifest_digest"],
                    )
                )
                .mappings()
                .one()
            )
        if evaluation["decision"] not in {"APPROVED_BY_POLICY", "REJECTED_BY_POLICY"}:
            raise Conflict("Historical evaluation does not establish successful evaluation")
        return job, binding, evaluation

    def historical(self, job_id: str, evaluation_id: str) -> tuple[Any, Any, Any]:
        with self.database.transaction() as connection:
            result = self._historical(connection, job_id, evaluation_id)
            for kind in ("ATTEMPT", "FINISH"):
                saved = row(connection, result[0]["current_attempt_id"], kind)
                if saved is not None and saved["store_id"] != self.store:
                    raise Conflict("Tracking store identity changed")
            return result

    def enroll_historical(self, expected: tuple[Any, Any, Any]) -> None:
        job, binding, evaluation = expected
        attempt = job["current_attempt_id"]
        with self.database.transaction() as connection:
            if self._historical(connection, job["id"], evaluation["id"]) != expected:
                raise Conflict("Historical SQL evidence changed during qualification")
            prior = row(connection, attempt, "ATTEMPT")
            if prior is not None and prior["store_id"] != self.store:
                raise Conflict("Historical tracking store identity changed")
            pending = (
                connection.execute(
                    select(ledger).where(operation(attempt, "FINISH")).with_for_update()
                )
                .mappings()
                .first()
            )
            if pending is not None:
                if pending["store_id"] != self.store or pending["remote_id"] != binding["run_id"]:
                    raise Conflict("Historical tracking synchronization identity changed")
                if pending["state"] == "BLOCKED" and pending["lease_until"] <= time.time():
                    connection.execute(
                        update(ledger)
                        .where(operation(attempt, "FINISH"))
                        .values(
                            state="PENDING",
                            tries=0,
                            next_at=time.time(),
                        )
                    )
                return
            connection.execute(
                update(attempts)
                .where(attempts.c.id == attempt)
                .values(
                    run_id=binding["run_id"],
                )
            )
            enqueue(connection, attempt, self.store, job["id"], binding, evaluation)
