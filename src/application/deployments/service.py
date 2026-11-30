import logging
import re
from collections.abc import Callable
from time import monotonic

from src.application.deployments.ports import DeploymentExecutor, DeploymentRepository
from src.domain.deployments.models import Deployment
from src.domain.ml import Actor, Conflict, MLError
from src.shared_models.runtime_logging import diagnostic_context

logger = logging.getLogger(__name__)


def require_deployment_read(actor: Actor) -> None:
    if "ml:deploy" not in actor.permissions:
        actor.require("ml:deployment:read")


class DeploymentService:
    def __init__(self, repository: DeploymentRepository, environment: str) -> None:
        self.repository = repository
        self.environment = environment

    def create(self, actor: Actor, endpoint: str, binding_id: str,
               approval_id: str) -> Deployment:
        actor.require("ml:deploy")
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", endpoint):
            raise MLError("Invalid endpoint identifier")
        return self.repository.create(actor, endpoint, binding_id, approval_id, self.environment)

    def get(self, actor: Actor, deployment_id: str) -> Deployment:
        require_deployment_read(actor)
        return self.repository.get(actor, deployment_id)

    def rollback(self, actor: Actor, deployment_id: str) -> Deployment:
        actor.require("ml:deploy")
        previous = self.get(actor, deployment_id)
        return self.create(actor, previous.endpoint_id, previous.model_binding_id,
                           previous.approval_id)


class DeploymentController:
    def __init__(
        self,
        repository: DeploymentRepository,
        executor: DeploymentExecutor,
        *,
        rollout_deadline: Callable[[Deployment], float | None] | None = None,
    ) -> None:
        self.repository = repository
        self.executor = executor
        self.rollout_deadline = rollout_deadline

    def reconcile(self, deployment: Deployment) -> None:
        with diagnostic_context(
            deployment_id=deployment.deployment_id,
            endpoint_id=deployment.endpoint_id,
            model_binding_id=deployment.model_binding_id,
            generation=deployment.generation,
        ):
            started = monotonic()
            try:
                self._reconcile(deployment)
            except Exception:
                logger.error(
                    "Deployment reconciliation failed",
                    exc_info=True,
                    extra={
                        "event": "deployment.reconcile.failed",
                        "phase": "reconcile",
                        "current_state": deployment.state,
                        "elapsed_ms": (monotonic() - started) * 1000,
                    },
                )
                raise

    def _reconcile(self, deployment: Deployment) -> None:
        state = deployment.state
        if state == "ACTIVE":
            route = self.repository.route(deployment.tenant_id, deployment.endpoint_id)
            if not deployment.resources_released and (route.deployment_id, route.generation) == (
                deployment.deployment_id,
                deployment.generation,
            ):
                # Restore the approved physical instance without another activation/CAS.
                # A stale ACTIVE snapshot must never recreate a superseded deployment.
                self.executor.prepare(deployment)
                self.executor.ready(deployment)
            return
        if state in {"FAILED", "RETIRING"}:
            if self.executor.retire(deployment):
                logger.info(
                    "deployment.runtime.stop_confirmed",
                    extra={"event": "deployment.runtime.stop_confirmed"},
                )
                self.repository.release(deployment)
                if state == "RETIRING":
                    self.repository.transition(deployment.deployment_id, "RETIRING", "RETIRED")
                    logger.info(
                        "deployment.state.changed",
                        extra={
                            "event": "deployment.state.changed",
                            "previous_state": "RETIRING",
                            "current_state": "RETIRED",
                        },
                    )
            return
        if state == "REQUESTED":
            self.repository.transition(deployment.deployment_id, "REQUESTED", "VALIDATING")
            logger.info(
                "deployment.state.changed",
                extra={
                    "event": "deployment.state.changed",
                    "previous_state": "REQUESTED",
                    "current_state": "VALIDATING",
                },
            )
            state = "VALIDATING"
        if state == "VALIDATING":
            self.repository.transition(deployment.deployment_id, "VALIDATING", "STARTING")
            logger.info(
                "deployment.state.changed",
                extra={
                    "event": "deployment.state.changed",
                    "previous_state": "VALIDATING",
                    "current_state": "STARTING",
                },
            )
            state = "STARTING"
        if state in {"STARTING", "WARMING", "READY", "ACTIVATING", "RECONCILING"}:
            self.executor.prepare(deployment)
        logger.debug(
            "deployment.runtime.observation", extra={"event": "deployment.runtime.observation"}
        )
        if not self.executor.ready(deployment):
            return
        logger.info("deployment.runtime.ready", extra={"event": "deployment.runtime.ready"})
        if state == "STARTING":
            self.repository.transition(deployment.deployment_id, "STARTING", "WARMING")
            logger.info(
                "deployment.state.changed",
                extra={
                    "event": "deployment.state.changed",
                    "previous_state": "STARTING",
                    "current_state": "WARMING",
                },
            )
            state = "WARMING"
        if state == "WARMING":
            self.repository.transition(deployment.deployment_id, "WARMING", "READY")
            logger.info(
                "deployment.state.changed",
                extra={
                    "event": "deployment.state.changed",
                    "previous_state": "WARMING",
                    "current_state": "READY",
                },
            )
        try:
            deadline = self.rollout_deadline(deployment) if self.rollout_deadline else None
            route = (
                self.repository.activate(deployment, expires_at=deadline)
                if deadline is not None
                else self.repository.activate(deployment)
            )
            logger.info(
                "Route activation committed",
                extra={
                    "event": "deployment.route.activated",
                    "route_revision": getattr(route, "revision", None),
                },
            )
        except Conflict:
            logger.warning(
                "deployment.fence.conflict", extra={"event": "deployment.fence.conflict"}
            )
            # Seal the router revision before marking failure or destroying a runtime.
            if self.repository.fence(deployment):
                if self.executor.retire(deployment):
                    self.repository.release(deployment)
            return
