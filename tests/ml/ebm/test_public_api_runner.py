"""Fast contracts for the C2 harness. The opt-in Compose path owns real qualification."""

import hashlib
import json
import os
from pathlib import Path

import httpx
import pytest

from scripts.fixtures import ebm_public_api as c2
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
from src.domain.ml import digest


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


@pytest.mark.parametrize(
    ("scenario_id", "stage", "category"),
    [
        ("S10", None, "CONTRACT_PUBLICATION_FAILURE"),
        ("S07", "training", "TRAINING_FAILURE"),
        ("S07", "model_binding", "MODEL_BINDING_VERIFICATION_FAILURE"),
        ("S07", "mlflow_tracking", "MLFLOW_INTEGRATION_FAILURE"),
        ("S07", "model_bundle", "MODEL_BUNDLE_VERIFICATION_FAILURE"),
    ],
)
def test_report_handles_unexpected_exceptions_without_serializing_secrets(
    scenario_id, stage, category
):
    report = {"scenarios": {scenario_id: {"status": "FAIL", "stage": stage}}}
    failure(report, "TEST_HARNESS_DEFECT", ValueError(Path("/private/synthetic-bearer")))
    assert report["failure"] == {
        "category": category,
        "scenario": scenario_id,
        "code": "ValueError",
    }


@pytest.mark.parametrize("tracking_fails", [False, True])
def test_s07_writes_one_outcome_across_training_and_tracking(tmp_path, monkeypatch, tracking_fails):
    dataset = {"id": "dataset", "version": "v1", "content_digest": "a" * 64}
    policy = {"policy_version": "engineering-test-only-v1"}
    job_path = "/api/v1/training/jobs/job"
    registry_path = "/api/v1/model_registry/bindings/binding"
    binding = {
        "binding_id": "binding",
        "manifest_digest": "b" * 64,
        "registered_name": "ebm",
        "model_version": "1",
    }
    origin = {
        "job_id": "job",
        "attempt_id": "attempt",
        "attempt_number": 1,
        "spec_digest": "c" * 64,
        "recipe_id": c2.RECIPE["id"],
        "recipe_version": c2.RECIPE["version"],
    }
    responses = {
        f"/api/v1/training/recipes/{c2.RECIPE['id']}/versions/{c2.RECIPE['version']}": {
            "recipe": c2.RECIPE,
            "architecture": "ebm_cnn_v1",
            "dataset_schema_version": c2.EBM_DATASET_SCHEMA,
            "resource_profile_id": "cpu-ebm-v1",
            "evaluation_policy": policy["policy_version"],
            "feature_shape": list(c2.EBM_FEATURE_SHAPE),
        },
        "/api/v1/training/resource-profiles": [
            {"resource_profile_id": "cpu-ebm-v1", "device": "cpu", "recipes": [c2.RECIPE]}
        ],
        job_path: {
            "job_id": "job",
            "state": "SUCCEEDED",
            "attempt_id": "attempt",
            "model_binding_id": "binding",
        },
        job_path + "/attempts": [{"attempt_id": "attempt", "number": 1, "state": "SUCCEEDED"}],
        job_path + "/spec": {
            "job_id": "job",
            "dataset": dataset,
            "recipe": c2.RECIPE,
            "resource_profile_id": "cpu-ebm-v1",
            "evaluation_policy": policy["policy_version"],
            "feature_schema_version": c2.INPUT_SCHEMA,
            "output_contract_version": "ebm-neural-output-v1",
            "spec_digest": origin["spec_digest"],
            "training": {"epochs": 1, "batch_size": 6, "pair_sample_size": 16},
            "model": {"config": {"channels": [4, 8]}},
        },
        job_path + "/metrics": {
            "job_id": "job",
            "attempt_id": "attempt",
            "status": "recorded",
            "samples": [{}],
        },
        registry_path: binding,
        registry_path + "/lineage": {
            **binding,
            "status": "complete",
            "dataset": dataset,
            "training": origin,
            "run_id": "d" * 32,
        },
    }
    monkeypatch.setattr(c2, "replay", lambda *_: {"job_id": "job", "status_url": job_path})
    report = {"scenarios": {}}

    def tracking(_origin, _binding, _spec, _metrics, _cache, evidence, observation):
        assert observation is evidence["scenarios"]["S07"]
        assert observation["status"] == "RUNNING"
        assert observation["stage"] == "mlflow_tracking"
        observation["stage"] = "model_bundle"
        if tracking_fails:
            raise RuntimeError("bundle readback interrupted")

    monkeypatch.setattr(c2, "verify_tracking", tracking)
    with httpx.Client(
        base_url="http://127.0.0.1:18010",
        transport=httpx.MockTransport(
            lambda req: httpx.Response(200, json=responses[req.url.path])
        ),
    ) as client:
        if tracking_fails:
            with pytest.raises(RuntimeError, match="bundle readback interrupted"):
                c2.train(
                    client,
                    dataset,
                    policy,
                    report,
                    tracking_origin="loopback",
                    bundle_cache=tmp_path,
                )
        else:
            c2.train(
                client, dataset, policy, report, tracking_origin="loopback", bundle_cache=tmp_path
            )
    assert report["scenarios"]["S06"]["status"] == "PASS"
    assert report["scenarios"]["S07"]["status"] == ("FAIL" if tracking_fails else "PASS")
    assert report["scenarios"]["S07"]["stage"] == "model_bundle"
    assert report["scenarios"]["S07"]["last_observed_state"] == "SUCCEEDED"
    assert report["binding"]["binding_id"] == "binding"
    assert report["training"]["attempt_id"] == "attempt"


@pytest.mark.parametrize("bad_readback", [False, True])
def test_approval_digest_must_match_authoritative_binding(bad_readback):
    binding = {
        "binding_id": "binding",
        "registered_name": "ebm",
        "model_version": "1",
        "manifest_digest": "a" * 64,
    }
    policy = {"policy_version": "engineering-test-only-v1", "minimum_lots": 2}
    dataset = {"content_digest": "b" * 64}
    metrics = {"samples": 4, "lots": 2}
    evaluation = {
        "model_binding_id": "binding",
        "manifest_digest": binding["manifest_digest"],
        "dataset_digest": dataset["content_digest"],
        "policy_version": policy["policy_version"],
        "evaluator_version": "ebm-neural-v1",
        "decision": "APPROVED_BY_POLICY",
    }
    report_digest = digest(
        {
            **evaluation,
            "policy_config_digest": digest(policy),
            "semantics": "retrospective_replay",
            "metrics": metrics,
        }
    )
    evaluation.update(evaluation_id="evaluation", report_digest=report_digest)
    approval = {
        "approval_id": "approval",
        "evaluation_id": "evaluation",
        "model_binding_id": "binding",
        "report_digest": report_digest,
        "environment": "dev",
        "tenant_id": "tenant",
        "approver_id": "reviewer",
        "binding_digest": "c" * 64 if bad_readback else "d" * 64,
    }
    discovery = "/api/v1/model_registry/bindings"
    route = discovery + "/binding"

    def respond(request):
        path = request.url.path
        if path == route + "/evaluation-results":
            return httpx.Response(200, json={"items": [evaluation]})
        if path == route + "/evaluations":
            return httpx.Response(200, json=[{**evaluation, "metrics_json": json.dumps(metrics)}])
        if path == "/api/v1/deployments":
            return httpx.Response(404)
        if path == discovery:
            assert dict(request.url.params) == {"registered_name": "ebm", "model_version": "1"}
            return httpx.Response(200, json={"items": [{**binding, "binding_digest": "c" * 64}]})
        assert path == route + "/approvals"
        if request.method == "GET":
            return httpx.Response(200, json={"items": [{**approval, "binding_digest": "d" * 64}]})
        if request.headers.get("Authorization") == "Bearer reviewer":
            return httpx.Response(201, json=approval)
        return httpx.Response(403)

    report = {"scenarios": {}}
    transport = httpx.MockTransport(respond)
    with (
        httpx.Client(base_url="http://127.0.0.1:18010", transport=transport) as producer,
        httpx.Client(
            base_url="http://127.0.0.1:18010",
            transport=transport,
            headers={"Authorization": "Bearer reviewer"},
        ) as reviewer,
        pytest.raises(Failure, match="APPROVAL_READBACK" if bad_readback else "APPROVAL_AUTHORITY"),
    ):
        c2.governance(
            producer,
            reviewer,
            producer,
            binding,
            dataset,
            4,
            policy,
            "reviewer",
            "tenant",
            "endpoint",
            report,
        )
    assert report["scenarios"]["S09"]["status"] == "FAIL"
    assert "approval" not in report


def test_native_provider_sources_registers_via_public_api_and_forbids_file_substitution():
    """Verify FIX17: native_provider_sources uses Management API and forbids File Batch."""
    ora_digest = "a" * 64
    s3_digest = "b" * 64
    calls: list[tuple[str, str]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path))
        if request.url.path == "/api/v1/ingestion/templates":
            adapter = request.url.params.get("adapter_type")
            if adapter == "oracle-sql":
                return httpx.Response(
                    200,
                    json=[{"template_ref": "fdc-rows", "template_digest": ora_digest}],
                )
            return httpx.Response(
                200,
                json=[{"template_ref": "wafer-rows", "template_digest": s3_digest}],
            )
        if request.method == "POST" and request.url.path == "/api/v1/ingestion/sources":
            body = json.loads(request.content)
            from src.domain.ingestion.models import SourceDefinition
            from src.domain.ml import canonical_json as cjson

            ser = "oracle-jsonl-v1" if body["adapter_type"] == "oracle-sql" else "s3-jsonl-v1"
            cfg_digest = SourceDefinition(
                body["source_id"],
                body["version"],
                "tenant",
                body["adapter_type"],
                "1",
                cjson(
                    {
                        "template_ref": body["template_ref"],
                        "template_digest": body["expected_template_digest"],
                        "serialization_version": ser,
                    }
                ),
            ).configuration_digest
            return httpx.Response(
                201,
                json={
                    "source_id": body["source_id"],
                    "version": body["version"],
                    "adapter_type": body["adapter_type"],
                    "configuration_digest": cfg_digest,
                },
            )
        if request.method == "GET" and request.url.path.startswith("/api/v1/ingestion/sources/"):
            sid = request.url.path.split("/")[5]
            adapter = "oracle-sql" if "fdc" in sid else "s3-object"
            tpl_ref = "fdc-rows" if "fdc" in sid else "wafer-rows"
            tpl_dig = ora_digest if "fdc" in sid else s3_digest
            ser = "oracle-jsonl-v1" if adapter == "oracle-sql" else "s3-jsonl-v1"
            from src.domain.ingestion.models import SourceDefinition
            from src.domain.ml import canonical_json as cjson

            cfg_digest = SourceDefinition(
                sid,
                "v1",
                "tenant",
                adapter,
                "1",
                cjson(
                    {
                        "template_ref": tpl_ref,
                        "template_digest": tpl_dig,
                        "serialization_version": ser,
                    }
                ),
            ).configuration_digest
            return httpx.Response(
                200,
                json={
                    "source_id": sid,
                    "version": "v1",
                    "adapter_type": adapter,
                    "configuration_digest": cfg_digest,
                },
            )
        return httpx.Response(404)

    report: dict[str, object] = {}
    with httpx.Client(
        base_url="http://127.0.0.1:18010", transport=httpx.MockTransport(respond)
    ) as client:
        # Substituting File Batch must fail closed.
        with pytest.raises(Failure, match="FILE_BATCH_SUBSTITUTION_FORBIDDEN"):
            c2.native_provider_sources(
                client,
                "tenant",
                "producer-1",
                [
                    {
                        "role": "fdc",
                        "adapter_type": "file",
                        "connection_ref": "x",
                        "template_ref": "y",
                    },
                    {
                        "role": "wafer",
                        "adapter_type": "s3-object",
                        "connection_ref": "s",
                        "template_ref": "w",
                    },
                ],
                report,
            )

        definitions = c2.native_provider_sources(
            client,
            "tenant",
            "producer-1",
            [
                {
                    "role": "fdc",
                    "adapter_type": "oracle-sql",
                    "connection_ref": "ora-conn",
                    "template_ref": "fdc-rows",
                },
                {
                    "role": "wafer",
                    "adapter_type": "s3-object",
                    "connection_ref": "s3-conn",
                    "template_ref": "wafer-rows",
                    "expected_sha256": "d" * 64,
                },
            ],
            report,
        )
    assert [d[0] for d in definitions] == ["fdc", "wafer"]
    assert [d[1].adapter_type for d in definitions] == ["oracle-sql", "s3-object"]
    assert len(report["native_provider_sources"]) == 2  # type: ignore[arg-type]


def test_assemble_distributed_lineage_requires_real_mlflow_route_and_native_revisions():
    """Verify FIX18 & FIX19: lineage rejects missing MLflow Run ID, route, or file fallback."""
    sha = "e" * 64
    run_id = "1" * 32
    valid_report: dict[str, object] = {
        "native_provider_sources": [
            {"role": "fdc", "adapter_type": "oracle-sql", "template_digest": sha},
            {"role": "wafer", "adapter_type": "s3-object", "template_digest": sha},
        ],
        "snapshots": [
            {
                "role": "fdc",
                "adapter_type": "oracle-sql",
                "snapshot_id": "snap-fdc",
                "source_revision": f"oracle:scn:100:{sha}",
                "manifest_digest": sha,
            },
            {
                "role": "wafer",
                "adapter_type": "s3-object",
                "snapshot_id": "snap-wafer",
                "source_revision": f"s3:content:{sha}",
                "manifest_digest": sha,
            },
        ],
        "dataset": {
            "id": "ds-1",
            "version": "v1",
            "content_digest": sha,
            "receipt_digest": sha,
            "builder": {"id": "ebm-dataset-builder", "version": "2.0.0"},
        },
        "training": {"job_id": "train-1", "attempt_id": "att-1", "spec_digest": sha},
        "binding": {
            "binding_id": "bind-1",
            "model_version": "1",
            "manifest_digest": sha,
            "run_id": run_id,
        },
        "tracking": {"run_id": run_id, "status": "FINISHED", "verified_bundle_digest": sha},
        "evaluation": {"evaluation_id": "eval-1", "report_digest": sha},
        "approval": {"approval_id": "app-1", "approver_id": "rev-1"},
        "deployment": {
            "deployment_id": "dep-1",
            "generation": 1,
            "route_revision": 1,
            "spec_digest": sha,
        },
        "prediction": {
            "request_id": "req-1",
            "provenance": {"deployment_id": "dep-1"},
        },
    }
    lineage = c2.assemble_distributed_lineage(valid_report, require_native_providers=True)
    assert lineage["mlflow"]["run_id"] == run_id
    assert lineage["deployment"]["route_revision"] == 1
    assert lineage["prediction"]["request_id"] == "req-1"

    # Missing MLflow run_id fails closed.
    no_mlflow = json.loads(json.dumps(valid_report))
    no_mlflow["tracking"]["run_id"] = ""
    with pytest.raises(Failure, match="INVALID_PUBLIC_IDENTITY"):
        c2.assemble_distributed_lineage(no_mlflow, require_native_providers=True)

    # Missing active route_revision fails closed.
    no_route = json.loads(json.dumps(valid_report))
    no_route["deployment"]["route_revision"] = 0
    with pytest.raises(Failure, match="ACTIVE_ROUTE_REVISION_MISSING"):
        c2.assemble_distributed_lineage(no_route, require_native_providers=True)

    # File Batch substitution in native mode fails closed.
    file_sub = json.loads(json.dumps(valid_report))
    file_sub["snapshots"][0]["adapter_type"] = "file"
    with pytest.raises(Failure, match="FILE_BATCH_SUBSTITUTION_FORBIDDEN"):
        c2.assemble_distributed_lineage(file_sub, require_native_providers=True)

    # Missing dataset id fails closed (reproducing F06 mismatch on wrong key).
    missing_id = json.loads(json.dumps(valid_report))
    del missing_id["dataset"]["id"]
    with pytest.raises(Failure, match="INVALID_PUBLIC_IDENTITY"):
        c2.assemble_distributed_lineage(missing_id, require_native_providers=True)


@pytest.mark.parametrize(
    ("native_mode", "builder_spec", "input_schema"),
    [
        (False, c2.BUILDER, "ebm-raw-input-v1"),
        (True, c2.NATIVE_BUILDER, c2.NATIVE_INPUT_SCHEMA),
    ],
)
def test_build_dataset_producer_and_assemble_distributed_lineage_consumer_contract(
    tmp_path, monkeypatch, native_mode, builder_spec, input_schema
):
    """Verify FIX2-01..FIX2-04: real build_dataset output feeds assemble_distributed_lineage."""
    sha = "a" * 64
    run_id = "1" * 32
    tenant = "tenant-contract"
    dataset_id = "ds-contract"
    snapshots = [
        {
            "role": "fdc",
            "adapter_type": "oracle-sql" if native_mode else "file",
            "snapshot_id": "snap-fdc",
            "job_id": "job-fdc",
            "source_id": "src-fdc",
            "source_version": "v1",
            "source_configuration_digest": sha,
            "manifest_digest": sha,
            "content_digest": sha,
            "source_revision": f"oracle:scn:10:{sha}" if native_mode else f"sha256:{sha}",
        },
        {
            "role": "wafer",
            "adapter_type": "s3-object" if native_mode else "file",
            "snapshot_id": "snap-wafer",
            "job_id": "job-wafer",
            "source_id": "src-wafer",
            "source_version": "v1",
            "source_configuration_digest": sha,
            "manifest_digest": sha,
            "content_digest": sha,
            "source_revision": f"s3:content:{sha}" if native_mode else f"sha256:{sha}",
        },
    ]
    receipt_inputs = [
        {k: v for k, v in s.items() if k not in {"job_id", "created_at", "adapter_type"}}
        for s in snapshots
    ]
    receipt = {
        "builder": builder_spec,
        "dataset": {"id": dataset_id, "version": "v1", "content_digest": sha},
        "tenant_id": tenant,
        "receipt_version": "ebm-dataset-build-receipt-v1",
        "configuration": {
            "recipe_id": "recipe-a",
            "segment_id": 1,
            "split_seed": 17,
            "log1p": True,
        },
        "inputs": receipt_inputs,
    }

    def respond(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/api/v1/datasets/builders":
            return httpx.Response(
                200,
                json=[
                    {"builder_id": "ebm-dataset-builder", "builder_version": "1.0.0"},
                    {"builder_id": "ebm-dataset-builder", "builder_version": "2.0.0"},
                ],
            )
        if (
            path
            == f"/api/v1/datasets/builders/ebm-dataset-builder/versions/{builder_spec['version']}"
        ):
            return httpx.Response(
                200,
                json={
                    "builder_id": "ebm-dataset-builder",
                    "builder_version": builder_spec["version"],
                    "feature_shape": list(c2.EBM_FEATURE_SHAPE),
                    "input_schema_version": input_schema,
                    "input_roles": ["fdc", "wafer"],
                },
            )
        if request.method == "POST" and path == "/api/v1/datasets/build-jobs":
            body = json.loads(request.content)
            if (
                request.headers.get("Idempotency-Key") == "bad-build-input"
                or body["version"] == "v2"
            ):
                return httpx.Response(409)
            return httpx.Response(
                202,
                json={
                    "job_id": "bjob-1",
                    "status_url": "/api/v1/datasets/build-jobs/bjob-1",
                    "result_url": "/api/v1/datasets/build-jobs/bjob-1/result",
                },
            )
        if path == "/api/v1/datasets/build-jobs/bjob-1":
            return httpx.Response(
                200,
                json={
                    "job_id": "bjob-1",
                    "dataset_id": dataset_id,
                    "version": "v1",
                    "state": "SUCCEEDED",
                    "attempt_count": 1,
                },
            )
        if path == "/api/v1/datasets/build-jobs/bjob-1/result":
            return httpx.Response(
                200,
                json={
                    "job_id": "bjob-1",
                    "dataset_id": dataset_id,
                    "version": "v1",
                    "content_digest": sha,
                    "receipt_digest": sha,
                    "dataset_url": f"/api/v1/datasets/{dataset_id}/versions/v1",
                },
            )
        if path == f"/api/v1/datasets/{dataset_id}/versions/v1":
            return httpx.Response(
                200,
                json={
                    "dataset_id": dataset_id,
                    "version": "v1",
                    "content_digest": sha,
                    "dataset_schema_version": c2.EBM_DATASET_SCHEMA,
                    "feature_schema_version": c2.INPUT_SCHEMA,
                    "feature_shape": list(c2.EBM_FEATURE_SHAPE),
                    "builder": builder_spec,
                    "lineage_status": "recorded",
                },
            )
        if path == f"/api/v1/datasets/{dataset_id}/versions/v1/lineage":
            return httpx.Response(
                200,
                json={
                    "dataset_id": dataset_id,
                    "version": "v1",
                    "content_digest": sha,
                    "status": "complete",
                    "receipt_digest": sha,
                    "receipt": receipt,
                },
            )
        return httpx.Response(404)

    monkeypatch.setattr(
        c2, "verify_dataset_artifacts", lambda _rt, _rec, _rd, _cd: ([20, 7, 4, 9, 31], 4)
    )
    report: dict[str, object] = {
        "scenarios": {},
        "snapshots": snapshots,
        "native_provider_sources": (
            [
                {"role": "fdc", "adapter_type": "oracle-sql", "template_digest": sha},
                {"role": "wafer", "adapter_type": "s3-object", "template_digest": sha},
            ]
            if native_mode
            else []
        ),
        "training": {"job_id": "train-1", "attempt_id": "att-1", "spec_digest": sha},
        "binding": {
            "binding_id": "bind-1",
            "model_version": "1",
            "manifest_digest": sha,
            "run_id": run_id,
        },
        "tracking": {"run_id": run_id, "status": "FINISHED", "verified_bundle_digest": sha},
        "evaluation": {"evaluation_id": "eval-1", "report_digest": sha},
        "approval": {"approval_id": "app-1", "approver_id": "rev-1"},
        "deployment": {
            "deployment_id": "dep-1",
            "generation": 1,
            "route_revision": 1,
            "spec_digest": sha,
        },
        "prediction": {"request_id": "req-1", "provenance": {"deployment_id": "dep-1"}},
    }
    with httpx.Client(
        base_url="http://127.0.0.1:18010", transport=httpx.MockTransport(respond)
    ) as producer:
        c2.build_dataset(
            producer,
            snapshots,
            tmp_path,
            tenant,
            dataset_id,
            report,
            builder_spec=builder_spec,
            input_schema=input_schema,
        )

    assert report["dataset"]["id"] == dataset_id  # type: ignore[index]
    assert report["dataset"]["builder"] == builder_spec  # type: ignore[index]
    lineage = c2.assemble_distributed_lineage(report, require_native_providers=native_mode)
    assert lineage["dataset"]["dataset_id"] == dataset_id
    assert lineage["dataset"]["builder"] == builder_spec


def test_native_provider_identity_handshake_enforces_exact_grants_without_mutating_operator_files(
    tmp_path, monkeypatch
):
    """Verify FIX2-05..FIX2-08: disposable identity binding preserves grants and operator files."""
    from bootstrap.ingestion_wiring import (
        ExactSourceEnrollment,
        IngestionSettings,
        build_ingestion,
    )
    from scripts.run_ebm_public_api_e2e import (
        bind_disposable_native_identities,
        prepare_disposable_native_providers,
    )
    from src.domain.ingestion.models import ExtractionLimits
    from src.domain.ml import Actor, Forbidden
    from src.infrastructure.ingestion.adapters.oracle import contract as oracle_contract
    from src.infrastructure.ingestion.adapters.s3 import contract as s3_contract
    from src.infrastructure.persistence.ml_database import metadata
    from tests.ml.ingestion.multi_source_fixture import (
        allow_synthetic_clients_without_sdk,
        exact_enrollment,
    )

    allow_synthetic_clients_without_sdk(monkeypatch)
    op_root = tmp_path / "operator-approved"
    ora_dir = op_root / "oracle"
    s3_dir = op_root / "s3"
    for d in (ora_dir / "config", ora_dir / "secrets", s3_dir / "config", s3_dir / "secrets"):
        d.mkdir(mode=0o700, parents=True)

    ora_pw = ora_dir / "secrets" / "pw"
    ora_pw.write_bytes(b"op-oracle-pw")
    os.chmod(ora_pw, 0o600)
    unrelated_secret = ora_dir / "secrets" / "unrelated-other-conn.pw"
    unrelated_secret.write_bytes(b"do-not-copy")
    os.chmod(unrelated_secret, 0o600)
    s3_ak = s3_dir / "secrets" / "ak"
    s3_ak.write_bytes(b"op-s3-ak")
    os.chmod(s3_ak, 0o600)
    s3_sk = s3_dir / "secrets" / "sk"
    s3_sk.write_bytes(b"op-s3-sk")
    os.chmod(s3_sk, 0o600)

    ora_conn = oracle_contract.ConnectionConfig(
        "ora-conn", "oracle.example.test", 2484, "APP", "READER", ora_pw
    )
    ora_tpl = oracle_contract.Template(
        "fdc-rows",
        "ora-conn",
        "APP",
        "FDC",
        (oracle_contract.Column("ID", "id", "integer"),),
        ("ID",),
        10,
    )
    s3_conn = s3_contract.ConnectionConfig(
        "s3-conn", "https://s3.example.test", "us-east-1", "path", "reader", s3_ak, s3_sk
    )
    s3_tpl = s3_contract.Template(
        "wafer-rows",
        "s3-conn",
        "bucket",
        "wafer.jsonl",
        "content",
        expected_sha256="a" * 64,
    )
    ora_cfg, ora_grant = exact_enrollment(
        ora_dir / "config", "oracle-sql", ora_conn, ora_tpl, "orig-tenant", "orig-mgr", "orig-act"
    )
    ora_cfg.enrollment_file.rename(ora_dir / "config" / "enrollment.json")
    ora_cfg.policy_file.rename(ora_dir / "config" / "policy.json")

    s3_cfg, s3_grant = exact_enrollment(
        s3_dir / "config", "s3-object", s3_conn, s3_tpl, "orig-tenant", "orig-mgr", "orig-act"
    )
    s3_cfg.enrollment_file.rename(s3_dir / "config" / "enrollment.json")
    s3_cfg.policy_file.rename(s3_dir / "config" / "policy.json")

    orig_ora_bytes = (ora_dir / "config" / "policy.json").read_bytes()
    orig_s3_bytes = (s3_dir / "config" / "policy.json").read_bytes()

    native_cfg = {
        "allow_disposable_identity_binding": True,
        "oracle_acquisition_dir": str(ora_dir),
        "s3_acquisition_dir": str(s3_dir),
        "sources": [
            {
                "role": "fdc",
                "adapter_type": "oracle-sql",
                "connection_ref": "ora-conn",
                "template_ref": "fdc-rows",
                "template_digest": ora_grant["template_digest"],
            },
            {
                "role": "wafer",
                "adapter_type": "s3-object",
                "connection_ref": "s3-conn",
                "template_ref": "wafer-rows",
                "template_digest": s3_grant["template_digest"],
                "expected_sha256": "a" * 64,
            },
        ],
    }

    # Unapproved template not enrolled in operator enrollment must fail closed.
    unapproved_cfg = json.loads(json.dumps(native_cfg))
    unapproved_cfg["sources"][0]["template_ref"] = "unapproved-template"
    with pytest.raises(Failure, match="NATIVE_TEMPLATE_NOT_ENROLLED"):
        prepare_disposable_native_providers(tmp_path / "bad-work", unapproved_cfg)

    work = tmp_path / "run-work"
    work.mkdir(mode=0o700)
    materialized = prepare_disposable_native_providers(work, native_cfg)

    # R02: only required credentials are copied; unrelated secrets are never copied.
    assert sorted(p.name for p in (materialized["oracle_dir"] / "secrets").iterdir()) == ["pw"]
    assert not (materialized["oracle_dir"] / "secrets" / "unrelated-other-conn.pw").exists()
    assert sorted(p.name for p in (materialized["s3_dir"] / "secrets").iterdir()) == ["ak", "sk"]

    # Before identity binding, disposable policy has zero grants.
    pre_pol = json.loads((materialized["oracle_dir"] / "config" / "policy.json").read_text())
    assert pre_pol["grants"] == []

    # Bind to newly generated test tenant and provisioned actor IDs.
    tenant = "ml-c2-random-tenant"
    mgr_id = "user-mgr-001"
    prod_id = "user-prod-002"
    bind_disposable_native_identities(
        materialized, tenant_id=tenant, source_manager_id=mgr_id, producer_id=prod_id
    )

    # Verify with REAL ExactTemplateApproval via build_ingestion.
    ingress = build_ingestion(
        IngestionSettings(
            database_url=f"sqlite:///{work / 'test.db'}",
            raw_root=work / "raw",
            oracle=ExactSourceEnrollment(
                True,
                materialized["oracle_dir"] / "config" / "enrollment.json",
                materialized["oracle_dir"] / "config" / "policy.json",
            ),
            s3=ExactSourceEnrollment(
                True,
                materialized["s3_dir"] / "config" / "enrollment.json",
                materialized["s3_dir"] / "config" / "policy.json",
            ),
        )
    )
    metadata.create_all(ingress.database.engine)
    try:
        mgr_actor = Actor(tenant, mgr_id, frozenset({"ml:source:manage"}))
        wrong_mgr = Actor(tenant, "user-other-mgr", frozenset({"ml:source:manage"}))
        wrong_tenant = Actor("other-tenant", mgr_id, frozenset({"ml:source:manage"}))

        ora_templates = ingress.source_management.list_templates(
            mgr_actor, "ora-conn", adapter_type="oracle-sql"
        )
        s3_templates = ingress.source_management.list_templates(
            mgr_actor, "s3-conn", adapter_type="s3-object"
        )
        assert ora_templates == [("fdc-rows", ora_grant["template_digest"])]
        assert s3_templates == [("wafer-rows", s3_grant["template_digest"])]

        # Mismatched manager or mismatched tenant must remain rejected (empty / Forbidden).
        assert (
            ingress.source_management.list_templates(
                wrong_mgr, "ora-conn", adapter_type="oracle-sql"
            )
            == []
        )
        assert (
            ingress.source_management.list_templates(
                wrong_tenant, "ora-conn", adapter_type="oracle-sql"
            )
            == []
        )
        with pytest.raises(Forbidden):
            ingress.source_management.register(
                wrong_mgr,
                "denied",
                "v1",
                {
                    "connection_ref": "ora-conn",
                    "template_ref": "fdc-rows",
                    "expected_template_digest": ora_grant["template_digest"],
                },
                ExtractionLimits(),
                (prod_id,),
                adapter_type="oracle-sql",
            )
    finally:
        ingress.close()

    # Operator's original policy files remain completely unmodified.
    assert (ora_dir / "config" / "policy.json").read_bytes() == orig_ora_bytes
    assert (s3_dir / "config" / "policy.json").read_bytes() == orig_s3_bytes


def test_stack_preserves_file_default_and_attaches_native_overlays_in_cross_provider_mode(tmp_path):
    """Verify FIX16 & FIX17: File Batch stack stays intact; native mode adds official overlays."""
    from scripts.run_ebm_public_api_e2e import NATIVE_PROVIDER_OVERLAYS, Stack

    file_stack = Stack(tmp_path / "file", "proj-file", [18010, 18011, 5000], {})
    assert not any("oracle-acquisition" in arg for arg in file_stack.compose)
    assert not any("s3-acquisition" in arg for arg in file_stack.compose)

    (tmp_path / "ora").mkdir()
    (tmp_path / "s3").mkdir()
    native_cfg = {
        "oracle_acquisition_dir": str(tmp_path / "ora"),
        "s3_acquisition_dir": str(tmp_path / "s3"),
        "sources": [],
    }
    native_stack = Stack(
        tmp_path / "native",
        "proj-native",
        [18010, 18011, 5000],
        {},
        provider_mode="native-cross-provider",
        native_provider_config=native_cfg,
        check_config_only=True,
    )
    for overlay in NATIVE_PROVIDER_OVERLAYS:
        assert any(arg.endswith(overlay) for arg in native_stack.compose)
    assert native_stack.env["ML_ORACLE_ACQUISITION_DIR"].endswith("native-providers/oracle")
    assert native_stack.env["ML_S3_ACQUISITION_DIR"].endswith("native-providers/s3")


@pytest.mark.parametrize(
    ("fault", "expected_code"),
    [
        ("binding_not_authorized", "NATIVE_DISPOSABLE_BINDING_NOT_AUTHORIZED"),
        ("digest_mismatch", "NATIVE_TEMPLATE_DIGEST_MISMATCH"),
        ("ambiguous_grants", "NATIVE_TEMPLATE_APPROVAL_AMBIGUOUS"),
        ("invalid_limits", "NATIVE_GRANT_CONTRACT_INVALID"),
        ("duplicate_json_key", "NATIVE_PRIVATE_JSON_INVALID"),
        ("unsafe_mode", "NATIVE_PRIVATE_FILE_INVALID"),
        ("hardlink_secret", "NATIVE_PRIVATE_FILE_INVALID"),
        ("symlink_secret", "NATIVE_PRIVATE_FILE_INVALID"),
        ("oversized_secret", "NATIVE_PRIVATE_FILE_INVALID"),
    ],
)
def test_r02_private_materialization_rejects_unsafe_files_duplicates_and_ambiguous_grants(
    tmp_path, fault, expected_code
):
    """Verify R02: bounded private reading, duplicate keys, digest match, and unambiguous grants."""
    from scripts.run_ebm_public_api_e2e import prepare_disposable_native_providers
    from src.infrastructure.ingestion.adapters.oracle import contract as oracle_contract
    from src.infrastructure.ingestion.adapters.s3 import contract as s3_contract
    from tests.ml.ingestion.multi_source_fixture import exact_enrollment

    op_root = tmp_path / "operator"
    ora_dir = op_root / "oracle"
    s3_dir = op_root / "s3"
    for d in (ora_dir / "config", ora_dir / "secrets", s3_dir / "config", s3_dir / "secrets"):
        d.mkdir(mode=0o700, parents=True)

    ora_pw = ora_dir / "secrets" / "pw"
    ora_pw.write_bytes(b"op-oracle-pw")
    os.chmod(ora_pw, 0o600)
    s3_ak = s3_dir / "secrets" / "ak"
    s3_ak.write_bytes(b"op-s3-ak")
    os.chmod(s3_ak, 0o600)
    s3_sk = s3_dir / "secrets" / "sk"
    s3_sk.write_bytes(b"op-s3-sk")
    os.chmod(s3_sk, 0o600)

    ora_conn = oracle_contract.ConnectionConfig(
        "ora-conn", "oracle.example.test", 2484, "APP", "READER", ora_pw
    )
    ora_tpl = oracle_contract.Template(
        "fdc-rows",
        "ora-conn",
        "APP",
        "FDC",
        (oracle_contract.Column("ID", "id", "integer"),),
        ("ID",),
        10,
    )
    s3_conn = s3_contract.ConnectionConfig(
        "s3-conn", "https://s3.example.test", "us-east-1", "path", "reader", s3_ak, s3_sk
    )
    s3_tpl = s3_contract.Template(
        "wafer-rows",
        "s3-conn",
        "bucket",
        "wafer.jsonl",
        "content",
        expected_sha256="a" * 64,
    )
    ora_cfg, ora_grant = exact_enrollment(
        ora_dir / "config", "oracle-sql", ora_conn, ora_tpl, "orig-tenant", "orig-mgr", "orig-act"
    )
    ora_cfg.enrollment_file.rename(ora_dir / "config" / "enrollment.json")
    ora_cfg.policy_file.rename(ora_dir / "config" / "policy.json")
    s3_cfg, s3_grant = exact_enrollment(
        s3_dir / "config", "s3-object", s3_conn, s3_tpl, "orig-tenant", "orig-mgr", "orig-act"
    )
    s3_cfg.enrollment_file.rename(s3_dir / "config" / "enrollment.json")
    s3_cfg.policy_file.rename(s3_dir / "config" / "policy.json")

    native_cfg: dict[str, object] = {
        "allow_disposable_identity_binding": True,
        "oracle_acquisition_dir": str(ora_dir),
        "s3_acquisition_dir": str(s3_dir),
        "sources": [
            {
                "role": "fdc",
                "adapter_type": "oracle-sql",
                "connection_ref": "ora-conn",
                "template_ref": "fdc-rows",
                "template_digest": ora_grant["template_digest"],
            },
            {
                "role": "wafer",
                "adapter_type": "s3-object",
                "connection_ref": "s3-conn",
                "template_ref": "wafer-rows",
                "template_digest": s3_grant["template_digest"],
            },
        ],
    }

    ora_pol = ora_dir / "config" / "policy.json"
    if fault == "binding_not_authorized":
        native_cfg["allow_disposable_identity_binding"] = False
    elif fault == "digest_mismatch":
        native_cfg["sources"][0]["template_digest"] = "0" * 64  # type: ignore[index]
    elif fault == "ambiguous_grants":
        pol = json.loads(ora_pol.read_text(encoding="utf-8"))
        second = dict(pol["grants"][0], tenant_id="second-tenant")
        pol["grants"].append(second)
        ora_pol.write_text(json.dumps(pol), encoding="utf-8")
        os.chmod(ora_pol, 0o600)
    elif fault == "invalid_limits":
        pol = json.loads(ora_pol.read_text(encoding="utf-8"))
        pol["grants"][0]["limits"] = {"max_bytes": -1}
        ora_pol.write_text(json.dumps(pol), encoding="utf-8")
        os.chmod(ora_pol, 0o600)
    elif fault == "duplicate_json_key":
        ora_pol.write_text(
            '{"contract": "exact-source-access-v1", "contract": "exact-source-access-v1", '
            '"grants": []}',
            encoding="utf-8",
        )
        os.chmod(ora_pol, 0o600)
    elif fault == "unsafe_mode":
        os.chmod(ora_pw, 0o644)
    elif fault == "hardlink_secret":
        os.link(ora_pw, tmp_path / "hardlink-pw")
    elif fault == "symlink_secret":
        target = tmp_path / "real-pw"
        target.write_bytes(b"real")
        os.chmod(target, 0o600)
        ora_pw.unlink()
        ora_pw.symlink_to(target)
    elif fault == "oversized_secret":
        ora_pw.write_bytes(b"x" * (1024 * 1024 + 10))
        os.chmod(ora_pw, 0o600)

    work = tmp_path / "work"
    work.mkdir(mode=0o700)
    with pytest.raises(Failure, match=expected_code):
        prepare_disposable_native_providers(work, native_cfg)
