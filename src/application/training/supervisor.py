"""Own durable orchestration; all computation runs in a supervised child process."""

import json
import logging
import threading
import time
from collections.abc import Callable
from contextvars import copy_context
from dataclasses import asdict
from typing import Literal, Protocol
from uuid import uuid4

from src.application.model_registry.ports import (
    ExperimentTracker,
    RegistryRepository,
    TrackingFinalization,
)
from src.application.training.experiment import InvalidExperimentEvidence, experiment_record
from src.application.training.ports import TrainingExecutor, TrainingRepository
from src.domain.ml import Conflict, MLError, Unavailable, canonical_json, digest
from src.domain.model_registry.models import Evaluation, ModelBinding
from src.domain.training.execution import ExecutionHandle, ExecutionObservation, TrainingOutput
from src.domain.training.models import Claim, TrainingCommand
from src.domain.training.workloads import workload_for_spec
from src.shared_models.context import bind_job_context
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)


class Evaluator(Protocol):
    def evaluate(self, binding: ModelBinding, training_spec_json: str) -> Evaluation: ...


class TrainingSupervisor:
    def __init__(
        self,
        repository: TrainingRepository,
        executor: TrainingExecutor,
        registry: RegistryRepository,
        tracker: ExperimentTracker | None,
        evaluator: Evaluator,
        *,
        timeout: int = 300,
        heartbeat: int = 2,
        runtime_code: str | None = None,
        runtime_image: str | None = None,
        draining: Callable[[], bool] | None = None,
        tracking: TrackingFinalization | None = None,
    ) -> None:
        self.repository = repository
        self.executor = executor
        self.registry = registry
        if (tracker is None) == (tracking is None):
            raise ValueError("Configure one training tracking backend")
        self.tracker = tracker
        self.tracking = tracking
        self.evaluator = evaluator
        self.timeout = timeout
        self.heartbeat = heartbeat
        self.runtime_code = runtime_code
        self.runtime_image = runtime_image
        self.draining = draining or (lambda: False)

    def execute(self, command: TrainingCommand) -> None:
        try:
            carrier = json.loads(command.context_json)
        except (ValueError, TypeError, RecursionError):
            carrier = {}
        if not isinstance(carrier, dict):
            carrier = {}
        with (
            bind_job_context(
                command.job_id,
                carrier.get("x-request-id")
                if isinstance(carrier.get("x-request-id"), str)
                else None,
            ),
            diagnostic_context(
                job_id=command.job_id,
                attempt_id=command.attempt_id,
                outbox_event_id=command.command_id,
            ),
        ):
            try:
                if self.draining():
                    raise Unavailable("Worker is draining; delivery remains unacknowledged")
                claim = self.repository.claim(command)
                if claim.already_complete:
                    logger.debug(
                        "Completed attempt replayed", extra={"event": "training.attempt.replayed"}
                    )
                    return
                logger.info("Training attempt claimed", extra={"event": "training.attempt.claimed"})
                spec = json.loads(claim.job.spec_json)
                workload_for_spec(spec)
                if (
                    self.runtime_code is not None
                    and spec["code_revision"] != self.runtime_code
                    or self.runtime_image is not None
                    and spec["training_image_digest"] != self.runtime_image
                ):
                    self.repository.stop(claim, "RUNTIME_QUALIFICATION_MISMATCH", confirmed=True)
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "RUNTIME_QUALIFICATION_MISMATCH",
                            "stop_confirmed": True,
                        },
                    )
                    return
                envelope = {
                    "spec": spec,
                    "training_spec_digest": claim.job.spec_digest,
                    "producer": {"job_id": claim.job.job_id, "attempt_id": claim.job.attempt_id},
                    "deadline": claim.job.deadline,
                }
                handle = self.executor.prepare(
                    canonical_json(envelope), claim.job.attempt_id, claim.owner_token
                )
                # The stable launch key is durable BEFORE spawning, including the crash window.
                self.repository.prepare_execution(claim, canonical_json(asdict(handle)))
                try:
                    with self.repository.launch_guard(claim):
                        self.executor.launch(handle)
                    logger.info(
                        "Execution launch returned",
                        extra={
                            "event": "training.execution.launched",
                            "execution_id": handle.execution_id,
                        },
                    )
                except OSError:
                    confirmed = self.executor.stop(handle)
                    self.repository.stop(claim, "LAUNCH_FAILED", confirmed=confirmed)
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "LAUNCH_FAILED",
                            "stop_confirmed": confirmed,
                        },
                    )
                    if not confirmed:
                        raise Unavailable(
                            "Launch failure requires physical reconciliation"
                        ) from None
                    return
                self.monitor(claim, handle)
            except Exception:
                logger.warning(
                    "Training operation interrupted",
                    exc_info=True,
                    extra={"event": "training.execute.failed", "phase": "execute"},
                )
                raise

    def monitor(self, claim: Claim, handle: ExecutionHandle) -> None:
        with diagnostic_context(
            job_id=claim.job.job_id,
            attempt_id=claim.job.attempt_id,
            execution_id=handle.execution_id,
        ):
            try:
                started = time.monotonic()
                next_heartbeat = 0.0
                observed_running = False
                while True:
                    observation = self.executor.inspect(handle)
                    if observation.state == "STOPPED":
                        break
                    now = time.monotonic()
                    if now >= next_heartbeat:
                        job = self.repository.heartbeat(claim)
                        if observation.state == "RUNNING" and not observed_running:
                            self.repository.execution_started(claim, canonical_json(asdict(handle)))
                            logger.info(
                                "Execution running state committed",
                                extra={"event": "training.execution.started"},
                            )
                            observed_running = True
                        if (
                            self.draining()
                            or job.cancel_requested
                            or now - started > self.timeout
                            or time.time() > job.deadline
                        ):
                            confirmed = self.executor.stop(handle)
                            self.repository.stop(
                                claim,
                                "CANCELLED"
                                if job.cancel_requested
                                else "SUPERVISOR_DRAIN"
                                if self.draining()
                                else "TRAINING_DEADLINE",
                                confirmed=confirmed,
                            )
                            logger.warning(
                                "Training stop outcome recorded",
                                extra={
                                    "event": "training.execution.stop_observed",
                                    "error_code": "CANCELLED"
                                    if job.cancel_requested
                                    else "SUPERVISOR_DRAIN"
                                    if self.draining()
                                    else "TRAINING_DEADLINE",
                                    "stop_confirmed": confirmed,
                                },
                            )
                            if not confirmed:
                                raise Unavailable("Execution requires reconciliation")
                            return
                        next_heartbeat = now + self.heartbeat
                    if observation.state == "UNKNOWN" and now - started > 10:
                        self.repository.stop(claim, "EXECUTION_UNCERTAIN", confirmed=False)
                        logger.warning(
                            "Training stop outcome recorded",
                            extra={
                                "event": "training.execution.stop_observed",
                                "error_code": "EXECUTION_UNCERTAIN",
                                "stop_confirmed": False,
                            },
                        )
                        raise Unavailable("Execution requires reconciliation")
                    time.sleep(0.05)
                job = self.repository.heartbeat(claim)
                if observation.reason == "DEADLINE":
                    self.repository.stop(
                        claim,
                        "TRAINING_DEADLINE",
                        confirmed=True,
                    )
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "SUPERVISOR_DRAIN"
                            if self.draining()
                            else "TRAINING_DEADLINE",
                            "stop_confirmed": True,
                        },
                    )
                    return
                if job.cancel_requested:
                    self.repository.stop(claim, "CANCELLED", confirmed=True)
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "CANCELLED",
                            "stop_confirmed": True,
                        },
                    )
                    return
                if time.time() > job.deadline:
                    self.repository.stop(claim, "FINALIZATION_DEADLINE", confirmed=True)
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "FINALIZATION_DEADLINE",
                            "stop_confirmed": True,
                        },
                    )
                    return
                result = None
                if observation.exit_code == 0:
                    self.repository.execution_stopped(claim)
                    result = self.executor.result(handle)
                if result is None:
                    self.repository.stop(claim, "TRAINING_FAILED", confirmed=True)
                    logger.warning(
                        "Training stop outcome recorded",
                        extra={
                            "event": "training.execution.stop_observed",
                            "error_code": "TRAINING_FAILED",
                            "stop_confirmed": True,
                        },
                    )
                    return
                if self.draining():
                    raise Unavailable("Completed fit is pending finalization after drain")
                self.finalize(claim, result)
            except Exception:
                logger.warning(
                    "Training operation interrupted",
                    exc_info=True,
                    extra={"event": "training.monitor.failed", "phase": "monitor"},
                )
                raise

    def reconcile_once(
        self, claim: Claim, handle: ExecutionHandle
    ) -> Literal["DONE", "RUNNING", "UNKNOWN"]:
        """One Control observation; never launch or hold the Serving loop for a fit."""
        job = self.repository.heartbeat(claim)
        observation = (
            ExecutionObservation("STOPPED", exit_code=0)
            if claim.physical_stopped
            else self.executor.inspect(handle)
        )
        logger.debug(
            "Training recovery observed execution",
            extra={
                "event": "training.recovery.observed",
                "job_id": job.job_id,
                "attempt_id": job.attempt_id,
                "execution_id": handle.execution_id,
                "outcome": observation.state,
            },
        )
        if job.cancel_requested or time.time() > job.deadline or observation.reason == "DEADLINE":
            confirmed = observation.state == "STOPPED" or self.executor.stop(handle)
            code = "CANCELLED" if job.cancel_requested else "TRAINING_DEADLINE"
            if confirmed or job.state != "NEEDS_RECONCILIATION" or job.error_code != code:
                self.repository.stop(claim, code, confirmed=confirmed)
                logger.warning(
                    "Training stop outcome recorded",
                    extra={
                        "event": "training.execution.stop_observed",
                        "error_code": code,
                        "stop_confirmed": confirmed,
                    },
                )
            return "DONE" if confirmed else "UNKNOWN"
        if observation.state == "UNKNOWN":
            if job.state != "NEEDS_RECONCILIATION" or job.error_code != "EXECUTION_UNCERTAIN":
                self.repository.stop(claim, "EXECUTION_UNCERTAIN", confirmed=False)
                logger.warning(
                    "Training stop outcome recorded",
                    extra={
                        "event": "training.execution.stop_observed",
                        "error_code": "EXECUTION_UNCERTAIN",
                        "stop_confirmed": False,
                    },
                )
            return "UNKNOWN"
        if observation.state == "RUNNING":
            if job.phase == "STARTING":
                self.repository.execution_started(claim, canonical_json(asdict(handle)))
            return "RUNNING"
        result = None
        if observation.exit_code == 0:
            if not claim.physical_stopped:
                self.repository.execution_stopped(claim)
            result = self.executor.result(handle)
        if result is None:
            self.repository.stop(claim, "TRAINING_FAILED", confirmed=True)
            logger.warning(
                "Training stop outcome recorded",
                extra={
                    "event": "training.execution.stop_observed",
                    "error_code": "TRAINING_FAILED",
                    "stop_confirmed": True,
                },
            )
        else:
            self.finalize(claim, result)
        return "DONE"

    def finalize(self, claim: Claim, result: TrainingOutput) -> None:
        # Tracking/artifact I/O and evaluation may exceed one ownership lease.
        # Renew throughout postprocessing; stale owners still fail every SQL fence.
        with diagnostic_context(job_id=claim.job.job_id, attempt_id=claim.job.attempt_id):
            try:
                self.repository.heartbeat(claim)
            except Exception:
                logger.warning(
                    "Training finalization ownership check interrupted",
                    exc_info=True,
                    extra={"event": "training.finalize.failed", "phase": "finalize_heartbeat"},
                )
                raise
            finished = threading.Event()

            def renew() -> None:
                while not finished.wait(self.heartbeat):
                    try:
                        self.repository.heartbeat(claim)
                    except Conflict:
                        return
                    except Exception:
                        logger.warning(
                            "Finalization heartbeat pending",
                            extra={"event": "training.finalize.heartbeat_failed"},
                        )

            context = copy_context()
            renewal = threading.Thread(
                target=context.run, args=(renew,), name="training-finalization-lease", daemon=False
            )
            renewal.start()
            try:
                self._finalize(claim, result)
            finally:
                finished.set()
                # A blocked SQL call still owns its resources. The process grace
                # period, rather than a timed join, is the hard shutdown boundary.
                renewal.join()

    def reconcile_tracking(self) -> tuple[int, bool]:
        return self.tracking.reconcile() if self.tracking is not None else (0, False)

    def _finalize(self, claim: Claim, result: TrainingOutput) -> None:
        try:
            run_id = self._commit_result(claim, result)
        except Exception:
            logger.warning(
                "Training result finalization interrupted",
                exc_info=True,
                extra={"event": "training.finalize.failed", "phase": "finalize"},
            )
            raise
        if run_id is not None and self.tracker is not None:
            try:
                self.tracker.finish(run_id, "FINISHED")
            except Exception:
                logger.warning(
                    "Tracking termination failed after SQL completion",
                    extra={
                        "event": "training.tracking.finish_failed",
                        "phase": "tracking_finish",
                        "run_id": run_id,
                        "outcome": "sql_terminal",
                    },
                )
                raise
            logger.info(
                "Tracking termination returned",
                extra={"event": "training.tracking.finished", "run_id": run_id},
            )

    def _commit_result(self, claim: Claim, result: TrainingOutput) -> str | None:
        # Bind the tracking store before the first output checkpoint. An older
        # completed output without a journal may already have sent mutations.
        tracker = self.tracking.begin(claim) if self.tracking is not None else self.tracker
        assert tracker is not None
        # A transient external failure leaves recoverable phase evidence; no second fit.
        try:
            checkpoint = canonical_json(asdict(result))
        except MLError:
            raise InvalidExperimentEvidence("Completed fit cannot be checkpointed") from None
        self.repository.checkpoint_phase(claim, "REGISTER", checkpoint)
        spec = json.loads(claim.job.spec_json)
        if digest(["training-spec-v1", claim.job.spec_json]) != claim.job.spec_digest:
            raise Conflict("Stored training specification differs from the claimed identity")
        workload = workload_for_spec(spec)
        experiment = experiment_record(spec, workload, claim.job.attempt_id, result.metrics)
        run_id = tracker.start(
            claim.job.attempt_id,
            {
                "training_job_id": claim.job.job_id,
                "spec_digest": claim.job.spec_digest,
                "dataset_version": spec["dataset"]["version"],
                "dataset_digest": spec["dataset"]["content_digest"],
                "recipe_version": spec["recipe"]["version"],
                "git_sha": spec["code_revision"],
                "image_digest": spec["training_image_digest"],
                "compatibility_id": workload.compatibility_id,
                "evaluator_version": workload.evaluator_version,
                "evaluation_policy_version": spec["evaluation_policy"],
            },
            run_name=experiment.run_name,
        )
        logger.info(
            "training.mlflow.run.started",
            extra={"event": "training.mlflow.run.started", "run_id": run_id},
        )
        name = "tenant-" + digest(claim.job.tenant_id)[:16] + "-nn"
        version, artifact_ref = tracker.register(
            run_id,
            name,
            result.bundle_ref,
            result.manifest_digest,
            claim.job.attempt_id,
            experiment=experiment,
        )
        body = {
            "name": name,
            "version": version,
            "manifest_digest": result.manifest_digest,
            "run_id": run_id,
            "tenant_id": claim.job.tenant_id,
        }
        binding = self.registry.save_binding(
            ModelBinding(
                str(uuid4()),
                claim.job.tenant_id,
                claim.job.attempt_id,
                name,
                version,
                run_id,
                artifact_ref,
                result.manifest_digest,
                digest(body),
            )
        )
        logger.info(
            "training.model.registered",
            extra={
                "event": "training.model.registered",
                "model_binding_id": binding.binding_id,
                "run_id": run_id,
            },
        )
        self.repository.checkpoint_phase(claim, "EVALUATE")
        try:
            evaluation = self.evaluator.evaluate(binding, claim.job.spec_json)
        except Unavailable:
            raise
        except Exception:
            # Record a truthful immutable ERROR while preserving bounded recovery.
            # Exception messages may contain SDK credentials or raw inputs.
            metrics = {"error_code": "EVALUATION_EXECUTION_FAILED"}
            report = {
                "model_binding_id": binding.binding_id,
                "manifest_digest": binding.manifest_digest,
                "dataset_digest": spec["dataset"]["content_digest"],
                "policy_version": spec["evaluation_policy"],
                "evaluator_version": workload.evaluator_version,
                "decision": "ERROR",
                "metrics": metrics,
            }
            self.registry.save_evaluation(
                Evaluation(
                    str(uuid4()),
                    binding.binding_id,
                    binding.manifest_digest,
                    spec["dataset"]["content_digest"],
                    spec["evaluation_policy"],
                    workload.evaluator_version,
                    "ERROR",
                    canonical_json(metrics),
                    digest(report),
                )
            )
            raise
        evaluation = self.registry.save_evaluation(evaluation)
        logger.info(
            "training.evaluation.completed",
            extra={
                "event": "training.evaluation.completed",
                "outcome": evaluation.decision,
                "model_binding_id": binding.binding_id,
            },
        )
        current = self.repository.heartbeat(claim)
        if self.draining():
            raise Unavailable("Completed fit is pending finalization after drain")
        if time.time() > current.deadline:
            self.repository.stop(
                claim,
                "FINALIZATION_DEADLINE",
                confirmed=True,
            )
            logger.warning(
                "Training stop outcome recorded",
                extra={
                    "event": "training.execution.stop_observed",
                    "error_code": "FINALIZATION_DEADLINE",
                    "stop_confirmed": True,
                },
            )
            return None
        self.repository.finish(claim, binding.binding_id, evaluation.evaluation_id)
        logger.info(
            "training.attempt.finalized",
            extra={
                "event": "training.attempt.finalized",
                "model_binding_id": binding.binding_id,
                "outcome": "sql_terminal",
            },
        )
        if self.tracking is not None:
            logger.info(
                "Tracking synchronization recorded with SQL completion",
                extra={
                    "event": "training.tracking.sync_pending",
                    "run_id": run_id,
                    "model_binding_id": binding.binding_id,
                },
            )
        return run_id
