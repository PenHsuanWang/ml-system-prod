"""Explicit operations: migrate, local demo, relay and reconciliation/controller."""

import argparse
import asyncio
import json
import logging
import signal
import sys
import time
from pathlib import Path

from bootstrap.ml_config import MLSettings
from bootstrap.ml_serving_wiring import serving_executor
from bootstrap.ml_telemetry import configure_telemetry
from bootstrap.ml_wiring import build_components
from bootstrap.runtime_logging import runtime_lifecycle
from src.application.deployments.service import DeploymentController
from src.application.training.outbox import OutboxRelay
from src.domain.ml import Actor, Conflict, Unavailable, canonical_json
from src.domain.training.execution import ExecutionHandle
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
        service = OutboxRelay(SQLOutboxRepository(components.database), publisher)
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
    configure_telemetry("control")
    with runtime_lifecycle("control") as health:
        from sqlalchemy import or_, select

        components = build_components(settings)
        executor = serving_executor(settings, components.deployments)
        controller = (
            DeploymentController(
                components.deployments, executor, rollout_deadline=executor.rollout_deadline
            )
            if isinstance(executor, LocalServingExecutor)
            else DeploymentController(components.deployments, executor)
        )
        supervisor = components.supervisor()
        from src.application.training.reconciliation import TrainingReconciler

        reconciler = TrainingReconciler(components.training, supervisor, settings.stale_after)
        try:
            while True:
                cycle_failed = False
                training_started = time.monotonic()
                logging.getLogger("bootstrap.ml_cli").debug(
                    "Control training reconciliation phase entered",
                    extra={"event": "control.phase.started", "phase": "training"},
                )
                components.training.expire_queued()
                if settings.training_backend == "pod":
                    cycle_failed = reconciler.tick()
                for claim, ref in (
                    ()
                    if settings.training_backend == "pod"
                    else components.training.recoverable(settings.stale_after)
                ):
                    try:
                        supervisor.monitor(claim, ExecutionHandle(**json.loads(ref)))
                    except Exception:
                        cycle_failed = True
                        logging.getLogger("bootstrap.ml_cli").warning(
                            "Job reconciliation pending job=%s",
                            claim.job.job_id,
                            extra={
                                "event": "training.reconciliation.pending",
                                "job_id": claim.job.job_id,
                            },
                        )
                logging.getLogger("bootstrap.ml_cli").debug(
                    "Control training reconciliation phase returned",
                    extra={
                        "event": "control.phase.returned",
                        "phase": "training",
                        "elapsed_ms": (time.monotonic() - training_started) * 1000,
                    },
                )
                deployment_started = time.monotonic()
                with components.database.transaction() as connection:
                    rows = (
                        connection.execute(
                            select(deployments).where(
                                deployments.c.state.not_in(["RETIRED"]),
                                or_(
                                    deployments.c.state != "FAILED",
                                    deployments.c.resources_released.is_(False),
                                ),
                            )
                        )
                        .mappings()
                        .all()
                    )
                for row in rows:
                    deployment = deployment_from_row(row)
                    try:
                        with operation(
                            "ml.deployment.reconcile",
                            attributes={
                                "ml.deployment_id": deployment.deployment_id,
                                "ml.generation": deployment.generation,
                            },
                        ):
                            controller.reconcile(deployment)
                    except Conflict:
                        cycle_failed = True
                        if deployment.state != "ACTIVE" and components.deployments.fence(
                            deployment
                        ):
                            if executor.retire(deployment):
                                components.deployments.release(deployment)
                    except Unavailable:
                        cycle_failed = True
                        logging.getLogger("bootstrap.ml_cli").warning(
                            "Serving reconciliation pending deployment=%s",
                            deployment.deployment_id,
                            extra={
                                "event": "deployment.observation.failed",
                                "deployment_id": deployment.deployment_id,
                            },
                        )
                logging.getLogger("bootstrap.ml_cli").debug(
                    "Control deployment reconciliation phase returned",
                    extra={
                        "event": "control.phase.returned",
                        "phase": "deployment",
                        "elapsed_ms": (time.monotonic() - deployment_started) * 1000,
                    },
                )
                # Count observations, not successful transitions. Reconcile may return pending.
                if settings.tracker_backend == "mlflow":
                    try:
                        supervisor.reconcile_tracking()
                    except Unavailable:
                        cycle_failed = True
                        logging.getLogger(__name__).warning(
                            "Training tracking synchronization unavailable",
                            extra={"event": "training.tracking.sync_unavailable"},
                        )
                health.completed(len(rows), failed=cycle_failed)
                if once:
                    return
                time.sleep(1)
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
    settings = MLSettings.from_env()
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
