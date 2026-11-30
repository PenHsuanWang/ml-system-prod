"""Bounded summaries advance only after the processing loop returns."""

import logging
import math
import os
from collections.abc import Iterator
from contextlib import contextmanager
from time import monotonic

logger = logging.getLogger(__name__)


class LoopHealth:
    def __init__(self, role: str) -> None:
        self.role = role
        self.started = self.last = monotonic()
        self.iterations = self.processed = self.failures = 0
        self.interval = float(os.environ.get("ML_LOG_HEALTH_INTERVAL_SECONDS", "60"))
        if not math.isfinite(self.interval) or self.interval < 1:
            raise ValueError("Log health interval must be finite and at least one second")

    def completed(self, processed: int = 0, *, failed: bool = False, report: bool = False) -> None:
        self.iterations += 1
        self.processed += processed
        self.failures += int(failed)
        now = monotonic()
        if report or now - self.last >= self.interval:
            logger.info(
                "Runtime loop progress",
                extra={
                    "event": self.role + ".health.summary",
                    "iterations": self.iterations,
                    "processed": self.processed,
                    "failures": self.failures,
                    "uptime_seconds": now - self.started,
                },
            )
            self.last = now
            self.iterations = self.processed = self.failures = 0


@contextmanager
def runtime_lifecycle(role: str) -> Iterator[LoopHealth]:
    health = LoopHealth(role)
    logger.info("Runtime started", extra={"event": role + ".started"})
    try:
        yield health
    except Exception:
        logger.error("Runtime failed", exc_info=True, extra={"event": role + ".failed"})
        raise
    else:
        logger.info(
            "Runtime operation returned",
            extra={
                "event": role + ".completed",
                "elapsed_ms": (monotonic() - health.started) * 1000,
            },
        )
    finally:
        logger.info("Runtime stopped", extra={"event": role + ".stopped"})
