from dataclasses import dataclass

MLP_METRICS = frozenset({"loss", "validation_accuracy"})
EBM_METRICS = frozenset(
    {"loss", "cdf_anchor_loss", "lot_mean_corr_loss", "wafer_rank_loss", "reconstruction_loss"}
)
MAX_EXPERIMENT_PARAMS = 32
MAX_PARAM_BYTES = 256
MAX_FIT_EPOCHS = 1000


@dataclass(frozen=True)
class ExecutionHandle:
    execution_id: str
    directory: str
    identity_json: str


@dataclass(frozen=True)
class ExecutionObservation:
    state: str
    exit_code: int | None = None
    reason: str | None = None


@dataclass(frozen=True)
class MetricSnapshot:
    step: int
    values: tuple[tuple[str, float], ...]


@dataclass(frozen=True)
class ExperimentRecord:
    run_name: str
    params: tuple[tuple[str, str], ...]
    history: tuple[MetricSnapshot, ...]


@dataclass(frozen=True)
class TrainingOutput:
    bundle_ref: str
    manifest_digest: str
    metrics: tuple[MetricSnapshot, ...]
    dataset_digest: str
