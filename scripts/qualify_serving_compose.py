"""Disposable Compose shared-network recovery qualification for PR-B."""

import json
import os
import secrets
import subprocess
import time
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import jwt
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from bootstrap.ml_config import MLSettings
from bootstrap.ml_identity import identity_sql
from bootstrap.ml_wiring import build_components
from src.api.ml_schemas import TrainingIntent
from src.config.identity import identity_database_url
from src.domain.ml import Actor, canonical_json
from src.infrastructure.deployment.local_runtime import read_record
from src.infrastructure.persistence.identity_schema import sessions, users
from src.infrastructure.persistence.ml_database import metadata
from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

source = Path(__file__).resolve().parents[1]
workspace = Path(os.environ["PRB_COMPOSE_OUTPUT"]).resolve()
workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
root = workspace / "var"
root.mkdir(mode=0o700)  # A fresh output path prevents state reuse.
run_id = uuid4().hex
project = [
    "docker",
    "compose",
    "-p",
    "pr-b-" + run_id[:12],
    "-f",
    str(source / "scripts/fixtures/serving-recovery/compose.yaml"),
]
if override := os.environ.get("PRB_COMPOSE_OVERRIDE"):
    project.extend(("-f", str(Path(override).resolve())))
actor = Actor(
    "synthetic-serving",
    "test-operator",
    frozenset({"ml:train", "ml:deploy", "ml:model:approve", "ml:model:read", "ml:predict"}),
)
schema = "prb_" + run_id
secret = secrets.token_hex(32)
pg = make_url(
    identity_database_url(os.environ["ML_TEST_DATABASE_URL"], setting="ML_TEST_DATABASE_URL")
)
writer, gateway, serving = (
    make_url(identity_database_url(os.environ[key], setting=key))
    for key in (
        "ML_TEST_WRITER_IDENTITY_DATABASE_URL",
        "ML_TEST_GATEWAY_IDENTITY_DATABASE_URL",
        "ML_TEST_SERVING_IDENTITY_DATABASE_URL",
    )
)
if (
    pg.host != "127.0.0.1"
    or any(
        (url.host, url.port, url.database) != (pg.host, pg.port, pg.database)
        for url in (writer, gateway, serving)
    )
    or len({url.username for url in (pg, writer, gateway, serving)}) != 4
):
    raise ValueError("Use one loopback PostgreSQL fixture with separate role logins")
admin = create_engine(pg, hide_parameters=True)
database_url = pg.update_query_dict({"options": "-csearch_path=" + schema})
container_python = os.environ.get("PRB_COMPOSE_PYTHON", "python")
env = {
    **os.environ,
    "PRB_COMPOSE_DATABASE_URL": database_url.set(host="pg", port=5432).render_as_string(
        hide_password=False
    ),
    "PRB_COMPOSE_GATEWAY_IDENTITY_URL": gateway.set(host="pg", port=5432).render_as_string(
        hide_password=False
    ),
    "PRB_COMPOSE_SERVING_IDENTITY_URL": serving.set(host="pg", port=5432).render_as_string(
        hide_password=False
    ),
    "PRB_COMPOSE_JWT_SECRET": secret,
    "PRB_COMPOSE_DATA": str(root),
    "PRB_COMPOSE_SOURCE": str(source),
    "PRB_COMPOSE_UID": str(os.getuid()),
    "PRB_COMPOSE_GID": str(os.getgid()),
    "PRB_COMPOSE_PYTHON": container_python,
}
digest = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()


def compose(*args, capture=False):
    completed = subprocess.run(
        [*project, *args],
        cwd=workspace,
        env=env,
        check=True,
        stdout=subprocess.PIPE if capture else None,
        text=True,
        timeout=90,
    )
    return completed.stdout.strip() if capture else None


def await_value(observe, deadline=30):
    end = time.monotonic() + deadline
    while time.monotonic() < end:
        try:
            value = observe()
            if value:
                return value
        except httpx.TransportError:
            pass
        time.sleep(0.12)
    raise RuntimeError("Timed out waiting for disposable Compose observation")


def fingerprint(deployment, route, instance, process):
    values = asdict(deployment)
    del values["spec_json"]
    return {
        "deployment": values,
        "route": asdict(route),
        "runtime_id": instance["runtime_id"],
        "pid_namespace": process["pid_namespace"],
        "process_pid": process["pid"],
        "runtime_created_at": instance["created_at"],
    }


kill_fixture = """
import os, signal, sys
from pathlib import Path
from src.infrastructure.deployment.local_runtime import read_record, holds_lifetime_lock
from src.infrastructure.execution.local_process import process_identity

path = Path(sys.argv[1])
saved = read_record(path / "process.json")
instance = read_record(path / "instance.json")
if (saved["runtime_id"] != sys.argv[2]
        or instance["runtime_id"] != sys.argv[2]
        or saved["pid_namespace"] != os.readlink("/proc/self/ns/pid")):
    raise RuntimeError("Not the expected disposable Serving instance")
pid = saved["pid"]
if type(pid) is not int or pid <= 1:
    raise RuntimeError("Incorrect disposable Serving PID")
fd = os.pidfd_open(pid)
try:
    actual = process_identity(pid)
    held = Path(f"/proc/{pid}/fd/{saved['lifetime_fd']}").stat()
    lock = (path / "lifetime.lock").stat()
    if (not actual or actual["start_ticks"] != saved["start_ticks"]
            or actual["boot_id"] != saved["boot_id"]
            or (held.st_dev, held.st_ino) != (lock.st_dev, lock.st_ino)
            or not holds_lifetime_lock(pid, saved["lifetime_fd"])):
        raise RuntimeError("Could not verify the disposable Serving process")
    signal.pidfd_send_signal(fd, signal.SIGKILL)
finally:
    os.close(fd)
"""


def main():
    with admin.begin() as connection:
        started = connection.scalar(text("SELECT pg_postmaster_start_time()"))
        connection.execute(CreateSchema(schema))
    settings = MLSettings(
        database_url=database_url.render_as_string(hide_password=False),
        dataset_root=root / "datasets",
        artifact_root=root / "artifacts",
        execution_root=root / "executions",
    )
    runtime = build_components(settings)
    try:
        metadata.create_all(runtime.database.engine)
        SQLDatasetCatalog(runtime.database, settings.dataset_root).seed_builtin()
        intent = canonical_json(
            TrainingIntent(
                recipe={"id": "nn_classifier", "version": "1.0.0"},
                dataset={"id": "dataset-demo", "version": "2026-10-28-v1"},
            ).model_dump()
        )
        job = runtime.services.training.submit(actor, "pr-b-synthetic-training", intent)
        runtime.supervisor().execute(SQLOutboxRepository(runtime.database).lease(1)[0].command)
        trained = runtime.training.get(job.job_id)
        assert trained.state == "SUCCEEDED"
        binding = runtime.registry.get_model(actor, trained.model_binding_id)
        (evaluation,) = runtime.registry.list_evaluations(binding.binding_id)
        assert evaluation.decision == "APPROVED_BY_POLICY"
        approval = runtime.services.registry.approve(
            actor, binding.binding_id, evaluation.evaluation_id, "dev"
        )
        deployment = runtime.services.deployments.create(
            actor, "compose-recovery", binding.binding_id, approval.approval_id
        )
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=10)
        sql = identity_sql("management", writer.render_as_string(hide_password=False))
        try:
            with sql.transaction() as connection:
                connection.execute(
                    users.insert().values(
                        user_id=run_id,
                        tenant_id=actor.tenant_id,
                        username=run_id,
                        password_hash="unusable-test-hash",
                        permissions=["ml:predict"],
                        active=True,
                        created_at=now,
                    )
                )
                connection.execute(
                    sessions.insert().values(
                        session_id=run_id,
                        tenant_id=actor.tenant_id,
                        user_id=run_id,
                        jti="fixture",
                        expires_at=expires,
                        revoked=False,
                    )
                )
        finally:
            sql.close()
        token = jwt.encode(
            {
                "sub": run_id,
                "tenant": actor.tenant_id,
                "session": run_id,
                "jti": "fixture",
                "exp": expires,
                "iat": now,
                "iss": "backend",
                "aud": "backend-api",
            },
            secret,
            algorithm="HS256",
        )
        repo = runtime.deployments
        directory = settings.execution_root / "serving" / deployment.deployment_id
        compose("up", "-d", "control", "gateway")
        listen = compose("port", "control", "8001", capture=True)
        assert listen.startswith("127.0.0.1:")
        endpoint = "/api/v1/prediction/predict"
        payload = {
            "endpoint_id": deployment.endpoint_id,
            "instances": [{"features": {"sensor_a": 1.0, "sensor_b": 1.0}}],
        }
        with httpx.Client(
            base_url="http://" + listen,
            trust_env=False,
            timeout=1,
            headers={"Authorization": f"Bearer {token}"},
        ) as client:

            def predict():
                return client.post(endpoint, json=payload)

            def healthy():
                response = predict()
                return response if response.status_code == 200 else None

            await_value(lambda: client.get("/health/ready").status_code == 200)
            before = await_value(healthy)
            active = repo.get(actor, deployment.deployment_id)
            assert (
                active.state == "ACTIVE"
                and before.json()["provenance"]["model_version"] == binding.version
            )
            route = repo.route(actor.tenant_id, active.endpoint_id)
            lock = (directory / "lifetime.lock").stat()
            record = read_record(directory / "instance.json")
            process = read_record(directory / "process.json")
            before_fingerprint = fingerprint(active, route, record, process)
            compose_ids = {
                role: compose("ps", "-q", role, capture=True) for role in ("control", "gateway")
            }
            compose(
                "exec",
                "-T",
                "control",
                container_python,
                "-c",
                kill_fixture,
                str(directory),
                record["runtime_id"],
            )
            detected = time.time()
            invalid = predict()
            assert invalid.status_code == 503
            after = await_value(healthy)
            after_time = time.time()
            assert before.json()["provenance"] == after.json()["provenance"]
            assert (
                repo.get(actor, active.deployment_id) == active
                and repo.route(actor.tenant_id, active.endpoint_id) == route
            )
            replacement = read_record(directory / "instance.json")
            replacement_process = read_record(directory / "process.json")
            assert replacement["runtime_id"] != record["runtime_id"]
            assert replacement_process["pid"] != process["pid"]
            replacement_fingerprint = fingerprint(active, route, replacement, replacement_process)
            recreate_started = time.time()
            compose("stop", "gateway")
            compose("up", "-d", "--no-deps", "--force-recreate", "control")
            compose("up", "-d", "--no-deps", "--force-recreate", "gateway")
            listen = compose("port", "control", "8001", capture=True)
            assert listen.startswith("127.0.0.1:")
            client.base_url = httpx.URL("http://" + listen)
            post = await_value(healthy)
            recreated_ready = time.time()
            assert post.json()["provenance"] == before.json()["provenance"]
            assert (
                repo.get(actor, active.deployment_id) == active
                and repo.route(actor.tenant_id, active.endpoint_id) == route
            )
            new_lock = (directory / "lifetime.lock").stat()
            assert (lock.st_dev, lock.st_ino) == (new_lock.st_dev, new_lock.st_ino)
            with admin.connect() as connection:
                assert connection.scalar(text("SELECT pg_postmaster_start_time()")) == started
            recreated = read_record(directory / "instance.json")
            recreated_process = read_record(directory / "process.json")
            assert recreated["runtime_id"] not in {record["runtime_id"], replacement["runtime_id"]}
            assert recreated["network_namespace"] != replacement["network_namespace"]
            new_ids = {
                role: compose("ps", "-q", role, capture=True) for role in ("control", "gateway")
            }
            assert all(new_ids[role] != compose_ids[role] for role in new_ids)
            # Enumerate only this isolated process namespace after Gateway resumed.
            count = compose(
                "exec",
                "-T",
                "control",
                container_python,
                "-c",
                """
from pathlib import Path
import sys
count = 0
for path in Path('/proc').glob('[0-9]*/cmdline'):
    try:
        command = path.read_bytes().split(bytes([0]))
    except OSError:
        continue
    if b'bootstrap.ml_serving' in command and b'--runtime-id' in command:
        count += 1
print(count)
""",
                capture=True,
            )
            assert count == "1", count
            rollback = runtime.services.deployments.rollback(actor, active.deployment_id)
            await_value(lambda: repo.get(actor, rollback.deployment_id).state == "ACTIVE")
            await_value(lambda: repo.get(actor, active.deployment_id).state == "RETIRED")
            assert repo.get(actor, active.deployment_id).resources_released
            retained = len(list(directory.glob("serving-*.log")))
            assert retained == 3
            output = {
                "source_commit": digest,
                "topology": "Docker Compose with read-only development mounts",
                "serving": "actual PyTorch trained and evaluated model; local artifact backend",
                "initial": before_fingerprint,
                "after_child_death": replacement_fingerprint,
                "after_container_recreation": fingerprint(
                    active, route, recreated, recreated_process
                ),
                "container_ids_before": compose_ids,
                "container_ids_after": new_ids,
                "http_statuses": [
                    before.status_code,
                    invalid.status_code,
                    after.status_code,
                    post.status_code,
                ],
                "failure_detected_at": detected,
                "first_success_after_crash_at": after_time,
                "after_crash_seconds": after_time - detected,
                "recreate_started_at": recreate_started,
                "first_success_after_recreate_at": recreated_ready,
                "after_recreate_seconds": recreated_ready - recreate_started,
                "physical_process_count_before_rollback": int(count),
                "old_runtime_logs_retained": retained,
                "old_released_after_rollback": True,
                "same_postgresql_postmaster": True,
                "same_execution_lock_inode": True,
            }
            (workspace / "qualified.json").write_text(json.dumps(output, indent=2) + "\n")
            print(
                "Compose restored the authorized SQL route twice. "
                f"Crash {after_time - detected:.2f}s; "
                f"recreation {recreated_ready - recreate_started:.2f}s."
            )
    finally:
        try:
            compose("down", "--timeout", "10")
        finally:
            runtime.database.close()
            with admin.begin() as connection:
                connection.execute(sessions.delete().where(sessions.c.session_id == run_id))
                connection.execute(users.delete().where(users.c.user_id == run_id))
                connection.execute(DropSchema(schema, cascade=True))
            admin.dispose()


if __name__ == "__main__":
    main()
