"""Run the C3 browser lifecycle against an owned, disposable Compose project."""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import tempfile
import time
from contextlib import ExitStack
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

from scripts.export_openapi import verify_bundle
from scripts.fixtures.ebm_public_api import (
    GRANTS,
    REVIEW,
    SHA,
    WEB,
    Failure,
    digest,
    fields,
    fixture_sources,
    login,
    match,
    one,
    public,
    require,
    safe,
    url_request,
    verify_dataset_artifacts,
    verify_tracking,
    wait_ready,
)
from scripts.run_ebm_public_api_e2e import ROOT, Stack, check_ports, client, interrupted
from scripts.run_frontend_compose_e2e import ALLOWED_PLAYWRIGHT_HOST_ENV, _collect_playwright_tests

BASELINE = "0eac5339f5c4d5a511b5875e00b1f0a415c86d95"
PROFILE = "full-lifecycle-mvp"
BROWSER_CASE = "C3 full EBM lifecycle, replacement and rollback with real browser provenance"
BROWSER_LIMIT = 34 * 60
CONFIGURED_ROLES = {**GRANTS, "deployer": GRANTS["deployer"] | {"ml.model.read"}}
MODEL_REQUEST_KEYS = ("job_id", "binding_id", "evaluation_id")
PUBLICATION_REQUEST_KEYS = (*MODEL_REQUEST_KEYS, "approval_id")
BROWSER_STAGES = {
    "ingestion-fdc",
    "ingestion-wafer",
    "snapshot-fdc",
    "snapshot-wafer",
    "build",
    "dataset",
    "stop-observation",
    "invalid-snapshot",
    "invalid-prediction-ui",
    "primary-retired",
    "logout",
    "browser-complete",
    *(f"login-{role}" for role in (*CONFIGURED_ROLES, "foreign")),
    *(
        f"{stage}-{n}"
        for n in (1, 2)
        for stage in ("training", "trained", "evaluation", "approval")
    ),
    *(
        f"{stage}-{n}"
        for n in (1, 2, 3)
        for stage in ("deployment", "route", "gateway", "prediction")
    ),
}
BROWSER_FIELDS = set(
    """
    elapsed_ms http_status correlation_id actor job_id source_id source_version
    source_configuration_digest
    snapshot_id manifest_digest content_digest record_count ui_blocked builder_id dataset_id version
    receipt_digest spec_digest recipe_id recipe_version resource_profile_id attempt_id binding_id
    state
    metrics_samples registered_name model_version dataset_digest evaluation_id report_digest
    policy_version
    evaluator_version decision approval_id binding_digest environment approver_id deployment_id
    generation
    endpoint_id resources_released route_revision contract_digest readiness request_id
    input_schema_version
    instances explicit_requests
""".split()
)


def validate_model(
    model: dict[str, Any], stack: Stack, port: int, tracking_port: int
) -> dict[str, Any]:
    """Verify the effective Compose model before creating containers or enrolling fixtures."""
    services = model["services"]

    def mount(service: str, path: str, source: Path, *, read_only: bool = False) -> None:
        matches = [item for item in services[service]["volumes"] if item["target"] == path]
        require(len(matches) == 1, "COMPOSE_MOUNT_NOT_UNIQUE")
        match(matches[0], {"type": "bind", "source": str(source)}, "COMPOSE_MOUNT_SOURCE")
        require(bool(matches[0].get("read_only")) == read_only, "COMPOSE_MOUNT_ACCESS")

    for role in (
        "migrate",
        "management",
        "relay",
        "supervisor",
        "control",
        "gateway",
        "ingestion-worker",
    ):
        mount(role, "/app/var", stack.runtime)
    for child in ("datasets", "executions", "raw-snapshots"):
        mount(
            "dataset-build-worker",
            f"/app/var/{child}",
            stack.runtime / child,
            read_only=child == "raw-snapshots",
        )
    mount("ingestion-worker", "/app/ingestion-input", stack.inbox, read_only=True)
    mount("contract-export", "/app/contracts-out", stack.work / "contracts")
    exposed = [
        (name, entry) for name, service in services.items() for entry in service.get("ports", [])
    ]
    require(len(exposed) == 2, "UNEXPECTED_COMPOSE_HOST_PORTS")
    for name, entry in exposed:
        expected = {"mlflow": (tracking_port, 5000), "frontend": (port, 8080)}.get(name)
        require(
            expected
            and (int(entry["published"]), int(entry["target"])) == expected
            and entry["host_ip"] == "127.0.0.1",
            "UNEXPECTED_COMPOSE_BINDING",
        )
    web = services["frontend"]
    require(web.get("read_only") is True and "ALL" in web["cap_drop"], "UNHARDENED_WEB")
    match(
        web["environment"],
        {
            "ML_MANAGEMENT_UPSTREAM": "management:8000",
            "ML_PREDICTION_UPSTREAM": "control:8001",
        },
        "UNEXPECTED_PROXY_UPSTREAMS",
    )
    for service, prefix in (("management", "/mgmt"), ("gateway", "/gateway")):
        command = services[service]["command"]
        require(command[command.index("--root-path") + 1] == prefix, "UNEXPECTED_API_ROOT_PATH")
    require(
        services["management"]["environment"]["APP_ACCESS_TOKEN_SECONDS"] == "3600",
        "C3_SESSION_LIFETIME",
    )
    require(services["gateway"]["network_mode"] == "service:control", "UNEXPECTED_GATEWAY_NETWORK")
    require(
        "compose-frontend-dev" in services["contract-export"]["command"],
        "UNEXPECTED_CONTRACT_PROFILE",
    )
    for role in (
        "management",
        "relay",
        "supervisor",
        "control",
        "gateway",
        "ingestion-worker",
        "dataset-build-worker",
    ):
        env = services[role].get("environment", {})
        for key in ("ML_MLFLOW_TRACKING_URI", "MLFLOW_TRACKING_URI", "ML_MLFLOW_REGISTRY_URI"):
            if env.get(key):
                require(env[key] == "http://mlflow:5000", "EXTERNAL_TRACKING_CONFIG")
    return {
        "services": sorted(services),
        "publications": {"frontend": port, "mlflow_readback": tracking_port},
        "limits": {
            name: fields(
                service, tuple(key for key in ("cpus", "mem_limit", "pids_limit") if key in service)
            )
            for name, service in services.items()
        },
        "snapshot_consumer_read_only": True,
    }


def configure(stack: Stack, port: int, tracking_port: int) -> None:
    contracts = stack.work / "contracts"
    contracts.mkdir()
    stack.env.update(
        ML_FRONTEND_VAR_DIR=str(stack.runtime),
        ML_FRONTEND_CONTRACTS_ROOT=str(contracts),
        ML_FRONTEND_PORT=str(port),
        ML_UID=str(os.getuid()),
        ML_GID=str(os.getgid()),
    )
    stack.compose += [
        "-f",
        str(ROOT / "compose.ml.frontend.yaml"),
        "-f",
        str(ROOT / "scripts/fixtures/ebm-full-browser.compose.yaml"),
        "--profile",
        "frontend",
        "--profile",
        "contract-export",
    ]
    stack.configure()
    model = json.loads(stack.command("EFFECTIVE_MODEL", "config", "--format", "json"))
    stack.report["compose"] = validate_model(model, stack, port, tracking_port)


def read_capped(path: Path, limit: int = 128_000) -> Any:
    with path.open("rb") as source:
        data = source.read(limit + 1)
    require(len(data) <= limit, "EVIDENCE_EXCEEDS_LIMIT")
    return json.loads(data)


def browser_evidence(value: dict[str, Any]) -> dict[str, Any]:
    require(value.get("stage") in BROWSER_STAGES, "UNKNOWN_BROWSER_STAGE")
    table = value["evidence"]
    require(table.keys() <= BROWSER_STAGES and value["stage"] in table, "UNKNOWN_BROWSER_EVIDENCE")
    for row in table.values():
        require(isinstance(row, dict) and row.keys() <= BROWSER_FIELDS, "UNKNOWN_BROWSER_FIELD")
        for name, item in row.items():
            if isinstance(item, str):
                safe(
                    item,
                    SHA
                    if name.endswith("_digest")
                    else re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}"),
                )
            else:
                require(
                    type(item) in {int, bool} and 0 <= item <= 10_000_000, "INVALID_BROWSER_VALUE"
                )
    return {"stage": value["stage"], "evidence": table}


def validate_operator_request(value: Any, keys: tuple[str, ...]) -> dict[str, str]:
    require(
        isinstance(value, dict) and set(value) == set(keys),
        "INVALID_OPERATOR_REQUEST",
    )
    for item in value.values():
        require(isinstance(item, str), "INVALID_OPERATOR_IDENTITY")
        safe(item)
        require(item not in {".", ".."}, "INVALID_OPERATOR_IDENTITY")
    return value


def prepare_roles(stack: Stack, manager: httpx.Client, contexts: ExitStack, origin: str):
    accounts: dict[str, dict[str, Any]] = {}
    authorized: dict[str, httpx.Client] = {}
    reviewer_token = ""
    for tenant, roles in (
        (stack.project, list(CONFIGURED_ROLES)),
        (stack.project + "-foreign", ["predictor"]),
    ):
        admin_password = secrets.token_urlsafe(24)
        stack.admin(tenant, admin_password, roles)
        admin = client(
            contexts, origin + "/mgmt", login(manager, tenant, "c2-admin", admin_password)
        )
        for name in roles:
            secret = secrets.token_urlsafe(24)
            permissions = sorted(CONFIGURED_ROLES[name])
            public(
                admin,
                "POST",
                WEB + "/identity/register",
                201,
                json={
                    "username": name,
                    "password": secret,
                    "permissions": permissions,
                },
            )
            token = login(manager, tenant, name, secret)
            role = name if tenant == stack.project else "foreign"
            role_client = client(contexts, origin + "/mgmt", token)
            me = public(role_client, "GET", WEB + "/identity/me")
            match(
                me,
                {"tenant_id": tenant, "username": name, "permissions": permissions},
                "ROLE_SCOPE",
            )
            accounts[role] = {
                "tenant": tenant,
                "user": name,
                "actor": safe(me["user_id"]),
                "password": secret,
                "permissions": permissions,
            }
            authorized[role] = role_client
            if name == "reviewer":
                reviewer_token = token
            if name == "predictor":
                authorized[role + "_gateway"] = client(contexts, origin + "/gateway", token)
    require(len({account["actor"] for account in accounts.values()}) == 5, "C3_ACTORS_NOT_DISTINCT")
    return accounts, authorized, reviewer_token


def prepare_sources(stack: Stack, actor: str):
    sources = []
    for role, definition, checksum in fixture_sources(stack.inbox, stack.project, actor):
        enrolled = stack.register_source(stack.project, role)
        match(
            enrolled,
            {
                "source_id": definition.source_id,
                "version": definition.version,
                "configuration_digest": definition.configuration_digest,
            },
            "ENROLLED_SOURCE",
        )
        sources.append(
            {
                "role": role,
                "id": definition.source_id,
                "version": definition.version,
                "configuration_digest": definition.configuration_digest,
                "content_digest": checksum,
                "records": 280 if role == "fdc" else 20,
            }
        )
    return sources


def read_primary_data(
    stack: Stack, producer: httpx.Client, observed: dict[str, Any], settings: dict[str, Any]
):
    """Independently verify the browser's two snapshots, build receipt and physical dataset."""
    snapshots = []
    for source in settings["sources"]:
        role = source["role"]
        marker = observed[f"snapshot-{role}"]
        snapshot_id = safe(marker["snapshot_id"])
        snapshot = public(producer, "GET", f"{WEB}/ingestion/snapshots/{snapshot_id}")
        expected = {
            "snapshot_id": snapshot_id,
            "job_id": safe(marker["job_id"]),
            "source_id": source["id"],
            "source_version": source["version"],
            "source_configuration_digest": source["configuration_digest"],
            "manifest_digest": safe(marker["manifest_digest"], SHA),
            "content_digest": source["content_digest"],
            "record_count": source["records"],
        }
        match(snapshot, expected, "SNAPSHOT_INDEPENDENT_READBACK")
        match(
            stack.verify_snapshot(stack.project, snapshot_id, expected["manifest_digest"]),
            {
                "verified": True,
                **fields(expected, ("snapshot_id", "manifest_digest", "content_digest", "job_id")),
            },
            "SNAPSHOT_BYTES",
        )
        snapshots.append({"role": role, **expected})
    dataset = observed["dataset"]
    dataset_path = f"{WEB}/datasets/{settings['dataset']}/versions/v1"
    content_digest = safe(dataset["content_digest"], SHA)
    receipt_digest = safe(dataset["receipt_digest"], SHA)
    reference = {"id": settings["dataset"], "version": "v1", "content_digest": content_digest}
    match(
        public(producer, "GET", dataset_path),
        {"dataset_id": reference["id"], "version": "v1", "content_digest": content_digest},
        "DATASET_READBACK",
    )
    result = public(producer, "GET", f"{WEB}/datasets/build-jobs/{safe(dataset['job_id'])}/result")
    match(
        result,
        {
            "job_id": dataset["job_id"],
            "dataset_id": reference["id"],
            "version": "v1",
            "receipt_digest": receipt_digest,
            "content_digest": content_digest,
        },
        "DATASET_RESULT_READBACK",
    )
    lineage = public(producer, "GET", dataset_path + "/lineage")
    match(
        lineage,
        {"status": "complete", "content_digest": content_digest, "receipt_digest": receipt_digest},
        "DATASET_LINEAGE",
    )
    receipt = lineage["receipt"]
    match(receipt, {"dataset": reference, "tenant_id": stack.project}, "DATASET_RECEIPT")
    require(len(receipt["inputs"]) == 2, "DATASET_RECEIPT_ROLE_COUNT")
    for snapshot in snapshots:
        expected = {k: v for k, v in snapshot.items() if k != "job_id"}
        match(
            one({"items": receipt["inputs"]}, role=snapshot["role"]),
            expected,
            "DATASET_RECEIPT_SNAPSHOT",
        )
    shape, held_out = verify_dataset_artifacts(
        stack.runtime, receipt, receipt_digest, content_digest
    )
    stack.report["dataset_artifact"] = {
        "feature_shape": shape,
        "held_out_samples": held_out,
        "receipt_digest": receipt_digest,
    }
    return reference, held_out


def verify_model_for_browser(
    stack: Stack,
    n: int,
    request: dict[str, str],
    observed: dict[str, Any],
    roles: dict[str, httpx.Client],
    tracking: str,
    dataset: dict[str, Any],
    held_out: int,
) -> dict[str, Any]:
    producer, reviewer = roles["producer"], roles["reviewer"]
    path = f"{WEB}/model_registry/bindings/{request['binding_id']}"
    job_path = f"{WEB}/training/jobs/{request['job_id']}"
    match(
        observed[f"trained-{n}"], fields(request, ("job_id", "binding_id")), "BROWSER_OPERATOR_JOB"
    )
    match(
        observed[f"evaluation-{n}"],
        fields(request, ("binding_id", "evaluation_id")),
        "BROWSER_EVALUATION",
    )
    job = public(producer, "GET", job_path)
    match(
        job,
        {
            "job_id": request["job_id"],
            "state": "SUCCEEDED",
            "model_binding_id": request["binding_id"],
        },
        "OPERATOR_TRAINING_READBACK",
    )
    spec = public(producer, "GET", job_path + "/spec")
    spec_digest = safe(spec["spec_digest"], SHA)
    match(
        spec,
        {
            "job_id": request["job_id"],
            "dataset": dataset,
            "spec_digest": observed[f"trained-{n}"]["spec_digest"],
        },
        "OPERATOR_SPEC_READBACK",
    )
    metrics = public(producer, "GET", job_path + "/metrics")
    attempt_id = safe(job["attempt_id"])
    match(metrics, {"attempt_id": attempt_id, "status": "recorded"}, "OPERATOR_METRIC_READBACK")
    attempt = one({"items": public(producer, "GET", job_path + "/attempts")}, attempt_id=attempt_id)
    match(attempt, {"state": "SUCCEEDED"}, "OPERATOR_ATTEMPT_READBACK")
    binding = public(reviewer, "GET", path)
    lineage = public(reviewer, "GET", path + "/lineage")
    manifest = safe(binding["manifest_digest"], SHA)
    match(
        lineage,
        {
            "binding_id": request["binding_id"],
            "dataset": dataset,
            "manifest_digest": manifest,
            "status": "complete",
        },
        "OPERATOR_BINDING_READBACK",
    )
    match(
        lineage["training"],
        {"job_id": request["job_id"], "attempt_id": attempt_id, "spec_digest": spec_digest},
        "OPERATOR_LINEAGE_READBACK",
    )
    binding["run_id"] = safe(lineage["run_id"], re.compile(r"[a-f0-9]{32}"))
    independent = stack.report.setdefault("independent_models", {}).setdefault(str(n), {})
    verify_tracking(
        tracking, binding, spec, metrics, stack.work / f"bundle-cache-{n}", independent, independent
    )

    evaluation = one(
        public(reviewer, "GET", path + "/evaluation-results"),
        evaluation_id=request["evaluation_id"],
    )
    policy = json.loads(stack.env["ML_EBM_QUALITY_POLICY_JSON"])
    expected = {
        "model_binding_id": request["binding_id"],
        "dataset_digest": dataset["content_digest"],
        "manifest_digest": manifest,
        "policy_version": policy["policy_version"],
        "evaluator_version": "ebm-neural-v1",
        "decision": "APPROVED_BY_POLICY",
    }
    match(evaluation, expected, "OPERATOR_EVALUATION_READBACK")
    legacy = one(
        {"items": public(reviewer, "GET", path + "/evaluations")},
        evaluation_id=request["evaluation_id"],
    )
    match(legacy, expected, "OPERATOR_EVALUATION_REPORT")
    metrics_summary = json.loads(legacy["metrics_json"])
    require(
        metrics_summary["samples"] == held_out
        and metrics_summary["lots"] >= policy["minimum_lots"],
        "OPERATOR_HELD_OUT_EVALUATION",
    )
    report_digest = digest(
        {
            **expected,
            "policy_config_digest": digest(policy),
            "semantics": "retrospective_replay",
            "metrics": metrics_summary,
        }
    )
    match(evaluation, {"report_digest": report_digest}, "OPERATOR_REPORT_DIGEST")
    match(legacy, {"report_digest": report_digest}, "OPERATOR_REPORT_READBACK")

    summary = one(
        public(
            reviewer,
            "GET",
            WEB + "/model_registry/bindings",
            params=fields(binding, ("registered_name", "model_version")),
        ),
        binding_id=request["binding_id"],
    )
    verified = {
        **request,
        "manifest_digest": manifest,
        "report_digest": report_digest,
        "binding_digest": safe(summary["binding_digest"], SHA),
    }
    match(
        observed[f"evaluation-{n}"],
        fields(verified, ("manifest_digest", "report_digest")),
        "BROWSER_EVALUATION_DIGEST",
    )
    independent["verified"] = verified
    respond_to_browser(stack.work / f"verified-{n}.json", verified)
    return verified


def respond_to_browser(destination: Path, evidence: dict[str, Any]) -> None:
    temporary = destination.with_suffix(".tmp")
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(evidence, stream)
    temporary.replace(destination)


def publish_for_browser(
    stack: Stack,
    n: int,
    request: dict[str, str],
    verified: dict[str, Any],
    observed: dict[str, Any],
    reviewer: httpx.Client,
    reviewer_actor: str,
    reviewer_token: str,
) -> None:
    match(request, fields(verified, MODEL_REQUEST_KEYS), "OPERATOR_REQUEST_CHANGED")
    match(
        observed[f"approval-{n}"],
        fields(request, ("approval_id", "evaluation_id")),
        "BROWSER_OPERATOR_APPROVAL",
    )
    path = f"{WEB}/model_registry/bindings/{request['binding_id']}"
    manifest = verified["manifest_digest"]
    approval = one(public(reviewer, "GET", path + "/approvals"), approval_id=request["approval_id"])
    match(
        approval,
        {
            **fields(request, ("evaluation_id",)),
            "model_binding_id": request["binding_id"],
            "binding_digest": verified["binding_digest"],
            "report_digest": verified["report_digest"],
            "environment": "dev",
            "approver_id": reviewer_actor,
        },
        "OPERATOR_APPROVAL_READBACK",
    )
    published = stack.publish_contract(request["binding_id"], reviewer_token)
    contract = public(reviewer, "GET", path + "/contract")
    contract_digest = digest(
        ["prediction-contract-v1", request["binding_id"], manifest, contract["contract"]]
    )
    match(
        contract,
        {
            "binding_id": request["binding_id"],
            "manifest_digest": manifest,
            "status": "complete",
            "usage": REVIEW,
            "usage_revision": published["usage_revision"],
            "contract_digest": contract_digest,
        },
        "OPERATOR_CONTRACT",
    )
    contract_evidence = {
        "binding_id": request["binding_id"],
        "manifest_digest": manifest,
        "contract_digest": contract_digest,
        "usage_revision": contract["usage_revision"],
        "status": "complete",
    }
    stack.report["independent_models"][str(n)]["operator_contract"] = contract_evidence
    respond_to_browser(stack.work / f"published-{n}.json", contract_evidence)


def verify_deployments(
    stack: Stack, settings: dict[str, Any], roles: dict[str, httpx.Client], observed: dict[str, Any]
):
    endpoint = settings["endpoint"]
    route_path = f"{WEB}/deployments/endpoints/{endpoint}"
    detail_path = f"{WEB}/prediction/endpoints/{endpoint}"
    deployment = observed["route-3"]
    expected = fields(
        deployment,
        (
            "endpoint_id",
            "deployment_id",
            "generation",
            "approval_id",
            "route_revision",
            "manifest_digest",
        ),
    )
    match(
        public(roles["deployer"], "GET", route_path),
        {**expected, "model_binding_id": deployment["binding_id"], "route_state": "active"},
        "ROLLBACK_ROUTE_READBACK",
    )
    gateway = public(roles["predictor_gateway"], "GET", detail_path)
    match(
        gateway,
        {
            **fields(
                expected,
                ("endpoint_id", "deployment_id", "generation", "route_revision", "manifest_digest"),
            ),
            "model_binding_id": deployment["binding_id"],
            "contract_status": "complete",
            "readiness": "unknown",
        },
        "ROLLBACK_GATEWAY_READBACK",
    )
    deadline = time.monotonic() + 120
    while True:
        history = public(roles["deployer"], "GET", route_path + "/history")
        prior = [
            one(history, deployment_id=observed[f"route-{n}"]["deployment_id"]) for n in (1, 2)
        ]
        if all(row["state"] == "RETIRED" and row["resources_released"] is True for row in prior):
            break
        require(time.monotonic() < deadline, "HISTORICAL_RESOURCES_NOT_RELEASED")
        time.sleep(2)
    report = []
    for n in (1, 2, 3):
        browser = observed[f"route-{n}"]
        expected = {
            **fields(browser, ("deployment_id", "generation", "endpoint_id", "approval_id")),
            "model_binding_id": browser["binding_id"],
        }
        path = f"{WEB}/deployments/{safe(expected['deployment_id'])}"
        final_state = "RETIRED" if n <= 2 else "ACTIVE"
        info = public(roles["deployer"], "GET", path)
        match(
            info,
            {
                **expected,
                "state": final_state,
                "desired_state": "ACTIVE",
                "observed_state": final_state,
            },
            "FIXED_DEPLOYMENT_READBACK",
        )
        row = one(history, deployment_id=expected["deployment_id"])
        match(
            row,
            {
                **expected,
                "spec_digest": browser["spec_digest"],
                "resources_released": n <= 2,
                "routed": n == 3,
            },
            "ROUTE_HISTORY_READBACK",
        )
        event = one(public(roles["deployer"], "GET", path + "/events"), action="deployment.create")
        match(event, {"deployment_id": expected["deployment_id"]}, "DEPLOYMENT_AUDIT_READBACK")
        report.append(
            {
                **expected,
                "state": final_state,
                "resources_released": row["resources_released"],
                "event_id": safe(event["event_id"]),
                "desired_state": info["desired_state"],
            }
        )
    stack.report["deployment_readback"] = report
    return gateway


def verify_negative_probes(
    stack: Stack, settings: dict[str, Any], roles: dict[str, httpx.Client], gateway, observed
):
    """Real HTTP negative probes, separately labeled from the browser's actions."""
    results = stack.report.setdefault("negative_http", {})

    def probe(
        name: str, client_role: str, method: str, path: str, expected: int, **kwargs: Any
    ) -> None:
        response = url_request(roles[client_role], method, path, expected, **kwargs)
        record = {"status": response.status_code}
        correlation = response.headers.get("x-request-id")
        if correlation and re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", correlation):
            record["correlation_id"] = correlation
        results[name] = record

    binding = observed["approval-1"]
    path = f"{WEB}/model_registry/bindings/{binding['binding_id']}"
    probe(
        "predictor_dataset",
        "predictor",
        "GET",
        f"{WEB}/datasets/{settings['dataset']}/versions/v1",
        403,
    )
    probe("foreign_model", "foreign", "GET", path, 403)
    probe(
        "foreign_endpoint",
        "foreign_gateway",
        "GET",
        f"{WEB}/prediction/endpoints/{settings['endpoint']}",
        404,
    )
    probe(
        "producer_approval",
        "producer",
        "POST",
        path + "/approvals",
        403,
        json={"evaluation_id": binding["evaluation_id"], "environment": "dev"},
    )
    probe(
        "reviewer_deployment",
        "reviewer",
        "POST",
        WEB + "/deployments",
        403,
        json={
            "endpoint_id": "denied-" + settings["endpoint"],
            "model_binding_id": binding["binding_id"],
            "approval_id": "c3-absent-approval",
        },
    )
    probe(
        "missing_snapshot", "producer", "GET", WEB + "/ingestion/snapshots/c3-missing-snapshot", 404
    )
    predict = WEB + "/prediction/predict"
    example = gateway["request_example"]
    probe(
        "invalid_tensor",
        "predictor_gateway",
        "POST",
        predict,
        422,
        json={**example, "instances": [{"features": []}]},
    )
    probe(
        "invalid_pad_order",
        "predictor_gateway",
        "POST",
        predict,
        422,
        json={**example, "pad_order": list(reversed(example["pad_order"]))},
    )
    probe(
        "oversized_prediction",
        "predictor_gateway",
        "POST",
        predict,
        413,
        content=b" " * (8 * 1024 * 1024 + 1),
        headers={"Content-Type": "application/json"},
    )


def browser_result(report: dict[str, Any]) -> dict[str, int]:
    """Playwright keeps raw errors private. Accept exactly the one mandatory passing case."""
    stats = report["stats"]
    counts = fields(stats, ("expected", "unexpected", "flaky", "skipped"))
    require(
        all(type(count) is int and count >= 0 for count in counts.values()),
        "INVALID_BROWSER_COUNTS",
    )
    tests = _collect_playwright_tests(report.get("suites", []))
    require(len(tests) == 1 and tests[0]["title"] == BROWSER_CASE, "WRONG_BROWSER_SCENARIO")
    if counts["expected"]:
        require(
            tests[0]["outcome"] == "expected" and tests[0]["result_status"] == "passed",
            "BROWSER_CASE_DID_NOT_PASS",
        )
    return counts


def stop_browser(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=10)


def run_browser(
    stack: Stack,
    settings: dict[str, Any],
    roles: dict[str, httpx.Client],
    origin: str,
    tracking: str,
    reviewer_token: str,
) -> dict[str, Any]:
    fixture = stack.work / "fixture.json"
    with fixture.open("x", encoding="utf-8") as stream:
        json.dump(settings, stream)
    raw = stack.work / "playwright.json"
    evidence = stack.work / "browser-evidence.json"
    environment = {key: os.environ[key] for key in ALLOWED_PLAYWRIGHT_HOST_ENV if key in os.environ}
    environment.update(
        PLAYWRIGHT_BASE_URL=origin,
        PLAYWRIGHT_E2E_PROFILE=PROFILE,
        PLAYWRIGHT_JSON_OUTPUT=str(raw),
        C3_BROWSER_FIXTURE=str(fixture),
    )
    process = subprocess.Popen(
        ["npm", "run", "test:e2e", "--", "--output", str(stack.work / "playwright-output")],
        cwd=ROOT / "frontend",
        env=environment,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.monotonic() + BROWSER_LIMIT
    completed: set[int] = set()
    verified_models: dict[int, dict[str, Any]] = {}
    dataset = None
    held_out = None
    next_sample = time.monotonic()
    try:
        while process.poll() is None:
            require(time.monotonic() < deadline, "C3_BROWSER_DEADLINE")
            for n in (1, 2):
                verification = stack.work / f"verify-{n}.json"
                publication = stack.work / f"publish-{n}.json"
                if n not in verified_models and verification.is_file():
                    require(n == len(completed) + 1, "OUT_OF_SEQUENCE_VERIFICATION_REQUEST")
                    request = validate_operator_request(
                        read_capped(verification, 4096), MODEL_REQUEST_KEYS
                    )
                    observed = browser_evidence(read_capped(evidence))["evidence"]
                    if dataset is None:
                        dataset, held_out = read_primary_data(
                            stack, roles["producer"], observed, settings
                        )
                    verified_models[n] = verify_model_for_browser(
                        stack, n, request, observed, roles, tracking, dataset, held_out
                    )
                if n not in completed and publication.is_file():
                    require(
                        n in verified_models and n == len(completed) + 1,
                        "OUT_OF_SEQUENCE_PUBLICATION_REQUEST",
                    )
                    request = validate_operator_request(
                        read_capped(publication, 4096), PUBLICATION_REQUEST_KEYS
                    )
                    observed = browser_evidence(read_capped(evidence))["evidence"]
                    publish_for_browser(
                        stack,
                        n,
                        request,
                        verified_models[n],
                        observed,
                        roles["reviewer"],
                        settings["accounts"]["reviewer"]["actor"],
                        reviewer_token,
                    )
                    completed.add(n)
            if time.monotonic() >= next_sample:
                sample_resources(stack)
                next_sample = time.monotonic() + 20
            time.sleep(0.5)
    finally:
        stop_browser(process)
        if evidence.is_file():
            stack.report["browser"] = browser_evidence(read_capped(evidence))
        if raw.is_file():
            stack.report["browser_counts"] = browser_result(read_capped(raw, 3_000_000))
        stack.report["browser_exit_code"] = process.returncode
    require(process.returncode == 0, "C3_BROWSER_FAILED")
    require(
        stack.report["browser_counts"]
        == {"expected": 1, "unexpected": 0, "flaky": 0, "skipped": 0},
        "MANDATORY_BROWSER_CASE_NOT_PASSED",
    )
    require(
        completed == {1, 2} and stack.report["browser"]["stage"] == "browser-complete",
        "INCOMPLETE_LIFECYCLE_EVIDENCE",
    )
    return stack.report["browser"]["evidence"]


def sample_resources(stack: Stack) -> None:
    """Sample memory of only the owned project, recording observed peaks and safe exits."""
    try:
        rows = stack.command("C3_SERVICE_SAMPLE", "ps", "-aq", seconds=8).splitlines()
        if not rows:
            return
        ids = [safe(entry, re.compile(r"[a-f0-9]{12,64}")) for entry in rows]
        snapshot = stack.run(
            "C3_MEMORY_SAMPLE",
            ["docker", "stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}", *ids],
            seconds=10,
        )
        peaks = stack.report.setdefault("sampled_memory_peak_bytes", {})
        for line in snapshot.splitlines():
            name, value = line.split("|", 1)
            if not name.startswith(stack.project + "-"):
                continue
            item = re.fullmatch(r"([0-9.]+)(B|KiB|MiB|GiB) / .+", value)
            if item:
                size = int(float(item[1]) * 1024 ** ("B", "KiB", "MiB", "GiB").index(item[2]))
                role = safe(name.removeprefix(stack.project + "-"))
                peaks[role] = max(peaks.get(role, 0), size)
        exits = stack.run(
            "C3_CONTAINER_STATES",
            [
                "docker",
                "inspect",
                "--format",
                "{{.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}",
                *ids,
            ],
            seconds=10,
        )
        stack.report["sampled_containers"] = {
            safe(name.removeprefix("/" + stack.project + "-")): {
                "state": safe(state),
                "exit_code": int(code),
                "oom_killed": oom == "true",
            }
            for name, state, code, oom in (line.split("|") for line in exits.splitlines())
            if name.startswith("/" + stack.project + "-")
        }
    except (Failure, OSError, ValueError):
        stack.report["resource_sampling_limited"] = True


def exercise(stack: Stack, port: int, tracking_port: int) -> None:
    origin = f"http://127.0.0.1:{port}"
    tracking = f"http://127.0.0.1:{tracking_port}"
    stack.startup()
    stack.command(
        "C3_CONTRACT_EXPORT", "run", "--build", "--rm", "--no-deps", "contract-export", seconds=600
    )
    bundle = verify_bundle(stack.work / "contracts/bundle")
    require(bundle["deployment_profile"] == "compose-frontend-dev", "C3_CONTRACT_PROFILE")
    stack.report["contracts"] = {
        "profile": bundle["deployment_profile"],
        "provenance": bundle["provenance_status"],
        "sha256": {key: safe(value["sha256"], SHA) for key, value in bundle["contracts"].items()},
    }
    stack.command("C3_FRONTEND", "up", "--build", "-d", "frontend", seconds=480)
    cid = safe(stack.command("C3_FRONTEND_ID", "ps", "-q", "frontend").strip())
    image, read_only = stack.run(
        "C3_FRONTEND_IMAGE",
        ["docker", "inspect", "--format", "{{.Image}} {{.HostConfig.ReadonlyRootfs}}", cid],
        seconds=10,
    ).split()
    require(read_only == "true", "WEB_ROOT_NOT_READ_ONLY")
    stack.report["runtime_image_ids"]["frontend"] = safe(image, re.compile(r"sha256:[a-f0-9]{64}"))
    with ExitStack() as clients:
        local = client(clients, origin)
        wait_ready(local, "/mgmt/health/ready")
        wait_ready(local, "/gateway/health/ready")
        wait_ready(client(clients, tracking), "/health", readiness_json=False)
        for prefix, role in (("mgmt", "management"), ("gateway", "prediction-gateway")):
            api = client(clients, f"{origin}/{prefix}")
            info = public(api, "GET", WEB + "/platform/info")
            match(
                info,
                {"service": role, "openapi_url": f"/{prefix}/openapi.json"},
                "C3_PROXY_SERVICE",
            )
            missing = api.get(WEB + "/c3-unknown-route")
            require(
                missing.status_code == 404
                and "text/html" not in missing.headers.get("content-type", ""),
                "API_PATH_BECAME_SPA_HTML",
            )
        stack.report["same_origin_routing"] = "PASS"
        manager = client(clients, origin + "/mgmt")
        accounts, roles, reviewer_token = prepare_roles(stack, manager, clients, origin)
        policy = json.loads(stack.env["ML_EBM_QUALITY_POLICY_JSON"])
        settings = {
            "directory": str(stack.work),
            "endpoint": "endpoint-" + stack.project,
            "dataset": "dataset-" + stack.project,
            "accounts": accounts,
            "policy": policy["policy_version"],
            "sources": prepare_sources(stack, accounts["producer"]["actor"]),
        }
        stack.report["policy"] = {
            "version": safe(policy["policy_version"]),
            "digest": digest(policy),
        }
        observed = run_browser(stack, settings, roles, origin, tracking, reviewer_token)
        gateway = verify_deployments(stack, settings, roles, observed)
        verify_negative_probes(stack, settings, roles, gateway, observed)
        sample_resources(stack)


def environment(stack: Stack) -> None:
    stack.report["resources"] = {
        "host_cpus": len(os.sched_getaffinity(0)),
        "workspace_free_bytes": shutil.disk_usage(ROOT).free,
        "evidence_free_bytes": shutil.disk_usage(stack.work).free,
    }
    for name in ("MemTotal", "MemAvailable", "SwapTotal"):
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith(name + ":"):
                stack.report["resources"][name + "_kib"] = int(line.split()[1])
    daemon = json.loads(
        stack.run("DOCKER_READY", ["docker", "info", "--format", "{{json .}}"], seconds=15)
    )
    stack.report["resources"]["docker_cpus"] = daemon["NCPU"]
    stack.report["resources"]["docker_memory_bytes"] = daemon["MemTotal"]
    stack.report["resources"]["existing_running_containers"] = daemon["ContainersRunning"]
    stack.run("COMPOSE_VERSION", ["docker", "compose", "version", "--short"], seconds=10)
    node = stack.run("NODE_VERSION", ["node", "-p", "process.versions.node"], seconds=10).strip()
    version = tuple(int(part) for part in node.split("."))
    require(version >= (22, 12, 0), "NODE_22_12_REQUIRED")
    stack.report["node"] = safe(node)
    require(
        (ROOT / "frontend/node_modules/@playwright/test/package.json").is_file(),
        "PLAYWRIGHT_DEPENDENCIES_REQUIRED",
    )
    import importlib.util

    require(importlib.util.find_spec("mlflow") is not None, "MLFLOW_PYTHON_REQUIRED")
    browser_check = (
        'const {chromium}=require("@playwright/test");'
        'const fs=require("node:fs");'
        "fs.accessSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "
        "chromium.executablePath(),fs.constants.X_OK);"
    )
    stack.run("CHROMIUM_READY", ["node", "-e", browser_check], seconds=10, cwd=ROOT / "frontend")


def scenario_results(report: dict[str, Any]) -> dict[str, dict[str, str]]:
    """Tie partial evidence to the milestones actually reached before the first stop gate."""
    result = {f"C3-V{number:02}": {"status": "NOT_RUN"} for number in range(1, 71)}

    def passed(scenarios: tuple[int, ...], evidence: str) -> None:
        for number in scenarios:
            result[f"C3-V{number:02}"] = {"status": "PASS", "evidence": evidence}

    if report.get("baseline_verified"):
        passed((1,), "git ancestry")
    if report.get("preflight_verified"):
        passed((2,), "Docker, Compose, Python and Chromium prerequisite checks")
    if report.get("compose"):
        passed((3, 4), "owned project and effective Compose model")
    if report.get("services"):
        passed((5,), "Compose dependency and worker readiness")
    if report.get("contracts"):
        passed((6,), "real prefixed export and offline bundle integrity")
    if "frontend" in report.get("runtime_image_ids", {}):
        passed((7,), "read-only Nginx image and container")
    if report.get("same_origin_routing") == "PASS":
        passed((8,), "independent proxy service and 404 readback")

    evidence = report.get("browser", {}).get("evidence", {})
    for stage, scenarios in {
        "login-producer": (11,),
        "login-reviewer": (12,),
        "login-deployer": (13,),
        "login-predictor": (14,),
        "ingestion-fdc": (15, 16),
        "snapshot-fdc": (17,),
        "ingestion-wafer": (18,),
        "snapshot-wafer": (19, 20),
        "build": (21, 22, 23),
        "dataset": (24, 25, 27),
        "training-1": (28, 29),
        "trained-1": (30, 31, 33),
        "evaluation-1": (34, 35),
        "approval-1": (37, 38),
        "deployment-1": (41, 42, 43),
        "route-1": (44, 45),
        "gateway-1": (46,),
        "prediction-1": (47, 48, 49),
        "deployment-2": (52,),
        "route-2": (53,),
        "prediction-2": (54,),
        "deployment-3": (56,),
        "route-3": (57,),
        "prediction-3": (58,),
        "invalid-snapshot": (62,),
        "logout": (65,),
        "browser-complete": (66,),
    }.items():
        if (
            evidence.get(stage, {}).get("http_status") in (200, 201, 202)
            or evidence.get(stage, {}).get("ui_blocked") is True
            or stage == "browser-complete"
            and stage in evidence
        ):
            passed(scenarios, f"browser progress {stage}")
    if report.get("dataset_artifact"):
        passed((26,), "independent receipt, artifact shape and split verification")
    primary = report.get("independent_models", {}).get("1", {})
    if primary.get("tracking", {}).get("verified_bundle_digest"):
        passed((32,), "read-only MLflow version and artifact verification")
    if primary.get("verified"):
        passed((36,), "actual policy decision and recomputed report digest")
    if primary.get("operator_contract"):
        passed((39, 40), "operator publication and independent contract readback")
    if (
        report.get("independent_models", {}).get("2", {}).get("operator_contract")
        and evidence.get("route-2", {}).get("http_status") == 200
    ):
        passed((51,), "distinct second trained and approved binding used for replacement")
    if report.get("deployment_readback"):
        passed((50, 55), "independent exact assignment, immutable history and release readback")
    probes = report.get("negative_http", {})
    for scenarios, required in (
        ((59,), {"predictor_dataset"}),
        ((60,), {"foreign_model", "foreign_endpoint"}),
        ((61,), {"producer_approval", "reviewer_deployment"}),
        ((63,), {"invalid_tensor", "invalid_pad_order"}),
        ((64,), {"oversized_prediction"}),
    ):
        if required <= probes.keys():
            passed(scenarios, "separate real HTTP negative probes")
    if report.get("status") == "PASS":
        passed((68,), "allowlisted complete lifecycle evidence")
    if report.get("cleanup") == "PASS":
        result["C3-V69"] = {
            "status": "NOT_RUN",
            "evidence": "exact-project cleanup passed; second run is independent",
        }
    failure = report.get("failure")
    if failure:
        result["C3-V02" if failure["phase"] == "preflight" else "C3-V05"] = (
            {"status": report["status"], "evidence": failure["code"]}
            if not report.get("services")
            else result["C3-V05"]
        )
    return result


def source_revision() -> str:
    return safe(
        subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True, timeout=10
        ).strip(),
        re.compile(r"[a-f0-9]{40}"),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--report", type=Path, required=True, help="Fresh JSON file outside the checkout"
    )
    parser.add_argument("--port", type=int, default=18080)
    parser.add_argument("--mlflow-port", type=int, default=18012)
    parser.add_argument(
        "--check-config",
        action="store_true",
        help="Validate effective configuration and exit without starting services",
    )
    args = parser.parse_args()
    report_path = args.report.resolve()
    if report_path.is_relative_to(ROOT):
        parser.error("--report must be outside the checkout")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupted)
    for name in tuple(os.environ):
        if name.startswith(("MLFLOW_", "AWS_")):
            del os.environ[name]
    os.environ.update(MLFLOW_HTTP_REQUEST_TIMEOUT="5", MLFLOW_HTTP_REQUEST_MAX_RETRIES="1")
    project = "ml-c3-" + secrets.token_hex(8)
    report: dict[str, Any] = {
        "report_version": "ebm-full-browser-c3-v1",
        "fixture_version": "ebm-canonical-ten-lot-v1",
        "profile": PROFILE,
        "environment": "disposable-compose-dev",
        "project": project,
        "started_at": datetime.now(UTC).isoformat(),
        "status": "NOT_RUN",
    }
    work = None
    stack = None
    phase = "preflight"
    with report_path.open("x", encoding="utf-8") as output:
        try:
            require(os.getuid() > 0, "RUN_AS_NON_ROOT")
            report["source_revision"] = source_revision()
            require(
                subprocess.run(
                    ["git", "merge-base", "--is-ancestor", BASELINE, "HEAD"],
                    cwd=ROOT,
                    timeout=10,
                    check=False,
                ).returncode
                == 0,
                "C3_BASELINE_NOT_ANCESTOR",
            )
            report["baseline_verified"] = True
            if not args.check_config:
                require(
                    not subprocess.check_output(
                        ["git", "status", "--porcelain"], cwd=ROOT, timeout=10
                    ),
                    "QUALIFICATION_REQUIRES_CLEAN_CHECKOUT",
                )
                check_ports([args.port, args.mlflow_port])
            work = Path(tempfile.mkdtemp(prefix=f".{project}-", dir=report_path.parent))
            stack = Stack(work, project, [18010, 18011, args.mlflow_port], report)
            configure(stack, args.port, args.mlflow_port)
            if not args.check_config:
                environment(stack)
                report["preflight_verified"] = True
                phase = "runtime"
                exercise(stack, args.port, args.mlflow_port)
                report["status"] = "PASS"
        except (Exception, KeyboardInterrupt) as error:
            if isinstance(error, OSError) and error.errno == errno.ENOSPC:
                code = "OWNED_RUNTIME_STORAGE_EXHAUSTED"
            else:
                code = str(error) if isinstance(error, Failure) else type(error).__name__
            report["status"] = (
                "BLOCKED" if phase == "preflight" or code.endswith("_STORAGE_EXHAUSTED") else "FAIL"
            )
            report["failure"] = {
                "phase": phase,
                "code": code if re.fullmatch(r"[-_A-Za-z0-9]{1,128}", code) else "UNCLASSIFIED",
            }
        finally:
            try:
                if stack:
                    stack.cleanup()
                elif work:
                    shutil.rmtree(work)
                report["cleanup"] = "PASS" if stack and stack.started else "NOT_NEEDED"
            except (Failure, OSError) as error:
                report.update(status="FAIL", cleanup="FAIL", cleanup_error=type(error).__name__)
                # Retain the owned project and paths for exact cleanup.
                report["cleanup_project"] = project
                report["cleanup_compose_arguments"] = stack.compose
            report["completed_at"] = datetime.now(UTC).isoformat()
            report["scenarios"] = scenario_results(report)
            json.dump(report, output, indent=2, allow_nan=False)
            output.write("\n")
    print(
        json.dumps({"status": report["status"], "cleanup": report["cleanup"], "project": project})
    )
    return {"PASS": 0, "NOT_RUN": 0, "BLOCKED": 2, "FAIL": 1}[report["status"]]


if __name__ == "__main__":
    raise SystemExit(main())
