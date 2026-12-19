"""Standalone, bounded OAuth client credentials and MLflow JWT acquisition."""

from __future__ import annotations

import json
import math
import os
import re
import ssl
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import Future
from contextlib import closing, contextmanager
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Never, SupportsIndex, TypedDict, cast
from urllib.parse import urlsplit

import httpx

_MAX_SECRET_BYTES = 16 * 1024
_MAX_RESPONSE_BYTES = 64 * 1024
_MAX_TOKEN_LENGTH = 16 * 1024
_MAX_CONFIG_FIELD_BYTES = 4096
_HELPER_PATH = str(Path(__file__).absolute())
_BEARER = re.compile(r"[A-Za-z0-9._~+/-]+=*")


class _Code(StrEnum):
    CONFIG_INVALID = "MLFLOW_AUTH_CONFIG_INVALID"
    AUTHENTICATION = "AUTHENTICATION_FAILURE"
    AUTHORIZATION = "AUTHORIZATION_FAILURE"
    REJECTED = "REQUEST_REJECTED"
    RATE_LIMITED = "RATE_LIMITED"
    UNAVAILABLE = "DEPENDENCY_UNAVAILABLE"
    TIMEOUT = "DEPENDENCY_TIMEOUT"
    CONNECTION = "CONNECTION_FAILURE"
    TLS_FAILED = "MLFLOW_AUTH_TLS_FAILED"
    TOKEN_INVALID = "MLFLOW_TOKEN_RESPONSE_INVALID"
    UNEXPECTED = "UNEXPECTED_ERROR"


class _Stage(StrEnum):
    CONFIGURATION = "CONFIGURATION"
    SECRET_READ = "SECRET_READ"
    LOCK_WAIT = "LOCK_WAIT"
    OAUTH_EXCHANGE = "OAUTH_EXCHANGE"
    JWT_EXCHANGE = "JWT_EXCHANGE"
    RESPONSE_VALIDATION = "RESPONSE_VALIDATION"
    DEADLINE = "DEADLINE"
    HELPER = "HELPER"


@dataclass(frozen=True, slots=True)
class _Failure:
    code: _Code
    stage: _Stage
    status: int | None = None


class AuthFailure(RuntimeError):
    """A classified failure without a request, response, or credential attached."""

    def __init__(self, failure: _Failure) -> None:
        self.error_code = failure.code.value
        self.failure_stage = failure.stage.value
        self.http_status = failure.status
        self.retryable = failure.code in {
            _Code.RATE_LIMITED,
            _Code.UNAVAILABLE,
            _Code.TIMEOUT,
            _Code.CONNECTION,
        }
        super().__init__("MLflow credential acquisition failed")

    def diagnostics(self) -> dict[str, str | int | bool | None]:
        return {
            "error_code": self.error_code,
            "failure_stage": self.failure_stage,
            "http_status": self.http_status,
            "retryable": self.retryable,
        }


def _invalid_config() -> AuthFailure:
    return AuthFailure(_Failure(_Code.CONFIG_INVALID, _Stage.CONFIGURATION))


def _timeout(stage: _Stage = _Stage.DEADLINE) -> AuthFailure:
    return AuthFailure(_Failure(_Code.TIMEOUT, stage))


def _finite_number(value: object) -> float | None:
    if type(value) not in {int, float}:
        return None
    try:
        number = float(cast(int | float, value))
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


def _config_text(value: object) -> bool:
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        return len(value.encode("utf-8")) <= _MAX_CONFIG_FIELD_BYTES and all(
            ord(char) >= 32 and char != "\x7f" for char in value
        )
    except UnicodeError:
        return False


def _https_endpoint(value: str) -> bool:
    from src.infrastructure.mlflow.environment import tracking_endpoint

    if not _config_text(value) or any(char in value for char in "?#\\"):
        return False
    try:
        tracking_endpoint(value)
        parsed = urlsplit(value)
        url = httpx.URL(value)
        return (
            parsed.scheme == "https"
            and url.scheme == "https"
            and bool(url.host)
            and parsed.port != 0
            and not parsed.netloc.endswith(":")
            and "%" not in (parsed.hostname or "")
        )
    except (ValueError, httpx.InvalidURL):
        return False


class _ExchangeSettings(TypedDict):
    oauth_endpoint: str
    jwt_endpoint: str
    client_id: str
    secret_file: str
    ca_file: str | None
    proxy: str | None


class AuthConfig:
    """Explicit trusted-operator settings. Validation performs no I/O."""

    __slots__ = ("_settings", "_refresh_margin", "_acquisition_timeout")

    def __init__(
        self,
        *,
        oauth_endpoint: str,
        jwt_endpoint: str,
        client_id: str,
        secret_file: Path,
        refresh_margin_seconds: float = 600,
        acquisition_timeout_seconds: float = 10,
        ca_file: Path | None = None,
        proxy: str | None = None,
    ) -> None:
        from src.infrastructure.mlflow.environment import validate_production_network

        margin = _finite_number(refresh_margin_seconds)
        timeout = _finite_number(acquisition_timeout_seconds)
        if (
            not _https_endpoint(oauth_endpoint)
            or not _https_endpoint(jwt_endpoint)
            or not _config_text(client_id)
            or not _absolute_file_path(secret_file)
            or (ca_file is not None and not _absolute_file_path(ca_file))
            or margin is None
            or margin < 0
            or timeout is None
            or timeout <= 0
        ):
            raise _invalid_config()
        if proxy is not None:
            if not _config_text(proxy) or any(char in proxy for char in "?#\\"):
                raise _invalid_config()
            try:
                validate_production_network({"HTTPS_PROXY": proxy})
            except ValueError:
                raise _invalid_config() from None
        self._settings: _ExchangeSettings = {
            "oauth_endpoint": oauth_endpoint,
            "jwt_endpoint": jwt_endpoint,
            "client_id": client_id,
            "secret_file": str(secret_file),
            "ca_file": str(ca_file) if ca_file is not None else None,
            "proxy": proxy,
        }
        self._refresh_margin = margin
        self._acquisition_timeout = timeout

    def shares_identity_with(self, other: AuthConfig) -> bool:
        return (
            self._settings["client_id"] == other._settings["client_id"]
            or self._settings["secret_file"] == other._settings["secret_file"]
        )

    def __reduce_ex__(self, protocol: SupportsIndex) -> Never:
        raise TypeError("MLflow credential configuration cannot be serialized")


def _absolute_file_path(path: object) -> bool:
    return isinstance(path, Path) and path.is_absolute() and _config_text(str(path))


class CredentialLease:
    """A snapshot with explicit access to the JWT and an instance-owned generation."""

    __slots__ = ("_token", "_expires_at", "_generation")

    def __init__(self, token: str, expires_at: float, generation: object) -> None:
        self._token = token
        self._expires_at = expires_at
        self._generation = generation

    @property
    def token(self) -> str:
        return self._token

    @property
    def expires_at(self) -> float:
        return self._expires_at

    @property
    def generation(self) -> object:
        return self._generation

    def __reduce_ex__(self, protocol: SupportsIndex) -> Never:
        raise TypeError("MLflow credential leases cannot be serialized")


@dataclass(repr=False, slots=True)
class _CachedCredential:
    token: str
    expires_at: float
    refresh_at: float
    generation: object
    invalidated: bool = False

    def lease(self) -> CredentialLease:
        return CredentialLease(self.token, self.expires_at, self.generation)

    def usable(self, now: float, minimum: float) -> bool:
        return not self.invalidated and now < self.expires_at and self.expires_at - now >= minimum


class MLflowCredentialProvider:
    """Lazy, process-local single flight for the configured OAuth/JWT exchange."""

    __slots__ = ("_config", "_clock", "_lock", "_cached", "_flight")

    def __init__(self, config: AuthConfig, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._config = config
        self._clock = clock
        self._lock = threading.Lock()
        self._cached: _CachedCredential | None = None
        self._flight: Future[_CachedCredential | _Failure] | None = None

    @contextmanager
    def _locked(self, deadline: float) -> Iterator[None]:
        remaining = deadline - self._clock()
        if remaining <= 0 or not self._lock.acquire(timeout=min(remaining, threading.TIMEOUT_MAX)):
            raise _timeout(_Stage.LOCK_WAIT)
        try:
            if self._clock() >= deadline:
                raise _timeout(_Stage.LOCK_WAIT)
            yield
        finally:
            self._lock.release()

    def get_credentials(
        self, *, deadline: float, minimum_validity_seconds: float = 0
    ) -> CredentialLease:
        """Get a usable JWT within an absolute monotonic deadline."""
        limit = _finite_number(deadline)
        minimum = _finite_number(minimum_validity_seconds)
        if limit is None or minimum is None or minimum < 0:
            raise _invalid_config()
        deadline = min(limit, self._clock() + self._config._acquisition_timeout)
        if self._clock() >= deadline:
            raise _timeout()
        with self._locked(deadline):
            now = self._clock()
            if now >= deadline:
                raise _timeout()
            cached = self._cached
            if cached is not None and now < cached.refresh_at and cached.usable(now, minimum):
                return cached.lease()
            flight = self._flight
            leader = False
            if flight is None or flight.done():
                leader = True
                flight = Future()
                self._flight = flight
                # Issuing another token may revoke the old one, even on a failed exchange.
                self._cached = None

        if leader:
            self._refresh(flight, deadline, minimum)
        try:
            outcome = flight.result(
                timeout=max(0, min(deadline - self._clock(), threading.TIMEOUT_MAX))
            )
        except TimeoutError:
            raise _timeout(_Stage.LOCK_WAIT) from None
        if self._clock() >= deadline:
            raise _timeout()
        if isinstance(outcome, _Failure):
            raise AuthFailure(outcome)
        with self._locked(deadline):
            now = self._clock()
            if now >= deadline:
                raise _timeout()
            if self._cached is not outcome or not outcome.usable(now, minimum):
                raise AuthFailure(_Failure(_Code.TOKEN_INVALID, _Stage.RESPONSE_VALIDATION))
            return outcome.lease()

    def _refresh(
        self, flight: Future[_CachedCredential | _Failure], deadline: float, minimum: float
    ) -> None:
        issued: _Issued | _Failure = _Failure(_Code.UNEXPECTED, _Stage.HELPER)
        wall_started = time.monotonic()
        started = self._clock()
        try:
            remaining = deadline - started
            issued = (
                _run_exchange(self._config._settings, wall_started + remaining)
                if remaining > 0
                else _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
            )
        except Exception:
            issued = _Failure(_Code.UNEXPECTED, _Stage.HELPER)
        finally:
            outcome: _CachedCredential | _Failure = _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
            try:
                with self._locked(deadline):
                    now = self._clock()
                    if now < deadline:
                        if isinstance(issued, _Failure):
                            outcome = issued
                        else:
                            expires_at = started + issued.lifetime
                            remaining = expires_at - now
                            if math.isfinite(expires_at) and remaining > 0 and remaining >= minimum:
                                margin = min(self._config._refresh_margin, remaining / 2)
                                outcome = _CachedCredential(
                                    issued.token, expires_at, expires_at - margin, object()
                                )
                                self._cached = outcome
                            else:
                                outcome = _Failure(_Code.TOKEN_INVALID, _Stage.RESPONSE_VALIDATION)
                    self._flight = None
            except AuthFailure:
                # No state lock is needed to complete a failed flight. The next caller
                # holding the lock can replace the completed Future.
                pass
            finally:
                flight.set_result(outcome)

    def invalidate(self, generation: object) -> None:
        """Revoke only the matching snapshot, without waiting for cache publication."""
        cached = self._cached
        if cached is not None and cached.generation is generation:
            # A concurrent refresh can replace the cache. Revoking this snapshot
            # cannot clear the replacement or extend the SDK operation deadline.
            cached.invalidated = True


@dataclass(frozen=True, repr=False, slots=True)
class _Issued:
    token: str
    lifetime: float


def _run_exchange(settings: _ExchangeSettings, deadline: float) -> _Issued | _Failure:
    # The helper uses the same real monotonic clock regardless of the cache clock.
    if time.monotonic() >= deadline:
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    payload = json.dumps([settings, deadline], ensure_ascii=False).encode("utf-8")
    try:
        with subprocess.Popen(
            [sys.executable, "-I", "-B", _HELPER_PATH],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={},
        ) as process:
            try:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                raw, _ = process.communicate(payload, timeout=remaining)
            except BaseException:
                process.kill()
                raise
    except (subprocess.TimeoutExpired, TimeoutError):
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    except (OSError, ValueError):
        return _Failure(_Code.UNEXPECTED, _Stage.HELPER)
    if time.monotonic() >= deadline:
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    if process.returncode != 0:
        return _Failure(_Code.UNEXPECTED, _Stage.HELPER)
    return _decode_result(raw)


def _decode_result(raw: bytes) -> _Issued | _Failure:
    if len(raw) > _MAX_RESPONSE_BYTES:
        return _Failure(_Code.UNEXPECTED, _Stage.HELPER)
    try:
        result = json.loads(raw)
        if isinstance(result, dict) and result.keys() == {"token", "lifetime"}:
            token = _token(result["token"])
            lifetime = _finite_number(result["lifetime"])
            if token is not None and lifetime is not None and lifetime > 0:
                return _Issued(token, lifetime)
        if isinstance(result, dict) and result.keys() == {"code", "stage", "status"}:
            status = result["status"]
            if status is None or (type(status) is int and 300 <= status <= 599):
                return _Failure(_Code(result["code"]), _Stage(result["stage"]), status)
    except (ValueError, TypeError, RecursionError):
        pass
    return _Failure(_Code.UNEXPECTED, _Stage.HELPER)


def _read_secret(path: str) -> str | None:
    try:
        # Deployment-managed symlinks are allowed. Verify the opened descriptor as well.
        if not stat.S_ISREG(os.stat(path).st_mode):
            return None
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            raw = stream.read(_MAX_SECRET_BYTES + 1)
        return decode_client_secret(raw)
    except OSError:
        return None


def decode_client_secret(raw: bytes) -> str | None:
    if len(raw) > _MAX_SECRET_BYTES:
        return None
    try:
        secret = raw.decode("utf-8").rstrip("\r\n")
    except UnicodeError:
        return None
    if secret.strip() and all(ord(char) >= 32 and char != "\x7f" for char in secret):
        return secret
    return None


def _token(value: object) -> str | None:
    if isinstance(value, str) and len(value) <= _MAX_TOKEN_LENGTH and _BEARER.fullmatch(value):
        return value
    return None


def _tls_error(error: BaseException) -> bool:
    current: BaseException | None = error
    for _ in range(8):
        if isinstance(current, ssl.SSLError):
            return True
        if current is None:
            return False
        current = current.__cause__ or current.__context__
    return False


def _http_failure(status: int, stage: _Stage) -> _Failure:
    code = {
        401: _Code.AUTHENTICATION,
        403: _Code.AUTHORIZATION,
        408: _Code.TIMEOUT,
        429: _Code.RATE_LIMITED,
        504: _Code.TIMEOUT,
    }.get(status, _Code.UNAVAILABLE if 500 <= status <= 599 else _Code.REJECTED)
    return _Failure(code, stage, status)


def _unique_fields(items: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(items)
    if len(fields) != len(items):
        raise ValueError("Duplicate authentication response field")
    return fields


def _request(
    client: httpx.Client,
    request: httpx.Request,
    deadline: float,
    stage: _Stage,
) -> dict[str, object] | _Failure:
    if time.monotonic() >= deadline:
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    try:
        with closing(client.send(request, stream=True)) as response:
            if not response.is_success:
                return _http_failure(response.status_code, stage)
            if response.headers.get("content-encoding", "identity").lower() != "identity":
                return _Failure(_Code.TOKEN_INVALID, stage)
            body = bytearray()
            for chunk in response.iter_raw():
                if time.monotonic() >= deadline:
                    return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
                if len(body) + len(chunk) > _MAX_RESPONSE_BYTES:
                    return _Failure(_Code.TOKEN_INVALID, stage)
                body.extend(chunk)
            decoded = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_fields)
            if isinstance(decoded, dict):
                return decoded
    except httpx.TimeoutException:
        return _Failure(_Code.TIMEOUT, stage)
    except httpx.TransportError as error:
        code = _Code.TLS_FAILED if _tls_error(error) else _Code.CONNECTION
        return _Failure(code, stage)
    except (ValueError, RecursionError):
        pass
    return _Failure(_Code.TOKEN_INVALID, stage)


def _exchange(settings: _ExchangeSettings, deadline: float) -> _Issued | _Failure:
    if time.monotonic() >= deadline:
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    secret = _read_secret(settings["secret_file"])
    if secret is None:
        return _Failure(_Code.CONFIG_INVALID, _Stage.SECRET_READ)
    if time.monotonic() >= deadline:
        return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
    try:
        ca_file = settings["ca_file"]
        if ca_file is not None and not stat.S_ISREG(os.stat(ca_file).st_mode):
            return _Failure(_Code.TLS_FAILED, _Stage.CONFIGURATION)
        tls = ssl.create_default_context(cafile=ca_file)
    except (OSError, ValueError):
        return _Failure(_Code.TLS_FAILED, _Stage.CONFIGURATION)

    proxy = None
    if settings["proxy"] is not None:
        proxy_url = httpx.URL(settings["proxy"])
        proxy = httpx.Proxy(proxy_url, ssl_context=tls if proxy_url.scheme == "https" else None)
    with httpx.Client(
        verify=tls,
        proxy=proxy,
        trust_env=False,
        follow_redirects=False,
        headers={"Accept-Encoding": "identity"},
    ) as client:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
        oauth = _request(
            client,
            client.build_request(
                "POST",
                settings["oauth_endpoint"],
                data={
                    "grant_type": "client_credentials",
                    "client_id": settings["client_id"],
                    "client_secret": secret,
                },
                timeout=remaining,
            ),
            deadline,
            _Stage.OAUTH_EXCHANGE,
        )
        del secret
        if isinstance(oauth, _Failure):
            return oauth
        access_token = _token(oauth.pop("access_token", None))
        if access_token is None:
            return _Failure(_Code.TOKEN_INVALID, _Stage.OAUTH_EXCHANGE)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return _Failure(_Code.TIMEOUT, _Stage.DEADLINE)
        # The OAuth bearer is the only authentication material on this request.
        client.cookies.clear()
        jwt = _request(
            client,
            client.build_request(
                "GET",
                settings["jwt_endpoint"],
                params={"get_jwt_key": "true"},
                headers={"Authorization": f"Bearer {access_token}"},
                timeout=remaining,
            ),
            deadline,
            _Stage.JWT_EXCHANGE,
        )

    if isinstance(jwt, _Failure):
        return jwt
    token = _token(jwt.get("jwt"))
    minutes = _finite_number(jwt.get("expires_in_mins"))
    if token is None or minutes is None or not 0 < minutes * 60 < math.inf:
        return _Failure(_Code.TOKEN_INVALID, _Stage.JWT_EXCHANGE)
    return _Issued(token, minutes * 60)


def _helper_main() -> None:
    # A closed two-way pipe is the only channel for the JWT. Never emit a traceback.
    try:
        settings, deadline = json.load(sys.stdin)
        result = _exchange(settings, deadline)
    except Exception:
        result = _Failure(_Code.UNEXPECTED, _Stage.HELPER)
    if isinstance(result, _Issued):
        payload = {"token": result.token, "lifetime": result.lifetime}
    else:
        payload = {"code": result.code, "stage": result.stage, "status": result.status}
    sys.stdout.write(json.dumps(payload))


if __name__ == "__main__":
    _helper_main()
