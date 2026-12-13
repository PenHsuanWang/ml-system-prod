"""Fault injection and concurrency checks for the Backend acceptance boundary."""

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import event, func, select
from sqlalchemy.exc import OperationalError

from bootstrap.ml_api import create_app
from src.domain.deployments.models import Route
from src.domain.ml import Conflict, MLError, Unavailable
from src.infrastructure.deployment.local_serving import LocalServingExecutor
from src.infrastructure.persistence.ml_database import attempts, jobs, keys, outbox
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository
from src.infrastructure.serving.bounded_prediction import BoundedPredictionExecutor
from src.infrastructure.serving.evaluation import BundleEvaluator
from tests.ml.test_api import Identity
from tests.ml.test_model_governance import evidence


@pytest.fixture
def deployment(components, actor, intent):
    binding, _, approval = evidence(components, actor, intent)
    return components.services.deployments.create(actor, "quality", binding.binding_id, approval.approval_id)


def allow_test_runtime(deployment, retirement):
    return nullcontext(Route(deployment.tenant_id, deployment.endpoint_id, 0, None, 0))


def test_concurrent_serving_prepare_creates_only_one_process(tmp_path, deployment, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    launches = []

    def launch(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        launches.append(args)
        return SimpleNamespace(pid=123)

    monkeypatch.setattr("src.infrastructure.deployment.local_serving.subprocess.Popen", launch)
    first = LocalServingExecutor(tmp_path, authority=allow_test_runtime)
    second = LocalServingExecutor(tmp_path, authority=allow_test_runtime)
    with ThreadPoolExecutor(max_workers=2) as pool:
        one = pool.submit(first.prepare, deployment)
        assert entered.wait(5)
        two = pool.submit(second.prepare, deployment)
        # First controller is paused before spawning; a second controller must not launch.
        time.sleep(0.05)
        release.set()
        one.result(5)
        two.result(5)
    assert len(launches) == 1


@pytest.mark.parametrize("scoped_credentials", [None, "basic", "token"])
def test_serving_child_preserves_tracking_uri_without_inheriting_parent_secrets(
        tmp_path, deployment, monkeypatch, scoped_credentials):
    import stat
    import subprocess
    import sys
    from pathlib import Path

    tracking_uri = "http://approved-tracker:5000"
    monkeypatch.setenv("ML_TRACKING_URI", tracking_uri)
    monkeypatch.setenv("MLFLOW_TRACKING_URI", tracking_uri)
    certificate = tmp_path / "approved-ca.pem"
    certificate.write_text("public-trust-bundle-for-environment-boundary-test")
    monkeypatch.setenv("MLFLOW_TRACKING_SERVER_CERT_PATH", str(certificate))
    monkeypatch.setenv("MLFLOW_TRACKING_INSECURE_TLS", "true")
    parent_home = tmp_path / "parent-home"
    (parent_home / ".aws").mkdir(parents=True)
    (parent_home / ".aws" / "credentials").write_text("private-parent-credentials")
    monkeypatch.setenv("HOME", str(parent_home))
    sensitive = {
        "MLFLOW_TRACKING_USERNAME": "parent-registry-user",
        "MLFLOW_TRACKING_PASSWORD": "parent-registry-password",
        "MLFLOW_TRACKING_TOKEN": "parent-registry-token",
        "ML_DATABASE_URL": "private-management-database",
        "ML_RABBITMQ_URL": "private-training-broker",
        "AWS_ACCESS_KEY_ID": "private-artifact-writer",
        "AWS_SECRET_ACCESS_KEY": "private-artifact-writer-secret",
        "DATABRICKS_CLIENT_SECRET": "private-ingestion-secret",
    }
    for name, value in sensitive.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("ML_SERVING_MLFLOW_TOKEN", raising=False)
    if scoped_credentials == "basic":
        monkeypatch.setenv("ML_SERVING_MLFLOW_USERNAME", "readonly-serving-user")
        monkeypatch.setenv("ML_SERVING_MLFLOW_PASSWORD", "readonly-serving-password")
    else:
        monkeypatch.delenv("ML_SERVING_MLFLOW_USERNAME", raising=False)
        monkeypatch.delenv("ML_SERVING_MLFLOW_PASSWORD", raising=False)
        if scoped_credentials == "token":
            monkeypatch.setenv("ML_SERVING_MLFLOW_TOKEN", "readonly-serving-token")
    launched = {}

    def launch(command, **options):
        launched.update(options["env"])
        return SimpleNamespace(pid=123)

    with monkeypatch.context() as launch_patch:
        launch_patch.setattr("src.infrastructure.deployment.local_serving.subprocess.Popen", launch)
        LocalServingExecutor(tmp_path, authority=allow_test_runtime).prepare(deployment)

    assert launched["ML_TRACKING_URI"] == launched["MLFLOW_TRACKING_URI"] == tracking_uri
    assert launched["MLFLOW_TRACKING_SERVER_CERT_PATH"] == str(certificate)
    assert "MLFLOW_TRACKING_INSECURE_TLS" not in launched
    assert not set(sensitive.values()) & set(launched.values())
    assert not {"ML_DATABASE_URL", "ML_RABBITMQ_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                "DATABRICKS_CLIENT_SECRET", "ML_SERVING_MLFLOW_USERNAME",
                "ML_SERVING_MLFLOW_PASSWORD", "ML_SERVING_MLFLOW_TOKEN"} & launched.keys()
    if scoped_credentials == "basic":
        assert launched["MLFLOW_TRACKING_USERNAME"] == "readonly-serving-user"
        assert launched["MLFLOW_TRACKING_PASSWORD"] == "readonly-serving-password"
        assert "MLFLOW_TRACKING_TOKEN" not in launched
    elif scoped_credentials == "token":
        assert launched["MLFLOW_TRACKING_TOKEN"] == "readonly-serving-token"
        assert "MLFLOW_TRACKING_USERNAME" not in launched
        assert "MLFLOW_TRACKING_PASSWORD" not in launched
    else:
        assert "MLFLOW_TRACKING_USERNAME" not in launched
        assert "MLFLOW_TRACKING_PASSWORD" not in launched
        assert "MLFLOW_TRACKING_TOKEN" not in launched
    runtime_home = Path(launched["HOME"])
    assert runtime_home == tmp_path / deployment.deployment_id / "home"
    assert stat.S_IMODE(runtime_home.stat().st_mode) == 0o700
    assert not (runtime_home / ".aws").exists()
    # Reproduce passwd lookup failure for an unknown container UID. Path.home
    # and SDK-style cache writes must work from the actual child environment.
    code = """
import json, pwd
from pathlib import Path
def unknown_uid(uid):
    raise KeyError(uid)
pwd.getpwuid = unknown_uid
runtime_home = Path.home()
cache = runtime_home / '.cache'
cache.mkdir()
(cache / 'probe').write_text('ready')
print(json.dumps({'home': str(runtime_home)}))
"""
    result = subprocess.run([sys.executable, "-c", code], env=launched,
                            capture_output=True, text=True, timeout=20, check=False)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["home"] == str(runtime_home)
    assert (runtime_home / ".cache" / "probe").read_text() == "ready"


def test_serving_private_home_cannot_redirect_to_an_existing_directory(tmp_path, deployment, monkeypatch):
    import stat

    outside = tmp_path / "outside-home"
    outside.mkdir(mode=0o755)
    original_mode = stat.S_IMODE(outside.stat().st_mode)
    directory = tmp_path / deployment.deployment_id
    directory.mkdir(mode=0o700)
    (directory / "home").symlink_to(outside, target_is_directory=True)

    def forbidden_launch(*args, **kwargs):
        pytest.fail("An existing home link must never launch a serving child")

    monkeypatch.setattr("src.infrastructure.deployment.local_serving.subprocess.Popen", forbidden_launch)
    with pytest.raises(Unavailable):
        LocalServingExecutor(tmp_path, authority=allow_test_runtime).prepare(deployment)
    assert stat.S_IMODE(outside.stat().st_mode) == original_mode
    assert not list(outside.iterdir())


def test_serving_requires_positive_readiness(tmp_path, deployment, monkeypatch):
    directory = tmp_path/deployment.deployment_id
    directory.mkdir()
    (directory /
     "instance.json").write_text(json.dumps({"address": "http://127.0.0.1:18001", "created_at": time.time()}))
    monkeypatch.setattr("src.infrastructure.deployment.local_serving.httpx.get", lambda *args, **kwargs:
                        httpx.Response(200, json={"ready": False, "deployment_id": deployment.deployment_id,
                                                  "generation": deployment.generation, "manifest_digest": json.loads(deployment.spec_json)["manifest_digest"]}))
    assert not LocalServingExecutor(tmp_path, authority=allow_test_runtime).ready(deployment)


def test_failed_port_allocation_is_a_safe_closed_launch(tmp_path, deployment, monkeypatch):
    class DeniedSocket:
        def __enter__(self):
            raise PermissionError("injected port allocation failure")

        def __exit__(self, *args):
            pass

    monkeypatch.setattr("src.infrastructure.deployment.local_serving.socket.socket", DeniedSocket)
    executor = LocalServingExecutor(tmp_path, authority=allow_test_runtime)
    with pytest.raises(Conflict):
        executor.prepare(deployment)
    assert executor.retire(deployment)


def test_incomplete_serving_launch_times_out_without_claiming_stop(tmp_path, deployment):
    directory = tmp_path/deployment.deployment_id
    directory.mkdir(mode=0o700)
    (directory/"launch.json").write_text('{}')
    executor = LocalServingExecutor(tmp_path, startup_timeout=0, authority=allow_test_runtime)
    with pytest.raises(Conflict):
        executor.ready(deployment)
    assert not executor.retire(deployment)


def test_dataset_failure_closes_the_evaluation_runtime(tmp_path):
    runtime = SimpleNamespace(close=lambda: closed.append(True))
    closed = []

    class BrokenDataset:
        def load(self, reference):
            raise MLError("Dataset digest mismatch")

    evaluator = BundleEvaluator(SimpleNamespace(materialize=lambda *args: tmp_path),
                                lambda *args: runtime, BrokenDataset())
    with pytest.raises(MLError):
        evaluator.evaluate(SimpleNamespace(artifact_ref="controlled", manifest_digest="a"*64),
                           '{"dataset":{"snapshot_ref":"controlled","content_digest":"invalid"}}')
    assert closed == [True]


@pytest.mark.asyncio
async def test_failed_acceptance_commit_rolls_back_and_same_key_can_recover(components, actor, intent):
    app = create_app(services=components.services, identity=Identity(actor))

    def fail_outbox(connection, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO outbox_events"):
            raise OperationalError("injected outbox failure", {}, OSError("unavailable"))

    event.listen(components.database.engine, "before_cursor_execute", fail_outbox)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://test") as client:
        headers = {"Authorization": "Bearer owner", "Idempotency-Key": "recover-commit"}
        try:
            response = await client.post("/api/v1/training/jobs", headers=headers, json={"spec": json.loads(intent)})
            assert response.status_code == 503
            assert "outbox" not in response.text and "INSERT" not in response.text
        finally:
            event.remove(components.database.engine, "before_cursor_execute", fail_outbox)
        with components.database.transaction() as connection:
            for table in (jobs, attempts, keys, outbox):
                assert connection.scalar(select(func.count()).select_from(table)) == 0
        accepted = await client.post("/api/v1/training/jobs", headers=headers, json={"spec": json.loads(intent)})
        assert accepted.status_code == 202
        replay = await client.post("/api/v1/training/jobs", headers=headers, json={"spec": json.loads(intent)})
        assert replay.json()["job_id"] == accepted.json()["job_id"]


@pytest.mark.parametrize("terminal", ["FAILED", "CANCELLED", "SUCCEEDED"])
def test_one_hundred_late_results_cannot_reopen_a_terminal_job(components, actor, intent, terminal):
    binding, evaluation, _ = evidence(components, actor, intent)
    command = SQLOutboxRepository(components.database).lease(1)[0].command
    claim = components.training.claim(command)
    if terminal == "SUCCEEDED":
        components.training.finish(claim, binding.binding_id, evaluation.evaluation_id)
    else:
        if terminal == "CANCELLED":
            components.services.training.cancel(actor, claim.job.job_id)
        components.training.stop(claim, terminal, confirmed=True)
    revision = components.training.get(claim.job.job_id).revision
    for _ in range(100):
        assert components.training.claim(command).already_complete
        with pytest.raises(Conflict):
            components.training.execution_started(claim, "stale-execution")
    assert components.training.get(claim.job.job_id).state == terminal
    assert components.training.get(claim.job.job_id).revision == revision


def test_repeated_prediction_failures_release_physical_slots():
    class FailingRuntime:
        def predict(self, values):
            raise ValueError("injected model failure")

        def close(self):
            pass

    executor = BoundedPredictionExecutor(FailingRuntime(), capacity=1)
    try:
        for _ in range(100):
            with pytest.raises(ValueError):
                executor.predict(((1.0, 1.0),))
    finally:
        executor.close()


@pytest.mark.parametrize("require_stack", [False, True])
def test_acceptance_collection_keeps_backend_services_and_separates_other_gates(tmp_path, require_stack):
    import os
    import subprocess

    from scripts import verify_ml_acceptance as runner

    result = subprocess.run(
        [*runner.pytest_command(tmp_path, require_stack=require_stack), "--collect-only"],
        cwd=runner.ROOT, env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"},
        capture_output=True, text=True, timeout=60, check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    collected = result.stdout
    assert "test_live_backend_train_approve_predict_rollout_rollback_and_revoke" in collected
    assert "test_real_receiver_persists_before_ack_and_deduplicates" in collected
    assert "test_json_contract_rejects_nonfinite_duplicate_and_deep_values" in collected
    assert ("test_live_warehouse_postgres_and_independent_worker" in collected) is not require_stack
    assert ("test_worker_and_management_share_raw_storage_with_least_privilege_mounts" in collected) is not require_stack
    assert ("test_identity_sql.py" in collected) is not require_stack
    assert collected.count("<Function test_imported_providers_render_only_role_scoped_mounts[") == (0 if require_stack else 5)
    assert ("<Function test_native_provider_on_prebuilt_external_without_databricks>" in collected) is not require_stack
    assert "<Function test_identical_rerun_preserves_private_files_and_disable_retains_them>" in collected
    assert "test_invalid_private_enrollment_rejected_before_publication" in collected
    assert "test_multifile_failure_restores_old_removes_new_and_cleans_staging" in collected
    for node in runner.EXTERNAL_PROVIDER_CASES:
        test_name = node.split("::", 1)[1]
        assert (f"<Function {test_name}>" in collected) is not require_stack
    assert "test_oracle_sdk_rejects_untrusted_tls" in collected
    assert "test_s3_sdk_tls_listing_and_signed_scope" in collected


def test_stack_acceptance_rejects_skipped_required_case_and_compiles_readonly_source(tmp_path, monkeypatch):
    import subprocess
    import sys
    from types import SimpleNamespace

    from scripts import verify_ml_acceptance as runner

    output = tmp_path / "acceptance"
    for name in ("ML_TEST_DATABASE_URL", "ML_TEST_AMQP_URL", "ML_TEST_REDIS_URL",
                 "ML_TEST_MANAGEMENT_URL", "ML_TEST_PREDICTION_URL"):
        monkeypatch.setenv(name, "isolated-test-endpoint")
    monkeypatch.setattr(sys, "argv", ["verify_ml_acceptance.py", "--require-stack",
                                      "--output-dir", str(output)])
    actual_run = subprocess.run
    environments = {}

    def successful_checks_with_skipped_required_case(command, **options):
        if command[1:3] == ["-m", "compileall"]:
            environments["compile"] = options["env"]
        if command[1:3] == ["-m", "pytest"]:
            (output / "junit.xml").write_text(
                '<testsuite tests="1" failures="0" errors="0" skipped="1">'
                '<testcase classname="tests.ml.test_backend" name="test_required_backend[private]"><skipped message="private fixture"/>'
                '</testcase></testsuite>'
            )
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(runner.subprocess, "run", successful_checks_with_skipped_required_case)
    assert runner.main() == 1
    report = json.loads((output / "result.json").read_text())
    assert report["functional_backend_accepted"] is False
    assert "Required suite contains skipped cases" in report["acceptance_blockers"]
    assert report["separate_qualifications"]
    assert report["skipped_cases"] == ["tests.ml.test_backend::test_required_backend"]
    assert {item["status"] for item in report["external_provider_qualifications"].values()} == {"NOT_RUN"}

    source = tmp_path / "readonly-source"
    source.mkdir()
    (source / "module.py").write_text("value = 1\n")
    source.chmod(0o555)
    try:
        result = actual_run(
            [sys.executable, "-m", "compileall", "-q", str(source)],
            env=environments["compile"], capture_output=True, text=True, timeout=30, check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
        assert not (source / "__pycache__").exists()
        assert list((output / "pycache").rglob("module.*.pyc"))
    finally:
        source.chmod(0o755)


def test_acceptance_pytest_diagnostics_preserve_bounded_progress_on_timeout(tmp_path, monkeypatch):
    import subprocess
    import sys
    from types import SimpleNamespace

    from scripts import verify_ml_acceptance as runner

    command = runner.pytest_command(tmp_path, require_stack=True)
    assert "-v" in command and "--durations=30" in command and "--tb=short" in command
    assert "-o" in command and "faulthandler_timeout=45" in command
    assert "--junitxml=" + str(tmp_path / "junit.xml") in command

    output = tmp_path / "acceptance"
    for name in ("ML_TEST_DATABASE_URL", "ML_TEST_AMQP_URL", "ML_TEST_REDIS_URL",
                 "ML_TEST_MANAGEMENT_URL", "ML_TEST_PREDICTION_URL"):
        monkeypatch.setenv(name, "isolated-test-endpoint")
    monkeypatch.setattr(sys, "argv", ["verify_ml_acceptance.py", "--require-stack",
                                      "--output-dir", str(output)])

    def timeout_main_suite(argv, **options):
        if argv[1:4] == ["-m", "pytest", "tests/ml"]:
            assert options["timeout"] == runner.PYTEST_CHECK_TIMEOUT_SECONDS
            assert options["env"]["PYTHONUNBUFFERED"] == "1"
            options["stdout"].write(
                "tests/ml/test_one.py::test_pass PASSED [ 33%]\n"
                "tests/ml/test_two.py::test_fail FAILED [ 66%]\n"
                "Authorization: Bearer synthetic-secret-must-not-appear\n"
                "tests/ml/test_three.py::test_active Timeout (0:00:45)!\n"
            )
            options["stdout"].flush()
            raise subprocess.TimeoutExpired(argv, options["timeout"])
        if argv[1:4] == ["-m", "pytest", runner.EBM_LIVE_CASE]:
            (output / "ebm-junit.xml").write_text(
                '<testsuite tests="1" failures="0" errors="0" skipped="0">'
                '<testcase name="ebm_live"/></testsuite>'
            )
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(runner.subprocess, "run", timeout_main_suite)
    assert runner.main() == 1
    raw = (output / "result.json").read_text()
    assert "synthetic-secret-must-not-appear" not in raw
    report = json.loads(raw)
    assert report["status"] == "FULL_BACKEND_NOT_ACCEPTED"
    assert report["functional_backend_accepted"] is False
    assert "Required suite did not produce its execution report" in report["acceptance_blockers"]
    assert "One or more executable checks failed" in report["acceptance_blockers"]
    assert report["incomplete_pytest"] == {
        "completed_outcomes": {
            "passed": 1, "failed": 1, "error": 0, "skipped": 0, "xfail": 0, "xpass": 0,
        },
        "completed_total": 2,
        "failed_nodeids": ["tests/ml/test_two.py::test_fail"],
        "failed_nodeids_truncated": False,
        "last_completed_nodeid": "tests/ml/test_two.py::test_fail",
        "last_active_nodeid": "tests/ml/test_three.py::test_active",
    }


@pytest.fixture
def lineage_probe(monkeypatch):
    from scripts import k8s_acceptance_fixture as fixture

    clock = SimpleNamespace(now=0.0)

    def sleep(seconds):
        assert seconds > 0
        clock.now += seconds

    monkeypatch.setattr(
        fixture,
        "time",
        SimpleNamespace(
            monotonic=lambda: clock.now,
            time=lambda: 1000 + clock.now,
            sleep=sleep,
        ),
    )
    monkeypatch.setattr(fixture, "TERMINAL_OBSERVATION_SECONDS", 3)
    binding = SimpleNamespace(
        binding_id="binding-1",
        registered_name="qualified-model",
        attempt_id="attempt-1",
        version="2",
        run_id="f" * 32,
        manifest_digest="a" * 64,
        binding_digest="d" * 64,
        artifact_ref="runs:/fixture/bundle",
    )
    dataset = "b" * 64
    version = {
        "name": binding.registered_name,
        "version": 2,
        "run_id": binding.run_id,
        "tags": {"manifest_digest": binding.manifest_digest},
    }
    run = {
        "run_id": binding.run_id,
        "lifecycle": "active",
        "status": "RUNNING",
        "tags": {"dataset_digest": dataset, "attempt_id": binding.attempt_id},
    }

    def remote(responses):
        calls = []
        reads = iter(responses)

        def call(operation, *args, deadline=None):
            calls.append(operation)
            if operation == "model_version.lookup":
                assert args == (binding.registered_name, binding.attempt_id)
                return {"items": [{**version, "version": 1}, version], "more": False}
            assert operation == "run.get" and args == (binding.run_id,)
            assert deadline == 1003 and clock.now < 3
            reply = next(reads)
            if isinstance(reply, Exception):
                raise reply
            return {**run, **reply}

        return SimpleNamespace(call=call, calls=calls)

    return SimpleNamespace(
        fixture=fixture,
        clock=clock,
        binding=binding,
        version=version,
        dataset=dataset,
        remote=remote,
    )


@pytest.mark.parametrize("states", [("FINISHED",), ("RUNNING", "FINISHED")])
def test_correct_terminal_run_is_observed_read_only(lineage_probe, states):
    probe = lineage_probe
    remote = probe.remote([{"status": state} for state in states])
    progress = {}
    probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
    assert remote.calls == ["model_version.lookup"] + ["run.get"] * len(states)
    assert progress["initial_run_status"] == states[0]
    assert progress["run_status"] == "FINISHED"
    assert progress["terminal_elapsed_ms"] == (len(states) - 1) * 1000


def test_running_until_deadline_never_starts_another_remote_read(lineage_probe):
    probe = lineage_probe
    remote = probe.remote([{}, {}, {}])
    progress = {}
    with pytest.raises(probe.fixture.TerminalSyncTimeout) as caught:
        probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
    assert probe.clock.now == 3
    assert remote.calls == ["model_version.lookup", "run.get", "run.get", "run.get"]
    receipt = probe.fixture.lineage_failure(progress["phase"], caught.value, progress)
    assert receipt["phase"] == "lineage.terminal_sync"
    assert receipt["error_code"] == "TRACKER_TERMINAL_SYNC_TIMEOUT"
    assert receipt["run_status"] == "RUNNING"


def test_late_finished_reply_cannot_complete_the_observation(lineage_probe):
    probe = lineage_probe
    remote = probe.remote([{"status": "FINISHED"}])
    original = remote.call

    def call(operation, *args, **kwargs):
        result = original(operation, *args, **kwargs)
        if operation == "run.get":
            probe.clock.now = 3
        return result

    remote.call = call
    progress = {}
    with pytest.raises(probe.fixture.TerminalSyncTimeout):
        probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
    assert progress["run_status"] == "FINISHED"
    assert remote.calls == ["model_version.lookup", "run.get"]


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"status": "FAILED"}, "TRACKER_TERMINAL_STATE_CONFLICT"),
        ({"status": "KILLED"}, "TRACKER_TERMINAL_STATE_CONFLICT"),
        ({"run_id": "other"}, "TRACKER_RUN_IDENTITY_MISMATCH"),
        ({"lifecycle": "deleted"}, "TRACKER_RUN_IDENTITY_MISMATCH"),
        (
            {"tags": {"dataset_digest": "other", "attempt_id": "attempt-1"}},
            "TRACKER_DATASET_MISMATCH",
        ),
        ({"tags": {"attempt_id": "attempt-1"}}, "MISSING_LINEAGE_FIELD"),
    ],
)
def test_terminal_observation_does_not_hide_conflicts(lineage_probe, changes, code):
    probe = lineage_probe
    remote = probe.remote([changes, {"status": "FINISHED"}])
    progress = {}
    with pytest.raises((ValueError, KeyError)) as caught:
        probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
    assert probe.fixture.lineage_failure(progress["phase"], caught.value)["error_code"] == code
    assert remote.calls == ["model_version.lookup", "run.get"]
    assert probe.clock.now == 0


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        ({"run_id": "other-run"}, "TRACKER_VERSION_RUN_MISMATCH"),
        ({"tags": {"manifest_digest": "other"}}, "TRACKER_MANIFEST_MISMATCH"),
    ],
)
def test_exact_version_conflict_fails_before_polling(lineage_probe, changes, code):
    probe = lineage_probe
    probe.version.update(changes)
    remote = probe.remote([])
    with pytest.raises(ValueError, match=code):
        probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, {})
    assert remote.calls == ["model_version.lookup"]


@pytest.mark.parametrize(
    ("errors", "successful", "count"),
    [
        (["CONNECTION_FAILURE"], True, 2),
        (["DEPENDENCY_TIMEOUT", "DEPENDENCY_UNAVAILABLE"], False, 2),
        (["AUTHENTICATION_FAILURE"], False, 1),
        (["AUTHORIZATION_FAILURE"], False, 1),
    ],
)
def test_tracking_read_retries_are_bounded_by_dependency_class(
    lineage_probe, errors, successful, count
):
    probe = lineage_probe
    error_class = probe.fixture.RemoteFailure
    remote = probe.remote([*[error_class(code) for code in errors], {"status": "FINISHED"}])
    progress = {}
    if successful:
        probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
        assert progress["run_status"] == "FINISHED"
    else:
        with pytest.raises(error_class) as caught:
            probe.fixture.verify_tracker_lineage(remote, probe.binding, probe.dataset, progress)
        assert caught.value.code == errors[-1]
        receipt = probe.fixture.lineage_failure(progress["phase"], caught.value)
        assert receipt["exception_category"] == "mlflow_transport"
        assert receipt["retryable"] is (count == 2)
    assert remote.calls == ["model_version.lookup"] + ["run.get"] * count


@pytest.mark.parametrize(
    ("bundle_matches", "obligation_state", "code"),
    [
        (True, "PENDING", None),
        (True, "DONE", None),
        (True, "BLOCKED", "TRACKER_TERMINAL_SYNC_BLOCKED"),
        (True, None, "TRACKER_FINISH_OBLIGATION_MISMATCH"),
        (False, "DONE", "BUNDLE_DATASET_MISMATCH"),
    ],
)
def test_verified_terminal_run_still_requires_independent_bundle_lineage(
    lineage_probe, monkeypatch, bundle_matches, obligation_state, code
):
    from src.infrastructure.serving import materializer

    probe = lineage_probe
    remote = probe.remote([{"status": "FINISHED"}])
    monkeypatch.setattr(probe.fixture, "MLflowTransport", lambda _uri: remote)
    verification = []

    class Materializer:
        def __init__(self, root, uri):
            assert (root, uri) == ("store", "http://tracker")

        def materialize(self, ref, digest):
            assert (ref, digest) == (probe.binding.artifact_ref, probe.binding.manifest_digest)
            verification.append("materialized")
            return "bundle"

    def verify(bundle, digest):
        assert (bundle, digest) == ("bundle", probe.binding.manifest_digest)
        verification.append("verified")
        return {
            "lineage": {"dataset_digest": probe.dataset if bundle_matches else "wrong"},
            "producer": {"job_id": "producer-1"},
        }

    monkeypatch.setattr(materializer, "BundleMaterializer", Materializer)
    monkeypatch.setattr(materializer, "verify_bundle", verify)
    value = {
        "ebm_reference": {"content_digest": probe.dataset},
        "dataset_evidence": {"state": "SUCCEEDED"},
    }
    settings = SimpleNamespace(tracking_uri="http://tracker", artifact_root="store")
    connection = object()
    database = SimpleNamespace(transaction=lambda: nullcontext(connection))

    def obligation(db, attempt, kind):
        assert (db, attempt, kind) == (connection, probe.binding.attempt_id, "FINISH")
        verification.append("finish evidence")
        if obligation_state is None:
            return None
        return {
            "state": obligation_state,
            "remote_id": probe.binding.run_id,
            "evidence": json.dumps(
                {
                    "binding_id": probe.binding.binding_id,
                    "binding_digest": probe.binding.binding_digest,
                    "manifest_digest": probe.binding.manifest_digest,
                    "job_id": "producer-1",
                }
            ),
        }

    monkeypatch.setattr(probe.fixture, "tracking_operation", obligation)
    progress = {}
    if code is None:
        result = probe.fixture.verify_ebm_lineage(probe.binding, value, settings, database, progress)
        assert result["producer_job_id"] == "producer-1"
        assert result["run_status"] == "FINISHED"
        assert result["finish_state"] == obligation_state
        assert result["manifest_digest"] == probe.binding.manifest_digest
    else:
        with pytest.raises(ValueError, match=code) as caught:
            probe.fixture.verify_ebm_lineage(probe.binding, value, settings, database, progress)
        receipt = probe.fixture.lineage_failure(progress["phase"], caught.value, progress)
        assert receipt["error_code"] == code
        if obligation_state == "BLOCKED":
            assert receipt["finish_state"] == "BLOCKED"
    expected = ["materialized", "verified"]
    if bundle_matches:
        expected.append("finish evidence")
    assert verification == expected
