"""Time, capacity and response isolation for native metadata SDK calls."""

import json
import logging
import math
import multiprocessing
import os
import socket
import stat
import time
from collections.abc import Callable
from contextlib import suppress
from multiprocessing.process import BaseProcess
from pathlib import Path
from threading import BoundedSemaphore
from typing import Any

from src.domain.catalog.models import DiscoveryFailed, DiscoveryTimeout
from src.domain.ml import CapacityExceeded
from src.infrastructure.ingestion.storage.raw_snapshot_writer import relative_file_fd

logger = logging.getLogger(__name__)
MAX_RESPONSE_BYTES = 256 * 1024


def remaining(deadline: float) -> float:
    timeout = deadline - time.monotonic()
    if timeout <= 0:
        raise DiscoveryTimeout("Metadata request exceeded its deadline")
    return timeout


def read_credential(path: Path) -> str:
    with relative_file_fd(path.parent, path.name) as fd:
        info = os.fstat(fd)
        if (
            info.st_uid != os.geteuid()
            or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) & 0o077
            or not 0 < info.st_size <= 16384
        ):
            raise DiscoveryFailed("Discovery credential file is invalid")
        with os.fdopen(os.dup(fd), "rb") as stream:
            raw = stream.read(16385)
    if len(raw) != info.st_size:
        raise DiscoveryFailed("Discovery credential file is invalid")
    value = raw.decode("utf-8").removesuffix("\n").removesuffix("\r")
    if not value or any(ord(char) < 33 or ord(char) == 127 for char in value):
        raise DiscoveryFailed("Discovery credential file is invalid")
    return value


def _child(
    sock: socket.socket,
    fetch: Callable[[float], dict[str, Any]],
    deadline: float,
) -> None:
    with sock:
        os.environ.clear()
        logging.disable(logging.CRITICAL)
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)
            os.dup2(sink.fileno(), 2)
        try:
            value = json.dumps(fetch(deadline), allow_nan=False).encode()
            if len(value) > MAX_RESPONSE_BYTES:
                raise DiscoveryFailed("Metadata response is too large")
            remaining(deadline)
        except DiscoveryTimeout:
            value = b"T"
        except Exception:
            value = b"E"
        with suppress(OSError):
            sock.sendall(value)


def _stop_worker(process: BaseProcess) -> bool:
    with suppress(OSError, ValueError, RuntimeError):
        process.join(timeout=0.05)
    for _ in range(2):
        try:
            if not process.is_alive():
                return True
            with suppress(ProcessLookupError):
                process.kill()
            process.join(timeout=0.5)
        except (OSError, ValueError, RuntimeError):
            # A cleanup error does not establish whether the worker exited.
            continue
    try:
        return not process.is_alive()
    except (OSError, ValueError, RuntimeError):
        return False


class NativeRuntime:
    def __init__(self, *, timeout: float = 30, capacity: int = 2) -> None:
        if (
            not math.isfinite(timeout)
            or not 0 < timeout <= 120
            or type(capacity) is not int
            or not 1 <= capacity <= 8
        ):
            raise ValueError("Invalid native discovery budget")
        self.timeout = timeout
        self._slots = BoundedSemaphore(capacity)

    def run(
        self,
        fetch: Callable[[float], dict[str, Any]],
        cancelled: Callable[[], bool],
    ) -> dict[str, Any]:
        deadline = time.monotonic() + self.timeout
        if cancelled():
            raise DiscoveryFailed("Metadata request was cancelled")
        if not self._slots.acquire(blocking=False):
            raise CapacityExceeded("Discovery capacity is occupied")
        stopped = True
        try:
            parent, child = socket.socketpair()
            with parent, child:
                ctx = multiprocessing.get_context("spawn")
                process = ctx.Process(target=_child, args=(child, fetch, deadline), daemon=True)
                try:
                    process.start()
                except (RuntimeError, OSError):
                    process.close()
                    raise DiscoveryFailed("Metadata worker did not start") from None
                # After spawn the slot stays owned until physical exit is confirmed,
                # even if joining or inspecting the child raises during cleanup.
                stopped = False
                try:
                    child.close()
                    value = bytearray()
                    while True:
                        if cancelled():
                            raise DiscoveryFailed("Metadata request was cancelled")
                        parent.settimeout(min(0.05, remaining(deadline)))
                        try:
                            part = parent.recv(min(65536, MAX_RESPONSE_BYTES + 1 - len(value)))
                        except TimeoutError:
                            continue
                        if not part:
                            break
                        value.extend(part)
                        if len(value) > MAX_RESPONSE_BYTES:
                            raise DiscoveryFailed("Metadata response is too large")
                    remaining(deadline)
                    if value == b"T":
                        raise DiscoveryTimeout("Metadata request exceeded its deadline")
                    decoded = json.loads(value)
                    if not isinstance(decoded, dict):
                        raise ValueError
                    return decoded
                finally:
                    stopped = _stop_worker(process)
                    if stopped:
                        process.close()
                    else:
                        logger.error(
                            "Native discovery worker exit unconfirmed; capacity slot retained",
                            extra={"event": "catalog.native.cleanup_incomplete"},
                        )
                        raise DiscoveryFailed("Metadata worker cleanup is incomplete") from None
        except (ValueError, OSError, RecursionError):
            raise DiscoveryFailed("Metadata request failed") from None
        finally:
            if stopped:
                self._slots.release()
