"""Private Linux execution metadata shared by Local Serving, Control and Gateway."""

import json
import os
import re
import stat
from pathlib import Path
from typing import Any
from uuid import uuid4

from src.domain.ml import Unavailable, canonical_json

INSTANCE_HEADER = "x-ml-serving-instance"
PROTOCOL = "local-flock-v1"
MAX_METADATA_BYTES = 65536


def private_directory(path: Path) -> None:
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise Unavailable("Serving execution directory is not private")


def read_file(path: Path) -> bytes | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        raise Unavailable("Local Serving metadata is unreadable") from None
    try:
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
                raise Unavailable("Local Serving metadata is not a trusted file")
            value = stream.read(MAX_METADATA_BYTES + 1)
            if len(value) > MAX_METADATA_BYTES:
                raise Unavailable("Local Serving metadata is too large")
            return value
    except OSError:
        raise Unavailable("Local Serving metadata is unreadable") from None


def read_record(path: Path) -> dict[str, Any] | None:
    data = read_file(path)
    if data is None:
        return None
    try:
        value = json.loads(data)
    except (ValueError, RecursionError):
        raise Unavailable("Invalid local Serving metadata") from None
    if not isinstance(value, dict):
        raise Unavailable("Invalid local Serving metadata")
    return value


def publish(path: Path, data: bytes, *, exclusive: bool = False) -> None:
    temporary = path.with_name("." + uuid4().hex + ".tmp")
    try:
        with os.fdopen(
            os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
        ) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        if exclusive:
            os.link(temporary, path)
        else:
            temporary.replace(path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        temporary.unlink(missing_ok=True)


def publish_record(path: Path, value: dict[str, Any], *, exclusive: bool = False) -> None:
    publish(path, canonical_json(value).encode(), exclusive=exclusive)


def valid_runtime_id(value: object) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{32}", value) is not None


def network_scope() -> tuple[str, str]:
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    return boot, os.readlink("/proc/self/ns/net")


def inode(fd: int) -> tuple[int, int]:
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def holds_lifetime_lock(pid: int, fd: int) -> bool:
    info = Path(f"/proc/{pid}/fdinfo/{fd}").read_text()
    return any(
        re.match(r"lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s", line) for line in info.splitlines()
    )
