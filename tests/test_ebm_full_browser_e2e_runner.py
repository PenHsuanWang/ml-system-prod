"""Focused C3 harness safety and evidence tests. Runtime acceptance uses the Compose CLI."""

import errno
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from scripts import run_ebm_full_browser_e2e as runner
from scripts.fixtures.ebm_public_api import Failure


@pytest.fixture
def stack(tmp_path):
    work = tmp_path / "owned"
    work.mkdir()
    return runner.Stack(work, "ml-c3-0123456789abcdef", [18010, 18011, 18012], {})


@pytest.mark.skipif(shutil.which("docker") is None, reason="Docker Compose CLI unavailable")
@pytest.mark.parametrize("empty_catalog", [False, True])
def test_c3_rendered_compose_contract_requires_shared_mounts_and_loopback_only(
    stack, empty_catalog
):
    runner.configure(stack, 18080, 18012, empty_catalog=empty_catalog)
    model = json.loads(stack.command("TEST_MODEL", "config", "--format", "json"))
    safe = stack.report["compose"]
    assert stack.report["empty_catalog"] is empty_catalog
    catalog = stack.work / "catalog"
    if empty_catalog:
        assert json.loads((catalog / "connections.json").read_bytes()) == {}
        assert json.loads((catalog / "policy.json").read_bytes())["grants"] == []
        roles = {
            name
            for name, service in model["services"].items()
            for mount in service.get("volumes", [])
            if mount["source"] == str(catalog) and mount.get("read_only")
        }
        assert roles == {"management"}
    else:
        assert not catalog.exists()
    assert safe["snapshot_consumer_read_only"]
    assert safe["publications"] == {"frontend": 18080, "mlflow_readback": 18012}
    assert "dataset-build-worker" in safe["services"]
    assert "environment" not in json.dumps(safe)
    assert "mongo" not in safe["services"]
    raw = next(
        item
        for item in model["services"]["dataset-build-worker"]["volumes"]
        if item["target"] == "/app/var/raw-snapshots"
    )
    raw["read_only"] = False
    with pytest.raises(Failure, match="COMPOSE_MOUNT_ACCESS"):
        runner.validate_model(model, stack, 18080, 18012)
    raw["read_only"] = True
    model["services"]["frontend"]["ports"][0]["host_ip"] = "0.0.0.0"
    with pytest.raises(Failure, match="UNEXPECTED_COMPOSE_BINDING"):
        runner.validate_model(model, stack, 18080, 18012)


@pytest.mark.parametrize("unknown", ["/api/v1/token", "..", "url?key=value", "a\nb"])
def test_operator_rendezvous_rejects_unsafe_identity(unknown):
    with pytest.raises(Failure):
        runner.validate_operator_request(
            {"job_id": "job-1", "binding_id": unknown, "evaluation_id": "eval-1"},
            runner.MODEL_REQUEST_KEYS,
        )


def test_verification_cannot_substitute_for_persisted_approval():
    proof = {"job_id": "job-1", "binding_id": "binding-1", "evaluation_id": "eval-1"}
    assert runner.validate_operator_request(proof, runner.MODEL_REQUEST_KEYS) == proof
    with pytest.raises(Failure, match="INVALID_OPERATOR_REQUEST"):
        runner.validate_operator_request(proof, runner.PUBLICATION_REQUEST_KEYS)
    with pytest.raises(Failure, match="OPERATOR_REQUEST_CHANGED"):
        runner.publish_for_browser(
            None,  # Must fail before any stack access.
            1,
            {**proof, "approval_id": "approval-1", "binding_id": "some-other-binding"},
            proof,
            {},
            None,
            "actor-1",
            "never-used",
        )


@pytest.mark.parametrize(
    ("change", "expected_error"),
    [
        ("none", "TEST_PUBLICATION_REACHED"),
        ("actor", "BROWSER_OPERATOR_APPROVAL"),
        ("digest", "OPERATOR_APPROVAL_READBACK"),
    ],
)
def test_publication_checks_write_actor_and_independent_approval_history(
    stack, monkeypatch, change, expected_error
):
    job = {"job_id": "job-1", "binding_id": "binding-1", "evaluation_id": "eval-1"}
    request = {**job, "approval_id": "approval-1"}
    verified = {
        **job,
        "binding_digest": "b" * 64,
        "report_digest": "c" * 64,
        "manifest_digest": "d" * 64,
    }
    observed = {
        "approval-1": {
            "approval_id": "approval-1",
            "evaluation_id": "eval-1",
            "approver_id": "other-actor" if change == "actor" else "reviewer-1",
        }
    }
    approval_record = {
        "approval_id": "approval-1",
        "model_binding_id": "binding-1",
        "evaluation_id": "eval-1",
        "binding_digest": "a" * 64 if change == "digest" else verified["binding_digest"],
        "report_digest": verified["report_digest"],
        "environment": "dev",
        "created_at": 1.0,
    }
    publish = Mock(side_effect=Failure("TEST_PUBLICATION_REACHED"))
    monkeypatch.setattr(stack, "publish_contract", publish)

    def read_history(http_request):
        assert http_request.method == "GET"
        assert http_request.url.path.endswith("/model_registry/bindings/binding-1/approvals")
        return httpx.Response(200, json={"items": [approval_record]})

    with (
        httpx.Client(base_url="http://test", transport=httpx.MockTransport(read_history)) as client,
        pytest.raises(Failure, match=expected_error),
    ):
        runner.publish_for_browser(
            stack, 1, request, verified, observed, client, "reviewer-1", "token"
        )

    if change == "none":
        publish.assert_called_once_with("binding-1", "token")
    else:
        publish.assert_not_called()


def test_evidence_only_keeps_known_resource_fields():
    value = {
        "stage": "dataset",
        "evidence": {
            "dataset": {"job_id": "job-1", "receipt_digest": "a" * 64, "http_status": 200}
        },
    }
    assert runner.browser_evidence({**value, "raw": "do-not-persist"}) == value
    value["evidence"]["dataset"]["token"] = "not-public"
    with pytest.raises(Failure, match="UNKNOWN_BROWSER_FIELD"):
        runner.browser_evidence(value)
    value["evidence"]["dataset"].pop("token")
    value["evidence"]["dataset"]["receipt_digest"] = "not-a-digest"
    with pytest.raises(Failure):
        runner.browser_evidence(value)


def test_report_requires_exact_playwright_case_and_removes_raw_errors():
    report = {
        "stats": {"expected": 1, "unexpected": 0, "flaky": 0, "skipped": 0, "duration": 180},
        "suites": [
            {
                "specs": [
                    {
                        "title": runner.BROWSER_CASE,
                        "tests": [
                            {
                                "status": "expected",
                                "results": [
                                    {
                                        "status": "passed",
                                        "duration": 180,
                                        "stdout": ["do-not-persist"],
                                    },
                                ],
                            }
                        ],
                    }
                ]
            }
        ],
    }
    assert runner.browser_result(report) == {
        "expected": 1,
        "unexpected": 0,
        "flaky": 0,
        "skipped": 0,
    }
    report["suites"][0]["specs"][0]["title"] = "Other smoke test"
    with pytest.raises(Failure, match="WRONG_BROWSER_SCENARIO"):
        runner.browser_result(report)


def test_atomic_operator_reply_uses_only_the_private_owned_directory(tmp_path):
    previous_mask = os.umask(0o077)
    try:
        key = tmp_path / "verified-1.json"
        proof = {"binding_id": "binding-1", "report_digest": "b" * 64}
        runner.respond_to_browser(key, proof)
        assert runner.read_capped(key) == proof
        assert key.stat().st_mode & 0o077 == 0
        assert not key.with_suffix(".tmp").exists()
        with pytest.raises(Failure, match="EVIDENCE_EXCEEDS_LIMIT"):
            runner.read_capped(key, 16)
    finally:
        os.umask(previous_mask)


def test_failed_cleanup_preserves_owned_bind_source(stack, monkeypatch):
    stack.started = True

    def fail(label, *args, **_settings):
        assert label == "COMPOSE_TEARDOWN"
        assert args == ("down", "--volumes", "--remove-orphans")
        raise Failure("COMPOSE_TEARDOWN_EXIT_1")

    monkeypatch.setattr(stack, "command", fail)
    with pytest.raises(Failure, match="COMPOSE_TEARDOWN_EXIT_1"):
        stack.cleanup()
    assert stack.runtime.is_dir()
    assert stack.inbox.is_dir()
    assert Path(stack.compose[stack.compose.index("--env-file") + 1]).parent == stack.work


def test_exhausted_runtime_storage_is_a_sanitized_blocker(tmp_path, monkeypatch):
    report = tmp_path / "blocked.json"

    def exhausted(**_kwargs):
        raise OSError(errno.ENOSPC, "do-not-persist-private-path")

    monkeypatch.setattr(runner.tempfile, "mkdtemp", exhausted)
    monkeypatch.setattr("sys.argv", ["runner", "--check-config", "--report", str(report)])
    before = os.umask(0o077)
    try:
        assert runner.main() == 2
    finally:
        os.umask(before)
    contents = report.read_text()
    assert "do-not-persist-private-path" not in contents
    result = json.loads(contents)
    assert result["failure"] == {
        "phase": "preflight",
        "status": "BLOCKED",
        "scenario": 3,
        "code": "OWNED_RUNTIME_STORAGE_EXHAUSTED",
    }
    assert result["scenarios"]["C3-V03"]["status"] == "BLOCKED"
    assert result["scenarios"]["C3-V04"]["status"] == "NOT_RUN"
    assert result["cleanup"] == "NOT_NEEDED"


@pytest.mark.parametrize(
    ("stage", "successful", "failed", "pending"),
    [
        ("trained-1", ["build-complete", "dataset", "training-1"], 30, (31, 33, 43)),
        ("route-1", ["approval-history-1", "deployment-1", "active-1"], 45, (46, 48, 49)),
        ("prediction-1", ["gateway-1", "portal-contract-1", "prediction-http-1"], 49, (50, 51, 58)),
    ],
)
def test_partial_browser_failure_keeps_completed_checkpoints(stage, successful, failed, pending):
    progress = runner.browser_evidence(
        {
            "stage": stage,
            "evidence": {event: {"elapsed_ms": 1} for event in successful},
        }
    )
    report = {
        "backend_ready": True,
        "browser": progress,
        "cleanup": "FAIL",
        "cleanup_error": "DOWN_FAILED",
    }
    runner.record_failure(report, "runtime", Failure("C3_BROWSER_FAILED"))
    matrix = runner.scenario_results(report)
    assert len(matrix) == 70
    assert matrix[f"C3-V{failed:02}"] == {"status": "FAIL", "evidence": "C3_BROWSER_FAILED"}
    assert matrix["C3-V05"]["status"] == "PASS"
    for stage in successful:
        assert matrix[f"C3-V{runner.BROWSER_SCENARIOS[stage]:02}"]["status"] == "PASS"
    for scenario in (*pending, 9, 10, 67, 70):
        assert matrix[f"C3-V{scenario:02}"]["status"] == "NOT_RUN"
    assert matrix["C3-V69"] == {"status": "FAIL", "evidence": "DOWN_FAILED"}


def test_partial_backend_startup_is_a_failure_even_with_reported_services():
    report = {
        "active_scenario": 5,
        "services": {"management": {"state": "running"}},
        "preflight_verified": True,
        "compose": {"publications": {}},
    }
    runner.record_failure(report, "runtime", Failure("INGESTION_WORKER_HEALTH_EXIT_1"))
    matrix = runner.scenario_results(report)
    assert matrix["C3-V02"]["status"] == "PASS"
    assert matrix["C3-V05"] == {"status": "FAIL", "evidence": "INGESTION_WORKER_HEALTH_EXIT_1"}
    assert matrix["C3-V06"]["status"] == "NOT_RUN"


@pytest.mark.parametrize("state", ["QUEUED", "CANCEL_REQUESTED"])
def test_resume_requires_exact_nonterminal_job(state):
    def respond(request):
        assert request.method == "GET"
        assert request.url.path == "/api/v1/training/jobs/held-job"
        return httpx.Response(200, json={"job_id": "held-job", "state": state})

    with httpx.Client(
        base_url="http://localhost", transport=httpx.MockTransport(respond)
    ) as client:
        with pytest.raises(Failure, match="C3_SUPERVISOR_JOB_MISMATCH"):
            runner.verify_held_job(client, {"job_id": "another-job"}, {"job_id": "held-job"})
        if state == "QUEUED":
            assert (
                runner.verify_held_job(client, {"job_id": "held-job"}, {"job_id": "held-job"})
                == "held-job"
            )
        else:
            with pytest.raises(Failure, match="C3_HELD_JOB_NOT_NONTERMINAL"):
                runner.verify_held_job(client, {"job_id": "held-job"}, {"job_id": "held-job"})


@pytest.mark.parametrize("reason", ["interrupt", "stop_timeout", "hold_deadline"])
def test_supervisor_is_restored_after_incomplete_observation(stack, monkeypatch, reason):
    (stack.work / "hold-supervisor.json").write_text("{}")
    commands = []

    def command(_label, *arguments, **_kwargs):
        commands.append(arguments)
        if arguments[0] == "stop" and reason == "stop_timeout":
            raise Failure("C3_SUPERVISOR_STOP_DEADLINE")

    class Browser:
        def poll(self):
            return None

        returncode = None

    now = 0.0

    def expire_or_interrupt(_seconds):
        nonlocal now
        if reason == "interrupt":
            raise KeyboardInterrupt
        now = runner.SUPERVISOR_HOLD_SECONDS

    monkeypatch.setattr(stack, "command", command)
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *_args, **_kwargs: Browser())
    monkeypatch.setattr(runner, "stop_browser", lambda _process: None)
    monkeypatch.setattr(runner.time, "monotonic", lambda: now)
    monkeypatch.setattr(runner.time, "sleep", expire_or_interrupt)
    failure = KeyboardInterrupt if reason == "interrupt" else Failure
    with pytest.raises(failure) as caught:
        runner.run_browser(stack, {}, {}, "http://localhost", "http://localhost", "unused")
    if reason == "hold_deadline":
        assert str(caught.value) == "C3_SUPERVISOR_HOLD_DEADLINE"
    assert commands == [("stop", "--timeout", "8", "supervisor"), ("start", "supervisor")]
    assert stack.report["supervisor_restoration"] == "PASS"


def test_diagnostics_keep_only_owned_state_and_preserve_first_failure(stack, monkeypatch):
    original = {"phase": "runtime", "scenario": 30, "status": "FAIL", "code": "C3_BROWSER_FAILED"}
    stack.report["failure"] = original.copy()

    def command(label, *args, **_kwargs):
        if label == "FAILED_SERVICE_STATUS":
            return '{"Service":"management","State":"running","Internal":"private-data"}'
        if label == "FAILED_CONTAINER_IDS":
            return "a" * 64
        assert label == "FAILED_SERVICE_LOG_CHECK"
        return "private-credential: no space left on device"

    def inspect(_label, command, **_kwargs):
        assert command[-1] == "a" * 64
        return f"/{stack.project}-supervisor-1|exited|137|true\n/unowned-worker|exited|137|true"

    monkeypatch.setattr(stack, "command", command)
    monkeypatch.setattr(stack, "run", inspect)
    runner.diagnose_runtime(stack)
    assert stack.report["failure"] == original
    assert stack.report["diagnostics"]["services"]["management"]["state"] == "running"
    assert stack.report["diagnostics"]["containers"] == {
        "supervisor-1": {"state": "exited", "exit_code": 137, "oom_killed": True},
    }
    assert stack.report["diagnostics"]["storage_exhausted"] is True
    assert "private" not in json.dumps(stack.report)

    def unavailable(*_args, **_kwargs):
        raise Failure("OWNED_INSPECT_UNAVAILABLE")

    monkeypatch.setattr(stack, "run", unavailable)
    runner.diagnose_runtime(stack)
    assert stack.report["failure"] == original
    assert stack.report["diagnostic_errors"] == ["oom:OWNED_INSPECT_UNAVAILABLE"]


def test_negative_probes_reuse_real_chain_and_require_expected_denials(stack):
    settings = {"endpoint": "owned-endpoint", "dataset": "owned-dataset"}
    observed = {
        "approval-1": {
            "binding_id": "binding-1",
            "approval_id": "approval-1",
            "evaluation_id": "eval-1",
        },
        "snapshot-fdc": {"snapshot_id": "fdc-1", "manifest_digest": "a" * 64},
        "snapshot-wafer": {"snapshot_id": "wafer-1", "manifest_digest": "b" * 64},
    }
    example = {
        "endpoint_id": "owned-endpoint",
        "pad_order": ["a", "b"],
        "instances": [{"features": [1]}],
    }
    completed = set()

    def respond(request):
        role = request.headers["x-test-role"]
        path = request.url.path
        if path == "/api/v1/deployments":
            assert role == "reviewer"
            assert json.loads(request.content) == {
                "endpoint_id": "owned-endpoint",
                "model_binding_id": "binding-1",
                "approval_id": "approval-1",
            }
        if path == "/api/v1/datasets/build-jobs":
            assert role == "producer"
            assert request.headers["Idempotency-Key"] == "c3-bad-build-input"
            assert json.loads(request.content)["inputs"] == [
                {"role": "fdc", "snapshot_id": "fdc-1", "manifest_digest": "0" * 64},
                {"role": "wafer", "snapshot_id": "wafer-1", "manifest_digest": "b" * 64},
            ]
            completed.add("manifest")
            return httpx.Response(409)
        if path == "/api/v1/prediction/predict":
            if role == "foreign_gateway":
                assert json.loads(request.content) == example
                completed.add("foreign")
                return httpx.Response(404)
            return httpx.Response(413 if len(request.content) > 8 * 1024 * 1024 else 422)
        if path.startswith(("/api/v1/prediction/endpoints/", "/api/v1/ingestion/snapshots/")):
            return httpx.Response(404)
        return httpx.Response(403)

    from contextlib import ExitStack

    with ExitStack() as clients:
        roles = {
            role: clients.enter_context(
                httpx.Client(
                    base_url="http://localhost",
                    headers={"x-test-role": role},
                    transport=httpx.MockTransport(respond),
                )
            )
            for role in (
                "producer",
                "reviewer",
                "predictor",
                "predictor_gateway",
                "foreign",
                "foreign_gateway",
            )
        }
        runner.verify_negative_probes(
            stack, settings, roles, {"request_example": example}, observed
        )
    assert completed == {"manifest", "foreign"}
    assert stack.report["negative_http"]["reviewer_deployment"]["status"] == 403
    negatives = runner.scenario_results(stack.report)
    assert negatives["C3-V62"]["status"] == "NOT_RUN"  # UI proof is independently required.
    assert negatives["C3-V60"]["status"] == "NOT_RUN"


def test_cleanup_after_stack_initialization_failure_preserves_original_report(
    tmp_path, monkeypatch
):
    report = tmp_path / "blocked.json"

    def fail_init(*_args):
        raise Failure("STACK_INITIALIZATION_FAILED")

    def fail_cleanup(path):
        assert path.parent == tmp_path
        raise OSError(errno.EACCES, "private-owned-path")

    # Exercise the cleanup branch independently of the host and checkout.
    monkeypatch.setattr(runner, "ROOT", tmp_path / "checkout")
    monkeypatch.setattr(runner.os, "getuid", lambda: 1000)
    monkeypatch.setattr(runner, "source_revision", lambda: "a" * 40)
    monkeypatch.setattr(
        runner.subprocess, "run", lambda *_args, **_kwargs: SimpleNamespace(returncode=0)
    )
    monkeypatch.setattr(runner, "Stack", fail_init)
    monkeypatch.setattr(runner.shutil, "rmtree", fail_cleanup)
    monkeypatch.setattr("sys.argv", ["runner", "--check-config", "--report", str(report)])
    before = os.umask(0o077)
    try:
        assert runner.main() == 1
    finally:
        os.umask(before)

    result = json.loads(report.read_text())
    assert result["failure"] == {
        "phase": "preflight",
        "status": "BLOCKED",
        "scenario": 3,
        "code": "STACK_INITIALIZATION_FAILED",
    }
    assert result["cleanup"] == "FAIL"
    assert result["cleanup_error"] == "PermissionError"
    assert "cleanup_project" not in result
    assert "cleanup_compose_arguments" not in result
    assert "private-owned-path" not in report.read_text()


@pytest.mark.parametrize(
    "state, code", [("FAILED", "BUILD_INPUT_ACCESS_DENIED"), ("SUCCEEDED", None)]
)
def test_failed_browser_dataset_build_reads_only_the_admitted_job(state, code):
    report = {"browser": {"stage": "build-complete", "evidence": {"build": {"job_id": "job-1"}}}}

    def read(request):
        assert request.method == "GET" and request.url.path == "/api/v1/datasets/build-jobs/job-1"
        return httpx.Response(
            200,
            json={
                "job_id": "job-1",
                "state": state,
                "attempt_count": 1,
                "error_code": code,
                "diagnostics": "private fixture detail",
            },
        )

    with httpx.Client(base_url="http://127.0.0.1", transport=httpx.MockTransport(read)) as client:
        runner.diagnose_failed_dataset_build(report, client)
    assert report["failed_dataset_build"] == {
        "job_id": "job-1",
        "http_status": 200,
        "state": state,
        "attempt_count": 1,
        "error_code": code,
    }


def test_failed_browser_training_reads_only_the_admitted_job():
    report = {
        "browser": {
            "stage": "training-diagnostic-1",
            "evidence": {"training-1": {"job_id": "job-1"}},
        }
    }

    def read(request):
        assert request.method == "GET" and request.url.path == "/api/v1/training/jobs/job-1"
        return httpx.Response(
            200,
            json={
                "job_id": "job-1",
                "state": "SUCCEEDED",
                "error_code": None,
                "diagnostics": "private fixture detail",
            },
        )

    with httpx.Client(base_url="http://127.0.0.1", transport=httpx.MockTransport(read)) as client:
        runner.diagnose_failed_training(report, client)
    assert report["failed_training"] == {
        "job_id": "job-1",
        "http_status": 200,
        "state": "SUCCEEDED",
        "error_code": None,
    }


def test_acceptance_overlay_requires_a_canonical_runtime_before_compose_start():
    from bootstrap.init_config import local_defaults

    if shutil.which("docker") is None:
        pytest.skip("Docker Compose CLI unavailable")
    root = runner.ROOT
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("ML_", "COMPOSE_", "C2_", "APP_JWT_"))
    }
    env.update(local_defaults({}), ML_ACCEPTANCE_SQL_PASSWORD="test-only")
    args = [
        "docker",
        "compose",
        "--env-file",
        "/dev/null",
        "-f",
        "compose.ml.yaml",
        "-f",
        "compose.ml.acceptance.yaml",
        "config",
        "--quiet",
    ]
    for inputs in ({}, {"ML_ACCEPTANCE_VAR_DIR": "/tmp/legacy-test-root"}):
        outcome = subprocess.run(
            args, cwd=root, env={**env, **inputs}, capture_output=True, text=True, timeout=10
        )
        assert outcome.returncode != 0
        assert "set an isolated acceptance runtime directory" in outcome.stderr
    subprocess.run(
        args,
        cwd=root,
        env={**env, "ML_RUNTIME_ROOT": "/tmp/isolated-test-root"},
        check=True,
        capture_output=True,
        timeout=10,
    )


@pytest.mark.parametrize(
    ("environment", "before", "after", "expected"),
    [
        ({}, {"verified": True}, None, None),
        (
            {},
            {"verified": False, "error_code": "XMinioStorageFull"},
            None,
            "C3_ARTIFACT_STORAGE_EXHAUSTED",
        ),
        (
            {
                "C3_RECLAIM_DISPOSABLE_BUILD_CACHE": "1",
                "GITHUB_ACTIONS": "true",
                "RUNNER_ENVIRONMENT": "github-hosted",
                "DOCKER_HOST": "tcp://foreign",
            },
            {"verified": False, "error_code": "XMinioStorageFull"},
            None,
            "C3_ARTIFACT_STORAGE_EXHAUSTED",
        ),
        (
            {
                "C3_RECLAIM_DISPOSABLE_BUILD_CACHE": "1",
                "GITHUB_ACTIONS": "true",
                "RUNNER_ENVIRONMENT": "github-hosted",
            },
            {"verified": False, "error_code": "XMinioStorageFull"},
            {"verified": True},
            None,
        ),
    ],
)
def test_artifact_storage_reclaims_only_on_the_owned_hosted_runner(
    monkeypatch, environment, before, after, expected
):
    from types import SimpleNamespace

    calls = []
    stack = SimpleNamespace(
        project="synthetic-owned",
        env=environment,
        report={},
        run=lambda *args, **kwargs: calls.append((args, kwargs)),
    )
    monkeypatch.setattr(
        runner,
        "artifact_storage_probe",
        lambda value, sample: {"s3": before if sample == "before" else after},
    )

    class TrackingClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def put(self, path, **_kwargs):
            assert path.endswith("/hf01-capacity-probe/synthetic-owned/proxy")
            return SimpleNamespace(status_code=500)

    monkeypatch.setattr(runner.httpx, "Client", TrackingClient)
    if expected:
        with pytest.raises(runner.Failure, match=expected):
            runner.ensure_artifact_storage(stack, "http://127.0.0.1:5000")
    else:
        runner.ensure_artifact_storage(stack, "http://127.0.0.1:5000")
    if after:
        assert calls == [
            (
                (
                    "C3_HOSTED_BUILD_CACHE_RECLAIM",
                    [
                        "docker",
                        "--host",
                        "unix:///var/run/docker.sock",
                        "builder",
                        "prune",
                        "--all",
                        "--force",
                    ],
                ),
                {"seconds": 120},
            )
        ]
        assert stack.report["artifact_storage"]["after"]["s3"]["verified"]
        assert stack.report["artifact_storage"]["proxy_status_before"] == 500
    else:
        assert not calls
