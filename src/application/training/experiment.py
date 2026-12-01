"""Project comparable fit evidence from the resolved specification and completed output."""

import math
import re
from typing import Any

from src.domain.ml import MLError, canonical_json, digest
from src.domain.training.execution import (
    EBM_METRICS,
    MAX_EXPERIMENT_PARAMS,
    MAX_FIT_EPOCHS,
    MAX_PARAM_BYTES,
    MLP_METRICS,
    ExperimentRecord,
    MetricSnapshot,
)
from src.domain.training.workloads import EBM_WORKLOAD, MLP_WORKLOAD, WorkloadContract

COMMON_TRAINING = ("epochs", "batch_size", "learning_rate", "seed")
MLP_OPTIONS = {"optimizer": "adam", "loss": "cross_entropy", "precision": "fp32"}
EBM_TRAINING = (
    "weight_decay",
    "rank_group_size",
    "pair_sample_size",
    "cdf_anchor_weight",
    "cdf_mean_corr_weight",
    "wafer_rank_weight",
    "reconstruction_weight",
    "cdf_anchor_eps",
    "wafer_rank_margin",
    "risk_z",
)
EBM_MODEL = ("channels", "kernel_sizes", "strides", "features_per_pad", "dropout", "seed_size")
ARRAY_FIELDS = frozenset({"hidden_units", "channels", "kernel_sizes", "strides", "seed_size"})


class InvalidExperimentEvidence(MLError):
    code = "EXPERIMENT_EVIDENCE_INVALID"


def _numeric_parameter(field: str, value: Any) -> str:
    if field in ARRAY_FIELDS:
        if not isinstance(value, list) or not 1 <= len(value) <= 4:
            raise InvalidExperimentEvidence("Invalid experiment parameter array")
        if field in {"kernel_sizes", "strides"}:
            if any(not isinstance(pair, list) or len(pair) != 2 for pair in value):
                raise InvalidExperimentEvidence("Invalid experiment parameter array")
            values = [item for pair in value for item in pair]
        else:
            values = value
        if any(type(item) is not int or not 1 <= item <= 128 for item in values):
            raise InvalidExperimentEvidence("Invalid experiment parameter array")
    elif type(value) not in (int, float):
        raise InvalidExperimentEvidence("Invalid numeric experiment parameter")
    try:
        encoded = canonical_json(value)
    except MLError as error:
        raise InvalidExperimentEvidence(str(error)) from None
    # Canonical JSON expands exponents. The float's shortest round-trip text
    # has the same decimal meaning and keeps tiny admitted values bounded.
    if type(value) is float and len(encoded) > MAX_PARAM_BYTES:
        return str(value)
    return encoded


def _verified_history(
    history: tuple[MetricSnapshot, ...], epochs: int, keys: frozenset[str]
) -> tuple[MetricSnapshot, ...]:
    if type(epochs) is not int or not 1 <= epochs <= MAX_FIT_EPOCHS or len(history) != epochs:
        raise InvalidExperimentEvidence("Fit history does not match resolved epoch count")
    for expected_step, item in enumerate(history):
        if (
            type(item.step) is not int
            or item.step != expected_step
            or len(item.values) != len(keys)
            or {key for key, _ in item.values} != keys
            or any(
                type(value) not in (int, float) or not math.isfinite(value)
                for _, value in item.values
            )
        ):
            raise InvalidExperimentEvidence("Invalid completed fit metric history")
    return history


def experiment_record(
    spec: dict[str, Any],
    workload: WorkloadContract,
    attempt_id: str,
    history: tuple[MetricSnapshot, ...],
) -> ExperimentRecord:
    recipe, model, training = spec["recipe"], spec["model"], spec["training"]
    dataset, split = spec["dataset"], spec["split"]
    training_fields: tuple[str, ...]
    model_fields: tuple[str, ...]
    if workload == MLP_WORKLOAD:
        training_fields, model_fields, keys = COMMON_TRAINING, ("hidden_units",), MLP_METRICS
        if any(training.get(key) != value for key, value in MLP_OPTIONS.items()):
            raise InvalidExperimentEvidence("Invalid approved experiment training option")
        params = {f"training.{key}": training[key] for key in MLP_OPTIONS}
    elif workload == EBM_WORKLOAD:
        training_fields, model_fields, keys = COMMON_TRAINING + EBM_TRAINING, EBM_MODEL, EBM_METRICS
        params = {}
    else:
        raise InvalidExperimentEvidence("Experiment tracking requires an approved recipe")

    lineage = {
        "dataset.ref": digest(["experiment-dataset-v1", dataset["tenant_id"], dataset["id"]]),
        "dataset.feature_schema_version": spec["feature_schema_version"],
        "dataset.split_strategy": split["strategy"],
        "dataset.split_id": split["split_id"],
        "recipe.id": recipe["id"],
        "model.architecture": model["architecture"],
        "training.resource_profile": spec["resource_profile_id"],
    }
    if any(
        not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", value)
        for value in lineage.values()
    ):
        raise InvalidExperimentEvidence("Invalid experiment lineage identifier")
    params.update(lineage)
    for section, fields, values in (
        ("training", training_fields, training),
        ("model", model_fields, model["config"]),
    ):
        for field in fields:
            params[f"{section}.{field}"] = _numeric_parameter(field, values.get(field))
    if len(params) > MAX_EXPERIMENT_PARAMS or any(
        len(value.encode("utf-8")) > MAX_PARAM_BYTES for value in params.values()
    ):
        raise InvalidExperimentEvidence("Experiment parameter payload exceeds its limit")

    if not re.fullmatch(
        r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", attempt_id
    ):
        raise InvalidExperimentEvidence("Invalid experiment attempt identity")
    run_name = f"{recipe['id']}-{model['architecture']}-{attempt_id[:8]}"
    if not re.fullmatch(r"[a-z0-9_-]{1,80}", run_name):
        raise InvalidExperimentEvidence("Invalid experiment name")
    return ExperimentRecord(
        run_name,
        tuple(sorted(params.items())),
        _verified_history(history, training["epochs"], keys),
    )
