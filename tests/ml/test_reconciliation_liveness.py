"""Owner fencing, paced delivery, admission and independent Control loops."""

import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from types import SimpleNamespace

import pytest
from sqlalchemy import select, update

from bootstrap.ml_control_lanes import run_lanes
from src.application.training.reconciliation import TrainingReconciler
from src.domain.ml import CapacityExceeded, Conflict, canonical_json
from src.domain.training.execution import ExecutionHandle, MetricSnapshot, TrainingOutput
from src.infrastructure.mlflow.finalization import MLflowFinalization
from src.infrastructure.mlflow.tracking import MLflowExperimentTracker
from src.infrastructure.persistence.ml_database import attempts, jobs, outbox
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.persistence.ml_training import SQLTrainingRepository
from src.infrastructure.persistence.tracking_operations import row


def submit(components, actor, intent, key):
    job = components.services.training.submit(actor, key, intent)
    repository = SQLOutboxRepository(components.database)
    item = repository.lease(1)[0]
    repository.published(item)
    return job, item.command


def test_local_capacity_requires_physical_stop_not_claim_age(components, actor, intent):
    first, a = submit(components, actor, intent, "first-fit")
    _, b = submit(components, actor, intent, "second-fit")
    start = threading.Barrier(2)

    def claim(command):
        start.wait(timeout=5)
        try:
            return components.training.claim(command)
        except CapacityExceeded:
            return None

    with ThreadPoolExecutor(max_workers=2) as workers:
        owners = list(workers.map(claim, (a, b)))
    assert sum(owner is not None for owner in owners) == 1
    owner = next(owner for owner in owners if owner is not None)
    competing = b if owner.job.job_id == first.job_id else a
    components.training.prepare_execution(owner, "{}")
    components.training.stop(owner, "EXECUTION_UNCERTAIN", confirmed=False)
    with pytest.raises(CapacityExceeded):
        components.training.claim(competing)
    with components.database.transaction() as connection:
        connection.execute(
            update(attempts).where(attempts.c.id == owner.job.attempt_id).values(heartbeat_at=0)
        )
    [(replacement, _)] = components.training.recoverable(4)
    with pytest.raises(Conflict):
        components.training.execution_stopped(owner)
    with pytest.raises(Conflict), components.training.launch_guard(owner):
        pytest.fail("A prior owner cannot spawn after handoff")
    with pytest.raises(CapacityExceeded):
        components.training.claim(competing)
    components.training.execution_stopped(replacement)
    assert components.training.claim(competing).job.job_id == competing.job_id


def test_missing_reference_distinguishes_legacy_from_proven_no_dispatch(components, actor, intent):
    first, a = submit(components, actor, intent, "prelaunch")
    _, b = submit(components, actor, intent, "legacy")
    owner = components.training.claim(a)
    with components.database.transaction() as connection:
        connection.execute(
            update(attempts).where(attempts.c.id == a.attempt_id).values(heartbeat_at=0)
        )
    assert components.training.recovery_batch(4) == ((), 1, False)
    assert components.training.get(first.job_id).error_code == "EXECUTION_NOT_DISPATCHED"
    with pytest.raises(Conflict):
        components.training.prepare_execution(owner, "{}")
    components.training.claim(b)
    with components.database.transaction() as connection:
        connection.execute(
            update(attempts)
            .where(attempts.c.id == b.attempt_id)
            .values(
                heartbeat_at=0,
                launch_intent=None,
            )
        )
    assert components.training.recovery_batch(4) == ((), 1, True)
    assert components.training.get(b.job_id).error_code == "EXECUTION_IDENTITY_MISSING"
    with components.database.transaction() as connection:
        row = (
            connection.execute(select(attempts).where(attempts.c.id == b.attempt_id))
            .mappings()
            .one()
        )
        assert not row["physical_stopped"] and row["reconciliation_count"] == 0


def test_malformed_reference_keeps_reservation_and_next_record_progresses(
    components, actor, intent
):
    """Simulate two already-started records from before local admission was enforced."""
    _, a = submit(components, actor, intent, "corrupt-reference")
    _, b = submit(components, actor, intent, "valid-reference")
    legacy = SQLTrainingRepository(components.database)
    legacy.prepare_execution(legacy.claim(a), '{"incomplete": true}')
    handle = ExecutionHandle(
        "execution",
        "/test-only",
        json.dumps({"execution_id": "execution", "attempt_id": b.attempt_id}),
    )
    legacy.prepare_execution(legacy.claim(b), json.dumps(asdict(handle)))
    with components.database.transaction() as connection:
        connection.execute(update(attempts).values(heartbeat_at=0))
        connection.execute(
            update(attempts).where(attempts.c.id == b.attempt_id).values(heartbeat_at=1)
        )

    observed = []

    def reconcile(claim, execution):
        observed.append((claim.job.job_id, execution))
        legacy.stop(claim, "TEST_STOPPED", confirmed=True)
        return "DONE"

    reconciler = TrainingReconciler(legacy, SimpleNamespace(reconcile_once=reconcile), 4)
    assert reconciler.tick() == (2, True)
    assert observed == [(b.job_id, handle)]
    assert legacy.get(a.job_id).error_code == "EXECUTION_IDENTITY_INVALID"
    assert legacy.get(b.job_id).state == "FAILED"
    with components.database.transaction() as connection:
        assert not connection.scalar(
            select(attempts.c.physical_stopped).where(attempts.c.id == a.attempt_id)
        )


def test_invalid_experiment_evidence_keeps_control_and_deadlines_running(
    components, actor, intent, monkeypatch, caplog
):
    job, command = submit(components, actor, intent, "invalid-experiment")
    other, _ = submit(components, actor, intent, "deadline-can-progress")
    training = components.training
    supervisor = components.supervisor()
    tracking = MLflowFinalization(MLflowExperimentTracker("http://127.0.0.1:1"), training)
    monkeypatch.setattr(supervisor, "tracking", tracking)
    owner = training.claim(command)
    handle = ExecutionHandle(
        "stopped-fit",
        "/synthetic",
        canonical_json(
            {
                "execution_id": "stopped-fit",
                "attempt_id": job.attempt_id,
            }
        ),
    )
    training.prepare_execution(owner, canonical_json(asdict(handle)))
    training.execution_stopped(owner)
    tracker = tracking.begin(owner)
    assert tracker.journal.dispatch("RUN", "f" * 64)
    with components.database.transaction() as connection:
        connection.execute(
            update(attempts).where(attempts.c.id == job.attempt_id).values(heartbeat_at=0)
        )
        connection.execute(update(jobs).where(jobs.c.id == other.job_id).values(queue_deadline=0))
        journal = dict(row(connection, job.attempt_id, "RUN"))
    result = TrainingOutput("/synthetic/bundle", "a" * 64, (MetricSnapshot(9, ()),), "b" * 64)
    monkeypatch.setattr(supervisor.executor, "result", lambda _: result)
    reconciler = TrainingReconciler(training, supervisor, 4)
    observed = threading.Event()

    def recover():
        outcome = reconciler.tick()
        assert outcome == (1, True)
        assert reconciler.tick() == (0, False)
        observed.set()
        return outcome

    def deadlines():
        assert observed.wait(5)
        return training.expire_queued(), False

    run_lanes({"training": recover, "deadlines": deadlines}, threading.Event(), once=True)
    blocked = training.get(job.job_id)
    assert blocked.state == "NEEDS_RECONCILIATION"
    assert blocked.error_code == "EXPERIMENT_EVIDENCE_INVALID"
    assert training.get(other.job_id).state == "FAILED"
    with components.database.transaction() as connection:
        attempt = (
            connection.execute(select(attempts).where(attempts.c.id == job.attempt_id))
            .mappings()
            .one()
        )
        assert attempt["owner_token"] is None and attempt["physical_stopped"]
        assert attempt["execution_ref"] == canonical_json(asdict(handle))
        assert attempt["result_json"] == canonical_json(asdict(result))
        assert dict(row(connection, job.attempt_id, "RUN")) == journal
    assert any(getattr(item, "error_code", None) == blocked.error_code for item in caplog.records)


def test_deferral_survives_relay_restart_and_lost_confirmation(
    components, actor, intent, monkeypatch
):
    from src.infrastructure.persistence import ml_outbox

    job, command = submit(components, actor, intent, "paced-redelivery")
    clock = [ml_outbox.time.time()]
    monkeypatch.setattr(ml_outbox.time, "time", lambda: clock[0])
    delivery = SQLOutboxRepository(components.database, lease_seconds=4, delivery_timeout=30)
    delivery.defer(command, 4)
    assert delivery.lease(10) == ()
    clock[0] += 4
    [leased] = delivery.lease(10)
    assert leased.redelivery and leased.command == command
    assert delivery.lease(10) == ()
    delivery.retry(leased)
    assert delivery.lease(10) == ()
    clock[0] += 4
    restarted = SQLOutboxRepository(components.database)
    [repeated] = restarted.lease(10)
    assert repeated.command == command and repeated.lease_token != leased.lease_token
    components.services.training.cancel(actor, job.job_id)
    restarted.settle(command)
    restarted.published(repeated)
    clock[0] += 3600
    assert restarted.lease(10) == ()
    with components.database.transaction() as connection:
        state = (
            connection.execute(select(outbox).where(outbox.c.id == command.command_id))
            .mappings()
            .one()
        )
        assert state["state"] == "PUBLISHED" and state["delivery_settled"]


def test_control_lanes_progress_while_training_and_tracking_are_held(caplog):
    entered = {lane: threading.Event() for lane in ("training", "tracking")}
    release = threading.Event()
    stop = threading.Event()
    deployment_returned = threading.Event()
    expired = threading.Event()
    calls = {"training": 0, "tracking": 0, "deployment": 0}

    def block(lane):
        calls[lane] += 1
        entered[lane].set()
        assert release.wait(12)
        return 0, False

    def deploy():
        calls["deployment"] += 1
        if calls["deployment"] >= 2:
            deployment_returned.set()
        return 1, False

    def deadline():
        expired.set()
        return 1, False

    operations = {
        "training": lambda: block("training"),
        "tracking": lambda: block("tracking"),
        "deployment": deploy,
        "deadlines": deadline,
    }
    caplog.set_level(logging.INFO)
    thread = threading.Thread(target=run_lanes, args=(operations, stop), kwargs={"once": False})
    thread.start()
    try:
        assert entered["training"].wait(5) and entered["tracking"].wait(5)
        assert deployment_returned.wait(5) and expired.wait(5)
        assert calls["training"] == calls["tracking"] == 1
        stop.set()
        thread.join(timeout=0.1)
        assert thread.is_alive()
    finally:
        stop.set()
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not any(thread.name.startswith("ml-control-") for thread in threading.enumerate())


def test_fatal_lane_error_exits_control_supervision():
    def fail():
        raise RuntimeError("unexpected lane defect")

    with pytest.raises(RuntimeError, match="unexpected lane defect"):
        run_lanes({"training": fail}, threading.Event(), once=True)


@pytest.mark.integration
def test_serving_recovers_during_real_control_training_fault(
    components, actor, intent, tmp_path, monkeypatch
):
    import os
    import subprocess
    import sys
    import time
    from pathlib import Path

    from src.application.deployments.service import DeploymentController
    from src.domain.ml import Unavailable
    from src.infrastructure.deployment.endpoints import LocalEndpointResolver
    from src.infrastructure.deployment.local_serving import LocalServingExecutor
    from tests.ml.serving_fixture import (
        authenticated_gateway,
        await_condition,
        disposable_mongo_uri,
    )

    disposable_mongo_uri()
    settings = components.settings
    backend = components.deployments
    model, command = submit(components, actor, intent, "liveness-model")
    components.supervisor().execute(command)
    model = components.training.get(model.job_id)
    binding = components.registry.get_model(actor, model.model_binding_id)
    (evaluation,) = components.registry.list_evaluations(binding.binding_id)
    approval = components.services.registry.approve(
        actor, binding.binding_id, evaluation.evaluation_id, "dev"
    )
    deployment = components.services.deployments.create(
        actor, "liveness-serving", binding.binding_id, approval.approval_id
    )
    pending, command = submit(components, actor, intent, "liveness-training-fault")
    supervisor = components.supervisor()

    def interrupt_finalization(*args):
        raise Unavailable("Synthetic training finalization interruption")

    supervisor.finalize = interrupt_finalization
    with pytest.raises(Unavailable, match="Synthetic training"):
        supervisor.execute(command)

    from src.infrastructure.persistence.ml_database import jobs

    waiting = components.services.training.submit(actor, "liveness-queue-deadline", intent)

    sentinel = tmp_path / "training-entered"
    release = tmp_path / "training-release"
    harness = tmp_path / "control_fault.py"
    harness.write_text(
        """
import os
import time
from pathlib import Path
from bootstrap.ml_cli import main
from src.application.training.supervisor import TrainingSupervisor
from src.domain.ml import Unavailable

real = TrainingSupervisor.finalize
def finalize(self, claim, result):
    if claim.job.job_id == os.environ["TEST_FAULT_JOB"]:
        marker = Path(os.environ["TEST_ENTERED"])
        marker.write_text(str(time.monotonic()))
        if not _await_release():
            raise AssertionError("Synthetic fault wait expired")
        raise Unavailable("Synthetic training remains unresolved during drain")
    return real(self, claim, result)

def _await_release():
    until = time.monotonic() + 45
    while time.monotonic() < until:
        if Path(os.environ["TEST_RELEASE"]).exists():
            return True
        time.sleep(0.05)
    return False

TrainingSupervisor.finalize = finalize
main()
"""
    )
    environment = {
        "PYTHONPATH": os.getcwd(),
        "ML_DEPLOYMENT_ROLE": "control",
        "ML_DATABASE_URL": settings.database_url,
        "ML_DATASET_ROOT": str(settings.dataset_root),
        "ML_ARTIFACT_ROOT": str(settings.artifact_root),
        "ML_EXECUTION_ROOT": str(settings.execution_root),
        "ML_TRACKER_BACKEND": "local",
        "ML_HEARTBEAT_SECONDS": "1",
        "ML_STALE_AFTER_SECONDS": "4",
        "ML_LOG_HEALTH_INTERVAL_SECONDS": "1",
        "TEST_FAULT_JOB": pending.job_id,
        "TEST_ENTERED": str(sentinel),
        "TEST_RELEASE": str(release),
    }
    root = settings.execution_root / "serving"
    executor = LocalServingExecutor(root, authority=backend.runtime_guard)
    controller = DeploymentController(backend, executor, rollout_deadline=executor.rollout_deadline)
    resolver = LocalEndpointResolver(root)
    control = None

    def activate():
        current = backend.get(actor, deployment.deployment_id)
        if current.state == "ACTIVE":
            return current
        controller.reconcile(current)

    try:
        with authenticated_gateway(settings, actor, monkeypatch, tmp_path) as client:
            active = await_condition(activate)
            route = backend.route(actor.tenant_id, active.endpoint_id)
            initial = resolver.instance(active)
            child = executor._processes[active.deployment_id]
            payload = {
                "endpoint_id": active.endpoint_id,
                "instances": [{"features": {"sensor_a": 1.0, "sensor_b": 1.0}}],
            }

            def predict():
                return client.post("/api/v1/prediction/predict", json=payload)

            before = predict()
            assert before.status_code == 200
            with (tmp_path / "control.log").open("wb") as output:
                control = subprocess.Popen(
                    [sys.executable, str(harness), "control"],
                    env={**os.environ, **environment},
                    stdout=output,
                    stderr=subprocess.STDOUT,
                )
            await_condition(lambda: sentinel.exists() and sentinel.stat().st_size, seconds=15)
            fault_at = float(sentinel.read_text())
            started_log = (tmp_path / "control.log").read_text()
            training_summaries = started_log.count("control.training.health.summary")
            deployment_summaries = started_log.count("control.deployment.health.summary")
            with components.database.transaction() as connection:
                connection.execute(
                    update(jobs)
                    .where(jobs.c.id == waiting.job_id)
                    .values(queue_deadline=time.time() + 0.1)
                )
            child.kill()
            child.wait(timeout=5)
            failure_at = time.monotonic()
            assert predict().status_code == 503

            def restored():
                response = predict()
                return response if response.status_code == 200 else None

            predicted = await_condition(restored, seconds=executor.startup_timeout + 5)
            recovered_at = time.monotonic()
            replacement = resolver.instance(active)
            assert replacement is not None and replacement != initial
            assert predicted.json()["provenance"] == before.json()["provenance"]
            assert backend.route(actor.tenant_id, active.endpoint_id) == route
            assert backend.get(actor, active.deployment_id) == active
            assert control.poll() is None and not release.exists()
            assert await_condition(
                lambda: components.training.get(waiting.job_id).error_code == "QUEUE_DEADLINE",
                seconds=5,
            )
            running_log = (tmp_path / "control.log").read_text()
            assert running_log.count("control.deployment.health.summary") > deployment_summaries
            assert running_log.count("control.training.health.summary") == training_summaries
            assert components.training.get(pending.job_id).state == "NEEDS_RECONCILIATION"

            # A real SIGTERM drains and joins the blocked lane before disposing SQL.
            draining_at = time.monotonic()
            control.terminate()
            time.sleep(0.3)
            assert control.poll() is None
            release.touch()
            assert control.wait(timeout=8) == 0
            shutdown_at = time.monotonic()
            assert backend.route(actor.tenant_id, active.endpoint_id) == route
            log = (tmp_path / "control.log").read_text()
            assert "control.deployment.health.summary" in log
            assert "training.recovery.pending" in log
            if output_dir := os.getenv("ML_TEST_LIVENESS_EVIDENCE_DIR"):
                Path(output_dir, "serving-isolation.json").write_text(
                    json.dumps(
                        {
                            "deployment_id": active.deployment_id,
                            "generation": active.generation,
                            "route_revision": route.revision,
                            "binding_id": binding.binding_id,
                            "initial_runtime_id": initial.runtime_id,
                            "replacement_runtime_id": replacement.runtime_id,
                            "predictions": [200, 503, 200],
                            "training_fault_active_through_recovery": True,
                            "queue_deadline_enforced_while_training_blocked": True,
                            "fault_started_at_monotonic": fault_at,
                            "serving_failed_at_monotonic": failure_at,
                            "prediction_restored_at_monotonic": recovered_at,
                            "serving_recovery_seconds": recovered_at - failure_at,
                            "control_shutdown_seconds": shutdown_at - draining_at,
                        },
                        indent=2,
                    )
                    + "\n"
                )
    finally:
        release.touch()
        if control is not None and control.poll() is None:
            control.terminate()
            try:
                control.wait(timeout=8)
            except subprocess.TimeoutExpired:
                control.kill()
                control.wait(timeout=5)
        executor.retire(deployment)


def test_initial_publication_exhaustion_keeps_separate_command_fallback(
    components, actor, intent, monkeypatch
):
    from src.infrastructure.persistence import ml_outbox

    job = components.services.training.submit(actor, "initial-delivery-fallback", intent)
    clock = [ml_outbox.time.time()]
    monkeypatch.setattr(ml_outbox.time, "time", lambda: clock[0])
    deliveries = SQLOutboxRepository(components.database, delivery_timeout=300)
    for _ in range(20):
        [item] = deliveries.lease(1)
        assert not item.redelivery and item.command.job_id == job.job_id
        deliveries.retry(item)
        clock[0] += 301
    with components.database.transaction() as connection:
        assert connection.scalar(select(outbox.c.state)) == "DEAD"
    [deferred] = deliveries.lease(1)
    assert deferred.redelivery and deferred.command == item.command


def test_invalid_output_after_confirmed_fit_stop_does_not_hold_physical_slot(
    components,
    actor,
    intent,
):
    from src.domain.ml import SchemaMismatch
    from src.domain.training.execution import ExecutionObservation

    _, a = submit(components, actor, intent, "invalid-stopped-result")
    _, b = submit(components, actor, intent, "next-fit-after-invalid-result")
    supervisor = components.supervisor()
    owner = components.training.claim(a)
    components.training.prepare_execution(owner, "{}")

    def invalid_output(_):
        raise SchemaMismatch("Synthetic invalid output")

    supervisor.executor = SimpleNamespace(
        inspect=lambda _: ExecutionObservation("STOPPED", exit_code=0),
        result=invalid_output,
    )
    with pytest.raises(SchemaMismatch):
        supervisor.monitor(owner, ExecutionHandle("synthetic", "/test", "{}"))
    assert components.training.get(a.job_id).state == "RUNNING"
    with components.database.transaction() as connection:
        assert connection.scalar(
            select(attempts.c.physical_stopped).where(attempts.c.id == a.attempt_id)
        )
    assert components.training.claim(b).job.job_id == b.job_id


@pytest.mark.parametrize("interrupted", [False, True])
def test_finalization_keeps_sql_owned_until_inflight_renewal_returns(
    components,
    actor,
    intent,
    monkeypatch,
    interrupted,
):
    from src.domain.ml import Unavailable
    from src.domain.training.execution import TrainingOutput

    job, command = submit(components, actor, intent, "finalization-lease-drain")
    owner = components.training.claim(command)
    components.training.prepare_execution(owner, "{}")
    components.training.execution_stopped(owner)
    repository = components.training
    heartbeat = repository.heartbeat
    entered = threading.Event()
    release = threading.Event()
    body_returned = threading.Event()
    outcome = []

    def renew(claim):
        if threading.current_thread().name == "training-finalization-lease":
            assert not threading.current_thread().daemon
            entered.set()
            assert release.wait(10)
            try:
                return heartbeat(claim)
            except Conflict:
                outcome.append("fenced")
                raise
        return heartbeat(claim)

    supervisor = components.supervisor()
    supervisor.heartbeat = 0.01
    result = TrainingOutput("/synthetic/bundle", "a" * 64, (), "b" * 64)

    def body(claim, output):
        repository.checkpoint_phase(claim, "REGISTER", json.dumps(asdict(output)))
        assert entered.wait(5)
        body_returned.set()
        if interrupted:
            raise Unavailable("Synthetic drain")

    monkeypatch.setattr(repository, "heartbeat", renew)
    monkeypatch.setattr(supervisor, "_finalize", body)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(supervisor.finalize, owner, result)
        try:
            assert body_returned.wait(5)
            with pytest.raises(TimeoutError):
                future.result(timeout=1.2)
            assert repository.attempt_result(job.job_id, job.attempt_id) == json.dumps(
                asdict(result)
            )
            if interrupted:
                [(replacement, _)] = repository.recoverable(-1)
                with pytest.raises(Conflict):
                    repository.finish(owner, "stale-binding", "stale-evaluation")
                assert replacement.owner_token != owner.owner_token
        finally:
            release.set()
        if interrupted:
            with pytest.raises(Unavailable, match="Synthetic drain"):
                future.result(timeout=5)
            assert outcome == ["fenced"]
            assert repository.get(job.job_id).state == "NEEDS_RECONCILIATION"
            assert repository.attempt_result(job.job_id, job.attempt_id)
        else:
            future.result(timeout=5)
    assert not any(t.name == "training-finalization-lease" for t in threading.enumerate())
