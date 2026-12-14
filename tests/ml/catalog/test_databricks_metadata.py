import logging
import math
import multiprocessing
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from src.domain.catalog.models import (
    DiscoveryFailed,
    DiscoveryScope,
    DiscoveryTimeout,
    MetadataItem,
    MetadataQuery,
)
from src.domain.ingestion.errors import AcquisitionFailed
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import CapacityExceeded, SchemaMismatch
from src.infrastructure.catalog import databricks_metadata
from src.infrastructure.catalog.databricks_metadata import (
    DEFAULT_DISCOVERY_CAPACITY,
    DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS,
    DEFAULT_DISCOVERY_TIMEOUT_SECONDS,
    DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS,
    DatabricksMetadataProvider,
    build_metadata_query,
    connect_discovery_sql,
    derive_discovery_sql_timeout,
    discovery_error_kind,
    fetch_sql_metadata,
)
from src.infrastructure.databricks.sql_runtime import connect_authenticated, error_kind
from src.infrastructure.ingestion.adapters.databricks_contract import ConnectionConfig

SCOPES = (DiscoveryScope(("synthetic", "fdc"), ("temperature", "unsupported")),)


class Cursor:
    def __init__(self, rows):
        self.rows = rows
        self.cancelled = self.closed = False

    def execute(self, sql, parameters):
        self.sql, self.parameters = sql, parameters

    def fetchmany(self, size):
        self.size = size
        return self.rows

    def cancel(self):
        self.cancelled = True

    def close(self):
        self.closed = True


class Connection:
    def __init__(self, rows):
        self.value, self.closed = Cursor(rows), False

    def cursor(self, **budgets):
        self.budgets = budgets
        return self.value

    def close(self):
        self.closed = True


@pytest.mark.parametrize(
    "kind,path,rows,names",
    [
        ("catalogs", (), [("synthetic",)], ["synthetic"]),
        ("schemas", ("synthetic",), [("fdc",)], ["fdc"]),
        ("tables", ("synthetic", "fdc"), [("trace", "MANAGED", "DELTA")], ["trace"]),
        (
            "columns",
            ("synthetic", "fdc", "trace"),
            [("temperature", "DOUBLE", "YES"), ("unsupported", "ARRAY<STRING>", "NO")],
            ["temperature", "unsupported"],
        ),
    ],
)
def test_real_adapter_fixed_sql_and_metadata_only(discovery, kind, path, rows, names):
    config = discovery[-1]
    connection = Connection(rows)
    query = MetadataQuery(kind, path, 5, 10)
    values = fetch_sql_metadata(config, query, SCOPES, connect=lambda *a: connection)
    assert [v.name for v in values] == names
    assert "system.information_schema." in connection.value.sql
    assert all(
        part not in connection.value.sql for part in ("synthetic", "fdc", "trace", "temperature")
    )
    assert connection.value.parameters["page_size"] == 6
    assert connection.value.parameters["page_offset"] == 10
    assert connection.value.size == 6 and connection.budgets["row_limit"] == 6
    assert connection.value.cancelled and connection.value.closed and connection.closed
    if kind == "columns":
        assert values[0].supported and values[0].nullable and values[0].ingestion_type == "float"
        assert not values[1].supported and values[1].ingestion_type is None
        assert values[1].native_type == "ARRAY<STRING>"
        assert "column_name IN" in connection.value.sql


@pytest.mark.parametrize("path", [("cat;DROP", "fdc"), ("cat", "fdc --"), ("cat", "a.b")])
def test_sql_injection_rejected(path):
    with pytest.raises(SchemaMismatch):
        MetadataQuery("tables", path)


@pytest.mark.parametrize(
    "rows", [[("bad", "STRING", "unknown")], [("name", "X" * 4097, "YES")], [("one",)]]
)
def test_malformed_metadata_rejected_and_closed(discovery, rows):
    connection = Connection(rows)
    with pytest.raises(ValueError):
        fetch_sql_metadata(
            discovery[-1],
            MetadataQuery("columns", ("synthetic", "fdc", "trace")),
            SCOPES,
            connect=lambda *a: connection,
        )
    assert connection.closed and connection.value.closed


def fixture_fetch(config, query, scopes):
    return (MetadataItem("trace"),)


def hanging_fetch(config, query, scopes):
    time.sleep(60)
    return ()


def oversized_fetch(config, query, scopes):
    return (MetadataItem("x", native_type="SECRET" * 100000),)


def failing_fetch(config, query, scopes):
    raise RuntimeError("SECRET external endpoint token")


def test_spawned_adapter_and_no_shared_mutable_client(discovery):
    provider = DatabricksMetadataProvider({"warehouse": discovery[-1]}, fetch=fixture_fetch)
    assert provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES) == (
        MetadataItem("trace"),
    )


@pytest.mark.parametrize("fetch", [oversized_fetch, failing_fetch])
def test_bounded_errors_are_sanitized(discovery, fetch):
    provider = DatabricksMetadataProvider({"warehouse": discovery[-1]}, fetch=fetch)
    with pytest.raises(DiscoveryFailed) as error:
        provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert "SECRET" not in str(error.value)


def test_hard_timeout_capacity_and_physical_cleanup(discovery):
    before = {p.pid for p in multiprocessing.active_children()}
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=0.6, capacity=1, fetch=hanging_fetch
    )
    with ThreadPoolExecutor(1) as executor:
        request = executor.submit(provider.fetch, "warehouse", MetadataQuery("catalogs"), SCOPES)
        deadline = time.monotonic() + 2
        while not provider.capacity._value == 0 and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not request.cancel()  # Cancelling an awaiter cannot stop the physical operation.
        with pytest.raises(CapacityExceeded):
            provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
        with pytest.raises(DiscoveryTimeout):
            request.result(timeout=5)
    assert {p.pid for p in multiprocessing.active_children()} == before
    assert provider.capacity.acquire(blocking=False)
    provider.capacity.release()


def test_no_unbounded_or_arbitrary_relation_query():
    sql, params = build_metadata_query(MetadataQuery("tables", ("synthetic", "fdc")), SCOPES)
    assert sql.startswith(
        "SELECT DISTINCT table_name,table_type,data_source_format "
        "FROM system.information_schema.tables"
    )
    assert params["scope_0_0"] == "synthetic"
    assert "LIMIT :page_size OFFSET :page_offset" in sql


@pytest.mark.parametrize("native", ["DELTA", None])
def test_table_format_is_metadata_and_does_not_invent_delta_history(discovery, native):
    connection = Connection([("trace", "MANAGED" if native else "VIEW", native)])
    values = fetch_sql_metadata(
        discovery[-1],
        MetadataQuery("tables", ("synthetic", "fdc")),
        SCOPES,
        connect=lambda *a: connection,
    )
    assert values[0].data_format == native
    assert values[0].table_type == ("MANAGED" if native else "VIEW")


def delayed_fetch(config, query, scopes, *, timeout_seconds=None):
    time.sleep(0.35)
    return (MetadataItem(f"budget_{int(round(timeout_seconds or 0))}"),)


def exit_without_response_fetch(config, query, scopes):
    os._exit(2)


def timeout_error_fetch(config, query, scopes):
    raise TimeoutError("SECRET socket timeout")


def test_default_production_deadline_contract_and_derivation(discovery):
    provider = DatabricksMetadataProvider({"warehouse": discovery[-1]})
    assert provider.timeout == DEFAULT_DISCOVERY_TIMEOUT_SECONDS == 90.0
    assert provider.sql_timeout == DEFAULT_DISCOVERY_SQL_TIMEOUT_SECONDS == 80.0
    assert provider.capacity._value == DEFAULT_DISCOVERY_CAPACITY == 2
    assert derive_discovery_sql_timeout(90.0) == 80.0
    assert derive_discovery_sql_timeout(120.0) == 80.0
    assert 0 < derive_discovery_sql_timeout(0.6) < 0.6


@pytest.mark.parametrize(
    "kwargs",
    [
        {"timeout": 0},
        {"timeout": -5},
        {"timeout": math.nan},
        {"timeout": math.inf},
        {"timeout": -math.inf},
        {"timeout": True},
        {"timeout": False},
        {"timeout": 121},
        {"capacity": 0},
        {"capacity": 9},
        {"capacity": True},
        {"timeout": 90, "sql_timeout": 90},
        {"timeout": 90, "sql_timeout": 95},
        {"timeout": 90, "sql_timeout": 81},
        {"timeout": 90, "sql_timeout": 0},
        {"timeout": 90, "sql_timeout": -1},
        {"timeout": 90, "sql_timeout": math.nan},
        {"timeout": 90, "sql_timeout": math.inf},
        {"timeout": 90, "sql_timeout": True},
    ],
)
def test_invalid_or_inconsistent_deadline_budgets_are_rejected(discovery, kwargs):
    with pytest.raises(ValueError, match="Invalid discovery execution budget"):
        DatabricksMetadataProvider({"warehouse": discovery[-1]}, **kwargs)


def test_spawned_provider_propagates_coherent_sql_budget_and_handles_delay(discovery):
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]},
        timeout=5.0,
        sql_timeout=4.0,
        fetch=delayed_fetch,
    )
    items = provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert items == (MetadataItem("budget_4"),)


def test_fetch_sql_metadata_propagates_budget_and_discovery_connector_caps_at_80s(
    discovery, monkeypatch, tmp_path
):
    captured_limits: list[ExtractionLimits] = []

    def capture_connect(_config, limits):
        captured_limits.append(limits)
        return Connection([("synthetic",)])

    items = fetch_sql_metadata(
        discovery[-1],
        MetadataQuery("catalogs"),
        SCOPES,
        connect=capture_connect,
        timeout_seconds=75.0,
    )
    assert items == (MetadataItem("synthetic"),)
    assert captured_limits[0].timeout_seconds == 75.0

    # Discovery PAT connector uses the 80s socket timeout cap and STATEMENT_TIMEOUT=80.
    monkeypatch.setenv("ML_DISCOVERY_DATABRICKS_TOKEN", "synthetic-discovery-pat")
    pat_options: dict[str, object] = {}
    connect_authenticated(
        discovery[-1],
        ExtractionLimits(timeout_seconds=80.0),
        connect=lambda **kw: pat_options.update(kw) or Connection([]),
        config_factory=lambda **kw: kw,
        oauth_provider=lambda cfg: cfg,
        socket_timeout_cap=DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS,
    )
    assert pat_options["access_token"] == "synthetic-discovery-pat"
    assert pat_options["_socket_timeout"] == 80.0
    assert pat_options["_retry_stop_after_attempts_count"] == 1
    assert pat_options["use_inline_params"] is False
    assert pat_options["use_cloud_fetch"] is False
    assert pat_options["enable_telemetry"] is False
    assert pat_options["force_enable_telemetry"] is False
    assert pat_options["session_configuration"] == {"TIMEZONE": "UTC", "STATEMENT_TIMEOUT": "80"}

    # Discovery OAuth connector uses the 80s socket timeout cap as well.
    secret = tmp_path / "discovery-secret"
    secret.write_text("synthetic-oauth-secret\n")
    secret.chmod(0o600)
    oauth_config = ConnectionConfig(
        "dbc-synthetic.cloud.databricks.com",
        "/sql/1.0/warehouses/abcd",
        "discovery-client",
        secret,
    )
    oauth_options: dict[str, object] = {}
    connect_authenticated(
        oauth_config,
        ExtractionLimits(timeout_seconds=80.0),
        connect=lambda **kw: oauth_options.update(kw) or Connection([]),
        config_factory=lambda **kw: kw,
        oauth_provider=lambda cfg: cfg,
        socket_timeout_cap=DISCOVERY_SQL_SOCKET_TIMEOUT_CAP_SECONDS,
    )
    assert callable(oauth_options["credentials_provider"])
    assert oauth_options["_socket_timeout"] == 80.0
    assert oauth_options["session_configuration"] == {"TIMEZONE": "UTC", "STATEMENT_TIMEOUT": "80"}

    # connect_discovery_sql wires the 80s cap into connect_sql.
    seen_caps: list[float] = []

    def fake_connect_sql(_cfg, _lim, *, socket_timeout_cap):
        seen_caps.append(socket_timeout_cap)
        return Connection([])

    monkeypatch.setattr(databricks_metadata, "connect_sql", fake_connect_sql)
    connect_discovery_sql(discovery[-1], ExtractionLimits(timeout_seconds=80.0))
    assert seen_caps == [80.0]


def _max_retry_duration_fetch(config, query, scopes):
    from databricks.sql.exc import MaxRetryDurationError

    raise MaxRetryDurationError("SECRET connector retry budget exceeded")


def test_connector_timeout_error_categories_are_scoped_to_catalog_discovery(discovery):
    from databricks.sql.exc import MaxRetryDurationError, RequestError

    class PermissionDenied(Exception):
        pass

    class ProgrammingError(Exception):
        pass

    wrapped = RequestError("SECRET request error")
    wrapped.__cause__ = TimeoutError("SECRET socket timeout")
    auth_with_timeout_cause = PermissionDenied("SECRET denied")
    auth_with_timeout_cause.__cause__ = TimeoutError("SECRET")
    sql_with_timeout_cause = ProgrammingError("SECRET syntax")
    sql_with_timeout_cause.__cause__ = TimeoutError("SECRET")

    # Shared sql_runtime.error_kind preserves original Ingestion classification
    assert error_kind(TimeoutError("SECRET")) == b"TIMEOUT"
    assert error_kind(MaxRetryDurationError("SECRET")) == b"TRANSIENT"
    assert error_kind(wrapped) == b"TRANSIENT"

    # Catalog-scoped discovery_error_kind classifies connector timeouts without touching auth/SQL
    assert discovery_error_kind(TimeoutError("SECRET")) == b"TIMEOUT"
    assert discovery_error_kind(MaxRetryDurationError("SECRET")) == b"TIMEOUT"
    assert discovery_error_kind(wrapped) == b"TIMEOUT"
    assert discovery_error_kind(auth_with_timeout_cause) == b"AUTH"
    assert discovery_error_kind(sql_with_timeout_cause) == b"SOURCE"
    assert discovery_error_kind(RuntimeError("SECRET generic")) == b"TRANSIENT"

    # End-to-end spawned child with real MaxRetryDurationError -> DiscoveryTimeout (504)
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=5.0, capacity=1, fetch=_max_retry_duration_fetch
    )
    with pytest.raises(DiscoveryTimeout) as exc_info:
        provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert exc_info.value.status == 504
    assert exc_info.value.code == "CATALOG_TIMEOUT"
    assert "SECRET" not in str(exc_info.value)


def test_timeout_cleanup_recovers_capacity_for_subsequent_valid_query(discovery, caplog):
    before = {p.pid for p in multiprocessing.active_children()}
    config = discovery[-1]
    provider = DatabricksMetadataProvider(
        {"warehouse": config}, timeout=0.5, capacity=1, fetch=hanging_fetch
    )
    with caplog.at_level(logging.INFO, logger=databricks_metadata.__name__):
        with pytest.raises(DiscoveryTimeout):
            provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
        assert {p.pid for p in multiprocessing.active_children()} == before
        assert provider.capacity.acquire(blocking=False)
        provider.capacity.release()

        # Keep the same provider and semaphore to verify capacity recovery, while giving the
        # subsequent spawned child an explicit bounded budget that accommodates CI spawn startup.
        provider.timeout = 5.0
        provider.sql_timeout = derive_discovery_sql_timeout(5.0)
        provider.fetcher = fixture_fetch
        assert provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES) == (
            MetadataItem("trace"),
        )
    assert {p.pid for p in multiprocessing.active_children()} == before
    assert provider.capacity.acquire(blocking=False)
    provider.capacity.release()
    events = [(r.event, r.outcome, r.stop_confirmed, r.phase) for r in caplog.records]
    assert ("catalog.discovery.failed", "timeout", True, "catalogs") in events
    assert ("catalog.discovery.completed", "succeeded", True, "catalogs") in events
    assert config.server_hostname not in caplog.text
    assert config.http_path not in caplog.text
    for record in caplog.records:
        assert "warehouse" not in record.getMessage()
        assert "dbc-synthetic" not in record.getMessage()


def test_child_startup_failure_and_abrupt_exit_release_capacity_safely(discovery, monkeypatch):
    # Child exit without writing to pipe
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=2.0, capacity=1, fetch=exit_without_response_fetch
    )
    with pytest.raises(DiscoveryFailed):
        provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert provider.capacity.acquire(blocking=False)
    provider.capacity.release()

    # Child raises TimeoutError inside process -> sanitized DiscoveryTimeout
    provider_timeout = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=2.0, capacity=1, fetch=timeout_error_fetch
    )
    with pytest.raises(DiscoveryTimeout) as exc_info:
        provider_timeout.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert "SECRET" not in str(exc_info.value)

    # Child process.start() fails with OSError -> sanitized DiscoveryFailed + capacity released
    real_get_context = multiprocessing.get_context

    class FailingStartProcess:
        def start(self):
            raise OSError("SECRET spawn path failure")

        def close(self):
            pass

    class FailingContext:
        def __init__(self, inner):
            self._inner = inner

        def Pipe(self, duplex=False):
            return self._inner.Pipe(duplex=duplex)

        def Process(self, *args, **kwargs):
            return FailingStartProcess()

    monkeypatch.setattr(
        databricks_metadata.multiprocessing,
        "get_context",
        lambda name: FailingContext(real_get_context(name)),
    )
    provider_start_fail = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=2.0, capacity=1, fetch=fixture_fetch
    )
    with pytest.raises(DiscoveryFailed) as start_err:
        provider_start_fail.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert "SECRET" not in str(start_err.value)
    assert provider_start_fail.capacity.acquire(blocking=False)
    provider_start_fail.capacity.release()


def test_unconfirmed_cleanup_retains_capacity_slot_safely(discovery, monkeypatch, caplog):
    real_stop = databricks_metadata.stop_process

    def failing_stop(process):
        real_stop(process)
        raise AcquisitionFailed("simulated stuck child")

    monkeypatch.setattr(databricks_metadata, "stop_process", failing_stop)
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=2.0, capacity=1, fetch=fixture_fetch
    )
    with caplog.at_level(logging.WARNING, logger=databricks_metadata.__name__):
        with pytest.raises(DiscoveryFailed, match="cleanup is incomplete"):
            provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    # Slot must NOT be released when cleanup is unconfirmed.
    with pytest.raises(CapacityExceeded):
        provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert any(
        getattr(r, "outcome", None) == "cleanup_incomplete"
        and getattr(r, "stop_confirmed", None) is False
        for r in caplog.records
    )


def test_stuck_pipe_reader_retains_capacity_slot_safely(discovery, monkeypatch):
    gate = threading.Event()
    original_thread = databricks_metadata.threading.Thread

    class StuckReaderThread(original_thread):
        def __init__(self, *args, **kwargs):
            super().__init__(target=lambda: gate.wait(timeout=3.0), daemon=True)

        def join(self, timeout=None):
            # Simulate reader refusing to stop within 1s join allowance.
            super().join(timeout=0.01)

    monkeypatch.setattr(databricks_metadata.threading, "Thread", StuckReaderThread)
    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=0.2, capacity=1, fetch=hanging_fetch
    )
    try:
        with pytest.raises(DiscoveryFailed, match="cleanup is incomplete"):
            provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
        with pytest.raises(CapacityExceeded):
            provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    finally:
        gate.set()


@pytest.mark.parametrize(
    "failure_stage",
    ["get_context", "pipe_alloc", "process_init", "reader_init", "reader_start"],
)
def test_post_acquisition_init_failures_close_resources_and_recover_capacity(
    discovery, monkeypatch, failure_stage
):
    before_children = {p.pid for p in multiprocessing.active_children()}
    real_get_context = multiprocessing.get_context
    real_thread = databricks_metadata.threading.Thread
    closed_endpoints: list[str] = []

    class TrackedPipeEnd:
        def __init__(self, inner, label: str):
            self._inner = inner
            self._label = label

        def close(self):
            closed_endpoints.append(self._label)
            return self._inner.close()

        def __getattr__(self, name):
            return getattr(self._inner, name)

    class FailingContext:
        def __init__(self, inner):
            self._inner = inner

        def Pipe(self, duplex=False):
            if failure_stage == "pipe_alloc":
                raise OSError("SECRET EMFILE pipe allocation failure")
            recv, send = self._inner.Pipe(duplex=duplex)
            if failure_stage in {"process_init", "reader_init"}:
                return TrackedPipeEnd(recv, "receiver"), TrackedPipeEnd(send, "sender")
            return recv, send

        def Process(self, *args, **kwargs):
            if failure_stage == "process_init":
                raise RuntimeError("SECRET process init failure")
            return self._inner.Process(*args, **kwargs)

    if failure_stage == "get_context":
        monkeypatch.setattr(
            databricks_metadata.multiprocessing,
            "get_context",
            lambda _name: (_ for _ in ()).throw(ValueError("SECRET bad context")),
        )
    else:
        monkeypatch.setattr(
            databricks_metadata.multiprocessing,
            "get_context",
            lambda name: FailingContext(real_get_context(name)),
        )

    if failure_stage == "reader_init":
        monkeypatch.setattr(
            databricks_metadata.threading,
            "Thread",
            lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("SECRET thread init")),
        )
    elif failure_stage == "reader_start":

        class FailingStartThread(real_thread):
            def start(self):
                raise RuntimeError("SECRET cannot start thread")

        monkeypatch.setattr(databricks_metadata.threading, "Thread", FailingStartThread)

    provider = DatabricksMetadataProvider(
        {"warehouse": discovery[-1]}, timeout=2.0, capacity=1, fetch=hanging_fetch
    )
    with pytest.raises(DiscoveryFailed) as caught:
        provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES)
    assert "SECRET" not in str(caught.value)
    assert {p.pid for p in multiprocessing.active_children()} == before_children
    if failure_stage in {"process_init", "reader_init"}:
        assert set(closed_endpoints) == {"receiver", "sender"}

    # Restore normal primitives and verify capacity slot was safely released for subsequent query
    monkeypatch.undo()
    provider.fetcher = fixture_fetch
    assert provider.fetch("warehouse", MetadataQuery("catalogs"), SCOPES) == (
        MetadataItem("trace"),
    )


@pytest.mark.parametrize("kind", ["table_lookup", "table_search"])
def test_table_verification_sql_binds_values_and_limits(discovery, kind):
    exact = kind == "table_lookup"
    path = ("synthetic", "fdc", "event_trace") if exact else ("synthetic", "fdc")
    query = MetadataQuery(kind, path, 1, prefix=None if exact else "event_")
    connection = Connection([("event_trace", "MANAGED", "DELTA", "synthetic", "fdc")])
    scopes = (DiscoveryScope(("synthetic", "fdc", "event_trace"), ("temperature",)),)
    values = fetch_sql_metadata(discovery[-1], query, scopes, connect=lambda *a: connection)
    assert values == (MetadataItem("event_trace", table_type="MANAGED", data_format="DELTA"),)
    cursor = connection.value
    assert cursor.sql.startswith(
        "SELECT DISTINCT table_name,table_type,data_source_format,table_catalog,table_schema "
        "FROM system.information_schema.tables WHERE table_catalog = :path_0 "
        "AND table_schema = :path_1 AND "
    )
    assert ("table_name = :path_2" if exact else "startswith(table_name, :prefix)") in cursor.sql
    assert (
        "(table_catalog = :scope_0_0 AND table_schema = :scope_0_1 "
        "AND table_name = :scope_0_2)" in cursor.sql
    )
    order = "table_name" if exact else "table_name,table_type,data_source_format"
    assert cursor.sql.endswith(f"ORDER BY {order} LIMIT :page_size OFFSET :page_offset")
    assert not any(value in cursor.sql for value in ("event_", "synthetic", "fdc", "temperature"))
    assert cursor.parameters == {
        "page_size": 2,
        "page_offset": 0,
        "path_0": "synthetic",
        "path_1": "fdc",
        **({"path_2": "event_trace"} if exact else {"prefix": "event_"}),
        "scope_0_0": "synthetic",
        "scope_0_1": "fdc",
        "scope_0_2": "event_trace",
    }
    assert cursor.size == 2 and connection.budgets["row_limit"] == 2
    assert cursor.cancelled and cursor.closed and connection.closed


@pytest.mark.parametrize(
    "row",
    [
        ("event_trace", "MANAGED", "DELTA"),
        ("event_trace", "MANAGED", "DELTA", "other", "fdc"),
        ("event_trace", "MANAGED", "DELTA", "synthetic", "FDC"),
        ("event_trace", 7, "DELTA", "synthetic", "fdc"),
    ],
)
def test_exact_sql_rejects_malformed_or_different_scope_and_closes(discovery, row):
    connection = Connection([row])
    with pytest.raises(ValueError):
        fetch_sql_metadata(
            discovery[-1],
            MetadataQuery("table_lookup", ("synthetic", "fdc", "event_trace"), limit=1),
            SCOPES,
            connect=lambda *a: connection,
        )
    assert connection.value.closed and connection.closed


def test_search_query_intersects_prefix_and_grants_before_limit():
    import sqlite3
    from contextlib import closing

    scopes = (
        DiscoveryScope(("synthetic", "fdc", "event_trace"), ("temperature",)),
        DiscoveryScope(("synthetic", "fdc", "eventX"), ("temperature",)),
        DiscoveryScope(("synthetic", "fdc", "EVENT_trace"), ("temperature",)),
    )
    statement, parameters = build_metadata_query(
        MetadataQuery("table_search", ("synthetic", "fdc"), limit=1, prefix="event_"), scopes
    )
    # Execute the emitted predicate and bindings against controlled metadata.
    # SQLite supplies a test implementation of the warehouse's startswith function.
    with closing(sqlite3.connect(":memory:")) as db:
        db.create_function("startswith", 2, lambda name, prefix: name.startswith(prefix))
        db.execute(
            "CREATE TABLE demo_tables(table_name, table_type, data_source_format, "
            "table_catalog, table_schema)"
        )
        db.executemany(
            "INSERT INTO demo_tables VALUES (?, 'MANAGED', 'DELTA', ?, ?)",
            [
                ("event_trace", "synthetic", "fdc"),
                ("event_private", "synthetic", "fdc"),
                ("eventX", "synthetic", "fdc"),
                ("EVENT_trace", "synthetic", "fdc"),
                ("event_trace", "synthetic", "other"),
                ("event_trace", "other", "fdc"),
            ],
        )
        actual = db.execute(
            statement.replace("system.information_schema.tables", "demo_tables"), parameters
        ).fetchall()
    assert actual == [("event_trace", "MANAGED", "DELTA", "synthetic", "fdc")]
