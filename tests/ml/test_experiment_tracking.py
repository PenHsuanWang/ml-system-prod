"""Post-fit experiment metadata and history, including real PR-E journal replay."""

import json
import os
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

import pytest

from bootstrap.ml_wiring import build_components
from src.application.training.experiment import InvalidExperimentEvidence, experiment_record
from src.domain.ml import Conflict, digest
from src.domain.training.execution import ExecutionHandle, ExperimentRecord, MetricSnapshot
from src.domain.training.workloads import workload_for_spec
from src.infrastructure.mlflow.tracking import HISTORY_TAG, MLflowAttemptTracker
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure
from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.persistence.tracking_operations import row
from tests.ml.ebm.test_platform_training import ebm_intent, source_files
from tests.ml.tracking_fixture import pr_e_identity, require_tracking_server, verify_experiment


def test_resolved_record_has_only_approved_fields_and_requires_complete_history(
    components, actor, intent
):
    request = json.loads(intent)
    request["training"]["epochs"] = 1
    job = components.services.training.submit(actor, "projection", json.dumps(request))
    spec = json.loads(job.spec_json)
    spec["dataset"].update(id="private-dataset-sentinel", snapshot_ref="private-path-sentinel")
    spec["model"]["config"]["credential"] = "private-model-sentinel"
    spec["training"]["injected"] = "private-training-sentinel"
    workload = workload_for_spec(spec)
    history = MetricSnapshot(0, (("loss", 0.25), ("validation_accuracy", 0.75)))
    metadata = experiment_record(spec, workload, job.attempt_id, (history,))
    params = dict(metadata.params)
    assert len(params) == 15
    assert "sentinel" not in repr(metadata)
    assert params["training.batch_size"] == "64" and params["model.hidden_units"] == "[16,8]"
    for invalid in (
        (),
        (history, history),
        (replace(history, step=1),),
        (replace(history, step=True),),
        (replace(history, values=(("loss", 1.0), ("loss", 1.0))),),
        (replace(history, values=(("loss", float("inf")), ("validation_accuracy", 0.5))),),
    ):
        with pytest.raises(InvalidExperimentEvidence, match="history"):
            experiment_record(spec, workload, job.attempt_id, invalid)
    for field, value in (
        ("hidden_units", [8] * 100),
        ("hidden_units", ["private"]),
        ("hidden_units", [True]),
    ):
        spec["model"]["config"][field] = value
        with pytest.raises(InvalidExperimentEvidence, match="parameter array"):
            experiment_record(spec, workload, job.attempt_id, (history,))
    spec["model"]["config"]["hidden_units"] = [8]
    spec["training"]["learning_rate"] = float("nan")
    with pytest.raises(InvalidExperimentEvidence, match="Non-finite"):
        experiment_record(spec, workload, job.attempt_id, (history,))


def test_admitted_mlp_learning_rate_keeps_exact_meaning_in_tracking(components, actor, intent):
    request = json.loads(intent)
    request["training"].update(epochs=1, learning_rate=1e-300)
    job = components.services.training.submit(actor, "tiny-learning-rate", json.dumps(request))
    spec = json.loads(job.spec_json)
    expected = Decimal("1e-300")
    history = MetricSnapshot(0, (("loss", 0.25), ("validation_accuracy", 0.75)))
    record = experiment_record(spec, workload_for_spec(spec), job.attempt_id, (history,))
    parameter = dict(record.params)["training.learning_rate"]
    assert parameter == "1e-300" and Decimal(parameter) == expected
    assert Decimal(str(spec["training"]["learning_rate"])) == expected
    assert json.loads(job.spec_json) == spec
    assert job.spec_digest == digest(["training-spec-v1", job.spec_json])


def test_local_experiment_writes_compatible_files_and_rejects_conflict(tmp_path):
    from src.infrastructure.mlflow.tracking import LocalExperimentTracker

    tracker = LocalExperimentTracker(tmp_path / "records")
    bundle = tmp_path / "bundle"
    bundle.mkdir()
    (bundle / "manifest.json").write_text("{}")
    import hashlib

    fingerprint = hashlib.sha256(b"{}").hexdigest()
    record = ExperimentRecord(
        "nn_classifier-mlp_v1-fixture",
        (("training.epochs", "1"),),
        (MetricSnapshot(0, (("loss", 0.1),)),),
    )
    run_id = tracker.start("test-attempt", {"dataset_version": "fixture"}, run_name=record.run_name)
    args = run_id, "test-model", str(bundle), fingerprint, run_id
    registered = tracker.register(*args, experiment=record)
    assert tracker.register(*args, experiment=record) == registered
    directory = Path(registered[1]).parent
    assert json.loads((directory / "run-metadata.json").read_text()) == {
        "run_name": record.run_name,
        "params": {"training.epochs": "1"},
    }
    assert json.loads((directory / "metrics-0.json").read_text()) == {"loss": 0.1}
    with pytest.raises(Conflict, match="immutable"):
        tracker.register(*args, experiment=replace(record, params=(("training.epochs", "2"),)))
    assert list(directory.glob(".*")) == []


@pytest.fixture
def mlflow_runtime(components):
    from mlflow import MlflowClient

    uri = require_tracking_server()
    runtime = build_components(
        replace(components.settings, tracker_backend="mlflow", tracking_uri=uri)
    )
    try:
        yield runtime, runtime.supervisor(), MlflowClient(tracking_uri=uri, registry_uri=uri)
    finally:
        runtime.database.close()


@pytest.mark.parametrize("durable", [False, True], ids=["previous-pr-f", "journaled-contract"])
def test_real_history_contract_cannot_downgrade_during_recovery(
    mlflow_runtime, actor, intent, monkeypatch, durable
):
    runtime, supervisor, remote = mlflow_runtime
    job = runtime.services.training.submit(actor, "contract-identity", intent)
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    claim = runtime.training.claim(command)
    name = f"nn_classifier-mlp_v1-{job.attempt_id[:8]}"
    tags = pr_e_identity(job)
    tracker = supervisor.tracking.begin(claim)
    experiment = tracker.adapter.ensure_experiment(tracker.journal, tracker.deadline)
    fingerprint = digest([experiment, tags])
    if durable:
        transport = MLflowTransport.call

        def lose_response(self, operation, *args, **kwargs):
            response = transport(self, operation, *args, **kwargs)
            if operation == "run.create":
                raise RemoteFailure("DEPENDENCY_TIMEOUT")
            return response

        with monkeypatch.context() as scope:
            scope.setattr(MLflowTransport, "call", lose_response)
            with pytest.raises(RemoteFailure):
                tracker.start(job.attempt_id, tags, run_name=name)
        (run,) = remote.search_runs([experiment], f"tags.attempt_id = '{job.attempt_id}'")
    else:
        run = remote.create_run(experiment, tags={**tags, HISTORY_TAG: "v1"}, run_name=name)
        tracker.journal.confirm("RUN", fingerprint, run.info.run_id)
    run_id = run.info.run_id

    def resume():
        return supervisor.tracking.begin(claim).start(job.attempt_id, tags, run_name=name)

    with runtime.database.transaction() as connection:
        evidence = row(connection, job.attempt_id, "RUN")
        assert (evidence["evidence"] is not None) is durable
        assert evidence["state"] == ("DISPATCH_POSSIBLE" if durable else "CONFIRMED")
    remote.delete_tag(run_id, HISTORY_TAG)
    with pytest.raises(Conflict, match="name or history contract"):
        resume()
    if durable:
        remote.update_run(run_id, name="renamed")
        with pytest.raises(Conflict, match="operation evidence changed"):
            resume()
        remote.update_run(run_id, name=name)
    remote.set_tag(run_id, HISTORY_TAG, "unknown")
    with pytest.raises(Conflict, match="name or history contract"):
        resume()
    remote.set_tag(run_id, HISTORY_TAG, "v1")
    remote.update_run(run_id, name="renamed")
    with pytest.raises(Conflict, match="name or history contract"):
        resume()
    remote.update_run(run_id, name=name)
    assert resume() == run_id
    with runtime.database.transaction() as connection:
        resumed = row(connection, job.attempt_id, "RUN")
        assert resumed["identity"] == fingerprint and resumed["store_id"] == evidence["store_id"]
        assert resumed["state"] == "CONFIRMED" and resumed["remote_id"] == run_id
        assert json.loads(resumed["evidence"]) == {"history_contract": "v1", "run_name": name}
    assert len(remote.search_runs([experiment], f"tags.attempt_id = '{job.attempt_id}'")) == 1


def test_real_mlflow_metric_identity_replay(mlflow_runtime):
    from mlflow.entities import Metric

    _, _, remote = mlflow_runtime
    run = remote.create_run("0")
    run_id, timestamp = run.info.run_id, run.info.start_time
    points = [Metric("loss", 0.25, timestamp, 0), Metric("loss", 0.5, timestamp, 1)]
    remote.log_batch(run_id, metrics=points)
    remote.log_batch(run_id, metrics=points)
    observed = remote.get_metric_history(run_id, "loss")
    assert sorted((m.step, m.value, m.timestamp) for m in observed) == [
        (0, 0.25, timestamp),
        (1, 0.5, timestamp),
    ]
    remote.log_batch(run_id, metrics=[Metric("loss", 0.25, timestamp + 1, 0)])
    observed = remote.get_metric_history(run_id, "loss")
    assert sorted((m.step, m.value, m.timestamp) for m in observed) == [
        (0, 0.25, timestamp),
        (0, 0.25, timestamp + 1),
        (1, 0.5, timestamp),
    ]


def _record_one_fit(supervisor, monkeypatch):
    launch = supervisor.executor.launch
    executed = []

    def counted(*args, **kwargs):
        result = launch(*args, **kwargs)
        executed.append(result)
        return result

    monkeypatch.setattr(supervisor.executor, "launch", counted)
    return executed


def _resume(runtime, supervisor):
    (claim, execution) = runtime.training.recoverable(-1)[0]
    supervisor.monitor(claim, ExecutionHandle(**json.loads(execution)))


def test_real_ebm_experiment_parameters_and_history(mlflow_runtime, actor, tmp_path, monkeypatch):
    runtime, supervisor, remote = mlflow_runtime
    operator = replace(actor, permissions=actor.permissions | {"ml:dataset:manage"})
    dataset_id = "private-dataset-name-sentinel"
    SQLDatasetCatalog(runtime.database, runtime.settings.dataset_root).register_ebm(
        operator, dataset_id, "v1", *source_files(tmp_path / "private-source-sentinel")
    )
    request = ebm_intent(dataset_id)
    request["training"]["epochs"] = 3
    request["training"]["pair_sample_size"] = 12
    monkeypatch.setenv("MLFLOW_TRACKING_TOKEN", "fixture-credential-sentinel")
    job = runtime.services.training.submit(operator, "ebm-experiment", json.dumps(request))
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    fits = _record_one_fit(supervisor, monkeypatch)
    supervisor.execute(command)
    completed = runtime.training.get(job.job_id)
    assert completed.state == "SUCCEEDED"
    binding = runtime.registry.get_model(actor, completed.model_binding_id)
    result = verify_experiment(remote, runtime, completed, binding, parameter_count=27)
    run = remote.get_run(binding.run_id)
    assert run.data.params["model.channels"] == "[4,8]"
    assert run.data.params["model.kernel_sizes"] == "[[3,3],[3,3]]"
    assert run.data.params["model.dropout"] == "0.1"
    assert run.data.params["training.pair_sample_size"] == "12"
    assert run.data.params["training.risk_z"] == "1.645"
    assert result["points"] == 15
    exported = json.dumps([run.info.run_name, run.data.params, run.data.tags])
    assert "sentinel" not in exported
    supervisor.execute(command)
    assert len(fits) == len(runtime.training.attempts(job.job_id)) == 1
    assert (
        len(remote.search_runs([run.info.experiment_id], f"tags.attempt_id = '{job.attempt_id}'"))
        == 1
    )
    versions = remote.search_model_versions(
        f"name = '{binding.registered_name}' AND tags.attempt_id = '{job.attempt_id}'"
    )
    assert len(versions) == len(runtime.registry.list_models(actor)) == 1
    assert supervisor.reconcile_tracking() == (1, False)
    assert remote.get_run(binding.run_id).info.status == "FINISHED"
    if evidence := os.getenv("ML_TEST_TRACKING_RECOVERY_EVIDENCE"):
        Path(evidence).with_name("mlflow-experiment-ebm.json").write_text(
            json.dumps(
                {
                    **result,
                    "fit_count": 1,
                    "run_count": 1,
                    "version_count": 1,
                    "binding_count": 1,
                    "run_status": "FINISHED",
                }
            )
            + "\n"
        )


@pytest.mark.parametrize("gap", ["run_intent", "upload_attempted", "version_confirmed"])
def test_real_pr_e_attempt_resumes_after_upgrade(mlflow_runtime, actor, intent, monkeypatch, gap):
    from mlflow.entities import Metric

    runtime, supervisor, remote = mlflow_runtime
    request = json.loads(intent)
    request["training"]["epochs"] = 2
    job = runtime.services.training.submit(actor, "legacy-attempt", json.dumps(request))
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    fits = _record_one_fit(supervisor, monkeypatch)
    transport = MLflowTransport.call
    start = MLflowAttemptTracker.start
    initial_timestamp = 1_720_000_000_000

    def write_old_metrics(run_id, *, partial=False):
        checkpoint = json.loads(runtime.training.attempt_result(job.job_id, job.attempt_id))
        metric_rows = checkpoint["metrics"][:1] if partial else checkpoint["metrics"]
        points = [
            Metric(key, value, initial_timestamp, item["step"])
            for item in metric_rows
            for key, value in item["values"]
        ]
        remote.log_batch(run_id, metrics=points)
        if partial:
            remote.log_batch(
                run_id,
                metrics=[
                    Metric(point.key, point.value, initial_timestamp + 1, point.step)
                    for point in points
                ],
            )

    def before_upgrade(self, operation, *args, **kwargs):
        if operation == "artifact.download" and gap == "version_confirmed":
            raise RemoteFailure("DEPENDENCY_TIMEOUT")
        result = transport(self, operation, *args, **kwargs)
        if operation == "run.create" and gap == "run_intent":
            raise RemoteFailure("DEPENDENCY_TIMEOUT")
        if operation == "upload":
            write_old_metrics(args[0], partial=gap == "upload_attempted")
            if gap == "upload_attempted":
                raise RemoteFailure("DEPENDENCY_TIMEOUT")
        return result

    def legacy_start(self, attempt_id, tags, *, run_name):
        return start(self, attempt_id, tags)

    with monkeypatch.context() as previous:
        previous.setattr(MLflowAttemptTracker, "start", legacy_start)
        previous.setattr(MLflowAttemptTracker, "_reconcile_experiment", lambda *a, **k: None)
        previous.setattr(MLflowTransport, "call", before_upgrade)
        with pytest.raises(RemoteFailure):
            supervisor.execute(command)

    old_tags = pr_e_identity(job)
    assert supervisor.tracking is not None
    store = supervisor.tracking.tracker.store_id
    assert store == digest(
        [
            "mlflow-v1",
            runtime.settings.tracking_uri,
            runtime.settings.tracking_uri,
            os.getenv("MLFLOW_WORKSPACE", ""),
            "ml-training",
        ]
    )
    experiment = remote.get_experiment_by_name("ml-training")
    (old_run,) = remote.search_runs(
        [experiment.experiment_id], f"tags.attempt_id = '{job.attempt_id}'"
    )
    assert HISTORY_TAG not in old_run.data.tags and not old_run.data.params
    assert all(old_run.data.tags[key] == value for key, value in old_tags.items())
    run_fingerprint = digest([experiment.experiment_id, old_tags])
    original_checkpoint = runtime.training.attempt_result(job.job_id, job.attempt_id)
    assert original_checkpoint is not None
    bundle = json.loads(original_checkpoint)
    artifact = f"runs:/{old_run.info.run_id}/bundle"
    name = "tenant-" + digest(job.tenant_id)[:16] + "-nn"
    version_fingerprint = digest(
        [
            name,
            old_run.info.run_id,
            artifact,
            {"attempt_id": job.attempt_id, "manifest_digest": bundle["manifest_digest"]},
        ]
    )
    with runtime.database.transaction() as connection:
        ledger = row(connection, job.attempt_id, "RUN")
        assert ledger["store_id"] == store and ledger["identity"] == run_fingerprint
        assert ledger["state"] == ("DISPATCH_POSSIBLE" if gap == "run_intent" else "CONFIRMED")
        old_version = row(connection, job.attempt_id, "VERSION")
        if gap == "version_confirmed":
            assert (
                old_version["identity"] == version_fingerprint
                and old_version["state"] == "CONFIRMED"
            )
        else:
            assert old_version is None

    # Restart the supervisor against actual remote state and the durable original attempt.
    resumed = runtime.supervisor()
    monkeypatch.setattr(resumed.executor, "launch", lambda *a, **k: pytest.fail("unexpected refit"))
    post_upgrade_operations = []

    def after_upgrade(self, operation, *args, **kwargs):
        post_upgrade_operations.append(operation)
        return transport(self, operation, *args, **kwargs)

    monkeypatch.setattr(MLflowTransport, "call", after_upgrade)
    _resume(runtime, resumed)
    completed = runtime.training.get(job.job_id)
    binding = runtime.registry.get_model(actor, completed.model_binding_id)
    assert binding.run_id == old_run.info.run_id and binding.artifact_ref == artifact
    assert completed.state == "SUCCEEDED" and len(fits) == 1
    assert runtime.training.attempt_result(job.job_id, job.attempt_id) == original_checkpoint
    assert "run.create" not in post_upgrade_operations
    current_run = remote.get_run(old_run.info.run_id)
    assert (
        current_run.info.run_name == old_run.info.run_name
        and HISTORY_TAG not in current_run.data.tags
    )
    if gap == "version_confirmed":
        assert binding.version == old_version["remote_id"] and not current_run.data.params
        assert not {"metrics", "experiment.read", "upload", "model_version.create"} & set(
            post_upgrade_operations
        )
    else:
        assert current_run.data.params["training.epochs"] == "2"
    history = remote.get_metric_history(binding.run_id, "loss")
    assert {point.step: point.value for point in history} == {
        item["step"]: dict(item["values"])["loss"] for item in bundle["metrics"]
    }
    assert len(history) == (3 if gap == "upload_attempted" else 2)
    if gap != "run_intent":
        assert next(point for point in history if point.step == 0).timestamp == initial_timestamp
    with runtime.database.transaction() as connection:
        for kind, fingerprint, identity in (
            ("RUN", run_fingerprint, binding.run_id),
            ("VERSION", version_fingerprint, binding.version),
        ):
            operation = row(connection, job.attempt_id, kind)
            assert operation["identity"] == fingerprint and operation["remote_id"] == identity
            assert operation["store_id"] == store and operation["state"] == "CONFIRMED"
        assert row(connection, job.attempt_id, "FINISH")["state"] == "PENDING"
    assert resumed.reconcile_tracking() == (1, False)
    assert remote.get_run(binding.run_id).info.status == "FINISHED"
    count = len(post_upgrade_operations)
    resumed.execute(command)
    assert len(post_upgrade_operations) == count


@pytest.mark.parametrize("conflict", ["parameter", "metric", "excess_history"])
def test_real_experiment_conflicts_preserve_original_remote_evidence(
    mlflow_runtime, actor, intent, monkeypatch, conflict
):
    from mlflow.entities import Metric

    runtime, supervisor, remote = mlflow_runtime
    request = json.loads(intent)
    request["training"]["epochs"] = 1
    job = runtime.services.training.submit(actor, "experiment-conflict", json.dumps(request))
    command = SQLOutboxRepository(runtime.database).lease(1)[0].command
    transport = MLflowTransport.call
    runs = []

    def conflicting(self, operation, *args, **kwargs):
        assert operation not in {"metrics", "upload", "model_version.create"}
        if operation == "experiment.read":
            (run_id, *_) = args
            if not runs:
                runs.append(run_id)
                if conflict == "parameter":
                    remote.log_param(run_id, "training.epochs", "999")
                else:
                    timestamp = remote.get_run(run_id).info.start_time
                    points = [Metric("loss", 1234.0, timestamp, 0)]
                    if conflict == "excess_history":
                        points.append(Metric("loss", 4321.0, timestamp, 1))
                    remote.log_batch(run_id, metrics=points)
        return transport(self, operation, *args, **kwargs)

    monkeypatch.setattr(MLflowTransport, "call", conflicting)
    with pytest.raises(Conflict, match="experiment|metric history"):
        supervisor.execute(command)
    original = runtime.training.attempt_result(job.job_id, job.attempt_id)
    assert original is not None
    with pytest.raises(Conflict, match="experiment|metric history"):
        _resume(runtime, supervisor)
    assert runtime.training.attempt_result(job.job_id, job.attempt_id) == original
    assert runtime.training.get(job.job_id).state != "SUCCEEDED"
    assert runtime.registry.list_models(actor) == ()
    if conflict == "parameter":
        assert remote.get_run(runs[0]).data.params == {"training.epochs": "999"}
    else:
        points = remote.get_metric_history(runs[0], "loss")
        assert len(points) == (1 if conflict == "metric" else 2)
        assert any(point.value == 1234 for point in points)
