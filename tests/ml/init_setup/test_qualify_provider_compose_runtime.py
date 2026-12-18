"""Negative regression tests for the Compose provider runtime verifier (DIE-PR06-FIX F02)."""

from __future__ import annotations

import copy
from typing import Any
from urllib.parse import unquote

import httpx
import pytest

from scripts.qualify_provider_compose_runtime import (
    EXPECTED_SDK_PINS,
    MINIO_DISCOVERY_KEYS,
    _require_disposable_image_provenance,
    _verify_minio_discovery,
    sanitized_env,
    validate_compose_isolation,
)


@pytest.mark.parametrize("corrupt_lookup", [True, False])
def test_minio_discovery_verifier_reads_all_three_management_operations(corrupt_lookup):
    sizes = {key: index for index, key in enumerate(MINIO_DISCOVERY_KEYS, 1)}
    virtual = "equipment/virtual space/"
    dirs = ["equipment/folder marker/", "equipment/folder+marker/", virtual]
    direct = [
        key
        for key in sizes
        if key.startswith("equipment/") and "/" not in key.removeprefix("equipment/")
    ]
    seen = set()

    def record(key):
        return {"key": key, "size": sizes[key]}

    def serve(request):
        params = request.url.params
        assert request.headers["Authorization"] == "Bearer fixture"
        assert params["bucket"] == "fixture-bucket"
        route = request.url.path.removeprefix("/api/v1/catalog/native/s3/reader/")
        seen.add(route)
        if route == "objects":
            if params["prefix"] == "scope +/":
                return httpx.Response(200, json={"objects": [record("scope +/trace file.parquet")]})
            if params["prefix"] in dirs[:2]:
                return httpx.Response(200, json={"objects": [record(params["prefix"])]})
            page = int(params.get("cursor", "B0")[1:])
            current = direct[page : page + 2]
            cursor = f"B{page + 2}" if page + 2 < len(direct) else None
            return httpx.Response(
                200,
                json={
                    "objects": [record(key) for key in current],
                    "prefixes": dirs if page == 0 else [],
                    "next_cursor": cursor,
                },
            )
        if route == "objects/search":
            cursor = params.get("cursor", "S0")
            if cursor.startswith("B"):
                return httpx.Response(422)
            key = params["prefix"] + params["name_prefix"]
            results = [name for name in sizes if name.startswith(key)]
            if "limit" not in params:
                assert results == [key]
            start = int(cursor[1:])
            more = start + 1 < len(results)
            return httpx.Response(
                200,
                json={
                    "objects": [record(name) for name in results[start : start + 1]],
                    "has_more": more,
                    "next_cursor": f"S{start + 1}" if more else None,
                },
            )
        assert route == "object"
        key = params["key"]
        if key == virtual:
            return httpx.Response(200, json={"status": "not_visible", "item": None})
        if key == "equipment-other/private.parquet":
            return httpx.Response(403)
        item = record(key)
        if corrupt_lookup:
            item["key"] = unquote(item["key"]).replace(" ", "+")
        return httpx.Response(200, json={"status": "found", "item": item})

    with httpx.Client(transport=httpx.MockTransport(serve), base_url="http://test") as client:
        headers = {"Authorization": "Bearer fixture"}
        if corrupt_lookup:
            with pytest.raises(AssertionError):
                _verify_minio_discovery(client, headers)
        else:
            evidence = _verify_minio_discovery(client, headers)
            assert evidence["verified_object_identities"] == len(direct) + 1
            assert seen == {"objects", "object", "objects/search"}


@pytest.mark.parametrize("mutable", ["server", "client", None])
def test_strict_minio_requires_immutable_server_and_client(mutable):
    server = "minio/minio@" + "sha256:" + "1" * 64
    client = "minio/mc@" + "sha256:" + "2" * 64
    if mutable is None:
        _require_disposable_image_provenance(server, client)
    else:
        with pytest.raises(ValueError, match="digest-pinned"):
            _require_disposable_image_provenance(
                "minio/minio:latest" if mutable == "server" else server,
                "minio/mc:latest" if mutable == "client" else client,
            )


def _mount(
    files: list[str],
    *,
    uid: int = 10001,
    mode: str = "0o600",
    symlink: bool = False,
    readable: bool = True,
    dir_mode: str = "0o700",
    dir_uid: int = 10001,
    path_has_symlink: bool = False,
    derived_required_files: list[str] | None = None,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "exists": True,
        "dir_mode": dir_mode,
        "dir_uid": dir_uid,
        "path_has_symlink": path_has_symlink,
        "writable": False,
        "files": [
            {
                "name": name,
                "is_regular": not symlink,
                "is_symlink": symlink,
                "mode": mode,
                "uid": uid,
                "gid": uid,
                "readable": readable,
            }
            for name in files
        ],
    }
    if derived_required_files is not None:
        entry["derived_required_files"] = derived_required_files
    return entry


def _absent() -> dict[str, Any]:
    return {"exists": False}


def _compliant_compose_state() -> dict[str, Any]:
    uid = 10001
    mgmt = {
        "uid": uid,
        "gid": uid,
        "sdks": dict(EXPECTED_SDK_PINS),
        "mounts": {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _absent(),
            "oracle/discovery/config": _mount(["connections.json", "policy.json"]),
            "oracle/discovery/secrets": _mount(
                ["0-password-file"], derived_required_files=["0-password-file"]
            ),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _absent(),
            "s3/discovery/config": _mount(["connections.json", "policy.json"]),
            "s3/discovery/secrets": _mount(
                ["0-access-key-id-file", "0-secret-access-key-file"],
                derived_required_files=["0-access-key-id-file", "0-secret-access-key-file"],
            ),
        },
    }
    worker = {
        "uid": uid,
        "gid": uid,
        "sdks": dict(EXPECTED_SDK_PINS),
        "mounts": {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _mount(
                ["0-password-file"], derived_required_files=["0-password-file"]
            ),
            "oracle/discovery/config": _absent(),
            "oracle/discovery/secrets": _absent(),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _mount(
                ["0-access-key-id-file", "0-secret-access-key-file"],
                derived_required_files=["0-access-key-id-file", "0-secret-access-key-file"],
            ),
            "s3/discovery/config": _absent(),
            "s3/discovery/secrets": _absent(),
        },
    }
    mgmt_docker_mounts = [
        {"Type": "bind", "Destination": f"/run/private/config/providers/{k}", "RW": False}
        for k, v in mgmt["mounts"].items()
        if v["exists"]
    ]
    worker_docker_mounts = [
        {"Type": "bind", "Destination": f"/run/private/config/providers/{k}", "RW": False}
        for k, v in worker["mounts"].items()
        if v["exists"]
    ]
    unrelated = {
        "postgres": {
            "mounts": [{"Type": "volume", "Destination": "/var/lib/postgresql/data", "RW": True}],
            "env_keys": ["POSTGRES_DB", "POSTGRES_USER"],
        }
    }
    return {
        "uid": uid,
        "mgmt": mgmt,
        "worker": worker,
        "mgmt_docker_mounts": mgmt_docker_mounts,
        "worker_docker_mounts": worker_docker_mounts,
        "unrelated": unrelated,
    }


def test_compose_isolation_accepts_compliant_state():
    """Verify compliant non-root mounts, private files, and unrelated service isolation pass."""
    s = _compliant_compose_state()
    violations = validate_compose_isolation(
        s["mgmt"],
        s["worker"],
        expected_uid=s["uid"],
        expected_gid=s["uid"],
        management_docker_mounts=s["mgmt_docker_mounts"],
        worker_docker_mounts=s["worker_docker_mounts"],
        unrelated_containers=s["unrelated"],
    )
    assert violations == []


@pytest.mark.parametrize(
    ("fault", "expected_fragment"),
    [
        ("writable_docker_mount", "management:oracle/discovery/secrets:WRITABLE_DOCKER_MOUNT"),
        ("wrong_uid", "management:UID_MISMATCH"),
        (
            "wrong_file_owner",
            "ingestion-worker:oracle/acquisition/secrets/0-password-file:WRONG_FILE_OWNER",
        ),
        (
            "unsafe_file_mode",
            "ingestion-worker:oracle/acquisition/secrets/0-password-file:UNSAFE_FILE_MODE",
        ),
        ("unsafe_dir_mode", "management:oracle/discovery/secrets:UNSAFE_DIR_MODE"),
        (
            "symlink_file",
            "ingestion-worker:s3/acquisition/secrets/0-access-key-id-file:UNSAFE_FILE",
        ),
        (
            "empty_secret_dir",
            "ingestion-worker:oracle/acquisition/secrets:EMPTY_REQUIRED_SECRET_DIR",
        ),
        (
            "missing_config_file",
            "management:oracle/acquisition/config/policy.json:MISSING_REQUIRED_FILE",
        ),
        ("acq_secret_in_mgmt", "management:oracle/acquisition/secrets:SECRET_LEAKED"),
        ("disc_secret_in_worker", "ingestion-worker:s3/discovery/secrets:SECRET_LEAKED"),
        (
            "unrelated_mount_leak",
            "postgres:/run/private/config/providers/oracle/acquisition/secrets:UNRELATED_PROVIDER_MOUNT",
        ),
        ("unrelated_env_leak", "postgres:ML_ORACLE_ENABLED:UNRELATED_PROVIDER_ENV"),
        ("missing_unrelated", "UNRELATED_SERVICES:MISSING_ISOLATION_OBSERVATION"),
    ],
)
def test_compose_isolation_fails_closed_on_every_f02_negative_case(fault, expected_fragment):
    """Verify FIX09, FIX10 & FIX14: mount, mode, owner, inventory, and isolation faults fail."""
    s = copy.deepcopy(_compliant_compose_state())

    if fault == "writable_docker_mount":
        for m in s["mgmt_docker_mounts"]:
            if m["Destination"].endswith("oracle/discovery/secrets"):
                m["RW"] = True
    elif fault == "wrong_uid":
        s["mgmt"]["uid"] = 0
    elif fault == "wrong_file_owner":
        s["worker"]["mounts"]["oracle/acquisition/secrets"]["files"][0]["uid"] = 0
    elif fault == "unsafe_file_mode":
        s["worker"]["mounts"]["oracle/acquisition/secrets"]["files"][0]["mode"] = "0o644"
    elif fault == "unsafe_dir_mode":
        s["mgmt"]["mounts"]["oracle/discovery/secrets"]["dir_mode"] = "0o755"
    elif fault == "symlink_file":
        entry = s["worker"]["mounts"]["s3/acquisition/secrets"]["files"][0]
        entry["is_symlink"] = True
        entry["is_regular"] = False
    elif fault == "empty_secret_dir":
        s["worker"]["mounts"]["oracle/acquisition/secrets"]["files"] = []
    elif fault == "missing_config_file":
        s["mgmt"]["mounts"]["oracle/acquisition/config"]["files"] = [
            f
            for f in s["mgmt"]["mounts"]["oracle/acquisition/config"]["files"]
            if f["name"] != "policy.json"
        ]
    elif fault == "acq_secret_in_mgmt":
        s["mgmt"]["mounts"]["oracle/acquisition/secrets"] = _mount(["0-password-file"])
    elif fault == "disc_secret_in_worker":
        s["worker"]["mounts"]["s3/discovery/secrets"] = _mount(["0-secret-access-key-file"])
    elif fault == "unrelated_mount_leak":
        s["unrelated"]["postgres"]["mounts"].append(
            {
                "Type": "bind",
                "Destination": "/run/private/config/providers/oracle/acquisition/secrets",
                "RW": False,
            }
        )
    elif fault == "unrelated_env_leak":
        s["unrelated"]["postgres"]["env_keys"].append("ML_ORACLE_ENABLED")
    elif fault == "missing_unrelated":
        s["unrelated"] = {}

    violations = validate_compose_isolation(
        s["mgmt"],
        s["worker"],
        expected_uid=s["uid"],
        expected_gid=s["uid"],
        management_docker_mounts=s["mgmt_docker_mounts"],
        worker_docker_mounts=s["worker_docker_mounts"],
        unrelated_containers=s["unrelated"],
    )
    assert any(expected_fragment in v for v in violations), violations


def test_sanitized_env_strips_inherited_compose_ml_and_cloud_overrides():
    """Verify inherited Compose, ML, AWS, Databricks, and DIE variables are stripped."""
    cleaned = sanitized_env(
        {
            "PATH": "/usr/bin",
            "ML_ORACLE_ENABLED": "true",
            "COMPOSE_PROJECT_NAME": "polluted",
            "AWS_SECRET_ACCESS_KEY": "ambient",
            "DATABRICKS_TOKEN": "ambient",
            "MLFLOW_TRACKING_URI": "http://polluted",
        }
    )
    assert cleaned == {"PATH": "/usr/bin"}
