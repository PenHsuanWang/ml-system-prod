"""Shared application log formatting and owned handler initialization."""

import json
import logging
import sys
from collections import OrderedDict
from threading import Lock
from time import monotonic

from src.shared_models.context import job_id_context, request_id_context
from src.shared_models.runtime_logging import FIELDS, runtime_log_context
from src.utils.time_helpers import utc_now_iso


class JsonFormatter(logging.Formatter):
    def __init__(
        self,
        *,
        service_name: str = "backend",
        environment: str = "development",
        role: str = "api",
    ) -> None:
        super().__init__()
        self._service_name = service_name
        self._environment = environment
        self._role = role

    def format(self, record: logging.LogRecord) -> str:
        data = {
            "timestamp": utc_now_iso(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "service": self._service_name,
            "environment": self._environment,
            "role": self._role,
            "request_id": request_id_context.get(),
            "job_id": job_id_context.get(),
            "process_id": record.process,
        }
        data["event"] = getattr(record, "event", "application.message")
        fields = {
            **runtime_log_context.get(),
            **{key: value for key, value in record.__dict__.items() if key in FIELDS},
        }
        for key, value in fields.items():
            if (
                key in FIELDS
                and isinstance(value, (str, int, float, bool))
                and len(str(value)) <= 256
            ):
                data[key] = value
        if record.exc_info and record.exc_info[0] is not None:
            # Exception messages and source lines can contain connection secrets
            # or task input. Emit only the type in the default application log.
            data["exception_type"] = record.exc_info[0].__name__
        return json.dumps(data, ensure_ascii=False)


class RepeatedFailureFilter(logging.Filter):
    """Keep the first diagnostic and bound repeated failures for the same operation."""

    def __init__(self) -> None:
        super().__init__()
        self.seen: OrderedDict[tuple[object, ...], float] = OrderedDict()
        self.lock = Lock()

    def filter(self, record: logging.LogRecord) -> bool:
        event = getattr(record, "event", "")
        if record.levelno < logging.WARNING or not event:
            return True
        fields = runtime_log_context.get()
        key = (
            event,
            record.name,
            request_id_context.get(),
            getattr(record, "job_id", fields.get("job_id", job_id_context.get())),
            getattr(record, "deployment_id", fields.get("deployment_id")),
            getattr(record, "phase", fields.get("phase")),
            getattr(record, "attempt_id", fields.get("attempt_id")),
            getattr(record, "error_code", fields.get("error_code")),
        )
        now = monotonic()
        with self.lock:
            previous = self.seen.get(key)
            if previous is not None and now - previous < 30:
                return False
            self.seen[key] = now
            self.seen.move_to_end(key)
            if len(self.seen) > 1024:
                self.seen.popitem(last=False)
        return True


def configure_logging(
    level: str,
    *,
    service_name: str = "backend",
    environment: str = "development",
    role: str = "api",
) -> None:
    # Own application roots, leaving Uvicorn/Taskiq host loggers unchanged.
    for name in ("src", "bootstrap"):
        application_logger = logging.getLogger(name)
        owned = [
            handler
            for handler in application_logger.handlers
            if getattr(handler, "_backend_handler", False)
        ]
        if not owned:
            handler = logging.StreamHandler(sys.stdout)
            handler._backend_handler = True  # type: ignore[attr-defined]
            handler.addFilter(RepeatedFailureFilter())
            application_logger.addHandler(handler)
            owned.append(handler)
        for owned_handler in owned:
            owned_handler.setFormatter(
                JsonFormatter(service_name=service_name, environment=environment, role=role)
            )
        application_logger.setLevel(level.upper())
        application_logger.propagate = False
