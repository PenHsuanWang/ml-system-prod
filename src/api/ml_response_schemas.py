"""Typed public response DTOs for Core Management HTTP operations.

Each model documents and preserves the established wire contract without
exposing internal storage paths, lease tokens, or runtime handles.
"""

from typing import Literal, cast

from pydantic import BaseModel, ConfigDict, Field

from src.domain.model_registry.models import Approval, Evaluation, ModelBinding
from src.domain.training.models import Attempt, JobState

DeploymentEnvironment = Literal["dev", "staging", "prod"]
DeploymentState = Literal[
    "REQUESTED",
    "VALIDATING",
    "STARTING",
    "WARMING",
    "READY",
    "ACTIVATING",
    "RECONCILING",
    "ACTIVE",
    "RETIRING",
    "RETIRED",
    "FAILED",
]


class TrainingJobResponse(BaseModel):
    """Public status projection of a durable training job."""

    model_config = ConfigDict(protected_namespaces=())

    job_id: str = Field(description="Durable unique identifier of the training job.")
    state: JobState = Field(
        description=(
            "Authoritative SQL lifecycle state. Terminal states are SUCCEEDED, FAILED, "
            "and CANCELLED. RETRY_WAIT and NEEDS_RECONCILIATION are non-terminal recovery "
            "states; CANCEL_REQUESTED does not prove physical process termination."
        )
    )
    phase: str = Field(
        description=(
            "Execution or reconciliation phase clue (for example PENDING, STARTING, "
            "RUNNING, COMPLETED). Distinct from authoritative lifecycle state."
        )
    )
    revision: int = Field(
        description="Monotonically increasing SQL optimistic-concurrency revision of the job."
    )
    attempt_id: str = Field(description="Identifier of the job's current execution attempt.")
    created_at: float = Field(description="Job admission timestamp in UTC Unix seconds.")
    error_code: str | None = Field(
        description="Sanitized machine-readable failure or reconciliation code, or null."
    )
    model_binding_id: str | None = Field(
        description=(
            "Registered model binding ID created after training registration, or null. "
            "Presence does not imply policy pass or deployment approval."
        )
    )
    retry_of_job_id: str | None = Field(
        description="Origin terminal job ID when submitted as an explicit retry, or null."
    )
    status_url: str = Field(
        description=(
            "Origin-relative URL for polling this job's status, including any configured "
            "ASGI root_path prefix. Follow directly without prepending the prefix again."
        )
    )


class TrainingAttemptResponse(BaseModel):
    """Sanitized public projection of a training execution attempt."""

    attempt_id: str = Field(description="Unique identifier of this execution attempt.")
    number: int = Field(description="One-based sequential attempt number within the job.")
    state: str = Field(description="Persisted attempt lifecycle state.")
    phase: str = Field(description="Last persisted execution phase for this attempt.")
    heartbeat_at: float | None = Field(
        description=(
            "Last SQL-recorded heartbeat timestamp in UTC Unix seconds, or null before "
            "execution begins. A recorded heartbeat does not prove the physical compute "
            "process is currently healthy or running."
        )
    )

    @classmethod
    def from_domain(cls, attempt: Attempt) -> "TrainingAttemptResponse":
        """Project only safe public fields from a domain ``Attempt``."""
        return cls(
            attempt_id=attempt.attempt_id,
            number=attempt.number,
            state=attempt.state,
            phase=attempt.phase,
            heartbeat_at=attempt.heartbeat_at,
        )


class ModelBindingResponse(BaseModel):
    """Public identity projection of a registered fixed model binding."""

    model_config = ConfigDict(protected_namespaces=())

    binding_id: str = Field(description="Durable unique identifier of the model binding.")
    registered_name: str = Field(description="Registered model family name.")
    model_version: str = Field(description="Fixed immutable registered model version.")
    manifest_digest: str = Field(
        description="SHA-256 hex digest of the verified immutable model bundle manifest."
    )

    @classmethod
    def from_domain(cls, binding: ModelBinding) -> "ModelBindingResponse":
        """Project safe public fields without exposing internal artifact references."""
        return cls(
            binding_id=binding.binding_id,
            registered_name=binding.registered_name,
            model_version=binding.version,
            manifest_digest=binding.manifest_digest,
        )


class EvaluationResponse(BaseModel):
    """Legacy exact-bundle evaluation record projection.

    Preserves ``metrics_json`` as a serialized JSON string for wire compatibility.
    Prefer ``GET /api/v1/model_registry/bindings/{binding_id}/evaluation-results``
    for paginated responses with parsed, allowlisted metrics.
    """

    model_config = ConfigDict(protected_namespaces=())

    evaluation_id: str = Field(description="Unique identifier of the persisted evaluation record.")
    model_binding_id: str = Field(description="Evaluated immutable model binding ID.")
    manifest_digest: str = Field(description="Manifest digest verified during evaluation.")
    dataset_digest: str = Field(description="Content digest of the evaluation dataset version.")
    policy_version: str = Field(description="Evaluation policy version applied to the metrics.")
    evaluator_version: str = Field(description="Approved evaluator contract version.")
    decision: str = Field(
        description=(
            "Policy evaluation outcome (for example APPROVED_BY_POLICY). A policy pass "
            "is a prerequisite for human approval, not deployment authorization."
        )
    )
    metrics_json: str = Field(
        description=(
            "Serialized JSON string containing stored evaluation metrics. Preserved as a "
            "string for backward compatibility."
        )
    )
    report_digest: str = Field(
        description="SHA-256 digest of the canonical evaluation report bound to approvals."
    )

    @classmethod
    def from_domain(cls, evaluation: Evaluation) -> "EvaluationResponse":
        """Explicitly map domain ``Evaluation`` attributes to the public wire shape."""
        return cls(
            evaluation_id=evaluation.evaluation_id,
            model_binding_id=evaluation.model_binding_id,
            manifest_digest=evaluation.manifest_digest,
            dataset_digest=evaluation.dataset_digest,
            policy_version=evaluation.policy_version,
            evaluator_version=evaluation.evaluator_version,
            decision=evaluation.decision,
            metrics_json=evaluation.metrics_json,
            report_digest=evaluation.report_digest,
        )


class ApprovalResponse(BaseModel):
    """Immutable human/authorized promotion approval record."""

    model_config = ConfigDict(protected_namespaces=())

    approval_id: str = Field(description="Unique identifier of the recorded approval.")
    tenant_id: str = Field(description="Tenant scope owning the binding and approval.")
    model_binding_id: str = Field(description="Approved immutable model binding ID.")
    evaluation_id: str = Field(description="Pinned APPROVED_BY_POLICY evaluation ID.")
    report_digest: str = Field(description="Pinned digest of the referenced evaluation report.")
    binding_digest: str = Field(description="Pinned digest of the immutable model binding.")
    environment: DeploymentEnvironment = Field(
        description="Target deployment environment authorized by this approval."
    )
    approver_id: str = Field(description="Authenticated actor ID that recorded the approval.")

    @classmethod
    def from_domain(cls, approval: Approval) -> "ApprovalResponse":
        """Explicitly map domain ``Approval`` attributes to the public wire shape."""
        return cls(
            approval_id=approval.approval_id,
            tenant_id=approval.tenant_id,
            model_binding_id=approval.model_binding_id,
            evaluation_id=approval.evaluation_id,
            report_digest=approval.report_digest,
            binding_digest=approval.binding_digest,
            environment=cast(DeploymentEnvironment, approval.environment),
            approver_id=approval.approver_id,
        )


class DeploymentAcceptedResponse(BaseModel):
    """Acceptance response for asynchronous deployment creation or rollback."""

    deployment_id: str = Field(description="Unique identifier of the newly created deployment.")
    generation: int = Field(
        description=(
            "Monotonically increasing endpoint generation number. Rollback always "
            "allocates a new generation rather than mutating a previous generation."
        )
    )
    state: DeploymentState = Field(
        description=(
            "Initial SQL deployment state (REQUESTED). HTTP 202 indicates durable "
            "acceptance, not Serving startup or active traffic routing."
        )
    )


class DeploymentDetailResponse(BaseModel):
    """SQL-observed detail of a deployment generation."""

    model_config = ConfigDict(protected_namespaces=())

    deployment_id: str = Field(description="Unique identifier of this deployment generation.")
    endpoint_id: str = Field(description="Logical serving endpoint identifier.")
    generation: int = Field(description="Monotonically increasing generation number for endpoint.")
    state: DeploymentState = Field(
        description=(
            "Current SQL-persisted deployment lifecycle state at read time. ACTIVE does "
            "not unconditionally guarantee live Serving process readiness."
        )
    )
    desired_state: Literal["ACTIVE"] = Field(
        description=(
            "Static desired-intent marker ('ACTIVE'). Reflects target intent only; "
            "inspect observed_state and endpoint route assignments for actual status."
        )
    )
    observed_state: DeploymentState = Field(
        description=(
            "SQL-observed deployment state at read time (matches state). Does not probe "
            "live Serving readiness."
        )
    )
    model_binding_id: str = Field(description="Fixed model binding ID pinned to this generation.")
    approval_id: str = Field(description="Environment approval ID authorizing this generation.")


class DatasetVersionResponse(BaseModel):
    """Extensible legacy dataset version lookup response.

    Preserves workload-specific top-level fields expanded from stored
    ``summary_json`` via ``extra="allow"``. New frontend integrations should
    prefer ``GET /api/v1/datasets/{dataset_id}/versions/{version}``.
    """

    model_config = ConfigDict(extra="allow")

    dataset_id: str = Field(description="Immutable dataset family identifier.")
    version: str = Field(description="Immutable dataset version identifier.")
    content_digest: str = Field(
        description="SHA-256 hex digest of the immutable dataset content."
    )
