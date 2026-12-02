"""Fast contracts for the C2 harness. The opt-in Compose path owns real qualification."""

import hashlib
import json
from pathlib import Path

import httpx
import pytest

from scripts.fixtures.ebm_public_api import (
    Failure,
    advertised,
    fixture_sources,
    single_mutation,
    url_request,
    wait_ready,
    wait_state,
)
from scripts.run_ebm_public_api_e2e import check_ports, failure, policy_fixture
from src.domain.datasets.ebm_builder import FDCTraceRecord, WaferTargetRecord


def test_existing_fixture_can_be_reproduced_without_publication(tmp_path):
    results = []
    for number in (1, 2):
        inbox = tmp_path / str(number)
        inbox.mkdir()
        results.append(fixture_sources(inbox, "c2-tenant", "c2-actor"))
        for role, source, checksum in results[-1]:
            data = (inbox / f"{role}.jsonl").read_bytes()
            assert hashlib.sha256(data).hexdigest() == checksum
            assert json.loads(source.configuration_json)["expected_sha256"] == checksum
            assert source.allowed_actor_ids == ("c2-actor",)
            assert len(data.splitlines()) == {"fdc": 280, "wafer": 20}[role]
            parser = FDCTraceRecord if role == "fdc" else WaferTargetRecord
            for line in data.splitlines():
                parser.parse(json.loads(line))
    assert results[0] == results[1]


@pytest.mark.parametrize(
    "path",
    [
        "https://untrusted.invalid/api/v1/training/jobs/test",
        "//untrusted.invalid/api/v1/training/jobs/test",
        "/api/v1/../identity/me",
        "/api/v1/%2f%2funtrusted.invalid",
        "/api/v1/training/jobs/test?upstream=untrusted",
    ],
)
def test_http_harness_rejects_noncanonical_paths_before_sending_credentials(path):
    def never_send(_request):
        pytest.fail("Untrusted path was requested")

    with httpx.Client(
        base_url="http://127.0.0.1:18010",
        headers={"Authorization": "Bearer synthetic-private"},
        transport=httpx.MockTransport(never_send),
    ) as client:
        with pytest.raises(Failure, match="UNSAFE_PUBLIC_PATH"):
            url_request(client, "GET", path, 200)
        with pytest.raises(Failure, match="UNEXPECTED_ADVERTISED_LINK"):
            advertised(path, "/api/v1/training/jobs/test")


@pytest.mark.parametrize("response_status", [500, 503, None])
@pytest.mark.parametrize("readback_status", [200, 503])
def test_ambiguous_non_idempotent_operation_reads_back_and_never_retries(
    response_status,
    readback_status,
):
    calls = []

    def transport(request):
        calls.append((request.method, request.url.path))
        if request.method == "POST":
            if response_status is None:
                raise httpx.ReadTimeout("synthetic-private-body")
            return httpx.Response(response_status, text="synthetic-private-body")
        return httpx.Response(
            readback_status, json={"items": [{"approval_id": "observed-approval"}]}
        )

    report = {}
    approvals = "/api/v1/model_registry/bindings/binding/approvals"
    with (
        httpx.Client(
            base_url="http://127.0.0.1:18010",
            transport=httpx.MockTransport(transport),
        ) as client,
        pytest.raises(Failure, match="AMBIGUOUS_MUTATION_NO_RETRY"),
    ):
        single_mutation(client, approvals, 201, {}, approvals, report, "approval_id")
    assert calls == [("POST", approvals), ("GET", approvals)]
    assert report["ambiguous_mutation"]["readback"] == (
        "completed" if readback_status == 200 else "unavailable"
    )
    assert "synthetic-private-body" not in json.dumps(report)


def test_terminal_worker_failure_can_never_be_reported_as_publication():
    transport = httpx.MockTransport(
        lambda _: httpx.Response(200, json={"state": "FAILED", "snapshot_id": "preallocated"})
    )
    observed = {}
    with httpx.Client(base_url="http://127.0.0.1:18010", transport=transport) as client:
        with pytest.raises(Failure, match="UNEXPECTED_OR_TERMINAL_STATE"):
            wait_state(
                client, "/api/v1/ingestion/jobs/test", "PUBLISHED", {"QUEUED"}, observed, seconds=1
            )
    assert observed == {"last_observed_state": "FAILED"}


def test_polling_deadline_does_not_issue_another_request():
    with (
        httpx.Client(
            base_url="http://127.0.0.1:18010",
            transport=httpx.MockTransport(lambda _: pytest.fail("Expired deadline issued HTTP")),
        ) as client,
        pytest.raises(Failure, match="PUBLIC_STATE_DEADLINE"),
    ):
        wait_state(client, "/api/v1/ingestion/jobs/test", "PUBLISHED", {"QUEUED"}, {}, seconds=0)


def test_engineering_policy_and_port_preflight():
    policy = json.loads(policy_fixture())
    assert policy["policy_version"] == "engineering-test-only-v1"
    with pytest.raises(Failure, match="INVALID_LOOPBACK_PORT"):
        check_ports([80, 18011, 18012])
    with pytest.raises(Failure, match="INVALID_LOOPBACK_PORT"):
        check_ports([18011, 18011, 18012])


def test_readiness_checks_payload_and_waits_for_the_actual_ready_state(monkeypatch):
    responses = iter(
        [
            httpx.Response(503, json={"ready": False}),
            httpx.Response(200, json={"ready": False}),
            httpx.Response(200, json={"ready": True}),
        ]
    )
    monkeypatch.setattr("scripts.fixtures.ebm_public_api.time.sleep", lambda _: None)
    with httpx.Client(
        base_url="http://127.0.0.1:18010",
        transport=httpx.MockTransport(lambda _: next(responses)),
    ) as client:
        wait_ready(client, "/health/ready")
    assert next(responses, None) is None


def test_report_handles_unexpected_exceptions_without_serializing_secrets():
    report = {"scenarios": {"S10": {"status": "FAIL"}}}
    failure(report, "TEST_HARNESS_DEFECT", ValueError(Path("/private/synthetic-bearer")))
    assert report["failure"] == {
        "category": "CONTRACT_PUBLICATION_FAILURE",
        "scenario": "S10",
        "code": "ValueError",
    }
