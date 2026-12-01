"""Public intent is distinct from the fully resolved immutable execution spec."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from src.domain.ml import MLError
from src.domain.training.ebm import EBMTrainingConfig


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False,
                              protected_namespaces=())


class VersionRef(StrictModel):
    id: str = Field(
        min_length=1,
        max_length=128,
        description="Approved resource family identifier.",
    )
    version: str = Field(
        min_length=1,
        max_length=64,
        description="Pinned immutable version identifier.",
    )


class ModelConfig(StrictModel):
    hidden_units: list[Annotated[int, Field(ge=1, le=128)]] = Field(
        default_factory=lambda: [16, 8],
        min_length=1,
        max_length=3,
        description="Hidden layer widths for mlp_v1 (1–3 layers, each 1–128 units).",
    )


class ModelIntent(StrictModel):
    architecture: Literal["mlp_v1"] = Field(
        default="mlp_v1",
        description="Approved MLP model architecture identifier.",
    )
    config: ModelConfig = Field(
        default_factory=ModelConfig,
        description="Architecture-specific layer parameters for mlp_v1.",
    )


class Hyperparameters(StrictModel):
    epochs: int = Field(default=30, ge=1, le=100, description="Training epoch count (1–100).")
    batch_size: int = Field(default=64, ge=1, le=128, description="Mini-batch size (1–128).")
    learning_rate: float = Field(
        default=0.01, gt=0, le=0.1, description="Optimizer learning rate in (0, 0.1]."
    )
    seed: int = Field(
        default=42,
        ge=0,
        le=2147483647,
        description="Deterministic pseudo-random seed (0–2147483647).",
    )
    optimizer: Literal["adam"] = Field(default="adam", description="Approved optimizer name.")
    loss: Literal["cross_entropy"] = Field(
        default="cross_entropy", description="Approved loss function name."
    )
    precision: Literal["fp32"] = Field(
        default="fp32", description="Floating-point training precision."
    )


class TrainingIntent(StrictModel):
    schema_version: Literal["1"] = Field(
        default="1", description="Training intent schema version."
    )
    recipe: VersionRef = Field(
        description="Approved training recipe reference from GET /api/v1/training/recipes."
    )
    dataset: VersionRef = Field(
        description=(
            "Immutable dataset version reference from GET /api/v1/datasets "
            "compatible with the selected recipe."
        )
    )
    model: ModelIntent = Field(
        default_factory=ModelIntent,
        description="Approved model architecture and configuration.",
    )
    training: Hyperparameters = Field(
        default_factory=Hyperparameters,
        description="Bounded training hyperparameters for the recipe.",
    )
    resource_profile_id: Literal["cpu-small-v1"] = Field(
        default="cpu-small-v1",
        description="Approved CPU resource profile from GET /api/v1/training/resource-profiles.",
    )


class EBMRecipeRef(StrictModel):
    id: Literal["ebm_poc_replay_v1"] = Field(
        description="Approved EBM replay training recipe identifier."
    )
    version: Literal["1.0.0"] = Field(
        description="Pinned immutable EBM replay recipe version."
    )


class EBMCNNConfig(StrictModel):
    channels: list[Annotated[int, Field(ge=1, le=128)]] = Field(
        default_factory=lambda: [16, 32],
        min_length=1,
        max_length=4,
        description="Output channel counts per CNN layer (1–4 layers, each 1–128).",
    )
    kernel_sizes: list[list[Annotated[int, Field(ge=1, le=7)]]] = Field(
        default_factory=lambda: [[3, 3], [3, 3]],
        min_length=1,
        max_length=4,
        description="Per-layer 2D kernel [height, width] pairs matching channels length.",
    )
    strides: list[list[Annotated[int, Field(ge=1, le=4)]]] = Field(
        default_factory=lambda: [[1, 1], [1, 1]],
        min_length=1,
        max_length=4,
        description="Per-layer 2D stride [height, width] pairs matching channels length.",
    )
    features_per_pad: int = Field(
        default=4, ge=1, le=64, description="Output feature count per wafer pad (1–64)."
    )
    dropout: float = Field(
        default=0.1, ge=0, lt=1, description="Dropout probability in [0, 1)."
    )
    seed_size: list[Annotated[int, Field(ge=1, le=16)]] = Field(
        default_factory=lambda: [4, 4],
        min_length=2,
        max_length=2,
        description="Two-element [height, width] spatial pooling seed size.",
    )

    @model_validator(mode="after")
    def validate_layers(self) -> "EBMCNNConfig":
        for pairs in (self.kernel_sizes, self.strides):
            if len(pairs) != len(self.channels) or any(len(pair) != 2 for pair in pairs):
                raise ValueError("EBM kernels and strides require one pair per CNN layer")
        return self


class EBMModelIntent(StrictModel):
    architecture: Literal["ebm_cnn_v1"] = Field(
        default="ebm_cnn_v1",
        description="Approved EBM convolutional model architecture identifier.",
    )
    config: EBMCNNConfig = Field(
        default_factory=EBMCNNConfig,
        description="CNN layer and pooling configuration for ebm_cnn_v1.",
    )


class EBMHyperparameters(StrictModel):
    epochs: int = Field(default=1, ge=1, le=1000, description="Training epoch count (1–1000).")
    batch_size: int = Field(default=32, ge=3, le=256, description="Mini-batch size (3–256).")
    seed: int = Field(
        default=43,
        ge=0,
        le=2147483647,
        description="Deterministic pseudo-random seed (0–2147483647).",
    )
    learning_rate: float = Field(
        default=0.001, ge=1e-8, le=0.1, description="Optimizer learning rate in [1e-8, 0.1]."
    )
    weight_decay: float = Field(
        default=0.00001, ge=0, le=1, description="L2 weight decay coefficient in [0, 1]."
    )
    rank_group_size: int = Field(
        default=3, ge=2, le=4, description="Wafer ranking group size (2–4)."
    )
    pair_sample_size: int = Field(
        default=512, ge=1, le=16384, description="Maximum sampled ranking pairs per batch."
    )
    cdf_anchor_weight: float = Field(
        default=1.0, ge=0, le=100, description="Loss weight for CDF anchor objective."
    )
    cdf_mean_corr_weight: float = Field(
        default=1.0, ge=0, le=100, description="Loss weight for lot mean correlation objective."
    )
    wafer_rank_weight: float = Field(
        default=1.0, ge=0, le=100, description="Loss weight for wafer ranking objective."
    )
    reconstruction_weight: float = Field(
        default=1.0, ge=0, le=100, description="Loss weight for reconstruction objective."
    )
    cdf_anchor_eps: float = Field(
        default=0.01, ge=1e-6, le=0.1, description="Numerical stability epsilon for CDF anchoring."
    )
    wafer_rank_margin: float = Field(
        default=0.3, ge=0, le=10, description="Margin parameter for wafer ranking loss."
    )
    risk_z: float = Field(
        default=1.645, ge=0, le=10, description="Normal quantile multiplier for risk scoring."
    )

    @model_validator(mode="after")
    def validate_objective(self) -> "EBMHyperparameters":
        try:
            EBMTrainingConfig.from_dict(self.model_dump())
        except MLError as error:
            raise ValueError(str(error)) from error
        return self


class EBMTrainingIntent(StrictModel):
    schema_version: Literal["1"] = Field(
        default="1", description="Training intent schema version."
    )
    recipe: EBMRecipeRef = Field(
        description="Pinned EBM replay recipe reference from GET /api/v1/training/recipes."
    )
    dataset: VersionRef = Field(
        description="Immutable EBM replay dataset version reference from GET /api/v1/datasets."
    )
    model: EBMModelIntent = Field(
        default_factory=EBMModelIntent,
        description="Approved EBM CNN architecture and layer configuration.",
    )
    training: EBMHyperparameters = Field(
        default_factory=EBMHyperparameters,
        description="Bounded EBM training and multi-objective loss hyperparameters.",
    )
    resource_profile_id: Literal["cpu-ebm-v1"] = Field(
        default="cpu-ebm-v1",
        description="Approved CPU resource profile from GET /api/v1/training/resource-profiles.",
    )


class SubmitRequest(StrictModel):
    spec: TrainingIntent | EBMTrainingIntent = Field(
        description=(
            "Workload training specification for an approved recipe. Use "
            "GET /api/v1/training/recipes/{recipe_id}/versions/{version} to inspect "
            "exact schema constraints and compatible dataset requirements."
        )
    )
    retry_of_job_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=64,
        description=(
            "Optional visible terminal job ID (SUCCEEDED, FAILED, or CANCELLED) that "
            "this submission explicitly retries as a new job with a new Idempotency-Key."
        ),
    )

    @field_validator("spec", mode="before")
    @classmethod
    def select_workload(cls, value: Any) -> Any:
        if isinstance(value, dict) and isinstance(value.get("recipe"), dict):
            if value["recipe"].get("id") == "ebm_poc_replay_v1":
                return EBMTrainingIntent.model_validate(value)
        return value


class ApprovalRequest(StrictModel):
    evaluation_id: str = Field(
        min_length=1,
        max_length=64,
        description=(
            "Persisted evaluation ID with decision='APPROVED_BY_POLICY' matching the "
            "target model binding and manifest digest."
        ),
    )
    environment: Literal["dev", "staging", "prod"] = Field(
        description="Target deployment environment authorized by this approval."
    )


class DeploymentRequest(StrictModel):
    endpoint_id: str = Field(
        pattern=r"^[a-z][a-z0-9-]{0,63}$",
        description="Tenant-scoped logical serving endpoint identifier.",
    )
    model_binding_id: str = Field(
        min_length=1,
        max_length=64,
        description="Immutable registered model binding ID to deploy.",
    )
    approval_id: str = Field(
        min_length=1,
        max_length=64,
        description=(
            "Promotion approval ID authorizing model_binding_id for this Management "
            "service's configured deployment environment."
        ),
    )


class Features(StrictModel):
    sensor_a: float = Field(
        ge=-100, le=100, description="First finite sensor value, in [-100, 100]."
    )
    sensor_b: float = Field(
        ge=-100, le=100, description="Second finite sensor value, in [-100, 100]."
    )


class Instance(StrictModel):
    features: Features = Field(description="Named sensor values for one MLP sample.")


class PredictionRequest(StrictModel):
    schema_version: Literal["1"] = Field(default="1", description="MLP input contract version.")
    endpoint_id: str = Field(pattern=r"^[a-z][a-z0-9-]{0,63}$",
                             description="Deployed logical endpoint assigned to your tenant.")
    instances: list[Instance] = Field(min_length=1, max_length=128,
                                      description="Batch of 1–128 instances in response order.")
