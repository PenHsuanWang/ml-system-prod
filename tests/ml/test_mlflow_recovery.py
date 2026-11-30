"""Tracking durability tests, including an opt-in real MLflow server."""

import json
import os
import subprocess
import sys
import time
from dataclasses import replace
from uuid import uuid4

import pytest

from src.domain.ml import Conflict
from src.domain.training.execution import ExecutionHandle
from src.infrastructure.mlflow.finalization import MLflowFinalization
from src.infrastructure.mlflow.tracking import MLflowExperimentTracker
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.persistence.tracking_operations import row
from tests.ml.test_model_governance import evidence


def test_tracking_configuration_is_lazy_and_validated(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("Adapter construction attempted remote I/O")

    monkeypatch.setattr(MLflowTransport, "call", forbidden)
    assert MLflowExperimentTracker("http://127.0.0.1:1").store_id
    with pytest.raises(ValueError, match="explicit HTTP"):
        MLflowExperimentTracker("https://embedded@example.invalid/")


@pytest.mark.parametrize(
    "field", ["tenant_id", "registered_name", "version", "run_id", "artifact_ref", "binding_digest"]
)
def test_binding_replay_compares_all_origin_fields(components, actor, intent, field):
    binding, _, _ = evidence(components, actor, intent)
    assert components.registry.save_binding(replace(binding, binding_id=uuid4().hex)) == binding
    with pytest.raises(Conflict, match="different model origin"):
        components.registry.save_binding(replace(binding, **{field: "other"}))
    assert components.registry.get_model(actor, binding.binding_id) == binding


def test_real_mlflow_durable_recovery(components, actor, intent, monkeypatch):
    from mlflow import MlflowClient

    url = os.getenv("ML_TEST_TRACKING_RECOVERY_URI")
    if not url:
        if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
            pytest.fail("Required MLflow qualification needs a disposable HTTP server")
        pytest.skip("Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server")
    from bootstrap.ml_wiring import build_components

    settings = replace(components.settings, tracker_backend="mlflow", tracking_uri=url)
    runtime = build_components(settings)
    supervisor = runtime.supervisor()
    tracking = supervisor.tracking
    assert isinstance(tracking, MLflowFinalization)
    adapter = tracking.tracker
    remote = MlflowClient(tracking_uri=url, registry_uri=url)
    transport = MLflowTransport.call
    pending = ["run.create", "model_version.create", "artifact.download"]
    calls: list[str] = []

    def intercept(self, operation, *args, **kwargs):
        calls.append(operation)
        if pending and operation == pending[0]:
            pending.pop(0)
            if operation in {"run.create", "model_version.create"}:
                transport(self, operation, *args, **kwargs)
            raise RemoteFailure("DEPENDENCY_TIMEOUT")
        return transport(self, operation, *args, **kwargs)

    monkeypatch.setattr(MLflowTransport, "call", intercept)
    job = runtime.services.training.submit(actor, "mlflow-recovery", intent)
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    try:
        with pytest.raises(RemoteFailure, match="operation could not be completed"):
            supervisor.execute(command)
        original = runtime.training.attempt_result(job.job_id, job.attempt_id)
        assert original is not None
        for _ in range(2):
            (claim, execution) = runtime.training.recoverable(-1)[0]
            with pytest.raises(RemoteFailure, match="operation could not be completed"):
                supervisor.monitor(claim, ExecutionHandle(**json.loads(execution)))
            assert runtime.training.attempt_result(job.job_id, job.attempt_id) == original
        (claim, execution) = runtime.training.recoverable(-1)[0]
        supervisor.monitor(claim, ExecutionHandle(**json.loads(execution)))
        completed = runtime.training.get(job.job_id)
        assert completed.state == "SUCCEEDED"
        binding = runtime.registry.get_model(actor, completed.model_binding_id)
        (evaluated,) = runtime.registry.list_evaluations(binding.binding_id)
        assert evaluated.decision == "APPROVED_BY_POLICY"
        assert remote.get_run(binding.run_id).info.status == "RUNNING"
        assert calls.count("run.create") == calls.count("model_version.create") == 1
        assert calls.count("upload") == 1
        with runtime.database.transaction() as connection:
            finish = row(connection, job.attempt_id, "FINISH")
            assert finish["state"] == "PENDING"
            assert json.loads(finish["evidence"])["evaluation_id"] == evaluated.evaluation_id
        # A terminal replay never retrains or repeats registration.
        supervisor.execute(command)
        assert calls.count("run.create") == calls.count("model_version.create") == 1
        assert remote.get_run(binding.run_id).info.status == "RUNNING"

        def failed_finish(self, operation, *args, **kwargs):
            if operation == "run.terminate":
                raise RemoteFailure("DEPENDENCY_UNAVAILABLE")
            return transport(self, operation, *args, **kwargs)

        monkeypatch.setattr(MLflowTransport, "call", failed_finish)
        supervisor.reconcile_tracking()
        with runtime.database.transaction() as connection:
            finish = row(connection, job.attempt_id, "FINISH")
            assert finish["state"] == "PENDING" and finish["tries"] == 1
        time.sleep(2.1)
        state = {
            **os.environ,
            "ML_DATABASE_URL": settings.database_url,
            "ML_TRACKER_BACKEND": "mlflow",
            "ML_TRACKING_URI": url,
            "ML_ARTIFACT_ROOT": str(settings.artifact_root),
            "ML_DATASET_ROOT": str(settings.dataset_root),
            "ML_EXECUTION_ROOT": str(settings.execution_root),
        }
        started = time.monotonic()
        child = subprocess.run(
            [sys.executable, "-m", "bootstrap.ml_cli", "control", "--once"],
            env=state,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=50,
        )
        assert child.returncode == 0
        assert remote.get_run(binding.run_id).info.status == "FINISHED"
        with runtime.database.transaction() as connection:
            assert row(connection, job.attempt_id, "FINISH")["state"] == "DONE"
        runs = remote.search_runs([adapter._experiment], f"tags.attempt_id = '{job.attempt_id}'")
        versions = [
            version
            for version in remote.search_model_versions(f"name = '{binding.registered_name}'")
            if version.tags.get("attempt_id") == job.attempt_id
        ]
        assert len(runs) == len(versions) == 1
        if path := os.getenv("ML_TEST_TRACKING_RECOVERY_EVIDENCE"):
            from pathlib import Path

            Path(path).write_text(
                json.dumps(
                    {
                        "job_id": job.job_id,
                        "attempt_id": job.attempt_id,
                        "run_id": binding.run_id,
                        "model_version": binding.version,
                        "manifest_digest": binding.manifest_digest,
                        "job_state": completed.state,
                        "evaluation": evaluated.decision,
                        "sync_before": "PENDING",
                        "sync_after": "DONE",
                        "run_before": "RUNNING",
                        "run_after": "FINISHED",
                        "remote_run_count": len(runs),
                        "remote_version_count": len(versions),
                        "training_attempt_count": len(runtime.training.attempts(job.job_id)),
                        "restart_sync_seconds": time.monotonic() - started,
                    },
                    indent=2,
                )
                + "\n"
            )
    finally:
        runtime.database.close()


def _sql_result(components, actor, intent, *, managed=True):
    from src.domain.model_registry.models import Evaluation, ModelBinding
    from src.infrastructure.persistence.tracking_operations import TrackingJournal

    job = components.services.training.submit(actor, "result", intent)
    command = SQLOutboxRepository(components.database).lease(1)[0].command
    claim = components.training.claim(command)
    run = uuid4().hex
    binding = components.registry.save_binding(
        ModelBinding(
            uuid4().hex,
            actor.tenant_id,
            job.attempt_id,
            "tenant-synthetic",
            "1",
            run,
            f"runs:/{run}/bundle",
            "a" * 64,
            "b" * 64,
        )
    )
    evaluation = components.registry.save_evaluation(
        Evaluation(
            uuid4().hex,
            binding.binding_id,
            binding.manifest_digest,
            "c" * 64,
            "policy",
            "version",
            "APPROVED_BY_POLICY",
            "{}",
            "d" * 64,
        )
    )
    if managed:
        journal = TrackingJournal(components.training, claim, "e" * 64)
        journal.begin()
        assert journal.dispatch("RUN", "f" * 64)
        assert not journal.dispatch("RUN", "f" * 64)
        journal.confirm("RUN", "f" * 64, run)
        journal.confirm("VERSION", "0" * 64, "1")
    return claim, binding, evaluation


@pytest.mark.parametrize("fault", ["rollback", "cancel"])
def test_sql_success_and_tracking_intent_share_transaction(components, actor, intent, fault):
    from sqlalchemy import event

    claim, binding, evaluation = _sql_result(components, actor, intent)
    engine = components.database.engine

    def interrupt(_conn, _cursor, statement, *_args):
        if statement.startswith("INSERT INTO mlflow_tracking_operations"):
            raise RuntimeError("after obligation INSERT")

    if fault == "cancel":
        components.training.cancel(claim.job.job_id, actor)
    else:
        event.listen(engine, "after_cursor_execute", interrupt)
    try:
        with pytest.raises(Conflict if fault == "cancel" else RuntimeError):
            components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    finally:
        if fault == "rollback":
            event.remove(engine, "after_cursor_execute", interrupt)
    assert components.training.get(claim.job.job_id).state != "SUCCEEDED"
    with components.database.transaction() as connection:
        assert row(connection, claim.job.attempt_id, "FINISH") is None


def test_tracking_sync_fences_distinct_leases_and_retains_exhausted_intent(
    components, actor, intent
):
    from concurrent.futures import ThreadPoolExecutor

    from sqlalchemy import update

    from src.infrastructure.persistence.ml_database import tracking_operations
    from src.infrastructure.persistence.tracking_operations import MAX_TRIES, SQLTrackingSync
    from src.infrastructure.persistence.tracking_operations import operation as predicate

    claim, binding, evaluation = _sql_result(components, actor, intent)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    sync = SQLTrackingSync(components.database, "e" * 64)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = tuple(pool.map(lambda _: sync.claim(), range(2)))
    (first,) = [result for result in results if result is not None]
    with components.database.transaction() as connection:
        connection.execute(
            update(tracking_operations)
            .where(predicate(claim.job.attempt_id, "FINISH"))
            .values(lease_until=0, tries=MAX_TRIES - 1)
        )
    last = sync.claim()
    assert last is not None and last.token != first.token
    assert not sync.complete(first)
    assert sync.complete(last, "DEPENDENCY_TIMEOUT", retryable=True)
    assert sync.claim() is None
    with components.database.transaction() as connection:
        operation = row(connection, claim.job.attempt_id, "FINISH")
        assert operation["state"] == "BLOCKED" and operation["remote_id"] == binding.run_id
    assert components.training.get(claim.job.job_id).state == "SUCCEEDED"


@pytest.mark.parametrize("wrong_source", [False, True])
def test_historical_recovery_requires_verified_model_origin(
    components, actor, intent, monkeypatch, wrong_source
):
    claim, binding, evaluation = _sql_result(components, actor, intent, managed=False)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    adapter = MLflowExperimentTracker("http://127.0.0.1:1")
    recovery = MLflowFinalization(adapter, components.training)
    dataset = json.loads(claim.job.spec_json)["dataset"]
    tags = {
        "attempt_id": claim.job.attempt_id,
        "training_job_id": claim.job.job_id,
        "spec_digest": claim.job.spec_digest,
        "dataset_version": dataset["version"],
        "dataset_digest": dataset["content_digest"],
    }

    def read(operation, *args, **kwargs):
        if operation == "experiment.lookup":
            return {"id": "1", "name": "ml-training", "stage": "active"}
        if operation == "run.get":
            return {
                "run_id": binding.run_id,
                "status": "RUNNING",
                "lifecycle": "active",
                "experiment_id": "1",
                "tags": tags,
                "artifact_uri": "mlflow-artifacts:/test",
            }
        assert operation == "model_version.lookup"
        return {
            "more": False,
            "items": [
                {
                    "version": binding.version,
                    "name": binding.registered_name,
                    "run_id": binding.run_id,
                    "source": "mlflow-artifacts:/wrong" if wrong_source else binding.artifact_ref,
                    "status": "READY",
                    "tags": {**tags, "manifest_digest": binding.manifest_digest},
                }
            ],
        }

    monkeypatch.setattr(adapter.transport, "call", read)
    if wrong_source:
        with pytest.raises(Conflict, match="version origin"):
            recovery.enroll_historical(claim.job.job_id, evaluation.evaluation_id, adapter.store_id)
    else:
        recovery.enroll_historical(claim.job.job_id, evaluation.evaluation_id, adapter.store_id)
        recovery.enroll_historical(claim.job.job_id, evaluation.evaluation_id, adapter.store_id)
    with components.database.transaction() as connection:
        saved = row(connection, claim.job.attempt_id, "FINISH")
    assert (saved is None) == wrong_source


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        (401, "AUTHENTICATION_FAILURE"),
        (403, "AUTHORIZATION_FAILURE"),
        (429, "RATE_LIMITED"),
        (503, "DEPENDENCY_UNAVAILABLE"),
        (0, "DEPENDENCY_TIMEOUT"),
    ],
)
def test_real_sdk_http_failures_are_bounded_and_sanitized(monkeypatch, status, expected):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    requests = []

    class Endpoint(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            if status == 0:
                time.sleep(3)
                return
            body = json.dumps(
                {
                    "error_code": "INTERNAL_ERROR",
                    "message": "private-test-marker",
                }
            ).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Retry-After", "200")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    monkeypatch.setenv("MLFLOW_HTTP_REQUEST_TIMEOUT", "1")
    monkeypatch.setenv("MLFLOW_HTTP_REQUEST_MAX_RETRIES", "9")
    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            transport = MLflowTransport(f"http://127.0.0.1:{server.server_port}")
            begin = time.monotonic()
            with pytest.raises(RemoteFailure) as failure:
                transport.call("experiment.lookup", "synthetic")
            assert failure.value.code == expected
            assert "private-test-marker" not in str(failure.value)
            assert len(requests) == 1 and time.monotonic() - begin < 10
        finally:
            server.shutdown()
            thread.join(timeout=6)
