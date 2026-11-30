"""Additive migration preserves existing datasets and requires no history rewriting."""

import os
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, insert, inspect, select
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from src.infrastructure.persistence.ml_database import datasets


@pytest.fixture
def migration_url(tmp_path):
    url = os.environ.get("ML_TEST_DATABASE_URL")
    admin = None
    schema = None
    if url:
        admin = create_engine(url)
        schema = "wp3_migration_" + uuid4().hex
        with admin.begin() as connection:
            connection.execute(CreateSchema(schema))
        url = (
            make_url(url)
            .update_query_dict({"options": "-csearch_path=" + schema})
            .render_as_string(hide_password=False)
        )
    else:
        url = "sqlite:///" + str(tmp_path / "migration.db")
    try:
        yield url
    finally:
        if admin is not None:
            with admin.begin() as connection:
                connection.execute(DropSchema(schema, cascade=True))
            admin.dispose()


def test_lineage_upgrade_downgrade_preserves_preexisting_versions(migration_url):
    config = Config("alembic.ini")
    config.attributes["database_url"] = migration_url
    command.upgrade(config, "0007_prediction_contracts")
    engine = create_engine(migration_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                insert(datasets).values(
                    id="legacy-version",
                    tenant_id="tenant-one",
                    dataset_key="legacy",
                    version="v1",
                    content_digest="a" * 64,
                    snapshot_ref="legacy-test-fixture",
                    summary_json="{}",
                    created_at=0.0,
                )
            )
        command.upgrade(config, "head")
        command.upgrade(config, "head")
        assert "dataset_build_lineage" in inspect(engine).get_table_names()
        assert "dataset_build_jobs" in inspect(engine).get_table_names()
        command.downgrade(config, "0008_dataset_lineage")
        tables = inspect(engine).get_table_names()
        assert "dataset_build_lineage" in tables and "dataset_build_jobs" not in tables
        command.upgrade(config, "head")
        foreign_keys = inspect(engine).get_foreign_keys("dataset_build_lineage")
        assert foreign_keys[0]["referred_table"] == "dataset_versions"
        with engine.connect() as connection:
            assert (
                connection.execute(select(datasets).where(datasets.c.id == "legacy-version"))
                .mappings()
                .one()["content_digest"]
                == "a" * 64
            )
        command.downgrade(config, "0007_prediction_contracts")
        assert "dataset_build_lineage" not in inspect(engine).get_table_names()
        with engine.connect() as connection:
            row = connection.execute(select(datasets).where(datasets.c.id == "legacy-version"))
            assert row.mappings().one()["id"] == "legacy-version"
        command.upgrade(config, "head")
    finally:
        engine.dispose()


def test_mlflow_ledger_upgrade_preserves_preexisting_job_and_empty_downgrade(migration_url):
    from src.infrastructure.persistence.ml_database import jobs

    config = Config("alembic.ini")
    config.attributes["database_url"] = migration_url
    command.upgrade(config, "0009_dataset_build_jobs")
    engine = create_engine(migration_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                insert(jobs).values(
                    id="legacy",
                    tenant_id="tenant",
                    owner_id="actor",
                    state="SUCCEEDED",
                    phase="COMPLETED",
                    revision=3,
                    current_attempt_id="legacy-attempt",
                    spec_json="{}",
                    spec_digest="a" * 64,
                    created_at=1,
                    deadline=2,
                    queue_deadline=1,
                    cancel_requested=False,
                    model_binding_id="legacy-binding",
                )
            )
        command.upgrade(config, "head")
        assert "mlflow_tracking_operations" in inspect(engine).get_table_names()
        with engine.connect() as connection:
            assert connection.scalar(select(jobs.c.model_binding_id)) == "legacy-binding"
        command.downgrade(config, "0009_dataset_build_jobs")
        assert "mlflow_tracking_operations" not in inspect(engine).get_table_names()
        command.upgrade(config, "head")
    finally:
        engine.dispose()


def test_training_liveness_upgrade_preserves_legacy_identity_and_deferral(migration_url):
    from sqlalchemy import MetaData, Table, update

    config = Config("alembic.ini")
    config.attributes["database_url"] = migration_url
    command.upgrade(config, "0010_mlflow_tracking")
    engine = create_engine(migration_url)
    try:
        metadata = MetaData()
        jobs = Table("training_jobs", metadata, autoload_with=engine)
        attempts = Table("training_attempts", metadata, autoload_with=engine)
        outbox = Table("outbox_events", metadata, autoload_with=engine)
        with engine.begin() as connection:
            connection.execute(
                jobs.insert().values(
                    id="legacy-job",
                    tenant_id="tenant",
                    owner_id="actor",
                    state="RUNNING",
                    phase="FIT",
                    revision=9,
                    current_attempt_id="legacy-fit",
                    spec_json="{}",
                    spec_digest="a" * 64,
                    created_at=1,
                    deadline=2,
                    queue_deadline=1,
                    cancel_requested=False,
                )
            )
            connection.execute(
                attempts.insert().values(
                    id="legacy-fit",
                    job_id="legacy-job",
                    number=1,
                    state="LOST",
                    phase="FIT",
                    revision=4,
                    heartbeat_at=1,
                    reconciliation_count=5,
                    execution_ref="original",
                )
            )
            connection.execute(
                outbox.insert().values(
                    id="legacy-command",
                    job_id="legacy-job",
                    attempt_id="legacy-fit",
                    spec_digest="a" * 64,
                    state="PUBLISHED",
                    lease_until=0,
                    next_retry_at=0,
                    tries=1,
                    context_json="{}",
                )
            )
        command.upgrade(config, "head")
        from src.infrastructure.persistence.ml_database import (
            attempts as upgraded_attempts,
        )
        from src.infrastructure.persistence.ml_database import (
            outbox as upgraded_outbox,
        )

        with engine.connect() as connection:
            prior = connection.execute(select(upgraded_attempts)).mappings().one()
            assert prior["launch_intent"] is None and not prior["physical_stopped"]
            assert prior["execution_ref"] == "original" and prior["reconciliation_count"] == 5
            delivery = connection.execute(select(upgraded_outbox)).mappings().one()
            assert delivery["id"] == "legacy-command" and delivery["state"] == "PUBLISHED"
            assert delivery["delivery_due"] == 0 and not delivery["delivery_settled"]
        with pytest.raises(RuntimeError, match="outstanding training delivery"):
            command.downgrade(config, "0010_mlflow_tracking")
        with engine.begin() as connection:
            connection.execute(
                update(upgraded_outbox).values(delivery_settled=True, delivery_due=None)
            )
        command.downgrade(config, "0010_mlflow_tracking")
        assert "launch_intent" not in {
            column["name"] for column in inspect(engine).get_columns("training_attempts")
        }
        command.upgrade(config, "head")
    finally:
        engine.dispose()


@pytest.fixture
def historical_deliveries(migration_url):
    """Create terminal settlement-unknown rows on the actual 0010 schema."""
    from sqlalchemy import MetaData, Table

    from src.domain.training.models import TrainingCommand

    config = Config("alembic.ini")
    config.attributes["database_url"] = migration_url
    command.upgrade(config, "0010_mlflow_tracking")
    engine = create_engine(migration_url)
    prior_binding, prior_run = str(uuid4()), uuid4().hex
    result = tuple(
        TrainingCommand(str(uuid4()), str(uuid4()), str(uuid4()), digest * 64) for digest in "abc"
    )
    try:
        metadata = MetaData()
        jobs, attempts, outbox, models = (
            Table(name, metadata, autoload_with=engine)
            for name in (
                "training_jobs",
                "training_attempts",
                "outbox_events",
                "model_version_bindings",
            )
        )
        with engine.begin() as connection:
            for item, state, publication in zip(
                result,
                ("SUCCEEDED", "FAILED", "CANCELLED"),
                ("PUBLISHED", "PUBLISHED", "DEAD"),
                strict=True,
            ):
                connection.execute(
                    jobs.insert().values(
                        id=item.job_id,
                        tenant_id="synthetic",
                        owner_id="synthetic",
                        state=state,
                        phase="COMPLETED",
                        revision=7,
                        current_attempt_id=item.attempt_id,
                        spec_json="{}",
                        spec_digest=item.spec_digest,
                        created_at=1,
                        deadline=2,
                        queue_deadline=1,
                        cancel_requested=False,
                        model_binding_id=prior_binding if state == "SUCCEEDED" else None,
                    )
                )
                connection.execute(
                    attempts.insert().values(
                        id=item.attempt_id,
                        job_id=item.job_id,
                        number=1,
                        state=state,
                        phase="COMPLETED",
                        revision=4,
                        reconciliation_count=0,
                        result_json='{"synthetic":"original"}',
                        run_id=prior_run if state == "SUCCEEDED" else None,
                    )
                )
                connection.execute(
                    outbox.insert().values(
                        id=item.command_id,
                        job_id=item.job_id,
                        attempt_id=item.attempt_id,
                        spec_digest=item.spec_digest,
                        state=publication,
                        lease_until=0,
                        next_retry_at=0,
                        tries=20 if publication == "DEAD" else 1,
                        context_json="{}",
                    )
                )
            connection.execute(
                models.insert().values(
                    id=prior_binding,
                    tenant_id="synthetic",
                    attempt_id=result[0].attempt_id,
                    registered_name="synthetic-original",
                    version="1",
                    run_id=prior_run,
                    artifact_ref=f"runs:/{prior_run}/bundle",
                    manifest_digest="a" * 64,
                    binding_digest="b" * 64,
                )
            )
        yield migration_url, config, result
    finally:
        engine.dispose()


def test_historical_terminal_enrollment_is_exact_and_preserves_settlement(historical_deliveries):
    from dataclasses import replace

    from src.domain.ml import Conflict
    from src.infrastructure.persistence.ml_database import Database, jobs
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

    url, config, (target, settled, dead) = historical_deliveries
    command.upgrade(config, "head")
    database = Database(url)
    try:
        repository = SQLOutboxRepository(database)
        assert repository.lease(10) == ()
        repository.settle(settled)
        with pytest.raises(Conflict):
            repository.enroll_historical_terminal(settled)
        for invalid in (
            replace(target, spec_digest="f" * 64),
            replace(target, attempt_id=settled.attempt_id),
            replace(target, schema_version="2"),
        ):
            with pytest.raises(Conflict):
                repository.enroll_historical_terminal(invalid)
        repository.enroll_historical_terminal(target)
        with pytest.raises(Conflict):
            repository.enroll_historical_terminal(target)
        with database.transaction() as connection:
            connection.execute(
                jobs.update().where(jobs.c.id == dead.job_id).values(state="RUNNING")
            )
        with pytest.raises(Conflict):
            repository.enroll_historical_terminal(dead)
        with database.transaction() as connection:
            connection.execute(
                jobs.update().where(jobs.c.id == dead.job_id).values(state="CANCELLED")
            )
        repository.enroll_historical_terminal(dead)
        leased = repository.lease(10)
        assert all(item.redelivery for item in leased)
        assert {item.command for item in leased} == {target, dead}
    finally:
        database.close()


@pytest.mark.integration
async def test_real_historical_terminal_delivery_replays_after_broker_copy_loss(
    historical_deliveries, tmp_path
):
    import asyncio
    import json
    import subprocess
    import sys
    from pathlib import Path

    import aio_pika
    from redis.asyncio import Redis

    from src.application.training.outbox import OutboxRelay
    from src.infrastructure.messaging.ml_rabbitmq import RabbitMQCommandPublisher
    from src.infrastructure.persistence.ml_database import Database, attempts, jobs, models, outbox
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

    amqp_url, redis_url = os.getenv("ML_TEST_AMQP_URL"), os.getenv("ML_TEST_REDIS_URL")
    if not amqp_url or not redis_url:
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Historical delivery qualification requires disposable RabbitMQ and Redis")
        pytest.skip("Requires disposable RabbitMQ and Redis")

    url, config, (target, previously_acked, _) = historical_deliveries
    name = "historical-terminal-" + uuid4().hex
    publisher = RabbitMQCommandPublisher(amqp_url, name, 1_800_000)
    await publisher.start()
    broker = await aio_pika.connect(amqp_url)
    redis = Redis.from_url(redis_url)
    worker = None
    snapshot_key = "ml:ack:" + target.command_id
    old_key = "ml:ack:" + previously_acked.command_id
    previous_snapshot = json.dumps(
        {
            "command_id": previously_acked.command_id,
            "job_id": previously_acked.job_id,
            "attempt_id": previously_acked.attempt_id,
            "spec_digest": previously_acked.spec_digest,
            "state": "FAILED",
            "revision": 7,
        }
    )
    try:
        channel = await broker.channel()
        queue = await channel.get_queue(name)
        await publisher.publish(previously_acked)
        old = await queue.get()
        await redis.set(old_key, previous_snapshot, ex=300)
        await old.ack()
        await publisher.publish(target)
        lost = await queue.get()
        await lost.reject(requeue=False)
        assert await redis.get(snapshot_key) is None

        command.upgrade(config, "head")
        database = Database(url)
        try:
            outbox_repo = SQLOutboxRepository(database)
            assert outbox_repo.lease(10) == ()
            env = {
                **os.environ,
                "ML_DATABASE_URL": url,
                "ML_REDIS_URL": redis_url,
                "ML_RABBITMQ_URL": amqp_url,
                "ML_QUEUE_NAME": name,
                "ML_DEPLOYMENT_ROLE": "supervisor",
                "ML_TRACKER_BACKEND": "mlflow",
                "ML_TRACKING_URI": "http://127.0.0.1:1",
                "ML_EXECUTION_ROOT": str(tmp_path / "executions"),
                "ML_ARTIFACT_ROOT": str(tmp_path / "artifacts"),
                "ML_DATASET_ROOT": str(tmp_path / "datasets"),
            }
            enrolled = await asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                "bootstrap.ml_delivery_recovery",
                "--command-id",
                target.command_id,
                "--job-id",
                target.job_id,
                "--attempt-id",
                target.attempt_id,
                "--spec-digest",
                target.spec_digest,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            assert await asyncio.wait_for(enrolled.wait(), 10) == 0
            with (tmp_path / "historical-worker.log").open("wb") as log:
                worker = subprocess.Popen(
                    [
                        sys.executable,
                        "-m",
                        "taskiq",
                        "worker",
                        "bootstrap.ml_worker:broker",
                        "--workers",
                        "1",
                        "--max-async-tasks",
                        "1",
                        "--ack-type",
                        "manual",
                    ],
                    env=env,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )
            assert await OutboxRelay(outbox_repo, publisher).run_once() == 1
            for _ in range(150):
                with database.transaction() as connection:
                    settled = connection.scalar(
                        select(outbox.c.delivery_settled).where(outbox.c.id == target.command_id)
                    )
                if settled:
                    break
                assert worker.poll() is None
                await asyncio.sleep(0.1)
            assert settled
            assert json.loads(await redis.get(snapshot_key)) == {
                "command_id": target.command_id,
                "job_id": target.job_id,
                "attempt_id": target.attempt_id,
                "spec_digest": target.spec_digest,
                "state": "SUCCEEDED",
                "revision": 7,
            }
            assert await redis.get(old_key) == previous_snapshot.encode()
            assert await OutboxRelay(outbox_repo, publisher).run_once() == 0
            with database.transaction() as connection:
                assert connection.execute(select(jobs.c.revision)).scalars().all() == [7, 7, 7]
                assert connection.execute(select(attempts.c.revision)).scalars().all() == [4, 4, 4]
                binding = connection.execute(select(models)).mappings().one()
                assert binding["attempt_id"] == target.attempt_id
                assert binding["registered_name"] == "synthetic-original"
                assert binding["version"] == "1"
                assert (
                    connection.execute(select(attempts.c.result_json)).scalars().all()
                    == ['{"synthetic":"original"}'] * 3
                )
            assert not list((tmp_path / "executions").glob("*/spec.json"))
            assert await queue.get(fail=False) is None
            if evidence_dir := os.getenv("ML_TEST_LIVENESS_EVIDENCE_DIR"):
                Path(evidence_dir, "historical-delivery.json").write_text(
                    json.dumps(
                        {
                            "command_id": target.command_id,
                            "job_id": target.job_id,
                            "attempt_id": target.attempt_id,
                            "result_state": "SUCCEEDED",
                            "schema_before": "0010_mlflow_tracking",
                            "schema_after": "0011_training_liveness",
                            "original_broker_copy_removed": True,
                            "redis_snapshot_matches_original_command": True,
                            "settlement_recorded": True,
                            "separately_acknowledged_command_replayed": False,
                            "additional_fits": 0,
                            "additional_model_bindings": 0,
                        },
                        indent=2,
                    )
                    + "\n",
                )
        finally:
            database.close()
    finally:
        if worker is not None:
            worker.terminate()
            try:
                await asyncio.to_thread(worker.wait, timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                await asyncio.to_thread(worker.wait, timeout=5)
        await redis.aclose()
        await broker.close()
        await publisher.close()
