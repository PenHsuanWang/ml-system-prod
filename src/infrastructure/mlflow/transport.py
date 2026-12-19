"""Wall-clock isolation for synchronous MLflow SDK and artifact operations."""

from __future__ import annotations

import json
import logging
import math
import os
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Mapping
from functools import partial
from pathlib import Path
from typing import Any

from src.domain.ml import Unavailable
from src.domain.training.execution import MAX_EXPERIMENT_PARAMS, MAX_FIT_EPOCHS, MAX_PARAM_BYTES
from src.infrastructure.mlflow.auth import (
    AuthFailure,
    CredentialLease,
    MLflowCredentialProvider,
    _https_endpoint,
)
from src.infrastructure.mlflow.diagnostics import (
    EXCEPTION_CATEGORIES,
    SDK_ERROR_CODES,
    SDK_FAILURE_CODES,
    TRANSIENT_CODES,
    sdk_failure,
)
from src.infrastructure.mlflow.environment import (
    PROCESS_KEYS,
    http_timeout,
    network_environment,
    proxied_artifact,
    static_authentication,
)
from src.infrastructure.mlflow.environment import (
    tracking_endpoint as tracking_endpoint,
)

logger = logging.getLogger(__name__)

METRIC_BATCH_SIZE = 1000
MAX_METRIC_KEYS = 5
MAX_HELPER_RESULT_BYTES = 1 << 20

# These SDK operations only observe remote state. Artifact downloads have local
# side effects and are retried by a later materialization with fresh staging.
_AUTH_RETRY_READS = frozenset(
    {
        "experiment.lookup",
        "run.lookup",
        "run.get",
        "experiment.read",
        "model_version.lookup",
        "qualification.version.get",
    }
)

REMOTE_REJECTIONS = frozenset(
    {
        "AUTHENTICATION_FAILURE",
        "AUTHORIZATION_FAILURE",
        "REQUEST_REJECTED",
    }
)


class RemoteFailure(Unavailable):
    def __init__(
        self,
        code: str,
        stage: str = "UNKNOWN",
        **details: str | int,
    ) -> None:
        self.code = code
        self.evidence = {"failure_stage": stage, **details}
        self.retryable = code in TRANSIENT_CODES
        super().__init__("MLflow operation could not be completed")


class NotDispatched(RemoteFailure):
    """The local helper could not have issued a request."""


def _read_helper_result(output: Path) -> Any:
    try:
        with output.open("rb") as stream:
            raw = stream.read(MAX_HELPER_RESULT_BYTES + 1)
    except OSError:
        raise RemoteFailure("UNEXPECTED_ERROR", "RESULT_READ") from None
    try:
        if len(raw) > MAX_HELPER_RESULT_BYTES:
            raise ValueError
        response = json.loads(raw)
        if not isinstance(response, dict):
            raise ValueError
        if response.keys() == {"value"}:
            return response["value"]
        if response.keys() != {"error"} or not isinstance(failure := response["error"], dict):
            raise ValueError
        allowed_fields = {
            "error_code",
            "exception_category",
            "http_status",
            "sdk_error_code",
            "failure_reason",
        }
        if not failure.keys() <= allowed_fields:
            raise ValueError
        code = failure.pop("error_code")
        if not isinstance(code, str) or code not in SDK_FAILURE_CODES:
            raise ValueError
        if failure.get("exception_category") not in EXCEPTION_CATEGORIES:
            raise ValueError
        if "sdk_error_code" in failure and failure["sdk_error_code"] not in SDK_ERROR_CODES:
            raise ValueError
        if "failure_reason" in failure and failure["failure_reason"] != "THREAD_START_FAILED":
            raise ValueError
        status = failure.get("http_status")
        if "http_status" in failure and (type(status) is not int or not 400 <= status <= 599):
            raise ValueError
    except (ValueError, TypeError, KeyError, RecursionError):
        raise RemoteFailure("UNEXPECTED_ERROR", "RESULT_DECODE") from None
    raise RemoteFailure(code, "HTTP_RESPONSE" if status is not None else "SDK_DISPATCH", **failure)


class MLflowTransport:
    def __init__(
        self,
        uri: str,
        *,
        credentials: MLflowCredentialProvider | None = None,
        authentication: Mapping[str, str] | None = None,
    ) -> None:
        self.uri = tracking_endpoint(uri)
        self.credentials = credentials
        self._authentication = dict(authentication) if authentication is not None else None
        if credentials is not None and not _https_endpoint(self.uri):
            raise ValueError("Dynamic MLflow authentication requires a verified HTTPS endpoint")

    def _static_authentication(self) -> dict[str, str]:
        source = os.environ if self._authentication is None else self._authentication
        try:
            auth = static_authentication(source)
        except ValueError:
            raise NotDispatched("LOCAL_CONFIGURATION_INVALID", "LOCAL_CONFIGURATION") from None
        if auth and self.credentials is not None:
            raise NotDispatched("LOCAL_CONFIGURATION_INVALID", "LOCAL_CONFIGURATION")
        return auth

    def validate_local_configuration(self) -> int:
        self._static_authentication()
        try:
            return http_timeout(os.environ)
        except ValueError:
            raise NotDispatched("LOCAL_CONFIGURATION_INVALID", "LOCAL_CONFIGURATION") from None

    def _lease(self, deadline: float) -> CredentialLease | None:
        provider = self.credentials
        if provider is None:
            return None
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise NotDispatched("DEPENDENCY_TIMEOUT", "DEADLINE")
        try:
            return provider.get_credentials(deadline=deadline, minimum_validity_seconds=remaining)
        except AuthFailure as error:
            # OAuth/JWT status is dependency evidence, distinct from MLflow SDK dispatch.
            failure = NotDispatched(
                error.error_code, "CREDENTIAL_ACQUISITION", auth_failure_stage=error.failure_stage
            )
            failure.retryable = error.retryable
            if error.http_status is not None:
                failure.evidence["auth_http_status"] = error.http_status
            raise failure from None

    def _call_with_credentials(
        self,
        operation: str,
        args: tuple[Any, ...],
        deadline: float,
        before_dispatch: Callable[[], None] | None,
    ) -> Any:
        timeout = self.validate_local_configuration()
        authentication = self._static_authentication()
        provider = self.credentials
        lease = self._lease(deadline)
        try:
            return self._invoke(
                operation, args, deadline, timeout, authentication, lease, before_dispatch
            )
        except RemoteFailure as first:
            if provider is None or lease is None or first.evidence.get("http_status") != 401:
                raise
            provider.invalidate(lease.generation)
            if operation not in _AUTH_RETRY_READS or time.monotonic() >= deadline:
                raise
            try:
                lease = self._lease(deadline)
                return self._invoke(
                    operation, args, deadline, timeout, authentication, lease, before_dispatch
                )
            except NotDispatched:
                # The original read reached MLflow even if its replay could not start.
                raise first from None
            except RemoteFailure as retry:
                if lease is not None and retry.evidence.get("http_status") == 401:
                    provider.invalidate(lease.generation)
                raise

    def call(
        self,
        operation: str,
        *args: Any,
        deadline: float | None = None,
        before_dispatch: Callable[[], None] | None = None,
        **identity: str,
    ) -> Any:
        started = time.monotonic()
        budget = (
            30
            if operation
            in {
                "upload",
                "artifact.download",
                "metrics",
                "qualification.upload",
                "qualification.download",
                "qualification.version.create",
            }
            else 12
        )
        cutoff = started + budget
        if deadline is not None:
            remaining = deadline - time.time() if math.isfinite(deadline) else 0
            cutoff = min(cutoff, started + remaining)
        fields = {**identity, "phase": operation, "dependency": "mlflow"}
        try:
            if time.monotonic() >= cutoff:
                raise NotDispatched("DEPENDENCY_TIMEOUT", "DEADLINE")
            result = self._call_with_credentials(operation, args, cutoff, before_dispatch)
        except RemoteFailure as error:
            logger.warning(
                "MLflow operation failed",
                extra={
                    **fields,
                    "event": "mlflow.operation.failed",
                    "error_code": error.code,
                    **error.evidence,
                    "dispatch_outcome": (
                        "NOT_DISPATCHED"
                        if isinstance(error, NotDispatched)
                        else "REMOTE_REJECTION_OBSERVED"
                        if error.evidence.get("http_status") in {400, 401, 403, 404, 405, 413, 422}
                        else "POSSIBLY_DISPATCHED"
                    ),
                    "elapsed_ms": (time.monotonic() - started) * 1000,
                },
            )
            raise
        logger.debug(
            "MLflow operation returned",
            extra={
                **fields,
                "event": "mlflow.operation.completed",
                "elapsed_ms": (time.monotonic() - started) * 1000,
            },
        )
        return result

    def _invoke(
        self,
        operation: str,
        args: tuple[Any, ...],
        deadline: float,
        timeout: int,
        authentication: dict[str, str],
        lease: CredentialLease | None,
        before_dispatch: Callable[[], None] | None,
    ) -> Any:
        if time.monotonic() >= deadline:
            raise NotDispatched("DEPENDENCY_TIMEOUT", "DEADLINE")
        try:
            payload = json.dumps([self.uri, operation, args, lease is not None])
            temporary = tempfile.TemporaryDirectory(prefix="mlflow-call-")
        except (OSError, TypeError, ValueError):
            raise NotDispatched("LOCAL_PREFLIGHT_FAILED", "PREFLIGHT") from None
        with temporary as directory:
            output = Path(directory) / "result.json"
            environment = {
                **{
                    key: os.environ[key]
                    for key in (*PROCESS_KEYS, "ML_MODEL_ENVIRONMENT")
                    if key in os.environ
                },
                **network_environment(os.environ),
                **authentication,
                "HOME": directory,
                "NETRC": os.devnull,
                "AWS_EC2_METADATA_DISABLED": "true",
                "MLFLOW_ENABLE_SYSTEM_METRICS_LOGGING": "false",
                "MLFLOW_TRACKING_INSECURE_TLS": "false",
                # Older SDK artifact repositories read the child-local settings.
                "MLFLOW_TRACKING_URI": self.uri,
                "MLFLOW_REGISTRY_URI": self.uri,
                "MLFLOW_HTTP_REQUEST_TIMEOUT": str(timeout),
                "MLFLOW_HTTP_REQUEST_MAX_RETRIES": "0",
                "MLFLOW_HTTP_RESPECT_RETRY_AFTER_HEADER": "false",
                "MLFLOW_ALLOW_HTTP_REDIRECTS": "false",
                "MLFLOW_ARTIFACT_UPLOAD_DOWNLOAD_TIMEOUT": str(timeout),
                "MLFLOW_ENABLE_MULTIPART_UPLOAD": "false",
                "MLFLOW_ENABLE_MULTIPART_DOWNLOAD": "false",
                "AWS_MAX_ATTEMPTS": "1",
            }
            if before_dispatch is not None:
                before_dispatch()
            now = time.monotonic()
            if now >= deadline or (lease is not None and now >= lease.expires_at):
                raise NotDispatched("DEPENDENCY_TIMEOUT", "DEADLINE")
            if lease is not None:
                environment["MLFLOW_TRACKING_TOKEN"] = lease.token
            try:
                process = subprocess.Popen(
                    [sys.executable, "-m", "src.infrastructure.mlflow.transport", str(output)],
                    stdin=subprocess.PIPE,
                    text=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    env=environment,
                )
            except (FileNotFoundError, PermissionError) as error:
                # POSIX reports failure to exec the exact interpreter here.
                if error.filename == sys.executable:
                    raise NotDispatched("LOCAL_EXEC_FAILED", "SPAWN") from None
                raise RemoteFailure("UNEXPECTED_ERROR", "SPAWN") from None
            except (OSError, ValueError):
                raise RemoteFailure("UNEXPECTED_ERROR", "SPAWN") from None
            try:
                with process:
                    try:
                        process.communicate(payload, timeout=max(0, deadline - time.monotonic()))
                    except BaseException:
                        # Reap the helper. A remote service may still commit.
                        process.kill()
                        raise
            except subprocess.TimeoutExpired:
                raise RemoteFailure(
                    "DEPENDENCY_TIMEOUT", "DEADLINE", **_exit_details(process.returncode)
                ) from None
            except (OSError, ValueError):
                raise RemoteFailure(
                    "UNEXPECTED_ERROR", "EXECUTION", **_exit_details(process.returncode)
                ) from None
            if process.returncode != 0:
                raise RemoteFailure(
                    "UNEXPECTED_ERROR", "EXECUTION", **_exit_details(process.returncode)
                )
            result = _read_helper_result(output)
        if time.monotonic() >= deadline:
            raise RemoteFailure("DEPENDENCY_TIMEOUT", "DEADLINE")
        return result


def _exit_details(returncode: int | None) -> dict[str, int]:
    if returncode is None:
        return {}
    if returncode < 0:
        return {"termination_signal": -returncode}
    return {"helper_exit_code": returncode}


def _run(value: Any) -> dict[str, Any]:
    return {
        "run_id": value.info.run_id,
        "run_name": value.info.run_name,
        "experiment_id": value.info.experiment_id,
        "status": value.info.status,
        "start_time": value.info.start_time,
        "lifecycle": value.info.lifecycle_stage,
        "artifact_uri": value.info.artifact_uri,
        "tags": value.data.tags,
    }


def _version(value: Any) -> dict[str, Any]:
    return {
        key: getattr(value, key)
        for key in ("name", "version", "run_id", "source", "status", "tags")
    }


def _experiment_read(client: Any, args: list[Any]) -> dict[str, Any]:
    run_id, param_keys, metric_keys, limit = args
    if (
        len(param_keys) > MAX_EXPERIMENT_PARAMS
        or len(metric_keys) > MAX_METRIC_KEYS
        or not 1 <= limit <= 2 * MAX_FIT_EPOCHS
    ):
        raise ValueError("Invalid experiment read bounds")
    run = client.get_run(run_id)
    params = {key: run.data.params[key] for key in param_keys if key in run.data.params}
    if any(
        len(value.encode("utf-8")) > MAX_PARAM_BYTES for value in params.values()
    ) or run.data.metrics.keys() - set(metric_keys):
        return {"conflict": True}
    history = {}
    for key in metric_keys:
        if key not in run.data.metrics:
            continue
        # The public SDK method follows every page. The REST store supports one bounded read.
        page = client._tracking_client.store.get_metric_history(run_id, key, max_results=limit)
        if page.token or len(page) > limit:
            return {"conflict": True}
        history[key] = [(point.step, point.value, point.timestamp) for point in page]
    return {"conflict": False, "run": _run(run), "params": params, "history": history}


def _dispatch(
    client: Any, operation: str, args: list[Any], *, require_proxied_artifacts: bool = False
) -> Any:
    if operation == "experiment.lookup":
        found = client.get_experiment_by_name(args[0])
        return (
            {"id": found.experiment_id, "name": found.name, "stage": found.lifecycle_stage}
            if found
            else None
        )
    if operation == "experiment.create":
        return client.create_experiment(args[0])
    if operation == "run.lookup":
        values = client.search_runs(
            [args[0]], f"tags.attempt_id = '{args[1]}'", run_view_type=3, max_results=10
        )
        return {"items": [_run(value) for value in values], "more": bool(values.token)}
    if operation == "run.create":
        return _run(client.create_run(args[0], tags=args[1], run_name=args[2]))
    if operation == "run.get":
        return _run(client.get_run(args[0]))
    if operation == "experiment.read":
        return _experiment_read(client, args)
    if operation == "metrics":
        from mlflow.entities import Metric, Param

        run, timestamp, points, params = args
        if (
            len(points) + len(params) > METRIC_BATCH_SIZE
            or len(params) > MAX_EXPERIMENT_PARAMS
            or any(len(value.encode("utf-8")) > MAX_PARAM_BYTES for value in params.values())
        ):
            raise ValueError("Invalid experiment write bounds")
        client.log_batch(
            run,
            metrics=[Metric(name, value, timestamp, step) for step, name, value in points],
            params=[Param(key, value) for key, value in params.items()],
            synchronous=True,
        )
        return None
    if operation == "model_version.lookup":
        values = client.search_model_versions(
            f"name = '{args[0]}' AND tags.attempt_id = '{args[1]}'", max_results=10
        )
        return {"items": [_version(value) for value in values], "more": bool(values.token)}
    if operation == "model_version.create":
        name, source, run, tags = args
        return _version(
            client.create_model_version(name, source, run, tags=tags, await_creation_for=0)
        )
    if operation == "registered_model.create":
        client.create_registered_model(args[0])
        return None
    if operation in {"upload", "artifact.download"} and (
        require_proxied_artifacts or os.environ.get("ML_MODEL_ENVIRONMENT") == "prod"
    ):
        artifact_uri = client.get_run(args[0]).info.artifact_uri
        if not proxied_artifact(artifact_uri):
            raise ValueError(
                "MLflow operation requires artifacts proxied through the tracking endpoint"
            )
        if require_proxied_artifacts:
            from mlflow.store.artifact.mlflow_artifacts_repo import MlflowArtifactsRepository

            # Use the verified response, not a fresh resolution that can select
            # another artifact repository after the trust check.
            repository = MlflowArtifactsRepository(artifact_uri, tracking_uri=client.tracking_uri)
            if operation == "upload":
                repository.log_artifacts(args[1], artifact_path="bundle")
                return None
            return repository.download_artifacts("bundle", args[1])
    if operation == "upload":
        client.log_artifacts(args[0], args[1], artifact_path="bundle")
        return None
    if operation == "artifact.download":
        return client.download_artifacts(args[0], "bundle", args[1])
    if operation in {"qualification.upload", "qualification.download"}:
        from mlflow.store.artifact.mlflow_artifacts_repo import MlflowArtifactsRepository

        artifact_uri = client.get_run(args[0]).info.artifact_uri
        if not proxied_artifact(artifact_uri):
            raise ValueError("Qualification requires tracking-proxied artifacts")
        repository = MlflowArtifactsRepository(artifact_uri, tracking_uri=client.tracking_uri)
        if operation == "qualification.upload":
            repository.log_artifact(args[1], artifact_path="day1")
            return None
        downloaded = repository.download_artifacts("day1/proof.json", args[1])
        return str(downloaded)
    if operation == "qualification.registry.create":
        name, tags = args
        client.create_registered_model(name, tags=tags)
        return None
    if operation == "qualification.version.create":
        name, source, run, tags = args
        return _version(
            client.create_model_version(name, source, run, tags=tags, await_creation_for=20)
        )
    if operation == "qualification.version.get":
        return _version(client.get_model_version(*args))
    if operation == "qualification.version.tag":
        client.set_model_version_tag(*args)
        return None
    if operation == "qualification.metric":
        run, key, value, timestamp = args
        client.log_metric(run, key, value, timestamp=timestamp, synchronous=True)
        return None
    if operation == "run.terminate":
        client.set_terminated(args[0], status=args[1])
        return None
    raise ValueError("Invalid MLflow transport operation")


def main() -> None:
    from mlflow import MlflowClient
    from mlflow.utils import rest_utils

    # Older SDKs raise urllib3 RetryError on the first retryable HTTP status
    # even with zero retries requested. Keep the response for verification.
    rest_utils.http_request = partial(rest_utils.http_request, raise_on_status=False)

    # The SDK's RestException can preserve its JSON code while discarding the
    # HTTP status. Keep the typed status before crossing the isolation boundary.
    verify = rest_utils.verify_rest_response

    def verify_with_status(response: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            return verify(response, *args, **kwargs)
        except Exception as error:
            error.__dict__["mlflow_http_status"] = response.status_code
            raise

    rest_utils.verify_rest_response = verify_with_status

    uri, operation, args, require_proxied_artifacts = json.load(sys.stdin)
    try:
        outcome = {
            "value": _dispatch(
                MlflowClient(tracking_uri=uri, registry_uri=uri),
                operation,
                args,
                require_proxied_artifacts=require_proxied_artifacts,
            )
        }
    except Exception as error:
        outcome = {"error": sdk_failure(error)}
    Path(sys.argv[1]).write_text(json.dumps(outcome))


if __name__ == "__main__":
    main()
