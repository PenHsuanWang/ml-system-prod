"""Real Compose rendering without accessing a Docker daemon or private inputs."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from bootstrap.init_config import POSTGRES_ROLE_PASSWORDS


@pytest.mark.parametrize("authentication", ["oauth", "token"])
@pytest.mark.parametrize("frontend_first", [False, True])
def test_compose_discovery_identity_is_management_only(tmp_path, authentication, frontend_first):
    root = Path(__file__).resolve().parents[3]
    fixture = tmp_path / "synthetic.json"
    fixture.write_text("{}")
    extraction = tmp_path / "extraction-config"
    catalog = tmp_path / "catalog-config"
    runtime = tmp_path / "runtime"
    for directory in (extraction, catalog, runtime):
        directory.mkdir()
    env = dict(
        os.environ,
        **{
            "ML_DB_PASSWORD": "synthetic-db",
            "MLFLOW_DB_PASSWORD": "synthetic-tracker",
            "ML_MQ_PASSWORD": "synthetic-mq",
            **{key: f"synthetic-{i}" for i, key in enumerate(POSTGRES_ROLE_PASSWORDS)},
            "ML_S3_PASSWORD": "synthetic-objects",
            "APP_JWT_SECRET": "s" * 48,
            "ML_INGESTION_INPUT_DIR": str(tmp_path),
            "ML_DATABRICKS_CONFIG_DIR": str(extraction),
            "ML_RUNTIME_ROOT": str(runtime),
            "ML_FRONTEND_VAR_DIR": str(tmp_path / "ignored-legacy-root"),
            "ML_FRONTEND_CONTRACTS_ROOT": str(tmp_path / "contracts"),
            "ML_DATABRICKS_CLIENT_SECRET_FILE": str(fixture),
            "DATABRICKS_TOKEN": "synthetic-worker-token",
            "ML_CATALOG_CONFIG_DIR": str(catalog),
            "ML_DISCOVERY_CLIENT_SECRET_FILE": str(fixture),
            "ML_DISCOVERY_DATABRICKS_TOKEN": "synthetic-discovery-token",
        },
    )
    command = [
        "docker",
        "compose",
        "--env-file",
        "/dev/null",
        "-f",
        "compose.ml.yaml",
        "-f",
        "compose.ml.ingestion.yaml",
        *(["-f", "compose.ml.frontend.yaml"] if frontend_first else []),
        "-f",
        "compose.ml.databricks.yaml"
        if authentication == "oauth"
        else "compose.ml.databricks-token.yaml",
        "-f",
        "compose.ml.catalog.yaml",
        *(["-f", "compose.ml.frontend.yaml"] if not frontend_first else []),
        "-f",
        "compose.ml.dataset-build.yaml",
        "--profile",
        "*",
        "config",
        "--format",
        "json",
    ]
    result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, check=True)
    model = json.loads(result.stdout)
    services = model["services"]
    assert services["management"]["build"]["target"] == "ingestion"
    assert "DATABRICKS_TOKEN" not in services["management"]["environment"]
    for name, service in services.items():
        if name != "management":
            assert "ML_DISCOVERY_DATABRICKS_TOKEN" not in service.get("environment", {})
            assert not any(
                m.get("target") == "/app/config/catalog" for m in service.get("volumes", [])
            )
    assert "ML_CATALOG_ENABLED" not in services["ingestion-worker"]["environment"]
    assert {s["source"] for s in services["management"]["secrets"]} == {"discovery_client_secret"}
    management = services["management"]
    assert not management.get("ports") and not services["control"].get("ports")
    assert management["command"][management["command"].index("--root-path") + 1] == "/mgmt"
    assert services["frontend"]["ports"][0]["host_ip"] == "127.0.0.1"
    assert not services["frontend"].get("volumes") and not services["frontend"].get("secrets")
    for name in (
        "migrate",
        "management",
        "relay",
        "supervisor",
        "control",
        "gateway",
        "ingestion-worker",
    ):
        mounts = {m["target"]: m for m in services[name]["volumes"]}
        assert mounts["/app/var"]["source"] == str(runtime)
        for directory, target in ((extraction, "databricks"), (catalog, "catalog")):
            if (
                target == "databricks"
                and name in {"management", "ingestion-worker"}
                or name == "management"
            ):
                mount = mounts[f"/app/config/{target}"]
                assert mount["type"] == "bind" and mount["source"] == str(directory)
                assert mount["read_only"] and not mount.get("bind", {}).get(
                    "create_host_path", False
                )
    builder = services["dataset-build-worker"]
    assert not builder.get("secrets")
    assert {m["target"] for m in builder["volumes"]} == {
        "/app/var/datasets",
        "/app/var/executions",
        "/app/var/raw-snapshots",
    }
    for mount in builder["volumes"]:
        child = Path(mount["target"]).name
        assert mount["source"] == str(runtime / child)
        assert bool(mount.get("read_only")) == (child == "raw-snapshots")
