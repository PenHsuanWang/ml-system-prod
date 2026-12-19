"""One immutable verified deployment per process; no App DB or registry lookup per prediction."""

import argparse
import hashlib
import json
import logging
import os
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import asdict
from pathlib import Path

from fastapi import FastAPI, Request, Response

from bootstrap.ml_config import MLSettings, positive_seconds
from bootstrap.ml_identity import session_resolver
from bootstrap.ml_telemetry import configure_telemetry
from src.api.ebm_schemas import EBMPredictionRequest
from src.api.ml_http import ActorDependency, install_errors
from src.api.ml_schemas import PredictionRequest
from src.application.prediction.service import EBMPredictionService, PredictionService
from src.domain.ml import SchemaMismatch
from src.domain.prediction.models import ServingDeployment
from src.infrastructure.deployment.local_runtime import (
    INSTANCE_HEADER,
    PROTOCOL,
    holds_lifetime_lock,
    inode,
    publish_record,
    read_record,
    valid_runtime_id,
)
from src.infrastructure.ml_tracing import MLTraceMiddleware, operation
from src.infrastructure.serving.bounded_ebm_prediction import BoundedEBMPredictionExecutor
from src.infrastructure.serving.bounded_prediction import BoundedPredictionExecutor
from src.infrastructure.serving.ebm_runtime import EBMRuntime
from src.infrastructure.serving.materializer import BundleMaterializer, verify_bundle
from src.infrastructure.serving.pytorch_runtime import PyTorchRuntime
from src.plugins.models.ebm_cnn_v1 import build_ebm_cnn
from src.plugins.models.mlp import build_mlp

# Keep application handlers when invoked through python -m (__name__ is __main__).
logger = logging.getLogger("bootstrap.ml_serving")


def create_app(
    *,
    spec_path: Path | None = None,
    expected_digest: str | None = None,
    identity: object | None = None,
    runtime_factory: object | None = None,
    runtime_id: str | None = None,
) -> FastAPI:
    timeout = positive_seconds(os.environ, "ML_PREDICTION_TIMEOUT_SECONDS", "5")
    path = spec_path or Path(os.environ["ML_DEPLOYMENT_SPEC_PATH"])
    trusted_digest = expected_digest or os.environ["ML_DEPLOYMENT_SPEC_DIGEST"]
    settings = MLSettings.from_env()
    state = {}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        configure_telemetry("serving")
        logger.info("serving.started", extra={"event": "serving.started"})
        async with AsyncExitStack() as stack:
            try:
                data = path.read_bytes()
                if hashlib.sha256(data).hexdigest() != trusted_digest:
                    raise ValueError("Deployment spec digest mismatch")
                spec = json.loads(data)
                if spec["runtime_image_digest"] != settings.image_digest:
                    raise ValueError("Running image does not match deployment qualification")
                if (
                    spec.get("runtime_code_revision", settings.code_revision)
                    != settings.code_revision
                ):
                    raise ValueError("Running source does not match deployment qualification")
                provider = identity
                if provider is None:
                    provider = session_resolver("serving")
                    stack.push_async_callback(provider.aclose)
                directory = BundleMaterializer(
                    settings.artifact_root, settings.tracking_uri
                ).materialize(
                    spec["artifact_ref"],
                    spec["manifest_digest"],
                    cached_only=(
                        runtime_id is not None
                        and os.environ.get("ML_SERVING_PREPARED_BUNDLE") == "1"
                    ),
                )
                manifest = verify_bundle(directory, spec["manifest_digest"])
                logger.info(
                    "serving.bundle.verified",
                    extra={
                        "event": "serving.bundle.verified",
                        "deployment_id": spec["deployment_id"],
                        "manifest_digest": spec["manifest_digest"],
                    },
                )
                is_ebm = manifest.get("artifact", {}).get("profile") == "ebm-neural-bundle-v1"
                if runtime_factory:
                    runtime = runtime_factory(directory, spec["manifest_digest"])
                elif is_ebm:
                    runtime = EBMRuntime(
                        directory,
                        spec["manifest_digest"],
                        build_ebm_cnn,
                        expected_code_digest=settings.code_revision,
                        max_batch=16,
                    )
                else:
                    runtime = PyTorchRuntime(
                        directory,
                        spec["manifest_digest"],
                        build_mlp,
                        expected_code_digest=settings.code_revision,
                    )
                executor = (
                    BoundedEBMPredictionExecutor(
                        runtime,
                        latent_dim=runtime.mapping["latent_dim"],
                        capacity=2,
                        timeout=timeout,
                    )
                    if is_ebm
                    else BoundedPredictionExecutor(runtime, capacity=2, timeout=timeout)
                )
                stack.callback(executor.close)
                deployment = ServingDeployment(
                    spec["tenant_id"],
                    spec["endpoint_id"],
                    spec["deployment_id"],
                    spec["generation"],
                    spec["registered_name"],
                    spec["model_version"],
                )
                service = (
                    EBMPredictionService(executor, deployment)
                    if is_ebm
                    else PredictionService(executor, deployment)
                )
                state.update(
                    spec=spec,
                    prediction=service,
                    input_schema_version=("ebm-spectrogram-input-v1" if is_ebm else "1"),
                )
                app.state.ml_identity = provider
                logger.info(
                    "serving.ready",
                    extra={
                        "event": "serving.ready",
                        "pod_uid": os.environ.get("ML_SERVING_POD_UID", ""),
                        "deployment_id": spec["deployment_id"],
                        "generation": spec["generation"],
                    },
                )
            except Exception:
                logger.error(
                    "Serving initialization failed",
                    exc_info=True,
                    extra={"event": "serving.failed", "phase": "initialize"},
                )
                raise
            try:
                yield
            finally:
                logger.info(
                    "serving.stopped",
                    extra={"event": "serving.stopped", "deployment_id": spec["deployment_id"]},
                )

    app = FastAPI(title="Fixed Model Serving", lifespan=lifespan)
    install_errors(app, maximum_body_bytes=8 * 1024 * 1024)
    app.add_middleware(MLTraceMiddleware)

    @app.get("/health/live")
    def live() -> dict[str, bool]:
        return {"live": True}

    @app.get("/health/ready")
    async def ready(response: Response) -> dict[str, object]:
        if runtime_id is not None:
            response.headers[INSTANCE_HEADER] = runtime_id
        authorized = bool(state) and (identity is not None or await app.state.ml_identity.ready())
        if not authorized:
            response.status_code = 503
        return {
            "ready": authorized,
            "deployment_id": state["spec"]["deployment_id"],
            "generation": state["spec"]["generation"],
            "manifest_digest": state["spec"]["manifest_digest"],
            "spec_digest": trusted_digest,
            "tenant_id": state["spec"]["tenant_id"],
            "endpoint_id": state["spec"]["endpoint_id"],
            "registered_model": state["spec"]["registered_name"],
            "model_version": state["spec"]["model_version"],
            "pod_uid": os.environ.get("ML_SERVING_POD_UID", ""),
        }

    @app.post("/api/v1/prediction/predict")
    def predict(
        body: PredictionRequest | EBMPredictionRequest,
        actor: ActorDependency,
        request: Request,
        response: Response,
    ) -> object:
        if body.schema_version != state["input_schema_version"]:
            raise SchemaMismatch("Request does not match the deployed model input contract")
        values = (
            body.to_domain()
            if isinstance(body, EBMPredictionRequest)
            else tuple((item.features.sensor_a, item.features.sensor_b) for item in body.instances)
        )
        with operation(
            "ml.prediction",
            attributes={
                "ml.deployment_id": state["spec"]["deployment_id"],
                "ml.generation": state["spec"]["generation"],
            },
        ):
            result = asdict(state["prediction"].predict(actor, body.endpoint_id, values))
        result["request_id"] = request.state.request_id
        result["provenance"].pop("tenant_id")
        result["provenance"]["input_schema_version"] = state["input_schema_version"]
        result["provenance"].update(
            spec_digest=trusted_digest,
            manifest_digest=state["spec"]["manifest_digest"],
            pod_uid=os.environ.get("ML_SERVING_POD_UID", ""),
        )
        if runtime_id is not None:
            response.headers[INSTANCE_HEADER] = runtime_id
        return result

    return app


def main() -> None:
    import uvicorn

    from src.infrastructure.execution.local_process import process_identity

    directory = os.environ.get("ML_SERVING_EXECUTION_DIRECTORY")
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--fd", type=int)
    parser.add_argument("--lifetime-fd", type=int)
    parser.add_argument("--runtime-id")
    args = parser.parse_args()
    if any(value is not None for value in (args.fd, args.lifetime_fd, args.runtime_id)):
        if (
            not directory
            or args.fd is None
            or args.lifetime_fd is None
            or not valid_runtime_id(args.runtime_id)
            or args.fd == args.lifetime_fd
        ):
            parser.error("Incomplete local Serving ownership arguments")
        root = Path(directory)
        launch = read_record(root / "launch.json")
        current = read_record(root / "instance.json")
        if (
            not launch
            or launch.get("protocol") != PROTOCOL
            or launch.get("lock_inode") != list(inode(args.lifetime_fd))
            or not holds_lifetime_lock(os.getpid(), args.lifetime_fd)
            or not current
            or current.get("runtime_id") != args.runtime_id
            or current.get("spec_digest") != launch.get("spec_digest")
        ):
            raise ValueError("Local Serving ownership mismatch")
        # Keep the lock descriptor open until process exit. Further execs must
        # not extend this child's lifetime ownership.
        os.set_inheritable(args.lifetime_fd, False)
        os.set_inheritable(args.fd, False)
        identity = process_identity(os.getpid())
        if identity is None:
            raise ValueError("Local Serving process identity unavailable")
        publish_record(
            root / "process.json",
            {
                **identity,
                "runtime_id": args.runtime_id,
                "pid_namespace": os.readlink("/proc/self/ns/pid"),
                "lifetime_fd": args.lifetime_fd,
            },
        )
    elif directory:
        publish_record(Path(directory) / "process.json", process_identity(os.getpid()) or {})
    uvicorn.run(
        create_app(runtime_id=args.runtime_id),
        host=args.host,
        port=args.port,
        fd=args.fd,
        workers=1,
        limit_concurrency=64,
        timeout_graceful_shutdown=30,
    )


if __name__ == "__main__":
    main()
