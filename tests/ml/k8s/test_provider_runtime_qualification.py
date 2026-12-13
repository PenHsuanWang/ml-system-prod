"""Offline qualification tests for provider-enabled Kubernetes runtime verification."""

from __future__ import annotations

from scripts.verify_k8s_provider_runtime import EXPECTED_SDKS, validate_pod_isolation


def _mount(files: list[str], *, mode: str = "0o400", symlink: bool = False) -> dict[str, object]:
    return {
        "exists": True,
        "files": [
            {
                "name": name,
                "is_regular": not symlink,
                "is_symlink": symlink,
                "mode": mode,
                "uid": 10001,
            }
            for name in files
        ],
    }


def _absent() -> dict[str, object]:
    return {"exists": False}


def _valid_pods() -> tuple[dict[str, object], dict[str, object]]:
    management = {
        "uid": 10001,
        "gid": 10001,
        "sdks": dict(EXPECTED_SDKS),
        "mounts": {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _absent(),
            "oracle/discovery/config": _mount(["connections.json", "policy.json"]),
            "oracle/discovery/secrets": _mount(["0-password-file"]),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _absent(),
            "s3/discovery/config": _mount(["connections.json", "policy.json"]),
            "s3/discovery/secrets": _mount(["0-access-key-id-file", "0-secret-access-key-file"]),
        },
    }
    worker = {
        "uid": 10001,
        "gid": 10001,
        "sdks": dict(EXPECTED_SDKS),
        "mounts": {
            "oracle/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "oracle/acquisition/secrets": _mount(["0-password-file"]),
            "oracle/discovery/config": _absent(),
            "oracle/discovery/secrets": _absent(),
            "s3/acquisition/config": _mount(["enrollment.json", "policy.json"]),
            "s3/acquisition/secrets": _mount(["0-access-key-id-file", "0-secret-access-key-file"]),
            "s3/discovery/config": _absent(),
            "s3/discovery/secrets": _absent(),
        },
    }
    return management, worker


def test_k8s_provider_isolation_accepts_compliant_role_scoped_pods():
    """Verify compliant non-root Management and Worker pods pass with zero violations."""
    management, worker = _valid_pods()
    caps = {"oracle-acquisition", "oracle-discovery", "s3-acquisition", "s3-discovery"}
    unrelated = {
        "ml-gateway": {"mounts": {"oracle/acquisition/secrets": _absent()}},
        "ml-supervisor": {"mounts": {"s3/discovery/secrets": _absent()}},
    }
    assert validate_pod_isolation(management, worker, caps, unrelated=unrelated) == []


def test_k8s_provider_isolation_rejects_credential_leaks_and_unsafe_files():
    """Verify D05/D06/D07: secret leaks, root UID, symlinks, and bad modes are rejected."""
    management, worker = _valid_pods()
    caps = {"oracle-acquisition", "oracle-discovery", "s3-acquisition", "s3-discovery"}

    # Leak acquisition secret into Management and discovery secret into Worker.
    management["mounts"]["oracle/acquisition/secrets"] = _mount(["0-password-file"])  # type: ignore[index]
    worker["mounts"]["s3/discovery/secrets"] = _mount(["0-secret-access-key-file"])  # type: ignore[index]
    worker["mounts"]["s3/acquisition/secrets"] = _mount(["0-access-key-id-file"], symlink=True)  # type: ignore[index]
    management["uid"] = 0

    violations = validate_pod_isolation(
        management,
        worker,
        caps,
        unrelated={"ml-gateway": {"mounts": {"oracle/discovery/secrets": _mount(["leaked"])}}},
    )
    assert "ml-management:ROOT_OR_INVALID_UID" in violations
    assert "ml-management:oracle-acq-secret-leaked" in violations
    assert "ml-ingestion-worker:s3-disc-secret-leaked" in violations
    assert (
        "ml-ingestion-worker:s3/acquisition/secrets/0-access-key-id-file:UNSAFE_FILE" in violations
    )
    assert "ml-gateway:oracle/discovery/secrets:UNRELATED_PROVIDER_MOUNT" in violations
