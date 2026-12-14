"""C2 public HTTP lifecycle and read-only verification of published evidence."""

import asyncio
import hashlib
import json
import math
import re
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from bootstrap.ebm_e2e import wait_run_finished
from src.api.ebm_schemas import EBMPredictionRequest
from src.api.prediction_docs import GatewayPredictionResult
from src.domain.datasets.ebm import EBM_DATASET_SCHEMA, EBM_FEATURE_SHAPE
from src.domain.datasets.ebm_native import EBM_NATIVE_BUILDER_VERSION, EBM_NATIVE_INPUT_SCHEMA
from src.domain.ingestion.models import SourceDefinition
from src.domain.ml import canonical_json, digest
from src.infrastructure.datasets.ebm_snapshots import EBMFileDatasetSource
from src.infrastructure.serving.materializer import BundleMaterializer, verify_bundle
from tests.ml.dataset_builder.conftest import jsonl, raw_records

WEB = "/api/v1"
SHA = re.compile(r"[0-9a-f]{64}")
ID = re.compile(r"[a-zA-Z0-9_.:-]{1,128}")
PATH = re.compile(r"/api/v1(?:/[a-zA-Z0-9_.:-]+)+")
RECIPE = {"id": "ebm_poc_replay_v1", "version": "1.0.0"}
BUILDER = {"id": "ebm-dataset-builder", "version": "1.0.0"}
NATIVE_BUILDER = {"id": "ebm-dataset-builder", "version": EBM_NATIVE_BUILDER_VERSION}
INPUT_SCHEMA = "ebm-spectrogram-input-v1"
NATIVE_INPUT_SCHEMA = EBM_NATIVE_INPUT_SCHEMA
SPLIT_SEED = 17
REVIEW = {
    "display_name": "Synthetic EBM acceptance",
    "purpose": "Exercise the published EBM prediction contract.",
    "applicable_conditions": "Synthetic engineering inputs only.",
    "usage_notes": "Uncalibrated outputs.",
    "support_info": "EBM engineering acceptance.",
}
GRANTS = {
    "producer": {
        "ml.ingest",
        "ml.dataset.manage",
        "ml.dataset.read",
        "ml.train",
        "ml.model.read",
    },
    "reviewer": {"ml.model.read", "ml.model.approve"},
    "deployer": {"ml.deploy", "ml.deployment.read"},
    "predictor": {"ml.predict"},
}
SOURCE_MANAGER_GRANTS = {"ml.catalog.read", "ml.source.manage"}


class Failure(RuntimeError):
    """The message is a fixed diagnostic; it never incorporates a response body."""


def require(condition: object, reason: str) -> None:
    if not condition:
        raise Failure(reason)


def safe(value: str, pattern: re.Pattern[str] = ID) -> str:
    require(isinstance(value, str) and pattern.fullmatch(value), "INVALID_PUBLIC_IDENTITY")
    return value


def fields(value: dict[str, Any], names: tuple[str, ...]) -> dict[str, Any]:
    return {name: value[name] for name in names}


def match(value: dict[str, Any], expected: dict[str, Any], reason: str) -> None:
    require(all(key in value and value[key] == val for key, val in expected.items()), reason)


def advertised(value: str, expected: str) -> str:
    require(value == expected, "UNEXPECTED_ADVERTISED_LINK")
    return expected


def url_request(
    client: httpx.Client, method: str, path: str, status: int, **kwargs: Any
) -> httpx.Response:
    validate_path(path)
    response = client.request(method, path, **kwargs)
    require(response.status_code == status, f"HTTP_{response.status_code}_EXPECTED_{status}")
    return response


def validate_path(path: str) -> None:
    require(
        PATH.fullmatch(path) and not {".", ".."}.intersection(path.split("/")),
        "UNSAFE_PUBLIC_PATH",
    )


def public(client: httpx.Client, method: str, path: str, status: int = 200, **kwargs: Any) -> Any:
    return url_request(client, method, path, status, **kwargs).json()


def object_json(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise Failure("EXPECTED_JSON_OBJECT")
    return value


def login(client: httpx.Client, tenant: str, user: str, password: str) -> str:
    body = public(
        client,
        "POST",
        WEB + "/identity/login",
        json={"tenant_id": tenant, "username": user, "password": password},
    )
    token = body["access_token"]
    if not isinstance(token, str) or not 0 < len(token) <= 16384:
        raise Failure("INVALID_ACCESS_TOKEN")
    return token


@contextmanager
def scenario(report: dict[str, Any], name: str) -> Iterator[dict[str, Any]]:
    outcome = report["scenarios"].setdefault(name, {})
    outcome["status"] = "RUNNING"
    started = time.monotonic()
    try:
        yield outcome
    except BaseException:
        outcome["status"] = "FAIL"
        raise
    else:
        outcome["status"] = "PASS"
    finally:
        outcome["elapsed_seconds"] = round(
            outcome.get("elapsed_seconds", 0) + time.monotonic() - started,
            3,
        )


def wait_state(
    client: httpx.Client,
    path: str,
    target: str,
    pending: set[str],
    outcome: dict[str, Any],
    *,
    seconds: float,
) -> dict[str, Any]:
    deadline = time.monotonic() + seconds
    while (remaining := deadline - time.monotonic()) > 0:
        value = object_json(public(client, "GET", path, timeout=min(10.0, remaining)))
        state = value["state"]
        outcome["last_observed_state"] = safe(state)
        if state == target:
            return value
        require(state in pending, "UNEXPECTED_OR_TERMINAL_STATE")
        time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))
    raise Failure("PUBLIC_STATE_DEADLINE")


def wait_ready(client: httpx.Client, path: str, *, readiness_json: bool = True) -> None:
    deadline = time.monotonic() + 60.0
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            response = client.get(path, timeout=min(5.0, remaining))
            if response.status_code == 200 and (
                not readiness_json or object_json(response.json()).get("ready") is True
            ):
                return
        except (httpx.TransportError, ValueError, Failure):
            pass
        time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))
    raise Failure("HTTP_READINESS_DEADLINE")


def fixture_sources(
    inbox: Path, tenant: str, actor: str
) -> list[tuple[str, SourceDefinition, str]]:
    """Use the known-good engineering EBM inputs without the internal publication fixture."""
    fdc, wafer = raw_records(lot_count=10)
    for trace in fdc:
        amplitude = 1 + int(str(trace["lot_id"]).rsplit("-", 1)[1]) / 5
        for point in trace["observations"]:
            point["value"] *= amplitude
    for target in wafer:
        target["cdf_target"] = float(target["cdf_target"]) / 2
    definitions = []
    for role, records in (("fdc", fdc), ("wafer", wafer)):
        payload = jsonl(records)
        checksum = hashlib.sha256(payload).hexdigest()
        source = SourceDefinition(
            f"c2-{role}",
            "v1",
            tenant,
            "file",
            "1",
            canonical_json(
                {
                    "root_key": "inbox",
                    "relative_path": f"{role}.jsonl",
                    "expected_sha256": checksum,
                }
            ),
            allowed_actor_ids=(actor,),
        )
        with (inbox / f"{role}.jsonl").open("xb") as stream:
            stream.write(payload)
        with (inbox / f"{role}.json").open("x", encoding="utf-8") as stream:
            stream.write(canonical_json(source.to_dict()))
        definitions.append((role, source, checksum))
    return definitions


def replay(
    client: httpx.Client,
    route: str,
    body: dict[str, Any],
    key: str,
    changed: dict[str, Any],
    report: dict[str, Any],
) -> dict[str, Any]:
    headers = {"Idempotency-Key": key}
    initial = object_json(public(client, "POST", route, 202, json=body, headers=headers))
    job_id = safe(initial["job_id"])
    again = public(client, "POST", route, 202, json=body, headers=headers)
    match(again, {"job_id": job_id}, "IDEMPOTENCY_REPLAY_CHANGED_JOB")
    url_request(client, "POST", route, 409, json=changed, headers=headers)
    report.setdefault("idempotency", []).append({"operation": key, "job_id": job_id})
    return initial


def single_mutation(
    client: httpx.Client,
    route: str,
    status: int,
    body: dict[str, Any],
    history: str,
    report: dict[str, Any],
    identity: str,
) -> dict[str, Any]:
    """A lost/nondefinitive response gets a readback and is never resent."""
    validate_path(route)
    try:
        response = client.post(route, json=body)
    except httpx.TransportError:
        response = None
    if response is None or response.status_code >= 500:
        try:
            observed = public(client, "GET", history)
            report["ambiguous_mutation"] = {
                "observed_ids": [
                    safe(item[identity]) for item in observed["items"] if identity in item
                ],
                "readback": "completed",
            }
        except (Failure, httpx.HTTPError, ValueError, TypeError, KeyError):
            report["ambiguous_mutation"] = {"readback": "unavailable"}
        raise Failure("AMBIGUOUS_MUTATION_NO_RETRY")
    require(response.status_code == status, f"HTTP_{response.status_code}_EXPECTED_{status}")
    return object_json(response.json())


def one(value: dict[str, Any], **identity: Any) -> dict[str, Any]:
    matches = [
        item for item in value["items"] if all(item.get(k) == v for k, v in identity.items())
    ]
    require(len(matches) == 1, "PUBLIC_DISCOVERY_IDENTITY")
    return object_json(matches[0])


@dataclass(frozen=True)
class EnrolledSource:
    """Authoritative source identity returned by Management API registration."""

    source_id: str
    version: str
    adapter_type: str
    configuration_digest: str


def native_provider_sources(
    source_manager: httpx.Client,
    tenant: str,
    producer_actor_id: str,
    specs: list[dict[str, str]],
    report: dict[str, Any],
) -> list[tuple[str, EnrolledSource, str | None]]:
    """Register approved Oracle FDC and S3 Wafer sources via the public Management HTTP API.

    Refuses any File Batch substitution so native cross-provider lineage cannot
    silently degrade to local file inputs.

    :param source_manager: Authenticated Source Manager HTTP client.
    :param tenant: Tenant identifier.
    :param producer_actor_id: Provisioned producer ``user_id`` authorized to ingest.
    :param specs: Two entries for ``fdc`` (``oracle-sql``) and ``wafer`` (``s3-object``),
        each with ``role``, ``adapter_type``, ``connection_ref``, ``template_ref``,
        and optional ``expected_sha256``.
    :param report: Mutable qualification report dictionary.
    :return: List of ``(role, SourceDefinition, expected_content_sha256_or_none)``.
    """
    require(len(specs) == 2, "NATIVE_PROVIDER_PAIR_REQUIRED")
    roles_seen = {item.get("role") for item in specs}
    adapters_seen = {item.get("adapter_type") for item in specs}
    require(roles_seen == {"fdc", "wafer"}, "NATIVE_PROVIDER_ROLES_REQUIRED")
    require(adapters_seen == {"oracle-sql", "s3-object"}, "FILE_BATCH_SUBSTITUTION_FORBIDDEN")

    definitions: list[tuple[str, EnrolledSource, str | None]] = []
    enrolled_records: list[dict[str, Any]] = []
    for item in specs:
        role = safe(item["role"])
        adapter_type = item["adapter_type"]
        require(adapter_type in {"oracle-sql", "s3-object"}, "FILE_BATCH_SUBSTITUTION_FORBIDDEN")
        connection_ref = safe(item["connection_ref"])
        template_ref = safe(item["template_ref"])
        expected_sha = item.get("expected_sha256")
        if expected_sha is not None:
            safe(expected_sha, SHA)

        # Verify approved template and pin its exact immutable template digest.
        templates = public(
            source_manager,
            "GET",
            WEB + "/ingestion/templates",
            params={"adapter_type": adapter_type, "connection_ref": connection_ref},
        )
        require(isinstance(templates, list), "EXPECTED_TEMPLATE_LIST")
        matched = [
            t for t in templates if isinstance(t, dict) and t.get("template_ref") == template_ref
        ]
        require(len(matched) == 1, "APPROVED_TEMPLATE_MISSING")
        template_digest = safe(matched[0]["template_digest"], SHA)

        source_id = f"c2-native-{role}"
        registered = public(
            source_manager,
            "POST",
            WEB + "/ingestion/sources",
            201,
            json={
                "source_id": source_id,
                "version": "v1",
                "adapter_type": adapter_type,
                "connection_ref": connection_ref,
                "template_ref": template_ref,
                "expected_template_digest": template_digest,
                "allowed_actor_ids": [producer_actor_id],
            },
        )
        readback = public(
            source_manager,
            "GET",
            f"{WEB}/ingestion/sources/{source_id}/versions/v1",
        )
        cfg_digest = safe(registered["configuration_digest"], SHA)
        match(
            readback,
            {
                "source_id": source_id,
                "version": "v1",
                "adapter_type": adapter_type,
                "configuration_digest": cfg_digest,
            },
            "NATIVE_SOURCE_READBACK_MISMATCH",
        )
        definition = EnrolledSource(
            source_id=source_id,
            version="v1",
            adapter_type=adapter_type,
            configuration_digest=cfg_digest,
        )
        definitions.append((role, definition, expected_sha))
        enrolled_records.append(
            {
                "role": role,
                "adapter_type": adapter_type,
                "source_id": source_id,
                "source_version": "v1",
                "connection_ref": connection_ref,
                "template_ref": template_ref,
                "template_digest": template_digest,
                "configuration_digest": registered["configuration_digest"],
            }
        )
    report["native_provider_sources"] = enrolled_records
    return definitions


def ingest(
    producer: httpx.Client,
    definitions: list[tuple[str, SourceDefinition | EnrolledSource, str | None]],
    verify: Callable[[str, str], dict[str, Any]],
    report: dict[str, Any],
) -> list[dict[str, Any]]:
    jobs = WEB + "/ingestion/jobs"
    with scenario(report, "S02"):
        available = public(producer, "GET", WEB + "/ingestion/available-sources")
        for _, definition, _ in definitions:
            one(
                available,
                source_id=definition.source_id,
                version="v1",
                adapter_type=definition.adapter_type,
            )
    snapshots = []
    with scenario(report, "S03") as observed:
        for role, definition, checksum in definitions:
            body = {"source_id": definition.source_id, "source_version": "v1"}
            admitted = replay(
                producer,
                jobs,
                body,
                f"ingest-{role}",
                {**body, "max_records": 1},
                report,
            )
            job_id = safe(admitted["job_id"])
            observed["last_job_id"] = job_id
            status = advertised(admitted["status_url"], f"{jobs}/{job_id}")
            final = wait_state(
                producer,
                status,
                "PUBLISHED",
                {
                    "QUEUED",
                    "ACQUIRING",
                    "VALIDATING",
                    "PUBLISHING",
                    "RETRY_WAIT",
                    "NEEDS_RECONCILIATION",
                },
                observed,
                seconds=60,
            )
            require(final["attempt_count"] >= 1 and safe(final["attempt_id"]), "INGESTION_ATTEMPT")
            snapshot_id = safe(final["snapshot_id"])
            result = public(producer, "GET", advertised(admitted["result_url"], status + "/result"))
            expected_lineage: dict[str, Any] = {
                "snapshot_id": snapshot_id,
                "job_id": job_id,
                **body,
                "source_configuration_digest": definition.configuration_digest,
            }
            if checksum is not None:
                expected_lineage["content_digest"] = checksum
            match(result, expected_lineage, "RAW_SOURCE_LINEAGE")
            observed_content = safe(result["content_digest"], SHA)
            if definition.adapter_type == "oracle-sql":
                require(
                    str(result.get("source_revision", "")).startswith("oracle:"),
                    "ORACLE_SOURCE_REVISION_REQUIRED",
                )
            elif definition.adapter_type == "s3-object":
                require(
                    str(result.get("source_revision", "")).startswith("s3:"),
                    "S3_SOURCE_REVISION_REQUIRED",
                )
            snapshot = public(producer, "GET", f"{WEB}/ingestion/snapshots/{snapshot_id}")
            require(snapshot == result, "RAW_SNAPSHOT_DISCOVERY")
            manifest = safe(snapshot["manifest_digest"], SHA)
            match(
                verify(snapshot_id, manifest),
                {
                    "verified": True,
                    "snapshot_id": snapshot_id,
                    "manifest_digest": manifest,
                    "content_digest": observed_content,
                    "job_id": job_id,
                },
                "RAW_SNAPSHOT_FILE_VERIFICATION",
            )
            snapshots.append({"role": role, "adapter_type": definition.adapter_type, **snapshot})
            report["snapshots"] = [
                {
                    **fields(
                        item,
                        (
                            "role",
                            "adapter_type",
                            "snapshot_id",
                            "job_id",
                            "source_id",
                            "source_version",
                            "source_configuration_digest",
                            "manifest_digest",
                            "content_digest",
                        ),
                    ),
                    "source_revision": item.get("source_revision"),
                }
                for item in snapshots
            ]
    return snapshots


def build_dataset(
    producer: httpx.Client,
    snapshots: list[dict[str, Any]],
    runtime: Path,
    tenant: str,
    dataset_id: str,
    report: dict[str, Any],
    *,
    builder_spec: dict[str, str] = BUILDER,
    input_schema: str = "ebm-raw-input-v1",
) -> tuple[dict[str, str], int]:
    route = WEB + "/datasets"
    with scenario(report, "S04") as observed:
        builders = public(producer, "GET", route + "/builders")
        require(
            {
                item["builder_version"]
                for item in builders
                if item["builder_id"] == builder_spec["id"]
            }
            >= {"1.0.0", "2.0.0"},
            "BUILDER_DISCOVERY",
        )
        builder = public(
            producer,
            "GET",
            f"{route}/builders/{builder_spec['id']}/versions/{builder_spec['version']}",
        )
        match(
            builder,
            {
                "builder_id": builder_spec["id"],
                "builder_version": builder_spec["version"],
                "feature_shape": list(EBM_FEATURE_SHAPE),
                "input_schema_version": input_schema,
                "input_roles": ["fdc", "wafer"],
            },
            "BUILDER_VERSION",
        )
        config = {"recipe_id": "recipe-a", "segment_id": 1, "split_seed": SPLIT_SEED, "log1p": True}
        request: dict[str, Any] = {
            "builder_id": builder_spec["id"],
            "builder_version": builder_spec["version"],
            "dataset_id": dataset_id,
            "version": "v1",
            "configuration": config,
            "inputs": [
                fields(value, ("role", "snapshot_id", "manifest_digest")) for value in snapshots
            ],
        }
        bad = [{**request["inputs"][0], "manifest_digest": "0" * 64}, request["inputs"][1]]
        url_request(
            producer,
            "POST",
            route + "/build-jobs",
            409,
            json={**request, "inputs": bad},
            headers={"Idempotency-Key": "bad-build-input"},
        )
        report["scenarios"]["S16"] = {"status": "PASS", "case": "snapshot_manifest_mismatch"}
        admitted = replay(
            producer,
            route + "/build-jobs",
            request,
            "build",
            {**request, "version": "v2"},
            report,
        )
        job_id = safe(admitted["job_id"])
        observed["job_id"] = job_id
        status = advertised(admitted["status_url"], f"{route}/build-jobs/{job_id}")
        final = wait_state(
            producer, status, "SUCCEEDED", {"QUEUED", "RUNNING"}, observed, seconds=150
        )
        match(final, {"job_id": job_id, "dataset_id": dataset_id, "version": "v1"}, "BUILD_JOB")
        require(final["attempt_count"] >= 1, "BUILD_ATTEMPT")
    with scenario(report, "S05"):
        result = public(producer, "GET", advertised(admitted["result_url"], status + "/result"))
        match(result, {"job_id": job_id, "dataset_id": dataset_id, "version": "v1"}, "BUILD_RESULT")
        artifact_path = advertised(result["dataset_url"], f"{route}/{dataset_id}/versions/v1")
        dataset = public(producer, "GET", artifact_path)
        content = safe(result["content_digest"], SHA)
        receipt_digest = safe(result["receipt_digest"], SHA)
        match(
            dataset,
            {
                "dataset_id": dataset_id,
                "version": "v1",
                "content_digest": content,
                "dataset_schema_version": EBM_DATASET_SCHEMA,
                "feature_schema_version": INPUT_SCHEMA,
                "feature_shape": list(EBM_FEATURE_SHAPE),
                "builder": builder_spec,
                "lineage_status": "recorded",
            },
            "DATASET_PUBLICATION",
        )
        lineage = public(producer, "GET", artifact_path + "/lineage")
        match(
            lineage,
            {
                "dataset_id": dataset_id,
                "version": "v1",
                "content_digest": content,
                "status": "complete",
                "receipt_digest": receipt_digest,
            },
            "DATASET_LINEAGE",
        )
        receipt = lineage["receipt"]
        reference = {"id": dataset_id, "version": "v1", "content_digest": content}
        match(
            receipt,
            {
                "builder": builder_spec,
                "dataset": reference,
                "tenant_id": tenant,
                "receipt_version": "ebm-dataset-build-receipt-v1",
            },
            "RECEIPT_LINEAGE",
        )
        match(receipt["configuration"], config, "BUILD_CONFIGURATION")
        require(len(receipt["inputs"]) == len(snapshots), "RECEIPT_INPUT_COUNT")
        inputs = {item["role"]: item for item in receipt["inputs"]}
        for snapshot in snapshots:
            expected = {
                k: v
                for k, v in snapshot.items()
                if k not in {"job_id", "created_at", "adapter_type"}
            }
            match(inputs[snapshot["role"]], expected, "RECEIPT_SNAPSHOT_MISMATCH")

        shape, held_out = verify_dataset_artifacts(runtime, receipt, receipt_digest, content)
        report["dataset"] = {
            **reference,
            "builder": builder_spec,
            "job_id": job_id,
            "receipt_digest": receipt_digest,
            "feature_shape": shape,
            "held_out_samples": held_out,
        }
    return reference, held_out


def verify_dataset_artifacts(
    runtime: Path, receipt: dict[str, Any], receipt_digest: str, content: str
) -> tuple[list[int], int]:
    """Read the persisted receipt and published arrays without modifying worker artifacts."""
    safe(receipt_digest, SHA)
    safe(content, SHA)
    build_root = runtime / "executions" / "dataset-builder"
    receipt_bytes = (build_root / "receipts" / f"{receipt_digest}.json").read_bytes()
    require(
        hashlib.sha256(receipt_bytes).hexdigest() == receipt_digest
        and canonical_json(receipt).encode() == receipt_bytes,
        "RECEIPT_FILE_DIGEST",
    )
    store = build_root / "artifacts"
    verified = EBMFileDatasetSource(store).load(
        {
            "snapshot_ref": str(store / content / "manifest.json"),
            "content_digest": content,
        }
    )
    metadata = verified.metadata
    partitions = [
        {metadata.samples[index].lot_id for index in split}
        for split in (metadata.train, metadata.validation, metadata.test)
    ]
    require(
        verified.spectrograms.shape == (len(metadata.samples), *EBM_FEATURE_SHAPE)
        and all(partitions)
        and sum(map(len, partitions)) == len(set.union(*partitions)),
        "DATASET_SHAPE_OR_SPLIT",
    )
    return list(verified.spectrograms.shape), len(metadata.test)


def train(
    producer: httpx.Client,
    dataset: dict[str, str],
    policy: dict[str, Any],
    report: dict[str, Any],
    *,
    tracking_origin: str,
    bundle_cache: Path,
) -> dict[str, Any]:
    route = WEB + "/training"
    with scenario(report, "S06") as observed:
        recipe = public(
            producer, "GET", f"{route}/recipes/{RECIPE['id']}/versions/{RECIPE['version']}"
        )
        match(
            recipe,
            {
                "recipe": RECIPE,
                "architecture": "ebm_cnn_v1",
                "dataset_schema_version": EBM_DATASET_SCHEMA,
                "resource_profile_id": "cpu-ebm-v1",
                "evaluation_policy": policy["policy_version"],
                "feature_shape": list(EBM_FEATURE_SHAPE),
            },
            "TRAINING_RECIPE",
        )
        profiles = public(producer, "GET", route + "/resource-profiles")
        require(
            any(
                item["resource_profile_id"] == "cpu-ebm-v1"
                and item["device"] == "cpu"
                and RECIPE in item["recipes"]
                for item in profiles
            ),
            "TRAINING_PROFILE",
        )
        spec_input: dict[str, Any] = {
            "recipe": RECIPE,
            "dataset": fields(dataset, ("id", "version")),
            "model": {"architecture": "ebm_cnn_v1", "config": {"channels": [4, 8]}},
            "training": {"epochs": 1, "batch_size": 6, "pair_sample_size": 16},
            "resource_profile_id": "cpu-ebm-v1",
        }
        admitted = replay(
            producer,
            route + "/jobs",
            {"spec": spec_input},
            "train",
            {"spec": {**spec_input, "training": {**spec_input["training"], "seed": 13}}},
            report,
        )
        job = safe(admitted["job_id"])
        observed["job_id"] = job
        status = advertised(admitted["status_url"], f"{route}/jobs/{job}")
    with scenario(report, "S07") as observed:
        observed.update(stage="training", job_id=job)
        final = wait_state(
            producer,
            status,
            "SUCCEEDED",
            {"ACCEPTED", "QUEUED", "RUNNING", "RETRY_WAIT", "NEEDS_RECONCILIATION"},
            observed,
            seconds=360,
        )
        match(final, {"job_id": job}, "TRAINING_JOB")
        attempt_id = safe(final["attempt_id"])
        attempts = public(producer, "GET", status + "/attempts")
        attempt = one({"items": attempts}, attempt_id=attempt_id)
        match(attempt, {"state": "SUCCEEDED"}, "TRAINING_ATTEMPT")
        spec = public(producer, "GET", status + "/spec")
        match(
            spec,
            {
                "job_id": job,
                "dataset": dataset,
                "recipe": RECIPE,
                "resource_profile_id": "cpu-ebm-v1",
                "evaluation_policy": policy["policy_version"],
                "feature_schema_version": INPUT_SCHEMA,
                "output_contract_version": "ebm-neural-output-v1",
            },
            "TRAINING_DATASET_MISMATCH",
        )
        match(spec["training"], spec_input["training"], "RESOLVED_TRAINING_INPUT")
        match(spec["model"]["config"], spec_input["model"]["config"], "RESOLVED_MODEL_CONFIG")
        spec_digest = safe(spec["spec_digest"], SHA)
        metrics = public(producer, "GET", status + "/metrics")
        match(metrics, {"job_id": job, "attempt_id": attempt_id, "status": "recorded"}, "METRICS")
        require(len(metrics["samples"]) == spec["training"]["epochs"], "METRICS_EPOCHS")
        report["training"] = {
            "job_id": job,
            "attempt_id": attempt_id,
            "number": attempt["number"],
            "spec_digest": spec_digest,
            "recipe": RECIPE,
            "resource_profile_id": "cpu-ebm-v1",
        }

        observed["stage"] = "model_binding"
        binding_id = safe(final["model_binding_id"])
        binding_path = f"{WEB}/model_registry/bindings/{binding_id}"
        binding = object_json(public(producer, "GET", binding_path))
        match(binding, {"binding_id": binding_id}, "MODEL_BINDING_ID")
        safe(binding["manifest_digest"], SHA)
        model_lineage = public(producer, "GET", binding_path + "/lineage")
        match(
            model_lineage,
            {
                "binding_id": binding_id,
                "manifest_digest": binding["manifest_digest"],
                "status": "complete",
                "dataset": dataset,
            },
            "MODEL_DATASET_LINEAGE",
        )
        match(
            model_lineage["training"],
            {
                "job_id": job,
                "attempt_id": attempt_id,
                "attempt_number": attempt["number"],
                "spec_digest": spec_digest,
                "recipe_id": RECIPE["id"],
                "recipe_version": RECIPE["version"],
            },
            "MODEL_TRAINING_LINEAGE",
        )
        binding["run_id"] = safe(model_lineage["run_id"], re.compile(r"[a-f0-9]{32}"))
        report["binding"] = {
            "binding_id": binding_id,
            "manifest_digest": binding["manifest_digest"],
            "registered_name": safe(binding["registered_name"]),
            "model_version": safe(binding["model_version"]),
            "run_id": binding["run_id"],
        }
        observed["stage"] = "mlflow_tracking"
        verify_tracking(tracking_origin, binding, spec, metrics, bundle_cache, report, observed)
    return binding


def verify_tracking(
    origin: str,
    binding: dict[str, Any],
    spec: dict[str, Any],
    metrics: dict[str, Any],
    cache: Path,
    report: dict[str, Any],
    observed: dict[str, Any],
) -> None:
    from mlflow import MlflowClient

    run_id = binding["run_id"]
    remote = MlflowClient(tracking_uri=origin, registry_uri=origin)
    run = asyncio.run(wait_run_finished(remote, run_id))
    require(run.info.status == "FINISHED" and run.info.run_id == run_id, "MLFLOW_RUN_NOT_FINISHED")
    match(
        run.data.tags,
        {
            "training_job_id": spec["job_id"],
            "attempt_id": metrics["attempt_id"],
            "spec_digest": spec["spec_digest"],
            "dataset_digest": spec["dataset"]["content_digest"],
            "dataset_version": spec["dataset"]["version"],
            "experiment_history_contract": "v1",
        },
        "MLFLOW_TAG_LINEAGE",
    )
    match(
        run.data.params,
        {
            "recipe.id": RECIPE["id"],
            "model.architecture": "ebm_cnn_v1",
            "training.resource_profile": spec["resource_profile_id"],
            "training.epochs": str(spec["training"]["epochs"]),
        },
        "MLFLOW_RESOLVED_PARAMS",
    )
    expected: dict[str, list[tuple[int, float]]] = {}
    for sample in metrics["samples"]:
        for key, value in sample["values"].items():
            require(math.isfinite(value), "NONFINITE_TRAINING_METRIC")
            expected.setdefault(key, []).append((sample["step"], value))
    require(expected and set(run.data.metrics) == set(expected), "MLFLOW_METRIC_KEYS")
    for key, samples in expected.items():
        points = remote.get_metric_history(run_id, key)
        require(sorted((point.step, point.value) for point in points) == samples, "MLFLOW_METRICS")
    version = remote.get_model_version(binding["registered_name"], binding["model_version"])
    artifact = f"runs:/{run_id}/bundle"
    require(
        version.run_id == run_id
        and str(version.version) == binding["model_version"]
        and version.source in (artifact, run.info.artifact_uri.rstrip("/") + "/bundle"),
        "MLFLOW_REGISTERED_ARTIFACT",
    )
    match(
        version.tags,
        {
            "attempt_id": metrics["attempt_id"],
            "manifest_digest": binding["manifest_digest"],
        },
        "MLFLOW_MODEL_VERSION_TAGS",
    )
    report["tracking"] = {
        "run_id": run_id,
        "status": "FINISHED",
        "parameter_count": len(run.data.params),
        "metric_keys": len(expected),
        "metric_points": sum(map(len, expected.values())),
    }
    observed["stage"] = "model_bundle"
    cache.mkdir()
    directory = BundleMaterializer(cache, origin).materialize(artifact, binding["manifest_digest"])
    manifest = verify_bundle(directory, binding["manifest_digest"])
    match(
        manifest["producer"],
        {
            "job_id": spec["job_id"],
            "attempt_id": metrics["attempt_id"],
        },
        "MODEL_ARTIFACT_PRODUCER",
    )
    match(
        manifest["lineage"],
        {
            "training_spec_digest": spec["spec_digest"],
            "dataset_digest": spec["dataset"]["content_digest"],
        },
        "MODEL_ARTIFACT_LINEAGE",
    )
    report["tracking"]["verified_bundle_digest"] = binding["manifest_digest"]


def governance(
    producer: httpx.Client,
    reviewer: httpx.Client,
    deployer: httpx.Client,
    binding: dict[str, Any],
    dataset: dict[str, str],
    held_out_samples: int,
    policy: dict[str, Any],
    reviewer_id: str,
    tenant: str,
    endpoint: str,
    report: dict[str, Any],
) -> dict[str, Any]:
    route = f"{WEB}/model_registry/bindings/{binding['binding_id']}"
    with scenario(report, "S08"):
        evaluation = one(
            public(reviewer, "GET", route + "/evaluation-results"), decision="APPROVED_BY_POLICY"
        )
        evaluation_id = safe(evaluation["evaluation_id"])
        expected = {
            "model_binding_id": binding["binding_id"],
            "manifest_digest": binding["manifest_digest"],
            "dataset_digest": dataset["content_digest"],
            "policy_version": policy["policy_version"],
            "evaluator_version": "ebm-neural-v1",
            "decision": "APPROVED_BY_POLICY",
        }
        match(evaluation, expected, "EVALUATION_LINEAGE")
        legacy = one(
            {"items": public(reviewer, "GET", route + "/evaluations")}, evaluation_id=evaluation_id
        )
        match(legacy, expected, "EVALUATION_LEGACY_IDENTITY")
        metrics = json.loads(legacy["metrics_json"])
        require(
            metrics["samples"] == held_out_samples and metrics["lots"] >= policy["minimum_lots"],
            "EVALUATION_HELD_OUT_SPLIT",
        )
        receipt = digest(
            {
                **expected,
                "policy_config_digest": digest(policy),
                "semantics": "retrospective_replay",
                "metrics": metrics,
            }
        )
        match(evaluation, {"report_digest": receipt}, "EVALUATION_REPORT_DIGEST")
        match(legacy, {"report_digest": receipt}, "EVALUATION_REPORT_READBACK")
        report["evaluation"] = {
            **expected,
            "evaluation_id": evaluation_id,
            "report_digest": receipt,
        }
    with scenario(report, "S17"):
        approval = {"evaluation_id": evaluation_id, "environment": "dev"}
        url_request(producer, "POST", route + "/approvals", 403, json=approval)
        # This identifier is valid in shape, but absent in the isolated SQL authority.
        url_request(
            deployer,
            "POST",
            WEB + "/deployments",
            404,
            json={
                "endpoint_id": endpoint,
                "model_binding_id": binding["binding_id"],
                "approval_id": "c2-missing-approval",
            },
        )
    with scenario(report, "S09"):
        identity = fields(binding, ("registered_name", "model_version"))
        discovered = one(
            public(reviewer, "GET", WEB + "/model_registry/bindings", params=identity),
            binding_id=binding["binding_id"],
        )
        match(
            discovered,
            {**identity, "manifest_digest": binding["manifest_digest"]},
            "APPROVAL_BINDING_DISCOVERY",
        )
        binding_digest = safe(discovered["binding_digest"], SHA)
        saved = single_mutation(
            reviewer,
            route + "/approvals",
            201,
            approval,
            route + "/approvals",
            report,
            "approval_id",
        )
        approval_id = safe(saved["approval_id"])
        approval_fields = {
            **approval,
            "model_binding_id": binding["binding_id"],
            "report_digest": receipt,
            "binding_digest": binding_digest,
        }
        match(
            saved,
            {**approval_fields, "tenant_id": tenant, "approver_id": reviewer_id},
            "APPROVAL_AUTHORITY",
        )
        stored = one(public(reviewer, "GET", route + "/approvals"), approval_id=approval_id)
        match(stored, approval_fields, "APPROVAL_READBACK")
        report["approval"] = {
            **approval_fields,
            "approval_id": approval_id,
            "approver_id": reviewer_id,
        }
    return saved


def deploy_and_predict(
    deployer: httpx.Client,
    prediction: httpx.Client,
    foreign: httpx.Client,
    binding: dict[str, Any],
    approval_id: str,
    contract_digest: str,
    endpoint: str,
    report: dict[str, Any],
) -> None:
    deployments = WEB + "/deployments"
    route = f"{deployments}/endpoints/{endpoint}"
    endpoints = WEB + "/prediction/endpoints"
    details = f"{endpoints}/{endpoint}"
    with scenario(report, "S11") as observed:
        request = {
            "endpoint_id": endpoint,
            "model_binding_id": binding["binding_id"],
            "approval_id": approval_id,
        }
        admitted = single_mutation(
            deployer,
            deployments,
            202,
            request,
            route + "/history",
            report,
            "deployment_id",
        )
        deployment_id = safe(admitted["deployment_id"])
        observed["deployment_id"] = deployment_id
        generation = admitted["generation"]
        require(type(generation) is int and generation > 0, "DEPLOYMENT_GENERATION")
        identity = {"deployment_id": deployment_id, "generation": generation, **request}
        final = wait_state(
            deployer,
            f"{deployments}/{deployment_id}",
            "ACTIVE",
            {
                "REQUESTED",
                "VALIDATING",
                "STARTING",
                "WARMING",
                "READY",
                "ACTIVATING",
                "RECONCILING",
            },
            observed,
            seconds=180,
        )
        match(final, {**identity, "observed_state": "ACTIVE"}, "ACTIVE_DEPLOYMENT")
        active_route = public(deployer, "GET", route)
        route_revision = active_route["route_revision"]
        require(type(route_revision) is int and route_revision > 0, "ACTIVE_ROUTE_REVISION")
        match(
            active_route,
            {
                **identity,
                "route_state": "active",
                "manifest_digest": binding["manifest_digest"],
                "environment": "dev",
                "readiness": "unknown",
            },
            "ACTIVE_ROUTE",
        )
        history = one(public(deployer, "GET", route + "/history"), deployment_id=deployment_id)
        match(
            history, {**identity, "routed": True, "route_revision": route_revision}, "ROUTE_HISTORY"
        )
        deploy_digest = safe(history["spec_digest"], SHA)
        report["deployment"] = {
            **identity,
            "route_revision": route_revision,
            "spec_digest": deploy_digest,
        }
    with scenario(report, "S12"):
        summary = one(public(prediction, "GET", endpoints), endpoint_id=endpoint)
        detail = public(prediction, "GET", advertised(summary["detail_url"], details))
        provenance = {
            "generation": generation,
            "registered_model": binding["registered_name"],
            "model_version": binding["model_version"],
            "endpoint_id": endpoint,
            "input_schema_version": INPUT_SCHEMA,
        }
        common = {
            **provenance,
            "route_revision": route_revision,
            "route_state": "active",
            "contract_status": "complete",
            "readiness": "unknown",
        }
        match(summary, common, "PREDICTION_DISCOVERY")
        match(
            detail,
            {
                **common,
                "deployment_id": deployment_id,
                "model_binding_id": binding["binding_id"],
                "manifest_digest": binding["manifest_digest"],
                "contract_digest": contract_digest,
            },
            "PREDICTION_DETAIL",
        )

    predict = advertised(detail["predict_url"], WEB + "/prediction/predict")
    example = detail["request_example"]
    with scenario(report, "S13"):
        match(
            detail["contract"],
            {
                "input_schema_version": INPUT_SCHEMA,
                "output_schema_version": "ebm-neural-output-v1",
                "input_schema": EBMPredictionRequest.model_json_schema(),
                "registry_backend": "mlflow",
            },
            "PUBLISHED_PREDICTION_SCHEMA",
        )
        request_model = EBMPredictionRequest.model_validate(example)
        require(request_model.endpoint_id == endpoint, "PREDICTION_EXAMPLE_ENDPOINT")
        response = url_request(prediction, "POST", predict, 200, json=example)
        output = response.json()
        GatewayPredictionResult.model_validate(output)
        require(
            len(output["predictions"]) == len(request_model.instances), "PREDICTION_BATCH_COUNT"
        )
        for row in output["predictions"]:
            require(
                len(row["latent"]) == 112
                and row["sigma"] >= 0
                and row["score_kind"] == "uncalibrated_latent_mean_plus_std"
                and all(
                    math.isfinite(v)
                    for v in (row["mu"], row["sigma"], row["raw_nn_score"], *row["latent"])
                ),
                "EBM_PREDICTION_OUTPUT",
            )
        provenance.update(
            deployment_id=deployment_id,
            manifest_digest=binding["manifest_digest"],
            spec_digest=deploy_digest,
            pod_uid="",
        )
        match(output["provenance"], provenance, "PREDICTION_PROVENANCE")
        request_id = safe(output["request_id"])
        require(response.headers.get("x-request-id") == request_id, "PREDICTION_REQUEST_ID")
        report["prediction"] = {
            "request_id": request_id,
            "instances": len(request_model.instances),
            "provenance": provenance,
        }
    with scenario(report, "S18"):
        require(public(foreign, "GET", endpoints)["items"] == [], "FOREIGN_TENANT_ENDPOINTS")
        url_request(foreign, "GET", details, 404)
        url_request(foreign, "POST", predict, 404, json=example)
    with scenario(report, "S19"):
        url_request(
            prediction, "POST", predict, 422, json={**example, "instances": [{"features": []}]}
        )
        url_request(
            prediction,
            "POST",
            predict,
            422,
            json={**example, "pad_order": list(reversed(example["pad_order"]))},
        )
        url_request(
            prediction,
            "POST",
            predict,
            413,
            content=b" " * (8 * 1024 * 1024 + 1),
            headers={"Content-Type": "application/json"},
        )
    with scenario(report, "S14"):
        match(
            public(deployer, "GET", route),
            {**identity, "route_revision": route_revision},
            "POST_PREDICTION_ROUTE",
        )
        match(
            public(prediction, "GET", details),
            {**common, "deployment_id": deployment_id},
            "POST_PREDICTION_DISCOVERY",
        )


def assemble_distributed_lineage(
    report: dict[str, Any],
    *,
    require_native_providers: bool = False,
) -> dict[str, Any]:
    """Extract and validate observed end-to-end distributed lineage from a C2 report.

    Fails closed if any mandatory observed artifact—especially real MLflow Run ID,
    Deployment Generation, Active Route revision, Gateway prediction request ID,
    or (when ``require_native_providers=True``) Oracle FDC + S3 Wafer native
    provider lineage—is missing or substituted with File Batch.

    :param report: Populated qualification report dictionary.
    :param require_native_providers: Enforce Oracle FDC + S3 Wafer native inputs.
    :return: Verified immutable distributed lineage record.
    :raises Failure: If any lineage link is missing, malformed, or substituted.
    """
    snapshots = report.get("snapshots")
    require(isinstance(snapshots, list) and len(snapshots) == 2, "DISTRIBUTED_LINEAGE_SNAPSHOTS")

    if require_native_providers:
        enrolled = report.get("native_provider_sources")
        require(isinstance(enrolled, list) and len(enrolled) == 2, "NATIVE_LINEAGE_SOURCES_MISSING")
        adapters = {item.get("adapter_type") for item in snapshots}
        require(adapters == {"oracle-sql", "s3-object"}, "FILE_BATCH_SUBSTITUTION_FORBIDDEN")
        by_role = {item.get("role"): item for item in snapshots}
        require(
            str(by_role.get("fdc", {}).get("source_revision", "")).startswith("oracle:"),
            "ORACLE_FDC_REVISION_MISSING",
        )
        require(
            str(by_role.get("wafer", {}).get("source_revision", "")).startswith("s3:"),
            "S3_WAFER_REVISION_MISSING",
        )

    dataset = report.get("dataset") or {}
    training = report.get("training") or {}
    binding = report.get("binding") or {}
    tracking = report.get("tracking") or {}
    evaluation = report.get("evaluation") or {}
    approval = report.get("approval") or {}
    deployment = report.get("deployment") or {}
    prediction = report.get("prediction") or {}

    run_id = safe(str(tracking.get("run_id", "")), re.compile(r"[a-f0-9]{32}"))
    require(run_id == binding.get("run_id"), "MLFLOW_RUN_ID_MISMATCH")
    require(tracking.get("status") == "FINISHED", "MLFLOW_RUN_NOT_FINISHED")
    require(
        tracking.get("verified_bundle_digest") == binding.get("manifest_digest"),
        "VERIFIED_BUNDLE_DIGEST_MISMATCH",
    )
    route_revision = deployment.get("route_revision")
    require(
        isinstance(route_revision, int) and route_revision >= 1, "ACTIVE_ROUTE_REVISION_MISSING"
    )
    generation = deployment.get("generation")
    require(isinstance(generation, int) and generation >= 1, "DEPLOYMENT_GENERATION_MISSING")
    pred_request_id = safe(str(prediction.get("request_id", "")))
    require(
        (prediction.get("provenance") or {}).get("deployment_id")
        == deployment.get("deployment_id"),
        "PREDICTION_DEPLOYMENT_MISMATCH",
    )

    dataset_builder = dataset.get("builder")
    require(isinstance(dataset_builder, dict), "DATASET_BUILDER_MISSING")
    expected_builder = NATIVE_BUILDER if require_native_providers else BUILDER
    match(dataset_builder, expected_builder, "DATASET_BUILDER_MISMATCH")

    lineage = {
        "provider_mode": "native-cross-provider" if require_native_providers else "file",
        "native_provider_sources": report.get("native_provider_sources", []),
        "snapshots": snapshots,
        "dataset": {
            "dataset_id": safe(str(dataset.get("id", ""))),
            "version": safe(str(dataset.get("version", ""))),
            "content_digest": safe(str(dataset.get("content_digest", "")), SHA),
            "receipt_digest": safe(str(dataset.get("receipt_digest", "")), SHA),
            "builder": {
                "id": safe(str(dataset_builder.get("id", ""))),
                "version": safe(str(dataset_builder.get("version", ""))),
            },
        },
        "training": {
            "job_id": safe(str(training.get("job_id", ""))),
            "attempt_id": safe(str(training.get("attempt_id", ""))),
            "spec_digest": safe(str(training.get("spec_digest", "")), SHA),
        },
        "mlflow": {
            "run_id": run_id,
            "status": tracking["status"],
            "verified_bundle_digest": safe(str(tracking["verified_bundle_digest"]), SHA),
        },
        "model": {
            "binding_id": safe(str(binding.get("binding_id", ""))),
            "model_version": safe(str(binding.get("model_version", ""))),
            "manifest_digest": safe(str(binding.get("manifest_digest", "")), SHA),
        },
        "evaluation": {
            "evaluation_id": safe(str(evaluation.get("evaluation_id", ""))),
            "report_digest": safe(str(evaluation.get("report_digest", "")), SHA),
        },
        "approval": {
            "approval_id": safe(str(approval.get("approval_id", ""))),
            "approver_id": safe(str(approval.get("approver_id", ""))),
        },
        "deployment": {
            "deployment_id": safe(str(deployment.get("deployment_id", ""))),
            "generation": generation,
            "route_revision": route_revision,
            "spec_digest": safe(str(deployment.get("spec_digest", "")), SHA),
        },
        "prediction": {
            "request_id": pred_request_id,
            "provenance": prediction.get("provenance"),
        },
    }
    report["distributed_lineage"] = lineage
    return lineage
