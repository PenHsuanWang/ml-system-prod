"""Convert approved native scalar observations into canonical EBM records."""

from __future__ import annotations

import hashlib
import math
import re
from collections.abc import Callable, Mapping
from dataclasses import asdict
from datetime import datetime
from decimal import Decimal
from itertools import pairwise
from typing import TYPE_CHECKING, Any

from src.domain.datasets.ebm import EBM_PAD_ORDER, EBM_SIGNAL_ORDER, EBMDatasetMetadata
from src.domain.datasets.ebm_builder import (
    EBM_RAW_INPUT_SCHEMA,
    EBMBuildInputLimitExceeded,
    EBMBuildInputRejected,
    EBMDatasetBuilderConfig,
    EBMRawSnapshotSet,
    FDCObservation,
    FDCTraceRecord,
    WaferTargetRecord,
    ebm_identifier,
    ebm_segment,
    parse_utc_timestamp,
    utc_text,
)
from src.domain.datasets.ebm_native import (
    EBM_NATIVE_INPUT_SCHEMA,
    FEATURE_SAMPLE_BYTES,
    NATIVE_CANONICAL_BYTES,
    NATIVE_FEATURE_BYTES,
    NATIVE_LOTS,
    NATIVE_ROWS,
    NATIVE_TRACE_OBSERVATIONS,
    NATIVE_TRACES,
    NATIVE_WAFERS,
    QUALITY_POLICY,
    TRANSFORMATION_ID,
    TRANSFORMATION_VERSION,
    CanonicalTransformation,
)
from src.domain.ml import MLError, canonical_json
from src.plugins.features.ebm_dataset_builder_v1 import EBMDatasetBuilderV1

if TYPE_CHECKING:
    import numpy as np
    from numpy.typing import NDArray

_COMMON = {"lot_id", "recipe_id", "segment_id"}
_FDC = _COMMON | {"signal", "pad", "observed_at", "value"}
_WAFER = _COMMON | {"sample_id", "wafer_id", "event_time", "available_at", "cdf_target"}
_PAD_COUNTS = tuple(f"pad_count_{index}" for index in range(1, len(EBM_PAD_ORDER) + 1))
_DECIMAL = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]{1,38})?")
_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)
_FLOAT32_MAX = 3.4028234663852886e38

TraceKey = tuple[str, str, int, str, str]
CanonicalRecord = FDCTraceRecord | WaferTargetRecord


def _bounded(dimension: str, count: int, limit: int) -> None:
    if count > limit:
        raise EBMBuildInputLimitExceeded(((dimension, count, limit),))


def _number(value: Any, minimum: float, maximum: float) -> float:
    if isinstance(value, str) and len(value) <= 77 and _DECIMAL.fullmatch(value):
        number: Decimal | int | float = Decimal(value)
    elif type(value) in (int, float):
        number = value
    else:
        raise EBMBuildInputRejected("INVALID_NUMERIC_VALUE", "Invalid native numeric encoding")
    # Test the source value before binary rounding. This also excludes infinities
    # and NaN in decoded JSON numbers before the float64 conversion.
    if not minimum <= number <= maximum:
        raise EBMBuildInputRejected("INVALID_NUMERIC_VALUE", "Native value is outside its bounds")
    result = float(number)
    if not math.isfinite(result):
        raise EBMBuildInputRejected("INVALID_NUMERIC_VALUE", "Native value is non-finite")
    return result


def _timestamp(value: Any) -> datetime:
    if not isinstance(value, str) or not _TIMESTAMP.fullmatch(value) or value.endswith("-00:00"):
        raise EBMBuildInputRejected("INVALID_TIMESTAMP", "Invalid native timestamp representation")
    try:
        return parse_utc_timestamp(value, "timestamp")
    except (MLError, OverflowError):
        raise EBMBuildInputRejected("INVALID_TIMESTAMP", "Invalid native UTC timestamp") from None


def _trace_key(row: Mapping[str, Any]) -> TraceKey:
    if set(row) != _FDC or row["signal"] not in EBM_SIGNAL_ORDER or row["pad"] not in EBM_PAD_ORDER:
        raise EBMBuildInputRejected("NATIVE_SCHEMA_MISMATCH", "Invalid native FDC row")
    try:
        return (
            ebm_identifier(row["lot_id"], "lot_id"),
            ebm_identifier(row["recipe_id"], "recipe_id"),
            ebm_segment(row["segment_id"]),
            row["signal"],
            row["pad"],
        )
    except MLError:
        raise EBMBuildInputRejected(
            "NATIVE_SCHEMA_MISMATCH", "Invalid native FDC identity"
        ) from None


def _target(row: Mapping[str, Any]) -> WaferTargetRecord:
    fields = set(row)
    if not (_WAFER <= fields and fields - _WAFER in (set(), set(_PAD_COUNTS))):
        raise EBMBuildInputRejected("NATIVE_SCHEMA_MISMATCH", "Invalid native wafer row")
    canonical = {
        **{key: row[key] for key in _WAFER},
        "schema_version": EBM_RAW_INPUT_SCHEMA,
        "record_type": "wafer_target",
        "event_time": utc_text(_timestamp(row["event_time"])),
        "available_at": (
            None if row["available_at"] is None else utc_text(_timestamp(row["available_at"]))
        ),
        "cdf_target": _number(row["cdf_target"], 0, 1),
    }
    if fields != _WAFER:
        counts = tuple(row[key] for key in _PAD_COUNTS)
        if any(value is not None for value in counts):
            canonical["pad_counts"] = [_number(value, 0, _FLOAT32_MAX) for value in counts]
    try:
        return WaferTargetRecord.parse(canonical)
    except MLError:
        raise EBMBuildInputRejected(
            "NATIVE_SCHEMA_MISMATCH", "Invalid native wafer target"
        ) from None


def _trace_document(trace: FDCTraceRecord) -> dict[str, Any]:
    return {
        "schema_version": EBM_RAW_INPUT_SCHEMA,
        "record_type": "fdc_trace",
        "lot_id": trace.lot_id,
        "recipe_id": trace.recipe_id,
        "segment_id": trace.segment_id,
        "signal": trace.signal,
        "pad": trace.pad,
        "observations": [
            {"timestamp": utc_text(point.timestamp), "value": point.value}
            for point in trace.observations
        ],
    }


def canonicalize(
    snapshots: EBMRawSnapshotSet,
    config: EBMDatasetBuilderConfig,
    checkpoint: Callable[[], None],
) -> tuple[list[CanonicalRecord], CanonicalTransformation]:
    groups: dict[TraceKey, list[FDCObservation]] = {}
    targets: list[WaferTargetRecord] = []
    fdc_rows = wafer_rows = 0
    for resolved in snapshots.snapshots:
        checkpoint()
        for row in resolved.records:
            rows = fdc_rows + wafer_rows
            if rows % 256 == 0:
                checkpoint()
            _bounded("rows", rows + 1, NATIVE_ROWS)
            if resolved.reference.role == "fdc":
                fdc_rows += 1
                key = _trace_key(row)
                if key not in groups:
                    _bounded("trace_groups", len(groups) + 1, NATIVE_TRACES)
                    groups[key] = []
                observations = groups[key]
                _bounded("trace_observations", len(observations) + 1, NATIVE_TRACE_OBSERVATIONS)
                observations.append(
                    FDCObservation(
                        _timestamp(row["observed_at"]),
                        _number(row["value"], -_FLOAT32_MAX, _FLOAT32_MAX),
                    )
                )
            else:
                wafer_rows += 1
                _bounded("wafer_rows", wafer_rows, NATIVE_WAFERS)
                target = _target(row)
                if (target.sample.recipe_id, target.sample.segment_id) == (
                    config.recipe_id,
                    config.segment_id,
                ):
                    targets.append(target)
    _bounded("feature_bytes", len(targets) * FEATURE_SAMPLE_BYTES, NATIVE_FEATURE_BYTES)

    checksum = hashlib.sha256()
    canonical_bytes = 0

    def include(document: Any) -> None:
        nonlocal canonical_bytes
        data = (canonical_json(document) + "\n").encode("utf-8")
        canonical_bytes += len(data)
        _bounded("canonical_bytes", canonical_bytes, NATIVE_CANONICAL_BYTES)
        checksum.update(data)

    include(
        [
            TRANSFORMATION_ID,
            TRANSFORMATION_VERSION,
            EBM_NATIVE_INPUT_SCHEMA,
            EBM_RAW_INPUT_SCHEMA,
            QUALITY_POLICY,
            config.recipe_id,
            config.segment_id,
        ]
    )
    lots: set[str] = set()
    selected_observations = 0
    records: list[CanonicalRecord] = []
    for key in sorted(groups):
        checkpoint()
        observations = groups.pop(key)
        observations.sort(key=lambda point: point.timestamp)
        if len(observations) < 2:
            raise EBMBuildInputRejected("NATIVE_SCHEMA_MISMATCH", "Native trace is too short")
        if any(a.timestamp == b.timestamp for a, b in pairwise(observations)):
            raise EBMBuildInputRejected("DUPLICATE_OBSERVATION", "Duplicate normalized observation")
        if key[1:3] != (config.recipe_id, config.segment_id):
            continue
        lots.add(key[0])
        _bounded("selected_lots", len(lots), NATIVE_LOTS)
        selected_observations += len(observations)
        trace = FDCTraceRecord(*key, tuple(observations))
        include(_trace_document(trace))
        records.append(trace)

    trace_count = len(records)
    for target in sorted(
        targets,
        key=lambda value: (
            value.sample.lot_id,
            value.sample.wafer_id,
            value.sample.sample_id,
        ),
    ):
        record = asdict(target.sample)
        if target.sample.pad_counts is None:
            del record["pad_counts"]
        include({"schema_version": EBM_RAW_INPUT_SCHEMA, "record_type": "wafer_target", **record})
        records.append(target)

    return records, CanonicalTransformation(
        checksum.hexdigest(),
        fdc_rows,
        wafer_rows,
        selected_observations,
        trace_count,
        len(lots),
        len(targets),
    )


class EBMNativeDatasetBuilder:
    def build(
        self,
        snapshot_set: EBMRawSnapshotSet,
        config: EBMDatasetBuilderConfig,
        *,
        checkpoint: Callable[[], None],
    ) -> tuple[EBMDatasetMetadata, NDArray[np.float32], CanonicalTransformation]:
        records, evidence = canonicalize(snapshot_set, config, checkpoint)
        metadata, array = EBMDatasetBuilderV1().build_canonical(
            records,
            config,
            checkpoint=checkpoint,
        )
        return metadata, array, evidence
