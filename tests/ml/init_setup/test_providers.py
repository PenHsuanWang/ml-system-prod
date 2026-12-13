import json
import os
import shutil
from pathlib import Path

import pytest

from bootstrap.init_config import build_plan
from bootstrap.init_files import PrivateFiles, SetupError
from bootstrap.init_providers import load_providers
from bootstrap.provider_configuration import CAPABILITIES, configuration_name, provider_environment
from scripts.verify_init_compose import ROOT, compose_command, render
from tests.ml.ingestion.multi_source_fixture import deployment_enrollment, write_private_json


@pytest.fixture
def approved(tmp_path):
    directory = tmp_path / "inputs"
    directory.mkdir(mode=0o700)
    return deployment_enrollment(directory), directory / "selection.json"


def publish(spec, files, plan):
    files.write(
        plan.outputs,
        dict.fromkeys(plan.outputs, "overwrite"),
        plan.directories,
        backup_directory=spec.private / "backups",
    )


@pytest.mark.parametrize("active", [*((cap,) for cap in CAPABILITIES), CAPABILITIES])
def test_imported_providers_render_only_role_scoped_mounts(spec, files, approved, active):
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


def test_identical_rerun_preserves_private_files_and_disable_retains_them(spec, files, approved):
    selection, manifest = approved
    write_private_json(manifest, selection)
    spec.manage_provider_selection = True
    spec.providers = load_providers(spec.private, files, manifest)
    initial = build_plan(spec, files)
    publish(spec, files, initial)
    files = PrivateFiles(spec.project)
    spec.providers = load_providers(spec.private, files, None)
    unchanged = build_plan(spec, files)
    assert not any(path.is_relative_to(spec.private / "providers") for path in unchanged.outputs)
    write_private_json(manifest, {})
    spec.providers = load_providers(spec.private, files, manifest)
    disabled = build_plan(spec, files)
    publish(spec, files, disabled)
    assert disabled.compose_files == ("compose.ml.yaml",)
    assert load_providers(spec.private, PrivateFiles(spec.project), None) == {}
    assert all(path.exists() for path in initial.outputs if path.is_relative_to(spec.private))


@pytest.mark.parametrize(
    "defect",
    [
        "digest",
        "shared-identity",
        "permissions",
        "symlink",
        "duplicate",
        "unknown",
        "credential-format",
    ],
)
def test_invalid_private_enrollment_rejected_before_publication(spec, files, approved, defect):
    selection, manifest = approved
    write_private_json(manifest, selection)
    oracle = Path(selection["oracle-acquisition"]["configuration"])
    connection = json.loads(oracle.read_text())["connections"]["reader"]
    if defect == "digest":
        path = Path(selection["oracle-acquisition"]["policy"])
        policy = json.loads(path.read_text())
        policy["grants"][0]["template_digest"] = "b" * 64
        write_private_json(path, policy)
    elif defect == "shared-identity":
        path = Path(selection["oracle-discovery"]["configuration"])
        metadata = json.loads(path.read_text())
        metadata["connections"]["reader"]["username"] = connection["username"]
        write_private_json(path, metadata)
    elif defect == "permissions":
        Path(connection["password_file"]).chmod(0o644)
    elif defect == "credential-format":
        Path(connection["password_file"]).write_bytes(b"\x00invalid")
    elif defect == "symlink":
        path = Path(connection["password_file"])
        path.rename(path.with_suffix(".private"))
        path.symlink_to(path.with_suffix(".private"))
    elif defect == "duplicate":
        manifest.write_text('{"oracle-acquisition":{},"oracle-acquisition":{}}')
    else:
        write_private_json(manifest, dict(selection, unknown={}))
    with pytest.raises(SetupError):
        load_providers(spec.private, files, manifest)
    assert not (spec.private / "providers").exists()


def test_native_provider_on_prebuilt_external_without_databricks(external, files, approved):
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
