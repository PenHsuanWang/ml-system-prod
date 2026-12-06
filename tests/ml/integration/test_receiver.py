"""Opt-in real Taskiq Receiver + RabbitMQ + Redis + SQL + PyTorch qualification."""

import asyncio
import json
import os
import subprocess
import sys
import time
from uuid import uuid4

import pytest

from src.domain.training.models import TERMINAL
from src.infrastructure.messaging.ml_rabbitmq import RabbitMQCommandPublisher
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository


@pytest.mark.integration
@pytest.mark.asyncio
@pytest.mark.parametrize(("block_terminal_commit", "tracker"), [(False, "local"), (True, "local"), (False, "mlflow")])
async def test_real_receiver_persists_before_ack_and_deduplicates(
        components, actor, intent, tmp_path, block_terminal_commit, tracker):
    url = os.environ.get("ML_TEST_AMQP_URL")
    redis_url = os.environ.get("ML_TEST_REDIS_URL")
    if not url or not redis_url:
        pytest.skip("Set ML_TEST_AMQP_URL and ML_TEST_REDIS_URL for real receiver tests")
    tracking_uri = os.environ.get("ML_TEST_TRACKING_RECOVERY_URI")
    if tracker == "mlflow" and not tracking_uri:
        if os.environ.get("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Required MLflow ACK qualification is missing its disposable endpoint")
        pytest.skip("Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification")
    pytest.importorskip("taskiq")
    pytest.importorskip("torch")
    from redis.asyncio import Redis
    queue = "ml-test-"+uuid4().hex
    job = components.services.training.submit(actor, "receiver", intent)
    if block_terminal_commit:
        set_terminal_write_barrier(components.database, enabled=True)
    item = SQLOutboxRepository(components.database).lease(1)[0]
    environment = {**os.environ, "ML_DATABASE_URL": components.settings.database_url,
                   "ML_ARTIFACT_ROOT": str(components.settings.artifact_root),
                   "ML_DATASET_ROOT": str(components.settings.dataset_root),
                   "ML_EXECUTION_ROOT": str(components.settings.execution_root),
                   "ML_TRACKER_BACKEND": tracker, "ML_TRACKING_URI": tracking_uri or "http://127.0.0.1:1",
                   "ML_RABBITMQ_URL": url, "ML_REDIS_URL": redis_url,
                   "ML_QUEUE_NAME": queue, "ML_MODEL_ENVIRONMENT": "dev", "ML_STALE_AFTER_SECONDS": "15"}
    publisher = RabbitMQCommandPublisher(url, queue, components.settings.ack_timeout_ms)
    await publisher.start()
    with (tmp_path/"worker.log").open("wb") as log:
        process = subprocess.Popen([sys.executable, "-m", "taskiq", "worker",
                                    "bootstrap.ml_worker:broker", "--workers", "1", "--max-async-tasks", "1", "--ack-type", "manual"],
                                   env=environment, stdout=log, stderr=subprocess.STDOUT)
    snapshots = Redis.from_url(redis_url)
    try:
        await publisher.publish(item.command)
        if block_terminal_commit:
            deadline = time.monotonic()+60
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    pytest.fail("Taskiq receiver exited before terminal persistence")
                if components.training.get(job.job_id).phase == "EVALUATE":
                    break
                await asyncio.sleep(0.1)
            assert components.training.get(job.job_id).phase == "EVALUATE"
            await asyncio.sleep(0.3)
            assert components.training.get(job.job_id).state not in TERMINAL
            assert await snapshots.get("ml:ack:"+item.command.command_id) is None
            set_terminal_write_barrier(components.database, enabled=False)
        deadline = time.monotonic()+90
        while time.monotonic() < deadline:
            if process.poll() is not None:
                pytest.fail("Taskiq receiver exited; inspect worker.log")
            if components.training.get(job.job_id).state in TERMINAL:
                break
            await asyncio.sleep(0.1)
        assert components.training.get(job.job_id).state == "SUCCEEDED"
        for _ in range(100):
            snapshot = await snapshots.get("ml:ack:"+item.command.command_id)
            if snapshot:
                break
            await asyncio.sleep(0.05)
        assert json.loads(snapshot)["state"] == "SUCCEEDED"
        if tracker == "mlflow":
            from mlflow import MlflowClient
            from src.infrastructure.persistence.tracking_operations import row

            with components.database.transaction() as connection:
                obligation = row(connection, job.attempt_id, "FINISH")
                assert obligation["state"] == "PENDING"
            observed = MlflowClient(tracking_uri=tracking_uri).get_run(obligation["remote_id"])
            assert observed.info.status == "RUNNING"
        before = set(components.settings.execution_root.iterdir())
        await publisher.publish(item.command)
        await asyncio.sleep(0.5)
        assert set(components.settings.execution_root.iterdir()) == before
        assert len(components.training.attempts(job.job_id)) == 1
    finally:
        process.terminate()
        try:
            process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        await snapshots.aclose()
        await publisher.close()


def set_terminal_write_barrier(database, *, enabled):
    """A real DB trigger rejects the final transaction until the test heals it."""
    with database.transaction() as connection:
        if connection.dialect.name == "sqlite":
            if enabled:
                connection.exec_driver_sql("""CREATE TRIGGER deny_terminal_write
                    BEFORE UPDATE OF state ON training_jobs WHEN NEW.state = 'SUCCEEDED'
                    BEGIN SELECT RAISE(ABORT, 'injected terminal persistence failure'); END""")
            else:
                connection.exec_driver_sql("DROP TRIGGER deny_terminal_write")
        elif enabled:
            connection.exec_driver_sql("""CREATE FUNCTION deny_terminal_write() RETURNS trigger
                LANGUAGE plpgsql AS $$ BEGIN
                IF NEW.state = 'SUCCEEDED' THEN RAISE EXCEPTION 'injected terminal persistence failure'; END IF;
                RETURN NEW; END $$""")
            connection.exec_driver_sql("""CREATE TRIGGER deny_terminal_write BEFORE UPDATE ON training_jobs
                FOR EACH ROW EXECUTE FUNCTION deny_terminal_write()""")
        else:
            connection.exec_driver_sql("DROP TRIGGER deny_terminal_write ON training_jobs")
            connection.exec_driver_sql("DROP FUNCTION deny_terminal_write()")


@pytest.mark.integration
@pytest.mark.asyncio
async def test_worker_consumer_starts_with_unreachable_mlflow(components):
    import aio_pika

    broker_url = os.environ.get("ML_TEST_AMQP_URL")
    redis_url = os.environ.get("ML_TEST_REDIS_URL")
    if not broker_url or not redis_url:
        pytest.skip("Disposable RabbitMQ and Redis are required")
    queue = "startup-" + uuid4().hex
    configuration = {
        **os.environ,
        "ML_DATABASE_URL": components.settings.database_url,
        "ML_ARTIFACT_ROOT": str(components.settings.artifact_root),
        "ML_DATASET_ROOT": str(components.settings.dataset_root),
        "ML_EXECUTION_ROOT": str(components.settings.execution_root),
        "ML_TRACKER_BACKEND": "mlflow",
        "ML_TRACKING_URI": "http://127.0.0.1:1",
        "ML_RABBITMQ_URL": broker_url,
        "ML_REDIS_URL": redis_url,
        "ML_QUEUE_NAME": queue,
        "ML_MODEL_ENVIRONMENT": "dev",
    }
    publisher = RabbitMQCommandPublisher(broker_url, queue, components.settings.ack_timeout_ms)
    await publisher.start()
    worker = subprocess.Popen(
        [sys.executable, "-m", "taskiq", "worker", "bootstrap.ml_worker:broker",
         "--workers", "1", "--max-async-tasks", "1", "--ack-type", "manual"],
        env=configuration, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    connection = await aio_pika.connect(broker_url)
    try:
        channel = await connection.channel()
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and worker.poll() is None:
            observed = await channel.declare_queue(queue, passive=True)
            if observed.declaration_result.consumer_count > 0:
                break
            await asyncio.sleep(0.1)
        else:
            pytest.fail("Worker never established its RabbitMQ consumer")
    finally:
        await connection.close()
        worker.terminate()
        try:
            worker.wait(timeout=10)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait(timeout=5)
        await publisher.close()


@pytest.mark.integration
@pytest.mark.asyncio
async def test_real_deferred_finalization_allows_next_fit_and_replays_exact_command(
    components, actor, intent, tmp_path
):
    """Actual broker disposition under QoS 1 with a committed, lost remote reply."""
    import aio_pika
    from mlflow import MlflowClient
    from redis.asyncio import Redis
    from sqlalchemy import select

    from src.application.training.outbox import OutboxRelay
    from src.infrastructure.persistence.ml_database import attempts, outbox
    from src.infrastructure.persistence.tracking_operations import row
    from tests.ml.serving_fixture import (
        control_exit_message,
        disposable_sql_urls,
        local_control_environment,
    )

    broker_url = os.getenv("ML_TEST_AMQP_URL")
    redis_url = os.getenv("ML_TEST_REDIS_URL")
    tracking_url = os.getenv("ML_TEST_TRACKING_RECOVERY_URI")
    if not all((broker_url, redis_url, tracking_url)):
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Required delivery liveness needs disposable RabbitMQ, Redis and MLflow")
        pytest.skip("Disposable RabbitMQ, Redis and MLflow are required")
    _, _, serving_reader = disposable_sql_urls(required=True)
    dlq_fixture = os.getenv("ML_TEST_DEAD_LETTER_AMQP_URL")
    if dlq_fixture:
        # This vhost is empty and reserved for this qualification. Normal tests use the main fixture.
        broker_url = dlq_fixture
    settings = components.settings
    queue = "liveness-" + uuid4().hex
    a = components.services.training.submit(actor, "deferred-a", intent)
    b = components.services.training.submit(actor, "eligible-b", intent)
    with components.database.transaction() as connection:
        commands = dict(connection.execute(select(outbox.c.job_id, outbox.c.id)).all())
    fault = tmp_path / "fault-active"
    fault.touch()
    harness = tmp_path / "liveness_worker.py"
    harness.write_text(
        """
import os
from pathlib import Path
from bootstrap.ml_worker import broker
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure

original = MLflowTransport.call
def call(self, phase, *args, **identity):
    result = original(self, phase, *args, **identity)
    if (phase == "model_version.create" and identity.get("attempt_id") == os.environ["TEST_ATTEMPT"]
            and Path(os.environ["TEST_FAULT"]).exists()):
        raise RemoteFailure("DEPENDENCY_TIMEOUT")
    return result

MLflowTransport.call = call
"""
    )
    configuration = {
        **os.environ,
        "PYTHONPATH": str(tmp_path) + os.pathsep + os.getcwd(),
        "ML_DEPLOYMENT_ROLE": "supervisor",
        "ML_DATABASE_URL": settings.database_url,
        "ML_DATASET_ROOT": str(settings.dataset_root),
        "ML_ARTIFACT_ROOT": str(settings.artifact_root),
        "ML_EXECUTION_ROOT": str(settings.execution_root),
        "ML_TRACKER_BACKEND": "mlflow",
        "ML_TRACKING_URI": tracking_url,
        "ML_RABBITMQ_URL": broker_url,
        "ML_REDIS_URL": redis_url,
        "ML_QUEUE_NAME": queue,
        "ML_HEARTBEAT_SECONDS": "1",
        "ML_STALE_AFTER_SECONDS": "4",
        "TEST_ATTEMPT": a.attempt_id,
        "TEST_FAULT": str(fault),
    }
    control_environment = local_control_environment(configuration, serving_reader)

    async def until(condition, seconds=70):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            assert worker.poll() is None, "Disposable Taskiq Worker exited"
            if value := await condition():
                return value
            await asyncio.sleep(0.1)
        pytest.fail("Disposable delivery liveness test exceeded its deadline")

    def start_worker(env):
        with (tmp_path / "worker.log").open("ab") as log:
            return subprocess.Popen(
                [sys.executable, "-m", "taskiq", "worker", "liveness_worker:broker",
                 "--workers", "1", "--max-async-tasks", "1", "--ack-type", "manual"],
                env=env, stdout=log, stderr=subprocess.STDOUT,
            )

    worker_drains = []

    def stop_worker(process, *, verify_drain=False):
        started = time.monotonic()
        process.terminate()
        try:
            # The broker can take one idle iterator interval to notice SIGTERM.
            # Stay within the existing 40-second Compose grace in this qualification.
            process.wait(timeout=35 if verify_drain else 10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        if verify_drain:
            assert process.returncode == 0
            worker_drains.append(time.monotonic() - started)

    publisher = RabbitMQCommandPublisher(broker_url, queue, settings.ack_timeout_ms)
    await publisher.start()
    snapshots = Redis.from_url(redis_url)
    rabbit = await aio_pika.connect(broker_url)
    channel = await rabbit.channel()
    dead_letters = await channel.get_queue("taskiq.dead_letter") if dlq_fixture else None
    if dead_letters is not None:
        assert dead_letters.declaration_result.message_count == 0
    repository = SQLOutboxRepository(components.database)
    relay = OutboxRelay(repository, publisher)
    worker = start_worker(configuration)
    started = time.monotonic()
    try:
        # A malformed envelope must be quarantined ahead of both actual commands.
        await publisher.exchange.publish(
            aio_pika.Message(
                b'{"synthetic-invalid-envelope": true}',
                message_id="invalid-liveness-probe",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            ),
            routing_key=queue, mandatory=True, timeout=10,
        )
        # Admit A ahead of B independent of the SQL IDs used to break equal deadlines.
        items = {item.command.job_id: item for item in repository.lease(2)}
        for job in (a, b):
            await publisher.publish(items[job.job_id].command)
            repository.published(items[job.job_id])

        async def b_acked():
            return await snapshots.get("ml:ack:" + commands[b.job_id])

        assert json.loads(await until(b_acked))["state"] == "SUCCEEDED"
        next_done = time.monotonic()
        pending = components.training.get(a.job_id)
        assert pending.state not in TERMINAL and pending.phase == "REGISTER"
        assert await snapshots.get("ml:ack:" + commands[a.job_id]) is None
        with components.database.transaction() as connection:
            remote_run = row(connection, a.attempt_id, "RUN")["remote_id"]
            assert row(connection, a.attempt_id, "VERSION")["state"] == "DISPATCH_POSSIBLE"
            physical = connection.execute(select(attempts).where(
                attempts.c.id == a.attempt_id
            )).mappings().one()
            assert physical["physical_stopped"] and physical["result_json"]
            stopped_output = physical["result_json"]
            first_due = connection.scalar(select(outbox.c.delivery_due).where(
                outbox.c.id == commands[a.job_id]
            ))
        log = (tmp_path / "worker.log").read_text()
        assert "training.recovery.handoff_committed" in log
        assert "training.delivery.deferred" in log
        assert "training.delivery.quarantined" in log
        assert "synthetic-invalid-envelope" not in log
        assert await snapshots.get("ml:ack:invalid-liveness-probe") is None
        assert await relay.run_once() == 0
        queue_state = await channel.declare_queue(queue, passive=True)
        assert queue_state.declaration_result.message_count == 0
        retained = {}
        if dead_letters is not None:
            for _ in range(2):
                copy = await dead_letters.get(timeout=5)
                assert copy.delivery_mode == aio_pika.DeliveryMode.PERSISTENT
                [death] = copy.headers["x-death"]
                assert death["queue"] == queue and death["reason"] == "rejected"
                retained[copy.message_id] = copy
            assert set(retained) == {"invalid-liveness-probe", commands[a.job_id]}
            assert retained["invalid-liveness-probe"].body == b'{"synthetic-invalid-envelope": true}'
            deferred_body = json.loads(retained[commands[a.job_id]].body)["args"][0]
            assert deferred_body["command_id"] == commands[a.job_id]
            assert deferred_body["job_id"] == a.job_id and deferred_body["attempt_id"] == a.attempt_id
            assert deferred_body["spec_digest"] == a.spec_digest
            # Consume only our collected test copies. SQL recovery below must still settle A.
            for copy in retained.values():
                await copy.ack()


        # Kill a separate Control process while it owns the unresolved VERSION.
        # Keep the committed remote reply and local stop proof intact.
        on_lookup = tmp_path / "recovery-lookup"
        control_probe = tmp_path / "liveness_control.py"
        control_probe.write_text(
            """
import os
import time
from pathlib import Path
from bootstrap.ml_cli import main
from src.infrastructure.mlflow.transport import MLflowTransport

original = MLflowTransport.call
def call(self, phase, *args, **identity):
    if phase == "model_version.lookup" and identity.get("attempt_id") == os.environ["TEST_ATTEMPT"]:
        Path(os.environ["TEST_RECOVERY_LOOKUP"]).touch()
        time.sleep(30)
    return original(self, phase, *args, **identity)

MLflowTransport.call = call
main()
"""
        )
        recovery = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "liveness_control", "control",
            env={**control_environment, "TEST_RECOVERY_LOOKUP": str(on_lookup)},
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        recovery_output = asyncio.create_task(recovery.communicate())
        try:
            async def observing():
                assert recovery.returncode is None, control_exit_message(
                    recovery.returncode, (await recovery_output)[1]
                )
                return on_lookup.exists()

            await until(observing, seconds=25)
            with components.database.transaction() as connection:
                current = connection.execute(select(attempts).where(
                    attempts.c.id == a.attempt_id
                )).mappings().one()
                claimed_owner = current["owner_token"]
                assert claimed_owner and claimed_owner != physical["owner_token"]
                assert current["physical_stopped"] and current["result_json"] == stopped_output
                assert row(connection, a.attempt_id, "VERSION")["state"] == "DISPATCH_POSSIBLE"
        finally:
            if recovery.returncode is None:
                recovery.kill()
            _, stderr = await asyncio.wait_for(recovery_output, 8)
        assert recovery.returncode == -9, control_exit_message(recovery.returncode, stderr)
        with components.database.transaction() as connection:
            current = connection.execute(select(attempts).where(
                attempts.c.id == a.attempt_id
            )).mappings().one()
            assert current["owner_token"] == claimed_owner and current["physical_stopped"]
            assert current["result_json"] == stopped_output
            assert row(connection, a.attempt_id, "VERSION")["state"] == "DISPATCH_POSSIBLE"
        assert await snapshots.get("ml:ack:" + commands[a.job_id]) is None

        # Restart the consumer with a genuinely refused Redis endpoint.
        stop_worker(worker, verify_drain=True)
        worker = start_worker({**configuration, "ML_REDIS_URL": "redis://127.0.0.1:1/0"})
        fault.unlink()
        deadline = time.monotonic() + 35
        while (
            time.monotonic() < deadline
            and components.training.get(a.job_id).state not in TERMINAL
        ):
            control = await asyncio.create_subprocess_exec(
                sys.executable, "-m", "bootstrap.ml_cli", "control", "--once",
                env=control_environment,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            )
            _, stderr = await asyncio.wait_for(control.communicate(), 30)
            assert control.returncode == 0, control_exit_message(control.returncode, stderr)
            await asyncio.sleep(0.25)
        recovered_at = time.monotonic()
        completed = components.training.get(a.job_id)
        assert completed.state == "SUCCEEDED"
        binding = components.registry.get_model(actor, completed.model_binding_id)
        assert binding.run_id == remote_run
        assert (
            components.training.attempt_result(a.job_id, a.attempt_id) == stopped_output
        )

        async def redeliver_after_redis_error():
            await relay.run_once()
            text = (tmp_path / "worker.log").read_text()
            return text.count("training.delivery.deferred") >= 2

        assert await until(redeliver_after_redis_error, seconds=20)
        assert await snapshots.get("ml:ack:" + commands[a.job_id]) is None
        stop_worker(worker, verify_drain=True)
        worker = start_worker(configuration)

        async def a_acked():
            await relay.run_once()
            return await snapshots.get("ml:ack:" + commands[a.job_id])

        assert json.loads(await until(a_acked, seconds=20))["state"] == "SUCCEEDED"
        async def settled():
            with components.database.transaction() as connection:
                return connection.scalar(
                    select(outbox.c.delivery_settled).where(outbox.c.id == commands[a.job_id])
                )

        await until(settled, seconds=5)
        with components.database.transaction() as connection:
            assert row(connection, a.attempt_id, "FINISH")["remote_id"] == remote_run
        client = MlflowClient(tracking_uri=tracking_url)
        experiment_id = client.get_run(remote_run).info.experiment_id
        assert len(client.search_runs([experiment_id], f"tags.attempt_id = '{a.attempt_id}'")) == 1
        assert len([
            version for version in client.search_model_versions(f"name = '{binding.registered_name}'")
            if version.tags.get("attempt_id") == a.attempt_id
        ]) == 1
        executions = [
            json.loads(path.read_text())["producer"]["attempt_id"]
            for path in settings.execution_root.glob("*/spec.json")
        ]
        assert executions.count(a.attempt_id) == executions.count(b.attempt_id) == 1
        if output_dir := os.getenv("ML_TEST_LIVENESS_EVIDENCE_DIR"):
            from pathlib import Path

            Path(output_dir, "delivery-liveness.json").write_text(json.dumps({
                "job_a": a.job_id, "job_b": b.job_id,
                "original_run_id": remote_run, "model_version": binding.version,
                "a_state_during_b_success": pending.state, "b_state": "SUCCEEDED",
                "control_sigkill_during_finalization": True, "worker_sigterm_exit": 0,
                "worker_sigterm_seconds": worker_drains,
                "a_physical_stop_committed": True, "a_ack_before_terminal": False,
                "a_ack_during_redis_outage": False, "a_ack_after_redis_restored": True,
                "a_relay_due_epoch": first_due, "a_terminal_after_restart": True,
                "a_fit_count": 1, "b_fit_count": 1, "remote_runs": 1, "remote_versions": 1,
                "verified_persistent_dead_letter_copies": len(retained),
                "seconds_until_b_ack": next_done - started,
                "seconds_until_a_recovered": recovered_at - started,
                "seconds_until_a_ack": time.monotonic() - started,
            }, indent=2) + "\n")
    finally:
        stop_worker(worker)
        await snapshots.aclose()
        await rabbit.close()
        await publisher.close()


@pytest.mark.integration
@pytest.mark.asyncio
async def test_quorum_delivery_limit_and_lost_confirmation_preserve_sql_replay(
    components, actor, intent,
):
    import aio_pika
    from sqlalchemy import select

    from src.application.training.outbox import OutboxRelay
    from src.domain.ml import Unavailable
    from src.infrastructure.persistence.ml_database import outbox

    broker_url = os.getenv("ML_TEST_AMQP_URL")
    if not broker_url:
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Required delivery liveness needs disposable RabbitMQ")
        pytest.skip("Disposable RabbitMQ is required")
    queue = "lost-delivery-" + uuid4().hex
    job = components.services.training.submit(actor, "quorum-delivery-limit", intent)
    publisher = RabbitMQCommandPublisher(broker_url, queue, components.settings.ack_timeout_ms)
    await publisher.start()
    connection = await aio_pika.connect(broker_url)
    repository = SQLOutboxRepository(components.database, delivery_timeout=0.2, lease_seconds=2)
    try:
        async def get(channel):
            source = await channel.get_queue(queue)
            for _ in range(30):
                if message := await source.get(fail=False):
                    return message
                await asyncio.sleep(0.02)
            return None

        assert await OutboxRelay(repository, publisher).run_once() == 1
        first_channel = await connection.channel()
        initial = await get(first_channel)
        assert initial is not None
        command_id = initial.message_id
        # Leave the message unacknowledged, as a dead Worker would.
        await first_channel.close()
        resumed = await connection.channel()
        next_copy = await get(resumed)
        assert next_copy is not None and next_copy.message_id == command_id
        assert next_copy.redelivered
        counts = []
        for _ in range(24):
            if next_copy is None:
                break
            counts.append(next_copy.headers.get("x-delivery-count", 0))
            await next_copy.reject(requeue=True)
            next_copy = await get(resumed)
        assert next_copy is None and max(counts) >= 19
        assert components.training.get(job.job_id).state == "QUEUED"

        class LostConfirmation:
            async def publish(self, command):
                await publisher.publish(command)
                raise Unavailable("Synthetic confirmation lost after accepted publication")

        # SQL replays even after the quorum broker exhausted its delivery limit.
        repository = SQLOutboxRepository(components.database, lease_seconds=4)
        assert await OutboxRelay(repository, LostConfirmation()).run_once() == 0
        replay = await get(resumed)
        assert replay is not None and replay.message_id == command_id
        assert json.loads(replay.body)["args"][0]["job_id"] == job.job_id
        await replay.reject(requeue=False)
        assert await OutboxRelay(repository, publisher).run_once() == 0
        with components.database.transaction() as db:
            state = db.execute(select(outbox).where(outbox.c.id == command_id)).mappings().one()
            assert state["state"] == "PUBLISHED"
            assert state["delivery_due"] > time.time() and not state["delivery_settled"]
    finally:
        await connection.close()
        await publisher.close()
