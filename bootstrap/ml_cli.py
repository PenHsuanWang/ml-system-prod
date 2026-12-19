"""Explicit operations: migrate, local demo, relay and reconciliation/controller."""

import argparse
import asyncio
import json
import logging
import os
import signal
import sys
import threading
from pathlib import Path

from bootstrap.ml_config import MLSettings, RuntimeSettingError
from bootstrap.ml_control_lanes import run_lanes
from bootstrap.ml_serving_wiring import serving_executor
from bootstrap.ml_telemetry import configure_runtime_logging, configure_telemetry
from bootstrap.ml_wiring import build_components
from bootstrap.runtime_logging import runtime_lifecycle
from src.application.deployments.service import DeploymentController
from src.application.training.outbox import OutboxRelay
from src.domain.ml import Actor, Conflict, Unavailable, canonical_json
from src.infrastructure.deployment.local_serving import LocalServingExecutor
from src.infrastructure.messaging.ml_rabbitmq import RabbitMQCommandPublisher
from src.infrastructure.ml_tracing import operation
from src.infrastructure.persistence.ml_database import deployments
from src.infrastructure.persistence.ml_deployments import deployment_from_row
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository


def migrate(settings: MLSettings) -> None:
    configure_telemetry("migrate")
    with runtime_lifecycle("migrate") as health:
        from alembic import command
        from alembic.config import Config

        if settings.database_url.startswith("sqlite:///"):
            Path(settings.database_url.removeprefix("sqlite:///")).parent.mkdir(
                parents=True, exist_ok=True
            )
        config = Config("alembic.ini")
        config.attributes["database_url"] = settings.database_url
        command.upgrade(config, "head")
        health.completed(1)


async def relay(settings: MLSettings, once: bool) -> None:
    configure_telemetry("relay")
    with runtime_lifecycle("relay") as health:
        components = build_components(settings)
        publisher = RabbitMQCommandPublisher(
            settings.rabbitmq_url, settings.queue_name, settings.ack_timeout_ms
        )
        await publisher.start()
        service = OutboxRelay(
            SQLOutboxRepository(
                components.database, delivery_timeout=settings.ack_timeout_ms / 1000
            ),
            publisher,
        )
        try:
            while True:
                processed = await service.run_once()
                health.completed(processed)
                if once:
                    return
                await asyncio.sleep(1)
        finally:
            await publisher.close()
            components.database.close()


def control(settings: MLSettings, once: bool) -> None:
    from sqlalchemy import or_, select

    from src.application.training.reconciliation import TrainingReconciler
    configure_telemetry("control")
    with runtime_lifecycle("control"):
        components = build_components(settings)
        stop = threading.Event()
        try:
            if settings.serving_backend == "local" and (
                settings.mlflow_writer_auth is not None or settings.mlflow_reader_auth is not None
            ):
                executor = serving_executor(
                    settings, components.deployments, reader_materializer=components.reader_materializer
                )
            else:
                executor = serving_executor(settings, components.deployments)
            controller = (
                DeploymentController(
                    components.deployments, executor, rollout_deadline=executor.rollout_deadline
                )
                if isinstance(executor, LocalServingExecutor)
                else DeploymentController(components.deployments, executor)
            )
            supervisor = components.supervisor(draining=stop.is_set)
            reconciler = TrainingReconciler(components.training, supervisor, settings.stale_after)
            cursor = ""
            batch_size = 25

            def training_cycle() -> tuple[int, bool]:
                return reconciler.tick(stop.is_set)

            def deadlines_cycle() -> tuple[int, bool]:
                return components.training.expire_queued(), False

            def deployment_cycle() -> tuple[int, bool]:
                nonlocal cursor
                failed = False
                with components.database.transaction() as connection:
                    rows = connection.execute(
                        select(deployments).where(
                            deployments.c.id > cursor, deployments.c.state != "RETIRED",
                            or_(deployments.c.state != "FAILED",
                                deployments.c.resources_released.is_(False)),
                        ).order_by(deployments.c.id).limit(batch_size)
                    ).mappings().all()
                cursor = rows[-1]["id"] if len(rows) == batch_size else ""
                processed = 0
                for row in rows:
                    if stop.is_set():
                        break
                    deployment = deployment_from_row(row)
                    processed += 1
                    try:
                        with operation("ml.deployment.reconcile", attributes={
                            "ml.deployment_id": deployment.deployment_id,
                            "ml.generation": deployment.generation,
                        }):
                            try:
                                controller.reconcile(deployment)
                            except Conflict:
                                failed = True
                                if deployment.state != "ACTIVE" and components.deployments.fence(
                                    deployment
                                ) and executor.retire(deployment):
                                    components.deployments.release(deployment)
                    except Unavailable as error:
                        failed = True
                        logging.getLogger(__name__).debug(
                            "Serving reconciliation pending", extra={
                                "event": "deployment.observation.failed",
                                "deployment_id": deployment.deployment_id, "error_code": error.code,
                            },
                        )
                return processed, failed

            operations = {
                "training": training_cycle,
                "deployment": deployment_cycle,
                "deadlines": deadlines_cycle,
            }
            if settings.tracker_backend == "mlflow":
                tracking = components.supervisor()

                def tracking_cycle() -> tuple[int, bool]:
                    return tracking.reconcile_tracking()

                operations["tracking"] = tracking_cycle
            run_lanes(operations, stop, once=once)
        finally:
            components.database.close()


def demo(settings: MLSettings) -> None:
    """Real PyTorch + durable SQL + exact-bundle evaluation; no implicit approval."""
    if settings.environment != "dev":
        raise ValueError("The fixture demo is available only in development")
    from src.api.ml_schemas import TrainingIntent
    migrate(settings)
    components = build_components(settings)
    actor = Actor("demo", "demo-scientist", frozenset({"ml:train", "ml:model:read"}))
    intent = TrainingIntent(recipe={"id": "nn_classifier", "version": "1.0.0"},
                            dataset={"id": "dataset-demo", "version": "2026-10-28-v1"})
    from uuid import uuid4
    job = components.services.training.submit(
        actor, str(uuid4()), canonical_json(intent.model_dump()))
    items = SQLOutboxRepository(components.database).lease(100)
    command = next(item.command for item in items if item.command.job_id == job.job_id)
    components.supervisor().execute(command)
    final = components.training.get(job.job_id)
    print(json.dumps({"job_id": final.job_id, "state": final.state,
                      "model_binding_id": final.model_binding_id}))
    components.database.close()
    if final.state != "SUCCEEDED":
        raise RuntimeError("Demo training did not succeed")


def demo_ebm(settings: MLSettings) -> None:
    """Exercise governed EBM training with synthetic data; never approve implicitly."""
    if settings.environment != "dev":
        raise ValueError("The synthetic EBM demo is available only in development")
    from uuid import uuid4

    from bootstrap.ebm_cli import synthetic_snapshot
    from src.api.ml_schemas import EBMTrainingIntent
    from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
    migrate(settings)
    components = build_components(settings)
    actor = Actor("demo", "demo-scientist", frozenset({"ml:train", "ml:model:read", "ml:dataset:manage"}))
    try:
        reference = synthetic_snapshot(settings.execution_root / "ebm-demo-input")
        source = Path(reference["snapshot_ref"]).parent
        SQLDatasetCatalog(components.database, settings.dataset_root).register_ebm(
            actor, "ebm-synthetic", "v1", source / "metadata.json", source / "spectrograms.npz")
        intent = EBMTrainingIntent(recipe={"id": "ebm_poc_replay_v1", "version": "1.0.0"},
            dataset={"id": "ebm-synthetic", "version": "v1"},
            model={"architecture": "ebm_cnn_v1", "config": {"channels": [4, 8]}},
            training={"epochs": 1, "batch_size": 6, "pair_sample_size": 32})
        job = components.services.training.submit(actor, str(uuid4()), canonical_json(intent.model_dump()))
        items = SQLOutboxRepository(components.database).lease(100)
        command = next(item.command for item in items if item.command.job_id == job.job_id)
        components.supervisor().execute(command)
        final = components.training.get(job.job_id)
        evaluations = components.registry.list_evaluations(final.model_binding_id) if final.model_binding_id else ()
        print(json.dumps({"job_id": final.job_id, "state": final.state,
            "model_binding_id": final.model_binding_id,
            "evaluation_decision": evaluations[-1].decision if evaluations else None}))
        if final.state != "SUCCEEDED":
            raise RuntimeError("EBM demo training did not succeed")
    finally:
        components.database.close()


def _check_control_identity(backend: str) -> None:
    from src.config.identity import identity_database_url

    if "APP_IDENTITY_DATABASE_URL" in os.environ:
        raise RuntimeSettingError("APP_IDENTITY_DATABASE_URL")
    key = "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"
    if backend == "local":
        try:
            identity_database_url(os.environ.get(key, ""), setting=key)
        except ValueError:
            raise RuntimeSettingError(key) from None
    elif key in os.environ:
        raise RuntimeSettingError(key)


def main() -> None:
    if sys.argv[1:2] == ["init"]:
        from bootstrap.init_cli import main as init_main

        raise SystemExit(init_main(sys.argv[2:]))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation",
        choices=[
            "migrate",
            "demo",
            "demo-ebm",
            "relay",
            "control",
            "register-dataset",
            "register-ebm-dataset",
            "init",
        ],
    )
    parser.add_argument("--tenant-id")
    parser.add_argument("--dataset-id")
    parser.add_argument("--version")
    parser.add_argument("--source-path", type=Path)
    parser.add_argument("--metadata-path", type=Path)
    parser.add_argument("--npz-path", type=Path)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if args.operation == "init":
        parser.error("Use ml-system init before any setup options")
    try:
        settings = MLSettings.from_env()
        if args.operation == "control":
            _check_control_identity(settings.serving_backend)
    except RuntimeSettingError as error:
        configure_runtime_logging(args.operation)
        logging.getLogger("bootstrap.ml_cli").error(
            "Invalid runtime setting %s",
            error.setting,
            extra={"event": "runtime.command.failed", "error_code": "INVALID_RUNTIME_CONFIGURATION"},
        )
        raise SystemExit(1) from None
    configure_telemetry(settings.role)
    if args.operation in {"relay", "control"}:

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        signal.signal(signal.SIGTERM, interrupt)
    if args.operation == "migrate":
        migrate(settings)
    elif args.operation == "relay":
        asyncio.run(relay(settings, args.once))
    elif args.operation == "control":
        control(settings, args.once)
    elif args.operation == "demo-ebm":
        demo_ebm(settings)
    elif args.operation == "register-ebm-dataset":
        if not all(
            (args.tenant_id, args.dataset_id, args.version, args.metadata_path, args.npz_path)
        ):
            parser.error(
                "EBM import requires tenant, dataset ID, version, metadata path and NPZ path"
            )
        from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog

        components = build_components(settings)
        actor = Actor(args.tenant_id, "dataset-operator", frozenset({"ml:dataset:manage"}))
        try:
            dataset = SQLDatasetCatalog(components.database, settings.dataset_root).register_ebm(
                actor, args.dataset_id, args.version, args.metadata_path, args.npz_path
            )
            print(
                json.dumps(
                    {
                        "dataset_id": dataset.dataset_id,
                        "version": dataset.version,
                        "content_digest": dataset.content_digest,
                    }
                )
            )
        finally:
            components.database.close()
    elif args.operation == "register-dataset":
        if not all((args.tenant_id, args.dataset_id, args.version, args.source_path)):
            parser.error("Dataset import requires tenant, dataset ID, version and source path")
        from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog

        components = build_components(settings)
        actor = Actor(args.tenant_id, "dataset-operator", frozenset({"ml:dataset:manage"}))
        try:
            dataset = SQLDatasetCatalog(components.database, settings.dataset_root).register(
                actor, args.dataset_id, args.version, args.source_path
            )
            print(
                json.dumps(
                    {
                        "dataset_id": dataset.dataset_id,
                        "version": dataset.version,
                        "content_digest": dataset.content_digest,
                    }
                )
            )
        finally:
            components.database.close()
    else:
        demo(settings)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception:
        logging.getLogger("bootstrap.ml_cli").error(
            "ML command failed", extra={"event": "runtime.command.failed"}
        )
        raise SystemExit(1) from None
