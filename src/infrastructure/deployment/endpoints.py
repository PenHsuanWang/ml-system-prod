"""Controller-owned endpoint discovery; no Kubernetes token is needed by Gateway."""

import math
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID

from src.domain.deployments.identity import deployment_spec
from src.domain.deployments.models import Deployment
from src.domain.ml import Conflict, Unavailable
from src.infrastructure.deployment.local_runtime import (
    PROTOCOL,
    network_scope,
    read_record,
    valid_runtime_id,
)


def resource_name(deployment: Deployment) -> str:
    return "ml-serve-" + UUID(deployment.deployment_id).hex


class KubernetesEndpointResolver:
    def __init__(self, namespace: str) -> None:
        if re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", namespace) is None:
            raise ValueError("Invalid Serving namespace")
        self.namespace = namespace

    def resolve(self, deployment: Deployment) -> str:
        deployment_spec(deployment)
        return f"http://{resource_name(deployment)}.{self.namespace}.svc:8001"


@dataclass(frozen=True)
class LocalInstance:
    address: str
    runtime_id: str | None
    created_at: float


class LocalEndpointResolver:
    def __init__(self, root: Path) -> None:
        self.root = root

    def instance(self, deployment: Deployment) -> LocalInstance:
        resource_name(deployment)  # Validate path identity before accessing local files.
        deployment_spec(deployment)
        directory = self.root / deployment.deployment_id
        if directory.is_symlink():
            raise Unavailable("Local Serving execution directory is invalid")
        record = read_record(directory / "instance.json")
        if record is None:
            raise Unavailable("Local Serving instance is missing")
        address = record.get("address")
        if not isinstance(address, str):
            raise Conflict("Invalid local Serving address")
        match = re.fullmatch(r"http://127[.]0[.]0[.]1:([1-9][0-9]{0,4})", address)
        if not match or int(match[1]) > 65535:
            raise Conflict("Invalid local Serving address")
        stamp = record.get("created_at", 0)
        if type(stamp) not in {int, float} or not 0 <= stamp < math.inf:
            raise Unavailable("Invalid local Serving instance timestamp")
        runtime_id = record.get("runtime_id")
        launch = read_record(directory / "launch.json")
        if runtime_id is not None or (launch and "protocol" in launch):
            if (
                not valid_runtime_id(runtime_id)
                or record.get("spec_digest") != deployment.spec_digest
                or not launch
                or launch.get("protocol") != PROTOCOL
                or launch.get("spec_digest") != deployment.spec_digest
            ):
                raise Unavailable("Local Serving instance identity is invalid")
            try:
                lock = (directory / "lifetime.lock").lstat()
                if (
                    not stat.S_ISREG(lock.st_mode)
                    or lock.st_nlink != 1
                    or launch.get("lock_inode") != [lock.st_dev, lock.st_ino]
                ):
                    raise Unavailable("Local Serving instance lifetime identity is invalid")
                if (record.get("boot_id"), record.get("network_namespace")) != network_scope():
                    raise Unavailable("Local Serving network namespace does not match")
            except OSError:
                raise Unavailable("Local Serving network namespace is unavailable") from None
        return LocalInstance(address, runtime_id, float(stamp))

    def resolve(self, deployment: Deployment) -> str:
        return self.instance(deployment).address
