"""Negative regression tests for the Compose provider runtime verifier (DIE-PR06-FIX F02)."""

from __future__ import annotations

import copy
from types import SimpleNamespace
from typing import Any
from urllib.parse import quote_plus, unquote

import httpx
import pytest

from scripts.qualify_provider_compose_runtime import (
    EXPECTED_SDK_PINS,
    MINIO_DISCOVERY_KEYS,
    _require_disposable_image_provenance,
    _verify_catalog_only_apis,
    _verify_catalog_only_topology,
    _verify_minio_discovery,
    _verify_minio_reader,
    sanitized_env,
    validate_compose_isolation,
)


def _s3_transport(*, fault=None):
    sizes = {key: index for index, key in enumerate(MINIO_DISCOVERY_KEYS, 1)}
    virtual = "equipment/virtual space/"
    dirs = ["equipment/folder marker/", "equipment/folder+marker/", virtual]
    direct = [
        key
        for key in sizes
        if key.startswith("equipment/") and "/" not in key.removeprefix("equipment/")
    ]
    seen = set()
    cursors = {}

    def record(key):
        return {"key": key, "size": sizes[key]}

    def serve(request):
        actor = request.headers["Authorization"]
        assert actor in {"Bearer fixture", "Bearer peer"}
        params = dict(request.url.params)
        assert params.pop("bucket") == "fixture-bucket"
        route = request.url.path.removeprefix("/api/v1/catalog/native/s3/reader/")
        seen.add(route)
        if route == "object":
            key = params["key"]
            if key == virtual:
                return httpx.Response(200, json={"status": "not_visible", "item": None})
            if key == "equipment-other/private.parquet":
                return httpx.Response(403, json={"code": "FORBIDDEN"})
            item = record(key)
            if fault == "lookup":
                item["key"] = unquote(item["key"]).replace(" ", "+")
            return httpx.Response(200, json={"status": "found", "item": item})
        cursor = params.pop("cursor", None)
        context = (route, actor, params)
        start = 0
        if cursor:
            prior, offset = cursors[cursor]
            if prior != context:
                previous_route, previous_actor, previous_query = prior
                if previous_route != route:
                    mismatch = (
                        "browse_to_search" if previous_route == "objects" else "search_to_browse"
                    )
                elif previous_actor != actor:
                    mismatch = "search_actor"
                elif previous_query["prefix"] != params["prefix"]:
                    mismatch = "browse_directory" if route == "objects" else "search_directory"
                elif previous_query["limit"] != params["limit"]:
                    mismatch = "browse_limit" if route == "objects" else "search_limit"
                else:
                    mismatch = "search_prefix"
                if fault == mismatch:
                    return httpx.Response(200, json={"objects": []})
                return httpx.Response(422, json={"code": "SCHEMA_MISMATCH"})
            start = offset
        prefix = params["prefix"]
        limit = int(params.get("limit", "25"))
        if route == "objects":
            data = (
                direct
                if prefix == "equipment/"
                else (["scope +/trace file.parquet"] if prefix == "scope +/" else [prefix])
            )
        else:
            data = [
                key
                for key in sizes
                if key.startswith(prefix + params["name_prefix"])
                and "/" not in key.removeprefix(prefix)
            ]
        more = start + limit < len(data)
        next_cursor = None
        if more:
            next_cursor = str(len(cursors)).rjust(43, "x")
            cursors[next_cursor] = (context, start + limit)
        return httpx.Response(
            200,
            json={
                "objects": [record(key) for key in data[start : start + limit]],
                "prefixes": dirs
                if route == "objects" and prefix == "equipment/" and start == 0
                else [],
                "has_more": more,
                "next_cursor": next_cursor,
            },
        )

    return serve, seen, len(direct)


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "lookup",
        "browse_to_search",
        "search_to_browse",
        "search_actor",
        "browse_directory",
        "search_directory",
        "browse_limit",
        "search_limit",
        "search_prefix",
    ],
)
def test_minio_discovery_verifier_reads_all_three_management_operations(fault):
    serve, seen, count = _s3_transport(fault=fault)
    with httpx.Client(transport=httpx.MockTransport(serve), base_url="http://test") as client:
        headers = {"Authorization": "Bearer fixture"}
        peer = {"Authorization": "Bearer peer"}
        if fault:
            with pytest.raises(AssertionError):
                _verify_minio_discovery(client, headers, peer)
        else:
            evidence = _verify_minio_discovery(client, headers, peer)
            assert evidence["verified_object_identities"] == count + 1
            assert evidence["fresh_and_continued_reads_after_denial"]
            assert len(evidence["cursor_context_denials"]) == 8
            assert seen == {"objects", "object", "objects/search"}


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "head_object",
        "get_object",
        "list_object_versions",
        "sibling",
        "missing",
        "transport",
        "wrong_code",
        "http_404",
    ],
)
def test_minio_reader_rejects_false_denials_and_unexpected_access(fault):
    from botocore.exceptions import ClientError, EndpointConnectionError

    key = "equipment/trace file.parquet"
    closed = []
    calls = []

    def positive(bucket, prefix, **unused):
        if prefix == "equipment/":
            return {
                "EncodingType": "url",
                "IsTruncated": False,
                "Contents": [] if fault == "missing" else [{"Key": quote_plus(key, safe="/")}],
            }
        return denied("sibling")

    def denied(operation, **params):
        calls.append(operation)
        if fault == operation:
            return {"Body": SimpleNamespace(close=lambda: closed.append(True))}
        if operation == "get_object":
            assert params["Key"] == key
            if fault == "transport":
                raise EndpointConnectionError(endpoint_url="https://fixture.invalid")
        code = "InvalidAccessKeyId" if fault == "wrong_code" else "AccessDenied"
        status = 404 if fault == "http_404" else 403
        raise ClientError(
            {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}, operation
        )

    reader = SimpleNamespace(
        list_objects_v2=lambda Bucket, Prefix, **kw: positive(Bucket, Prefix, **kw),
        **{
            op: (lambda op=op, **params: denied(op, **params))
            for op in ("head_object", "get_object", "list_object_versions")
        },
    )
    if fault:
        with pytest.raises(EndpointConnectionError if fault == "transport" else AssertionError):
            _verify_minio_reader(reader, [key])
        if fault == "get_object":
            assert closed == [True]
        if fault == "missing":
            assert not calls
    else:
        assert len(_verify_minio_reader(reader, [key])["denials"]) == 5


@pytest.mark.parametrize("fault", [None, "worker", "flag", "mount", "image", "previous_container"])
def test_catalog_only_runtime_rejects_contaminated_workload(fault):
    config = {
        "services": {
            "management": {
                "environment": {
                    "ML_INGESTION_ENABLED": "false",
                    "ML_CATALOG_ORACLE_ENABLED": "true",
                    "ML_CATALOG_S3_ENABLED": "true",
                },
                "volumes": [
                    {"target": f"/run/private/config/providers/{name}/discovery/{kind}"}
                    for name in ("oracle", "s3")
                    for kind in ("config", "secrets")
                ],
            }
        }
    }
    management = {
        "ingestion_explicitly_disabled": True,
        "image_id": "expected",
        "container_id": "new",
        "env_keys": [],
    }
    running = {"postgres", "management"}
    if fault == "worker":
        running.add("ingestion-worker")
    elif fault == "flag":
        management["ingestion_explicitly_disabled"] = False
    elif fault == "mount":
        config["services"]["management"]["volumes"].append(
            {"target": "/run/private/config/providers/s3/acquisition/secrets"}
        )
    elif fault == "image":
        management["image_id"] = "other"
    elif fault == "previous_container":
        management["container_id"] = "old"
    if fault:
        with pytest.raises(AssertionError):
            _verify_catalog_only_topology(
                config, running, management, expected_image_id="expected", former_management="old"
            )
    else:
        _verify_catalog_only_topology(
            config, running, management, expected_image_id="expected", former_management="old"
        )


@pytest.mark.parametrize(
    "fault", [None, "extra_permission", "mutation_response", "changed_rows", "lookup"]
)
def test_catalog_only_api_checks_are_mandatory(fault):
    import json

    s3, _, _ = _s3_transport(fault="lookup" if fault == "lookup" else None)
    root = "/api/v1/catalog/native"
    identities = {
        actor: {"tenant_id": "tenant", "user_id": actor, "password": "fixture"}
        for actor in ("catalog_reader", "manager", "data_scientist")
    }
    witnesses = iter([{"datasets": [0]}, {"datasets": [int(fault == "changed_rows")]}])

    def serve(request):
        path = request.url.path
        auth = request.headers.get("Authorization")
        if path == "/health/ready":
            return httpx.Response(200, json={"ready": True})
        if path.endswith("/identity/login"):
            actor = json.loads(request.content)["username"]
            return httpx.Response(
                200,
                json={
                    "access_token": {
                        "catalog_reader": "fixture",
                        "manager": "peer",
                        "data_scientist": "unprivileged",
                    }[actor]
                },
            )
        if path.endswith("/identity/me"):
            perms = ["ml.catalog.read"] + (
                ["ml.source.manage"] if fault == "extra_permission" else []
            )
            return httpx.Response(
                200, json={"permissions": perms, "user_id": "catalog_reader", "tenant_id": "tenant"}
            )
        if path.endswith("/platform/capabilities"):
            return httpx.Response(200, json={"items": [{"id": "catalog"}]})
        if path == f"{root}/providers":
            if auth != "Bearer fixture":
                return httpx.Response(403 if auth else 401)
            return httpx.Response(200, json={"databricks": False, "oracle": True, "s3": True})
        if path.endswith("/connections"):
            return httpx.Response(200, json=["reader"])
        if path.endswith("/buckets"):
            return httpx.Response(200, json=["fixture-bucket"])
        if path.endswith("/prefixes"):
            return httpx.Response(200, json=["fixture/", "scope +/", "equipment/"])
        if path.startswith("/api/v1/ingestion/"):
            return httpx.Response(
                201 if fault == "mutation_response" and request.method == "POST" else 404
            )
        return s3(request)

    with httpx.Client(base_url="http://test", transport=httpx.MockTransport(serve)) as client:

        def verify():
            return _verify_catalog_only_apis(
                client,
                identities=identities,
                live_minio=True,
                read_business_state=lambda: next(witnesses),
            )

        if fault:
            with pytest.raises(AssertionError):
                verify()
        else:
            evidence = verify()
            assert evidence["permissions"] == ["ml.catalog.read"]
            assert evidence["business_records_unchanged"] == ["datasets"]
            assert all("?" not in event["path"] for event in evidence["requests"])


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


@pytest.mark.parametrize("residual", [None, "container", "timeout"])
def test_owned_project_cleanup_is_only_verified_by_observation(monkeypatch, residual):
    from subprocess import CompletedProcess

    from scripts import qualify_provider_compose_runtime as runner

    seen = []

    def run(command, timeout):
        seen.append(command)
        if command[-1] == "name=^/owned-minio$":
            if residual == "timeout":
                return None
            return CompletedProcess(command, 0, stdout="opaque_id" if residual else "")
        return CompletedProcess(command, 0, stdout="")

    monkeypatch.setattr(runner, "_cleanup_command", run)
    passed, reasons = runner._verify_project_cleanup("owned-project", "owned-minio")
    assert passed is (residual is None)
    assert bool(reasons) is (residual is not None)
    assert len(seen) == 4
    assert all("owned-" in " ".join(command) for command in seen)
    assert all("rm" not in command for command in seen)
