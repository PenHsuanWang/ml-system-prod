"""Acceptance isolation and fail-closed evidence; no cluster or ML dependencies."""

import copy
import json
import stat
import subprocess
import sys
from types import SimpleNamespace

import pytest
import yaml

from scripts import verify_k8s_acceptance as runner
from scripts.k8s_acceptance_contract import (
    CHECKS,
    LINEAGE_DIAGNOSTIC,
    LINEAGE_PHASES,
    TRAINING_CHECKS,
    validate,
    validate_checkpoint,
)
from scripts.k8s_foundation import IMAGES, ROOT, prepare
from scripts.verify_k8s_acceptance import create_operator


def test_failure_before_runtime_configuration_is_safe_and_nonzero(tmp_path, monkeypatch, capsys):
    output = tmp_path / "var" / "evidence"
    secret = "Authorization: Bearer synthetic-private-token"
    revision = "b" * 40
    monkeypatch.setattr(runner, "ROOT", tmp_path)
    monkeypatch.setattr(
        sys, "argv", ["verify_k8s_acceptance", "--tools-image", "unused", "--output", str(output)]
    )
    monkeypatch.setattr(
        subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess([], 0, revision)
    )

    def unavailable(*args):
        raise subprocess.CalledProcessError(12, args, output=secret, stderr=secret)

    monkeypatch.setattr(runner, "run", unavailable)
    with pytest.raises(SystemExit, match="See failure.json") as stopped:
        runner.main()
    assert stopped.value.code != 0
    assert secret not in str(stopped.value)
    assert capsys.readouterr() == ("", "")
    assert json.loads((output / "failure.json").read_text()) == {
        "qualification_revision": revision,
        "scenario": "bootstrap",
        "operation": "setup",
        "phase": "bootstrap.runtime_config",
        "exception_category": "subprocess_exit",
        "error_code": "SUBPROCESS_FAILED",
        "exit_code": 12,
    }
    raw = output / "private-operation-error.log"
    assert secret in raw.read_text()
    assert stat.S_IMODE(raw.stat().st_mode) == 0o600


@pytest.mark.parametrize(
    "case", ["classified", "invalid", "invalid_metadata", "oversize", "before_entry"]
)
def test_lineage_failure_receipt_uses_only_bounded_allowlisted_fields(tmp_path, case):
    secret = "postgresql://fixture-user:fixture-password@example.invalid/db"
    progress = {
        "scenario": CHECKS[9],
        "operation": "lineage",
        "phase": "operator.invoke",
        "source_revision": "b" * 40,
    }
    marked = {
        "phase": "tracking.run_lookup",
        "exception_category": "mlflow_sdk",
        "error_code": "AUTHORIZATION_FAILURE",
        "http_status": 403,
        "retryable": False,
        "arbitrary": secret,
    }
    if case == "invalid":
        marked.update(error_code=secret, http_status=True)
    if case == "invalid_metadata":
        marked.update(http_status=True, retryable=secret)
    if case == "oversize":
        marked["arbitrary"] = secret * 100
    stderr = secret + "\n"
    if case != "before_entry":
        stderr += LINEAGE_DIAGNOSTIC + json.dumps(marked) + "\n"
    error = subprocess.CalledProcessError(1, ["kubectl", "exec"], output=secret, stderr=stderr)
    runner.write_failure(tmp_path, {**progress, "arbitrary": secret}, error)
    receipt = (tmp_path / "failure.json").read_text()
    assert secret not in receipt
    assert (tmp_path / "private-operation-error.log").read_text() == stderr + secret
    expected = {
        **progress,
        "exception_category": "subprocess_exit",
        "error_code": "SUBPROCESS_FAILED",
        "exit_code": 1,
        "completed_phases": [],
    }
    if case in {"classified", "invalid_metadata"}:
        expected.update({key: marked[key] for key in ("phase", "exception_category", "error_code")})
        if case == "classified":
            expected.update(http_status=403, retryable=False)
        expected["completed_phases"] = ["operator.initialize", "registry.binding_lookup"]
    assert json.loads(receipt) == expected


def test_workflow_uploads_failure_receipt_and_excludes_private_capture():
    workflow = yaml.safe_load((ROOT / ".github/workflows/k8s-acceptance.yml").read_text())
    upload = next(
        step
        for step in workflow["jobs"]["governed-lifecycle"]["steps"]
        if step.get("uses", "").startswith("actions/upload-artifact@")
    )
    paths = upload["with"]["path"].splitlines()
    assert upload["if"] == "always()"
    assert "var/k8s-acceptance-evidence/failure.json" in paths
    assert all("*" not in path and "private-operation-error.log" not in path for path in paths)


def complete_report():
    source, image = "b" * 40, "sha256:" + "a" * 64
    return {
        "status": "K8S_ENGINEERING_ACCEPTANCE_PASSED",
        "namespace": "ml-k8s-acceptance",
        "production_accepted": False,
        "checks": list(CHECKS),
        "source_revision": source,
        "runtime_image_digest": image,
        "training_faults": {
            "status": "POD_TRAINING_RUNTIME_PASSED",
            "checks": list(TRAINING_CHECKS),
            "source_revision": source,
            "runtime_image_digest": image,
            "redis_outage": {
                "job_id": "5",
                "command_id": "command-5",
                "state": "SUCCEEDED",
                "deferred": True,
                "snapshot_during_outage": False,
                "settled_after_restore": True,
            },
            "transport": {
                "ready": 0,
                "unacked": 0,
                "snapshots": [{"job_id": str(i), "command_id": f"command-{i}"} for i in range(7)],
            },
            "jobs": [
                {
                    "job_id": str(i),
                    "command_id": f"command-{i}",
                    "code_revision": source,
                    "image_digest": image,
                    "attempt_count": 1,
                    "receipt": {"confirmed": True, "pod_uid": "pod"},
                    "execution_id": str(i),
                    "pod_uid": "pod",
                    "owner_changed": i == 4,
                    "state": {2: "CANCELLED", 3: "FAILED", 6: "FAILED"}.get(i, "SUCCEEDED"),
                    "error_code": {3: "TRAINING_DEADLINE", 6: "SUPERVISOR_DRAIN"}.get(i),
                }
                for i in range(7)
            ],
        },
        "ebm_lineage": {
            "binding_id": "binding-3",
            "producer_job_id": "3",
            "run_id": "f" * 32,
            "version": "1",
            "manifest_digest": "d" * 64,
            "initial_run_status": "RUNNING",
            "run_status": "FINISHED",
            "terminal_elapsed_ms": 1250,
        },
        "ebm_lineage_completed_phases": [*LINEAGE_PHASES, "lineage.producer_job"],
        "jobs": [
            {
                "job_id": str(i),
                "binding_id": f"binding-{i}",
                "state": "SUCCEEDED",
                "attempt_count": 1,
                "stop_confirmed": True,
                "code_revision": source,
                "image_digest": image,
            }
            for i in range(4)
        ],
    }


def test_complete_evidence_remains_engineering_only():
    validate(complete_report())


@pytest.mark.parametrize(
    "fault",
    [
        "partial",
        "missing_case",
        "source",
        "image",
        "transport",
        "refit",
        "no_stop",
        "production",
        "duplicate_job",
    ],
)
def test_partial_mixed_or_unconfirmed_evidence_cannot_pass(fault):
    report = complete_report()
    if fault == "partial":
        report["training_faults"]["status"] = "POD_TRAINING_RECOVERY_PASSED"
    elif fault == "missing_case":
        report["checks"].pop()
    elif fault in {"source", "image"}:
        report["training_faults"][
            "source_revision" if fault == "source" else "runtime_image_digest"
        ] = "wrong"
    elif fault == "transport":
        report["training_faults"]["transport"]["unacked"] = 1
    elif fault == "refit":
        report["jobs"][0]["attempt_count"] = 2
    elif fault == "no_stop":
        report["jobs"][0]["stop_confirmed"] = False
    elif fault == "production":
        report["production_accepted"] = True
    else:
        report["jobs"][1]["job_id"] = report["jobs"][0]["job_id"]
    with pytest.raises(ValueError):
        validate(report)


@pytest.mark.parametrize("fault", ["terminal", "missing_evidence", "binding", "phase"])
def test_ebm_terminal_evidence_is_required_for_success(fault):
    report = complete_report()
    if fault == "terminal":
        report["ebm_lineage"]["run_status"] = "RUNNING"
    elif fault == "missing_evidence":
        del report["ebm_lineage"]["terminal_elapsed_ms"]
    elif fault == "binding":
        report["ebm_lineage"]["binding_id"] = "unrelated"
    else:
        report["ebm_lineage_completed_phases"].remove("lineage.terminal_sync")
    with pytest.raises(ValueError, match="EBM lineage"):
        validate(report)


@pytest.mark.parametrize("legacy", [False, True])
def test_terminal_failure_receipt_preserves_bounded_metadata_and_legacy_identity(tmp_path, legacy):
    progress = {"scenario": CHECKS[9], "operation": "lineage", "phase": "operator.invoke"}
    phase = "lineage.run_identity" if legacy else "lineage.terminal_sync"
    code = "TRACKER_LINEAGE_MISMATCH" if legacy else "TRACKER_TERMINAL_SYNC_TIMEOUT"
    marker = {
        "phase": phase,
        "error_code": code,
        "exception_category": "validation" if legacy else "timeout",
        "initial_run_status": "RUNNING",
        "run_status": "https://private.example/secret",
        "terminal_elapsed_ms": 75000,
    }
    failure = subprocess.CalledProcessError(
        1, ["exec"], stderr=LINEAGE_DIAGNOSTIC + json.dumps(marker)
    )
    runner.write_failure(tmp_path, progress, failure)
    data = json.loads((tmp_path / "failure.json").read_text())
    assert data["phase"] == phase
    assert data["error_code"] == code
    assert data["initial_run_status"] == "RUNNING"
    assert data["terminal_elapsed_ms"] == 75000
    assert "run_status" not in data
    phases = data["completed_phases"]
    assert ("tracking.run_lookup" if legacy else "lineage.run_identity") in phases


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


@pytest.mark.parametrize("bundle_matches", [True, False])
def test_verified_terminal_run_still_requires_independent_bundle_lineage(
    lineage_probe, monkeypatch, bundle_matches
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
    if bundle_matches:
        result = probe.fixture.verify_ebm_lineage(probe.binding, value, settings, {})
        assert result["producer_job_id"] == "producer-1"
        assert result["run_status"] == "FINISHED"
        assert result["manifest_digest"] == probe.binding.manifest_digest
    else:
        with pytest.raises(ValueError, match="BUNDLE_DATASET_MISMATCH"):
            probe.fixture.verify_ebm_lineage(probe.binding, value, settings, {})
    assert verification == ["materialized", "verified"]


@pytest.mark.parametrize("failure", ["premature_ack", "wrong_command", "no_durable_deferral"])
def test_redis_outage_evidence_requires_the_exact_deferred_command(failure):
    report = complete_report()
    outage = report["training_faults"]["redis_outage"]
    if failure == "premature_ack":
        outage["snapshot_during_outage"] = True
    elif failure == "wrong_command":
        outage["command_id"] = "unrelated"
    else:
        outage["deferred"] = False
    with pytest.raises(ValueError, match="Exact deferred Redis outage command"):
        validate(report)


def test_acceptance_profile_is_explicit_and_does_not_change_the_production_base(
    tmp_path, monkeypatch
):
    monkeypatch.setattr("scripts.k8s_foundation.ROOT", tmp_path)
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    for namespace, enabled in (("ml-k8s-acceptance", False), ("ml-k8s-foundation", True)):
        with pytest.raises(ValueError, match="dedicated namespace"):
            prepare(
                tmp_path / "var/invalid", "b" * 40, images, namespace=namespace, acceptance=enabled
            )
    directory = tmp_path / "var/acceptance"
    prepare(directory, "b" * 40, images, namespace="ml-k8s-acceptance", acceptance=True)
    config = yaml.safe_load((directory / "kustomization.yaml").read_text())
    assert "minikube-acceptance" in config["resources"][0]
    literals = config["configMapGenerator"][1]["literals"]
    assert "ML_TRAINING_NAMESPACE=ml-k8s-acceptance" in literals
    assert "ML_SERVING_NAMESPACE=ml-k8s-acceptance" in literals
    worker_secret = json.loads((directory / "dataset-build-worker.json").read_text())
    assert set(worker_secret) == {"ML_DATABASE_URL", "APP_MONGO_URI"}
    assert worker_secret["APP_MONGO_URI"].startswith("mongodb://dataset-build:")
    assert worker_secret["APP_MONGO_URI"].endswith("?authSource=backend")
    mongo_init = (directory / "dataset-build-identity.js").read_text()
    assert 'collection:"identity_users"},actions:["find"]' in mongo_init
    assert 'roles:[{role:"datasetBuildLookup",db:"backend"}]' in mongo_init
    with pytest.raises(FileExistsError):
        prepare(directory, "b" * 40, images, namespace="ml-k8s-acceptance", acceptance=True)
    base = yaml.safe_load((ROOT / "deploy/k8s/base/configmap.yaml").read_text())["data"]
    assert base["ML_MODEL_ENVIRONMENT"] == "prod"
    assert "ML_EBM_QUALITY_POLICY_JSON" not in base


def test_worker_declaration_exposes_only_approved_shared_subpaths():
    resources = list(
        yaml.safe_load_all((ROOT / "deploy/k8s/dataset-build/worker.yaml").read_text())
    )
    assert [resource["kind"] for resource in resources] == ["ServiceAccount", "Deployment"]
    deployment = resources[1]["spec"]
    assert deployment["replicas"] == 1 and deployment["strategy"]["type"] == "Recreate"
    pod = deployment["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    assert pod["securityContext"]["runAsNonRoot"] is True
    (worker,) = pod["containers"]
    assert worker["args"] == ["python", "-m", "bootstrap.dataset_build_worker"]
    assert worker["securityContext"]["readOnlyRootFilesystem"] is True
    assert "ports" not in worker
    assert {key for key in worker["resources"]["limits"]} == {"cpu", "memory", "ephemeral-storage"}
    mounts = {mount["subPath"]: mount for mount in worker["volumeMounts"] if "subPath" in mount}
    assert set(mounts) == {"datasets", "executions", "raw-snapshots"}
    assert mounts["raw-snapshots"]["readOnly"] is True
    assert all(not mounts[path].get("readOnly") for path in ("datasets", "executions"))


def test_operator_is_bounded_token_free_and_does_not_mutate_runtime_declaration():
    documents = yaml.safe_load_all((ROOT / "deploy/k8s/base/workloads.yaml").read_text())
    native = next(d for d in documents if d["metadata"]["name"] == "ml-control")
    original = copy.deepcopy(native)
    spec = create_operator(native, "example.test/tools@sha256:" + "a" * 64)["spec"]
    assert native == original
    assert spec["automountServiceAccountToken"] is False
    assert spec["restartPolicy"] == "Never" and spec["activeDeadlineSeconds"] == 7200
    assert all("projected" not in volume for volume in spec["volumes"])
    assert "kubernetes-api" not in json.dumps(spec)
    assert spec["containers"][0]["image"] == "example.test/tools@sha256:" + "a" * 64
    with pytest.raises(ValueError):
        create_operator(native, "tools:latest")


@pytest.mark.parametrize("fault", ["late", "source", "image", "tools", "namespace", "extra_fit"])
def test_resume_rejects_later_or_different_runtime_checkpoints(fault):
    current = complete_report()
    previous = copy.deepcopy(current)
    previous.update(
        status="INCOMPLETE",
        checks=list(CHECKS[:5]),
        jobs=current["jobs"][:1],
        deployments=[{"deployment_id": "first"}],
    )
    validate_checkpoint(previous, current)
    if fault == "late":
        previous["checks"].append(CHECKS[5])
    elif fault == "extra_fit":
        previous["jobs"] = current["jobs"][:2]
    else:
        key = {
            "source": "source_revision",
            "image": "runtime_image_digest",
            "tools": "tools_image",
            "namespace": "namespace",
        }[fault]
        previous[key] = "different"
    with pytest.raises(ValueError):
        validate_checkpoint(previous, current)


@pytest.mark.parametrize(
    "fault", ["duplicate_case", "mixed_source", "missing_stop", "owner", "missing_ack"]
)
def test_nested_training_fault_evidence_is_required_for_every_case(fault):
    report = complete_report()
    training = report["training_faults"]
    if fault == "duplicate_case":
        training["checks"][-1] = training["checks"][0]
    elif fault == "mixed_source":
        training["jobs"][0]["code_revision"] = "wrong"
    elif fault == "missing_stop":
        training["jobs"][0]["receipt"]["confirmed"] = False
    elif fault == "owner":
        training["jobs"][4]["owner_changed"] = False
    else:
        training["transport"]["snapshots"].pop()
    with pytest.raises(ValueError):
        validate(report)
