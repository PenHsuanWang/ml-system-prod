"""Adapt projected Kubernetes files to the unchanged production bootstrap contract."""

from __future__ import annotations

import os
import re
import stat
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile


@contextmanager
def projected_directory(root: Path) -> Iterator[int]:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(root, flags)
    try:
        try:
            link = os.readlink("..data", dir_fd=directory)
        except FileNotFoundError:
            yield directory
            return
        if not re.fullmatch(r"\.\.\d{4}(?:_\d{2}){5}\.\d+", link):
            raise ValueError("Invalid Kubernetes projection generation")
        generation = os.open(link, flags, dir_fd=directory)
        try:
            yield generation
        finally:
            os.close(generation)
    finally:
        os.close(directory)


def read_projected(directory: int, name: str, maximum: int) -> bytes:
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid not in {0, os.geteuid()}
            or info.st_mode & 0o022
            or not 0 < info.st_size <= maximum
        ):
            raise ValueError("Projected configuration has invalid ownership, mode or size")
        data = stream.read(maximum + 1)
        if len(data) != info.st_size or os.fstat(stream.fileno()).st_mtime_ns != info.st_mtime_ns:
            raise ValueError("Projected configuration changed during initialization")
        return data


def copy_private(source: Path, destination: Path, maximum: int = 65536) -> None:
    with projected_directory(source.parent) as directory:
        data = read_projected(directory, source.name, maximum)
    publish_private(data, destination, maximum)


def publish_private(data: bytes, destination: Path, maximum: int) -> None:
    if any(path.is_symlink() for path in (destination, *destination.parents)):
        raise ValueError("Private configuration destination links are forbidden")
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    destination.parent.chmod(0o700)
    with NamedTemporaryFile(dir=destination.parent, prefix=".projected-") as staging:
        os.fchmod(staging.fileno(), 0o400)
        staging.write(data)
        staging.flush()
        os.fsync(staging.fileno())
        try:
            os.link(staging.name, destination, follow_symlinks=False)
        except FileExistsError:
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(destination, flags), "rb") as stream:
                info = os.fstat(stream.fileno())
                if (
                    stat.S_ISREG(info.st_mode)
                    and info.st_nlink == 1
                    and info.st_uid == os.geteuid()
                    and stat.S_IMODE(info.st_mode) == 0o400
                    and stream.read(maximum + 1) == data
                ):
                    return
            raise FileExistsError("Private configuration differs; recreate the Pod") from None


def copy_site_configuration(projected_root: Path, private_root: Path) -> None:
    for scope in ("source", "catalog"):
        projected = projected_root / ("site-" + scope)
        if projected.is_dir():
            private = private_root / scope
            for filename in ("connections.json", "policy.json"):
                copy_private(projected / filename, private / filename)
            if (projected / "oauth-secret").exists():
                copy_private(projected / "oauth-secret", private / "oauth-secret")

    from bootstrap.provider_configuration import CAPABILITIES, SECRET_FIELDS, configuration_name

    maximum = 1024 * 1024
    for capability in CAPABILITIES:
        projected = projected_root / ("site-" + capability)
        if not projected.exists() and not projected.is_symlink():
            continue
        provider, scope = capability.split("-")
        private = private_root / "providers" / provider / scope
        metadata = {configuration_name(capability), "policy.json"}
        suffixes = "|".join(field.replace("_", "-") for field in SECRET_FIELDS[provider])
        with projected_directory(projected) as directory:
            names = set(os.listdir(directory))
            if not metadata <= names or len(names) > 514:
                raise ValueError("Invalid projected provider files")
            for name in sorted(names):
                if name in metadata:
                    destination = private / "config" / name
                    limit = maximum
                elif re.fullmatch(rf"secret-(?:0|[1-9]\d{{0,2}})-(?:{suffixes})", name):
                    destination = private / "secrets" / name.removeprefix("secret-")
                    limit = maximum if name.endswith("-ca-file") else 16384
                else:
                    raise ValueError("Unexpected provider projection key")
                publish_private(read_projected(directory, name, limit), destination, limit)


def main() -> None:
    from bootstrap.deployment_entrypoint import (
        configure_runtime_home,
        load_runtime_environment,
        verify_release_revision,
    )

    copy_private(Path("/projected/role/runtime.json"), Path("/run/private/config/runtime.json"))
    copy_private(Path("/projected/ca/ca.crt"), Path("/run/private/config/mlflow-ca.pem"))
    copy_site_configuration(Path("/projected"), Path("/run/private/config"))
    environment = load_runtime_environment(os.environ)
    verify_release_revision(environment)
    configure_runtime_home(environment)
    if os.environ.get("ML_WAIT_FOR_SCHEMA") == "true":
        from src.infrastructure.persistence.ml_database import Database

        database = Database(environment["ML_DATABASE_URL"], runtime_bounds=True)
        try:
            deadline = time.monotonic() + 240
            while True:
                try:
                    database.ready()
                    break
                except Exception:
                    if time.monotonic() >= deadline:
                        raise RuntimeError("Migration schema is not ready") from None
                    time.sleep(2)
        finally:
            database.close()
    print("Production bootstrap configuration validated")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit(
            "Foundation initialization failed; inspect configuration without logging secrets"
        ) from None
