"""Fixed input profile and receipt evidence for the native EBM builder."""

from dataclasses import asdict, dataclass
from math import prod
from typing import Any, Final

from src.domain.datasets.ebm import EBM_FEATURE_SHAPE, EBM_PAD_ORDER, EBM_SIGNAL_ORDER
from src.domain.datasets.ebm_builder import EBM_RAW_INPUT_SCHEMA

EBM_NATIVE_BUILDER_VERSION: Final = "2.0.0"
EBM_NATIVE_INPUT_SCHEMA: Final = "ebm-native-row-v1"
EBM_NATIVE_RECEIPT: Final = "ebm-dataset-build-receipt-v2"
TRANSFORMATION_ID: Final = "ebm-canonical-transform"
TRANSFORMATION_VERSION: Final = "1.0.0"
QUALITY_POLICY: Final = "ebm-native-strict-v1"

NATIVE_ROWS: Final = 50_000
NATIVE_LINE_BYTES: Final = 4096
NATIVE_LOTS: Final = 10
TRACES_PER_LOT: Final = len(EBM_SIGNAL_ORDER) * len(EBM_PAD_ORDER)
NATIVE_TRACES: Final = NATIVE_LOTS * TRACES_PER_LOT
NATIVE_TRACE_OBSERVATIONS: Final = 1024
NATIVE_WAFERS: Final = 512
FEATURE_SAMPLE_BYTES: Final = prod(EBM_FEATURE_SHAPE) * 4
NATIVE_FEATURE_BYTES: Final = NATIVE_WAFERS * FEATURE_SAMPLE_BYTES
NATIVE_CANONICAL_BYTES: Final = 8 * 1024 * 1024
NATIVE_BUILD_SECONDS: Final = 120


@dataclass(frozen=True)
class CanonicalTransformation:
    canonical_content_digest: str
    native_fdc_rows: int
    native_wafer_rows: int
    selected_observations: int
    canonical_traces: int
    selected_lots: int
    selected_wafers: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": TRANSFORMATION_ID,
            "version": TRANSFORMATION_VERSION,
            "input_contract": EBM_NATIVE_INPUT_SCHEMA,
            "canonical_contract": EBM_RAW_INPUT_SCHEMA,
            "quality_policy": QUALITY_POLICY,
            **asdict(self),
        }
