import os
import re
import tempfile
from functools import cached_property
from pathlib import Path
from typing import Any

from src.domain.ml import MLError
from src.infrastructure.mlflow.diagnostics import observe_mlflow
from src.infrastructure.mlflow.transport import MLflowTransport
from src.infrastructure.serving.artifacts import ArtifactVerifier
from src.infrastructure.serving.ebm_artifacts import EBMArtifactVerifier, read_json
from src.infrastructure.storage_errors import check_directory_path


def verify_bundle(directory: Path, expected_digest: str) -> dict[str, Any]:
    manifest = read_json(directory / "manifest.json", maximum_bytes=65536)
    profile = manifest.get("artifact", {}).get("profile")
    if profile == "ebm-neural-bundle-v1":
        ebm_result: dict[str, Any] = EBMArtifactVerifier().verify(directory, expected_digest)
        return ebm_result
    if profile not in {None, "mlp-neural-bundle-v1"}:
        raise MLError("Unapproved inference bundle profile")
    result: dict[str, Any] = ArtifactVerifier().verify(directory, expected_digest)
    return result


class BundleMaterializer:
    def __init__(
        self, local_root: Path, tracking_uri: str, *, transport: MLflowTransport | None = None
    ) -> None:
        self.local_root = local_root.absolute()
        self.tracking_uri = tracking_uri
        self._transport = transport

    @cached_property
    def transport(self) -> MLflowTransport:
        return (
            self._transport if self._transport is not None else MLflowTransport(self.tracking_uri)
        )

    def materialize(
        self,
        artifact_ref: str,
        expected_digest: str,
        *,
        deadline: float | None = None,
        cached_only: bool = False,
    ) -> Path:
        if re.fullmatch(r"[a-f0-9]{64}", expected_digest) is None:
            raise MLError("Invalid manifest digest")
        check_directory_path(self.local_root, access=os.R_OK | os.X_OK)
        if artifact_ref.startswith("runs:/"):
            match = re.fullmatch(r"runs:/([a-f0-9]{32})/bundle", artifact_ref)
            if match is None:
                raise MLError("Unapproved run artifact reference")
            cache = self.local_root / expected_digest
            if cache.is_symlink():
                raise MLError("Artifact cache path must be a directory")
            if not cache.exists():
                if cached_only:
                    raise MLError("Prepared artifact cache entry is unavailable")
                self.local_root.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(dir=self.local_root) as staging:
                    result = Path(
                        self.transport.call(
                            "artifact.download",
                            match[1],
                            staging,
                            deadline=deadline,
                            run_id=match[1],
                        )
                    )
                    if not result.resolve().is_relative_to(Path(staging).resolve()):
                        raise MLError("Artifact download escaped the approved staging directory")
                    with observe_mlflow("artifact.verify", run_id=match[1]):
                        verify_bundle(result, expected_digest)
                    try:
                        result.rename(cache)
                    except FileExistsError:
                        pass
            directory = cache
            with observe_mlflow("artifact.verify", run_id=match[1]):
                verify_bundle(directory, expected_digest)
        else:
            directory = Path(artifact_ref).resolve(strict=True)
            if self.local_root not in directory.parents:
                raise MLError("Artifact is outside the approved store")
            verify_bundle(directory, expected_digest)
        return directory
