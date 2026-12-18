"""Recover local Serving through a Linux lifetime lock inherited by the child."""

import fcntl
import logging
import os
import select
import signal
import socket
import stat
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx

from src.domain.deployments.identity import deployment_spec, matches_identity
from src.domain.deployments.models import Deployment, Route
from src.domain.ml import Conflict, Unavailable
from src.infrastructure.deployment.endpoints import LocalEndpointResolver, resource_name
from src.infrastructure.deployment.local_runtime import (
    INSTANCE_HEADER,
    PROTOCOL,
    holds_lifetime_lock,
    inode,
    network_scope,
    private_directory,
    publish,
    publish_record,
    read_file,
    read_record,
    valid_runtime_id,
)
from src.infrastructure.execution.local_process import process_identity
from src.infrastructure.mlflow.environment import network_environment, serving_authentication
from src.infrastructure.serving.materializer import BundleMaterializer

logger = logging.getLogger(__name__)
Authority = Callable[[Deployment, bool], AbstractContextManager[Route]]


class LocalServingExecutor:
    def __init__(
        self,
        root: Path,
        *,
        authority: Authority,
        startup_timeout: int = 60,
        reader_materializer: BundleMaterializer | None = None,
    ) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.authority = authority
        self.startup_timeout = startup_timeout
        self._reader_materializer = reader_materializer
        self._processes: dict[str, subprocess.Popen[bytes]] = {}
        self._ready_runtime: dict[str, str] = {}
        self._legacy_blocked: set[str] = set()

    @staticmethod
    def _legacy_no_child(
        directory: Path, launch: dict[str, Any] | None, deployment: Deployment
    ) -> bool:
        return (
            launch is not None
            and "protocol" not in launch
            and launch.get("spec_digest") == deployment.spec_digest
            and read_file(directory / "launch-failed") == b"No child was created"
            and read_record(directory / "process.json") is None
        )

    @contextmanager
    def _lifetime(
        self,
        directory: Path,
        deployment: Deployment,
    ) -> Iterator[tuple[int, bool]]:
        path = directory / "lifetime.lock"
        fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            info = os.fstat(fd)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_nlink != 1
                or info.st_uid != os.geteuid()
                or info.st_mode & 0o077
            ):
                raise Unavailable("Invalid local Serving lifetime lock")
            locked = True
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                locked = False
            # Re-read the enrolment after attempting the lock. A concurrent
            # controller may have completed enrolment while we were opening it.
            launch = read_record(directory / "launch.json")
            current = path.lstat()
            if (current.st_dev, current.st_ino) != inode(fd):
                raise Unavailable("Local Serving lifetime lock inode changed")
            if (
                launch
                and "protocol" in launch
                and (
                    launch.get("protocol") != PROTOCOL
                    or launch.get("spec_digest") != deployment.spec_digest
                    or launch.get("lock_inode") != list(inode(fd))
                )
            ):
                raise Unavailable("Local Serving lifetime enrolment does not match")
            yield fd, locked
        finally:
            # Never LOCK_UN: the serving child inherits this open file description.
            os.close(fd)

    def rollout_deadline(self, deployment: Deployment) -> float | None:
        if deployment.state == "ACTIVE":
            return None
        resource_name(deployment)
        directory = self.root / deployment.deployment_id
        if directory.is_symlink():
            raise Unavailable("Local Serving execution directory is invalid")
        launch = read_record(directory / "launch.json")
        if launch is None or launch.get("protocol") != PROTOCOL:
            return None
        now = time.time()
        started = launch.get("created_at")
        if (
            not isinstance(started, (float, int))
            or isinstance(started, bool)
            or not 0 <= started <= now
        ):
            raise Unavailable("Invalid local Serving launch timestamp")
        deadline = float(started) + self.startup_timeout
        if now >= deadline:
            raise Conflict("Serving rollout did not become ready before its deadline")
        return deadline

    def prepare(self, deployment: Deployment) -> None:
        resource_name(deployment)
        spec = deployment_spec(deployment)
        directory = self.root / deployment.deployment_id
        try:
            private_directory(directory)
            with self._lifetime(directory, deployment) as (fd, locked):
                self.rollout_deadline(deployment)
                if not locked:
                    return
                launch = read_record(directory / "launch.json")
                enrolled = launch is not None and launch.get("protocol") == PROTOCOL
                old_spec = read_file(directory / "deployment.json")
                if old_spec is not None and old_spec != deployment.spec_json.encode():
                    raise Unavailable("Persisted Serving specification does not match")
                if not enrolled and not self._legacy_no_child(directory, launch, deployment):
                    if (
                        deployment.state == "ACTIVE"
                        or launch is not None
                        or old_spec is not None
                        or any(
                            read_file(directory / name) is not None
                            for name in ("instance.json", "process.json", "launch-failed")
                        )
                    ):
                        # A legacy process may still be usable. Probe it through
                        # full readiness, but this lock cannot authorize replacement.
                        if deployment.deployment_id not in self._legacy_blocked:
                            self._legacy_blocked.add(deployment.deployment_id)
                            logger.warning(
                                "Local Serving runtime ownership requires qualification",
                                extra={
                                    "event": "deployment.recovery.blocked",
                                    "error_code": (
                                        "LEGACY_OWNER_UNKNOWN"
                                        if launch or old_spec
                                        else "RUNTIME_OWNER_UNKNOWN"
                                    ),
                                },
                            )
                        return
                previous = self._processes.get(deployment.deployment_id)
                if previous is not None:
                    previous.poll()
                now = time.time()
                prior = read_record(directory / "instance.json")
                if enrolled and prior is not None:
                    stamp = prior.get("created_at")
                    if (
                        not isinstance(stamp, (float, int))
                        or isinstance(stamp, bool)
                        or not 0 <= stamp <= now
                    ):
                        raise Unavailable("Invalid local Serving instance timestamp")
                    if now - stamp < min(5, self.startup_timeout):
                        return
                reader = self._reader_materializer
                prefetch = reader is not None and spec["artifact_ref"].startswith("runs:/")
                with self.authority(deployment, False) as route:
                    if not enrolled:
                        if launch is not None:
                            publish_record(directory / "legacy-launch.json", launch)
                        publish_record(
                            directory / "launch.json",
                            {
                                "protocol": PROTOCOL,
                                "spec_digest": deployment.spec_digest,
                                "lock_inode": list(inode(fd)),
                                "created_at": now,
                            },
                            exclusive=launch is None,
                        )
                    if old_spec is None:
                        publish(
                            directory / "deployment.json",
                            deployment.spec_json.encode(),
                            exclusive=True,
                        )
                    if spec.get("runtime_image_digest") != os.environ.get(
                        "ML_IMAGE_DIGEST", "unqualified-development"
                    ) or spec.get("runtime_code_revision", "development") != os.environ.get(
                        "ML_CODE_REVISION", "development"
                    ):
                        raise Unavailable("Local Serving runtime qualification does not match")
                    if not prefetch:
                        self._launch_authorized(deployment, directory, fd, route)
                        return

                # Keep the physical reservation, release SQL locks during the bounded
                # download, then fence the launch again against current SQL authority.
                assert reader is not None
                deadline = self.rollout_deadline(deployment) or now + self.startup_timeout
                reader.materialize(spec["artifact_ref"], spec["manifest_digest"], deadline=deadline)
                with self.authority(deployment, False) as route:
                    self.rollout_deadline(deployment)
                    if time.time() >= deadline:
                        raise Unavailable("Prepared Serving bundle exceeded the startup deadline")
                    self._launch_authorized(deployment, directory, fd, route)
        except OSError:
            raise Conflict("Serving process could not be prepared") from None

    def _launch_authorized(
        self, deployment: Deployment, directory: Path, fd: int, route: Route
    ) -> None:
        runtime_id = uuid4().hex
        logger.info(
            "Local Serving lifetime ownership acquired",
            extra={
                "event": "deployment.recovery.ownership_acquired",
                "runtime_id": runtime_id,
                "route_revision": route.revision,
            },
        )
        self._launch(deployment, directory, fd, runtime_id)

    def _launch(self, deployment: Deployment, directory: Path, fd: int, runtime_id: str) -> None:
        runtime_home = directory / "home"
        private_directory(runtime_home)
        spec = directory / "deployment.json"
        permitted = {
            "PATH",
            "PYTHONPATH",
            "LANG",
            "LD_LIBRARY_PATH",
            "ML_ARTIFACT_ROOT",
            "ML_TRACKING_URI",
            "MLFLOW_TRACKING_URI",
            "ML_TRACKER_BACKEND",
            "ML_MODEL_ENVIRONMENT",
            "ML_IMAGE_DIGEST",
            "ML_CODE_REVISION",
            "ML_LOG_LEVEL",
            "APP_JWT_SECRET",
            "APP_JWT_ISSUER",
            "APP_JWT_AUDIENCE",
            "ML_PREDICTION_TIMEOUT_SECONDS",
            "OTEL_EXPORTER_OTLP_ENDPOINT",
            "OTEL_EXPORTER_OTLP_HEADERS",
        }
        environment = {key: value for key, value in os.environ.items() if key in permitted}
        if serving_identity_url := os.environ.get("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL"):
            environment["APP_IDENTITY_DATABASE_URL"] = serving_identity_url
        environment.update(network_environment(os.environ))
        if self._reader_materializer is None:
            environment.update(serving_authentication(os.environ))
        else:
            environment["ML_ARTIFACT_ROOT"] = str(self._reader_materializer.local_root)
            environment["ML_SERVING_PREPARED_BUNDLE"] = "1"
        environment.update(
            HOME=str(runtime_home),
            ML_DEPLOYMENT_SPEC_PATH=str(spec),
            ML_DEPLOYMENT_SPEC_DIGEST=deployment.spec_digest,
            ML_DEPLOYMENT_ROLE="serving",
            ML_SERVING_EXECUTION_DIRECTORY=str(directory),
            OMP_NUM_THREADS="1",
            MKL_NUM_THREADS="1",
            OPENBLAS_NUM_THREADS="1",
        )
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            boot, namespace = network_scope()
            publish_record(
                directory / "instance.json",
                {
                    "address": f"http://127.0.0.1:{listener.getsockname()[1]}",
                    "created_at": time.time(),
                    "runtime_id": runtime_id,
                    "spec_digest": deployment.spec_digest,
                    "boot_id": boot,
                    "network_namespace": namespace,
                },
            )
            # Preserve incident logs. Only this lock owner may prune managed log files.
            logs = sorted(
                (
                    p
                    for p in directory.glob("serving-*.log")
                    if valid_runtime_id(p.stem.removeprefix("serving-")) and not p.is_symlink()
                ),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
            for old in logs[4:]:
                old.unlink()
            logfile = directory / f"serving-{runtime_id}.log"
            with os.fdopen(
                os.open(logfile, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb"
            ) as stream:
                self._processes[deployment.deployment_id] = subprocess.Popen(
                    [
                        sys.executable,
                        "-m",
                        "bootstrap.ml_serving",
                        "--fd",
                        str(listener.fileno()),
                        "--lifetime-fd",
                        str(fd),
                        "--runtime-id",
                        runtime_id,
                    ],
                    env=environment,
                    stdin=subprocess.DEVNULL,
                    stdout=stream,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                    pass_fds=(fd, listener.fileno()),
                )
        logger.info(
            "Local Serving process created",
            extra={
                "event": (
                    "deployment.recovery.started"
                    if deployment.state == "ACTIVE"
                    else "deployment.runtime.created"
                ),
                "runtime_id": runtime_id,
                "deployment_id": deployment.deployment_id,
                "generation": deployment.generation,
            },
        )

    def ready(self, deployment: Deployment) -> bool:
        self.rollout_deadline(deployment)
        resource_name(deployment)
        directory = self.root / deployment.deployment_id
        if directory.is_symlink():
            raise Unavailable("Local Serving execution directory is invalid")
        launch = read_record(directory / "launch.json")
        if read_record(directory / "instance.json") is None:
            if launch is not None and launch.get("protocol") != PROTOCOL:
                raise Conflict("Legacy Serving launch ownership requires qualification")
            return False
        resolver = LocalEndpointResolver(self.root)
        instance = resolver.instance(deployment)
        started = time.monotonic()
        code = "READINESS_NOT_CONFIRMED"
        try:
            response = httpx.get(
                instance.address + "/health/ready",
                timeout=2,
                trust_env=False,
                follow_redirects=False,
            )
            actual = response.json()
            ready = (
                response.status_code == 200
                and isinstance(actual, dict)
                and actual.get("ready") is True
                and actual.get("tenant_id") == deployment.tenant_id
                and matches_identity(deployment, actual)
                and response.headers.get(INSTANCE_HEADER) == instance.runtime_id
            )
        except (httpx.HTTPError, ValueError) as error:
            ready = False
            code = (
                "UPSTREAM_TIMEOUT"
                if isinstance(error, httpx.TimeoutException)
                else "READINESS_REQUEST_FAILED"
                if isinstance(error, httpx.HTTPError)
                else "READINESS_RESPONSE_INVALID"
            )
        if ready:
            with self.authority(deployment, False) as route:
                if resolver.instance(deployment) != instance:
                    return False
                self.rollout_deadline(deployment)
                if (
                    deployment.state == "ACTIVE"
                    and instance.runtime_id is not None
                    and self._ready_runtime.get(deployment.deployment_id) != instance.runtime_id
                ):
                    self._ready_runtime[deployment.deployment_id] = instance.runtime_id
                    logger.info(
                        "Active local Serving runtime verified ready",
                        extra={
                            "event": "deployment.recovery.ready",
                            "runtime_id": instance.runtime_id,
                            "route_revision": route.revision,
                            "elapsed_ms": (time.time() - instance.created_at) * 1000,
                        },
                    )
            return True
        logger.debug(
            "Serving readiness remains unconfirmed",
            extra={
                "deployment_id": deployment.deployment_id,
                "generation": deployment.generation,
                "phase": "readiness",
                "event": "deployment.runtime.readiness_pending",
                "error_code": code,
                "elapsed_ms": (time.monotonic() - started) * 1000,
            },
        )
        self.rollout_deadline(deployment)
        if time.time() - instance.created_at > self.startup_timeout:
            raise Conflict("Serving startup did not become ready")
        return False

    def address(self, deployment_id: str) -> str:
        # Retain the operator convenience method for existing trusted callers.
        from uuid import UUID

        UUID(deployment_id)
        record = read_record(self.root / deployment_id / "instance.json")
        address = record.get("address") if record is not None else None
        if not isinstance(address, str):
            raise Unavailable("Local Serving instance is missing")
        return address

    def retire(self, deployment: Deployment) -> bool:
        resource_name(deployment)
        directory = self.root / deployment.deployment_id
        try:
            private_directory(directory)
            launch = read_record(directory / "launch.json")
            if not launch or launch.get("protocol") != PROTOCOL:
                return self._legacy_no_child(directory, launch, deployment)
            with self._lifetime(directory, deployment) as (fd, locked):
                with self.authority(deployment, True):
                    if locked:
                        process = self._processes.pop(deployment.deployment_id, None)
                        self._ready_runtime.pop(deployment.deployment_id, None)
                        if process is not None:
                            process.poll()
                        return True
                    pidfd = self._request_stop(directory, fd)
            if pidfd is None:
                return False
            try:
                poller = select.poll()
                poller.register(pidfd, select.POLLIN)
                if not poller.poll(40000):
                    try:
                        signal.pidfd_send_signal(pidfd, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    if not poller.poll(5000):
                        return False
            finally:
                os.close(pidfd)
            # A signal, pidfd exit or PID absence alone cannot release capacity.
            with self._lifetime(directory, deployment) as (_, locked):
                with self.authority(deployment, True):
                    if locked:
                        process = self._processes.pop(deployment.deployment_id, None)
                        self._ready_runtime.pop(deployment.deployment_id, None)
                        if process is not None:
                            process.poll()
                    return locked
        except (OSError, Unavailable, Conflict):
            return False

    @staticmethod
    def _request_stop(directory: Path, fd: int) -> int | None:
        saved = read_record(directory / "process.json")
        instance = read_record(directory / "instance.json")
        if not saved or not instance or not valid_runtime_id(instance.get("runtime_id")):
            return None
        pid, inherited = saved.get("pid"), saved.get("lifetime_fd")
        if (
            saved.get("runtime_id") != instance["runtime_id"]
            or type(pid) is not int
            or not 1 < pid <= 2_147_483_647
            or type(inherited) is not int
            or not 3 <= inherited <= 2_147_483_647
            or saved.get("pid_namespace") != os.readlink("/proc/self/ns/pid")
        ):
            return None
        pidfd = os.pidfd_open(pid)
        keep = False
        try:
            actual = process_identity(pid)
            held = Path(f"/proc/{pid}/fd/{inherited}").stat()
            if (
                not actual
                or actual.get("state") == "Z"
                or actual["boot_id"] != saved.get("boot_id")
                or not isinstance(saved.get("start_ticks"), str)
                or actual["start_ticks"] != saved["start_ticks"]
                or os.readlink(f"/proc/{pid}/ns/pid") != saved["pid_namespace"]
                or (held.st_dev, held.st_ino) != inode(fd)
                or not holds_lifetime_lock(pid, inherited)
            ):
                return None
            signal.pidfd_send_signal(pidfd, signal.SIGTERM)
            keep = True
            return pidfd
        finally:
            if not keep:
                os.close(pidfd)
