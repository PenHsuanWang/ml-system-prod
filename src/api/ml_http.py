"""Thin transport adapters: validation, scoped identity and safe DTO rendering."""

import json
from typing import Annotated, cast
from uuid import uuid4

from fastapi import (
    APIRouter,
    Body,
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Path,
    Request,
    Response,
)
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from src.api.ml_docs import ml_url_path
from src.api.ml_error_schemas import management_responses
from src.api.ml_response_schemas import (
    ApprovalResponse,
    DatasetVersionResponse,
    DeploymentAcceptedResponse,
    DeploymentDetailResponse,
    DeploymentState,
    EvaluationResponse,
    ModelBindingResponse,
    TrainingAttemptResponse,
    TrainingJobResponse,
)
from src.api.ml_schemas import ApprovalRequest, DeploymentRequest, SubmitRequest
from src.application.ml_services import MLServices
from src.domain.ml import Actor, MLError, NotFound, canonical_json
from src.domain.model_registry.models import ModelBinding
from src.domain.training.models import Job, JobState

training_router = APIRouter(tags=["training"])
registry_router = APIRouter(tags=["model registry"])
deployment_router = APIRouter(tags=["deployments"])
dataset_router = APIRouter(tags=["approved datasets"])
bearer = HTTPBearer(auto_error=False)

_SUBMIT_EXAMPLES = {
    "mlp": {
        "summary": "Synthetic MLP training job using the built-in demo dataset",
        "value": {
            "spec": {
                "schema_version": "1",
                "recipe": {"id": "nn_classifier", "version": "1.0.0"},
                "dataset": {"id": "dataset-demo", "version": "2026-10-28-v1"},
            }
        },
    },
    "ebm": {
        "summary": "Synthetic EBM replay job; replace dataset with an approved tenant version",
        "value": {
            "spec": {
                "schema_version": "1",
                "recipe": {"id": "ebm_poc_replay_v1", "version": "1.0.0"},
                "dataset": {"id": "synthetic-fdc", "version": "v1"},
            }
        },
    },
}

_APPROVAL_EXAMPLES = {
    "staging": {
        "summary": "Approve an APPROVED_BY_POLICY evaluation for staging",
        "value": {
            "evaluation_id": "synthetic-evaluation-id",
            "environment": "staging",
        },
    },
}

_DEPLOYMENT_EXAMPLES = {
    "deploy": {
        "summary": "Request deployment of an approved binding; replace synthetic IDs",
        "value": {
            "endpoint_id": "synthetic-quality",
            "model_binding_id": "synthetic-binding-id",
            "approval_id": "synthetic-approval-id",
        },
    },
}


def get_services(request: Request) -> MLServices:
    return cast(MLServices, request.app.state.ml_services)


async def get_actor(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> Actor:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(401, "Authentication required", headers={"WWW-Authenticate": "Bearer"})
    return cast(Actor, await request.app.state.ml_identity.resolve(credentials.credentials))


ActorDependency = Annotated[Actor, Depends(get_actor)]
ServicesDependency = Annotated[MLServices, Depends(get_services)]


def public_job(job: Job, request: Request) -> TrainingJobResponse:
    return TrainingJobResponse(
        job_id=job.job_id,
        state=JobState(job.state),
        phase=job.phase,
        revision=job.revision,
        attempt_id=job.attempt_id,
        created_at=job.created_at,
        error_code=job.error_code,
        model_binding_id=job.model_binding_id,
        retry_of_job_id=json.loads(job.spec_json).get("retry_of_job_id"),
        status_url=ml_url_path(request, "query_job", job_id=job.job_id),
    )


@training_router.post(
    "/jobs",
    status_code=202,
    operation_id="submit_api_v1_training_jobs_post",
    response_model=TrainingJobResponse,
    summary="Submit an asynchronous training job",
    description=(
        "Requires `ml:train`. Derives tenant and owner from the authenticated Bearer session. "
        "Discover approved recipes via `GET /api/v1/training/recipes` and compatible immutable "
        "datasets via `GET /api/v1/datasets` before submitting.\n\n"
        "**Asynchronous lifecycle:** HTTP 202 records durable SQL job/attempt/outbox admission "
        "only and does not indicate completed training. Poll `status_url` "
        "(`GET /api/v1/training/jobs/{job_id}`). Authoritative `state` values are `ACCEPTED`, "
        "`QUEUED`, `RUNNING`, `RETRY_WAIT` (non-terminal), `CANCEL_REQUESTED` (does not prove "
        "physical process stop), `NEEDS_RECONCILIATION` (non-terminal recovery state), and "
        "terminal `SUCCEEDED`, `FAILED`, `CANCELLED`. Execution `phase` is a reconciliation clue "
        "distinct from `state`. Training `SUCCEEDED` does not automatically approve a model for "
        "deployment, and durable training completion has separate semantics from external "
        "tracking finalization.\n\n"
        "**Idempotency and retry:** `Idempotency-Key` (1–128 visible ASCII characters, codes "
        "33–126) is scoped to tenant + actor + `training.submit.v1` + key over the canonical "
        "`ml-json-v1` request fingerprint. Within the retention window (default 86,400 seconds), "
        "replaying an equivalent request returns the existing job; reusing the key with a "
        "different request returns 409 `IDEMPOTENCY_CONFLICT`. After expiry, the same key may "
        "admit a new job. To explicitly retry a visible terminal job (`SUCCEEDED`, `FAILED`, or "
        "`CANCELLED`), submit a new `Idempotency-Key` with `retry_of_job_id`."
    ),
    responses=management_responses(
        bad_request=(
            "Invalid Idempotency-Key characters (must be 1–128 visible ASCII) or invalid "
            "recipe/canonical training input."
        ),
        forbidden="The authenticated account lacks ml:train.",
        not_found="Referenced dataset version, approved recipe, or retry_of_job_id is not visible.",
        conflict=(
            "IDEMPOTENCY_CONFLICT (key reused with different normalized intent within retention) "
            "or STALE_REVISION (retry_of_job_id is not in a terminal state)."
        ),
        payload_too_large=True,
        validation=(
            "SCHEMA_MISMATCH — invalid schema, unknown fields, missing Idempotency-Key, or "
            "out-of-range values. Raw inputs are never echoed."
        ),
        capacity_exceeded=(
            "CAPACITY_EXCEEDED — tenant non-terminal training backlog is full. Retry with backoff."
        ),
    ),
)
def submit(
    body: Annotated[SubmitRequest, Body(openapi_examples=_SUBMIT_EXAMPLES)],
    request: Request,
    actor: ActorDependency,
    services: ServicesDependency,
    idempotency_key: Annotated[
        str,
        Header(
            min_length=1,
            max_length=128,
            description=(
                "Caller-supplied idempotency key (1–128 visible ASCII characters, 0x21–0x7E). "
                "Scoped to tenant + actor + training.submit.v1 + key; default retention 86,400 s."
            ),
        ),
    ],
) -> TrainingJobResponse:
    intent = body.spec.model_dump()
    if body.retry_of_job_id is not None:
        intent["retry_of_job_id"] = body.retry_of_job_id
    return public_job(
        services.training.submit(actor, idempotency_key, canonical_json(intent)), request
    )


@training_router.get(
    "/jobs/{job_id}",
    operation_id="query_job_api_v1_training_jobs__job_id__get",
    response_model=TrainingJobResponse,
    summary="Get training job status",
    description=(
        "Synchronous read-only status query (safe for bounded retry on transient 503). "
        "Visible to the job owner in the same tenant, or any same-tenant account with "
        "`ml:jobs:read_all`; cross-tenant or invisible jobs return 404.\n\n"
        "`state` reports the authoritative durable lifecycle state (`SUCCEEDED`, `FAILED`, and "
        "`CANCELLED` are terminal; `RETRY_WAIT`, `NEEDS_RECONCILIATION`, and `CANCEL_REQUESTED` "
        "are non-terminal). `phase` is an execution clue. When `model_binding_id` is populated, "
        "inspect registration and evaluations via "
        "`GET /api/v1/model_registry/bindings/{binding_id}`"
        "; registration alone does not imply approval. Related operations: "
        "`GET /api/v1/training/jobs/{job_id}/attempts`, `/spec`, `/metrics`, and "
        "`POST /api/v1/training/jobs/{job_id}/cancel`."
    ),
    responses=management_responses(
        not_found="Job does not exist or is not visible under tenant/owner visibility.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def query_job(
    job_id: Annotated[str, Path(description="Durable training job identifier.")],
    request: Request,
    actor: ActorDependency,
    services: ServicesDependency,
) -> TrainingJobResponse:
    return public_job(services.training.get(actor, job_id), request)


@training_router.get(
    "/jobs/{job_id}/attempts",
    operation_id="query_attempts_api_v1_training_jobs__job_id__attempts_get",
    response_model=list[TrainingAttemptResponse],
    summary="List training job execution attempts",
    description=(
        "Synchronous read-only query (safe for bounded retry on transient 503) using the same "
        "tenant and owner/`ml:jobs:read_all` visibility rules as "
        "`GET /api/v1/training/jobs/{job_id}`.\n\n"
        "Returns attempts ordered by ascending attempt `number` with safe public fields only "
        "(internal lease tokens, execution references, PIDs, and infrastructure addresses are "
        "omitted). `heartbeat_at` is the last SQL-recorded heartbeat timestamp (or null before "
        "start) and does not prove that a physical compute process is currently healthy or running."
    ),
    responses=management_responses(
        not_found="Job does not exist or is not visible under tenant/owner visibility.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def query_attempts(
    job_id: Annotated[str, Path(description="Durable training job identifier.")],
    actor: ActorDependency,
    services: ServicesDependency,
) -> list[TrainingAttemptResponse]:
    return [
        TrainingAttemptResponse.from_domain(a) for a in services.training.attempts(actor, job_id)
    ]


@training_router.post(
    "/jobs/{job_id}/cancel",
    status_code=202,
    operation_id="cancel_api_v1_training_jobs__job_id__cancel_post",
    response_model=TrainingJobResponse,
    summary="Request training job cancellation",
    description=(
        "Requires job visibility (owner or same-tenant `ml:jobs:read_all`) and `ml:cancel`. "
        "Invisible jobs return 404 before permission checks.\n\n"
        "**Asynchronous stop semantics:** If the current attempt has never started (`PENDING`), "
        "the job transitions immediately to terminal `CANCELLED`. If execution has already been "
        "claimed or started, the job transitions to `CANCEL_REQUESTED` and awaits confirmed "
        "physical process termination before entering `CANCELLED`. HTTP 202 indicates the "
        "cancellation request was persisted, not that the compute process has stopped. Terminal "
        "jobs (`SUCCEEDED`, `FAILED`, `CANCELLED`) return 409. Poll `status_url` until terminal."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:cancel.",
        not_found="Job does not exist or is not visible under tenant/owner visibility.",
        conflict="Job is already in a terminal state (SUCCEEDED, FAILED, or CANCELLED).",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def cancel(
    job_id: Annotated[str, Path(description="Durable training job identifier to cancel.")],
    request: Request,
    actor: ActorDependency,
    services: ServicesDependency,
) -> TrainingJobResponse:
    return public_job(services.training.cancel(actor, job_id), request)


@registry_router.get(
    "/models",
    operation_id="list_models_api_v1_model_registry_models_get",
    response_model=list[ModelBindingResponse],
    summary="List registered model bindings",
    description=(
        "Requires `ml:model:read`. Synchronous read-only listing (safe for bounded retry on "
        "transient 503) of all immutable model bindings registered in the authenticated tenant. "
        "Returns only safe public identity fields (internal artifact URIs and storage metadata "
        "are omitted). Registration does not imply evaluation pass, human approval, or "
        "deployment. Prefer `GET /api/v1/model_registry/bindings` for paginated discovery."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:model:read.",
    ),
)
def list_models(
    actor: ActorDependency, services: ServicesDependency
) -> list[ModelBindingResponse]:
    return [public_model(value) for value in services.registry.list(actor)]


def public_model(value: ModelBinding) -> ModelBindingResponse:
    return ModelBindingResponse.from_domain(value)


@registry_router.get(
    "/bindings/{binding_id}",
    operation_id="get_model_api_v1_model_registry_bindings__binding_id__get",
    response_model=ModelBindingResponse,
    summary="Get registered model binding",
    description=(
        "Requires `ml:model:read`. Synchronous read-only lookup (safe for bounded retry on "
        "transient 503) of a single tenant-scoped immutable model binding. Excludes internal "
        "artifact storage paths. Registration alone does not authorize deployment. Next steps: "
        "`GET /api/v1/model_registry/bindings/{binding_id}/evaluation-results`, "
        "`GET /api/v1/model_registry/bindings/{binding_id}/approvals`, `/contract`, and `/lineage`."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:model:read.",
        not_found="Model binding does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def get_model(
    binding_id: Annotated[str, Path(description="Immutable model binding identifier.")],
    actor: ActorDependency,
    services: ServicesDependency,
) -> ModelBindingResponse:
    return public_model(services.registry.get(actor, binding_id))


@registry_router.get(
    "/models/{name}/versions",
    operation_id="versions_api_v1_model_registry_models__name__versions_get",
    response_model=list[ModelBindingResponse],
    summary="List versions of a registered model",
    description=(
        "Requires `ml:model:read`. Synchronous read-only listing (safe for bounded retry on "
        "transient 503) of tenant model bindings whose `registered_name` exactly equals `name`. "
        "Returns an empty list when no visible bindings match. For paginated discovery, use "
        "`GET /api/v1/model_registry/bindings?registered_name=...`."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:model:read.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def versions(
    name: Annotated[str, Path(description="Exact registered model family name.")],
    actor: ActorDependency,
    services: ServicesDependency,
) -> list[ModelBindingResponse]:
    return [
        public_model(value)
        for value in services.registry.list(actor)
        if value.registered_name == name
    ]


@registry_router.get(
    "/bindings/{binding_id}/evaluations",
    operation_id="model_evaluations_api_v1_model_registry_bindings__binding_id__evaluations_get",
    response_model=list[EvaluationResponse],
    summary="List legacy evaluation records for a model binding",
    description=(
        "Requires `ml:model:read`. Synchronous read-only query (safe for bounded retry on "
        "transient 503) returning persisted exact-bundle evaluation records for a tenant binding "
        "in ascending SQL creation order. Preserves `metrics_json` as a serialized JSON string "
        "for backward compatibility; prefer "
        "`GET /api/v1/model_registry/bindings/{binding_id}/evaluation-results` for paginated "
        "responses with parsed, allowlisted metrics. A policy decision of `APPROVED_BY_POLICY` "
        "is required before manual approval, but does not authorize deployment by itself."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:model:read.",
        not_found="Model binding does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def model_evaluations(
    binding_id: Annotated[str, Path(description="Immutable model binding identifier.")],
    actor: ActorDependency,
    services: ServicesDependency,
) -> list[EvaluationResponse]:
    return [
        EvaluationResponse.from_domain(value)
        for value in services.registry.evaluations(actor, binding_id)
    ]


@registry_router.post(
    "/bindings/{binding_id}/approvals",
    status_code=201,
    operation_id="approve_api_v1_model_registry_bindings__binding_id__approvals_post",
    response_model=ApprovalResponse,
    summary="Approve a model binding for a deployment environment",
    description=(
        "Requires `ml:model:approve`. Synchronous write recording an immutable promotion "
        "approval within the authenticated tenant, pinning `model_binding_id`, `evaluation_id`, "
        "`report_digest`, `binding_digest`, target `environment` (`dev`, `staging`, or `prod`), "
        "and `approver_id`.\n\n"
        "**Preconditions:** The referenced evaluation must match `binding_id` and its "
        "`manifest_digest` and have `decision='APPROVED_BY_POLICY'`. Approval authorizes "
        "deployment to the specified environment via `POST /api/v1/deployments`; it does not "
        "start a serving runtime or switch live traffic.\n\n"
        "**Retry limitations:** This operation has no idempotency key; repeating the request "
        "creates an additional approval record with a new `approval_id`. After an ambiguous "
        "failure, inspect `GET /api/v1/model_registry/bindings/{binding_id}/approvals` before "
        "retrying."
    ),
    responses=management_responses(
        bad_request="Unknown or invalid target environment.",
        forbidden="The authenticated account lacks ml:model:approve.",
        not_found="Model binding or evaluation record does not exist in the authenticated tenant.",
        conflict=(
            "Evaluation does not match the model binding/manifest or decision is not "
            "APPROVED_BY_POLICY."
        ),
        payload_too_large=True,
        validation="SCHEMA_MISMATCH — invalid request body or path parameter.",
    ),
)
def approve(
    binding_id: Annotated[str, Path(description="Immutable model binding identifier to approve.")],
    body: Annotated[ApprovalRequest, Body(openapi_examples=_APPROVAL_EXAMPLES)],
    actor: ActorDependency,
    services: ServicesDependency,
) -> ApprovalResponse:
    return ApprovalResponse.from_domain(
        services.registry.approve(actor, binding_id, body.evaluation_id, body.environment)
    )


@registry_router.post(
    "/models/{name}/versions/{version}/approvals",
    status_code=201,
    operation_id="approve_version_api_v1_model_registry_models__name__versions__version__approvals_post",
    response_model=ApprovalResponse,
    summary="Approve a registered model version by name and version",
    description=(
        "Requires both `ml:model:read` (to resolve `(name, version)` within the authenticated "
        "tenant) and `ml:model:approve`. Records an immutable environment approval identical to "
        "`POST /api/v1/model_registry/bindings/{binding_id}/approvals`.\n\n"
        "**Preconditions & retry limitations:** The referenced evaluation must match the resolved "
        "binding and manifest digest with `decision='APPROVED_BY_POLICY'`. This endpoint has no "
        "idempotency key; repeating it creates another approval record. Inspect "
        "`GET /api/v1/model_registry/bindings/{binding_id}/approvals` after ambiguous failures."
    ),
    responses=management_responses(
        bad_request="Unknown or invalid target environment.",
        forbidden="The authenticated account lacks ml:model:read or ml:model:approve.",
        not_found="Model version or evaluation record does not exist in the authenticated tenant.",
        conflict=(
            "Evaluation does not match the model binding/manifest or decision is not "
            "APPROVED_BY_POLICY."
        ),
        payload_too_large=True,
        validation="SCHEMA_MISMATCH — invalid request body or path parameters.",
    ),
)
def approve_version(
    name: Annotated[str, Path(description="Exact registered model family name.")],
    version: Annotated[str, Path(description="Exact registered immutable model version.")],
    body: Annotated[ApprovalRequest, Body(openapi_examples=_APPROVAL_EXAMPLES)],
    actor: ActorDependency,
    services: ServicesDependency,
) -> ApprovalResponse:
    for model in services.registry.list(actor):
        if model.registered_name == name and model.version == version:
            return ApprovalResponse.from_domain(
                services.registry.approve(
                    actor, model.binding_id, body.evaluation_id, body.environment
                )
            )
    raise NotFound("Model version not found")


@deployment_router.post(
    "",
    status_code=202,
    operation_id="deploy_api_v1_deployments_post",
    response_model=DeploymentAcceptedResponse,
    summary="Request an asynchronous model deployment",
    description=(
        "Requires `ml:deploy`. Records a new deployment generation in SQL state `REQUESTED` for "
        "`endpoint_id` within the authenticated tenant.\n\n"
        "**Preconditions:** `model_binding_id` and `approval_id` must exist in the tenant, match "
        "an `APPROVED_BY_POLICY` evaluation and manifest/binding digests, and authorize this "
        "Management service's configured deployment environment. The endpoint must have no "
        "pending rollout or retirement, and rollout capacity must be available.\n\n"
        "**Asynchronous lifecycle & retry limitations:** HTTP 202 indicates durable acceptance "
        "only; the Control role asynchronously prepares, validates readiness, and activates the "
        "SQL route. This operation has no idempotency key and is **not safe for blind replay** "
        "because each accepted call allocates a new generation. After an ambiguous error, inspect "
        "`GET /api/v1/deployments/endpoints/{endpoint_id}/history` before retrying. Monitor with "
        "`GET /api/v1/deployments/{deployment_id}`."
    ),
    responses=management_responses(
        bad_request="Invalid endpoint identifier.",
        forbidden="The authenticated account lacks ml:deploy.",
        not_found="Model binding or approval does not exist in the authenticated tenant.",
        conflict=(
            "Endpoint already has a pending rollout/retirement, or the approval/evaluation/"
            "environment/digest does not authorize this deployment."
        ),
        payload_too_large=True,
        validation="SCHEMA_MISMATCH — invalid request body.",
        capacity_exceeded=(
            "CAPACITY_EXCEEDED — reference CPU profile has no free rollout capacity. "
            "Retry with bounded backoff."
        ),
    ),
)
def deploy(
    body: Annotated[DeploymentRequest, Body(openapi_examples=_DEPLOYMENT_EXAMPLES)],
    actor: ActorDependency,
    services: ServicesDependency,
) -> DeploymentAcceptedResponse:
    value = services.deployments.create(
        actor, body.endpoint_id, body.model_binding_id, body.approval_id
    )
    return DeploymentAcceptedResponse(
        deployment_id=value.deployment_id,
        generation=value.generation,
        state=cast(DeploymentState, value.state),
    )


@deployment_router.get(
    "/{deployment_id}",
    operation_id="get_deployment_api_v1_deployments__deployment_id__get",
    response_model=DeploymentDetailResponse,
    summary="Get deployment generation status",
    description=(
        "Requires `ml:deployment:read` or `ml:deploy`. Synchronous read-only lookup (safe for "
        "bounded retry on transient 503; responds with `Cache-Control: private, no-store`) for a "
        "tenant deployment generation.\n\n"
        "**Lifecycle semantics:** `desired_state` is always the static intent `'ACTIVE'`. "
        "`state` and `observed_state` report the SQL-persisted generation state at read time "
        "(`REQUESTED`, `VALIDATING`, `STARTING`, `WARMING`, `READY`, `ACTIVATING`, `RECONCILING`, "
        "`ACTIVE`, `RETIRING`, `RETIRED`, `FAILED`). An `ACTIVE` SQL record is **not** an "
        "unconditional guarantee of live Serving process readiness; the Prediction Gateway checks "
        "runtime readiness and fixed-version provenance during inference. Inspect current routing "
        "via `GET /api/v1/deployments/endpoints/{endpoint_id}` and roll back via "
        "`POST /api/v1/deployments/{deployment_id}/rollback`."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:deployment:read and ml:deploy.",
        not_found="Deployment does not exist in the authenticated tenant.",
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def get_deployment(
    deployment_id: Annotated[str, Path(description="Deployment generation identifier.")],
    response: Response,
    actor: ActorDependency,
    services: ServicesDependency,
) -> DeploymentDetailResponse:
    value = services.deployments.get(actor, deployment_id)
    response.headers["Cache-Control"] = "private, no-store"
    state = cast(DeploymentState, value.state)
    return DeploymentDetailResponse(
        deployment_id=value.deployment_id,
        endpoint_id=value.endpoint_id,
        generation=value.generation,
        state=state,
        desired_state="ACTIVE",
        observed_state=state,
        model_binding_id=value.model_binding_id,
        approval_id=value.approval_id,
    )


@deployment_router.post(
    "/{deployment_id}/rollback",
    status_code=202,
    operation_id="rollback_api_v1_deployments__deployment_id__rollback_post",
    response_model=DeploymentAcceptedResponse,
    summary="Request an asynchronous deployment rollback",
    description=(
        "Requires `ml:deploy`. Requests an asynchronous rollback by creating a **new** "
        "deployment record with a **new** monotonically increasing `generation` in state "
        "`REQUESTED`, reusing the referenced deployment's `endpoint_id`, `model_binding_id`, "
        "and `approval_id`. Historical deployment generations are never mutated in place.\n\n"
        "**Retry limitations:** This operation has no idempotency key and is **not safe for "
        "blind replay** because each accepted request creates a new generation. After an "
        "ambiguous error, inspect `GET /api/v1/deployments/endpoints/{endpoint_id}/history` "
        "before retrying. Poll `GET /api/v1/deployments/{deployment_id}` on the newly returned "
        "`deployment_id`."
    ),
    responses=management_responses(
        bad_request="Invalid endpoint identifier on target deployment.",
        forbidden="The authenticated account lacks ml:deploy.",
        not_found="Referenced deployment, model binding, or approval not found in tenant.",
        conflict=(
            "Endpoint already has a pending rollout/retirement, or the referenced approval no "
            "longer authorizes deployment in this environment."
        ),
        validation="SCHEMA_MISMATCH — invalid path parameter.",
        capacity_exceeded=(
            "CAPACITY_EXCEEDED — reference CPU profile has no free rollout capacity. "
            "Retry with bounded backoff."
        ),
    ),
)
def rollback(
    deployment_id: Annotated[
        str,
        Path(
            description=(
                "Historical tenant deployment ID whose binding and approval to roll back to."
            )
        ),
    ],
    actor: ActorDependency,
    services: ServicesDependency,
) -> DeploymentAcceptedResponse:
    value = services.deployments.rollback(actor, deployment_id)
    return DeploymentAcceptedResponse(
        deployment_id=value.deployment_id,
        generation=value.generation,
        state=cast(DeploymentState, value.state),
    )


def install_errors(app: FastAPI, *, maximum_body_bytes: int = 65536) -> None:
    from src.api.ml_body_limit import BodyLimitMiddleware

    app.add_middleware(BodyLimitMiddleware, max_bytes=maximum_body_bytes)

    @app.exception_handler(MLError)
    async def domain_error(request: Request, error: MLError) -> JSONResponse:
        return JSONResponse(
            status_code=error.status,
            content={
                "code": error.code,
                "message": str(error),
                "request_id": getattr(request.state, "request_id", str(uuid4())),
                "retryable": error.retryable,
            },
        )

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, _: RequestValidationError) -> JSONResponse:
        # Pydantic errors include raw input; never echo them into public errors/logs.
        return JSONResponse(
            status_code=422,
            content={
                "code": "SCHEMA_MISMATCH",
                "message": "Request does not match the schema",
                "request_id": getattr(request.state, "request_id", str(uuid4())),
                "retryable": False,
            },
        )


def mount_management(app: FastAPI) -> None:
    from src.api.datasets.build_jobs import router as dataset_build_router
    from src.api.datasets.routers import router as dataset_discovery_router
    from src.api.governance_discovery import deployment_router as deployment_discovery_router
    from src.api.governance_discovery import registry_router as registry_discovery_router
    from src.api.training_discovery import router as training_discovery_router

    app.include_router(dataset_discovery_router, prefix="/api/v1/datasets")
    app.include_router(dataset_build_router, prefix="/api/v1/datasets")
    app.include_router(training_router, prefix="/api/v1/training")
    app.include_router(training_discovery_router, prefix="/api/v1/training")
    app.include_router(registry_discovery_router, prefix="/api/v1/model_registry")
    app.include_router(registry_router, prefix="/api/v1/model_registry")
    app.include_router(deployment_discovery_router, prefix="/api/v1/deployments")
    app.include_router(deployment_router, prefix="/api/v1/deployments")
    app.include_router(dataset_router, prefix="/api/v1/datasets")
    install_errors(app)


@dataset_router.get(
    "/versions/{dataset_version_id}",
    operation_id="dataset_version_api_v1_datasets_versions__dataset_version_id__get",
    response_model=DatasetVersionResponse,
    summary="Get legacy dataset version metadata",
    description=(
        "Requires `ml:train` or `ml:dataset:read`. Synchronous read-only lookup (safe for "
        "bounded retry on transient 503) using `<dataset_id>@<version>` path format. Tenant-"
        "private versions shadow identical public fixture versions.\n\n"
        "**Legacy extensible response:** Expands workload-specific top-level metadata from "
        "stored `summary_json` (such as `features`, `feature_schema_version`, `samples`, or EBM "
        "`feature_shape`/`signal_order`/`pad_order`) as additional properties alongside "
        "`dataset_id`, `version`, and `content_digest`. For new frontend integrations, prefer "
        "the typed Dataset Discovery operations: `GET /api/v1/datasets`, "
        "`GET /api/v1/datasets/{dataset_id}/versions/{version}`, and "
        "`GET /api/v1/datasets/{dataset_id}/versions/{version}/lineage`."
    ),
    responses=management_responses(
        forbidden="The authenticated account lacks ml:train and ml:dataset:read.",
        not_found=(
            "dataset_version_id is missing the '@' separator, or the dataset version does not "
            "exist / is invisible to the authenticated tenant."
        ),
        validation="SCHEMA_MISMATCH — invalid path parameter.",
    ),
)
def dataset_version(
    dataset_version_id: Annotated[
        str,
        Path(
            description=(
                "Composite legacy identifier in '<dataset_id>@<version>' format "
                "(for example 'dataset-demo@2026-10-28-v1')."
            )
        ),
    ],
    actor: ActorDependency,
    services: ServicesDependency,
) -> DatasetVersionResponse:
    if "@" not in dataset_version_id:
        raise NotFound("Dataset version not found")
    dataset_id, version = dataset_version_id.rsplit("@", 1)
    value = services.datasets.get(actor, dataset_id, version)
    return DatasetVersionResponse.model_validate(
        {
            "dataset_id": value.dataset_id,
            "version": value.version,
            "content_digest": value.content_digest,
            **json.loads(value.summary_json),
        }
    )
