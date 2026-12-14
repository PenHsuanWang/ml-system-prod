"""Acceptance isolation and fail-closed evidence; no cluster or ML dependencies."""

import copy
import json
import os
import stat
import subprocess
import sys

import pytest
import yaml

from scripts import verify_k8s_acceptance as runner
from scripts.k8s_acceptance_contract import (
    CHECKS,
    LINEAGE_DIAGNOSTIC,
    LINEAGE_PHASES,
    TRAINING_CHECKS,
    TRAINING_FAULT_DIAGNOSTIC,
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
    assert "var/k8s-storage-diagnostics/storage-before.log" in paths
    assert all("*" not in path and "private-operation-error.log" not in path for path in paths)


def test_workflow_keeps_governed_acceptance_output_directory_fresh_before_execution():
    """Verify CI-F02: no pre-acceptance step creates var/k8s-acceptance-evidence."""
    workflow = yaml.safe_load((ROOT / ".github/workflows/k8s-acceptance.yml").read_text())
    steps = workflow["jobs"]["governed-lifecycle"]["steps"]
    acceptance_index = next(
        idx
        for idx, step in enumerate(steps)
        if "python -m scripts.verify_k8s_acceptance" in step.get("run", "")
    )
    acceptance_step = steps[acceptance_index]
    assert "--output var/k8s-acceptance-evidence" in acceptance_step["run"]
    assert "--require-durable-finish" in acceptance_step["run"]

    for prior in steps[:acceptance_index]:
        assert "var/k8s-acceptance-evidence" not in prior.get("run", ""), prior.get("name")
        for value in (prior.get("with") or {}).values():
            assert "var/k8s-acceptance-evidence" not in str(value), prior.get("name")

    storage_step = next(
        step for step in steps[:acceptance_index] if "storage-before.log" in step.get("run", "")
    )
    assert "mkdir -p var/k8s-storage-diagnostics" in storage_step["run"]
    assert "var/k8s-storage-diagnostics/storage-before.log" in storage_step["run"]

    finish_step = next(
        step
        for step in steps[acceptance_index + 1 :]
        if step.get("uses") == "./.github/actions/qualification-evidence"
        and (step.get("with") or {}).get("phase") == "finish"
    )
    assert "k8s.json=var/k8s-acceptance-evidence/result.json" in finish_step["with"]["reports"]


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
            "finish_state": "DONE",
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


@pytest.mark.parametrize("fault", ["terminal", "missing_evidence", "binding", "phase", "blocked"])
def test_ebm_terminal_evidence_is_required_for_success(fault):
    report = complete_report()
    if fault == "terminal":
        report["ebm_lineage"]["run_status"] = "RUNNING"
    elif fault == "missing_evidence":
        del report["ebm_lineage"]["terminal_elapsed_ms"]
    elif fault == "binding":
        report["ebm_lineage"]["binding_id"] = "unrelated"
    elif fault == "blocked":
        report["ebm_lineage"]["finish_state"] = "BLOCKED"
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
        "finish_state": "https://private.example/secret",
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
    assert "finish_state" not in data
    phases = data["completed_phases"]
    assert ("tracking.run_lookup" if legacy else "lineage.run_identity") in phases


def test_blocked_finish_obligation_receipt_keeps_safe_state(tmp_path):
    progress = {"scenario": CHECKS[9], "operation": "lineage", "phase": "operator.invoke"}
    marker = {
        "phase": "lineage.finish_obligation",
        "error_code": "TRACKER_TERMINAL_SYNC_BLOCKED",
        "exception_category": "validation",
        "run_status": "FINISHED",
        "finish_state": "BLOCKED",
    }
    failure = subprocess.CalledProcessError(
        1, ["exec"], stderr=LINEAGE_DIAGNOSTIC + json.dumps(marker)
    )
    runner.write_failure(tmp_path, progress, failure)
    result = json.loads((tmp_path / "failure.json").read_text())
    assert all(result[key] == value for key, value in marker.items())
    assert result["completed_phases"][-1] == "lineage.bundle_dataset_digest"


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
    literals = config["configMapGenerator"][2]["literals"]
    assert "ML_TRAINING_NAMESPACE=ml-k8s-acceptance" in literals
    assert "ML_SERVING_NAMESPACE=ml-k8s-acceptance" in literals
    worker_secret = json.loads((directory / "dataset-build-worker.json").read_text())
    assert set(worker_secret) == {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL"}
    assert worker_secret["APP_IDENTITY_DATABASE_URL"].startswith(
        "postgresql+psycopg://ml_identity_builder:"
    )
    control = json.loads((directory / "control.json").read_text())
    assert all("IDENTITY_DATABASE_URL" not in key for key in control)
    assert "ML_IDENTITY_BUILDER_PASSWORD" in (directory / "postgres-roles.env").read_text()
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


def test_training_fault_runner_invokes_module_with_repo_root_and_accepts_complete_receipt(
    tmp_path, monkeypatch
):
    captured = {}
    complete = complete_report()
    report = {
        "source_revision": complete["source_revision"],
        "runtime_image_digest": complete["runtime_image_digest"],
    }
    progress = {
        "scenario": CHECKS[-1],
        "operation": "scenario",
        "phase": "runner",
        "source_revision": report["source_revision"],
        "runtime_image_digest": report["runtime_image_digest"],
    }

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        captured["kwargs"] = kwargs
        (tmp_path / "training.json").write_text(json.dumps(complete["training_faults"]))
        return subprocess.CompletedProcess(cmd, 0, '{"status":"POD_TRAINING_RUNTIME_PASSED"}', "")

    monkeypatch.setattr(subprocess, "run", fake_run)
    result = runner.run_training_faults(tmp_path, report, progress)
    assert captured["cmd"] == [
        sys.executable,
        "-m",
        "scripts.verify_k8s_training",
        "--namespace",
        runner.NAMESPACE,
        "--output",
        str(tmp_path / "training.json"),
    ]
    assert captured["kwargs"]["cwd"] == runner.ROOT
    assert captured["kwargs"]["check"] is True
    assert captured["kwargs"]["timeout"] == 1200
    assert result["status"] == "POD_TRAINING_RUNTIME_PASSED"
    assert report["training_faults"]["checks"] == list(TRAINING_CHECKS)


def test_training_fault_module_cli_help_works_without_pythonpath():
    env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
    result = subprocess.run(
        [sys.executable, "-m", "scripts.verify_k8s_training", "--help"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0
    assert "--namespace" in result.stdout
    assert "--output" in result.stdout


@pytest.mark.parametrize(
    "case,stderr,exit_code,expected_phase,expected_category,expected_code",
    [
        (
            "child_import",
            "ModuleNotFoundError: No module named 'scripts'\n",
            1,
            "training_faults.invoke",
            "import_error",
            "CHILD_MODULE_IMPORT_FAILED",
        ),
        (
            "missing_optional_dep",
            "ModuleNotFoundError: No module named 'yaml'\n",
            1,
            "training_faults.invoke",
            "dependency_error",
            "MISSING_OPTIONAL_DEPENDENCY",
        ),
        (
            "invalid_cli",
            "usage: verify_k8s_training.py [-h]\nerror: unrecognized arguments: --bad\n",
            2,
            "training_faults.config",
            "configuration",
            "INVALID_INVOCATION_OR_CONFIG",
        ),
        (
            "operator_ready",
            TRAINING_FAULT_DIAGNOSTIC
            + json.dumps(
                {
                    "phase": "training_faults.operator_ready",
                    "exception_category": "kubernetes",
                    "error_code": "OPERATOR_READINESS_FAILED",
                }
            )
            + "\n",
            1,
            "training_faults.operator_ready",
            "kubernetes",
            "OPERATOR_READINESS_FAILED",
        ),
        (
            "kubectl_failed",
            TRAINING_FAULT_DIAGNOSTIC
            + json.dumps(
                {
                    "phase": "training_faults.operator_create",
                    "exception_category": "kubernetes",
                    "error_code": "KUBERNETES_COMMAND_FAILED",
                }
            )
            + "\n",
            1,
            "training_faults.operator_create",
            "kubernetes",
            "KUBERNETES_COMMAND_FAILED",
        ),
        (
            "assertion_failed",
            TRAINING_FAULT_DIAGNOSTIC
            + json.dumps(
                {
                    "phase": "training_faults.scenario",
                    "exception_category": "validation",
                    "error_code": "TRAINING_FAULT_ASSERTION_FAILED",
                    "failed_check": TRAINING_CHECKS[3],
                }
            )
            + "\n",
            1,
            "training_faults.scenario",
            "validation",
            "TRAINING_FAULT_ASSERTION_FAILED",
        ),
        (
            "unclassified",
            "unexpected fatal crash without marker\n",
            7,
            "training_faults.invoke",
            "subprocess_exit",
            "SUBPROCESS_FAILED",
        ),
    ],
)
def test_training_fault_failure_receipt_classifies_stages_and_strips_secrets(
    tmp_path, case, stderr, exit_code, expected_phase, expected_category, expected_code
):
    secrets = (
        "Authorization: Bearer synthetic-bearer-token-value",
        "postgresql+psycopg://ml_user:synthetic-pw@10.9.8.7:5432/ml",
        "https://private-endpoint.internal/signed?sig=synthetic-signature",
    )
    progress = {
        "scenario": CHECKS[-1],
        "operation": "training_faults",
        "phase": "training_faults.invoke",
        "qualification_revision": "c" * 40,
        "source_revision": "b" * 40,
        "runtime_image_digest": "sha256:" + "a" * 64,
    }
    if case == "assertion_failed":
        (tmp_path / "training.json").write_text(
            json.dumps(
                {
                    "status": "INCOMPLETE",
                    "checks": [
                        TRAINING_CHECKS[0],
                        TRAINING_CHECKS[1],
                        TRAINING_CHECKS[2],
                        secrets[0],
                    ],
                }
            )
        )
    full_stderr = "\n".join(secrets) + "\n" + stderr
    error = subprocess.CalledProcessError(
        exit_code,
        [sys.executable, "-m", "scripts.verify_k8s_training"],
        output=secrets[1],
        stderr=full_stderr,
    )
    runner.write_failure(tmp_path, progress, error)
    raw_receipt = (tmp_path / "failure.json").read_text()
    for secret in secrets:
        assert secret not in raw_receipt
    private_log = tmp_path / "private-operation-error.log"
    assert stat.S_IMODE(private_log.stat().st_mode) == 0o600
    assert secrets[0] in private_log.read_text()

    data = json.loads(raw_receipt)
    assert data["phase"] == expected_phase
    assert data["exception_category"] == expected_category
    assert data["error_code"] == expected_code
    assert data["exit_code"] == exit_code
    assert data["source_revision"] == "b" * 40
    assert data["qualification_revision"] == "c" * 40
    assert data["runtime_image_digest"] == "sha256:" + "a" * 64
    if case == "assertion_failed":
        assert data["training_receipt_present"] is True
        assert data["completed_training_checks"] == list(TRAINING_CHECKS[:3])
        assert data["failed_check"] == TRAINING_CHECKS[3]
    else:
        assert data["training_receipt_present"] is False
        assert data["completed_training_checks"] == []


@pytest.mark.parametrize(
    "case", ["missing_receipt", "corrupt_receipt", "partial_receipt", "timeout"]
)
def test_training_fault_missing_invalid_and_timeout_receipts_fail_closed(
    tmp_path, monkeypatch, case
):
    secret = "Bearer synthetic-timeout-secret"
    complete = complete_report()
    report = {
        "source_revision": complete["source_revision"],
        "runtime_image_digest": complete["runtime_image_digest"],
    }
    progress = {
        "scenario": CHECKS[-1],
        "operation": "training_faults",
        "phase": "training_faults.invoke",
        "source_revision": report["source_revision"],
        "runtime_image_digest": report["runtime_image_digest"],
    }

    if case == "timeout":
        (tmp_path / "training.json").write_text(
            json.dumps({"status": "INCOMPLETE", "checks": list(TRAINING_CHECKS[:2])})
        )
        error = subprocess.TimeoutExpired(
            [sys.executable, "-m", "scripts.verify_k8s_training"],
            1200,
            output=secret.encode(),
            stderr=(
                secret
                + "\n"
                + TRAINING_FAULT_DIAGNOSTIC
                + json.dumps(
                    {
                        "phase": "training_faults.scenario",
                        "exception_category": "timeout",
                        "error_code": "DEADLINE_EXCEEDED",
                        "failed_check": TRAINING_CHECKS[2],
                    }
                )
            ).encode(),
        )
        runner.write_failure(tmp_path, progress, error)
        raw = (tmp_path / "failure.json").read_text()
        assert secret not in raw
        data = json.loads(raw)
        assert data["exception_category"] == "timeout"
        assert data["error_code"] == "DEADLINE_EXCEEDED"
        assert data["phase"] == "training_faults.scenario"
        assert data["failed_check"] == TRAINING_CHECKS[2]
        assert data["completed_training_checks"] == list(TRAINING_CHECKS[:2])
        assert stat.S_IMODE((tmp_path / "private-operation-error.log").stat().st_mode) == 0o600
        return

    def fake_run(cmd, **kwargs):
        if case == "corrupt_receipt":
            (tmp_path / "training.json").write_text("{not-json")
        elif case == "partial_receipt":
            partial = copy.deepcopy(complete["training_faults"])
            partial["status"] = "INCOMPLETE"
            partial["checks"] = list(TRAINING_CHECKS[:4])
            (tmp_path / "training.json").write_text(json.dumps(partial))
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(subprocess, "run", fake_run)
    with pytest.raises(runner.AcceptanceFailure) as exc_info:
        runner.run_training_faults(tmp_path, report, progress)
    runner.write_failure(tmp_path, progress, exc_info.value)
    data = json.loads((tmp_path / "failure.json").read_text())
    assert data["phase"] == "training_faults.validate"
    assert data["exception_category"] == "validation"
    if case == "missing_receipt":
        assert data["error_code"] == "MISSING_TRAINING_RECEIPT"
        assert data["training_receipt_present"] is False
        assert data["completed_training_checks"] == []
    elif case == "corrupt_receipt":
        assert data["error_code"] == "INVALID_TRAINING_RECEIPT"
        assert data["training_receipt_present"] is True
        assert data["completed_training_checks"] == []
    else:
        assert data["error_code"] == "INVALID_TRAINING_RECEIPT"
        assert data["training_receipt_present"] is True
        assert data["completed_training_checks"] == list(TRAINING_CHECKS[:4])
