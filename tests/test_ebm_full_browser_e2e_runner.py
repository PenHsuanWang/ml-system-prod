"""Focused C3 harness safety and evidence tests. Runtime acceptance uses the Compose CLI."""

import errno
import json
import os
import shutil
from pathlib import Path

import pytest

from scripts import run_ebm_full_browser_e2e as runner
from scripts.fixtures.ebm_public_api import Failure


@pytest.fixture
def stack(tmp_path):
    work = tmp_path / "owned"
    work.mkdir()
    return runner.Stack(work, "ml-c3-0123456789abcdef", [18010, 18011, 18012], {})


@pytest.mark.skipif(shutil.which("docker") is None, reason="Docker Compose CLI unavailable")
def test_c3_rendered_compose_contract_requires_shared_mounts_and_loopback_only(stack):
    runner.configure(stack, 18080, 18012)
    model = json.loads(stack.command("TEST_MODEL", "config", "--format", "json"))
    safe = stack.report["compose"]
    assert safe["snapshot_consumer_read_only"]
    assert safe["publications"] == {"frontend": 18080, "mlflow_readback": 18012}
    assert "dataset-build-worker" in safe["services"]
    assert "environment" not in json.dumps(safe)
    assert stack.worker_password not in json.dumps(safe)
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
    assert result["failure"] == {"phase": "preflight", "code": "OWNED_RUNTIME_STORAGE_EXHAUSTED"}
    assert result["cleanup"] == "NOT_NEEDED"
