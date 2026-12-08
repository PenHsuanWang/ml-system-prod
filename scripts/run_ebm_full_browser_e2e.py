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
from uuid import UUID

import httpx

from scripts.export_openapi import verify_bundle
from scripts.fixtures.ebm_public_api import (
    BUILDER,
    GRANTS,
    REVIEW,
    SHA,
    SPLIT_SEED,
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
from scripts.prepare_backend_acceptance import StartupError, service_states
from scripts.qualify_ebm_training_runtime import Observation
from scripts.run_ebm_public_api_e2e import (
    BUNDLED_MLFLOW_PORT,
    ROOT,
    Stack,
    check_ports,
    client,
    interrupted,
)
from scripts.run_frontend_compose_e2e import ALLOWED_PLAYWRIGHT_HOST_ENV, _collect_playwright_tests
from src.domain.training.models import JobState

BASELINE = "0eac5339f5c4d5a511b5875e00b1f0a415c86d95"
PROFILE = "full-lifecycle-mvp"
BROWSER_CASE = "C3 full EBM lifecycle, replacement and rollback with real browser provenance"
BROWSER_LIMIT = 34 * 60
CONFIGURED_ROLES = {**GRANTS, "deployer": GRANTS["deployer"] | {"ml.model.read"}}
MODEL_REQUEST_KEYS = ("job_id", "binding_id", "evaluation_id")
PUBLICATION_REQUEST_KEYS = (*MODEL_REQUEST_KEYS, "approval_id")
SUPERVISOR_HOLD_SECONDS = 120

# Each completed checkpoint is written only after its assertions. The active checkpoint
# is also saved without a completed row so a browser exit can identify the failed check.
BROWSER_SCENARIOS = {
    "login-producer": 11,
    "login-reviewer": 12,
    "login-deployer": 13,
    "login-predictor": 14,
    "sources": 15,
    "ingestion-fdc": 16,
    "snapshot-fdc": 17,
    "ingestion-wafer": 18,
    "snapshot-wafer": 19,
    "snapshot-handoff": 20,
    "builder": 21,
    "build-inputs": 22,
    "build": 23,
    "build-complete": 24,
    "build-diagnostic": 24,
    "dataset": 25,
    "dataset-handoff": 27,
    "recipe-1": 28,
    "training-1": 29,
    "trained-1": 30,
    "training-diagnostic-1": 30,
    "training-record-1": 31,
    "verify-model-1": 32,
    "binding-handoff-1": 33,
    "binding-lineage-1": 34,
    "evaluation-1": 35,
    "policy-1": 36,
    "approval-1": 37,
    "approval-admitted-1": 37,
    "approval-history-1": 38,
    "publish-contract-1": 39,
    "governance-1": 41,
    "rollout-review-1": 42,
    "deployment-1": 43,
    "active-1": 44,
    "route-1": 45,
    "gateway-1": 46,
    "portal-contract-1": 47,
    "prediction-http-1": 48,
    "prediction-1": 49,
    **{
        f"{stage}-2": 51
        for stage in (
            "recipe",
            "training",
            "trained",
            "training-diagnostic",
            "training-record",
            "binding-handoff",
            "binding-lineage",
            "evaluation",
            "policy",
            "verify-model",
            "approval",
            "approval-admitted",
            "approval-history",
            "publish-contract",
        )
    },
    "secondary-binding": 51,
    "governance-2": 52,
    "rollout-review-2": 52,
    "deployment-2": 52,
    "active-2": 53,
    "route-2": 53,
    "gateway-2": 53,
    "portal-contract-2": 54,
    "prediction-http-2": 54,
    "prediction-2": 54,
    "primary-retired": 55,
    "deployment-3": 56,
    "active-3": 57,
    "route-3": 57,
    "gateway-3": 57,
    "portal-contract-3": 58,
    "prediction-http-3": 58,
    "prediction-3": 58,
    "login-foreign": 60,
    "foreign-catalog": 60,
    "invalid-snapshot": 62,
    "invalid-prediction-ui": 63,
    "logout": 65,
    "stop-observation": 66,
    "browser-complete": 66,
}
BROWSER_PROBES = {
    "predictor_dataset": 59,
    "foreign_model": 60,
    "foreign_endpoint": 60,
    "foreign_prediction": 60,
    "producer_approval": 61,
    "reviewer_deployment": 61,
    "missing_snapshot": 62,
    "mismatched_snapshot_manifest": 62,
    "invalid_tensor": 63,
    "invalid_pad_order": 63,
    "oversized_prediction": 64,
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
    instances explicit_requests assertion expected_state observed_state displayed_state
    build_status_http_status build_result_http_status dataset_metadata_http_status
    dataset_lineage_http_status build_error_code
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


def configure(stack: Stack, port: int, tracking_port: int, *, empty_catalog: bool = False) -> None:
    contracts = stack.work / "contracts"
    contracts.mkdir()
    stack.env.update(
        ML_RUNTIME_ROOT=str(stack.runtime),
        ML_FRONTEND_CONTRACTS_ROOT=str(contracts),
        ML_FRONTEND_PORT=str(port),
        ML_UID=str(os.getuid()),
        ML_GID=str(os.getgid()),
    )
    if empty_catalog:
        catalog = stack.work / "catalog"
        catalog.mkdir(mode=0o700)
        (catalog / "connections.json").write_text("{}")
        (catalog / "policy.json").write_text('{"contract":"databricks-discovery-v1","grants":[]}')
        stack.env["ML_CATALOG_CONFIG_DIR"] = str(catalog)
        stack.compose.extend(["-f", str(ROOT / "compose.ml.catalog.yaml")])
    stack.report["empty_catalog"] = empty_catalog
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
    require(value.get("stage") in BROWSER_SCENARIOS, "UNKNOWN_BROWSER_STAGE")
    table = value["evidence"]
    require(
        isinstance(table, dict) and table.keys() <= BROWSER_SCENARIOS.keys(),
        "UNKNOWN_BROWSER_EVIDENCE",
    )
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
        observed[f"training-record-{n}"],
        fields(request, ("job_id", "binding_id")),
        "BROWSER_OPERATOR_JOB",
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
            "spec_digest": observed[f"training-record-{n}"]["spec_digest"],
        },
        "OPERATOR_SPEC_READBACK",
    )
    metrics = public(producer, "GET", job_path + "/metrics")
    attempt_id = safe(job["attempt_id"])
    match(metrics, {"attempt_id": attempt_id, "status": "recorded"}, "OPERATOR_METRIC_READBACK")
    attempt = one({"items": public(producer, "GET", job_path + "/attempts")}, attempt_id=attempt_id)
    match(attempt, {"state": "SUCCEEDED"}, "OPERATOR_ATTEMPT_READBACK")
    binding = public(reviewer, "GET", path)
    lineage = public(producer, "GET", path + "/lineage")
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

    stack.report["active_scenario"] = 35 if n == 1 else 51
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
        {
            **fields(request, ("approval_id", "evaluation_id")),
            "approver_id": reviewer_actor,
        },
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
        },
        "OPERATOR_APPROVAL_READBACK",
    )
    published = stack.publish_contract(request["binding_id"], reviewer_token)
    if n == 1:
        stack.report["operator_publication"] = True
        stack.report["active_scenario"] = 40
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
    stack.report["active_scenario"] = 55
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
    stack.report["retirement_readback"] = True
    stack.report["active_scenario"] = 50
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
        stack.report["active_scenario"] = BROWSER_PROBES[name]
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
            "endpoint_id": settings["endpoint"],
            "model_binding_id": binding["binding_id"],
            "approval_id": binding["approval_id"],
        },
    )
    probe(
        "missing_snapshot", "producer", "GET", WEB + "/ingestion/snapshots/c3-missing-snapshot", 404
    )
    inputs = [
        {"role": role, **fields(observed[f"snapshot-{role}"], ("snapshot_id", "manifest_digest"))}
        for role in ("fdc", "wafer")
    ]
    inputs[0]["manifest_digest"] = "0" * 64
    probe(
        "mismatched_snapshot_manifest",
        "producer",
        "POST",
        WEB + "/datasets/build-jobs",
        409,
        json={
            "builder_id": BUILDER["id"],
            "builder_version": BUILDER["version"],
            "dataset_id": settings["dataset"],
            "version": "v2",
            "inputs": inputs,
            "configuration": {
                "recipe_id": "recipe-a",
                "segment_id": 1,
                "split_seed": SPLIT_SEED,
                "log1p": True,
            },
        },
        headers={"Idempotency-Key": "c3-bad-build-input"},
    )
    predict = WEB + "/prediction/predict"
    example = gateway["request_example"]
    probe("foreign_prediction", "foreign_gateway", "POST", predict, 404, json=example)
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


def restore_supervisor(stack: Stack) -> None:
    stack.command("C3_SUPERVISOR_START", "start", "supervisor", seconds=25)


def verify_held_job(producer: httpx.Client, request: Any, admitted: dict[str, Any]) -> str:
    job_id = validate_operator_request(request, ("job_id",))["job_id"]
    match(admitted, {"job_id": job_id}, "C3_SUPERVISOR_JOB_MISMATCH")
    job = public(producer, "GET", f"{WEB}/training/jobs/{job_id}")
    match(job, {"job_id": job_id}, "C3_SUPERVISOR_JOB_READBACK")
    require(job["state"] in {"ACCEPTED", "QUEUED"}, "C3_HELD_JOB_NOT_NONTERMINAL")
    return job_id


def collect_browser_evidence(stack: Stack, evidence: Path, raw: Path) -> None:
    for path, limit, key, validator in (
        (evidence, 128_000, "browser", browser_evidence),
        (raw, 3_000_000, "browser_counts", browser_result),
    ):
        if path.is_file():
            try:
                stack.report[key] = validator(read_capped(path, limit))
            except (Failure, OSError, ValueError, TypeError, KeyError, AttributeError):
                stack.report.setdefault("diagnostic_errors", []).append(key + "_unavailable")


def diagnose_failed_dataset_build(report: dict[str, Any], producer: httpx.Client) -> None:
    """Read the admitted job after a failed browser checkpoint without mutating it."""
    browser = report.get("browser", {})
    if browser.get("stage") not in {"build-complete", "build-diagnostic", "dataset"}:
        return
    admitted = browser.get("evidence", {}).get("build", {})
    try:
        job_id = safe(admitted["job_id"])
        response = producer.get(f"{WEB}/datasets/build-jobs/{job_id}", timeout=5.0)
        details: dict[str, Any] = {"job_id": job_id, "http_status": response.status_code}
        if response.status_code == 200:
            body = response.json()
            match(body, {"job_id": job_id}, "FAILED_BUILD_WRONG_JOB")
            require(
                body["state"] in {"QUEUED", "RUNNING", "SUCCEEDED", "FAILED"}
                and type(body["attempt_count"]) is int
                and 0 <= body["attempt_count"] <= 3,
                "FAILED_BUILD_INVALID_STATE",
            )
            code = body["error_code"]
            details.update(
                state=body["state"],
                attempt_count=body["attempt_count"],
                error_code=None if code is None else safe(code, re.compile(r"BUILD_[A-Z_]{1,40}")),
            )
        report["failed_dataset_build"] = details
    except (httpx.HTTPError, Failure, ValueError, KeyError, TypeError):
        report.setdefault("diagnostic_errors", []).append("failed_dataset_build_unavailable")


def diagnose_failed_training(report: dict[str, Any], producer: httpx.Client) -> None:
    browser = report.get("browser", {})
    stage = browser.get("stage")
    if stage not in {"trained-1", "trained-2", "training-diagnostic-1", "training-diagnostic-2"}:
        return
    admitted = browser.get("evidence", {}).get("training-" + stage[-1], {})
    try:
        job_id = safe(admitted["job_id"])
        response = producer.get(f"{WEB}/training/jobs/{job_id}", timeout=5.0)
        details: dict[str, Any] = {"job_id": job_id, "http_status": response.status_code}
        if response.status_code == 200:
            job = response.json()
            match(job, {"job_id": job_id}, "FAILED_TRAINING_WRONG_JOB")
            details["state"] = JobState(job["state"]).value
            code = job["error_code"]
            details["error_code"] = (
                None if code is None else safe(code, re.compile(r"[A-Z][A-Z0-9_]{0,63}"))
            )
        report["failed_training"] = details
    except (httpx.HTTPError, Failure, ValueError, KeyError, TypeError):
        report.setdefault("diagnostic_errors", []).append("failed_training_unavailable")


def run_browser(
    stack: Stack,
    settings: dict[str, Any],
    roles: dict[str, httpx.Client],
    origin: str,
    tracking: str,
    reviewer_token: str,
) -> dict[str, Any]:
    stack.report["active_scenario"] = 11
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
    stack.report.pop("active_scenario", None)
    hold_request = stack.work / "hold-supervisor.json"
    resume_request = stack.work / "resume-supervisor.json"
    hold_deadline = None
    restored = False
    deadline = time.monotonic() + BROWSER_LIMIT
    completed: set[int] = set()
    verified_models: dict[int, dict[str, Any]] = {}
    dataset = None
    held_out = None
    next_sample = time.monotonic()
    training_evidence = (
        Observation(stack, hold=True) if stack.report.get("observe_training") else None
    )
    if training_evidence is not None:
        stack.report["training_runtime"] = training_evidence.report
    try:
        while process.poll() is None:
            require(time.monotonic() < deadline, "C3_BROWSER_DEADLINE")
            if hold_deadline is None and not restored and hold_request.is_file():
                stack.report["active_scenario"] = 66
                require(read_capped(hold_request, 4096) == {}, "C3_INVALID_SUPERVISOR_HOLD")
                # Mark ownership before stop. Even a timed-out stop must be followed by start.
                hold_deadline = time.monotonic() + SUPERVISOR_HOLD_SECONDS
                stack.command(
                    "C3_SUPERVISOR_STOP", "stop", "--timeout", "8", "supervisor", seconds=20
                )
                respond_to_browser(stack.work / "supervisor-held.json", {"state": "stopped"})
                stack.report.pop("active_scenario", None)
            if hold_deadline is not None:
                if time.monotonic() >= hold_deadline or resume_request.is_file():
                    stack.report["active_scenario"] = 66
                    require(time.monotonic() < hold_deadline, "C3_SUPERVISOR_HOLD_DEADLINE")
                    progress = browser_evidence(read_capped(evidence))["evidence"]
                    job_id = verify_held_job(
                        roles["producer"], read_capped(resume_request, 4096), progress["training-1"]
                    )
                    if training_evidence is not None:
                        training_evidence.job = str(UUID(job_id))
                        training_evidence.report["job_id"] = job_id
                        training_evidence.snapshot(force=True)
                    restore_supervisor(stack)
                    hold_deadline = None
                    restored = True
                    respond_to_browser(stack.work / "supervisor-resumed.json", {"job_id": job_id})
                    stack.report.pop("active_scenario", None)
            if hold_deadline is not None:
                # Do not spend the held-job budget on unrelated diagnostics or rendezvous.
                time.sleep(0.5)
                continue
            for n in (1, 2):
                verification = stack.work / f"verify-{n}.json"
                publication = stack.work / f"publish-{n}.json"
                if n not in verified_models and verification.is_file():
                    stack.report["active_scenario"] = 32 if n == 1 else 51
                    require(n == len(completed) + 1, "OUT_OF_SEQUENCE_VERIFICATION_REQUEST")
                    request = validate_operator_request(
                        read_capped(verification, 4096), MODEL_REQUEST_KEYS
                    )
                    observed = browser_evidence(read_capped(evidence))["evidence"]
                    if dataset is None:
                        stack.report["active_scenario"] = 26
                        dataset, held_out = read_primary_data(
                            stack, roles["producer"], observed, settings
                        )
                    stack.report["active_scenario"] = 32 if n == 1 else 51
                    verified_models[n] = verify_model_for_browser(
                        stack, n, request, observed, roles, tracking, dataset, held_out
                    )
                    stack.report.pop("active_scenario", None)
                if n not in completed and publication.is_file():
                    stack.report["active_scenario"] = 39 if n == 1 else 51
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
                    stack.report.pop("active_scenario", None)
            if training_evidence is not None:
                training_evidence.snapshot()
            if time.monotonic() >= next_sample:
                sample_resources(stack)
                next_sample = time.monotonic() + 20
            time.sleep(0.5)
    finally:
        if hold_deadline is not None:
            try:
                restore_supervisor(stack)
                stack.report["supervisor_restoration"] = "PASS"
            except (Failure, OSError, KeyboardInterrupt) as error:
                stack.report["supervisor_restoration"] = failure_code(error)
        try:
            stop_browser(process)
        except (OSError, subprocess.TimeoutExpired, KeyboardInterrupt) as error:
            stack.report.setdefault("diagnostic_errors", []).append(failure_code(error))
        collect_browser_evidence(stack, evidence, raw)
        stack.report["browser_exit_code"] = process.returncode
        if process.returncode:
            diagnose_failed_dataset_build(stack.report, roles["producer"])
            diagnose_failed_training(stack.report, roles["producer"])
            if training_evidence is not None and training_evidence.job is not None:
                try:
                    training_evidence.model()
                    training_evidence.diagnostics()
                except (
                    Failure,
                    OSError,
                    ValueError,
                    TypeError,
                    KeyError,
                    KeyboardInterrupt,
                ) as error:
                    stack.report.setdefault("diagnostic_errors", []).append(failure_code(error))
    require(process.returncode == 0, "C3_BROWSER_FAILED")
    stack.report["active_scenario"] = 68
    require(
        stack.report.get("browser_counts")
        == {"expected": 1, "unexpected": 0, "flaky": 0, "skipped": 0},
        "MANDATORY_BROWSER_CASE_NOT_PASSED",
    )
    require(
        restored
        and completed == {1, 2}
        and "browser-complete" in stack.report["browser"]["evidence"],
        "INCOMPLETE_LIFECYCLE_EVIDENCE",
    )
    stack.report.pop("active_scenario", None)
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


ARTIFACT_STORE_PROBE = """\
import json
import os
import sys

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

client = boto3.client(
    "s3", endpoint_url=os.environ["MLFLOW_S3_ENDPOINT_URL"],
    config=Config(connect_timeout=5, read_timeout=5, retries={"total_max_attempts": 1}),
)
body = b"synthetic" * (256 * 1024 // 9)
request = {"Bucket": "ml-artifacts", "Key": sys.argv[1]}
try:
    written = client.put_object(**request, Body=body)
    found = client.get_object(**request)["Body"]
    with found:
        verified = found.read(len(body) + 1) == body
    result = {"status": written["ResponseMetadata"]["HTTPStatusCode"],
              "verified": verified, "bytes": len(body)}
except ClientError as error:
    code = error.response.get("Error", {}).get("Code")
    result = {
        "status": error.response.get("ResponseMetadata", {}).get("HTTPStatusCode"),
        "error_code": code if code == "XMinioStorageFull" else "OTHER_S3_ERROR",
        "verified": False,
    }
print(json.dumps(result))
"""


def artifact_storage_probe(stack: Stack, sample: str) -> dict[str, Any]:
    # Measure the actual artifact mount, not the host's workspace filesystem.
    result = stack.command("ARTIFACT_VOLUME_CAPACITY", "exec", "-T", "minio", "df", "-Pk", "/data")
    fields = result.splitlines()[-1].split()
    disk = {"capacity_bytes": int(fields[1]) * 1024, "available_bytes": int(fields[3]) * 1024}
    key = f"hf01-capacity-probe/{stack.project}/{sample}"
    response = stack.command(
        "ARTIFACT_STORE_PROBE",
        "exec",
        "-T",
        "mlflow",
        "python",
        "-c",
        ARTIFACT_STORE_PROBE,
        key,
        seconds=20,
    )
    return {**disk, "s3": json.loads(response)}


def ensure_artifact_storage(stack: Stack, tracking: str) -> None:
    evidence = {"before": artifact_storage_probe(stack, "before")}
    stack.report["artifact_storage"] = evidence
    if evidence["before"]["s3"]["verified"]:
        return
    require(
        evidence["before"]["s3"].get("error_code") == "XMinioStorageFull",
        "C3_ARTIFACT_STORE_PROBE_FAILED",
    )
    # Separate synthetic object. The probe never overwrites a model artifact or replays a mutation.
    with httpx.Client(base_url=tracking, timeout=8, trust_env=False) as client:
        response = client.put(
            f"/api/2.0/mlflow-artifacts/artifacts/hf01-capacity-probe/{stack.project}/proxy",
            content=b"a" * (256 * 1024),
            headers={"Content-Type": "application/octet-stream"},
        )
        evidence["proxy_status_before"] = response.status_code
    require(
        stack.env.get("C3_RECLAIM_DISPOSABLE_BUILD_CACHE") == "1"
        and stack.env.get("GITHUB_ACTIONS") == "true"
        and stack.env.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and not (stack.env.get("DOCKER_HOST") or stack.env.get("DOCKER_CONTEXT")),
        "C3_ARTIFACT_STORAGE_EXHAUSTED",
    )
    # The hosted job owns this daemon and its build cache. Do not remove its loaded images,
    # containers, volumes, networks, or any data from the artifact store.
    stack.run(
        "C3_HOSTED_BUILD_CACHE_RECLAIM",
        ["docker", "--host", "unix:///var/run/docker.sock", "builder", "prune", "--all", "--force"],
        seconds=120,
    )
    evidence["after"] = artifact_storage_probe(stack, "after")
    require(evidence["after"]["s3"]["verified"], "C3_ARTIFACT_STORAGE_EXHAUSTED")


def export_runtime_contracts(stack: Stack, *, verified: bool) -> dict[str, Any]:
    arguments = []
    if verified:
        run_id = os.getenv("GITHUB_RUN_ID", "")
        require(
            os.getenv("GITHUB_ACTIONS") == "true" and re.fullmatch(r"[1-9][0-9]{0,19}", run_id),
            "C3_CONTRACTS_REQUIRE_CI",
        )
        revision = stack.report["source_revision"]
        services = {}
        for role, service, prefix in (
            ("management", "management", "mgmt"),
            ("prediction", "gateway", "gateway"),
        ):
            built = stack.run(
                "C3_EXPECTED_BACKEND_IMAGE",
                ["docker", "image", "inspect", "--format", "{{.Id}}", f"{stack.project}-{service}"],
                seconds=10,
            ).strip()
            running = stack.report["runtime_image_ids"][service]
            require(built == running, "C3_CONTRACT_BACKEND_IMAGE_MISMATCH")
            services[role] = {
                "endpoint": f"http://127.0.0.1:19081/{prefix}",
                "source_revision": revision,
                "built_image_identity": built,
                "image_identity": running,
                "image_identity_type": "local_docker_image_id",
                "evidence_source": "ci-single-checkout-docker-compose-build",
            }
        (stack.work / "contracts" / "provenance.json").write_text(
            json.dumps(
                {
                    "provenance_version": 1,
                    "evidence_type": "ci-compose-build",
                    "checked_out_revision": revision,
                    "ci_run_id": run_id,
                    "services": services,
                }
            )
        )
        arguments = [
            "-e",
            "GITHUB_ACTIONS=true",
            "-e",
            f"GITHUB_RUN_ID={run_id}",
        ]
    command = []
    if verified:
        command = [
            "python",
            "-m",
            "scripts.export_prefixed_compose_contracts",
            "--output-dir",
            "/app/contracts-out/bundle",
            "--bridge-port",
            "19081",
            "--provenance-file",
            "/app/contracts-out/provenance.json",
            "--require-verified-provenance",
        ]
    stack.command(
        "C3_CONTRACT_EXPORT",
        "run",
        "--build",
        "--rm",
        "--no-deps",
        *arguments,
        "contract-export",
        *command,
        seconds=600,
    )
    return verify_bundle(stack.work / "contracts/bundle", require_verified_provenance=verified)


def exercise(
    stack: Stack, port: int, tracking_port: int, *, verified_contracts: bool = False
) -> None:
    origin = f"http://127.0.0.1:{port}"
    tracking = f"http://127.0.0.1:{tracking_port}"
    stack.report["active_scenario"] = 5
    stack.startup()
    stack.command(
        "C3_RAW_SNAPSHOT_MOUNT_READ_ONLY",
        "exec",
        "-T",
        "dataset-build-worker",
        "python",
        "-c",
        "import os; assert os.statvfs('/app/var/raw-snapshots').f_flag & os.ST_RDONLY",
    )
    stack.report["dataset_builder_raw_snapshots_read_only"] = True
    stack.report["backend_ready"] = True
    stack.report["active_scenario"] = 6
    bundle = export_runtime_contracts(stack, verified=verified_contracts)
    require(bundle["deployment_profile"] == "compose-frontend-dev", "C3_CONTRACT_PROFILE")
    stack.report["contracts"] = {
        "profile": bundle["deployment_profile"],
        "provenance": bundle["provenance_status"],
        "source_revision": bundle["source_revision"],
        "sha256": {key: safe(value["sha256"], SHA) for key, value in bundle["contracts"].items()},
    }
    stack.report["active_scenario"] = 7
    stack.command("C3_FRONTEND", "up", "--build", "-d", "frontend", seconds=480)
    cid = safe(stack.command("C3_FRONTEND_ID", "ps", "-q", "frontend").strip())
    image, read_only, running = stack.run(
        "C3_FRONTEND_IMAGE",
        [
            "docker",
            "inspect",
            "--format",
            "{{.Image}} {{.HostConfig.ReadonlyRootfs}} {{.State.Running}}",
            cid,
        ],
        seconds=10,
    ).split()
    require(read_only == "true", "WEB_ROOT_NOT_READ_ONLY")
    require(running == "true", "WEB_CONTAINER_NOT_RUNNING")
    stack.report["frontend_ready"] = True
    stack.report["runtime_image_ids"]["frontend"] = safe(image, re.compile(r"sha256:[a-f0-9]{64}"))
    ensure_artifact_storage(stack, tracking)
    stack.report["active_scenario"] = 8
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
        catalog_path = WEB + "/catalog/connections"
        management_contract = read_capped(
            stack.work / "contracts/bundle/management.openapi.json", 2_000_000
        )
        stack.report["contracts"]["ingestion_enabled"] = (
            WEB + "/ingestion/jobs" in management_contract["paths"]
        )
        require(stack.report["contracts"]["ingestion_enabled"], "C3_INGESTION_CONTRACT_MISSING")
        catalog_enabled = stack.report["empty_catalog"]
        require(
            (catalog_path in management_contract["paths"]) == catalog_enabled,
            "C3_CATALOG_CONTRACT_PROFILE",
        )
        catalog_http = local.get("/mgmt" + catalog_path).status_code
        require(catalog_http == (401 if catalog_enabled else 404), "C3_CATALOG_ROUTE_PROFILE")
        stack.report["catalog_route_http_without_auth"] = catalog_http
        stack.report["same_origin_routing"] = "PASS"
        stack.report["active_scenario"] = 11
        manager = client(clients, origin + "/mgmt")
        accounts, roles, reviewer_token = prepare_roles(stack, manager, clients, origin)
        policy = json.loads(stack.env["ML_EBM_QUALITY_POLICY_JSON"])
        stack.report["active_scenario"] = 15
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
        stack.report.pop("active_scenario", None)
        observed = run_browser(stack, settings, roles, origin, tracking, reviewer_token)
        stack.report["active_scenario"] = 50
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
    """Project completed checkpoints and the one actual stop gate into the C3 matrix."""
    result = {f"C3-V{number:02}": {"status": "NOT_RUN"} for number in range(1, 71)}

    def passed(number: int, evidence: str) -> None:
        result[f"C3-V{number:02}"] = {"status": "PASS", "evidence": evidence}

    for key, (number, evidence) in {
        "baseline_verified": (1, "git ancestry"),
        "preflight_verified": (2, "Docker, Compose, Python and Chromium checks"),
        "owned_project": (3, "owned project and private runtime"),
        "compose": (4, "effective Compose model"),
        "backend_ready": (5, "dependencies, worker checks, compute runtime and validated images"),
        "contracts": (6, "real prefixed export and offline bundle integrity"),
        "frontend_ready": (7, "read-only Nginx container"),
        "same_origin_routing": (8, "independent proxy service and 404 readback"),
        "dataset_artifact": (26, "independent receipt, artifact shape and splits"),
        "operator_publication": (39, "verified binding's operator publication"),
        "deployment_readback": (50, "exact assignments, immutable history and creation events"),
        "retirement_readback": (55, "both historical generations retired and released"),
    }.items():
        if report.get(key):
            passed(number, evidence)

    evidence = report.get("browser", {}).get("evidence", {})
    browser_proofs = (
        "login-producer",
        "login-reviewer",
        "login-deployer",
        "login-predictor",
        "sources",
        "ingestion-fdc",
        "snapshot-fdc",
        "ingestion-wafer",
        "snapshot-wafer",
        "snapshot-handoff",
        "builder",
        "build-inputs",
        "build",
        "build-complete",
        "dataset",
        "dataset-handoff",
        "recipe-1",
        "training-1",
        "trained-1",
        "training-record-1",
        "binding-handoff-1",
        "binding-lineage-1",
        "evaluation-1",
        "policy-1",
        "approval-admitted-1",
        "approval-history-1",
        "governance-1",
        "rollout-review-1",
        "deployment-1",
        "active-1",
        "route-1",
        "gateway-1",
        "portal-contract-1",
        "prediction-http-1",
        "prediction-1",
        "secondary-binding",
        "deployment-2",
        "gateway-2",
        "prediction-2",
        "deployment-3",
        "gateway-3",
        "prediction-3",
        "logout",
    )
    for stage in browser_proofs:
        if stage in evidence:
            passed(BROWSER_SCENARIOS[stage], f"completed browser checkpoint {stage}")
    if "browser-complete" in evidence and "stop-observation" in evidence:
        passed(66, "same job after explicit Stop/Resume and exact browser write sequence")
    primary = report.get("independent_models", {}).get("1", {})
    if primary.get("tracking", {}).get("verified_bundle_digest"):
        passed(32, "read-only MLflow version and artifact verification")
    if primary.get("operator_contract"):
        passed(40, "independent contract readback")
    probes = report.get("negative_http", {})
    for number, required, ui_stage in (
        (59, {"predictor_dataset"}, None),
        (60, {"foreign_model", "foreign_endpoint", "foreign_prediction"}, "foreign-catalog"),
        (61, {"producer_approval", "reviewer_deployment"}, None),
        (62, {"missing_snapshot", "mismatched_snapshot_manifest"}, "invalid-snapshot"),
        (63, {"invalid_tensor", "invalid_pad_order"}, "invalid-prediction-ui"),
        (64, {"oversized_prediction"}, None),
    ):
        if required <= probes.keys() and (ui_stage is None or ui_stage in evidence):
            passed(number, "completed real HTTP probes and applicable browser checks")
    if report.get("deployment_readback") and "browser-complete" in evidence:
        passed(68, "allowlisted complete lifecycle evidence")
    if report.get("cleanup") == "PASS":
        result["C3-V69"]["evidence"] = (
            "exact-project cleanup passed; repeat-run evidence is separate"
        )
    if report.get("cleanup") == "FAIL":
        result["C3-V69"] = {"status": "FAIL", "evidence": report["cleanup_error"]}
    failure = report.get("failure")
    if failure and failure.get("scenario") is not None:
        result[f"C3-V{failure['scenario']:02}"] = {
            "status": failure["status"],
            "evidence": failure["code"],
        }
    # C1, C2, profile selection, documentation and repeatability are independent evidence.
    return result


def failure_code(error: BaseException) -> str:
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return "OWNED_RUNTIME_STORAGE_EXHAUSTED"
    code = str(error) if isinstance(error, Failure) else type(error).__name__
    return code if re.fullmatch(r"[-_A-Za-z0-9]{1,128}", code) else "UNCLASSIFIED"


def record_failure(report: dict[str, Any], phase: str, error: BaseException) -> None:
    code = failure_code(error)
    result = "BLOCKED" if phase == "preflight" or code.endswith("_STORAGE_EXHAUSTED") else "FAIL"
    scenario = report.get("active_scenario")
    if scenario is None:
        scenario = BROWSER_SCENARIOS.get(report.get("browser", {}).get("stage"))
        if scenario is None and "browser_exit_code" in report:
            scenario = 11
    report["status"] = result
    report["failure"] = {
        "phase": phase,
        "status": result,
        "scenario": scenario,
        "code": code,
    }


def diagnose_runtime(stack: Stack) -> None:
    """Inspect only the owned project, retaining a few known fields and no service logs."""
    diagnostics = stack.report.setdefault("diagnostics", {})
    errors = stack.report.setdefault("diagnostic_errors", [])
    try:
        rows = stack.command("FAILED_SERVICE_STATUS", "ps", "-a", "--format", "json", seconds=10)
        diagnostics["services"] = service_states(rows)
    except (
        Failure,
        OSError,
        StartupError,
        TypeError,
        ValueError,
        KeyError,
        KeyboardInterrupt,
    ) as error:
        errors.append("services:" + failure_code(error))
    try:
        rows = stack.command("FAILED_CONTAINER_IDS", "ps", "-aq", seconds=8).splitlines()
        if rows:
            ids = [safe(row, re.compile(r"[a-f0-9]{12,64}")) for row in rows]
            containers = stack.run(
                "FAILED_CONTAINER_OOM",
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}",
                    *ids,
                ],
                seconds=10,
            )
            prefix = "/" + stack.project + "-"
            diagnostics["containers"] = {
                safe(name.removeprefix(prefix)): {
                    "state": safe(state),
                    "exit_code": int(exit_code),
                    "oom_killed": oom == "true",
                }
                for name, state, exit_code, oom in (
                    line.split("|") for line in containers.splitlines()
                )
                if name.startswith(prefix)
            }
    except (Failure, OSError, ValueError, KeyboardInterrupt) as error:
        errors.append("oom:" + failure_code(error))
    try:
        logs = stack.command(
            "FAILED_SERVICE_LOG_CHECK", "logs", "--no-color", "--tail", "30", seconds=15
        )
        diagnostics["storage_exhausted"] = "no space left on device" in logs.lower()
    except (Failure, OSError, ValueError, KeyboardInterrupt) as error:
        errors.append("storage:" + failure_code(error))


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
    parser.add_argument(
        "--mlflow-port",
        type=int,
        choices=(BUNDLED_MLFLOW_PORT,),
        default=BUNDLED_MLFLOW_PORT,
        help="Reserved loopback port allowed by the bundled tracker",
    )
    parser.add_argument(
        "--empty-catalog",
        action="store_true",
        help="Include the Reference Catalog overlay with zero connections and grants",
    )
    parser.add_argument(
        "--check-config",
        action="store_true",
        help="Validate effective configuration and exit without starting services",
    )
    parser.add_argument(
        "--observe-training",
        action="store_true",
        help="Capture bounded training ownership evidence for the disposable C3 job",
    )
    parser.add_argument(
        "--require-verified-contracts",
        action="store_true",
        help="Bind the prefixed runtime export to inspected images in GitHub Actions",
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
        "observe_training": args.observe_training,
        "project": project,
        "started_at": datetime.now(UTC).isoformat(),
        "status": "NOT_RUN",
    }
    work = None
    stack = None
    phase = "preflight"
    with report_path.open("x", encoding="utf-8") as output:
        try:
            report["active_scenario"] = 1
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
            report["active_scenario"] = 2
            if not args.check_config:
                require(
                    not subprocess.check_output(
                        ["git", "status", "--porcelain"], cwd=ROOT, timeout=10
                    ),
                    "QUALIFICATION_REQUIRES_CLEAN_CHECKOUT",
                )
                check_ports([args.port, args.mlflow_port])
            report["active_scenario"] = 3
            work = Path(tempfile.mkdtemp(prefix=f".{project}-", dir=report_path.parent))
            report["owned_project"] = True
            stack = Stack(work, project, [18010, 18011, args.mlflow_port], report)
            report["active_scenario"] = 4
            if args.observe_training:
                stack.env["ML_LOG_LEVEL"] = "DEBUG"
            configure(stack, args.port, args.mlflow_port, empty_catalog=args.empty_catalog)
            if not args.check_config:
                report["active_scenario"] = 2
                environment(stack)
                report["preflight_verified"] = True
                phase = "runtime"
                exercise(
                    stack,
                    args.port,
                    args.mlflow_port,
                    verified_contracts=args.require_verified_contracts,
                )
                report["status"] = "PASS"
        except (Exception, KeyboardInterrupt) as error:
            record_failure(report, phase, error)
            if stack and stack.started:
                diagnose_runtime(stack)
        finally:
            try:
                if stack:
                    stack.cleanup()
                elif work:
                    shutil.rmtree(work)
                report["cleanup"] = "PASS" if stack and stack.started else "NOT_NEEDED"
            except (Failure, OSError, KeyboardInterrupt) as error:
                report.update(status="FAIL", cleanup="FAIL", cleanup_error=failure_code(error))
                # Retain the owned project and paths for exact cleanup.
                if stack is not None:
                    report["cleanup_project"] = project
                    report["cleanup_compose_arguments"] = stack.compose
            report.pop("active_scenario", None)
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
