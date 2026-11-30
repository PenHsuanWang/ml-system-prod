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
