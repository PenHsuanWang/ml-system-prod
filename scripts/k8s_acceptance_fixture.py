"""Synthetic inputs and authenticated HTTP operations for the isolated K8s gate."""

import json
import math
import os
import secrets
import subprocess
import sys
import time
from dataclasses import asdict
from pathlib import Path
from uuid import uuid4

import httpx

from bootstrap.ml_config import MLSettings
from bootstrap.ml_wiring import build_components
from scripts.k8s_acceptance_contract import (
    FINISH_STATES,
    LINEAGE_ASSERTIONS,
    LINEAGE_CODES,
    LINEAGE_DIAGNOSTIC,
    RUN_STATUSES,
    TERMINAL_OBSERVATION_SECONDS,
)
from src.domain.ml import Actor, MLError, canonical_json
from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure
from src.infrastructure.persistence.tracking_operations import row as tracking_operation

NAMESPACE = "ml-k8s-acceptance"
TERMINAL_POLL_SECONDS = 1.0


class TerminalSyncTimeout(TimeoutError):
    pass


class TerminalSyncBlocked(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise ValueError(code)


def provision(tenant, name, permissions):
    account = {"tenant_id": tenant, "username": name, "password": secrets.token_urlsafe(32)}
    command = [
        sys.executable,
        "manage.py",
        "create-admin",
        "--tenant-id",
        tenant,
        "--username",
        name,
        "--password-stdin",
    ]
    for permission in permissions:
        command += ["--permission", permission]
    subprocess.run(
        command,
        input=account["password"] + "\n",
        env={**os.environ, **json.loads(Path("/run/identity-operator/runtime.json").read_text())},
        text=True,
        capture_output=True,
        check=True,
        timeout=60,
    )
    return account


def build_dataset(account, references):
    with httpx.Client(base_url="http://ml-management:8000", timeout=15, trust_env=False) as manager:
        login = manager.post("/api/v1/identity/login", json=account)
        require(login.status_code == 200, "BUILDER_LOGIN_FAILED")
        manager.headers["Authorization"] = "Bearer " + login.json()["access_token"]
        accepted = manager.post(
            "/api/v1/datasets/build-jobs",
            headers={"Idempotency-Key": uuid4().hex},
            json={
                "dataset_id": "acceptance-ebm",
                "version": "v1",
                "inputs": [reference.to_dict() for reference in references],
                "configuration": {"recipe_id": "recipe-a", "segment_id": 1, "split_seed": 17},
            },
        )
        require(accepted.status_code == 202, "BUILDER_API_ADMISSION")
        job = accepted.json()
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            response = manager.get(job["status_url"])
            require(response.status_code == 200, "BUILDER_API_STATUS")
            status = response.json()
            require(status["state"] != "FAILED", "BUILDER_ATTEMPT_FAILED")
            if status["state"] == "SUCCEEDED":
                break
            time.sleep(1)
        else:
            raise TimeoutError("BUILDER_JOB_DEADLINE")
        result = manager.get(job["result_url"])
        require(result.status_code == 200, "BUILDER_API_RESULT")
        published = result.json()
        result = manager.get(published["dataset_url"] + "/lineage")
        require(result.status_code == 200, "BUILDER_API_LINEAGE")
        lineage = result.json()
        require(
            lineage["status"] == "complete"
            and lineage["receipt_digest"] == published["receipt_digest"]
            and {
                (raw["role"], raw["snapshot_id"], raw["manifest_digest"])
                for raw in lineage["receipt"]["inputs"]
            }
            == {(raw.role, raw.snapshot_id, raw.manifest_digest) for raw in references},
            "BUILDER_RECEIPT_MISMATCH",
        )
        return {
            "job_id": status["job_id"],
            "state": status["state"],
            "attempt_count": status["attempt_count"],
            "content_digest": published["content_digest"],
            "builder_receipt_digest": published["receipt_digest"],
            "raw_inputs": [reference.to_dict() for reference in references],
        }


def lineage_failure(phase, error, progress=None):
    from mlflow.exceptions import MlflowException
    from requests.exceptions import RequestException
    from urllib3.exceptions import HTTPError

    from src.infrastructure.mlflow.diagnostics import error_code

    diagnostic = {
        "phase": phase,
        "exception_category": "unexpected",
        "error_code": "UNEXPECTED_ERROR",
    }
    if isinstance(error, RemoteFailure):
        diagnostic.update(exception_category="mlflow_transport", error_code=error.code)
        diagnostic["retryable"] = error.retryable
    elif isinstance(error, MlflowException):
        diagnostic.update(exception_category="mlflow_sdk", error_code=error_code(error))
    elif isinstance(error, (RequestException, HTTPError)):
        diagnostic.update(exception_category="mlflow_transport", error_code=error_code(error))
    elif isinstance(error, TerminalSyncTimeout):
        diagnostic.update(exception_category="timeout", error_code="TRACKER_TERMINAL_SYNC_TIMEOUT")
    elif isinstance(error, TerminalSyncBlocked):
        diagnostic.update(
            exception_category="validation", error_code="TRACKER_TERMINAL_SYNC_BLOCKED"
        )
    elif isinstance(error, TimeoutError):
        diagnostic.update(exception_category="timeout", error_code="DEPENDENCY_TIMEOUT")
    elif phase == "artifact.verify" and isinstance(error, (MLError, ValueError, OSError)):
        diagnostic.update(
            exception_category="artifact_error", error_code="ARTIFACT_VERIFICATION_FAILURE"
        )
    elif isinstance(error, MLError):
        diagnostic.update(exception_category="domain_error", error_code=error.code)
    elif isinstance(error, KeyError):
        diagnostic.update(exception_category="key_error", error_code="MISSING_LINEAGE_FIELD")
    elif isinstance(error, ValueError):
        code = LINEAGE_ASSERTIONS.get(phase)
        diagnostic.update(
            exception_category="validation",
            error_code=code if code is not None and error.args == (code,) else "INVALID_VALUE",
        )
    elif isinstance(error, OSError):
        diagnostic["exception_category"] = "io_error"
    if diagnostic["error_code"] not in LINEAGE_CODES:
        diagnostic["error_code"] = "UNEXPECTED_ERROR"

    if progress is not None:
        for key in ("initial_run_status", "run_status", "terminal_elapsed_ms", "finish_state"):
            if key in progress:
                diagnostic[key] = progress[key]
    current = error
    for _ in range(8):
        response = getattr(current, "response", None)
        status = getattr(current, "mlflow_http_status", getattr(response, "status_code", None))
        if type(status) is int and 400 <= status <= 599:
            diagnostic["http_status"] = status
            break
        current = current.__cause__ or current.__context__
        if current is None:
            break
    return diagnostic


def verify_tracker_lineage(transport, binding, dataset_digest, progress):
    """Verify immutable origin, then observe only the bound run's terminal status."""
    progress["phase"] = "registry.version_search"
    versions = transport.call("model_version.lookup", binding.registered_name, binding.attempt_id)
    exact = [
        version
        for version in versions["items"]
        if version["name"] == binding.registered_name and str(version["version"]) == binding.version
    ]
    progress["phase"] = "lineage.version_identity"
    require(
        not versions["more"] and len(exact) == 1 and exact[0]["run_id"] == binding.run_id,
        "TRACKER_VERSION_RUN_MISMATCH",
    )
    progress["phase"] = "lineage.manifest_digest"
    require(
        exact[0]["tags"]["manifest_digest"] == binding.manifest_digest, "TRACKER_MANIFEST_MISMATCH"
    )

    started = time.monotonic()
    deadline = started + TERMINAL_OBSERVATION_SECONDS
    last_failure = None
    while (remaining := deadline - time.monotonic()) > 0:
        progress["phase"] = "tracking.run_observation"
        try:
            # The existing transport gives the SDK subprocess a hard limit of
            # at most 12 seconds and disables SDK retries for this read.
            run = transport.call("run.get", binding.run_id, deadline=time.time() + remaining)
        except RemoteFailure as error:
            if not error.retryable or last_failure is not None:
                raise
            last_failure = error
        else:
            last_failure = None
            progress["phase"] = "lineage.run_identity"
            require(
                run["run_id"] == binding.run_id
                and run["lifecycle"] == "active"
                and run["tags"]["attempt_id"] == binding.attempt_id,
                "TRACKER_RUN_IDENTITY_MISMATCH",
            )
            progress["phase"] = "lineage.tracking_dataset_digest"
            require(run["tags"]["dataset_digest"] == dataset_digest, "TRACKER_DATASET_MISMATCH")
            progress["phase"] = "lineage.terminal_sync"
            status = run["status"]
            if isinstance(status, str) and status in RUN_STATUSES:
                progress.setdefault("initial_run_status", status)
                progress["run_status"] = status
            require(status in ("RUNNING", "FINISHED"), "TRACKER_TERMINAL_STATE_CONFLICT")
            elapsed = time.monotonic() - started
            if status == "FINISHED" and elapsed < TERMINAL_OBSERVATION_SECONDS:
                progress["terminal_elapsed_ms"] = int(elapsed * 1000)
                return
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(TERMINAL_POLL_SECONDS, remaining))

    progress["terminal_elapsed_ms"] = TERMINAL_OBSERVATION_SECONDS * 1000
    if last_failure is not None:
        progress["phase"] = "tracking.run_observation"
        raise last_failure
    progress["phase"] = "lineage.terminal_sync"
    raise TerminalSyncTimeout("TRACKER_TERMINAL_SYNC_TIMEOUT")


def verify_ebm_lineage(binding, value, settings, database, progress):
    from src.infrastructure.serving.materializer import BundleMaterializer, verify_bundle

    dataset_digest = value["ebm_reference"]["content_digest"]
    verify_tracker_lineage(
        MLflowTransport(settings.tracking_uri), binding, dataset_digest, progress
    )
    progress["phase"] = "artifact.materialize"
    bundle = BundleMaterializer(settings.artifact_root, settings.tracking_uri).materialize(
        binding.artifact_ref, binding.manifest_digest
    )
    progress["phase"] = "artifact.verify"
    manifest = verify_bundle(bundle, binding.manifest_digest)
    progress["phase"] = "lineage.bundle_dataset_digest"
    require(manifest["lineage"]["dataset_digest"] == dataset_digest, "BUNDLE_DATASET_MISMATCH")
    producer_job_id = manifest["producer"]["job_id"]
    progress["phase"] = "lineage.finish_obligation"
    with database.transaction() as connection:
        obligation = tracking_operation(connection, binding.attempt_id, "FINISH")
    code = "TRACKER_FINISH_OBLIGATION_MISMATCH"
    require(obligation is not None and obligation["remote_id"] == binding.run_id, code)
    evidence = json.loads(obligation["evidence"])
    require(
        evidence["binding_id"] == binding.binding_id
        and evidence["binding_digest"] == binding.binding_digest
        and evidence["manifest_digest"] == binding.manifest_digest
        and evidence["job_id"] == producer_job_id
        and obligation["state"] in FINISH_STATES,
        code,
    )
    progress["finish_state"] = obligation["state"]
    if obligation["state"] == "BLOCKED":
        raise TerminalSyncBlocked("TRACKER_TERMINAL_SYNC_BLOCKED")
    progress["phase"] = "operator.result"
    return {
        "binding_id": binding.binding_id,
        "run_id": binding.run_id,
        "version": binding.version,
        "manifest_digest": binding.manifest_digest,
        "producer_job_id": producer_job_id,
        "dataset": value["dataset_evidence"],
        **{
            key: progress[key]
            for key in ("initial_run_status", "run_status", "terminal_elapsed_ms", "finish_state")
        },
    }


def operate(mode, arguments, progress):
    require(os.environ.get("ML_TRAINING_NAMESPACE") == NAMESPACE, "ISOLATED_NAMESPACE_REQUIRED")
    settings = MLSettings.from_env()
    policy = json.loads(settings.ebm_quality_policy_json or "{}")
    require(
        policy.get("policy_version") == "engineering-test-only-k8s-acceptance-v1",
        "EXPLICIT_ENGINEERING_POLICY_REQUIRED",
    )
    root = settings.execution_root / "governed-acceptance"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    fixture = root / "fixture.json"
    components = build_components(settings)
    try:
        if mode == "init":
            require(not fixture.exists(), "RETAIN_EXISTING_FIXTURE")
            from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
            from tests.ml.ebm.test_realdata_e2e import publish_inputs

            tenant = "acceptance-" + uuid4().hex[:12]
            permissions = [
                "ml.train",
                "ml.cancel",
                "ml.model.read",
                "ml.model.approve",
                "ml.deploy",
                "ml.predict",
                "ml.jobs.read_all",
            ]
            value = {
                "reviewer": provision(tenant, "reviewer", permissions),
                "viewer": provision(tenant, "viewer", ["ml.model.read", "ml.predict"]),
                "foreign": provision("foreign-" + uuid4().hex[:12], "foreign", permissions),
            }
            builder = provision(
                tenant,
                "dataset-builder",
                ["ml.dataset.manage", "ml.dataset.read", "ml.ingestion.operate"],
            )
            actor = Actor(
                tenant,
                "synthetic-input-operator",
                frozenset(
                    {"ml:dataset:manage", "ml:source:manage", "ml:ingest", "ml:ingestion:operate"}
                ),
            )
            catalog = SQLDatasetCatalog(components.database, settings.dataset_root)
            catalog.seed_builtin()
            rejected = json.loads(Path("src/infrastructure/datasets/dataset-demo.json").read_text())
            for index in rejected["splits"]["test"]:
                rejected["labels"][index] = 1 - rejected["labels"][index]
            path = root / "rejected.json"
            path.write_text(canonical_json(rejected))
            catalog.register(actor, "acceptance-rejected", "v1", path)
            references = publish_inputs(
                components,
                actor,
                root / "raw-inputs",
                raw_root=Path(os.environ["ML_RAW_SNAPSHOT_ROOT"]),
            )
            evidence = build_dataset(builder, references)
            reader = Actor(tenant, "dataset-evidence-reader", frozenset({"ml:dataset:read"}))
            dataset = catalog.resolve(reader, "acceptance-ebm", "v1")
            require(dataset.content_digest == evidence["content_digest"], "BUILDER_DATASET_DIGEST")
            value["ebm_reference"] = {
                "snapshot_ref": dataset.snapshot_ref,
                "content_digest": dataset.content_digest,
            }
            value["dataset_evidence"] = evidence
            with fixture.open("x") as stream:
                os.chmod(fixture, 0o600)
                json.dump(value, stream)
            print(json.dumps({"fixture_ready": True, "dataset": value["dataset_evidence"]}))
            return

        value = json.loads(fixture.read_text())
        account = value["reviewer"]
        actor = Actor(
            account["tenant_id"], "evidence-reader", frozenset({"ml:deploy", "ml:model:read"})
        )
        if mode == "status":
            from src.infrastructure.execution.training_records import matches, read

            job = components.training.get(arguments[0])
            attempts = components.training.attempts(job.job_id)
            attempt = attempts[0] if attempts else None
            handle = (
                json.loads(attempt.execution_ref) if attempt and attempt.execution_ref else None
            )
            stopped = Path(handle["directory"]) / "stopped.json" if handle else None
            receipt = read(stopped) if stopped and stopped.exists() else {}
            identity = json.loads(handle["identity_json"]) if handle else {}
            report = {
                "job_id": job.job_id,
                "state": job.state,
                "binding_id": job.model_binding_id,
                "attempt_id": job.attempt_id,
                "attempt_count": len(attempts),
                "code_revision": json.loads(job.spec_json)["code_revision"],
                "image_digest": json.loads(job.spec_json)["training_image_digest"],
                "execution_id": handle["execution_id"] if handle else None,
                "stop_confirmed": receipt.get("confirmed") is True and matches(receipt, identity),
                "pod_uid": identity.get("pod_uid"),
                "container_id": identity.get("container_id"),
            }
            # Execution details are not part of the public Management job DTO.
            print(json.dumps(report))
            return
        if mode == "route":
            deployment = components.deployments.get(actor, arguments[0])
            route = components.deployments.route(actor.tenant_id, deployment.endpoint_id)
            print(
                json.dumps(
                    {
                        "state": deployment.state,
                        "released": deployment.resources_released,
                        "spec_digest": deployment.spec_digest,
                        "approval_id": deployment.approval_id,
                        "route": asdict(route),
                    }
                )
            )
            return
        if mode == "lineage":
            progress["phase"] = "registry.binding_lookup"
            binding = components.registry.get_model(actor, arguments[0])
            print(
                json.dumps(
                    verify_ebm_lineage(binding, value, settings, components.database, progress)
                )
            )
            progress["phase"] = "operator.cleanup"
            return

        account_name = arguments.pop(0) if mode == "request-as" else "reviewer"
        if mode == "request-as":
            mode = "request"
        with httpx.Client(
            base_url="http://ml-management:8000", timeout=30, trust_env=False
        ) as manager:
            login = manager.post("/api/v1/identity/login", json=value[account_name])
            require(login.status_code == 200, "LOGIN_FAILED")
            manager.headers["Authorization"] = "Bearer " + login.json()["access_token"]
            if mode == "submit":
                from src.api.ml_schemas import EBMTrainingIntent, TrainingIntent

                kind, key = arguments[:2]
                if kind == "ebm":
                    intent = EBMTrainingIntent(
                        recipe={"id": "ebm_poc_replay_v1", "version": "1.0.0"},
                        dataset={"id": "acceptance-ebm", "version": "v1"},
                        model={"architecture": "ebm_cnn_v1", "config": {"channels": [4, 8]}},
                        training={"epochs": 1, "batch_size": 6, "pair_sample_size": 16},
                    )
                else:
                    intent = TrainingIntent(
                        recipe={"id": "nn_classifier", "version": "1.0.0"},
                        dataset=(
                            {"id": "acceptance-rejected", "version": "v1"}
                            if kind == "rejected"
                            else {"id": "dataset-demo", "version": "2026-10-28-v1"}
                        ),
                        training={"seed": int(arguments[2]) if len(arguments) > 2 else 42},
                    )
                response = manager.post(
                    "/api/v1/training/jobs",
                    json={"spec": intent.model_dump()},
                    headers={"Idempotency-Key": key},
                )
            elif mode == "request":
                method, path, body = arguments
                require(path.startswith("/api/v1/"), "SCOPED_API_REQUIRED")
                response = manager.request(
                    method,
                    path,
                    json=json.loads(body),
                    headers={"Idempotency-Key": "negative-" + uuid4().hex},
                )
            elif mode == "predict":
                endpoint, kind = arguments
                body = {
                    "endpoint_id": endpoint,
                    "instances": [{"features": {"sensor_a": 1.0, "sensor_b": 1.0}}],
                }
                if kind == "ebm":
                    from src.infrastructure.datasets.ebm_snapshots import EBMFileDatasetSource

                    snapshot = EBMFileDatasetSource(settings.dataset_root).load(
                        value["ebm_reference"]
                    )
                    body = {
                        "schema_version": "ebm-spectrogram-input-v1",
                        "endpoint_id": endpoint,
                        "signal_order": list(snapshot.metadata.signal_order),
                        "pad_order": list(snapshot.metadata.pad_order),
                        "instances": [{"features": snapshot.spectrograms[0].tolist()}],
                    }
                response = manager.post(
                    "http://ml-gateway:8001/api/v1/prediction/predict", json=body
                )
                if response.status_code == 200:
                    prediction = response.json()
                    if kind == "ebm":
                        output = prediction["predictions"][0]
                        require(
                            len(output["latent"]) == 112
                            and all(
                                math.isfinite(n)
                                for n in [
                                    output["mu"],
                                    output["sigma"],
                                    output["raw_nn_score"],
                                    *output["latent"],
                                ]
                            ),
                            "EBM_OUTPUT_CONTRACT",
                        )
                    print(
                        json.dumps(
                            {"status": 200, "body": {"provenance": prediction["provenance"]}}
                        )
                    )
                    return
            else:
                raise ValueError("UNKNOWN_OPERATOR_OPERATION")
            # HTTP DTOs contain no credential or owner-token fields.
            body = response.json()
            if response.status_code >= 400:
                body = {"code": body.get("code", "HTTP_ERROR")}
            print(json.dumps({"status": response.status_code, "body": body}))
    finally:
        components.database.close()


def main():
    mode, *arguments = sys.argv[1:]
    progress = {"phase": "operator.initialize"}
    try:
        operate(mode, arguments, progress)
    except Exception as error:
        if mode == "lineage":
            diagnostic = lineage_failure(progress["phase"], error, progress)
            print(LINEAGE_DIAGNOSTIC + json.dumps(diagnostic), file=sys.stderr, flush=True)
        raise


if __name__ == "__main__":
    main()
