"""Import the deployment owner's approved native provider files for Compose."""

from pathlib import Path
from typing import Any

from bootstrap.init_files import PrivateFiles, SetupError, absolute_path, read_regular
from bootstrap.provider_configuration import (
    CAPABILITIES,
    RUNTIME_ROOT,
    ProviderConfiguration,
    configuration_name,
    prepare_providers,
)


def load_providers(
    private: Path, files: PrivateFiles, manifest: Path | None
) -> dict[str, ProviderConfiguration]:
    # Import depends on the existing strict JSON decoder; the plan owns all writes.
    from bootstrap.init_config import load_object

    root = private / "providers"
    if manifest is None:
        saved = files.read(root / "selection.json")
        if saved is None:
            return {}
        selection = load_object(saved)
        if set(selection) - set(CAPABILITIES) or any(
            value is not True for value in selection.values()
        ):
            raise SetupError("Invalid saved provider selection.")
        configurations = {}
        for cap in selection:
            provider, scope = cap.split("-")
            folder = root / provider / scope / "config"
            configurations[cap] = (
                load_object(files.read(folder / configuration_name(cap)) or b""),
                load_object(files.read(folder / "policy.json") or b""),
            )

        def read_saved(cap: str, path: Path, _maximum: int) -> bytes:
            provider, scope = cap.split("-")
            expected = RUNTIME_ROOT / provider / scope / "secrets"
            if path.parent != expected or path.name in {"", ".", ".."}:
                raise SetupError("Saved provider credential is outside the approved directory.")
            return files.read(root / provider / scope / "secrets" / path.name) or b""

        return prepare_providers(configurations, read_saved)

    selection = load_object(read_regular(absolute_path(manifest), private=True))
    if set(selection) - set(CAPABILITIES):
        raise SetupError("Unknown provider capability in the approved import.")
    incoming: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
    for cap, paths in selection.items():
        if not isinstance(paths, dict) or set(paths) != {"configuration", "policy"}:
            raise SetupError("Enabled provider capabilities need configuration and policy imports.")
        for path in paths.values():
            if not isinstance(path, str) or not Path(path).is_absolute():
                raise SetupError("Provide absolute paths to private provider configuration inputs.")
        config = load_object(read_regular(absolute_path(paths["configuration"]), private=True))
        policy = load_object(read_regular(absolute_path(paths["policy"]), private=True))
        incoming[cap] = config, policy

    def read_import(_cap: str, path: Path, _maximum: int) -> bytes:
        return read_regular(path, private=True)

    return prepare_providers(incoming, read_import)
