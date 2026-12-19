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
from src.infrastructure.mlflow.transport import MLflowTransport, NotDispatched, RemoteFailure
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.persistence.tracking_operations import row
from tests.ml.test_model_governance import evidence
from tests.ml.tracking_fixture import require_tracking_server, verify_experiment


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


def test_real_mlflow_durable_recovery(components, actor, intent, monkeypatch, tmp_path):
    from mlflow import MlflowClient

    url = require_tracking_server()
    from bootstrap.ml_wiring import build_components
    from tests.ml.serving_fixture import (
        control_exit_message,
        disposable_sql_urls,
        local_control_environment,
    )

    _, _, serving_reader = disposable_sql_urls(
        required=os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1"
    )
    settings = replace(components.settings, tracker_backend="mlflow", tracking_uri=url)
    runtime = build_components(settings)
    supervisor = runtime.supervisor()
    tracking = supervisor.tracking
    assert isinstance(tracking, MLflowFinalization)
    adapter = tracking.tracker
    remote = MlflowClient(tracking_uri=url, registry_uri=url)
    transport = MLflowTransport.call
    pending = [
        "run.create",
        "metrics",
        "metrics",
        "upload",
        "model_version.create",
        "artifact.download",
    ]
    calls: list[str] = []
    metric_commits: list[int] = []
    fits = []
    launch = supervisor.executor.launch
    prelaunch_failure = True

    def count_fit(*args, **kwargs):
        fits.append(1)
        return launch(*args, **kwargs)

    def intercept(self, operation, *args, **kwargs):
        nonlocal prelaunch_failure
        calls.append(operation)
        if prelaunch_failure and operation == "run.create":
            prelaunch_failure = False

            def refuse_exec(*args, **kwargs):
                raise FileNotFoundError(2, "synthetic exec failure", sys.executable)

            with monkeypatch.context() as scoped:
                scoped.setattr(subprocess, "Popen", refuse_exec)
                return transport(self, operation, *args, **kwargs)
        if pending and operation == pending[0]:
            pending.pop(0)
            if operation == "metrics":
                run_id, timestamp, points, params = args
                if not metric_commits:
                    assert len(points) == 8 and len(params) == 15
                    points = points[:4]
                else:
                    assert len(points) == 4 and not params
                transport(self, operation, run_id, timestamp, points, params, **kwargs)
                metric_commits.append(
                    sum(
                        len(remote.get_metric_history(run_id, key))
                        for key in ("loss", "validation_accuracy")
                    )
                )
            elif operation in {"run.create", "upload", "model_version.create"}:
                transport(self, operation, *args, **kwargs)
            raise RemoteFailure("DEPENDENCY_TIMEOUT")
        return transport(self, operation, *args, **kwargs)

    monkeypatch.setattr(MLflowTransport, "call", intercept)
    monkeypatch.setattr(supervisor.executor, "launch", count_fit)
    request = json.loads(intent)
    request["training"]["epochs"] = 4
    job = runtime.services.training.submit(actor, "mlflow-recovery", json.dumps(request))
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    try:
        with pytest.raises(NotDispatched, match="operation could not be completed"):
            supervisor.execute(command)
        with runtime.database.transaction() as connection:
            assert row(connection, job.attempt_id, "RUN")["state"] == "NOT_DISPATCHED"
        original = runtime.training.attempt_result(job.job_id, job.attempt_id)
        assert original is not None
        for _ in range(len(pending)):
            (claim, execution) = runtime.training.recoverable(-1)[0]
            with pytest.raises(RemoteFailure, match="operation could not be completed"):
                supervisor.monitor(claim, ExecutionHandle(**json.loads(execution)))
            assert runtime.training.attempt_result(job.job_id, job.attempt_id) == original
        (claim, execution) = runtime.training.recoverable(-1)[0]
        supervisor.monitor(claim, ExecutionHandle(**json.loads(execution)))
        completed = runtime.training.get(job.job_id)
        assert completed.state == "SUCCEEDED"
        binding = runtime.registry.get_model(actor, completed.model_binding_id)
        assert runtime.registry.list_models(actor) == (binding,)
        (evaluated,) = runtime.registry.list_evaluations(binding.binding_id)
        assert evaluated.decision == "APPROVED_BY_POLICY"
        assert remote.get_run(binding.run_id).info.status == "RUNNING"
        assert calls.count("run.create") == 2 and calls.count("model_version.create") == 1
        assert calls.count("upload") == 2
        assert metric_commits == [4, 8] and calls.count("metrics") == 2
        assert len(fits) == 1
        experiment = verify_experiment(remote, runtime, completed, binding, parameter_count=15)
        params = remote.get_run(binding.run_id).data.params
        assert params["training.epochs"] == "4" and params["training.learning_rate"] == "0.01"
        assert params["model.hidden_units"] == "[16,8]"
        with runtime.database.transaction() as connection:
            finish = row(connection, job.attempt_id, "FINISH")
            assert finish["state"] == "PENDING"
            assert json.loads(finish["evidence"])["evaluation_id"] == evaluated.evaluation_id
        # A terminal replay never retrains or repeats registration.
        supervisor.execute(command)
        assert calls.count("run.create") == 2 and calls.count("model_version.create") == 1
        assert calls.count("metrics") == 2 and len(fits) == 1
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
            env=local_control_environment(state, serving_reader),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=50,
        )
        assert child.returncode == 0, control_exit_message(child.returncode, child.stderr)
        assert remote.get_run(binding.run_id).info.status == "FINISHED"
        with runtime.database.transaction() as connection:
            assert row(connection, job.attempt_id, "FINISH")["state"] == "DONE"
        restart_sync_seconds = time.monotonic() - started
        runs = remote.search_runs([adapter._experiment], f"tags.attempt_id = '{job.attempt_id}'")
        versions = [
            version
            for version in remote.search_model_versions(f"name = '{binding.registered_name}'")
            if version.tags.get("attempt_id") == job.attempt_id
        ]
        assert len(runs) == len(versions) == 1
        outage = predict_with_tracking_outage(
            runtime, actor, binding, evaluated, monkeypatch, tmp_path
        )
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
                        "sql_binding_count": len(runtime.registry.list_models(actor)),
                        "training_attempt_count": len(runtime.training.attempts(job.job_id)),
                        "fit_count": len(fits),
                        "experiment": experiment,
                        "history_points_after_ambiguous_writes": metric_commits,
                        **outage,
                        "restart_sync_seconds": restart_sync_seconds,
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
    (first,) = [claim for claim, blocked in results if claim is not None and not blocked]
    with components.database.transaction() as connection:
        connection.execute(
            update(tracking_operations)
            .where(predicate(claim.job.attempt_id, "FINISH"))
            .values(lease_until=0, tries=MAX_TRIES - 1)
        )
    last, blocked = sync.claim()
    assert not blocked and last is not None and last.token != first.token
    assert sync.complete(first) is None
    assert sync.complete(last, "DEPENDENCY_TIMEOUT", retryable=True) == "BLOCKED"
    assert sync.claim() == (None, False)
    with components.database.transaction() as connection:
        operation = row(connection, claim.job.attempt_id, "FINISH")
        assert operation["state"] == "BLOCKED" and operation["remote_id"] == binding.run_id
    assert components.training.get(claim.job.job_id).state == "SUCCEEDED"


@pytest.mark.parametrize("wrong_source", [False, True])
@pytest.mark.parametrize("cli", [False, True])
def test_historical_recovery_requires_verified_model_origin(
    components, actor, intent, monkeypatch, wrong_source, cli
):
    claim, binding, evaluation = _sql_result(components, actor, intent, managed=False)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    uri = "https://runtime.example.invalid" if cli else "http://127.0.0.1:1"
    adapter = MLflowExperimentTracker(uri)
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

    if cli:
        from bootstrap import mlflow_recovery
        from src.infrastructure.mlflow import auth

        config = auth.AuthConfig(
            oauth_endpoint=uri + "/oauth",
            jwt_endpoint=uri + "/jwt",
            client_id="synthetic-writer",
            secret_file=components.settings.artifact_root.absolute() / "writer-secret",
        )
        settings = replace(
            components.settings,
            tracking_uri=uri,
            tracker_backend="mlflow",
            mlflow_writer_auth=config,
        )

        def exchange(configuration, _):
            assert configuration["client_id"] == "synthetic-writer"
            return auth._Issued("synthetic-recovery-writer", 120)

        def invoke(self, operation, args, deadline, timeout, authentication, lease, guard):
            assert self.uri == uri and lease.token == "synthetic-recovery-writer"
            return read(operation, *args)

        monkeypatch.setattr(mlflow_recovery.MLSettings, "from_env", lambda: settings)
        monkeypatch.setattr(auth, "_run_exchange", exchange)
        monkeypatch.setattr(MLflowTransport, "_invoke", invoke)
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "mlflow_recovery",
                "--job-id",
                claim.job.job_id,
                "--evaluation-id",
                evaluation.evaluation_id,
                "--approved-store-id",
                adapter.store_id,
            ],
        )
        if wrong_source:
            with pytest.raises(SystemExit) as failure:
                mlflow_recovery.main()
            assert failure.value.code == 1
        else:
            mlflow_recovery.main()
        with components.database.transaction() as connection:
            witness = row(connection, claim.job.attempt_id, "FINISH")
            assert (witness is None) == wrong_source
        return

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


def predict_with_tracking_outage(
    runtime, actor, binding, evaluation, monkeypatch, tmp_path, *, tracking_context=None
):
    """Exercise cold activation, loaded inference across outage, and cached offline startup."""
    from src.application.deployments.service import DeploymentController
    from src.infrastructure.deployment.endpoints import LocalEndpointResolver
    from src.infrastructure.deployment.local_serving import LocalServingExecutor
    from src.infrastructure.serving.materializer import BundleMaterializer
    from tests.ml.serving_fixture import authenticated_gateway, await_condition
    from tests.ml.tracking_fixture import tracking_proxy

    settings = runtime.settings
    repo = runtime.deployments
    approval = runtime.services.registry.approve(
        actor, binding.binding_id, evaluation.evaluation_id, "dev"
    )
    root = settings.execution_root / "serving"
    executor = LocalServingExecutor(root, authority=repo.runtime_guard)
    controller = DeploymentController(repo, executor, rollout_deadline=executor.rollout_deadline)
    resolver = LocalEndpointResolver(root)

    def activate(candidate):
        current = repo.get(actor, candidate.deployment_id)
        if current.state == "ACTIVE":
            return current
        controller.reconcile(current)
        return None

    def deploy(endpoint):
        return runtime.services.deployments.create(
            actor, endpoint, binding.binding_id, approval.approval_id
        )

    def predict(client, target):
        response = client.post(
            "/api/v1/prediction/predict",
            json={
                "endpoint_id": target.endpoint_id,
                "instances": [{"features": {"sensor_a": 1.0, "sensor_b": 1.0}}],
            },
        )
        assert response.status_code == 200 and response.json()["predictions"]
        assert response.json()["provenance"]["model_version"] == binding.version
        return response

    try:
        with (
            authenticated_gateway(settings, actor, monkeypatch, tmp_path, required=True) as client,
            monkeypatch.context() as scoped,
        ):
            cold = tmp_path / "cold-serving-cache"
            tracking_context = tracking_context or tracking_proxy(settings.tracking_uri)
            with tracking_context as (tracking_uri, reads):
                scoped.setenv("ML_TRACKER_BACKEND", "mlflow")
                scoped.setenv("ML_TRACKING_URI", tracking_uri)
                scoped.setenv("ML_ARTIFACT_ROOT", str(cold))
                requested = deploy("tracking-outage")
                active = await_condition(lambda: activate(requested))
                route = repo.route(actor.tenant_id, active.endpoint_id)
                instance = resolver.instance(active)
                process = executor._processes[active.deployment_id]
                before = predict(client, active)
                assert "artifact" in reads
                assert (cold / binding.manifest_digest / "manifest.json").is_file()
            # The exact endpoint used by the loaded Serving child is now closed.
            with pytest.raises(RemoteFailure) as failure:
                MLflowTransport(tracking_uri).call("experiment.lookup", "ml-training")
            assert failure.value.code == "CONNECTION_FAILURE"
            after = predict(client, active)
            assert after.json()["provenance"] == before.json()["provenance"]
            assert repo.route(actor.tenant_id, active.endpoint_id) == route
            assert resolver.instance(active) == instance
            assert executor._processes[active.deployment_id] is process and process.poll() is None

            uncached = tmp_path / "unavailable-cache"
            with pytest.raises(RemoteFailure) as unavailable:
                BundleMaterializer(uncached, tracking_uri).materialize(
                    binding.artifact_ref, binding.manifest_digest
                )
            assert unavailable.value.code == "CONNECTION_FAILURE"
            assert not (uncached / binding.manifest_digest).exists()

            # A separate authorized generation can use the verified cache offline.
            cached = deploy("tracking-cached-offline")
            cold.chmod(0o500)
            try:
                loaded = await_condition(lambda: activate(cached))
                cached_response = predict(client, loaded)
            finally:
                cold.chmod(0o700)
            return {
                "gateway_http_before_and_after_outage": [before.status_code, after.status_code],
                "route_revision": route.revision,
                "deployment_id": active.deployment_id,
                "approved_model_binding_id": binding.binding_id,
                "identical_model_provenance": True,
                "unchanged_runtime_id": instance.runtime_id,
                "unchanged_runtime_pid": process.pid,
                "uncached_artifact_failed_closed": True,
                "cached_offline_startup_http": cached_response.status_code,
            }
    finally:
        for child in executor._processes.values():
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)


def test_process_exit_immediately_after_success_leaves_pending_obligation(
    components, actor, intent
):
    from dataclasses import asdict

    claim, binding, evaluation = _sql_result(components, actor, intent)
    child = """
import json, os, sys
from src.domain.training.models import Claim, Job
from src.infrastructure.persistence.ml_database import Database
from src.infrastructure.persistence.ml_training import SQLTrainingRepository
record, binding, evaluation = json.load(sys.stdin)
repository = SQLTrainingRepository(Database(os.environ["ML_TEST_DURABLE_DATABASE_URL"]))
repository.finish(Claim(Job(**record["job"]), record["owner_token"]), binding, evaluation)
os._exit(89)
"""
    result = subprocess.run(
        [sys.executable, "-c", child],
        input=json.dumps([asdict(claim), binding.binding_id, evaluation.evaluation_id]),
        text=True,
        env={
            **os.environ,
            "ML_TEST_DURABLE_DATABASE_URL": components.settings.database_url,
        },
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=10,
    )
    assert result.returncode == 89
    assert components.training.get(claim.job.job_id).state == "SUCCEEDED"
    with components.database.transaction() as connection:
        assert row(connection, claim.job.attempt_id, "FINISH")["state"] == "PENDING"


@pytest.mark.parametrize("response", ["duplicate", "hidden", "wrong_lineage"])
def test_ambiguous_run_never_dispatches_another_mutation(
    components, actor, intent, monkeypatch, response
):
    from src.domain.ml import TransientDependency, digest
    from src.infrastructure.persistence.tracking_operations import TrackingJournal

    job = components.services.training.submit(actor, "run-uncertainty", intent)
    claim = components.training.claim(SQLOutboxRepository(components.database).lease(1)[0].command)
    adapter = MLflowExperimentTracker("http://127.0.0.1:1")
    tracker = MLflowFinalization(adapter, components.training).begin(claim)
    tags = {"training_job_id": job.job_id, "spec_digest": job.spec_digest}
    TrackingJournal(components.training, claim, adapter.store_id).dispatch(
        "RUN", digest(["1", {**tags, "attempt_id": job.attempt_id}])
    )
    observed = {
        "run_id": uuid4().hex,
        "experiment_id": "1",
        "status": "RUNNING",
        "lifecycle": "active",
        "tags": {**tags, "attempt_id": job.attempt_id},
    }
    if response == "wrong_lineage":
        observed["tags"]["spec_digest"] = "wrong"

    def observe(operation, *args, **kwargs):
        if operation == "experiment.lookup":
            return {"id": "1", "name": "ml-training", "stage": "active"}
        assert operation == "run.lookup"
        size = {"duplicate": 2, "hidden": 0, "wrong_lineage": 1}[response]
        return {"more": False, "items": [observed] * size}

    monkeypatch.setattr(adapter.transport, "call", observe)
    with pytest.raises(TransientDependency if response == "hidden" else Conflict):
        tracker.start(job.attempt_id, tags)
    with components.database.transaction() as connection:
        saved = row(connection, job.attempt_id, "RUN")
        assert saved["state"] == "DISPATCH_POSSIBLE" and saved["remote_id"] is None


def test_lost_termination_reply_is_verified_without_overwrite(monkeypatch):
    adapter = MLflowExperimentTracker("http://127.0.0.1:1")
    attempt = uuid4().hex
    tags = {"attempt_id": attempt, "training_job_id": "job", "spec_digest": "digest"}
    actual = {"run_id": uuid4().hex, "lifecycle": "active", "tags": tags, "status": "RUNNING"}
    writes = []

    def response(operation, *args, **kwargs):
        if operation == "run.get":
            return actual.copy()
        assert operation == "run.terminate"
        writes.append(args)
        actual["status"] = "FINISHED"
        raise RemoteFailure("DEPENDENCY_TIMEOUT")

    monkeypatch.setattr(adapter.transport, "call", response)
    with pytest.raises(RemoteFailure):
        adapter.terminate(actual["run_id"], tags, time.time() + 30)
    adapter.terminate(actual["run_id"], tags, time.time() + 30)
    actual["status"] = "KILLED"
    with pytest.raises(Conflict, match="conflicting terminal state"):
        adapter.terminate(actual["run_id"], tags, time.time() + 30)
    assert writes == [(actual["run_id"], "FINISHED")]


@pytest.mark.parametrize("kind", ["RUN", "VERSION"])
def test_invalid_local_configuration_does_not_consume_dispatch(
    components, actor, intent, monkeypatch, kind
):
    job = components.services.training.submit(actor, "configuration", intent)
    claim = components.training.claim(SQLOutboxRepository(components.database).lease(1)[0].command)
    adapter = MLflowExperimentTracker("http://127.0.0.1:1")
    tracker = MLflowFinalization(adapter, components.training).begin(claim)
    monkeypatch.setenv("MLFLOW_HTTP_REQUEST_TIMEOUT", "invalid")
    with pytest.raises(NotDispatched) as error:
        tracker._create(kind, "a" * 64, "run.create")
    assert error.value.code == "LOCAL_CONFIGURATION_INVALID"
    with components.database.transaction() as connection:
        assert row(connection, job.attempt_id, kind) is None


@pytest.mark.parametrize("guard", ["expired", "stale", "identity"])
def test_non_dispatch_reauthorization_still_requires_current_identity(
    components, actor, intent, guard
):
    from sqlalchemy import update

    from src.infrastructure.persistence.ml_database import jobs
    from src.infrastructure.persistence.tracking_operations import TrackingJournal

    job = components.services.training.submit(actor, "non-dispatch", intent)
    claim = components.training.claim(SQLOutboxRepository(components.database).lease(1)[0].command)
    journal = TrackingJournal(components.training, claim, "a" * 64)
    journal.begin()
    assert journal.dispatch("VERSION", "b" * 64)
    journal.record_non_dispatch("VERSION", "b" * 64)
    journal.check_new_version("b" * 64)
    fingerprint = "b" * 64
    if guard == "expired":
        with components.database.transaction() as connection:
            connection.execute(
                update(jobs).where(jobs.c.id == job.job_id).values(deadline=time.time() - 1)
            )
    elif guard == "stale":
        components.training.prepare_execution(claim, "{}")
        [(replacement, _)] = components.training.recoverable(-1)
        assert replacement.owner_token != claim.owner_token
    else:
        fingerprint = "c" * 64
    with pytest.raises(Conflict):
        journal.dispatch("VERSION", fingerprint)
    with components.database.transaction() as connection:
        assert row(connection, job.attempt_id, "VERSION")["state"] == "NOT_DISPATCHED"


@pytest.mark.parametrize(
    ("http_status", "sdk_status", "expected"),
    [
        (503, "PERMISSION_DENIED", "DEPENDENCY_UNAVAILABLE"),
        (429, "INVALID_PARAMETER_VALUE", "RATE_LIMITED"),
        (401, "TEMPORARILY_UNAVAILABLE", "AUTHENTICATION_FAILURE"),
        (403, "UNAUTHENTICATED", "AUTHORIZATION_FAILURE"),
        (503, "TEMPORARILY_UNAVAILABLE", "DEPENDENCY_UNAVAILABLE"),
        (400, "RESOURCE_ALREADY_EXISTS", "REMOTE_ALREADY_EXISTS"),
        (None, "RESOURCE_DOES_NOT_EXIST", "REMOTE_NOT_FOUND"),
    ],
)
def test_structured_http_precedes_contradictory_sdk(http_status, sdk_status, expected):
    from mlflow.exceptions import RestException

    from src.infrastructure.mlflow.diagnostics import error_code

    sdk = RestException({"error_code": sdk_status, "message": "PRIVATE_MESSAGE"})
    if http_status is not None:
        sdk.mlflow_http_status = http_status
    assert error_code(sdk) == expected


def test_structured_wrapped_transport_failure():
    from mlflow.exceptions import RestException
    from requests.exceptions import ReadTimeout

    from src.infrastructure.mlflow.diagnostics import error_code

    try:
        raise ReadTimeout("PRIVATE_SERVER")
    except ReadTimeout as timeout:
        wrapped = RestException({"error_code": "INTERNAL_ERROR", "message": "PRIVATE_MESSAGE"})
        wrapped.__cause__ = timeout
    assert error_code(wrapped) == "DEPENDENCY_TIMEOUT"


def test_completed_transport_log_has_safe_timing_and_identity(caplog, monkeypatch):
    import logging

    transport = MLflowTransport("http://127.0.0.1:1")
    monkeypatch.setattr(transport, "_invoke", lambda *args: {"value": "PRIVATE_PAYLOAD"})
    with caplog.at_level(logging.DEBUG, logger="src.infrastructure.mlflow.transport"):
        assert transport.call("run.get", "PRIVATE_ARGUMENT", run_id="synthetic")
    (record,) = [
        r for r in caplog.records if getattr(r, "event", None) == "mlflow.operation.completed"
    ]
    assert record.phase == "run.get" and record.run_id == "synthetic" and record.elapsed_ms >= 0
    assert "PRIVATE_" not in caplog.text


@pytest.mark.parametrize(
    ("case", "expected"),
    [
        ("transient", "PENDING"),
        ("permanent", "BLOCKED"),
        ("exhausted", "BLOCKED"),
        ("done", "DONE"),
        ("stale", "REJECTED"),
        ("expired_last_lease", "BLOCKED"),
    ],
)
def test_sync_logs_only_committed_outcome(
    components, actor, intent, monkeypatch, caplog, case, expected
):
    from mlflow.exceptions import RestException
    from sqlalchemy import update

    from src.infrastructure.mlflow.diagnostics import error_code
    from src.infrastructure.persistence.ml_database import tracking_operations
    from src.infrastructure.persistence.tracking_operations import MAX_TRIES, SQLTrackingSync

    claim, binding, evaluation = _sql_result(components, actor, intent)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    finalization = MLflowFinalization(
        MLflowExperimentTracker("http://127.0.0.1:1"), components.training
    )
    finalization.sync = SQLTrackingSync(components.database, "e" * 64)

    def change(**values):
        with components.database.transaction() as connection:
            connection.execute(
                update(tracking_operations)
                .where(
                    tracking_operations.c.attempt_id == claim.job.attempt_id,
                    tracking_operations.c.kind == "FINISH",
                )
                .values(**values)
            )

    if case in {"exhausted", "expired_last_lease"}:
        change(tries=MAX_TRIES if case == "expired_last_lease" else MAX_TRIES - 1)

    def terminate(*args):
        if case == "stale":
            change(lease_until=0)
        elif case in {"transient", "exhausted"}:
            sdk = RestException({"error_code": "PERMISSION_DENIED", "message": "PRIVATE_MESSAGE"})
            sdk.mlflow_http_status = 503
            raise RemoteFailure(error_code(sdk))
        elif case == "permanent":
            raise RemoteFailure("AUTHORIZATION_FAILURE")
        elif case == "expired_last_lease":
            pytest.fail("Exhausted obligation reached remote tracking")

    monkeypatch.setattr(finalization.tracker, "terminate", terminate)
    with caplog.at_level("INFO"):
        assert finalization.reconcile() == (1, expected != "DONE")
    (record,) = [
        r for r in caplog.records if getattr(r, "event", "").startswith("training.tracking.sync_")
    ]
    with components.database.transaction() as connection:
        stored = row(connection, claim.job.attempt_id, "FINISH")["state"]
    assert stored == ("PENDING" if expected == "REJECTED" else expected)
    assert record.outcome == expected and record.run_id == binding.run_id
    assert record.event.endswith(
        {
            "PENDING": "pending",
            "BLOCKED": "blocked",
            "DONE": "completed",
            "REJECTED": "completion_rejected",
        }[expected]
    )
    if case != "stale":
        assert finalization.reconcile() == (0, False)
    assert "PRIVATE_MESSAGE" not in caplog.text


@pytest.mark.parametrize(
    ("code", "state"),
    [
        ("DEPENDENCY_TIMEOUT", "DISPATCH_POSSIBLE"),
        ("UNEXPECTED_ERROR", "DISPATCH_POSSIBLE"),
        ("AUTHORIZATION_FAILURE", "REJECTED"),
    ],
)
def test_remote_result_never_reopens_dispatch(components, actor, intent, monkeypatch, code, state):
    from src.domain.ml import TransientDependency

    job = components.services.training.submit(actor, "remote-uncertainty", intent)
    claim = components.training.claim(SQLOutboxRepository(components.database).lease(1)[0].command)
    adapter = MLflowExperimentTracker("http://127.0.0.1:1")
    tracker = MLflowFinalization(adapter, components.training).begin(claim)
    calls = []

    def fail(operation, *args, **kwargs):
        calls.append(operation)
        raise RemoteFailure(code)

    monkeypatch.setattr(adapter.transport, "call", fail)
    with pytest.raises(RemoteFailure):
        tracker._create("RUN", "a" * 64, "run.create")
    with pytest.raises(TransientDependency):
        tracker._create("RUN", "a" * 64, "run.create")
    assert calls == ["run.create"]
    with components.database.transaction() as connection:
        assert row(connection, job.attempt_id, "RUN")["state"] == state


@pytest.mark.parametrize("kind", ["RUN", "VERSION"])
def test_dynamic_acquisition_failure_leaves_mutation_retryable_only_as_non_dispatch(
    components, actor, intent, monkeypatch, tmp_path, kind
):
    from src.infrastructure.mlflow import auth

    job = components.services.training.submit(actor, "dynamic-non-dispatch", intent)
    claim = components.training.claim(SQLOutboxRepository(components.database).lease(1)[0].command)
    url = "https://runtime.example.invalid"
    config = auth.AuthConfig(
        oauth_endpoint=url + "/oauth",
        jwt_endpoint=url + "/jwt",
        client_id="synthetic-writer",
        secret_file=tmp_path / "missing",
    )
    transport = MLflowTransport(
        url, credentials=auth.MLflowCredentialProvider(config), authentication={}
    )
    tracker = MLflowFinalization(
        MLflowExperimentTracker(url, transport=transport), components.training
    ).begin(claim)
    spawns = []

    def spawn(argv, **kwargs):
        if argv[1:3] == ["-m", "src.infrastructure.mlflow.transport"]:
            spawns.append(argv)
            pytest.fail("SDK mutation dispatched despite missing credential")
        return launch(argv, **kwargs)

    launch = subprocess.Popen
    monkeypatch.setattr(subprocess, "Popen", spawn)
    with pytest.raises(NotDispatched) as error:
        tracker._create(kind, "a" * 64, "run.create")
    assert not spawns and error.value.evidence["failure_stage"] == "CREDENTIAL_ACQUISITION"
    with components.database.transaction() as connection:
        witness = row(connection, job.attempt_id, kind)
        assert witness["state"] == "NOT_DISPATCHED" and witness["remote_id"] is None

    monkeypatch.setattr(auth, "_run_exchange", lambda *_: auth._Issued("synthetic-live", 120))

    def fence(_):
        raise Conflict("Fenced")

    monkeypatch.setattr(type(tracker.journal), "check", fence)
    with pytest.raises(Conflict, match="Fenced"):
        tracker._create(kind, "a" * 64, "run.create")
    assert not spawns
    with components.database.transaction() as connection:
        assert row(connection, job.attempt_id, kind)["state"] == "DISPATCH_POSSIBLE"


def test_runtime_composition_reuses_only_the_matching_identity(components, tmp_path, monkeypatch):
    from bootstrap.ml_config import MLSettings, RuntimeSettingError
    from bootstrap.ml_wiring import build_components
    from src.infrastructure.mlflow import auth

    url = "https://runtime.example.invalid"
    environment = {"ML_TRACKER_BACKEND": "mlflow", "ML_TRACKING_URI": url}
    for role in ("WRITER", "READER"):
        prefix = f"ML_MLFLOW_{role}_"
        environment.update(
            {
                prefix + "OAUTH_ENDPOINT": url + "/oauth",
                prefix + "JWT_ENDPOINT": url + "/jwt",
                prefix + "CLIENT_ID": "synthetic-" + role.lower(),
                prefix + "SECRET_FILE": str(tmp_path / role.lower()),
            }
        )
    options = MLSettings.from_env(environment)
    assert options.mlflow_writer_auth is not None and options.mlflow_reader_auth is not None
    assert str(tmp_path) not in repr(options)
    with pytest.raises(RuntimeSettingError, match="ML_MLFLOW_READER_AUTH"):
        MLSettings.from_env(environment | {"ML_MLFLOW_READER_CLIENT_ID": "synthetic-writer"})
    with pytest.raises(RuntimeSettingError, match="SECRET_FILE"):
        MLSettings.from_env(environment | {"ML_MLFLOW_READER_SECRET_FILE": ""})
    with pytest.raises(ValueError, match="HTTPS"):
        MLflowTransport(
            "http://runtime.example.invalid",
            credentials=auth.MLflowCredentialProvider(options.mlflow_writer_auth),
        )

    settings = replace(
        components.settings,
        tracker_backend="mlflow",
        tracking_uri=url,
        mlflow_writer_auth=options.mlflow_writer_auth,
        mlflow_reader_auth=options.mlflow_reader_auth,
    )
    runtime = build_components(settings)
    try:
        assert runtime.supervisor().tracking.tracker.transport is runtime.writer_transport
        assert runtime.supervisor().tracking.tracker.transport is runtime.writer_transport
        materializer = runtime.reader_materializer
        assert materializer is runtime.reader_materializer
        assert materializer.transport.credentials is not runtime.writer_transport.credentials
        assert all(
            p is not None
            for p in (materializer.transport.credentials, runtime.writer_transport.credentials)
        )

        acquired = []

        def exchange(config, deadline):
            acquired.append(config["client_id"])
            return auth._Issued(config["client_id"] + "-jwt", 120)

        monkeypatch.setattr(auth, "_run_exchange", exchange)
        for provider in (runtime.writer_transport.credentials, materializer.transport.credentials):
            lease = provider.get_credentials(deadline=time.monotonic() + 12)
            assert (
                provider.get_credentials(deadline=time.monotonic() + 12).generation
                is lease.generation
            )
        assert acquired == ["synthetic-writer", "synthetic-reader"]
    finally:
        runtime.database.close()


@pytest.mark.parametrize(
    ("delay", "confirmation"),
    [(10.5, False), (11.5, False), (16.5, False), (16.5, True)],
)
def test_sync_credential_acquisition_is_bounded_by_terminal_authority(
    components, actor, intent, monkeypatch, tmp_path, delay, confirmation
):
    from types import SimpleNamespace

    from src.infrastructure.mlflow import auth
    from src.infrastructure.mlflow import transport as transport_module
    from src.infrastructure.persistence import tracking_operations

    claim, binding, evaluation = _sql_result(components, actor, intent)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    wall, mono = time.time(), time.monotonic()
    clock = SimpleNamespace(time=lambda: wall, monotonic=lambda: mono)
    monkeypatch.setattr(tracking_operations, "time", clock)
    monkeypatch.setattr(transport_module, "time", clock)
    monkeypatch.setattr(tracking_operations, "LEASE_SECONDS", 16)
    uri = "https://tracking.example.invalid"
    provider = auth.MLflowCredentialProvider(
        auth.AuthConfig(
            oauth_endpoint=uri + "/oauth",
            jwt_endpoint=uri + "/jwt",
            client_id="synthetic-writer",
            secret_file=tmp_path / "writer",
            acquisition_timeout_seconds=30,
        ),
        clock=clock.monotonic,
    )
    transport = MLflowTransport(uri, credentials=provider, authentication={})
    finalization = MLflowFinalization(
        MLflowExperimentTracker(uri, transport=transport), components.training
    )
    finalization.sync = tracking_operations.SQLTrackingSync(components.database, "e" * 64)
    delays = iter((0, delay, 0) if confirmation else (delay, 0))
    exchanges = []
    calls = []
    status = "RUNNING"
    tags = {
        "attempt_id": claim.job.attempt_id,
        "training_job_id": claim.job.job_id,
        "spec_digest": claim.job.spec_digest,
    }

    def exchange(config, deadline):
        nonlocal wall, mono
        advances = next(delays)
        exchanges.append(advances)
        mono += advances
        wall += advances
        return auth._Issued("synthetic-writer-jwt", 120)

    def invoke(operation, args, deadline, timeout, authentication, lease, guard):
        nonlocal status
        assert mono < deadline
        calls.append(operation)
        if operation == "run.terminate":
            assert args == (binding.run_id, "FINISHED")
            status = "FINISHED"
            if confirmation:
                # Expiry of the current generation forces a lease request for read-back.
                provider.invalidate(lease.generation)
            return None
        assert args == (binding.run_id,)
        return {"run_id": binding.run_id, "lifecycle": "active", "tags": tags, "status": status}

    monkeypatch.setattr(auth, "_run_exchange", exchange)
    monkeypatch.setattr(transport, "_invoke", invoke)
    original_time = wall
    assert finalization.reconcile() == (1, delay >= 11)
    with components.database.transaction() as connection:
        stored = row(connection, claim.job.attempt_id, "FINISH")
        assert stored["state"] == ("PENDING" if delay >= 11 else "DONE")
        if delay >= 16:
            assert stored["lease_token"] is not None
            assert stored["lease_until"] == original_time + 16
        else:
            assert stored["lease_token"] is None
    if delay >= 11:
        expected = ["run.get", "run.terminate"] if confirmation else []
        assert calls == expected
        # The successor verifies the terminal state, including a write whose
        # credential renewal expired before the original owner could read it back.
        status = "FINISHED"
        wall += 20
        mono += 20
        assert finalization.reconcile() == (1, False)
        assert calls == [*expected, "run.get"]
        assert exchanges == ([0, delay, 0] if confirmation else [delay, 0])
    else:
        assert calls == ["run.get", "run.terminate", "run.get"]
        assert exchanges == [delay]
    with components.database.transaction() as connection:
        assert row(connection, claim.job.attempt_id, "FINISH")["state"] == "DONE"
    assert components.training.get(claim.job.job_id).state == "SUCCEEDED"


def test_sync_completion_rechecks_lease_after_waiting_for_database_lock(
    components, actor, intent, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from types import SimpleNamespace

    from sqlalchemy import event, select

    from src.infrastructure.persistence import tracking_operations
    from src.infrastructure.persistence.ml_database import tracking_operations as ledger

    claim, binding, evaluation = _sql_result(components, actor, intent)
    components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    now = time.time()
    monkeypatch.setattr(tracking_operations, "time", SimpleNamespace(time=lambda: now))
    sync = tracking_operations.SQLTrackingSync(components.database, "e" * 64)
    owner, blocked = sync.claim()
    assert owner is not None and not blocked
    now = owner.lease_until - 0.25
    acquiring = Event()
    db = components.database

    def observe_lock(_conn, _cursor, statement, _parameters, _context, _executemany):
        if statement == "BEGIN IMMEDIATE" or (
            "tracking_operations" in statement
            and ("FOR UPDATE" in statement or statement.startswith("UPDATE"))
        ):
            acquiring.set()

    event.listen(db.engine, "before_cursor_execute", observe_lock)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            with db.transaction() as holder:
                holder.execute(
                    select(ledger.c.lease_until)
                    .where(ledger.c.attempt_id == owner.attempt_id, ledger.c.kind == "FINISH")
                    .with_for_update()
                ).scalar_one()
                acquiring.clear()
                completion = pool.submit(sync.complete, owner)
                assert acquiring.wait(5)
                assert not completion.done()
                now = owner.lease_until
            assert completion.result(timeout=5) is None
    finally:
        event.remove(db.engine, "before_cursor_execute", observe_lock)

    successor, blocked = sync.claim()
    assert successor is not None and not blocked and successor.token != owner.token
    assert sync.complete(owner) is None
    assert sync.complete(successor) == "DONE"
