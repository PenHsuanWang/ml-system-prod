"""Supervise a fixed set of reconciliation loops within the Control process."""

import logging
import signal
import threading
from collections.abc import Callable
from queue import SimpleQueue
from time import monotonic

from bootstrap.runtime_logging import runtime_lifecycle
from src.domain.ml import Unavailable

logger = logging.getLogger(__name__)


def run_lanes(
    operations: dict[str, Callable[[], tuple[int, bool]]],
    stop: threading.Event,
    *,
    once: bool,
) -> None:
    fatal: SimpleQueue[BaseException] = SimpleQueue()
    in_flight: dict[str, float] = {}
    observed = threading.Lock()

    def run(lane: str) -> None:
        try:
            with runtime_lifecycle(f"control.{lane}") as health:
                next_warning = 0.0
                while not stop.is_set():
                    started = monotonic()
                    with observed:
                        in_flight[lane] = started
                    try:
                        processed, failed = operations[lane]()
                    except Unavailable as error:
                        if started >= next_warning:
                            logger.warning(
                                "Control lane dependency unavailable",
                                extra={
                                    "event": "control.lane.dependency_unavailable",
                                    "phase": lane,
                                    "error_code": error.code,
                                },
                            )
                            next_warning = started + health.interval
                        processed, failed = 0, True
                    finally:
                        with observed:
                            del in_flight[lane]
                    health.completed(processed, failed=failed, report=once)
                    if once or stop.wait(1):
                        return
        except BaseException as error:
            # Propagate the fatal failure to the owning process after managed work drains.
            fatal.put(error)
            stop.set()

    previous = {}
    if threading.current_thread() is threading.main_thread():
        for signum in (signal.SIGTERM, signal.SIGINT):
            previous[signum] = signal.signal(signum, lambda *_: stop.set())
    workers = [
        threading.Thread(target=run, name=f"ml-control-{lane}", args=(lane,)) for lane in operations
    ]
    started_workers = []
    try:
        for worker in workers:
            worker.start()
            started_workers.append(worker)
        interval = 5.0
        next_report = monotonic() + interval
        while not stop.wait(0.2):
            if not any(worker.is_alive() for worker in workers):
                break
            now = monotonic()
            if now >= next_report:
                with observed:
                    stalled = tuple(in_flight.items())
                for lane, started in stalled:
                    if now - started >= interval:
                        logger.info(
                            "Control lane operation remains active",
                            extra={
                                "event": "control.lane.in_flight",
                                "phase": lane,
                                "outcome": "IN_FLIGHT",
                                "elapsed_ms": (now - started) * 1000,
                                "processed": 0,
                            },
                        )
                next_report = now + interval
    finally:
        stop.set()
        for worker in started_workers:
            worker.join()
        for signum, handler in previous.items():
            signal.signal(signum, handler)
    if not fatal.empty():
        raise fatal.get()
