"""Structured output, delivery ordering, context isolation and runtime progress."""

import asyncio
import io
import json
import logging
from types import SimpleNamespace

import pytest

from bootstrap import runtime_logging
from bootstrap.ml_telemetry import configure_telemetry
from src.application.training.outbox import OutboxRelay
from src.domain.training.models import TrainingCommand
from src.infrastructure.ml_tracing import MLJsonFormatter
from src.shared_models.context import bind_job_context
from src.shared_models.runtime_logging import diagnostic_context
from tests.ml import test_prediction_gateway_docs as gateway_fixtures
from tests.ml.dataset_builder import conftest as builder_fixtures

builder_lot_count = builder_fixtures.builder_lot_count
published_builder_inputs = builder_fixtures.published_builder_inputs
gateway_runtime = gateway_fixtures.gateway_runtime


@pytest.fixture
def output():
    stream = io.StringIO()
    handlers = []
    for name in ("src", "bootstrap"):
        root = logging.getLogger(name)
        previous = (root.handlers[:], root.level, root.propagate)
        handler = logging.StreamHandler(stream)
        handler.setFormatter(MLJsonFormatter("test"))
        root.handlers[:] = [handler]
        root.setLevel(logging.DEBUG)
        root.propagate = False
        handlers.append((root, previous))
    yield stream
    for root, previous in handlers:
        root.handlers[:], root.level, root.propagate = previous


def records(stream):
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def test_formatter_allowlist_exception_redaction_and_context(output):
    logger = logging.getLogger("src.test")
    with bind_job_context("job-one", "req-one"), diagnostic_context(attempt_id="attempt-one"):
        try:
            raise RuntimeError("postgresql://user:SECRET_SENTINEL@host/db")
        except RuntimeError:
            logger.error(
                "Dependency failed",
                exc_info=True,
                extra={
                    "event": "dependency.failed",
                    "authorization": "Bearer SECRET_SENTINEL",
                    "raw_tensor": [1, 2],
                    "error_code": "DEPENDENCY_UNAVAILABLE",
                },
            )
    (row,) = records(output)
    assert row["job_id"] == "job-one" and row["request_id"] == "req-one"
    assert row["attempt_id"] == "attempt-one" and row["role"] == "test"
    assert row["event"] == "dependency.failed" and row["exception_type"] == "RuntimeError"
    assert row["service"] == "ml-test" and row["timestamp"].endswith("+00:00")
    assert "SECRET_SENTINEL" not in output.getvalue() and "raw_tensor" not in row


def test_owned_handlers_reconfigure_role_without_duplicates(monkeypatch):
    roots = [logging.getLogger(name) for name in ("src", "bootstrap")]
    saved = [(r.handlers[:], r.level, r.propagate) for r in roots]
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.setenv("ML_LOG_LEVEL", "DEBUG")
    try:
        for root in roots:
            root.handlers[:] = []
        configure_telemetry("relay")
        configure_telemetry("control")
        for root in roots:
            assert len(root.handlers) == 1
            assert root.isEnabledFor(logging.DEBUG)
            record = logging.LogRecord(root.name, logging.INFO, __file__, 1, "Ready", (), None)
            row = json.loads(root.handlers[0].formatter.format(record))
            assert row["role"] == "control"
        monkeypatch.setenv("ML_LOG_LEVEL", "WARNING")
        configure_telemetry("control")
        assert all(not root.isEnabledFor(logging.INFO) for root in roots)
    finally:
        for root, previous in zip(roots, saved, strict=True):
            root.handlers[:], root.level, root.propagate = previous


@pytest.mark.asyncio
async def test_concurrent_contexts_do_not_leak(output):
    async def run(key):
        with bind_job_context(key, key), diagnostic_context(attempt_id=key):
            await asyncio.sleep(0)
            logging.getLogger("src.concurrent").info("Attempt", extra={"event": "attempt.observed"})

    await asyncio.gather(run("first"), run("second"))
    assert {(r["job_id"], r["request_id"], r["attempt_id"]) for r in records(output)} == {
        ("first", "first", "first"),
        ("second", "second", "second"),
    }
    logging.getLogger("src.concurrent").info("Outside")
    assert records(output)[-1]["request_id"] is None
    assert "attempt_id" not in records(output)[-1]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, "lease", "publish", "finalize", "retry"])
async def test_relay_actual_formatted_events_follow_operation_results(output, failure):
    calls = []
    command = TrainingCommand(
        "cmd-one",
        "job-one",
        "attempt-one",
        "a" * 64,
        context_json='{"x-request-id":"original-request"}',
    )

    class Repository:
        def lease(self, limit):
            if failure == "lease":
                raise RuntimeError("DATABASE_SECRET_SENTINEL")
            return (SimpleNamespace(command=command),)

        def retry(self, item):
            calls.append("retry")
            if failure == "retry":
                raise RuntimeError("RETRY_SECRET_SENTINEL")

        def published(self, item):
            # The broker result must already have been emitted.
            assert "relay.publish.succeeded" in {r["event"] for r in records(output)}
            calls.append("finalize")
            if failure == "finalize":
                raise RuntimeError("SQL_SECRET_SENTINEL")

    class Publisher:
        async def publish(self, value):
            assert [r["event"] for r in records(output)] == ["relay.outbox.leased"]
            calls.append("publish")
            if failure in {"publish", "retry"}:
                raise RuntimeError("AMQP_SECRET_SENTINEL")

    relay = OutboxRelay(Repository(), Publisher())
    if failure in {"lease", "finalize", "retry"}:
        with pytest.raises(RuntimeError):
            await relay.run_once()
    else:
        assert await relay.run_once() == (1 if failure is None else 0)
    rows = [r for r in records(output) if r["event"] != "relay.outbox.leased"]
    events = [r["event"] for r in rows]
    assert ("relay.outbox.marked_published" in events) == (failure is None)
    assert ("relay.retry.completed" in events) == (failure == "publish")
    if failure == "finalize":
        assert events == ["relay.publish.succeeded", "relay.outbox.finalization.failed"]
    if failure != "lease":
        assert all(r["request_id"] == "original-request" for r in rows)
        assert all(r["job_id"] == "job-one" and r["attempt_id"] == "attempt-one" for r in rows)
    assert "SECRET_SENTINEL" not in output.getvalue()


def test_idle_progress_is_bounded_and_stalls_do_not_claim_progress(output, monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(runtime_logging, "monotonic", lambda: clock[0])
    monkeypatch.setenv("ML_LOG_HEALTH_INTERVAL_SECONDS", "60")
    with runtime_logging.runtime_lifecycle("relay") as health:
        for _ in range(100):
            health.completed()
        assert [r["event"] for r in records(output)] == ["relay.started"]
        clock[0] = 61
        assert len(records(output)) == 1
        health.completed(2)
        row = records(output)[-1]
        assert row["event"] == "relay.health.summary"
        assert row["iterations"] == 101 and row["processed"] == 2
    assert records(output)[-1]["event"] == "relay.stopped"


@pytest.mark.asyncio
async def test_actual_http_completion_and_safe_route(output):
    import httpx
    from fastapi import FastAPI

    from src.infrastructure.ml_tracing import MLTraceMiddleware

    app = FastAPI()
    app.add_middleware(MLTraceMiddleware)

    @app.get("/resource/{resource_id}")
    async def resource(resource_id: str, count: int):
        await asyncio.sleep(0)
        return {"ok": True}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://test"
    ) as client:
        response = await client.get(
            "/resource/PRIVATE_SENTINEL?count=1", headers={"X-Request-ID": "req-readable"}
        )
        assert response.headers["X-Request-ID"] == "req-readable"
        invalid = await client.get(
            "/resource/PRIVATE_SENTINEL?count=wrong", headers={"X-Request-ID": "x" * 512}
        )
        assert invalid.status_code == 422
        assert len(invalid.headers["X-Request-ID"]) < 128
    rows = records(output)
    assert len(rows) == 2
    assert [r["http_status"] for r in rows] == [200, 422]
    assert all(
        r["http_method"] == "GET" and r["http_route"] == "/resource/{resource_id}" for r in rows
    )
    assert all(r["elapsed_ms"] >= 0 for r in rows)
    assert rows[0]["request_id"] == "req-readable"
    assert rows[1]["request_id"] == invalid.headers["X-Request-ID"]
    assert "PRIVATE_SENTINEL" not in output.getvalue()


def test_control_logs_only_committed_transitions(output):
    from dataclasses import replace

    from src.application.deployments.service import DeploymentController
    from src.domain.ml import Conflict
    from tests.ml.test_serving_runtime import deployment as fixture

    active = fixture.__wrapped__()
    candidate = replace(active, state="REQUESTED")

    class Repository:
        def __init__(self):
            self.fail = False
            self.transitions = []

        def transition(self, identity, old, new):
            if self.fail:
                raise Conflict("private-sql-secret")
            self.transitions.append((old, new))

        def activate(self, value):
            self.fail = False
            return SimpleNamespace(revision=9)

        def route(self, tenant, endpoint):
            return SimpleNamespace(deployment_id=active.deployment_id, generation=active.generation)

    repository = Repository()
    executor = SimpleNamespace(prepare=lambda _: None, ready=lambda _: True)
    controller = DeploymentController(repository, executor)
    controller.reconcile(candidate)
    rows = records(output)
    assert [
        (r["previous_state"], r["current_state"])
        for r in rows
        if r["event"] == "deployment.state.changed"
    ] == repository.transitions
    assert rows[-1]["event"] == "deployment.route.activated" and rows[-1]["route_revision"] == 9
    assert all(r["deployment_id"] == candidate.deployment_id for r in rows)
    output.seek(0)
    output.truncate()
    controller.reconcile(active)
    controller.reconcile(active)
    assert records(output) == []
    repository.fail = True
    with pytest.raises(Conflict):
        controller.reconcile(candidate)
    assert [r["event"] for r in records(output)] == ["deployment.reconcile.failed"]
    assert "private-sql-secret" not in output.getvalue()


def test_repeated_failure_filter_keeps_first_and_new_identity(output, monkeypatch):
    from src.utils import logging as application_logging

    now = [0.0]
    monkeypatch.setattr(application_logging, "monotonic", lambda: now[0])
    handler = logging.getLogger("src").handlers[0]
    handler.addFilter(application_logging.RepeatedFailureFilter())
    logger = logging.getLogger("src.repeated")
    logger.warning("Temporary failure", extra={"event": "dependency.failed", "job_id": "first"})
    logger.warning("Temporary failure", extra={"event": "dependency.failed", "job_id": "first"})
    logger.warning("Temporary failure", extra={"event": "dependency.failed", "job_id": "second"})
    assert len(records(output)) == 2
    now[0] = 31
    logger.warning("Temporary failure", extra={"event": "dependency.failed", "job_id": "first"})
    assert len(records(output)) == 3


@pytest.mark.parametrize("pending", [False, True])
def test_control_bootstrap_logs_pending_only_on_failure(components, output, monkeypatch, pending):
    from bootstrap import ml_cli
    from src.domain.ml import Unavailable
    from tests.ml.test_serving_runtime import deployment as fixture

    value = fixture.__wrapped__()
    rows = SimpleNamespace(mappings=lambda: SimpleNamespace(all=lambda: [{"synthetic": True}]))

    class Transaction:
        def __enter__(self):
            return SimpleNamespace(execute=lambda query: rows)

        def __exit__(self, *args):
            return False

    runtime = SimpleNamespace(
        database=SimpleNamespace(transaction=Transaction, close=lambda: None),
        training=SimpleNamespace(expire_queued=lambda: None, recoverable=lambda _: ()),
        deployments=SimpleNamespace(),
        supervisor=lambda: None,
    )

    def reconcile(*args):
        if pending:
            raise Unavailable("PRIVATE_CONNECTION_SENTINEL")

    monkeypatch.setattr(ml_cli, "configure_telemetry", lambda _: None)
    monkeypatch.setattr(ml_cli, "build_components", lambda _: runtime)
    monkeypatch.setattr(ml_cli, "serving_executor", lambda *_: None)
    monkeypatch.setattr(ml_cli, "deployment_from_row", lambda _: value)
    monkeypatch.setattr(
        ml_cli, "DeploymentController", lambda *args: SimpleNamespace(reconcile=reconcile)
    )
    ml_cli.control(components.settings, once=True)
    events = [row["event"] for row in records(output)]
    assert ("deployment.observation.failed" in events) is pending
    assert events[-2:] == ["control.completed", "control.stopped"]
    assert "PRIVATE_CONNECTION_SENTINEL" not in output.getvalue()


@pytest.mark.parametrize("timeout", [False, True])
def test_gateway_actual_failure_log_and_response(gateway_runtime, output, monkeypatch, timeout):
    from bootstrap import ml_gateway
    from src.api.prediction_docs import PREDICT_EXAMPLES

    monkeypatch.setattr(ml_gateway, "configure_telemetry", lambda _: None)
    factory, state = gateway_runtime
    state["mode"] = "malformed"
    with factory(transport_timeout=timeout) as client:
        response = client.post(
            "/api/v1/prediction/predict",
            json={**PREDICT_EXAMPLES["mlp"]["value"], "endpoint_id": "synthetic-quality"},
            headers={"Authorization": "Bearer valid", "X-Request-ID": "request-one"},
        )
    assert response.status_code == 503
    errors = [r for r in records(output) if r["level"] == "WARNING"]
    assert len(errors) == 1
    assert errors[0]["event"] == "gateway.upstream.failed"
    assert errors[0]["phase"] == ("readiness" if timeout else "prediction")
    assert errors[0]["request_id"] == "request-one"
    completion = [r for r in records(output) if r.get("http_status") == 503]
    assert len(completion) == 1 and completion[0]["elapsed_ms"] >= 0
    assert "synthetic-private" not in output.getvalue() + response.text


def test_dataset_failed_build_never_emits_completion(
    components, published_builder_inputs, output, tmp_path
):
    from bootstrap.dataset_build_wiring import build_worker
    from src.api.datasets.build_jobs import BuildRequest
    from src.application.datasets.build_jobs import DatasetBuildService
    from src.infrastructure.persistence.dataset_build_jobs import SQLDatasetBuildJobs
    from tests.ml.dataset_builder.test_build_jobs import request_body

    fixture = published_builder_inputs
    queue = SQLDatasetBuildJobs(components.database)
    body = request_body(fixture)
    body["configuration"]["recipe_id"] = "PRIVATE_RECIPE_SENTINEL"
    service = DatasetBuildService(queue, fixture.ingress.jobs)
    job = service.submit(fixture.operator, "logging-rejection", BuildRequest(**body).spec())
    worker = build_worker(
        components.settings, queue, tmp_path / "raw-snapshots", lambda *_: fixture.operator
    )
    assert worker.run_once(job.job_id) == job.job_id
    assert service.get(fixture.operator, job.job_id).state == "FAILED"
    events = [r["event"] for r in records(output)]
    assert "dataset.build.interrupted" in events and "dataset.build.completed" not in events
    error = next(r for r in records(output) if r["event"] == "dataset.build.interrupted")
    assert error["job_id"] == job.job_id and error["error_code"] == "BUILD_REJECTED"
    assert "PRIVATE_RECIPE_SENTINEL" not in output.getvalue()


def test_serving_startup_failure_is_sanitized(output, monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from bootstrap import ml_serving

    monkeypatch.setattr(ml_serving, "configure_telemetry", lambda _: None)
    path = tmp_path / "deployment.json"
    path.write_text("PRIVATE_DEPLOYMENT_SENTINEL")
    app = ml_serving.create_app(spec_path=path, expected_digest="a" * 64)
    with pytest.raises(ValueError, match="Deployment spec digest mismatch"), TestClient(app):
        pass
    events = [row["event"] for row in records(output)]
    assert events == ["serving.started", "serving.failed"]
    assert "PRIVATE_DEPLOYMENT_SENTINEL" not in output.getvalue()


@pytest.mark.parametrize(
    "module,args,event",
    [
        (
            "bootstrap.ml_training_runner",
            ["--directory", "PRIVATE_MISSING_DIRECTORY", "--cpu-seconds", "1"],
            "training.process.failed",
        ),
        ("bootstrap.ml_cli", ["control", "--once"], "runtime.command.failed"),
    ],
)
def test_cli_process_failure_keeps_exit_status_without_private_trace(tmp_path, module, args, event):
    import os
    import subprocess
    import sys

    environment = {
        **os.environ,
        "OTEL_EXPORTER_OTLP_ENDPOINT": "",
        "ML_LOG_LEVEL": "INFO",
        "ML_DATABASE_URL": "invalid-private-PASSWORD_SENTINEL",
        "ML_MODEL_ENVIRONMENT": "dev",
    }
    response = subprocess.run(
        [sys.executable, "-m", module, *args],
        env=environment,
        text=True,
        capture_output=True,
        timeout=15,
    )
    assert response.returncode == 1
    assert event in response.stderr
    assert "Traceback" not in response.stderr
    assert "PRIVATE_MISSING_DIRECTORY" not in response.stderr
    assert "PASSWORD_SENTINEL" not in response.stderr


def test_formatter_preserves_deployment_environment_and_valid_revision(monkeypatch):
    monkeypatch.setenv("APP_ENVIRONMENT", "production")
    monkeypatch.setenv("ML_CODE_REVISION", "a" * 40)
    record = logging.LogRecord("bootstrap.test", logging.INFO, __file__, 1, "Ready", (), None)
    row = json.loads(MLJsonFormatter("control").format(record))
    assert row["environment"] == "production" and row["code_revision"] == "a" * 40
    monkeypatch.setenv("ML_CODE_REVISION", "s" * 40)
    assert "code_revision" not in json.loads(MLJsonFormatter("control").format(record))


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["pending", "stale", "dead"])
async def test_sql_relay_retry_return_does_not_assert_a_scheduled_retry(
    components, actor, intent, output, outcome
):
    from sqlalchemy import select

    from src.domain.ml import Unavailable
    from src.infrastructure.persistence.ml_database import outbox
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

    components.services.training.submit(actor, "review-retry", intent)
    store = SQLOutboxRepository(components.database, lease_seconds=0)
    if outcome == "dead":
        # Existing lease semantics increment tries; the twentieth claim exhausts retries.
        for _ in range(19):
            assert len(store.lease(1)) == 1
    before = {}

    def row():
        with components.database.transaction() as connection:
            return dict(connection.execute(select(outbox)).mappings().one())

    class Publisher:
        async def publish(self, command):
            if outcome == "stale":
                # A competing real lease replaces this Relay's token before retry handling.
                assert store.lease(1)[0].command == command
            before.update(row())
            raise Unavailable("Synthetic broker unavailable") from RuntimeError(
                "BROKER_PASSWORD_SENTINEL"
            )

    assert await OutboxRelay(store, Publisher()).run_once() == 0
    after = row()
    if outcome == "stale":
        assert after == before
    else:
        assert after["state"] == ("DEAD" if outcome == "dead" else "PENDING")
        assert after["tries"] == (20 if outcome == "dead" else 1)
        assert after["lease_until"] == 0
        assert after["next_retry_at"] > before["next_retry_at"]
    events = [item["event"] for item in records(output)]
    assert "relay.retry.completed" in events
    assert "relay.retry.scheduled" not in events
    assert "relay.publish.succeeded" not in events
    assert "BROKER_PASSWORD_SENTINEL" not in output.getvalue()
    assert before["lease_token"] not in output.getvalue()


@pytest.mark.parametrize(
    "scenario",
    [
        "idle",
        "pending",
        "unavailable",
        "conflict",
        "training",
        "pod-running",
        "pod-unknown",
        "pod-stopped",
        "pod-failed",
        "pod-fenced",
    ],
)
def test_control_health_counts_observed_failures_without_claiming_completion(
    components, output, monkeypatch, scenario
):
    from dataclasses import replace

    from bootstrap import ml_cli
    from src.application.training.supervisor import TrainingSupervisor
    from src.domain.ml import Conflict, Unavailable
    from src.domain.training.execution import ExecutionObservation
    from tests.ml.test_serving_runtime import deployment as fixture

    clock = [0.0]
    monkeypatch.setattr(runtime_logging, "monotonic", lambda: clock[0])
    monkeypatch.setenv("ML_LOG_HEALTH_INTERVAL_SECONDS", "1")
    pod = scenario.startswith("pod-")
    has_deployment = scenario not in {"idle", "training"}
    reconciled = []
    stop_outcomes = []
    value = fixture.__wrapped__()

    class Transaction:
        def __enter__(self):
            def execute(query):
                clock[0] = 2.0
                return SimpleNamespace(
                    mappings=lambda: SimpleNamespace(
                        all=lambda: [{"synthetic": True}] if has_deployment else []
                    )
                )

            return SimpleNamespace(execute=execute)

        def __exit__(self, *args):
            return False

    def monitor(*args):
        raise Unavailable("PRIVATE_TRAINING_DEPENDENCY")

    def reconcile(deployment):
        reconciled.append(deployment)
        if scenario == "unavailable":
            raise Unavailable("PRIVATE_SERVING_DEPENDENCY")
        if scenario == "conflict":
            raise Conflict("PRIVATE_FENCE_DETAIL")
        # A returned reconcile call can still mean pending; it does not prove activation.

    job = SimpleNamespace(
        job_id="synthetic-recovery-job",
        attempt_id="recovery-attempt",
        cancel_requested=False,
        deadline=float("inf"),
        phase="RUNNING",
        state="RUNNING",
    )
    claim = SimpleNamespace(job=job)

    def inspect(handle):
        if scenario == "pod-failed":
            raise Unavailable("PRIVATE_POD_DEPENDENCY")
        if scenario == "pod-fenced":
            raise Conflict("PRIVATE_FENCE_DETAIL")
        return ExecutionObservation(scenario.removeprefix("pod-").upper(), exit_code=1)

    supervisor = TrainingSupervisor(
        repository=SimpleNamespace(
            heartbeat=lambda _: job,
            stop=lambda _, code, *, confirmed: stop_outcomes.append((code, confirmed)),
        ),
        executor=SimpleNamespace(inspect=inspect, result=lambda _: None),
        registry=None,
        tracker=None,
        evaluator=None,
    )
    reference = json.dumps(
        {"execution_id": "exec-one", "directory": "/synthetic", "identity_json": "{}"}
    )
    runtime = SimpleNamespace(
        database=SimpleNamespace(transaction=Transaction, close=lambda: None),
        training=SimpleNamespace(
            expire_queued=lambda: None,
            recoverable=lambda _: [(claim, reference)] if pod or scenario == "training" else [],
        ),
        deployments=SimpleNamespace(),
        supervisor=lambda: supervisor if pod else SimpleNamespace(monitor=monitor),
    )
    monkeypatch.setattr(ml_cli, "configure_telemetry", lambda _: None)
    monkeypatch.setattr(ml_cli, "build_components", lambda _: runtime)
    monkeypatch.setattr(ml_cli, "serving_executor", lambda *_: None)
    monkeypatch.setattr(ml_cli, "deployment_from_row", lambda _: value)
    monkeypatch.setattr(
        ml_cli, "DeploymentController", lambda *args: SimpleNamespace(reconcile=reconcile)
    )
    settings = replace(components.settings, training_backend="pod") if pod else components.settings
    ml_cli.control(settings, once=True)
    (summary,) = [r for r in records(output) if r["event"] == "control.health.summary"]
    assert summary["iterations"] == 1
    assert summary["processed"] == int(has_deployment)  # Scanned rows, never a success count.
    assert summary["failures"] == int(
        scenario in {"unavailable", "conflict", "training", "pod-failed"}
    )
    assert reconciled == ([value] if has_deployment else [])
    if pod:
        recovery_rows = [
            row
            for row in records(output)
            if row["event"].startswith("training.recovery.")
            or row["event"] == "training.execution.stop_observed"
        ]
        expected_events = {
            "pod-running": ["training.recovery.observed"],
            "pod-unknown": ["training.recovery.observed", "training.execution.stop_observed"],
            "pod-stopped": [
                "training.recovery.observed",
                "training.execution.stop_observed",
                "training.recovery.completed",
            ],
            "pod-failed": ["training.recovery.pending"],
            "pod-fenced": ["training.recovery.claim_rejected"],
        }
        assert [row["event"] for row in recovery_rows] == [
            "training.recovery.claimed",
            *expected_events[scenario],
        ]
        for row in recovery_rows:
            assert row["job_id"] == job.job_id and row["attempt_id"] == job.attempt_id
            assert row["execution_id"] == "exec-one"
            assert row["request_id"] is None and "outbox_event_id" not in row
        assert stop_outcomes == {
            "pod-unknown": [("EXECUTION_UNCERTAIN", False)],
            "pod-stopped": [("TRAINING_FAILED", True)],
        }.get(scenario, [])
    assert not any(r.get("outcome") == "success" for r in records(output))
    assert not any(r["event"] == "deployment.route.activated" for r in records(output))
    assert "PRIVATE_" not in output.getvalue()


@pytest.mark.parametrize(
    "scenario,status,event,code",
    [
        ("unavailable", 503, "gateway.route.lookup.failed", "ROUTE_LOOKUP_FAILED"),
        ("missing", 404, "gateway.route.lookup.failed", "ROUTE_LOOKUP_FAILED"),
        ("inactive", 503, "gateway.route.inactive", "NO_ACTIVE_DEPLOYMENT"),
    ],
)
def test_gateway_initial_route_failures_preserve_http_and_safe_diagnostics(
    actor, output, monkeypatch, scenario, status, event, code
):
    import httpx
    from fastapi.testclient import TestClient

    from bootstrap import ml_gateway
    from src.api.prediction_docs import PREDICT_EXAMPLES
    from src.domain.deployments.models import Route
    from src.domain.ml import NotFound, Unavailable
    from tests.ml.test_api import Identity

    calls = []

    def route(tenant, endpoint):
        calls.append((tenant, endpoint))
        if scenario == "unavailable":
            raise Unavailable("Database is unavailable") from RuntimeError("SQL_PASSWORD_SENTINEL")
        if scenario == "missing":
            raise NotFound("Endpoint not found")
        return Route(tenant, endpoint, 1, None, 0)

    def forbidden_followup(*args):
        raise AssertionError("A failed initial route must not access deployment or upstream")

    monkeypatch.setattr(ml_gateway, "configure_telemetry", lambda _: None)
    app = ml_gateway.create_app(
        components=SimpleNamespace(
            deployments=SimpleNamespace(route=route, get=forbidden_followup)
        ),
        identity=Identity(actor),
        resolver=SimpleNamespace(resolve=forbidden_followup),
        transport=httpx.MockTransport(forbidden_followup),
    )
    with TestClient(app) as client:
        body = {**PREDICT_EXAMPLES["mlp"]["value"], "endpoint_id": "synthetic-quality"}
        response = client.post(
            "/api/v1/prediction/predict",
            json=body,
            headers={"Authorization": "Bearer owner", "X-Request-ID": "route-review"},
        )
    assert response.status_code == status
    assert calls == [(actor.tenant_id, "synthetic-quality")]
    diagnostics = [r for r in records(output) if r["event"] == event]
    assert len(diagnostics) == 1
    assert diagnostics[0]["error_code"] == code
    assert diagnostics[0]["endpoint_id"] == "synthetic-quality"
    assert diagnostics[0]["request_id"] == "route-review"
    assert diagnostics[0]["phase"] == "route_lookup"
    assert response.json()["request_id"] == response.headers["x-request-id"] == "route-review"
    assert "SQL_PASSWORD_SENTINEL" not in output.getvalue() + response.text


@pytest.mark.parametrize(
    ("failure", "expected"),
    [
        ("auth", "AUTHENTICATION_FAILURE"),
        ("denied", "AUTHORIZATION_FAILURE"),
        ("timeout", "DEPENDENCY_TIMEOUT"),
        ("connection", "CONNECTION_FAILURE"),
        ("unknown", "UNEXPECTED_ERROR"),
    ],
)
def test_mlflow_failure_uses_typed_evidence_and_re_raises(output, monkeypatch, failure, expected):
    import mlflow
    from mlflow.exceptions import MlflowException
    from mlflow.protos.databricks_pb2 import PERMISSION_DENIED, UNAUTHENTICATED
    from requests.exceptions import ConnectionError as RequestsConnectionError
    from requests.exceptions import Timeout

    from src.infrastructure.mlflow.tracking import MLflowExperimentTracker

    private = "https://PRIVATE_HOST/token=PRIVATE_TOKEN"
    error = {
        "auth": MlflowException(private, error_code=UNAUTHENTICATED),
        "denied": MlflowException(private, error_code=PERMISSION_DENIED),
        "timeout": Timeout(private),
        "connection": RequestsConnectionError(private),
        "unknown": RuntimeError(f"token expired at {private}"),
    }[failure]

    def reject(name):
        raise error

    monkeypatch.setattr(
        mlflow, "MlflowClient", lambda **kwargs: SimpleNamespace(get_experiment_by_name=reject)
    )
    with bind_job_context("job-one", "req-one"), pytest.raises(type(error)) as raised:
        MLflowExperimentTracker(private)
    assert raised.value is error
    (row,) = [row for row in records(output) if row["event"] == "mlflow.operation.failed"]
    assert row["phase"] == "experiment.lookup" and row["dependency"] == "mlflow"
    assert row["error_code"] == expected and row["elapsed_ms"] >= 0
    assert row["request_id"] == "req-one" and row["job_id"] == "job-one"
    assert "PRIVATE_" not in output.getvalue()


def test_mlflow_download_and_integrity_failures_are_distinct(output, monkeypatch, tmp_path):
    import mlflow
    from requests.exceptions import Timeout

    from src.domain.ml import MLError
    from src.infrastructure.serving.materializer import BundleMaterializer

    run_id = "a" * 32
    cache = tmp_path / ("b" * 64)
    materializer = BundleMaterializer(tmp_path, "https://example.test")
    error = Timeout("PRIVATE_ARTIFACT_URL")

    def download(*args):
        raise error

    monkeypatch.setattr(
        mlflow, "MlflowClient", lambda **kwargs: SimpleNamespace(download_artifacts=download)
    )
    with pytest.raises(Timeout) as raised:
        materializer.materialize(f"runs:/{run_id}/bundle", cache.name)
    assert raised.value is error and not cache.exists()
    cache.mkdir()
    with pytest.raises(MLError, match="Invalid EBM JSON contract"):
        materializer.materialize(f"runs:/{run_id}/bundle", cache.name)
    failures = [row for row in records(output) if row["event"] == "mlflow.operation.failed"]
    assert [(r["phase"], r["error_code"], r["run_id"]) for r in failures] == [
        ("artifact.download", "DEPENDENCY_TIMEOUT", run_id),
        ("artifact.verify", "ARTIFACT_VERIFICATION_FAILURE", run_id),
    ]
    assert "PRIVATE_ARTIFACT_URL" not in output.getvalue()


def test_tracking_termination_failure_preserves_terminal_sql(components, actor, intent, output):
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

    job = components.services.training.submit(actor, "tracking-fault", intent)
    command = SQLOutboxRepository(components.database).lease(1)[0].command
    supervisor = components.supervisor()
    error = RuntimeError("PRIVATE_TRACKING_SECRET")

    def reject(run_id, status):
        assert components.training.get(job.job_id).state == "SUCCEEDED"
        raise error

    supervisor.tracker.finish = reject
    with pytest.raises(RuntimeError) as raised:
        supervisor.execute(command)
    assert raised.value is error
    assert components.training.get(job.job_id).state == "SUCCEEDED"
    rows = [row for row in records(output) if row["job_id"] == job.job_id]
    events = [row["event"] for row in rows]
    assert events.index("training.attempt.finalized") < events.index(
        "training.tracking.finish_failed"
    )
    assert "training.finalize.failed" not in events
    assert "training.tracking.finished" not in events
    assert "PRIVATE_TRACKING_SECRET" not in output.getvalue()


def test_optional_unsupported_fields_do_not_break_failure_filter(output):
    from src.utils.logging import RepeatedFailureFilter

    handler = logging.getLogger("src").handlers[0]
    handler.addFilter(RepeatedFailureFilter())
    logging.getLogger("src.test").warning(
        "Operation remained pending",
        extra={
            "event": "operation.pending",
            "phase": ["PRIVATE_PHASE"],
            "elapsed_ms": float("nan"),
        },
    )
    (row,) = records(output)
    assert row["event"] == "operation.pending"
    assert "phase" not in row and "elapsed_ms" not in row


def test_local_serving_readiness_failure_does_not_assert_physical_stop(
    output, monkeypatch, tmp_path
):
    import httpx

    from src.infrastructure.deployment.local_serving import LocalServingExecutor
    from tests.ml.test_serving_runtime import deployment as fixture

    deployment = fixture.__wrapped__()
    from tests.ml.test_acceptance_failures import allow_test_runtime

    executor = LocalServingExecutor(tmp_path, authority=allow_test_runtime)
    directory = tmp_path / deployment.deployment_id
    directory.mkdir()
    import time

    (directory / "instance.json").write_text(
        json.dumps({"address": "http://127.0.0.1:8000", "created_at": time.time()})
    )

    def probe(*args, **kwargs):
        raise httpx.ReadTimeout("PRIVATE_READINESS_URL")

    monkeypatch.setattr(httpx, "get", probe)
    assert executor.ready(deployment) is False
    (row,) = records(output)
    assert row["event"] == "deployment.runtime.readiness_pending"
    assert row["error_code"] == "UPSTREAM_TIMEOUT"
    assert row["deployment_id"] == deployment.deployment_id
    assert row["generation"] == deployment.generation
    assert "stop_confirmed" not in row and "PRIVATE_READINESS_URL" not in output.getvalue()


@pytest.mark.asyncio
@pytest.mark.parametrize("recovery_raises", [False, True])
async def test_worker_recovers_another_job_without_inheriting_delivery_context(
    components, monkeypatch, output, recovery_raises
):
    from dataclasses import asdict
    from threading import get_ident

    from taskiq import TaskiqEvents

    from bootstrap import ml_worker
    from src.domain.training.execution import ExecutionHandle, ExecutionObservation
    from src.infrastructure.messaging import ml_topology

    command = TrainingCommand(
        "command-a",
        "job-a",
        "attempt-a",
        "a" * 64,
        context_json=json.dumps(
            {
                "x-request-id": "request-a",
                "traceparent": "00-" + "a" * 32 + "-" + "b" * 16 + "-01",
            }
        ),
    )
    claim = SimpleNamespace(
        job=SimpleNamespace(job_id="job-b", attempt_id="attempt-b"),
    )
    handle = ExecutionHandle("execution-b", "/synthetic", "{}")
    loop_thread = get_ident()
    inspections = []

    def inspect(execution):
        assert execution == handle
        assert get_ident() != loop_thread
        inspections.append(execution.execution_id)
        logging.getLogger("src.test").info(
            "Recovery inspection", extra={"event": "test.recovery.inspect"}
        )
        if recovery_raises:
            raise RuntimeError("PRIVATE_RECOVERY_SENTINEL")
        return ExecutionObservation("STOPPED", exit_code=1)

    supervisor = components.supervisor()
    supervisor.execute = lambda _: None
    supervisor.executor = SimpleNamespace(inspect=inspect, result=lambda _: None)
    supervisor.repository = SimpleNamespace(
        heartbeat=lambda _: SimpleNamespace(cancel_requested=False, deadline=float("inf")),
        stop=lambda *args, **kwargs: None,
    )

    class Broker:
        def __init__(self):
            self.callbacks = {}

        def on_event(self, event):
            def register(callback):
                self.callbacks[event] = callback
                return callback

            return register

        def task(self, **kwargs):
            def register(callback):
                self.delivery = callback
                return callback

            return register

    async def acknowledge(repository, delivered, store, ack):
        assert delivered == command
        if inspections:
            logging.getLogger("src.test").info(
                "Delivery resumed", extra={"event": "test.delivery.resumed"}
            )
            return {"job_id": command.job_id}
        return None

    broker = Broker()
    monkeypatch.setattr(ml_topology, "build_training_broker", lambda *args: broker)
    monkeypatch.setattr(ml_worker, "configure_telemetry", lambda _: None)
    monkeypatch.setattr(ml_worker.MLSettings, "from_env", lambda: components.settings)
    monkeypatch.setattr(
        ml_worker,
        "build_components",
        lambda _: SimpleNamespace(
            supervisor=lambda **kwargs: supervisor,
            training=SimpleNamespace(recoverable=lambda _: [(claim, json.dumps(asdict(handle)))]),
            database=SimpleNamespace(close=lambda: None),
        ),
    )
    monkeypatch.setattr(ml_worker, "acknowledge_terminal", acknowledge)
    ml_worker.build_broker()
    await broker.callbacks[TaskiqEvents.WORKER_STARTUP](None)
    try:
        assert await broker.delivery(asdict(command), SimpleNamespace(ack=None)) == {
            "job_id": "job-a"
        }
    finally:
        await broker.callbacks[TaskiqEvents.WORKER_SHUTDOWN](None)

    rows = records(output)
    recovered = [row for row in rows if row["job_id"] == "job-b"]
    expected = ["test.recovery.inspect"]
    if recovery_raises:
        expected += ["training.monitor.failed", "training.reconciliation.pending"]
    else:
        expected += ["training.execution.stop_observed"]
    assert [row["event"] for row in recovered] == expected
    for row in recovered:
        assert row["attempt_id"] == "attempt-b" and row["execution_id"] == "execution-b"
        assert row["request_id"] is None and "outbox_event_id" not in row
        assert row["trace_id"] is None and row["span_id"] is None
    delivered = next(row for row in rows if row["event"] == "training.delivery.received")
    resumed = next(row for row in rows if row["event"] == "test.delivery.resumed")
    assert resumed["trace_id"] == "a" * 32 and delivered["span_id"] is not None
    for key in ("job_id", "attempt_id", "outbox_event_id", "request_id", "trace_id", "span_id"):
        assert resumed[key] == delivered[key]
    assert resumed["job_id"] == "job-a" and resumed["request_id"] == "request-a"
    assert resumed["attempt_id"] == "attempt-a" and resumed["outbox_event_id"] == "command-a"
    assert "PRIVATE_RECOVERY_SENTINEL" not in output.getvalue()
