"""Bound SDK calls by supervising a source-specific process over a private socket."""

from __future__ import annotations

import logging
import multiprocessing
import os
import socket
import struct
from collections.abc import Generator
from contextlib import suppress

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    SnapshotInvalid,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.infrastructure.ingestion.adapters.s3.client import chunk_size, remaining, sdk_chunks
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig, Template
from src.infrastructure.ingestion.storage.raw_snapshot_writer import CheckControl

_POLL = 0.05
_JOIN = 0.5
_ERRORS = {
    b"deadline": (AcquisitionDeadline, "S3 acquisition reached its deadline"),
    b"unavailable": (AcquisitionFailed, "S3 object acquisition failed"),
    b"limit": (ExtractionByteLimitExceeded, "S3 object exceeds its approved byte limit"),
    b"empty": (SnapshotInvalid, "S3 object has no JSONL records"),
    b"changed": (SourceChanged, "Approved S3 object revision is unavailable or changed"),
    b"rejected": (SourceRejected, "S3 request, transport or configuration rejected"),
}
_ERROR_CODES: dict[type[Exception], bytes] = {entry[0]: code for code, entry in _ERRORS.items()}


def _send(channel: socket.socket, kind: bytes, payload: bytes = b"") -> None:
    channel.sendall(struct.pack("!I", len(payload) + 1) + kind + payload)


def _acquire(
    channel: socket.socket,
    config: ConnectionConfig,
    template: Template,
    limits: ExtractionLimits,
    deadline: float,
) -> None:
    with channel:
        os.environ.clear()
        logging.disable(logging.CRITICAL)
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)
            os.dup2(sink.fileno(), 2)
        try:
            for chunk in sdk_chunks(config, template, limits, deadline):
                _send(channel, b"B", chunk)
            _send(channel, b"D")
        except Exception as error:
            # SDK errors can contain request details. Only send a fixed code.
            with suppress(OSError):
                _send(channel, b"E", _ERROR_CODES.get(type(error), b"unavailable"))


def _read_exact(channel: socket.socket, size: int, control: CheckControl, deadline: float) -> bytes:
    data = bytearray()
    while len(data) < size:
        control.check()
        channel.settimeout(min(_POLL, remaining(deadline)))
        try:
            piece = channel.recv(size - len(data))
        except TimeoutError:
            continue
        except OSError:
            raise AcquisitionFailed("S3 worker connection failed") from None
        if not piece:
            raise AcquisitionFailed("S3 worker exited before completing acquisition")
        data.extend(piece)
    return bytes(data)


class S3ObjectClient:
    def stream(
        self,
        config: ConnectionConfig,
        template: Template,
        limits: ExtractionLimits,
        control: CheckControl,
        deadline: float,
    ) -> Generator[bytes, None, None]:
        control.check()
        parent, child = socket.socketpair()
        with parent, child:
            process = multiprocessing.get_context("spawn").Process(
                target=_acquire,
                args=(child, config, template, limits, deadline),
                daemon=True,
            )
            try:
                process.start()
            except (OSError, RuntimeError):
                process.close()
                raise AcquisitionFailed("S3 worker could not start") from None
            child.close()
            completed = False
            max_data_size = chunk_size(limits)
            max_frame_size = 1 + max(max_data_size, max(map(len, _ERRORS)))
            try:
                while True:
                    header = _read_exact(parent, 4, control, deadline)
                    size = int.from_bytes(header, "big")
                    if not 1 <= size <= max_frame_size:
                        raise AcquisitionFailed("S3 worker returned an invalid frame")
                    frame = _read_exact(parent, size, control, deadline)
                    kind, payload = frame[:1], frame[1:]
                    control.check()
                    if kind == b"B" and 0 < len(payload) <= max_data_size:
                        yield payload
                    elif kind == b"D" and not payload:
                        while process.is_alive():
                            control.check()
                            process.join(min(_POLL, remaining(deadline)))
                        control.check()
                        if process.exitcode != 0:
                            raise AcquisitionFailed("S3 worker did not exit cleanly")
                        completed = True
                        return
                    elif kind == b"E" and payload in _ERRORS:
                        error, message = _ERRORS[payload]
                        raise error(message)
                    else:
                        raise AcquisitionFailed("S3 worker returned an invalid frame")
            finally:
                if not completed and process.is_alive():
                    with suppress(ProcessLookupError):
                        process.kill()
                    process.join(_JOIN)
                if not process.is_alive():
                    process.close()
