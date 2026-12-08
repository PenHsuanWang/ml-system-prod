"""Allowlisted process-local diagnostic context using Python logging."""

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from types import MappingProxyType
from typing import Any

runtime_log_context: ContextVar[Mapping[str, Any]] = ContextVar(
    "runtime_log_context", default=MappingProxyType({})
)
FIELDS = frozenset(
    {
        "event",
        "attempt_id",
        "outbox_event_id",
        "deployment_id",
        "endpoint_id",
        "generation",
        "route_revision",
        "model_binding_id",
        "dataset_version_id",
        "run_id",
        "phase",
        "dependency",
        "execution_id",
        "runtime_id",
        "training_backend",
        "serving_backend",
        "tracker_backend",
        "image_digest",
        "training_timeout_seconds",
        "catalog_timeout_seconds",
        "max_pending",
        "outcome",
        "elapsed_ms",
        "error_code",
        "failure_stage",
        "dispatch_outcome",
        "helper_exit_code",
        "termination_signal",
        "exception_category",
        "sdk_error_code",
        "failure_reason",
        "code_revision",
        "source_id",
        "snapshot_id",
        "manifest_digest",
        "content_digest",
        "receipt_digest",
        "adapter_type",
        "previous_state",
        "current_state",
        "iterations",
        "processed",
        "failures",
        "uptime_seconds",
        "stop_confirmed",
        "http_method",
        "http_route",
        "http_status",
        "pod_uid",
        "job_id",
    }
)


@contextmanager
def diagnostic_context(*, isolate: bool = False, **fields: Any) -> Iterator[None]:
    inherited = {} if isolate else runtime_log_context.get()
    token = runtime_log_context.set({**inherited, **fields})
    try:
        yield
    finally:
        runtime_log_context.reset(token)
