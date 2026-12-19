"""Explicit qualification operations over the bounded runtime SDK transport."""

from __future__ import annotations

import time
from types import SimpleNamespace
from typing import Any

from src.infrastructure.mlflow.auth import AuthConfig, MLflowCredentialProvider
from src.infrastructure.mlflow.transport import MLflowTransport

QUALIFICATION_SECONDS = 120
READER_SECONDS = 60


class QualificationTransport:
    def __init__(self, uri: str, config: AuthConfig, budget: int) -> None:
        self._transport = MLflowTransport(
            uri, credentials=MLflowCredentialProvider(config), authentication={}
        )
        self._deadline = time.time() + budget

    def call(self, operation: str, *args: Any) -> Any:
        return self._transport.call(operation, *args, deadline=self._deadline)

    def get_experiment_by_name(self, name: str) -> SimpleNamespace | None:
        evidence = self.call("experiment.lookup", name)
        return SimpleNamespace(experiment_id=evidence["id"]) if evidence else None

    def create_experiment(self, name: str) -> str:
        return str(self.call("experiment.create", name))

    def create_run(self, experiment_id: str, *, tags: dict[str, str]) -> SimpleNamespace:
        data = self.call("run.create", experiment_id, tags, "day1-dependency-qualification")
        return self._run(data)

    def get_run(self, run_id: str) -> SimpleNamespace:
        return self._run(self.call("run.get", run_id))

    @staticmethod
    def _run(data: dict[str, Any]) -> SimpleNamespace:
        return SimpleNamespace(
            info=SimpleNamespace(**data), data=SimpleNamespace(tags=data["tags"])
        )

    def log_metric(
        self, run_id: str, key: str, value: float, *, timestamp: int | None = None
    ) -> None:
        self.call("qualification.metric", run_id, key, value, timestamp)

    def log_artifact(self, run_id: str, path: str, *, artifact_path: str) -> None:
        if artifact_path != "day1":
            raise ValueError("Invalid qualification artifact path")
        self.call("qualification.upload", run_id, path)

    def download_artifacts(self, run_id: str, path: str, directory: str) -> str:
        if path != "day1/proof.json":
            raise ValueError("Invalid qualification artifact path")
        return str(self.call("qualification.download", run_id, directory))

    def create_registered_model(self, name: str, *, tags: dict[str, str]) -> None:
        self.call("qualification.registry.create", name, tags)

    def create_model_version(
        self, name: str, source: str, run_id: str, *, tags: dict[str, str], await_creation_for: int
    ) -> SimpleNamespace:
        return SimpleNamespace(
            **self.call("qualification.version.create", name, source, run_id, tags)
        )

    def get_model_version(self, name: str, version: str) -> SimpleNamespace:
        return SimpleNamespace(**self.call("qualification.version.get", name, version))

    def set_model_version_tag(self, name: str, version: str, key: str, value: str) -> None:
        self.call("qualification.version.tag", name, version, key, value)

    def set_terminated(self, run_id: str, *, status: str) -> None:
        self.call("run.terminate", run_id, status)
