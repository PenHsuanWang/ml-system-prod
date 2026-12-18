import json
from pathlib import Path

import pytest

from bootstrap.init_config import build_plan
from bootstrap.init_files import PrivateFiles, SetupError
from bootstrap.init_providers import load_providers
from tests.ml.ingestion.multi_source_fixture import write_private_json


def test_identical_rerun_preserves_private_files_and_disable_retains_them(
    spec, files, approved, publish
):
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


@pytest.mark.parametrize(
    "scope,mode,accepted",
    [
        ("s3-discovery", "form_urlencoded", True),
        ("s3-discovery", None, False),
        ("s3-acquisition", "form_urlencoded", False),
    ],
)
def test_response_key_encoding_is_discovery_only(spec, files, approved, scope, mode, accepted):
    selection, manifest = approved
    path = Path(selection[scope]["configuration"])
    metadata = json.loads(path.read_text())
    metadata["connections"]["reader"]["response_key_encoding"] = mode
    write_private_json(path, metadata)
    write_private_json(manifest, selection)
    if accepted:
        providers = load_providers(spec.private, files, manifest)
        assert providers[scope].metadata["connections"]["reader"]["response_key_encoding"] == mode
    else:
        with pytest.raises(SetupError):
            load_providers(spec.private, files, manifest)
