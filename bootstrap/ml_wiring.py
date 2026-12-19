"""The only place assembling SQL, approved plugins and runtime adapters."""

from dataclasses import dataclass
from functools import cached_property, partial
import json
import logging
import os
import re

from bootstrap.ml_config import MLSettings, RuntimeSettingError
from src.application.datasets.build_jobs import DatasetBuildService
from src.application.deployments.service import DeploymentService
from src.application.datasets.service import DatasetService
from src.application.governance import GovernanceDiscoveryService
from src.application.ml_services import MLServices
from src.application.model_registry.service import ModelRegistryService
from src.application.training.service import TrainingService
from src.application.training.supervisor import TrainingSupervisor
from src.infrastructure.datasets.ml_recipes import ApprovedRecipeResolver
from src.infrastructure.datasets.snapshots import FileDatasetSource
from src.infrastructure.datasets.ebm_snapshots import EBMFileDatasetSource
from bootstrap.ml_training_wiring import training_executor
from src.infrastructure.mlflow.auth import MLflowCredentialProvider
from src.infrastructure.mlflow.environment import serving_authentication
from src.infrastructure.mlflow.finalization import MLflowFinalization
from src.infrastructure.mlflow.transport import MLflowTransport
from src.infrastructure.mlflow.tracking import LocalExperimentTracker, MLflowExperimentTracker
from src.infrastructure.ingestion.persistence.ingestion_jobs import SQLIngestionJobRepository
from src.infrastructure.persistence.dataset_build_jobs import SQLDatasetBuildJobs
from src.infrastructure.persistence.ml_database import Database
from src.infrastructure.persistence.governance_reads import SQLGovernanceReader
from src.infrastructure.persistence.ml_datasets import SQLDatasetCatalog
from src.infrastructure.persistence.ml_deployments import SQLDeploymentRepository
from src.infrastructure.persistence.ml_registry import SQLRegistryRepository
from src.infrastructure.persistence.ml_training import SQLTrainingRepository
from src.infrastructure.serving.evaluation import BundleEvaluator, EBMBundleEvaluator, WorkloadBundleEvaluator
from src.infrastructure.serving.materializer import BundleMaterializer
from src.infrastructure.serving.pytorch_runtime import PyTorchRuntime
from src.plugins.models.mlp import build_mlp
from src.infrastructure.serving.ebm_runtime import EBMRuntime
from src.plugins.models.ebm_cnn_v1 import build_ebm_cnn
from src.plugins.evaluation.ebm_v1 import EBMQualityPolicy, evaluate_neural_outputs


def mlflow_writer(settings: MLSettings) -> MLflowTransport:
    config = settings.mlflow_writer_auth
    return MLflowTransport(
        settings.tracking_uri,
        credentials=MLflowCredentialProvider(config) if config is not None else None,
    )


@dataclass(frozen=True)
class Components:
    settings: MLSettings
    database: Database
    training: SQLTrainingRepository
    registry: SQLRegistryRepository
    deployments: SQLDeploymentRepository
    services: MLServices

    @cached_property
    def writer_transport(self) -> MLflowTransport:
        return mlflow_writer(self.settings)

    @cached_property
    def reader_materializer(self) -> BundleMaterializer:
        settings = self.settings
        scoped = serving_authentication(os.environ)
        config = settings.mlflow_reader_auth
        if settings.mlflow_writer_auth is not None and config is None and not scoped:
            raise RuntimeSettingError("ML_MLFLOW_READER_AUTH")
        transport = None
        if scoped or config is not None:
            transport = MLflowTransport(
                settings.tracking_uri,
                credentials=MLflowCredentialProvider(config) if config is not None else None,
                authentication=scoped,
            )
            transport.validate_local_configuration()
        return BundleMaterializer(settings.artifact_root, settings.tracking_uri, transport=transport)

    def supervisor(self, *, draining=None) -> TrainingSupervisor:
        settings = self.settings
        logging.getLogger(__name__).info(
            "Training supervisor configuration selected",
            extra={
                "event": "training.supervisor.configured",
                "training_backend": settings.training_backend,
                "serving_backend": settings.serving_backend,
                "tracker_backend": settings.tracker_backend,
                "training_timeout_seconds": settings.training_timeout,
                "max_pending": settings.max_pending,
                "image_digest": settings.image_digest
                if re.fullmatch(r"sha256:[a-f0-9]{64}", settings.image_digest)
                else None,
            },
        )
        tracker = None
        tracking = None
        if settings.tracker_backend == "local":
            tracker = LocalExperimentTracker(settings.artifact_root)
        else:
            tracking = MLflowFinalization(
                MLflowExperimentTracker(settings.tracking_uri, transport=self.writer_transport), self.training
            )
        materializer = self.reader_materializer
        classifier = BundleEvaluator(materializer, partial(PyTorchRuntime, model_factory=build_mlp,
                                                          expected_code_digest=self.settings.code_revision), FileDatasetSource(self.settings.dataset_root))
        ebm = EBMBundleEvaluator(materializer, partial(EBMRuntime, model_factory=build_ebm_cnn,
            expected_code_digest=self.settings.code_revision), EBMFileDatasetSource(self.settings.dataset_root),
            evaluate_neural_outputs, lambda config, metrics: EBMQualityPolicy.from_dict(config).decide(metrics))
        evaluator = WorkloadBundleEvaluator(classifier, ebm)
        executor = training_executor(self.settings)
        supervisor = TrainingSupervisor(self.training, executor, self.registry, tracker, evaluator,
                                        timeout=self.settings.training_timeout, heartbeat=self.settings.heartbeat_seconds,
                                        runtime_code=self.settings.code_revision, runtime_image=self.settings.image_digest,
                                        draining=draining, tracking=tracking)
        return supervisor


def build_components(settings: MLSettings) -> Components:
    settings.validate()
    database = Database(
        settings.database_url, runtime_bounds=settings.role in {"control", "supervisor", "relay"}
        or (settings.environment != "dev" and settings.role in {"management", "gateway"})
    )
    training = SQLTrainingRepository(database, retention=settings.retention_seconds,
                                     max_pending=settings.max_pending, queue_timeout=settings.queue_timeout,
                                     training_timeout=settings.training_timeout,
                                     local_slot=settings.training_backend == "local")
    registry = SQLRegistryRepository(database)
    deployments = SQLDeploymentRepository(database, serving_image=settings.image_digest,
                                           serving_code=settings.code_revision)
    catalog = SQLDatasetCatalog(database, settings.dataset_root)
    policy = None
    if settings.role == "management" and settings.ebm_quality_policy_json:
        if len(settings.ebm_quality_policy_json.encode()) > 8192:
            raise ValueError("EBM quality policy configuration is too large")
        policy = EBMQualityPolicy.from_dict(json.loads(settings.ebm_quality_policy_json)).to_dict()
        if policy["policy_version"] == "ebm-unqualified-v1":
            raise ValueError("EBM quality policy uses a reserved version")
    recipes = ApprovedRecipeResolver(
        code_revision=settings.code_revision, image_digest=settings.image_digest, catalog=catalog,
        ebm_evaluation_policy=policy)
    registry_service = ModelRegistryService(registry)
    deployment_service = DeploymentService(deployments, settings.environment)
    services = MLServices(
        TrainingService(training, recipes, discovery=training),
        registry_service,
        deployment_service,
        DatasetService(catalog, discovery=catalog),
        GovernanceDiscoveryService(SQLGovernanceReader(database), registry_service, deployment_service),
        DatasetBuildService(SQLDatasetBuildJobs(database), SQLIngestionJobRepository(database)),
    )
    return Components(settings, database, training, registry, deployments, services)
