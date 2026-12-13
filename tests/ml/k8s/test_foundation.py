"""Foundation boundary tests; lifecycle and CSI qualification belong to later PRs."""

import importlib.util
import json
import os
import stat
import subprocess
from types import SimpleNamespace

import pytest
import yaml

from scripts.k8s_foundation import IMAGES, NAMESPACE, ROOT, deploy, image_overrides, prepare


def test_runtime_configmap_keeps_settings_out_of_object_meta():
    config = yaml.safe_load((ROOT / "deploy/k8s/base/configmap.yaml").read_text())
    assert config["metadata"]["name"] == "ml-runtime"
    assert not config["metadata"].keys() & config["data"].keys()
    assert not any(key.startswith(("ML_", "MLFLOW_", "APP_")) for key in config["metadata"])
    assert config["data"]["ML_LOG_LEVEL"] == "INFO"
    assert config["data"]["ML_LOG_HEALTH_INTERVAL_SECONDS"] == "60"


def load_prepare_runtime():
    spec = importlib.util.spec_from_file_location(
        "foundation_copy", ROOT / "deploy/k8s/base/files/prepare_runtime.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_projected_symlink_becomes_private_regular_owned_file(tmp_path):
    generation = tmp_path / "..2026_12_13_06_00_00.123"
    generation.mkdir()
    value = generation / "projected"
    value.write_text('{"private":"value"}')
    (tmp_path / "..data").symlink_to(generation.name)
    source = tmp_path / "projected"
    source.symlink_to("..data/projected")
    destination = tmp_path / "private/runtime.json"
    load_prepare_runtime().copy_private(source, destination)
    assert not destination.is_symlink()
    assert destination.read_bytes() == value.read_bytes()
    assert stat.S_IMODE(destination.stat().st_mode) == 0o400
    assert destination.stat().st_uid == value.stat().st_uid
    assert stat.S_IMODE(destination.parent.stat().st_mode) == 0o700
    load_prepare_runtime().copy_private(source, destination)


def test_copy_refuses_existing_destination_and_symlink_parent(tmp_path):
    source = tmp_path / "source"
    source.write_text("value")
    target = tmp_path / "target"
    target.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(target, target_is_directory=True)
    with pytest.raises(ValueError):
        load_prepare_runtime().copy_private(source, alias / "runtime.json")
    destination = target / "runtime.json"
    destination.write_text("existing")
    with pytest.raises(FileExistsError):
        load_prepare_runtime().copy_private(source, destination)
    assert destination.read_text() == "existing"


def test_site_files_are_scoped_and_immutable_across_init_retries(tmp_path):
    source = tmp_path / "projected/site-source"
    source.mkdir(parents=True)
    (source / "connections.json").write_text("{}")
    (source / "policy.json").write_text("{}")
    (source / "oauth-secret").write_text("oauth-test")
    (source / "access-token").write_text("must-not-copy")
    output = tmp_path / "private"
    module = load_prepare_runtime()
    for _ in range(2):
        module.copy_site_configuration(source.parent, output)
    assert {p.name for p in (output / "source").iterdir()} == {
        "connections.json",
        "policy.json",
        "oauth-secret",
    }
    assert not (output / "catalog").exists()
    assert stat.S_IMODE((output / "source").stat().st_mode) == 0o700
    assert stat.S_IMODE((output / "source/oauth-secret").stat().st_mode) == 0o400
    assert (output / "source/oauth-secret").read_text() == "oauth-test"
    (source / "policy.json").write_text('{"changed":true}')
    with pytest.raises(FileExistsError):
        module.copy_site_configuration(source.parent, output)
    assert (output / "source/policy.json").read_text() == "{}"


def test_site_copy_does_not_create_directories_through_a_symlink(tmp_path):
    projected = tmp_path / "projected/site-source"
    projected.mkdir(parents=True)
    (projected / "connections.json").write_text("{}")
    outside = tmp_path / "outside"
    outside.mkdir()
    private = tmp_path / "private"
    private.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match="destination links"):
        load_prepare_runtime().copy_site_configuration(projected.parent, private)
    assert not list(outside.iterdir())


@pytest.mark.parametrize("data", [b"", b"x" * 65537])
def test_copy_rejects_invalid_size_before_creating_destination(tmp_path, data):
    source = tmp_path / "source"
    source.write_bytes(data)
    with pytest.raises(ValueError):
        load_prepare_runtime().copy_private(source, tmp_path / "private/runtime.json")
    assert not (tmp_path / "private/runtime.json").exists()


@pytest.mark.parametrize(
    "reference", ["image:latest", "image@sha256:" + "0" * 64, "image@sha256:bad"]
)
def test_release_rejects_unpinned_or_placeholder_images(reference):
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    images[IMAGES[0]] = reference
    with pytest.raises(ValueError):
        image_overrides(images)


def test_private_overlay_uses_role_allowlists_and_never_reinitializes(tmp_path, monkeypatch):
    monkeypatch.setattr("scripts.k8s_foundation.ROOT", tmp_path)
    directory = tmp_path / "var/foundation"
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    prepare(directory, "b" * 40, images)
    expected = {
        "migrate": {"ML_DATABASE_URL"},
        "management": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
        "relay": {"ML_DATABASE_URL", "ML_RABBITMQ_URL"},
        "supervisor": {
            "ML_DATABASE_URL",
            "ML_RABBITMQ_URL",
            "ML_REDIS_URL",
            "MLFLOW_TRACKING_USERNAME",
            "MLFLOW_TRACKING_PASSWORD",
        },
        "control": {
            "ML_DATABASE_URL",
            "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL",
            "APP_JWT_SECRET",
            "MLFLOW_TRACKING_USERNAME",
            "MLFLOW_TRACKING_PASSWORD",
            "ML_SERVING_MLFLOW_USERNAME",
            "ML_SERVING_MLFLOW_PASSWORD",
        },
        "gateway": {"ML_DATABASE_URL", "APP_IDENTITY_DATABASE_URL", "APP_JWT_SECRET"},
        "ingestion-worker": {"ML_DATABASE_URL"},
    }
    for role, keys in expected.items():
        path = directory / (role + ".json")
        assert set(json.loads(path.read_text())) == keys
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    overlay = yaml.safe_load((directory / "kustomization.yaml").read_text())
    assert len(overlay["secretGenerator"]) == 13
    assert "MLFLOW_TRACKING_PASSWORD" not in (directory / "kustomization.yaml").read_text()
    assert (directory / "ca.crt").exists() and (directory / "tls.key").exists()
    with pytest.raises(FileExistsError):
        prepare(directory, "b" * 40, images)


def test_private_overlay_refuses_output_outside_runtime_tree(tmp_path):
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    with pytest.raises(ValueError):
        prepare(tmp_path / "outside", "b" * 40, images)


@pytest.mark.parametrize("migration_fails", [True, False])
def test_application_apply_requires_completed_migration(tmp_path, monkeypatch, migration_fails):
    documents = []
    for directory in (ROOT / "deploy/k8s/base", ROOT / "deploy/k8s/infrastructure/minikube"):
        for path in directory.glob("*.yaml"):
            if path.name == "kustomization.yaml":
                continue
            documents.extend(yaml.safe_load_all(path.read_text()))
    identities = {(document["kind"], document["metadata"]["name"]) for document in documents}
    assert {("Job", "ml-migrate"), ("Deployment", "ml-control")} <= identities, (
        "The acceptance image must contain the Kubernetes manifest fixtures"
    )
    for document in documents:
        if document["kind"] != "Namespace":
            document["metadata"]["namespace"] = NAMESPACE
        if document["kind"] in {"Deployment", "Job"}:
            pod = document["spec"]["template"]["spec"]
            for container in pod.get("initContainers", []) + pod["containers"]:
                container["image"] = "example.test/image@sha256:" + "a" * 64
    calls = []

    def execute(arguments, **kwargs):
        calls.append(arguments)
        if arguments[:2] == ["kubectl", "kustomize"]:
            return SimpleNamespace(stdout=yaml.safe_dump_all(documents))
        if "job/ml-migrate" in arguments and migration_fails:
            raise subprocess.CalledProcessError(1, arguments)
        return SimpleNamespace(stdout="")

    monkeypatch.setattr("scripts.k8s_foundation.run", execute)
    monkeypatch.setattr(
        "scripts.k8s_foundation.subprocess.run", lambda *a, **kw: SimpleNamespace(stdout="")
    )
    if migration_fails:
        with pytest.raises(subprocess.CalledProcessError):
            deploy(tmp_path)
        assert not (tmp_path / "runtime.yaml").exists()
    else:
        deploy(tmp_path)
        migration_wait = next(i for i, args in enumerate(calls) if "job/ml-migrate" in args)
        runtime_apply = next(
            i for i, args in enumerate(calls) if str(tmp_path / "runtime.yaml") in args
        )
        assert migration_wait < runtime_apply
    assert all(
        "--context=minikube" in args for args in calls if args[:2] != ["kubectl", "kustomize"]
    )


def test_existing_namespace_refuses_reinitialization(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "scripts.k8s_foundation.subprocess.run",
        lambda *a, **kw: SimpleNamespace(stdout="namespace/" + NAMESPACE),
    )
    with pytest.raises(ValueError, match="already exists"):
        deploy(tmp_path)
    assert not list(tmp_path.iterdir())


def test_native_serving_profile_scopes_secrets_and_control_token(tmp_path, monkeypatch):
    monkeypatch.setattr("scripts.k8s_foundation.ROOT", tmp_path)
    directory = tmp_path / "var/serving"
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    prepare(directory, "b" * 40, images, serving_runtime=True, namespace="ml-k8s-serving-runtime")
    value = json.loads((directory / "serving.json").read_text())
    assert set(value) == {
        "APP_IDENTITY_DATABASE_URL",
        "APP_JWT_SECRET",
        "ML_SERVING_MLFLOW_USERNAME",
        "ML_SERVING_MLFLOW_PASSWORD",
    }
    config = yaml.safe_load((directory / "kustomization.yaml").read_text())
    assert config["namespace"] == "ml-k8s-serving-runtime"
    assert "minikube-serving" in config["resources"][0]
    literals = config["configMapGenerator"][2]["literals"]
    assert "ML_SERVING_NAMESPACE=ml-k8s-serving-runtime" in literals
    root = ROOT / "deploy/k8s/components/native-serving"
    role = next(
        r for r in yaml.safe_load_all((root / "rbac.yaml").read_text()) if r["kind"] == "Role"
    )
    assert all("secrets" not in rule["resources"] for rule in role["rules"])
    assert all("*" not in rule["verbs"] for rule in role["rules"])
    patch = yaml.safe_load((root / "control-api.yaml").read_text())
    containers = patch["spec"]["template"]["spec"]["containers"]
    assert [c["name"] for c in containers] == ["control"]


def test_pod_training_profile_preserves_scoped_identity_and_manual_ack(tmp_path, monkeypatch):
    monkeypatch.setattr("scripts.k8s_foundation.ROOT", tmp_path)
    directory = tmp_path / "var/training"
    images = {name: "example.test/ml@sha256:" + "a" * 64 for name in IMAGES}
    prepare(directory, "b" * 40, images, training_runtime=True, namespace="ml-k8s-training-runtime")
    config = yaml.safe_load((directory / "kustomization.yaml").read_text())
    assert "minikube-training" in config["resources"][0]
    assert (
        "ML_TRAINING_NAMESPACE=ml-k8s-training-runtime"
        in config["configMapGenerator"][2]["literals"]
    )
    assert (directory / "serving.json").is_file()
    root = ROOT / "deploy/k8s/components/pod-training"
    role = next(
        r
        for r in yaml.safe_load_all((root / "training-rbac.yaml").read_text())
        if r["kind"] == "Role"
    )
    assert role["rules"] == [{"apiGroups": [""], "resources": ["pods"], "verbs": ["get"]}]
    patches = list(yaml.safe_load_all((root / "training-runtime.yaml").read_text()))
    for patch in patches:
        containers = patch["spec"]["template"]["spec"]["containers"]
        assert all(c["name"] in {"supervisor", "control"} for c in containers)
        names = {e["name"] for c in containers for e in c["env"]}
        assert {"ML_TRAINING_POD_UID", "ML_TRAINING_POD_NAME", "ML_TRAINING_CONTAINER"} <= names
    supervisor = patches[0]["spec"]["template"]["spec"]["containers"][0]
    assert supervisor["args"][supervisor["args"].index("--ack-type") + 1] == "manual"


@pytest.mark.parametrize("unsafe", ["escape-generation", "linked-generation", "linked-entry"])
def test_native_projection_rejects_unsafe_kube_links(tmp_path, unsafe):
    projected = tmp_path / "projected/site-oracle-discovery"
    generation = projected / "..2026_12_13_06_00_00.123"
    generation.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "connections.json").write_text("{}")
    (generation / "policy.json").write_text("{}")
    if unsafe == "escape-generation":
        (projected / "..data").symlink_to(outside, target_is_directory=True)
    elif unsafe == "linked-generation":
        generation.rename(projected / "saved")
        generation.symlink_to(outside, target_is_directory=True)
        (projected / "..data").symlink_to(generation.name)
    else:
        (projected / "..data").symlink_to(generation.name)
        (generation / "connections.json").symlink_to(outside / "connections.json")
    with pytest.raises((ValueError, OSError)):
        load_prepare_runtime().copy_site_configuration(projected.parent, tmp_path / "private")
    assert not (tmp_path / "private/providers/oracle/discovery/config/connections.json").exists()


def test_native_kubernetes_projection_is_private_and_scoped(tmp_path):
    projected = tmp_path / "projected"
    filename = "secret-0-password-file"
    for scope in ("acquisition", "discovery"):
        directory = projected / ("site-oracle-" + scope)
        generation = directory / "..2026_12_13_06_00_00.123"
        generation.mkdir(parents=True)
        name = "connections.json" if scope == "discovery" else "enrollment.json"
        names = [name, "policy.json"]
        if scope == "discovery":
            names.append(filename)
        (directory / "..data").symlink_to(generation.name)
        for name in names:
            file = generation / name
            file.write_text("synthetic only")
            file.chmod(0o440)
            (directory / name).symlink_to("..data/" + name)
    private = tmp_path / "private"
    module = load_prepare_runtime()
    for _ in range(2):
        module.copy_site_configuration(projected, private)
    assert not (private / "providers/oracle/acquisition/secrets").exists()
    secret = private / "providers/oracle/discovery/secrets/0-password-file"
    assert not secret.is_symlink()
    assert stat.S_IMODE(secret.stat().st_mode) == 0o400
    assert stat.S_IMODE(secret.parent.stat().st_mode) == 0o700
    assert secret.stat().st_uid == os.geteuid()
