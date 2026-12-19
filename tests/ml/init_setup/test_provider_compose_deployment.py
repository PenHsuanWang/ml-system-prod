"""Compose host qualification for generated provider profiles."""

import os
import shutil
from pathlib import Path

import pytest

from bootstrap.deployment_cli import preflight
from bootstrap.init_config import build_plan
from bootstrap.init_files import PrivateFiles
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
    model = render(
        compose_command(), external.project, plan.env_files, plan.compose_files, inputs={}
    )
    services = model["services"]
    assert "mlflow" not in services
    for role in ("management", "ingestion-worker"):
        service = services[role]
        assert "build" not in service
        assert service["image"] == external.environment["ML_RELEASE_IMAGE"]
        assert service["environment"]["ML_DATABRICKS_ENABLED"] == "false"
        assert service["environment"]["ML_ORACLE_ENABLED"] == "true"
        assert service["environment"]["ML_S3_ENABLED"] == "true"
    assert "DATABRICKS_TOKEN" not in plan.outputs[external.project / ".env.ml.production"].decode()

    receipt = preflight(
        model,
        {
            "Os": "linux",
            "Architecture": "amd64",
            "RepoDigests": [external.environment["ML_RELEASE_IMAGE"]],
            "Config": {
                "Labels": {
                    "org.opencontainers.image.revision": external.environment["ML_CODE_REVISION"]
                }
            },
        },
    )
    assert receipt["status"] == "CONFIGURATION_PREFLIGHT_PASSED"
    assert receipt["private_configuration_verified"] is False


def test_provider_disabled_and_upgrade_enable_disable_roundtrip(spec, files, approved, publish):
    """Qualify C01, C11, and C12: disabled baseline, enable provider, disable preserving files."""
    selection, manifest = approved

    # 1. All native providers disabled baseline (C01).
    write_private_json(manifest, {})
    spec.manage_provider_selection = True
    spec.providers = load_providers(spec.private, files, manifest)
    disabled_plan = build_plan(spec, files)
    for filename in disabled_plan.compose_files:
        shutil.copyfile(ROOT / filename, spec.project / filename)
    publish(spec, files, disabled_plan)
    disabled_services = render(
        compose_command(), spec.project, disabled_plan.env_files, disabled_plan.compose_files
    )["services"]
    for name, service in disabled_services.items():
        env = service.get("environment", {})
        assert env.get("ML_ORACLE_ENABLED") != "true", f"{name} must not enable Oracle"
        assert env.get("ML_S3_ENABLED") != "true", f"{name} must not enable S3"
        assert env.get("ML_CATALOG_ORACLE_ENABLED") != "true"
        assert env.get("ML_CATALOG_S3_ENABLED") != "true"

    # 2. Upgrade by enabling oracle-acquisition + s3-discovery (C11).
    files = PrivateFiles(spec.project)
    write_private_json(
        manifest,
        {
            "oracle-acquisition": selection["oracle-acquisition"],
            "s3-discovery": selection["s3-discovery"],
        },
    )
    spec.providers = load_providers(spec.private, files, manifest)
    enabled_plan = build_plan(spec, files)
    for filename in enabled_plan.compose_files:
        shutil.copyfile(ROOT / filename, spec.project / filename)
    publish(spec, files, enabled_plan)
    enabled_services = render(
        compose_command(), spec.project, enabled_plan.env_files, enabled_plan.compose_files
    )["services"]
    assert enabled_services["management"]["environment"]["ML_ORACLE_ENABLED"] == "true"
    assert enabled_services["management"]["environment"]["ML_CATALOG_S3_ENABLED"] == "true"
    assert enabled_services["ingestion-worker"]["environment"]["ML_ORACLE_ENABLED"] == "true"
    # Unrelated services must never receive provider mounts or environment flags (C09).
    for unrelated in ("gateway", "relay", "supervisor", "control", "postgres"):
        if unrelated in enabled_services:
            mounts = [item["target"] for item in enabled_services[unrelated].get("volumes", [])]
            assert not any("/providers/" in target for target in mounts)
    # Native-only acquisition must not broaden File Batch roots when File Batch is unselected.
    assert (
        enabled_services["ingestion-worker"]["environment"].get("ML_INGESTION_FILE_ROOTS_JSON")
        == "{}"
    )

    oracle_config = spec.private / "providers/oracle/acquisition/config/enrollment.json"
    assert oracle_config.is_file()
    inode_before_repeat = oracle_config.stat().st_ino

    # 3. Repeat initialization preserves unchanged provider file inodes.
    files = PrivateFiles(spec.project)
    spec.providers = load_providers(spec.private, files, manifest)
    repeat_plan = build_plan(spec, files)
    publish(spec, files, repeat_plan)
    assert oracle_config.stat().st_ino == inode_before_repeat

    # 4. Disable all native providers; historical files remain in place (C12).
    files = PrivateFiles(spec.project)
    write_private_json(manifest, {})
    spec.providers = load_providers(spec.private, files, manifest)
    final_plan = build_plan(spec, files)
    publish(spec, files, final_plan)
    final_services = render(
        compose_command(), spec.project, final_plan.env_files, final_plan.compose_files
    )["services"]
    assert final_services["management"].get("environment", {}).get("ML_ORACLE_ENABLED") != "true"
    assert oracle_config.is_file()


def test_hybrid_topology_with_combined_native_providers_and_external_mlflow(
    external, files, approved, publish
):
    """Qualify C10: hybrid enterprise topology preserves external MLflow and prebuilt images."""
    from bootstrap.init_config import HYBRID_PASSWORDS

    selection, manifest = approved
    write_private_json(manifest, selection)
    external.profile = "hybrid"
    external.environment.update(
        {key: f"hybrid-pass-{index:02d}" for index, key in enumerate(HYBRID_PASSWORDS)},
        ML_HYBRID_PROJECT="ml-hybrid-qual",
        ML_FRONTEND_PORT="18080",
        ML_RUNTIME_ROOT=str(external.project / "var/hybrid"),
        ML_FRONTEND_CONTRACTS_ROOT=str(external.project / "var/hybrid-contracts"),
        ML_EBM_QUALITY_POLICY_JSON=(
            '{"policy_version":"engineering-test-only-v1","max_anchor_loss":1000000.0,'
            '"minimum_lot_correlation":-1.0,"minimum_lots":2}'
        ),
    )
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
    assert services["management"]["environment"]["ML_ORACLE_ENABLED"] == "true"
    assert services["management"]["environment"]["ML_S3_ENABLED"] == "true"
    assert services["management"]["environment"]["ML_CATALOG_ORACLE_ENABLED"] == "true"
    assert services["management"]["environment"]["ML_CATALOG_S3_ENABLED"] == "true"
    assert services["ingestion-worker"]["environment"]["ML_ORACLE_ENABLED"] == "true"
    assert services["ingestion-worker"]["environment"]["ML_S3_ENABLED"] == "true"
    assert services["ingestion-worker"]["environment"].get("ML_CATALOG_ORACLE_ENABLED") != "true"
    assert services["ingestion-worker"]["environment"].get("ML_CATALOG_S3_ENABLED") != "true"


def test_qualification_initializer_generates_catalog_only_topology(tmp_path):
    import json

    from scripts.qualify_provider_compose_runtime import (
        _build_provider_inputs_for_actors,
        _catalog_only_profile,
        _init_project_skeleton,
        _run,
    )

    project, _ = _init_project_skeleton(tmp_path, "qualification:test", 18098, "postgres:17-alpine")
    manifest, _ = _build_provider_inputs_for_actors(
        tmp_path / "inputs",
        tenant_id="tenant",
        manager_id="manager",
        actor_id="analyst",
        catalog_reader_id="catalog-reader",
        minio_info=None,
    )
    command = _catalog_only_profile(
        project,
        manifest,
        "qualification-offline-profile",
        "qualification:test",
        18098,
        "postgres:17-alpine",
    )
    rendered = json.loads(_run([*command, "config", "--format", "json"]).stdout)
    assert "ingestion-worker" not in rendered["services"]
    management = rendered["services"]["management"]
    assert management["environment"]["ML_INGESTION_ENABLED"] == "false"
    assert management["environment"]["ML_CATALOG_S3_ENABLED"] == "true"
    assert management["environment"]["ML_CATALOG_ORACLE_ENABLED"] == "true"
    assert not any("acquisition" in mount["target"] for mount in management["volumes"])
    root = project / ".local/ml-system/providers"
    policy = json.loads((root / "s3/discovery/config/policy.json").read_text())
    assert policy["grants"][0]["actor_ids"] == ["manager", "catalog-reader"]
    assert not (root / "s3/acquisition").exists()
