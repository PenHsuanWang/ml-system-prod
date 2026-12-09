"""Qualification integration uses synthetic receipts and real workflow definitions."""

import hashlib
import json
import time
from pathlib import Path

import pytest
import yaml

from scripts import summarize_qualification as q

CANDIDATE = "a" * 40
TREE = "b" * 40
DIGEST = "c" * 64
IDENTITY = {
    "candidate": CANDIDATE,
    "checkout": CANDIDATE,
    "tree": TREE,
    "run_id": "42",
    "attempt": "2",
}
WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"


def workflows(name):
    return yaml.load((WORKFLOWS / f"{name}.yml").read_text(), Loader=yaml.BaseLoader)


def upstream(profile):
    keys = {"documentation", "ml", "frontend", "foundation", "governed"}
    if profile == "FULL":
        keys |= {"contracts", "reference"}
    return dict.fromkeys(keys, "success")


def c3_report(*, empty=False, suffix="1"):
    return {
        "source_revision": CANDIDATE,
        "empty_catalog": empty,
        "status": "PASS",
        "cleanup": "PASS",
        "project": "ml-c3-" + suffix * 16,
        "runtime_image_ids": {"frontend": "sha256:" + DIGEST},
        "training_runtime": {"timeline": [{"tracking": {"FINISH": "DONE"}}]},
        "contracts": {
            "provenance": "VERIFIED",
            "source_revision": CANDIDATE,
            "ingestion_enabled": True,
            "sha256": {"management": DIGEST, "prediction": DIGEST},
        },
        "scenarios": {
            f"C3-V{i:02}": {"status": "NOT_RUN" if i in q.C3_EXTERNAL else "PASS"}
            for i in range(1, 71)
        },
    }


def receipt(root, key="docs", **overrides):
    target = root / f"mqr-receipt-2-{key}"
    target.mkdir()
    proof = {
        **IDENTITY,
        "gate": key,
        "runner": "github-hosted",
        "job": "test",
        "workflow_sha": CANDIDATE,
        "started_at": int(time.time()),
        "elapsed_seconds": 1,
        "status": "success",
        "before": {},
        "after": {},
        "artifacts": {},
        "validation_error": None,
        **overrides,
    }
    q.write_json(target / "receipt.json", proof)
    return target


def test_reusable_workflows_keep_standalone_and_propagate_exact_candidate():
    workflow = workflows("mvp-qualification")
    for wrapper, name in {
        "documentation": "documentation",
        "ml": "ml-ci",
        "frontend": "frontend-ci",
        "foundation": "k8s-foundation",
        "governed": "k8s-acceptance",
    }.items():
        job = workflow["jobs"][wrapper]
        assert job["uses"] == f"./.github/workflows/{name}.yml"
        assert job["with"]["candidate"] == "${{ needs.enroll.outputs.candidate }}"
        reused = workflows(name)
        assert "pull_request" in reused["on"] and "workflow_dispatch" in reused["on"]
        assert reused["on"]["workflow_call"]["inputs"]["candidate"]["required"] == "true"
        for reused_job in reused["jobs"].values():
            if not any(step.get("id") == "mqr-start" for step in reused_job["steps"]):
                assert "workflow_dispatch" in reused_job["if"]
                continue
            checkout = reused_job["steps"][0]
            assert checkout["uses"] == "actions/checkout@v4"
            assert "inputs.candidate" in checkout["with"]["ref"] or name == "k8s-acceptance"


def test_pre_merge_requires_internal_label_and_does_not_repeat_on_synchronize():
    workflow = workflows("mvp-qualification")
    assert workflow["on"]["pull_request"] == {"types": ["labeled"]}
    assert "pull_request_target" not in workflow["on"]
    enroll = workflow["jobs"]["enroll"]
    assert "head.repo.full_name == github.repository" in enroll["if"]
    assert "github.event.label.name == 'mqr:full'" in enroll["if"]
    assert 'candidate="$GITHUB_SHA"' in enroll["steps"][0]["run"]
    assert "if: always()" in (WORKFLOWS / "mvp-qualification.yml").read_text()
    assert workflow["permissions"] == {"contents": "read"}
    assert workflow["jobs"]["site"]["environment"] == "mqr-site-approval"
    assert set(workflow["jobs"]["reference"]["strategy"]["matrix"]["gate"]) == {
        "c1",
        "catalog",
        "upgrade",
    }
    assert (
        "disabled-repeat"
        in workflows("frontend-ci")["jobs"]["shared-runtime-browser"]["strategy"]["matrix"][
            "catalog"
        ]
    )


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({}, "PASS"),
        ({"candidate": "d" * 40}, "FAIL"),
        ({"checkout": "d" * 40}, "FAIL"),
        ({"tree": "d" * 40}, "FAIL"),
        ({"run_id": "43"}, "FAIL"),
        ({"attempt": "1"}, "FAIL"),
        ({"runner": "self-hosted"}, "FAIL"),
        ({"started_at": 0}, "FAIL"),
        ({"status": "failure"}, "FAIL"),
        ({"status": "cancelled"}, "BLOCKED"),
    ],
)
def test_receipt_rejects_mixed_unknown_or_stale_campaigns(tmp_path, changes, expected):
    receipt(tmp_path, **changes)
    assert q.read_receipt(tmp_path, "docs", IDENTITY)[0] == expected


def test_missing_and_malformed_reports_are_never_passing(tmp_path):
    assert q.read_receipt(tmp_path, "docs", IDENTITY)[0] == "BLOCKED"
    target = receipt(tmp_path)
    (target / "receipt.json").write_text('{"gate":"docs","gate":"docs"}')
    assert q.read_receipt(tmp_path, "docs", IDENTITY)[0] == "FAIL"


def test_c3_original_reports_and_independent_prerequisites_are_distinct(tmp_path, monkeypatch):
    keys = ("c3-disabled", "c3-empty", "c3-disabled-repeat")
    paths = []
    for i, key in enumerate(keys, 1):
        target = tmp_path / f"mqr-receipt-2-{key}"
        target.mkdir()
        path = target / "c3.json"
        q.write_json(path, c3_report(empty=key == "c3-empty", suffix=str(i)))
        q.verify_c3(q.read_json(path), key, CANDIDATE)
        paths.append(path)
    originals = [p.read_bytes() for p in paths]
    monkeypatch.setattr(
        q, "read_receipt", lambda *args: ("BLOCKED" if args[1] == "c1" else "PASS", {})
    )
    ledger = q.summarize(tmp_path, IDENTITY, "FULL", upstream("FULL"))
    assert ledger["c3_repeatability"] == "PASS"
    assert ledger["gates"]["G11"] == "BLOCKED"
    assert [p.read_bytes() for p in paths] == originals
    paths[-1].write_bytes(originals[0])
    assert q.summarize(tmp_path, IDENTITY, "FULL", upstream("FULL"))["c3_repeatability"] == "FAIL"


def test_c3_rejects_asserted_independent_pass_and_unverified_contracts():
    data = c3_report()
    data["scenarios"]["C3-V09"]["status"] = "PASS"
    with pytest.raises(q.EvidenceError, match="C3_CHECKPOINTS"):
        q.verify_c3(data, "c3-disabled", CANDIDATE)
    data["scenarios"]["C3-V09"]["status"] = "NOT_RUN"
    data["contracts"]["provenance"] = "UNVERIFIED"
    with pytest.raises(q.EvidenceError, match="C3_CONTRACT_PROVENANCE"):
        q.verify_c3(data, "c3-disabled", CANDIDATE)


def test_upstream_failure_is_not_treated_as_successful_reporting(tmp_path, monkeypatch):
    monkeypatch.setattr(q, "read_receipt", lambda *args: ("PASS", {}))
    ledger = q.summarize(tmp_path, IDENTITY, "STANDARD", {**upstream("STANDARD"), "ml": "failure"})
    assert ledger["campaign"] == "FAIL"
    assert ledger["gates"]["G10"] == "NOT_RUN"
    assert ledger["release"] == "BLOCKED"


def test_allowlisted_junit_identifiers_omit_untrusted_content(tmp_path):
    report = tmp_path / "junit.xml"
    report.write_text(
        """<testsuite>
          <testcase classname="tests.ml.test_backend" name="test_safe[SECRET]">
            <failure message="credential=SECRET">private text</failure>
          </testcase>
          <testcase classname="tests.ml.%0A::error::SECRET" name="test_other"><error /></testcase>
          <testcase classname="tests.ml.test_backend" name="test_success" />
        </testsuite>"""
    )
    assert q.failed_junit(report) == ["tests.ml.test_backend::test_safe"]
    report.write_text('<!DOCTYPE testsuite [<!ENTITY data "SECRET">]><testsuite/>')
    with pytest.raises(q.EvidenceError, match="JUNIT_DTD"):
        q.failed_junit(report)


def test_site_requires_protected_pin_exact_full_run_and_gate_receipts(tmp_path, monkeypatch):
    monkeypatch.setenv("FULL_RUN", "42")
    monkeypatch.setenv("FULL_RUN_ATTEMPT", "2")
    full = {
        **IDENTITY,
        "schema_version": 1,
        "profile": "FULL",
        "campaign": "PASS",
        "recorded_at": int(time.time()),
        "jobs": dict.fromkeys(q.FULL, "PASS"),
        "gates": {f"G{i:02}": "PASS" for i in range(1, 31)},
    }
    site = {
        "schema_version": 1,
        "candidate": CANDIDATE,
        "origin_run_id": "123",
        "release_approval": "APPROVED",
        "recorded_at": int(time.time()),
        "gates": {},
    }
    for gate, scope in q.SITE_GATES.items():
        path = tmp_path / f"{gate}.json"
        q.write_json(path, {"gate": gate, "scope": scope, "candidate": CANDIDATE, "status": "PASS"})
        site["gates"][gate] = {"scope": scope, "status": "PASS", "receipt_sha256": q.sha256(path)}
    evidence = tmp_path / "site.json"
    q.write_json(evidence, site)
    pin = hashlib.sha256(evidence.read_bytes()).hexdigest()
    assert q.enroll_site(full, evidence, pin, "123", CANDIDATE, TREE)["release"] == "PASS"
    with pytest.raises(q.EvidenceError, match="SITE_APPROVAL_REQUIRED"):
        q.enroll_site(full, evidence, "", "123", CANDIDATE, TREE)
    with pytest.raises(q.EvidenceError, match="SITE_EVIDENCE_IDENTITY"):
        q.enroll_site(full, evidence, pin, "124", CANDIDATE, TREE)
    with pytest.raises(q.EvidenceError, match="SITE_FULL_EVIDENCE_REQUIRED"):
        q.enroll_site({**full, "recorded_at": 0}, evidence, pin, "123", CANDIDATE, TREE)
    (tmp_path / "G12.json").write_text("{}")
    with pytest.raises(q.EvidenceError, match="SITE_GATE_DIGEST"):
        q.enroll_site(full, evidence, pin, "123", CANDIDATE, TREE)


def test_kubernetes_rechecks_the_exact_run_and_requires_sql_done():
    from scripts.k8s_acceptance_contract import validate_durable_finish

    job = {"binding_id": "binding", "job_id": "job"}
    original = {
        "binding_id": "binding",
        "producer_job_id": "job",
        "run_id": "d" * 32,
        "version": "1",
        "manifest_digest": DIGEST,
        "dataset": {"digest": DIGEST},
        "initial_run_status": "RUNNING",
        "run_status": "FINISHED",
        "terminal_elapsed_ms": 20,
        "finish_state": "PENDING",
    }
    validate_durable_finish(original, {**original, "finish_state": "DONE"}, job)
    with pytest.raises(ValueError, match="EBM_DURABLE_FINISH_NOT_DONE"):
        validate_durable_finish(original, original, job)
    with pytest.raises(ValueError, match="EBM_DURABLE_FINISH_LINEAGE_CHANGED"):
        validate_durable_finish(original, {**original, "finish_state": "DONE", "version": "2"}, job)


def test_c3_export_refuses_a_different_image_than_the_built_candidate(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from scripts import run_ebm_full_browser_e2e as c3

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_RUN_ID", "42")
    (tmp_path / "contracts").mkdir()
    arguments = []
    image = "sha256:" + DIGEST
    stack = SimpleNamespace(
        project="ml-c3-" + "1" * 16,
        work=tmp_path,
        report={
            "source_revision": CANDIDATE,
            "runtime_image_ids": dict.fromkeys(("management", "gateway"), image),
        },
        run=lambda *_args, **_kwargs: image,
        command=lambda *args, **_kwargs: arguments.append(args),
    )
    monkeypatch.setattr(c3, "verify_bundle", lambda _path, **args: args)
    assert c3.export_runtime_contracts(stack, verified=True) == {
        "require_verified_provenance": True
    }
    proof = q.read_json(tmp_path / "contracts/provenance.json")
    assert proof["checked_out_revision"] == CANDIDATE
    assert proof["ci_run_id"] == "42"
    assert proof["services"]["prediction"]["endpoint"] == "http://127.0.0.1:19081/gateway"
    assert "--require-verified-provenance" in arguments[0]
    stack.report["runtime_image_ids"]["gateway"] = "sha256:" + "a" * 64
    with pytest.raises(c3.Failure, match="C3_CONTRACT_BACKEND_IMAGE_MISMATCH"):
        c3.export_runtime_contracts(stack, verified=True)


def test_governed_failure_projection_disallows_annotation_injection():
    unsafe = {
        "scenario": "hi%0A::error::private-token",
        "error_code": "private-token",
        "phase": "training_faults.invoke",
        "exit_code": 124,
        "message": "private-token",
    }
    assert q.safe_k8s_failure(unsafe) == {
        "checkpoint": "unavailable",
        "code": "UNCLASSIFIED",
        "phase": "training_faults.invoke",
        "exit_code": 124,
    }


def test_receipt_rechecks_raw_report_digest_and_preserves_original(tmp_path):
    runtime = {
        "schema_version": "fe-pr03-sanitized-summary-v1",
        "status": "PASSED",
        "violations": [],
        "counts": {"total": 4, "passed": 4, "failed": 0, "skipped": 0, "flaky": 0},
        "tests": [
            {"title": "S07: owned Supervisor", "outcome": "expected", "result_status": "passed"}
        ],
    }
    payload = json.dumps(runtime).encode()
    target = receipt(tmp_path, "c1", artifacts={"c1.json": hashlib.sha256(payload).hexdigest()})
    report = target / "c1.json"
    report.write_bytes(payload)
    assert q.read_receipt(tmp_path, "c1", IDENTITY)[0] == "PASS"
    assert report.read_bytes() == payload
    report.write_bytes(payload + b" ")
    assert q.read_receipt(tmp_path, "c1", IDENTITY)[0] == "FAIL"


def test_finish_does_not_certify_successful_job_without_required_report(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    q.write_json(
        state / "start.json",
        {
            **IDENTITY,
            "gate": "c1",
            "started_at": int(time.time()),
        },
    )
    monkeypatch.setattr(q, "git_identity", lambda _: IDENTITY)
    monkeypatch.setattr(q, "capacity", lambda: {})
    assert q.finish(state, CANDIDATE, "c1", "success", []) == 1
    assert q.read_json(state / "receipt" / "receipt.json")["validation_error"] == (
        "INVALID_OR_MISSING_JOB_EVIDENCE"
    )
