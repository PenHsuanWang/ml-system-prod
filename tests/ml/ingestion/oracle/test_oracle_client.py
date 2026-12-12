"""SDK boundary tests with deterministic connections and genuine process supervision."""

import multiprocessing
import os
import socket
import ssl
import sys
import time
import traceback
from dataclasses import replace
from decimal import Decimal
from types import SimpleNamespace

import pytest

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    ExtractionRecordLimitExceeded,
    IngestionCancelled,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import Conflict
from src.infrastructure.ingestion.adapters.oracle import client
from src.infrastructure.ingestion.adapters.oracle.contract import Column, ConnectionConfig, Template
from tests.ml.ingestion.test_file_adapter import Control

SECRET = "synthetic-reader-password"


@pytest.fixture
def connection_settings(tmp_path):
    secret = tmp_path / "reader"
    secret.touch(mode=0o600)
    secret.write_text(SECRET + "\n")
    config = ConnectionConfig("ref", "oracle.example.invalid", 2484, "TEST", "READER", secret)
    template = Template(
        "source", "ref", "APPROVED", "MEASURES", (Column("ID", "id", "integer"),), ("ID",), 100
    )
    return config, template


@pytest.fixture
def db():
    return pytest.importorskip("oracledb")


class Cursor:
    def __init__(self, db, rows):
        self.description = [SimpleNamespace(name="ID", type_code=db.DB_TYPE_NUMBER)]
        self.rows = list(rows)
        self.executed = self.closed = self.prefetchrows = self.arraysize = None
        self.fetched = []

    def execute(self, statement, parameters, **flags):
        self.executed = (statement, parameters, flags)

    def fetchmany(self, size):
        self.fetched.append(size)
        rows = self.rows[:size]
        del self.rows[:size]
        return rows

    def close(self):
        self.closed = True


class Connection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.closed = False
        self.call_timeout = None

    def cursor(self):
        return self._cursor

    def close(self):
        self.closed = True


def test_real_driver_configuration_uses_only_explicit_verified_tcps(
    connection_settings, monkeypatch, db
):
    config, _ = connection_settings
    sent = {}
    monkeypatch.setenv("TNS_ADMIN", "/synthetic/unapproved")

    def capture(**kwargs):
        sent.update(kwargs)
        return object()

    monkeypatch.setattr(db, "connect", capture)
    client._connect(config, time.monotonic() + 2)
    params = sent["params"]
    assert params.host == config.host and params.port == 2484 and params.service_name == "TEST"
    assert params.protocol == "tcps" and params.retry_count == 0 and params.ssl_server_dn_match
    assert 0 < params.tcp_connect_timeout <= 2
    assert isinstance(params.ssl_context, ssl.SSLContext)
    assert params.ssl_context.verify_mode == ssl.CERT_REQUIRED
    assert sent.keys() == {"user", "password", "params"} and sent["password"] == SECRET
    assert SECRET not in repr(config) and str(config.password_file) not in repr(config)


@pytest.mark.parametrize("problem", ["absent", "permissions", "fifo", "symlink", "invalid-ca"])
def test_secret_path_and_ca_fail_before_connection(connection_settings, db, monkeypatch, problem):
    config, _ = connection_settings
    path = config.password_file

    def unexpected(**kwargs):
        pytest.fail("SDK connection attempted with unapproved input")

    monkeypatch.setattr(db, "connect", unexpected)
    if problem == "permissions":
        path.chmod(0o644)
    elif problem == "absent":
        path.unlink()
    elif problem == "fifo":
        path.unlink()
        os.mkfifo(path)
    elif problem == "symlink":
        real_path = path.with_name("other")
        path.rename(real_path)
        path.symlink_to(real_path)
    else:
        config = replace(config, ca_file=path)
    with pytest.raises(SourceRejected) as error:
        client._connect(config, time.monotonic() + 1)
    assert SECRET not in "".join(traceback.format_exception(error.value))


@pytest.mark.parametrize(
    "case, expected",
    [
        ("bounded", None),
        ("record", ExtractionRecordLimitExceeded),
        ("byte", ExtractionByteLimitExceeded),
        ("lob", SourceRejected),
    ],
)
def test_sdk_fetch_is_batched_and_closes_handles_on_all_outcomes(
    connection_settings, db, monkeypatch, case, expected
):
    config, template = connection_settings
    cursor = Cursor(db, [(Decimal(index),) for index in range(1, 18)])
    connection = Connection(cursor)
    monkeypatch.setattr(client, "_connect", lambda *_: connection)
    limits = ExtractionLimits(max_records=17)
    if case == "record":
        limits = replace(limits, max_records=16)
    elif case == "byte":
        limits = replace(limits, max_bytes=8)
    elif case == "lob":
        cursor.description[0].type_code = db.DB_TYPE_CLOB
    if expected is None:
        emitted = list(client.sdk_stream(config, template, limits, time.monotonic() + 5))
        assert emitted == [f'{{"id":{index}}}\n'.encode() for index in range(1, 18)]
        assert cursor.fetched == [16, 2, 1]
    else:
        with pytest.raises(expected):
            list(client.sdk_stream(config, template, limits, time.monotonic() + 5))
    sql, binds, flags = cursor.executed
    assert cursor.prefetchrows == 0 and cursor.arraysize == 16
    assert "AS OF SCN :source_scn" in sql and "ROWNUM <= :record_limit" in sql
    assert binds == {"source_scn": 100, "record_limit": limits.max_records + 1}
    assert flags["fetch_decimals"] is True
    assert cursor.closed and connection.closed
    assert 0 < connection.call_timeout <= 5000
    if case == "lob":
        assert cursor.fetched == []


@pytest.mark.parametrize(
    "code,expected",
    [
        ("ORA-01017", SourceRejected),
        ("ORA-01031", SourceRejected),
        ("ORA-00942", SourceRejected),
        ("ORA-01555", SourceChanged),
        ("ORA-08181", SourceChanged),
        ("DPY-4011", AcquisitionFailed),
        ("DPY-4024", AcquisitionDeadline),
        ("ORA-12170", AcquisitionDeadline),
        ("ORA-00933", SourceRejected),
        ("TEST-1234", SourceRejected),
    ],
)
def test_driver_failures_are_classified_without_raw_diagnostics(
    connection_settings, db, monkeypatch, code, expected
):
    config, template = connection_settings
    cursor = Cursor(db, [])
    connection = Connection(cursor)
    monkeypatch.setattr(client, "_connect", lambda *_: connection)

    def failed_execute(*args, **kwargs):
        raise db.DatabaseError(SimpleNamespace(full_code=code, message=SECRET))

    monkeypatch.setattr(cursor, "execute", failed_execute)
    with pytest.raises(expected) as error:
        list(client.sdk_stream(config, template, ExtractionLimits(), time.monotonic() + 5))
    assert SECRET not in str(error.value) + repr(error.value)
    assert SECRET not in "".join(traceback.format_exception(error.value))
    assert cursor.closed and connection.closed


def test_absent_optional_driver_is_a_scoped_failure(connection_settings, monkeypatch):
    config, template = connection_settings
    monkeypatch.setitem(sys.modules, "oracledb", None)
    with pytest.raises(SourceRejected, match="Optional"):
        list(client.sdk_stream(config, template, ExtractionLimits(), time.monotonic() + 1))


def _record_worker_phase(config, phase):
    config.password_file.with_name(phase).write_text(str(time.monotonic()))


def _blocked_connection(config, *_):
    _record_worker_phase(config, "connection-started")
    time.sleep(20)
    yield b'{"id":1}\n'


def _blocked_fetch(config, *_):
    _record_worker_phase(config, "producer-entered")
    yield b'{"id":1}\n'
    _record_worker_phase(config, "fetch-blocked")
    time.sleep(20)


def _slow_batches(config, *_):
    _record_worker_phase(config, "producer-entered")
    for index in range(60):
        time.sleep(0.13)
        yield f'{{"id":{index}}}\n'.encode()


def _sensitive_error(*args):
    yield b'{"id":1}\n'
    print(SECRET)
    raise SourceChanged(SECRET)


def _worker_pids():
    return {
        worker.pid
        for worker in multiprocessing.active_children()
        if worker.name == "oracle-sql-extract"
    }


@pytest.mark.parametrize(
    "producer,budget,required_phase",
    [
        pytest.param(_blocked_connection, 0.85, None, id="startup-budget"),
        pytest.param(_blocked_connection, 3, "connection-started", id="blocked-connection"),
        pytest.param(_blocked_fetch, 3, "fetch-blocked", id="blocked-fetch-after-first-record"),
        pytest.param(_slow_batches, 3, "producer-entered", id="cumulative-batches"),
    ],
)
def test_real_worker_deadline_covers_connection_fetch_and_repeated_batches(
    connection_settings, producer, budget, required_phase
):
    # The short case covers cold startup. The subsequent cases leave room
    # for spawn latency while measuring the same absolute deadline end to end.
    config, template = connection_settings
    stream = client.OracleSQLClient(producer=producer)
    before = _worker_pids()
    started = time.monotonic()
    first_record_at = None
    received = []
    with pytest.raises(AcquisitionDeadline):
        for row in stream.stream(config, template, ExtractionLimits(), Control(), started + budget):
            if first_record_at is None:
                first_record_at = time.monotonic()
            received.append(row)
    finished = time.monotonic()
    phase = config.password_file.with_name(required_phase) if required_phase else None
    phase_at = float(phase.read_text()) if phase and phase.exists() else None
    reaped = _worker_pids() == before
    print(
        f"case={producer.__name__} budget_s={budget} elapsed_s={finished - started:.3f} "
        f"phase={required_phase} phase_at={phase_at} first_record_at={first_record_at} "
        f"started={started:.6f} rows={len(received)} reaped={reaped}"
    )
    assert budget - 0.05 <= finished - started <= budget + 0.8
    assert reaped
    if required_phase is not None:
        assert phase_at is not None and started <= phase_at < started + budget
    if producer is _blocked_connection:
        assert received == []
    else:
        assert first_record_at is not None and first_record_at < started + budget
        if producer is _blocked_fetch:
            assert received == [b'{"id":1}\n']
        else:
            assert 2 <= len(received) < 60
            assert received == [f'{{"id":{index}}}\n'.encode() for index in range(len(received))]


@pytest.mark.parametrize("error", [IngestionCancelled, Conflict])
def test_polling_preserves_cancellation_or_ownership_loss_and_reaps(connection_settings, error):
    config, template = connection_settings
    stream = client.OracleSQLClient(producer=_blocked_fetch)
    before = _worker_pids()

    class Stop:
        interrupted = False

        def check(self):
            if self.interrupted:
                raise error("synthetic control failure")

    control = Stop()
    allowed = time.monotonic() + 3
    generator = stream.stream(config, template, ExtractionLimits(), control, allowed)
    assert next(generator) == b'{"id":1}\n'
    control.interrupted = True
    with pytest.raises(error):
        next(generator)
    assert _worker_pids() == before

    with pytest.raises(error):
        next(stream.stream(config, template, ExtractionLimits(), control, allowed))
    assert _worker_pids() == before


def test_actual_thin_sdk_loads_in_worker_and_handles_loopback_refusal(connection_settings, db):
    config, template = connection_settings
    before = _worker_pids()
    with socket.socket() as local:
        local.bind(("127.0.0.1", 0))
        config = replace(config, host="127.0.0.1", port=local.getsockname()[1])
        with pytest.raises(AcquisitionFailed) as failure:
            list(
                client.OracleSQLClient().stream(
                    config, template, ExtractionLimits(), Control(), time.monotonic() + 4
                )
            )
    assert _worker_pids() == before
    assert SECRET not in "".join(traceback.format_exception(failure.value))


def test_partial_worker_frame_cannot_hide_an_expired_deadline():
    left, right = socket.socketpair()
    with left, right:
        left.sendall(b"Rpartial")
        started = time.monotonic()
        with pytest.raises(AcquisitionDeadline):
            next(client._frames(right, Control(), started + 0.10, 32))
        assert time.monotonic() - started < 0.6


def test_repeated_worker_error_is_sanitized_and_reaped(connection_settings, capfd):
    config, template = connection_settings
    stream = client.OracleSQLClient(producer=_sensitive_error)
    before = _worker_pids()
    for _ in range(3):
        with pytest.raises(SourceChanged) as failure:
            list(
                stream.stream(config, template, ExtractionLimits(), Control(), time.monotonic() + 3)
            )
        assert SECRET not in "".join(traceback.format_exception(failure.value))
    assert _worker_pids() == before
    assert SECRET not in "".join(capfd.readouterr())
