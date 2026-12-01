"""A disposable read-only HTTP endpoint that can be disconnected from real MLflow."""

import json
import os
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

import httpx
import pytest

from src.application.training.experiment import experiment_record
from src.domain.ml import digest
from src.domain.training.execution import MetricSnapshot
from src.domain.training.workloads import workload_for_spec


def require_tracking_server():
    if url := os.getenv("ML_TEST_TRACKING_RECOVERY_URI"):
        return url
    if os.getenv("ML_REQUIRE_TRACKING_RECOVERY") == "1":
        pytest.fail("Required MLflow qualification needs a disposable HTTP server")
    pytest.skip("Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server")


def pr_e_identity(job):
    spec = json.loads(job.spec_json)
    workload = workload_for_spec(spec)
    return {
        "attempt_id": job.attempt_id,
        "training_job_id": job.job_id,
        "spec_digest": job.spec_digest,
        "dataset_version": spec["dataset"]["version"],
        "dataset_digest": spec["dataset"]["content_digest"],
        "recipe_version": spec["recipe"]["version"],
        "git_sha": spec["code_revision"],
        "image_digest": spec["training_image_digest"],
        "compatibility_id": workload.compatibility_id,
        "evaluator_version": workload.evaluator_version,
        "evaluation_policy_version": spec["evaluation_policy"],
    }


def verify_experiment(remote, runtime, job, binding, *, parameter_count):
    spec = json.loads(job.spec_json)
    checkpoint = json.loads(runtime.training.attempt_result(job.job_id, job.attempt_id))
    history = tuple(
        MetricSnapshot(row["step"], tuple(map(tuple, row["values"])))
        for row in checkpoint["metrics"]
    )
    approved = experiment_record(spec, workload_for_spec(spec), job.attempt_id, history)
    run = remote.get_run(binding.run_id)
    assert run.data.params == dict(approved.params)
    assert len(run.data.params) == parameter_count
    assert (
        run.info.run_name
        == f"{spec['recipe']['id']}-{spec['model']['architecture']}-{job.attempt_id[:8]}"
    )
    assert run.data.tags["experiment_history_contract"] == "v1"
    assert run.data.tags["dataset_digest"] == spec["dataset"]["content_digest"]
    assert run.data.tags["dataset_version"] == spec["dataset"]["version"]
    assert run.data.tags["spec_digest"] == job.spec_digest
    dataset = spec["dataset"]
    assert run.data.params["dataset.ref"] == digest(
        ["experiment-dataset-v1", dataset["tenant_id"], dataset["id"]]
    )
    assert dataset["snapshot_ref"] not in json.dumps([run.data.params, run.data.tags])
    expected = {}
    for epoch in history:
        for key, value in epoch.values:
            expected.setdefault(key, []).append((epoch.step, value, run.info.start_time))
    assert set(run.data.metrics) == expected.keys()
    verified = 0
    for key, points in expected.items():
        actual = remote.get_metric_history(run.info.run_id, key)
        assert sorted((point.step, point.value, point.timestamp) for point in actual) == points
        verified += len(actual)
    version = remote.get_model_version(binding.registered_name, binding.version)
    assert version.run_id == run.info.run_id
    assert version.source in (binding.artifact_ref, run.info.artifact_uri.rstrip("/") + "/bundle")
    return {"parameters": len(run.data.params), "metric_keys": sorted(expected), "points": verified}


@contextmanager
def tracking_proxy(upstream):
    # The test points at its existing approved disposable MLflow fixture.
    base = urlsplit(upstream)
    assert base.scheme == "http" and base.hostname and not base.path.rstrip("/")
    reads = set()

    class Endpoint(BaseHTTPRequestHandler):
        def forward(self):
            assert self.path.startswith("/") and not self.path.startswith("//")
            with httpx.Client(trust_env=False, timeout=5) as client:
                response = client.request(
                    self.command,
                    upstream.rstrip("/") + self.path,
                    content=self.rfile.read(int(self.headers.get("Content-Length", 0))),
                    headers={"Content-Type": self.headers.get("Content-Type", "application/json")},
                )
            if "mlflow-artifacts/artifacts/" in self.path and response.is_success:
                reads.add("artifact")
            self.send_response(response.status_code)
            self.send_header(
                "Content-Type", response.headers.get("Content-Type", "application/json")
            )
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

        do_GET = forward
        do_POST = forward

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Endpoint) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", reads
        finally:
            server.shutdown()
            thread.join(timeout=5)
