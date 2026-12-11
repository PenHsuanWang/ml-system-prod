"""Oracle Thin SDK calls in a disposable process with cancellable byte streaming."""

from __future__ import annotations

import logging
import math
import multiprocessing
import os
import socket
import ssl
import stat
import sys
import time
from collections.abc import Callable, Generator, Iterator
from contextlib import suppress
from multiprocessing.process import BaseProcess
from pathlib import Path
from typing import TYPE_CHECKING

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    ExtractionLimitExceeded,
    ExtractionRecordLimitExceeded,
    IngestionError,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.infrastructure.ingestion.adapters.oracle.contract import (
    ConnectionConfig,
    Template,
    build_query,
)
from src.infrastructure.ingestion.adapters.oracle.serialization import encode_row
from src.infrastructure.ingestion.storage.raw_snapshot_writer import CheckControl, relative_file_fd

if TYPE_CHECKING:
    import oracledb  # type: ignore[import-not-found,unused-ignore]

_FETCH_ROWS = 16
_POLL_SECONDS = 0.05
_ERRORS = {
    b"DEADLINE": AcquisitionDeadline,
    b"RECORDS": ExtractionRecordLimitExceeded,
    b"BYTES": ExtractionByteLimitExceeded,
    b"SOURCE": SourceRejected,
    b"REVISION": SourceChanged,
    b"EXTERNAL": AcquisitionFailed,
}
Producer = Callable[[ConnectionConfig, Template, ExtractionLimits, float], Iterator[bytes]]


def remaining_seconds(deadline: float) -> float:
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise AcquisitionDeadline("Oracle acquisition deadline exceeded")
    return seconds


def _read_private(path: Path, maximum: int, *, secret: bool) -> str:
    try:
        with relative_file_fd(path.parent, path.name) as fd:
            info = os.fstat(fd)
            if secret and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o077):
                raise SourceRejected("Oracle password file must be private to the worker")
            with os.fdopen(os.dup(fd), "rb") as stream:
                raw = stream.read(maximum + 1)
        if not 0 < len(raw) <= maximum:
            raise SourceRejected("Invalid approved Oracle connection file")
        value = raw.decode("utf-8").rstrip("\r\n")
        if not value.strip() or "\0" in value or (secret and any(ord(c) < 32 for c in value)):
            raise SourceRejected("Invalid approved Oracle connection file")
        return value
    except (OSError, UnicodeError, IngestionError):
        raise SourceRejected("Approved Oracle connection file is unavailable or invalid") from None


def _connect(config: ConnectionConfig, deadline: float) -> oracledb.Connection:
    import oracledb  # type: ignore[import-not-found,unused-ignore]

    if not oracledb.is_thin_mode():
        raise SourceRejected("Oracle acquisition requires Thin Mode")
    try:
        ca = _read_private(config.ca_file, 1024 * 1024, secret=False) if config.ca_file else None
        tls = ssl.create_default_context(cadata=ca)
    except (OSError, ValueError):
        raise SourceRejected("Approved Oracle CA configuration is invalid") from None
    password = _read_private(config.password_file, 16 * 1024, secret=True)
    params = oracledb.ConnectParams(
        host=config.host,
        port=config.port,
        service_name=config.service,
        protocol="tcps",
        tcp_connect_timeout=min(config.connect_timeout_seconds, remaining_seconds(deadline)),
        retry_count=0,
        ssl_server_dn_match=True,
        ssl_context=tls,
    )
    return oracledb.connect(user=config.username, password=password, params=params)


def _driver_error(error: oracledb.Error, template: Template) -> IngestionError:
    cause: BaseException | None = error
    for _ in range(8):
        if isinstance(cause, ssl.SSLError):
            return SourceRejected("Oracle TLS verification failed")
        if cause is None:
            break
        cause = cause.__cause__ or cause.__context__
    code = getattr(error.args[0], "full_code", None) if error.args else None
    if template.scn is not None and code in {"ORA-01466", "ORA-01555", "ORA-08180", "ORA-08181"}:
        return SourceChanged("Approved Oracle source revision is unavailable")
    if code in {"DPY-4024", "ORA-12170", "ORA-12609"}:
        return AcquisitionDeadline("Oracle acquisition deadline exceeded")
    if code in {"DPY-4011", "DPY-6005", "ORA-03113", "ORA-03114", "ORA-12541"}:
        return AcquisitionFailed("Oracle connection is temporarily unavailable")
    return SourceRejected("Oracle rejected the approved connection or extraction contract")


def _validate_projection(cursor: oracledb.Cursor, template: Template) -> None:
    import oracledb as db  # type: ignore[import-not-found,unused-ignore]

    types = {
        "integer": {db.DB_TYPE_NUMBER},
        "number": {db.DB_TYPE_NUMBER},
        "float": {db.DB_TYPE_BINARY_FLOAT, db.DB_TYPE_BINARY_DOUBLE},
        "text": {db.DB_TYPE_VARCHAR, db.DB_TYPE_NVARCHAR, db.DB_TYPE_CHAR, db.DB_TYPE_NCHAR},
        "date": {db.DB_TYPE_DATE},
        "timestamp": {db.DB_TYPE_TIMESTAMP},
        "timestamp-tz": {db.DB_TYPE_TIMESTAMP_TZ},
    }
    columns = cursor.description
    if (
        columns is None
        or len(columns) != len(template.columns)
        or any(
            actual.name != expected.name or actual.type_code not in types[expected.kind]
            for actual, expected in zip(columns, template.columns, strict=True)
        )
    ):
        raise SourceRejected("Oracle result columns do not match the approved projection")


def _call_timeout(connection: oracledb.Connection, deadline: float) -> None:
    connection.call_timeout = max(1, math.ceil(remaining_seconds(deadline) * 1000))


def sdk_stream(
    config: ConnectionConfig, template: Template, limits: ExtractionLimits, deadline: float
) -> Iterator[bytes]:
    """A single allowlisted SELECT. Convert SDK data and failures in the child."""
    try:
        import oracledb  # type: ignore[import-not-found,unused-ignore]
    except ImportError:
        raise SourceRejected("Optional Oracle Thin driver is unavailable") from None

    connection = cursor = None
    try:
        remaining_seconds(deadline)
        connection = _connect(config, deadline)
        _call_timeout(connection, deadline)
        cursor = connection.cursor()
        cursor.arraysize = min(_FETCH_ROWS, limits.max_records + 1)
        # Metadata must be checked before fetching fields such as LONG or LOB.
        cursor.prefetchrows = 0
        sql, parameters = build_query(template, limits.max_records)
        _call_timeout(connection, deadline)
        cursor.execute(sql, parameters, fetch_decimals=True, fetch_lobs=True)
        _validate_projection(cursor, template)
        count, size = 0, 0
        while True:
            _call_timeout(connection, deadline)
            rows = cursor.fetchmany(min(cursor.arraysize, limits.max_records - count + 1))
            remaining_seconds(deadline)
            if not rows:
                return
            for row in rows:
                remaining_seconds(deadline)
                count += 1
                if count > limits.max_records:
                    raise ExtractionRecordLimitExceeded(
                        "Oracle extraction exceeds its record limit"
                    )
                line = encode_row(template, row, limits.max_line_bytes)
                size += len(line)
                if size > limits.max_bytes:
                    raise ExtractionByteLimitExceeded("Oracle extraction exceeds its byte limit")
                yield line
    except oracledb.Error as error:
        raise _driver_error(error, template) from None
    finally:
        # Parent supervision also covers a driver that blocks during cleanup.
        if cursor is not None:
            with suppress(Exception):
                cursor.close()
        if connection is not None:
            with suppress(Exception):
                connection.close()


def _child(
    channel: socket.socket,
    producer: Producer,
    config: ConnectionConfig,
    template: Template,
    limits: ExtractionLimits,
    deadline: float,
) -> None:
    logging.disable(logging.CRITICAL)
    with open(os.devnull, "wb") as null:
        os.dup2(null.fileno(), 1)
        os.dup2(null.fileno(), 2)
    # Avoid implicit network, wallet and authentication settings in the SDK.
    os.environ.clear()
    with channel:
        try:
            for line in producer(config, template, limits, deadline):
                if (
                    not isinstance(line, bytes)
                    or not 1 < len(line) <= limits.max_line_bytes
                    or line.find(b"\n") != len(line) - 1
                ):
                    raise SourceRejected("Invalid record emitted by Oracle runtime")
                channel.sendall(b"R" + line)
            channel.sendall(b"D\n")
        except Exception as error:
            kind = next(
                (kind for kind, cls in _ERRORS.items() if isinstance(error, cls)), b"EXTERNAL"
            )
            with suppress(OSError):
                channel.sendall(b"E" + kind + b"\n")


def _frames(
    channel: socket.socket, control: CheckControl, deadline: float, maximum: int
) -> Iterator[bytes]:
    pending = bytearray()
    while True:
        control.check()
        available = remaining_seconds(deadline)
        end = pending.find(b"\n")
        if end >= 0:
            message = bytes(pending[:end])
            del pending[: end + 1]
            yield message
            continue
        # A partial message may never block a read past the next control check.
        if len(pending) >= maximum:
            raise SourceRejected("Oracle runtime emitted an oversized record")
        channel.settimeout(min(available, _POLL_SECONDS))
        try:
            block = channel.recv(min(65536, maximum - len(pending)))
        except TimeoutError:
            continue
        if not block:
            raise AcquisitionFailed("Oracle runtime did not complete its stream")
        pending.extend(block)


def _reap(process: BaseProcess, complete: bool) -> None:
    process.join(timeout=0.05 if complete else 0)
    if process.is_alive():
        process.kill()
        process.join(timeout=0.5)
    if process.is_alive():
        raise AcquisitionFailed("Oracle runtime did not exit during cleanup")
    process.close()


class OracleSQLClient:
    def __init__(self, *, producer: Producer = sdk_stream) -> None:
        # Explicit injection for deterministic controlled-runtime tests.
        self._producer = producer

    def stream(
        self,
        config: ConnectionConfig,
        template: Template,
        limits: ExtractionLimits,
        control: CheckControl,
        deadline: float,
    ) -> Generator[bytes, None, None]:
        control.check()
        remaining_seconds(deadline)
        context = multiprocessing.get_context("spawn")
        receiver, sender = socket.socketpair()
        process = context.Process(
            target=_child,
            args=(sender, self._producer, config, template, limits, deadline),
            name="oracle-sql-extract",
            daemon=True,
        )
        started = complete = False
        count = size = 0
        try:
            process.start()
            started = True
            sender.close()
            for frame in _frames(receiver, control, deadline, max(32, limits.max_line_bytes + 1)):
                if frame == b"D":
                    control.check()
                    remaining_seconds(deadline)
                    complete = True
                    return
                if frame.startswith(b"E") and (error := _ERRORS.get(frame[1:])):
                    raise error("Oracle extraction failed its approved runtime contract")
                if not frame.startswith(b"R") or len(frame) < 2:
                    raise AcquisitionFailed("Oracle runtime emitted an invalid frame")
                line = frame[1:] + b"\n"
                count += 1
                size += len(line)
                if len(line) > limits.max_line_bytes:
                    raise SourceRejected("Oracle row exceeds its approved line limit")
                if count > limits.max_records:
                    raise ExtractionRecordLimitExceeded(
                        "Oracle extraction exceeds its record limit"
                    )
                if size > limits.max_bytes:
                    raise ExtractionByteLimitExceeded("Oracle extraction exceeds its byte limit")
                yield line
        except ExtractionLimitExceeded as error:
            error.parent_received_records = count
            error.parent_received_bytes = size
            raise
        except OSError:
            raise AcquisitionFailed("Oracle extraction runtime is unavailable") from None
        finally:
            failing = sys.exc_info()[0] is not None
            receiver.close()
            sender.close()
            try:
                if started:
                    _reap(process, complete)
                else:
                    process.close()
            except (OSError, ValueError, AcquisitionFailed):
                if not failing:
                    raise AcquisitionFailed("Oracle extraction runtime cleanup failed") from None
