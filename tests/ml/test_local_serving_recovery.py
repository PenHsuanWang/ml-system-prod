"""Disposable Serving lifetime and SQL authority regression tests."""

import subprocess
import sys
from dataclasses import replace
from datetime import UTC

import pytest

from src.application.deployments.service import DeploymentController
from src.infrastructure.deployment.local_serving import LocalServingExecutor
from tests.ml.test_model_governance import evidence


def test_dead_serving_child_does_not_leave_active_deployment_permanently_unavailable(
    components, actor, intent, tmp_path, monkeypatch
):
    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "recovery", binding.binding_id, approval.approval_id
    )
    repo = components.deployments
    repo.transition(deployment.deployment_id, "REQUESTED", "STARTING")
    children = []
    spawn = subprocess.Popen

    def disposable(command, **kwargs):
        child = spawn([sys.executable, "-c", "import time; time.sleep(30)"], **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", disposable)
    first = LocalServingExecutor(tmp_path, authority=repo.runtime_guard, startup_timeout=0)
    try:
        first.prepare(deployment)
        repo.transition(deployment.deployment_id, "STARTING", "READY")
        route = repo.activate(deployment)
        active = replace(deployment, state="ACTIVE")
        children[0].kill()
        children[0].wait(timeout=5)
        second = LocalServingExecutor(tmp_path, authority=repo.runtime_guard, startup_timeout=0)
        monkeypatch.setattr(second, "ready", lambda _: False)
        DeploymentController(repo, second).reconcile(active)
        assert len(children) == 2 and children[-1].poll() is None
        assert repo.route(actor.tenant_id, active.endpoint_id) == route
        assert repo.get(actor, active.deployment_id) == active
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)


def test_interrupted_spawn_and_surviving_child_hold_lifetime_across_processes(
    components, actor, intent, tmp_path
):
    from dataclasses import asdict

    from src.domain.ml import canonical_json
    from src.infrastructure.deployment.local_runtime import read_record

    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "recovery", binding.binding_id, approval.approval_id
    )
    snapshot = canonical_json(asdict(deployment))
    # Run each contender in its own process. The first invocation exits without
    # running Python cleanup; its child keeps the inherited lock but writes no marker.
    contender = """
import os, subprocess, sys
from contextlib import nullcontext
from pathlib import Path
from src.domain.deployments.models import Deployment, Route
from src.infrastructure.deployment.local_serving import LocalServingExecutor
from src.infrastructure.deployment import local_serving
import json

root, snapshot, mode = sys.argv[1:]
deployment = Deployment(**json.loads(snapshot))
spawn = subprocess.Popen

if mode == "after-intent":
    local_serving.publish = lambda *args, **kwargs: os._exit(11)
elif mode != "compete":
    deployment = Deployment(**{**json.loads(snapshot), "state": "ACTIVE"})

def interrupted(command, **kwargs):
    if mode == "no-child":
        os._exit(12)
    if mode in {"spawn", "compete"}:
        spawn([sys.executable, "-c", "import time; time.sleep(4)"], **kwargs)
        os._exit(13)
    raise AssertionError("Second process was launched")

subprocess.Popen = interrupted
route = Route(deployment.tenant_id, deployment.endpoint_id, 0, None, None)
LocalServingExecutor(Path(root), authority=lambda *_: nullcontext(route),
                     startup_timeout=60 if mode in {"after-intent", "compete"} else 0
                     ).prepare(deployment)
"""
    command = [sys.executable, "-c", contender, str(tmp_path), snapshot]
    directory = tmp_path / deployment.deployment_id
    assert subprocess.run([*command, "after-intent"], timeout=7).returncode == 11
    assert (directory / "launch.json").exists()
    assert not (directory / "deployment.json").exists()
    assert subprocess.run([*command, "no-child"], timeout=7).returncode == 12
    interrupted = read_record(directory / "instance.json")
    assert interrupted is not None
    assert subprocess.run([*command, "spawn"], timeout=7).returncode == 13
    created = read_record(directory / "instance.json")
    assert created is not None and created != interrupted
    assert not (directory / "process.json").exists()
    contenders = [subprocess.Popen([*command, "contend"]) for _ in range(3)]
    try:
        assert [process.wait(timeout=5) for process in contenders] == [0, 0, 0]
        assert read_record(directory / "instance.json") == created
    finally:
        for process in contenders:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
    # The detached test-owned child exits by itself. Recovery succeeds solely
    # from the lock, even though there was never a process marker to consult.
    import time

    time.sleep(4)
    assert subprocess.run([*command, "no-child"], timeout=7).returncode == 12
    assert read_record(directory / "instance.json") != created

    # Start independent executors on a fresh path, all eligible to launch.
    competition = [sys.executable, "-c", contender, str(tmp_path / "race"), snapshot, "compete"]
    contenders = [subprocess.Popen(competition) for _ in range(3)]
    try:
        assert sorted(process.wait(timeout=5) for process in contenders) == [0, 0, 13]
        race = tmp_path / "race" / deployment.deployment_id
        assert len(list(race.glob("serving-*.log"))) == 1
    finally:
        for process in contenders:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)


def test_sql_authority_serializes_launch_with_activation_and_rejects_stale_recovery(
    components, actor, intent, tmp_path, monkeypatch
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from time import monotonic, sleep

    import pytest
    from sqlalchemy import text

    from src.domain.ml import Conflict

    binding, _, approval = evidence(components, actor, intent)
    service, repo = components.services.deployments, components.deployments
    old = service.create(actor, "race", binding.binding_id, approval.approval_id)
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)
    repo.transition(old.deployment_id, "REQUESTED", "STARTING")
    monkeypatch.setattr(executor, "_launch", lambda *_: None)
    executor.prepare(old)
    repo.transition(old.deployment_id, "STARTING", "READY")
    old_route = repo.activate(old)
    active = repo.get(actor, old.deployment_id)
    next_deploy = service.rollback(actor, old.deployment_id)
    repo.transition(next_deploy.deployment_id, "REQUESTED", "READY")
    entered, leave, activating = Event(), Event(), Event()

    def before_spawn(*_):
        entered.set()
        assert leave.wait(5)

    def activate():
        activating.set()
        return repo.activate(next_deploy)

    monkeypatch.setattr(executor, "_launch", before_spawn)
    with ThreadPoolExecutor(max_workers=2) as pool:
        recovering = pool.submit(executor.prepare, active)
        try:
            assert entered.wait(5)
            rollout = pool.submit(activate)
            assert activating.wait(5)
            assert not rollout.done()
            if repo.db.engine.dialect.name == "postgresql":
                with repo.db.engine.connect() as observer:
                    deadline = monotonic() + 3
                    while monotonic() < deadline:
                        blocked = observer.execute(
                            text("""
                            SELECT EXISTS (
                                SELECT FROM pg_stat_activity
                                WHERE datname = current_database()
                                  AND query LIKE 'UPDATE endpoint_routes%'
                                  AND cardinality(pg_blocking_pids(pid)) > 0
                            )
                        """)
                        ).scalar_one()
                        if blocked:
                            break
                        observer.rollback()
                        sleep(0.02)
                    else:
                        pytest.fail("PostgreSQL did not observe activation waiting on the route")
        finally:
            leave.set()
        recovering.result(timeout=5)
        assert rollout.result(timeout=5).revision == old_route.revision + 1
    with pytest.raises(Conflict, match="no longer authorized"):
        executor.prepare(active)

    # Retirement reserves capacity until physical stop is proven, and the
    # retired logical deployment cannot start again through a stale snapshot.
    retiring = repo.get(actor, old.deployment_id)
    assert retiring.state == "RETIRING" and not retiring.resources_released
    DeploymentController(repo, executor).reconcile(retiring)
    assert repo.get(actor, old.deployment_id).resources_released
    with pytest.raises(Conflict, match="no longer authorized"):
        executor.prepare(active)


def test_legacy_no_child_proof_is_distinct_from_unknown_foreign_owner(
    components, actor, intent, tmp_path, monkeypatch
):
    import os

    from src.infrastructure.deployment.local_runtime import PROTOCOL, publish_record, read_record

    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "legacy", binding.binding_id, approval.approval_id
    )
    repo = components.deployments
    repo.transition(deployment.deployment_id, "REQUESTED", "STARTING")
    directory = tmp_path / deployment.deployment_id
    directory.mkdir(mode=0o700)
    (directory / "deployment.json").write_text(deployment.spec_json)
    launch = {"spec_digest": deployment.spec_digest}
    publish_record(directory / "launch.json", launch)
    process_path = directory / "process.json"
    publish_record(process_path, {"host": "other-container", "pid": os.getpid()})
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)
    launched = []
    monkeypatch.setattr(executor, "_launch", lambda *args: launched.append(args))
    executor.prepare(deployment)
    assert not launched
    assert not executor.retire(deployment)
    assert read_record(directory / "launch.json") == launch
    assert process_path.is_file()

    # A separate legacy installation whose trusted launcher recorded that
    # Popen never created a child may safely enroll without external stop proof.
    root = tmp_path / "proven"
    executor = LocalServingExecutor(root, authority=repo.runtime_guard)
    monkeypatch.setattr(executor, "_launch", lambda *args: launched.append(args))
    proven = root / deployment.deployment_id
    proven.mkdir(mode=0o700)
    (proven / "deployment.json").write_text(deployment.spec_json)
    publish_record(proven / "launch.json", launch)
    (proven / "launch-failed").write_text("No child was created")
    executor.prepare(deployment)
    assert len(launched) == 1
    assert read_record(proven / "legacy-launch.json") == launch
    assert read_record(proven / "launch.json")["protocol"] == PROTOCOL


def test_active_with_no_ownership_evidence_keeps_capacity_and_does_not_launch(
    components, actor, intent, tmp_path, monkeypatch
):
    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "missing-runtime-store", binding.binding_id, approval.approval_id
    )
    repo = components.deployments
    repo.transition(deployment.deployment_id, "REQUESTED", "READY")
    route = repo.activate(deployment)
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)

    def forbidden_launch(*_):
        raise AssertionError("An empty execution directory cannot prove an ACTIVE runtime stopped")

    monkeypatch.setattr(executor, "_launch", forbidden_launch)
    active = repo.get(actor, deployment.deployment_id)
    DeploymentController(repo, executor).reconcile(active)
    assert not (tmp_path / active.deployment_id / "launch.json").exists()
    assert repo.get(actor, active.deployment_id) == active and not active.resources_released
    assert repo.route(actor.tenant_id, active.endpoint_id) == route


@pytest.mark.parametrize("state", ["FAILED", "RETIRING"])
def test_verified_legacy_enrolment_allows_retirement_to_release_capacity(
    components, actor, intent, tmp_path, state
):
    from time import time

    from src.infrastructure.deployment.local_runtime import PROTOCOL, publish_record

    binding, _, approval = evidence(components, actor, intent)
    service = components.services.deployments
    repo = components.deployments
    legacy = service.create(actor, "legacy-retirement", binding.binding_id, approval.approval_id)
    if state == "FAILED":
        assert repo.fence(legacy)
    else:
        repo.transition(legacy.deployment_id, "REQUESTED", "READY")
        repo.activate(legacy)
        replacement = service.create(
            actor, legacy.endpoint_id, binding.binding_id, approval.approval_id
        )
        repo.transition(replacement.deployment_id, "REQUESTED", "READY")
        repo.activate(replacement)
    terminal = repo.get(actor, legacy.deployment_id)
    assert terminal.state == state
    directory = tmp_path / legacy.deployment_id
    directory.mkdir(mode=0o700)
    original = {"spec_digest": legacy.spec_digest}
    launch = directory / "launch.json"
    publish_record(launch, original)
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)
    controller = DeploymentController(repo, executor)
    controller.reconcile(terminal)
    assert not repo.get(actor, legacy.deployment_id).resources_released

    # Simulate offline enrollment after independently verified termination.
    # This fixture never had a process, so the stable inode is safe to enroll.
    lock = directory / "lifetime.lock"
    lock.touch(mode=0o600, exist_ok=True)
    info = lock.stat()
    publish_record(directory / "legacy-launch.json", original)
    publish_record(
        launch,
        {
            **original,
            "protocol": PROTOCOL,
            "lock_inode": [info.st_dev, info.st_ino],
            "created_at": time(),
        },
    )
    controller.reconcile(terminal)
    retired = repo.get(actor, legacy.deployment_id)
    assert retired.resources_released
    assert retired.state == ("RETIRED" if state == "RETIRING" else "FAILED")


def test_interrupted_candidate_respects_original_rollout_deadline(
    components, actor, intent, tmp_path, monkeypatch
):
    from time import time

    import pytest

    from src.domain.ml import Conflict
    from src.infrastructure.deployment.local_runtime import publish_record, read_record

    binding, _, approval = evidence(components, actor, intent)
    deployment = components.services.deployments.create(
        actor, "rollout-budget", binding.binding_id, approval.approval_id
    )
    repo = components.deployments
    repo.transition(deployment.deployment_id, "REQUESTED", "STARTING")
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)
    launch_attempts = []
    monkeypatch.setattr(executor, "_launch", lambda *args: launch_attempts.append(args))
    executor.prepare(deployment)
    launch_path = tmp_path / deployment.deployment_id / "launch.json"
    record = read_record(launch_path)
    assert record is not None
    publish_record(launch_path, {**record, "created_at": time() - 61})
    with pytest.raises(Conflict, match="before its deadline"):
        executor.prepare(deployment)
    assert len(launch_attempts) == 1


@pytest.mark.parametrize("expiration", ["before_probe", "in_probe", "in_activation"])
def test_late_replacement_candidate_cannot_activate_or_release_live_child(
    components, actor, intent, tmp_path, monkeypatch, expiration
):
    from time import time

    import httpx

    from src.domain.deployments.identity import serving_identity
    from src.domain.ml import Conflict
    from src.infrastructure.deployment.local_runtime import (
        INSTANCE_HEADER,
        publish_record,
        read_record,
    )

    binding, _, approval = evidence(components, actor, intent)
    candidate = components.services.deployments.create(
        actor, "late-replacement", binding.binding_id, approval.approval_id
    )
    repo = components.deployments
    repo.transition(candidate.deployment_id, "REQUESTED", "STARTING")
    route = repo.route(actor.tenant_id, candidate.endpoint_id)
    executor = LocalServingExecutor(tmp_path, authority=repo.runtime_guard)
    controller = DeploymentController(repo, executor, rollout_deadline=executor.rollout_deadline)
    directory = tmp_path / candidate.deployment_id
    initial = directory / "instance.json"
    enrolment = directory / "launch.json"
    children = []
    spawn = subprocess.Popen

    def disposable(command, **kwargs):
        child = spawn([sys.executable, "-c", "import time; time.sleep(30)"], **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", disposable)
    try:
        executor.prepare(candidate)
        children[0].kill()
        children[0].wait(timeout=5)
        record = read_record(initial)
        publish_record(initial, {**record, "created_at": time() - 6})
        executor.prepare(candidate)
        assert len(children) == 2 and children[-1].poll() is None
        replacement, launch = read_record(initial), read_record(enrolment)
        assert replacement["runtime_id"] != record["runtime_id"]

        def expire():
            publish_record(enrolment, {**launch, "created_at": time() - 61})

        def probe(*args, **kwargs):
            if expiration == "in_probe":
                expire()
            return httpx.Response(
                200,
                headers={INSTANCE_HEADER: replacement["runtime_id"]},
                json={
                    **serving_identity(candidate),
                    "ready": True,
                    "tenant_id": candidate.tenant_id,
                },
            )

        if expiration == "before_probe":
            expire()
        monkeypatch.setattr(httpx, "get", probe)
        if expiration == "in_activation":
            # The health and controller checks pass. Advance only the SQL
            # activation clock to model lock contention inside the transaction.
            monkeypatch.setattr(
                "src.infrastructure.persistence.ml_deployments.time",
                lambda: launch["created_at"] + executor.startup_timeout,
            )
            controller.reconcile(repo.get(actor, candidate.deployment_id))
            assert repo.get(actor, candidate.deployment_id).state == "FAILED"
            assert repo.route(actor.tenant_id, candidate.endpoint_id).revision == route.revision + 1
        else:
            with pytest.raises(Conflict, match="before its deadline"):
                controller.reconcile(repo.get(actor, candidate.deployment_id))
            assert repo.route(actor.tenant_id, candidate.endpoint_id) == route
            assert repo.fence(candidate)
        failed = repo.get(actor, candidate.deployment_id)
        controller.reconcile(failed)
        assert len(children) == 2 and children[-1].poll() is None
        assert not repo.get(actor, candidate.deployment_id).resources_released
        assert repo.route(actor.tenant_id, candidate.endpoint_id).deployment_id is None

        children[-1].kill()
        children[-1].wait(timeout=5)
        controller.reconcile(failed)
        assert repo.get(actor, candidate.deployment_id).resources_released
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)


def test_real_serving_and_gateway_recover_same_approved_sql_route(
    components, actor, intent, monkeypatch, tmp_path
):
    import json
    import os
    import secrets
    import socket
    import time
    from datetime import datetime, timedelta
    from pathlib import Path
    from uuid import uuid4

    import httpx
    import jwt
    import pytest
    from pymongo import MongoClient

    from src.domain.ml import Conflict
    from src.infrastructure.deployment.endpoints import LocalEndpointResolver
    from src.infrastructure.deployment.local_runtime import publish, publish_record, read_record
    from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository

    mongo_uri = os.getenv("ML_TEST_SERVING_MONGO_URI")
    if not mongo_uri:
        message = (
            "Set ML_TEST_SERVING_MONGO_URI to a disposable MongoDB for authenticated TCP recovery"
        )
        if os.getenv("ML_REQUIRE_SERVING_RECOVERY") == "1":
            pytest.fail(message)
        pytest.skip(message)
    settings, repo = components.settings, components.deployments
    mongo_name, secret = "recovery_" + uuid4().hex, secrets.token_hex(32)
    env = {
        "APP_MONGO_URI": mongo_uri,
        "APP_MONGO_DATABASE": mongo_name,
        "APP_JWT_SECRET": secret,
        "ML_DATABASE_URL": settings.database_url,
        "ML_ARTIFACT_ROOT": str(settings.artifact_root),
        "ML_DATASET_ROOT": str(settings.dataset_root),
        "ML_EXECUTION_ROOT": str(settings.execution_root),
        "ML_DEPLOYMENT_ROLE": "gateway",
        "HTTP_PROXY": "http://127.0.0.1:1",
        "HTTPS_PROXY": "http://127.0.0.1:1",
        "ALL_PROXY": "http://127.0.0.1:1",
        "NO_PROXY": "",
        "no_proxy": "",
        "ML_LOG_LEVEL": "INFO",
    }
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    owner = components.services.training.submit(actor, "recovery-training", intent)
    components.supervisor().execute(SQLOutboxRepository(components.database).lease(1)[0].command)
    job = components.training.get(owner.job_id)
    assert job.state == "SUCCEEDED"
    binding = components.registry.get_model(actor, job.model_binding_id)
    (evaluation,) = components.registry.list_evaluations(binding.binding_id)
    assert evaluation.decision == "APPROVED_BY_POLICY"
    approval = components.services.registry.approve(
        actor, binding.binding_id, evaluation.evaluation_id, "dev"
    )
    requested = components.services.deployments.create(
        actor, "recovery", binding.binding_id, approval.approval_id
    )

    root = settings.execution_root / "serving"
    executor = LocalServingExecutor(root, authority=repo.runtime_guard)
    restarted = LocalServingExecutor(root, authority=repo.runtime_guard)
    controller = DeploymentController(repo, executor, rollout_deadline=executor.rollout_deadline)
    resolver = LocalEndpointResolver(root)
    gateway = None
    mongo = MongoClient(mongo_uri, serverSelectionTimeoutMS=3000)
    try:
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=5)
        mongo[mongo_name].identity_users.insert_one(
            {
                "_id": actor.actor_id,
                "tenant_id": actor.tenant_id,
                "active": True,
                "permissions": ["ml:predict"],
            }
        )
        mongo[mongo_name].identity_sessions.insert_one(
            {
                "_id": "disposable-session",
                "user_id": actor.actor_id,
                "tenant_id": actor.tenant_id,
                "revoked": False,
                "jti": "test-only",
                "expires_at": expires,
            }
        )
        token = jwt.encode(
            {
                "sub": actor.actor_id,
                "tenant": actor.tenant_id,
                "session": "disposable-session",
                "jti": "test-only",
                "exp": expires,
                "iat": now,
                "iss": "backend",
                "aud": "backend-api",
            },
            secret,
            algorithm="HS256",
        )
        with socket.socket() as listener, (tmp_path / "gateway.log").open("wb") as log:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            gateway_port = listener.getsockname()[1]
            gateway = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "uvicorn",
                    "bootstrap.ml_gateway:create_app",
                    "--factory",
                    "--fd",
                    str(listener.fileno()),
                ],
                stdout=log,
                stderr=subprocess.STDOUT,
                pass_fds=(listener.fileno(),),
            )

        def await_condition(operation, seconds=25):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                try:
                    value = operation()
                    if value:
                        return value
                except httpx.TransportError:
                    pass
                time.sleep(0.2)
            pytest.fail("Disposable Serving recovery exceeded its test deadline")

        def activate(candidate):
            deployment = repo.get(actor, candidate.deployment_id)
            if deployment.state == "ACTIVE":
                return deployment
            controller.reconcile(deployment)
            return None

        with httpx.Client(
            base_url=f"http://127.0.0.1:{gateway_port}",
            trust_env=False,
            timeout=1,
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            await_condition(lambda: client.get("/health/ready").status_code == 200)
            active = await_condition(lambda: activate(requested))
            route = repo.route(actor.tenant_id, active.endpoint_id)
            initial = resolver.instance(active)
            child = executor._processes[active.deployment_id]
            directory = root / active.deployment_id
            endpoint = "/api/v1/prediction/predict"
            payload = {
                "endpoint_id": active.endpoint_id,
                "instances": [{"features": {"sensor_a": 1.0, "sensor_b": 1.0}}],
            }
            before = client.post(endpoint, json=payload)
            assert before.status_code == 200, before.text
            assert before.json()["provenance"]["model_version"] == binding.version
            recovered_controller = DeploymentController(repo, restarted)
            recovered_controller.reconcile(active)
            assert resolver.instance(active) == initial and not restarted._processes

            launch_path = directory / "launch.json"
            launch = read_record(launch_path)
            historical_launch = {**launch, "created_at": time.time() - executor.startup_timeout - 1}
            publish_record(launch_path, historical_launch)
            child.kill()
            child.wait(timeout=5)
            failure_detected_at = time.time()
            invalid = client.post(endpoint, json=payload)
            assert invalid.status_code == 503
            with pytest.raises(Conflict, match="specification digest mismatch"):
                recovered_controller.reconcile(replace(active, spec_json="{}"))
            assert not restarted._processes
            recovery_started_at = time.time()

            def recover():
                recovered_controller.reconcile(active)
                current = resolver.instance(active)
                return current if current != initial and restarted.ready(active) else None

            recovered = await_condition(recover)
            runtime_ready_at = time.time()
            result = client.post(endpoint, json=payload)
            first_successful_at = time.time()
            assert result.status_code == 200, result.text
            assert result.json()["provenance"] == before.json()["provenance"]
            assert result.headers["x-request-id"] == result.json()["request_id"]
            assert repo.route(actor.tenant_id, active.endpoint_id) == route
            assert repo.get(actor, active.deployment_id) == active
            assert read_record(launch_path) == historical_launch
            replacement = restarted._processes[active.deployment_id]
            assert replacement.poll() is None and child.poll() is not None
            assert replacement.pid != child.pid and recovered.runtime_id != initial.runtime_id
            recovered_controller.reconcile(active)
            assert restarted._processes[active.deployment_id] is replacement
            assert (directory / f"serving-{initial.runtime_id}.log").is_file()
            assert (directory / f"serving-{recovered.runtime_id}.log").is_file()
            instance_path = directory / "instance.json"
            local_instance = read_record(instance_path)
            assert local_instance is not None
            try:
                publish(instance_path, b'{"private-marker":')
                corrupted = client.post(endpoint, json=payload)
                assert corrupted.status_code == 503 and "private-marker" not in corrupted.text
            finally:
                publish_record(instance_path, local_instance)
            # Exercise authorized rollback followed by retirement from an executor
            # without the original parent's Popen reference.
            rollback = components.services.deployments.rollback(actor, active.deployment_id)
            await_condition(lambda: activate(rollback))
            retiring = repo.get(actor, active.deployment_id)
            assert retiring.state == "RETIRING" and not retiring.resources_released
            marker = directory / "process.json"
            saved = read_record(marker)
            assert saved is not None
            with subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(10)"]
            ) as unrelated:
                try:
                    # A stale marker naming another live local PID cannot
                    # authorize a signal or release the old reservation.
                    publish_record(marker, {**saved, "pid": unrelated.pid})
                    controller.reconcile(retiring)
                    assert unrelated.poll() is None and replacement.poll() is None
                    assert not repo.get(actor, active.deployment_id).resources_released
                    publish_record(marker, {**saved, "pid_namespace": "pid:[0]"})
                    controller.reconcile(retiring)
                    assert replacement.poll() is None
                    assert not repo.get(actor, active.deployment_id).resources_released
                finally:
                    publish_record(marker, saved)
                    unrelated.kill()
            controller.reconcile(retiring)
            assert replacement.wait(timeout=5) is not None
            retired = repo.get(actor, active.deployment_id)
            assert retired.state == "RETIRED" and retired.resources_released
            evidence_file = os.getenv("ML_TEST_SERVING_RECOVERY_EVIDENCE")
            if evidence_file:
                Path(evidence_file).write_text(
                    json.dumps(
                        {
                            "dialect": components.database.engine.dialect.name,
                            "deployment_id": active.deployment_id,
                            "tenant_id": active.tenant_id,
                            "endpoint_id": active.endpoint_id,
                            "generation": active.generation,
                            "binding_id": binding.binding_id,
                            "approval_id": approval.approval_id,
                            "model_version": binding.version,
                            "spec_digest": active.spec_digest,
                            "manifest_digest": binding.manifest_digest,
                            "route_revision_before_and_after": route.revision,
                            "initial_runtime_id": initial.runtime_id,
                            "initial_pid": child.pid,
                            "new_runtime_id": recovered.runtime_id,
                            "new_pid": replacement.pid,
                            "prediction_status": [
                                before.status_code,
                                invalid.status_code,
                                result.status_code,
                            ],
                            "failure_detected_at": failure_detected_at,
                            "recovery_started_at": recovery_started_at,
                            "runtime_created_at": recovered.created_at,
                            "runtime_ready_at": runtime_ready_at,
                            "first_successful_prediction_at": first_successful_at,
                            "recovery_duration_seconds": first_successful_at - failure_detected_at,
                            "legacy_log_pruned": False,
                            "retirement_confirmed": True,
                        },
                        indent=2,
                    )
                    + "\n"
                )
    finally:
        for child in [*executor._processes.values(), *restarted._processes.values(), gateway]:
            if child is not None:
                if child.poll() is None:
                    child.kill()
                child.wait(timeout=5)
        mongo.drop_database(mongo_name)
        mongo.close()
