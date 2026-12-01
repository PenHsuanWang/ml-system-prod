"""Ingress validates the authoritative SQL route and fixed-model response identity."""

import asyncio
import logging
import os
import re
from typing import Annotated

import httpx
from fastapi import Body, Depends, FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from bootstrap.ml_config import MLSettings
from bootstrap.ml_serving_wiring import endpoint_resolver
from bootstrap.ml_telemetry import configure_telemetry
from bootstrap.ml_wiring import build_components
from src.api.ebm_schemas import EBMPredictionRequest
from src.api.ml_docs import install_ml_docs, ml_url_path
from src.api.ml_http import install_errors
from src.api.ml_platform import PREDICT, IdentityLinks, install_platform_discovery
from src.api.ml_schemas import PredictionRequest
from src.api.prediction_catalog import EndpointCacheControl
from src.api.prediction_catalog import router as endpoint_router
from src.api.prediction_docs import (
    GATEWAY_DESCRIPTION,
    PREDICT_DESCRIPTION,
    PREDICT_EXAMPLES,
    PREDICTION_ERRORS,
    GatewayPredictionResult,
)
from src.application.prediction.catalog import EndpointDiscoveryService
from src.domain.deployments.identity import matches_identity
from src.domain.ml import Conflict, Unavailable
from src.infrastructure.deployment.endpoints import LocalEndpointResolver
from src.infrastructure.deployment.local_runtime import INSTANCE_HEADER
from src.infrastructure.ml_identity import MongoActorResolver
from src.infrastructure.ml_tracing import MLTraceMiddleware, capture_context
from src.infrastructure.persistence.prediction_catalog import SQLPredictionCatalog

logger = logging.getLogger(__name__)


def _proxy_identity_links() -> IdentityLinks | None:
    prefix = os.environ.get("ML_GATEWAY_IDENTITY_PREFIX", "")
    if not prefix:
        return None
    if len(prefix) > 128 or not re.fullmatch(r"(/[a-zA-Z0-9][a-zA-Z0-9_-]*)+", prefix):
        raise ValueError("ML_GATEWAY_IDENTITY_PREFIX must be an origin-relative path prefix")
    return IdentityLinks(
        login_url=f"{prefix}/login", me_url=f"{prefix}/me", logout_url=f"{prefix}/logout"
    )


def create_app(
    *, components=None, identity=None, resolver=None, transport=None, endpoint_discovery=None
) -> FastAPI:
    from contextlib import asynccontextmanager

    state = {}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        settings = MLSettings.from_env()
        configure_telemetry("gateway")
        runtime = components or build_components(settings)
        endpoints = resolver or endpoint_resolver(settings)
        provider = identity or MongoActorResolver(
            os.environ["APP_MONGO_URI"],
            os.environ.get("APP_MONGO_DATABASE", "backend"),
            os.environ["APP_JWT_SECRET"],
            os.environ.get("APP_JWT_ISSUER", "backend"),
            os.environ.get("APP_JWT_AUDIENCE", "backend-api"),
        )
        async with httpx.AsyncClient(
            timeout=10,
            limits=httpx.Limits(max_connections=32),
            transport=transport,
            follow_redirects=False,
            trust_env=False,
        ) as client:
            state.update(components=runtime, resolver=endpoints, identity=provider, client=client)
            app.state.ml_identity = provider
            catalog = endpoint_discovery
            if (
                catalog is None
                and hasattr(runtime, "database")
                and os.environ.get("APP_JWT_SECRET")
            ):
                catalog = EndpointDiscoveryService(
                    SQLPredictionCatalog(runtime.database), os.environ["APP_JWT_SECRET"]
                )
            app.state.endpoint_discovery = catalog
            logger.info("Gateway initialized", extra={"event": "gateway.started"})
            try:
                yield
            finally:
                logger.info("Gateway stopped", extra={"event": "gateway.stopped"})
                if identity is None:
                    provider.close()
                if components is None:
                    runtime.database.close()

    bearer = HTTPBearer(
        auto_error=False, bearerFormat="JWT", description="Management Identity access_token"
    )
    app = FastAPI(
        title="ML prediction ingress",
        description=GATEWAY_DESCRIPTION,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
    )
    install_ml_docs(app)
    install_platform_discovery(
        app, "prediction-gateway", (PREDICT,), proxy_identity=_proxy_identity_links()
    )
    app.include_router(endpoint_router, prefix="/api/v1/prediction")
    install_errors(app, maximum_body_bytes=8 * 1024 * 1024)
    app.add_middleware(EndpointCacheControl)
    app.add_middleware(MLTraceMiddleware)

    @app.get("/", include_in_schema=False)
    async def documentation(request: Request) -> RedirectResponse:
        return RedirectResponse(ml_url_path(request, "swagger_ui_html"))

    @app.get(
        "/health/live",
        summary="Check Gateway liveness",
        operation_id="live_health_live_get",
        description="Reports whether the Gateway HTTP process is responding.",
    )
    def live() -> dict[str, bool]:
        return {"live": True}

    @app.get(
        "/health/ready",
        summary="Check Gateway dependency readiness",
        operation_id="ready_health_ready_get",
        description=(
            "Checks SQL and Identity connectivity. Model readiness is checked during prediction."
        ),
        response_model=dict[str, bool],
        responses={503: {"model": dict[str, bool]}},
    )
    async def ready() -> JSONResponse:
        dependency = "sql"
        try:
            await asyncio.to_thread(state["components"].database.ready)
            dependency = "identity"
            await asyncio.to_thread(state["identity"].client.admin.command, "ping")
            return JSONResponse({"ready": True})
        except Exception:
            logger.debug(
                "Gateway readiness dependency unavailable",
                extra={"event": "gateway.readiness.failed", "dependency": dependency},
            )
            return JSONResponse({"ready": False}, status_code=503)

    @app.post(
        "/api/v1/prediction/predict",
        summary="Predict with an active endpoint",
        description=PREDICT_DESCRIPTION,
        operation_id="predict_api_v1_prediction_predict_post",
        response_model=GatewayPredictionResult,
        responses=PREDICTION_ERRORS,
    )
    async def predict(
        body: Annotated[
            PredictionRequest | EBMPredictionRequest, Body(openapi_examples=PREDICT_EXAMPLES)
        ],
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> JSONResponse:
        from src.infrastructure.ml_identity import AuthenticationRequired

        if credentials is None or credentials.scheme != "Bearer":
            raise AuthenticationRequired("Authentication required")
        actor = await state["identity"].resolve(credentials.credentials)
        authorization = f"Bearer {credentials.credentials}"
        actor.require("ml:predict")
        try:
            route = await asyncio.to_thread(
                state["components"].deployments.route, actor.tenant_id, body.endpoint_id
            )
        except Exception:
            logger.warning(
                "Active route lookup failed",
                exc_info=True,
                extra={
                    "event": "gateway.route.lookup.failed",
                    "phase": "route_lookup",
                    "endpoint_id": body.endpoint_id,
                    "error_code": "ROUTE_LOOKUP_FAILED",
                },
            )
            raise
        if route.deployment_id is None:
            logger.warning(
                "No active deployment assigned",
                extra={
                    "event": "gateway.route.inactive",
                    "phase": "route_lookup",
                    "endpoint_id": body.endpoint_id,
                    "error_code": "NO_ACTIVE_DEPLOYMENT",
                },
            )
            raise Unavailable("No active model")
        phase = "deployment"
        route_error_code = "SERVING_IDENTITY_OR_ROUTE_UNAVAILABLE"
        # Address is controller-owned, never taken from request input.
        try:
            deployment = await asyncio.to_thread(
                state["components"].deployments.get, actor, route.deployment_id
            )
            if deployment.generation != route.generation or deployment.resources_released:
                route_error_code = "DEPLOYMENT_ASSIGNMENT_MISMATCH"
                raise Unavailable("Serving route identity mismatch")
            phase = "resolution"
            resolver = state["resolver"]
            local_instance = (
                resolver.instance(deployment)
                if isinstance(resolver, LocalEndpointResolver)
                else None
            )
            address = local_instance.address if local_instance else resolver.resolve(deployment)
            phase = "readiness"
            health = await state["client"].get(address + "/health/ready")
            actual = health.json()
            if (
                health.status_code != 200
                or not isinstance(actual, dict)
                or actual.get("ready") is not True
                or actual.get("tenant_id") != actor.tenant_id
                or not matches_identity(deployment, actual)
                or (
                    local_instance
                    and health.headers.get(INSTANCE_HEADER) != local_instance.runtime_id
                )
            ):
                route_error_code = (
                    "SERVING_NOT_READY"
                    if (
                        health.status_code != 200
                        or not isinstance(actual, dict)
                        or actual.get("ready") is not True
                    )
                    else "SERVING_IDENTITY_MISMATCH"
                )
                raise Unavailable("Serving route identity mismatch")
            phase = "prediction"
            response = await state["client"].post(
                address + "/api/v1/prediction/predict",
                json=body.model_dump(),
                headers={"Authorization": authorization, **capture_context()},
            )
            value = response.json()
            if response.is_success and (
                not isinstance(value, dict)
                or not matches_identity(deployment, value.get("provenance"))
                or value["provenance"].get("pod_uid", "") != actual.get("pod_uid", "")
                or (
                    local_instance
                    and response.headers.get(INSTANCE_HEADER) != local_instance.runtime_id
                )
            ):
                route_error_code = "SERVING_RESPONSE_IDENTITY_MISMATCH"
                raise Unavailable("Serving response identity mismatch")
            if response.is_success:
                GatewayPredictionResult.model_validate_json(response.content, strict=True)
            phase = "route_recheck"
            current = await asyncio.to_thread(
                state["components"].deployments.route, actor.tenant_id, body.endpoint_id
            )
            if (
                current != route
                or response.is_redirect
                or (local_instance and resolver.instance(deployment) != local_instance)
            ):
                route_error_code = "ROUTE_RECHECK_REJECTED"
                raise Unavailable("Serving route changed during prediction")
            return JSONResponse(value, status_code=response.status_code)
        except Unavailable:
            logger.warning(
                "Serving identity or route check failed",
                extra={
                    "event": "gateway.route.rejected",
                    "phase": phase,
                    "deployment_id": route.deployment_id,
                    "generation": route.generation,
                    "error_code": route_error_code,
                    "endpoint_id": body.endpoint_id,
                },
            )
            raise
        except (httpx.HTTPError, OSError, ValueError, KeyError, Conflict) as error:
            logger.warning(
                "Serving request failed",
                exc_info=True,
                extra={
                    "event": "gateway.upstream.failed",
                    "phase": phase,
                    "error_code": "UPSTREAM_TIMEOUT"
                    if isinstance(error, httpx.TimeoutException)
                    else "UPSTREAM_CONNECTION_FAILED"
                    if isinstance(error, httpx.ConnectError)
                    else "UPSTREAM_RESPONSE_INVALID"
                    if phase in {"readiness", "prediction"} and isinstance(error, ValueError)
                    else "UPSTREAM_UNAVAILABLE",
                    "deployment_id": route.deployment_id,
                    "generation": route.generation,
                    "endpoint_id": body.endpoint_id,
                },
            )
            raise Unavailable("Serving generation is unavailable") from None

    return app
