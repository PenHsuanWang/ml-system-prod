"""Optional explicit OTLP configuration; no exporter connection on module import."""

import logging
import os
import sys

from src.infrastructure.ml_tracing import MLJsonFormatter
from src.utils.logging import configure_logging

_configured = False


def configure_runtime_logging(role: str) -> None:
    configure_logging(
        os.environ.get("ML_LOG_LEVEL", os.environ.get("APP_LOG_LEVEL", "INFO")),
        service_name="ml-" + role,
        role=role,
    )
    for name in ("src", "bootstrap"):
        for handler in logging.getLogger(name).handlers:
            if getattr(handler, "_backend_handler", False):
                handler.setFormatter(MLJsonFormatter(role))
                if isinstance(handler, logging.StreamHandler):
                    handler.setStream(sys.stderr)


def configure_telemetry(role: str) -> None:
    global _configured
    configure_runtime_logging(role)
    if _configured:
        return
    if os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
        from opentelemetry import trace
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        provider = TracerProvider(resource=Resource.create({"service.name": "ml-" + role}))
        provider.add_span_processor(
            BatchSpanProcessor(OTLPSpanExporter(timeout=5), max_queue_size=1024)
        )
        trace.set_tracer_provider(provider)
    _configured = True
