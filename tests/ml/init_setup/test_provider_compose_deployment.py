"""Compose host qualification for generated provider profiles."""

import os
import shutil
from pathlib import Path

import pytest

from bootstrap.init_config import build_plan
from bootstrap.init_providers import load_providers
from bootstrap.provider_configuration import CAPABILITIES, configuration_name, provider_environment
from scripts.verify_init_compose import ROOT, compose_command, render
from tests.ml.ingestion.multi_source_fixture import write_private_json


@pytest.mark.parametrize("active", [*((cap,) for cap in CAPABILITIES), CAPABILITIES])
def test_imported_providers_render_only_role_scoped_mounts(spec, files, approved, publish, active):
    selection, manifest = approved
    write_private_json(manifest, {cap: selection[cap] for cap in active})
    spec.manage_provider_selection = True
    spec.providers = load_providers(spec.private, files, manifest)
    plan = build_plan(spec, files)
    for filename in plan.compose_files:
        shutil.copyfile(ROOT / filename, spec.project / filename)
    publish(spec, files, plan)
    services = render(compose_command(), spec.project, plan.env_files, plan.compose_files)[
        "services"
    ]
    for name, service in services.items():
        mounts = {item["target"]: item for item in service.get("volumes", [])}
        for cap in CAPABILITIES:
            env = provider_environment(cap)
            root = Path(
                next(path for key, path in env.items() if key.endswith("_POLICY_FILE"))
            ).parents[1]
            config = mounts.get(str(root / "config"))
            secret = mounts.get(str(root / "secrets"))
            active_role = cap in active and (
                name == "management" or name == "ingestion-worker" and cap.endswith("acquisition")
            )
            has_secret = active_role and (name == "ingestion-worker" or cap.endswith("discovery"))
            assert bool(config) == active_role
            assert bool(secret) == has_secret
            if active_role:
                assert env.items() <= service["environment"].items()
                assert config["read_only"] and not config["bind"].get("create_host_path", False)
                config_path = Path(config["source"])
                assert {path.name for path in config_path.iterdir()} == {
                    configuration_name(cap),
                    "policy.json",
                }
                assert config_path.stat().st_mode & 0o777 == 0o700
                assert service["user"] == f"{os.geteuid()}:{os.getegid()}"
            if has_secret:
                assert secret["read_only"] and not secret["bind"].get("create_host_path", False)
                assert all(
                    path.stat().st_mode & 0o777 == 0o600 and path.stat().st_uid == os.geteuid()
                    for path in Path(secret["source"]).iterdir()
                )


def test_native_provider_on_prebuilt_external_without_databricks(
    external, files, approved, publish
):
    selection, manifest = approved
    write_private_json(manifest, selection)
    external.connections = None
    external.manage_provider_selection = True
    external.providers = load_providers(external.private, files, manifest)
    plan = build_plan(external, files)
    for filename in plan.compose_files:
        shutil.copyfile(ROOT / filename, external.project / filename)
    publish(external, files, plan)
    services = render(compose_command(), external.project, plan.env_files, plan.compose_files)[
        "services"
    ]
    assert "mlflow" not in services
    for role in ("management", "ingestion-worker"):
        service = services[role]
        assert "build" not in service
        assert service["image"] == external.environment["ML_RELEASE_IMAGE"]
        assert service["environment"]["ML_DATABRICKS_ENABLED"] == "false"
        assert service["environment"]["ML_ORACLE_ENABLED"] == "true"
        assert service["environment"]["ML_S3_ENABLED"] == "true"
    assert "DATABRICKS_TOKEN" not in plan.outputs[external.project / ".env.ml.production"].decode()
