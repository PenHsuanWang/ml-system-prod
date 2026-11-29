import logging
from time import perf_counter
from uuid import uuid4

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from src.shared_models.context import (
    job_id_context,
)
from src.shared_models.context import (
    request_id_context as request_id_context,
)
from src.utils.logging import JsonFormatter as JsonFormatter
from src.utils.logging import configure_logging as configure_logging
from src.utils.validation import is_valid_request_id

__all__ = ["JsonFormatter", "configure_logging", "RequestContextMiddleware"]

logger = logging.getLogger("src.api.http")


class RequestContextMiddleware:
    """Pure ASGI middleware preserves cancellation and streaming semantics."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        candidate = Headers(scope=scope).get("x-request-id", "")
        request_id = candidate if is_valid_request_id(candidate) else uuid4().hex
        scope.setdefault("state", {})["request_id"] = request_id
        token = request_id_context.set(request_id)
        job_token = job_id_context.set("-")
        started = perf_counter()
        status_code = 500

        async def send_with_context(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                MutableHeaders(scope=message)["X-Request-ID"] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_context)
        finally:
            logger.info(
                "%s %s status=%s elapsed_ms=%.2f",
                scope["method"],
                getattr(scope.get("route"), "path", "unmatched"),
                status_code,
                (perf_counter() - started) * 1000,
                extra={
                    "event": "http.request.completed",
                    "http_method": scope["method"],
                    "http_route": getattr(scope.get("route"), "path", "unmatched"),
                    "http_status": status_code,
                    "elapsed_ms": (perf_counter() - started) * 1000,
                },
            )
            request_id_context.reset(token)
            job_id_context.reset(job_token)
