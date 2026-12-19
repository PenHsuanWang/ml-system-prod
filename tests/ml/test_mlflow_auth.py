"""Credential contract, cache, concurrency and real loopback TLS deadline tests."""

from __future__ import annotations

import json
import logging
import os
import pickle
import select
import socket
import socketserver
import ssl
import threading
import time
import traceback
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import parse_qs

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

from src.infrastructure.mlflow import auth

OAUTH_URL = "https://oauth.example.invalid/v1/oauth"
JWT_URL = "https://oauth.example.invalid/v1/mlflow"
CLIENT_ID = "synthetic-client-id"
SECRET = "synthetic-client-secret"
ACCESS = "synthetic-oauth-access-token"
JWT = "synthetic-mlflow-jwt"


def _config(secret: Path, **overrides) -> auth.AuthConfig:
    return auth.AuthConfig(
        **{
            "oauth_endpoint": OAUTH_URL,
            "jwt_endpoint": JWT_URL,
            "client_id": CLIENT_ID,
            "secret_file": secret,
            **overrides,
        }
    )


@pytest.fixture
def secret_file(tmp_path: Path) -> Path:
    path = tmp_path / "client-secret"
    path.touch(mode=0o600)
    path.write_text(f"{SECRET}\n", encoding="utf-8")
    return path


def _response(status: int = 200, *, value=None, raw=None, headers=None) -> httpx.Response:
    body = raw if raw is not None else json.dumps(value).encode()
    return httpx.Response(status, stream=httpx.ByteStream(body), headers=headers)


class Exchange:
    def __init__(self) -> None:
        self.calls: list[httpx.Request] = []
        self.client_settings = []
        self.oauth = lambda: _response(value={"access_token": ACCESS})
        self.jwt = lambda: _response(value={"jwt": JWT, "expires_in_mins": 120})

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request)
        if request.method == "POST":
            assert request.url == OAUTH_URL or request.url.path == "/v1/oauth"
            return self.oauth()
        return self.jwt()


@pytest.fixture
def exchange(monkeypatch: pytest.MonkeyPatch) -> Exchange:
    fixture = Exchange()
    client = httpx.Client

    def mocked_client(**kwargs):
        fixture.client_settings.append(kwargs)
        return client(transport=httpx.MockTransport(fixture.handle), **{**kwargs, "proxy": None})

    def mocked_helper(settings, deadline):
        return auth._exchange(settings, deadline)

    monkeypatch.setattr(httpx, "Client", mocked_client)
    monkeypatch.setattr(auth, "_run_exchange", mocked_helper)
    return fixture


class Clock:
    now = 100.0

    def __call__(self) -> float:
        return self.now


def _get(provider: auth.MLflowCredentialProvider, **kwargs) -> auth.CredentialLease:
    return provider.get_credentials(**{"deadline": time.monotonic() + 5, **kwargs})


def test_two_stage_contract_is_lazy_and_cache_reuses_jwt(secret_file, exchange):
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    assert not exchange.calls
    assert _get(provider).token == JWT
    assert _get(provider).token == JWT
    oauth, jwt = exchange.calls
    assert oauth.method == "POST" and str(oauth.url) == OAUTH_URL
    assert oauth.headers["Content-Type"] == "application/x-www-form-urlencoded"
    assert parse_qs(oauth.content.decode()) == {
        "grant_type": ["client_credentials"],
        "client_id": [CLIENT_ID],
        "client_secret": [SECRET],
    }
    assert "Authorization" not in oauth.headers
    assert jwt.method == "GET" and str(jwt.url) == JWT_URL + "?get_jwt_key=true"
    assert jwt.headers["Authorization"] == f"Bearer {ACCESS}"
    assert not jwt.content


def test_only_explicit_network_settings_and_oauth_bearer_are_used(secret_file, exchange):
    exchange.oauth = lambda: _response(
        value={"access_token": ACCESS}, headers={"Set-Cookie": "untrusted=synthetic; Path=/"}
    )
    proxy = "https://proxy.example.invalid:8443"
    provider = auth.MLflowCredentialProvider(_config(secret_file, proxy=proxy))
    _get(provider)
    assert "Cookie" not in exchange.calls[1].headers
    assert str(exchange.client_settings[-1]["proxy"].url).rstrip("/") == proxy
    assert exchange.client_settings[-1]["follow_redirects"] is False
    assert exchange.client_settings[-1]["trust_env"] is False
    context = exchange.client_settings[-1]["verify"]
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED


@pytest.mark.parametrize(
    "stage,status,code,retryable",
    [
        ("OAUTH_EXCHANGE", 401, "AUTHENTICATION_FAILURE", False),
        ("OAUTH_EXCHANGE", 403, "AUTHORIZATION_FAILURE", False),
        ("JWT_EXCHANGE", 401, "AUTHENTICATION_FAILURE", False),
        ("JWT_EXCHANGE", 403, "AUTHORIZATION_FAILURE", False),
        ("JWT_EXCHANGE", 400, "REQUEST_REJECTED", False),
        ("OAUTH_EXCHANGE", 429, "RATE_LIMITED", True),
        ("OAUTH_EXCHANGE", 408, "DEPENDENCY_TIMEOUT", True),
        ("JWT_EXCHANGE", 500, "DEPENDENCY_UNAVAILABLE", True),
        ("JWT_EXCHANGE", 503, "DEPENDENCY_UNAVAILABLE", True),
        ("JWT_EXCHANGE", 504, "DEPENDENCY_TIMEOUT", True),
        ("OAUTH_EXCHANGE", 302, "REQUEST_REJECTED", False),
        ("JWT_EXCHANGE", 307, "REQUEST_REJECTED", False),
    ],
)
def test_http_failure_classifications_and_no_retry(
    secret_file, exchange, stage, status, code, retryable
):
    def rejected():
        return _response(
            status, value={"remote_message": SECRET + ACCESS + JWT}, headers={"Location": JWT_URL}
        )

    if stage == "OAUTH_EXCHANGE":
        exchange.oauth = rejected
    else:
        exchange.jwt = rejected
    with pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_config(secret_file)))
    assert failure.value.diagnostics() == {
        "error_code": code,
        "failure_stage": stage,
        "http_status": status,
        "retryable": retryable,
    }
    assert len(exchange.calls) == (1 if stage == "OAUTH_EXCHANGE" else 2)


@pytest.mark.parametrize(
    "value",
    [None, [], {}, {"access_token": ""}, {"access_token": True}, {"access_token": "a\rb"}],
)
def test_invalid_oauth_does_not_reach_jwt(secret_file, exchange, value):
    exchange.oauth = lambda: _response(value=value)
    with pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_config(secret_file)))
    assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
    assert failure.value.failure_stage == "OAUTH_EXCHANGE"
    assert len(exchange.calls) == 1


@pytest.mark.parametrize(
    "body",
    [
        b"not JSON",
        b'{"access_token": "first", "access_token": "second"}',
        b'{"access_token": "' + b"x" * auth._MAX_RESPONSE_BYTES + b'"}',
        b"\xff",
    ],
    ids=["malformed", "duplicate", "oversized", "encoding"],
)
def test_oauth_body_bounds_and_decoding(secret_file, exchange, body):
    exchange.oauth = lambda: _response(raw=body)
    with pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_config(secret_file)))
    assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
    assert len(exchange.calls) == 1


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"jwt": "", "expires_in_mins": 10},
        {"jwt": 19, "expires_in_mins": 10},
        {"jwt": JWT},
        *(
            {"jwt": JWT, "expires_in_mins": ttl}
            for ttl in (True, None, "10", 0, -1, float("nan"), float("inf"), 1e308, 10**400)
        ),
    ],
)
def test_invalid_jwt_or_lifetime_never_publishes_partial_state(secret_file, exchange, body):
    exchange.jwt = lambda: _response(value=body)
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider)
    assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
    assert failure.value.failure_stage == "JWT_EXCHANGE"
    exchange.jwt = lambda: _response(value={"jwt": JWT, "expires_in_mins": 120})
    assert _get(provider).token == JWT
    assert len(exchange.calls) == 4


@pytest.mark.parametrize(
    "http_error,code",
    [(httpx.ConnectError, "CONNECTION_FAILURE"), (httpx.ReadTimeout, "DEPENDENCY_TIMEOUT")],
)
def test_transport_failure_classifies_without_exception_chain(
    secret_file, exchange, caplog, http_error, code
):
    def failed():
        raise http_error(SECRET + ACCESS + JWT, request=exchange.calls[-1])

    exchange.oauth = failed
    with caplog.at_level(logging.WARNING), pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_config(secret_file)))
    error = failure.value
    assert error.error_code == code and error.retryable
    assert error.__cause__ is None and error.__context__ is None
    observed = str(error) + repr(error) + "".join(traceback.format_exception(error))
    observed += repr([record.__dict__ for record in caplog.records]) + repr(error.diagnostics())
    assert all(value not in observed for value in (SECRET, ACCESS, JWT))
    assert len(exchange.calls) == 1


@pytest.mark.parametrize(
    "url",
    [
        "http://oauth.example.invalid/token",
        "ftp://oauth.example.invalid/token",
        "https://user:private@oauth.example.invalid/token",
        "https://",
        "https://[broken",
        "https://oauth.example.invalid:0/token",
        "https://oauth.example.invalid:bad/token",
        "https://oauth.example.invalid:/token",
        "https://oauth.example.invalid/token?secret=hidden",
        "https://oauth.example.invalid/token?",
        "https://oauth.example.invalid/token#",
        "https://oauth.example.invalid/token#hidden",
        "https://oauth.example.invalid\\wrong",
        "https://oauth.example.invalid\n/token",
    ],
)
def test_endpoint_validation(secret_file, url):
    for endpoint in ("oauth_endpoint", "jwt_endpoint"):
        with pytest.raises(auth.AuthFailure) as failure:
            _config(secret_file, **{endpoint: url})
        assert failure.value.error_code == "MLFLOW_AUTH_CONFIG_INVALID"
        assert not failure.value.retryable
        assert url not in str(failure.value)


@pytest.mark.parametrize(
    "override",
    [
        {"client_id": ""},
        {"secret_file": Path("relative-secret")},
        {"ca_file": Path("relative-ca")},
        {"refresh_margin_seconds": -1},
        {"refresh_margin_seconds": True},
        {"acquisition_timeout_seconds": 0},
        {"acquisition_timeout_seconds": float("inf")},
        {"proxy": "http://user:password@proxy.example.invalid"},
        {"proxy": "socks5://proxy.example.invalid"},
    ],
)
def test_invalid_config_is_classified(secret_file, override):
    with pytest.raises(auth.AuthFailure) as failure:
        _config(secret_file, **override)
    assert failure.value.failure_stage == "CONFIGURATION"


@pytest.mark.parametrize("kind", ["absent", "empty", "invalid-utf8", "directory", "large", "fifo"])
def test_secret_read_is_lazy_and_rejects_unsafe_sources(tmp_path, exchange, kind):
    path = tmp_path / "client-secret"
    if kind in {"empty", "invalid-utf8", "large"}:
        path.write_bytes(
            {"empty": b"", "invalid-utf8": b"\xff", "large": b"x" * (auth._MAX_SECRET_BYTES + 1)}[
                kind
            ]
        )
    elif kind == "directory":
        path.mkdir()
    elif kind == "fifo":
        os.mkfifo(path)
    provider = auth.MLflowCredentialProvider(_config(path))
    assert not exchange.calls
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider)
    assert failure.value.error_code == "MLFLOW_AUTH_CONFIG_INVALID"
    assert failure.value.failure_stage == "SECRET_READ"
    assert not exchange.calls


def test_allowed_secret_mount_symlink_and_unreadable_source(secret_file, exchange, monkeypatch):
    link = secret_file.with_name("mounted-secret")
    link.symlink_to(secret_file)
    config = _config(link)
    assert _get(auth.MLflowCredentialProvider(config)).token == JWT
    original_open = os.open

    def denied(path, *args, **kwargs):
        if path == str(link):
            raise PermissionError(SECRET)
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(os, "open", denied)
    with pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(config))
    assert failure.value.error_code == "MLFLOW_AUTH_CONFIG_INVALID"
    assert failure.value.failure_stage == "SECRET_READ"
    assert len(exchange.calls) == 2


def test_refresh_boundary_expiration_clock_and_generation(secret_file, exchange, monkeypatch):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    first = _get(provider, deadline=8000)
    exchange.jwt = lambda: _response(value={"jwt": "synthetic-next-jwt", "expires_in_mins": 120})
    assert first.expires_at == 7300
    monkeypatch.setattr(time, "time", lambda: -1000000)
    clock.now = 6700 - 0.001
    assert _get(provider, deadline=8000).generation is first.generation
    clock.now = 6700
    second = _get(provider, deadline=8000)
    assert second.token == "synthetic-next-jwt" and second.generation is not first.generation
    provider.invalidate(first.generation)
    assert _get(provider, deadline=8000).generation is second.generation
    provider.invalidate(second.generation)
    third = _get(provider, deadline=8000)
    assert third.generation is not second.generation
    clock.now = third.expires_at
    assert _get(provider, deadline=clock.now + 5).generation is not third.generation
    assert len(exchange.calls) == 8


def test_short_ttl_and_minimum_validity_are_conservative(secret_file, exchange):
    clock = Clock()

    def issue():
        clock.now += 2
        return _response(value={"jwt": JWT, "expires_in_mins": 0.1})

    exchange.jwt = issue
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    first = _get(provider, deadline=200, minimum_validity_seconds=4)
    assert first.expires_at == 106 and clock.now == 102
    clock.now = 103.999
    assert _get(provider, deadline=200).generation is first.generation
    clock.now = 104
    second = _get(provider, deadline=200)
    assert second.generation is not first.generation
    with pytest.raises(auth.AuthFailure, match="credential acquisition failed") as failure:
        _get(provider, deadline=200, minimum_validity_seconds=4.0001)
    assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
    assert len(exchange.calls) == 6


@pytest.mark.parametrize("expired", [False, True])
def test_failed_refresh_discards_old_token_before_recovery(secret_file, exchange, expired):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    first = _get(provider, deadline=8000)
    clock.now = first.expires_at - (0 if expired else 600)
    exchange.jwt = lambda: _response(raw=b"connection reply lost or malformed")
    with pytest.raises(auth.AuthFailure):
        _get(provider, deadline=8000)
    # Even moving back before the old refresh threshold cannot revive the discarded token.
    clock.now -= 1
    exchange.jwt = lambda: _response(value={"jwt": "synthetic-recovered", "expires_in_mins": 100})
    assert _get(provider, deadline=8000).token == "synthetic-recovered"
    assert len(exchange.calls) == 6


def test_independent_provider_cache_and_lease_protection(secret_file, exchange, tmp_path, caplog):
    config = _config(secret_file)
    one = auth.MLflowCredentialProvider(config)
    two = auth.MLflowCredentialProvider(config)
    snapshot = dict(os.environ)
    before_files = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    with caplog.at_level(logging.WARNING):
        first = _get(one)
        second = _get(two)
        one.invalidate(second.generation)
        same = _get(one)
        assert same.generation is first.generation and same is not first
        assert second.generation is not first.generation
        same._token = "synthetic-caller-value"
        assert _get(one).token == JWT
        one.invalidate(first.generation)
        assert _get(one).generation is not first.generation
    first._token = "synthetic-caller-value"
    assert _get(two).token == JWT
    assert len(exchange.calls) == 6
    assert dict(os.environ) == snapshot
    assert {path.name: path.read_bytes() for path in tmp_path.iterdir()} == before_files
    assert all(
        marker not in repr((config, one, first)) for marker in (CLIENT_ID, SECRET, ACCESS, JWT)
    )
    assert not any(marker in caplog.text for marker in (SECRET, ACCESS, JWT))
    for value in (config, first, one):
        with pytest.raises(TypeError):
            pickle.dumps(value)
        with pytest.raises(TypeError):
            vars(value)


@pytest.mark.parametrize("mode", ["cold", "refresh", "failure"])
def test_concurrent_callers_share_one_flight(secret_file, exchange, monkeypatch, mode):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    if mode == "refresh":
        _get(provider, deadline=8000)
        clock.now = 6700
    initial = len(exchange.calls)
    release = threading.Event()
    waiting = threading.Event()
    waiters = 0
    counter_lock = threading.Lock()

    class ObservableFlight(Future):
        def result(self, timeout=None):
            nonlocal waiters
            with counter_lock:
                waiters += 1
                if waiters == 5:
                    waiting.set()
            return super().result(timeout)

    def held_oauth():
        assert release.wait(5)
        return _response(value={"access_token": ACCESS})

    exchange.oauth = held_oauth
    if mode == "failure":
        exchange.jwt = lambda: _response(503)
    monkeypatch.setattr(auth, "Future", ObservableFlight)
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = [pool.submit(_get, provider, deadline=8000) for _ in range(6)]
        try:
            assert waiting.wait(5), "Five waiters did not join the same refresh"
        finally:
            release.set()
        if mode == "failure":
            for result in results:
                with pytest.raises(auth.AuthFailure) as failure:
                    result.result(timeout=5)
                assert failure.value.error_code == "DEPENDENCY_UNAVAILABLE"
        else:
            tokens = [result.result(timeout=5) for result in results]
            assert len({token.generation for token in tokens}) == 1
    assert [request.method for request in exchange.calls[initial:]] == ["POST", "GET"]
    print(f"single_flight={mode} callers=6 oauth=1 jwt=1")
    if mode == "failure":
        exchange.jwt = lambda: _response(value={"jwt": JWT, "expires_in_mins": 1})
        assert _get(provider, deadline=8000).token == JWT
        assert len(exchange.calls) == initial + 4


def test_expired_caller_and_bounded_state_lock_wait(secret_file, exchange):
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider, deadline=time.monotonic())
    assert failure.value.failure_stage == "DEADLINE"
    with provider._lock:
        started = time.monotonic()
        with pytest.raises(auth.AuthFailure) as failure:
            _get(provider, deadline=started + 0.06)
        elapsed = time.monotonic() - started
    assert failure.value.failure_stage == "LOCK_WAIT"
    assert 0.05 <= elapsed < 0.5
    assert not exchange.calls
    print(f"state_lock_ms={elapsed * 1000:.0f} budget_ms=60")


def test_waiter_deadline_does_not_cancel_leader(secret_file, exchange):
    release = threading.Event()
    entered = threading.Event()
    provider = auth.MLflowCredentialProvider(_config(secret_file))

    def held_oauth():
        entered.set()
        assert release.wait(5)
        return _response(value={"access_token": ACCESS})

    exchange.oauth = held_oauth
    with ThreadPoolExecutor(max_workers=1) as pool:
        leader = pool.submit(_get, provider)
        try:
            assert entered.wait(5)
            started = time.monotonic()
            with pytest.raises(auth.AuthFailure) as failure:
                _get(provider, deadline=started + 0.06)
            elapsed = time.monotonic() - started
            assert failure.value.failure_stage == "LOCK_WAIT"
            assert 0.05 <= elapsed < 0.5
            assert len(exchange.calls) == 1
        finally:
            release.set()
        assert leader.result(timeout=5).token == JWT
    assert len(exchange.calls) == 2
    print(f"in_flight_wait_ms={elapsed * 1000:.0f} budget_ms=60")


@pytest.mark.parametrize("boundary", ["valid", "already-expired", "expires-under-lock"])
def test_cache_hit_checks_deadline_at_return(secret_file, exchange, monkeypatch, boundary):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    first = _get(provider, deadline=110)
    deadline = 101
    if boundary == "already-expired":
        clock.now = deadline
    elif boundary == "expires-under-lock":
        locked = auth.MLflowCredentialProvider._locked

        @contextmanager
        def advance_clock(instance, limit):
            with locked(instance, limit):
                clock.now = deadline
                yield

        monkeypatch.setattr(auth.MLflowCredentialProvider, "_locked", advance_clock)

    if boundary == "valid":
        assert _get(provider, deadline=deadline).generation is first.generation
    else:
        with pytest.raises(auth.AuthFailure) as failure:
            _get(provider, deadline=deadline)
        assert failure.value.error_code == "DEPENDENCY_TIMEOUT"
    assert len(exchange.calls) == 2


def _observe_waiters(monkeypatch, expected):
    joined = threading.Event()
    counter_lock = threading.Lock()
    count = 0

    class ObservableFlight(Future):
        def result(self, timeout=None):
            nonlocal count
            with counter_lock:
                count += 1
                if count == expected:
                    joined.set()
            return super().result(timeout)

    monkeypatch.setattr(auth, "Future", ObservableFlight)
    return joined


def test_shared_refresh_checks_deadline_at_return(secret_file, exchange, monkeypatch):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    joined = _observe_waiters(monkeypatch, 1)
    started, release = threading.Event(), threading.Event()
    locked = auth.MLflowCredentialProvider._locked

    @contextmanager
    def expire_waiter_after_lock(instance, limit):
        with locked(instance, limit):
            if limit == 102 and instance._cached is not None:
                clock.now = limit
            yield

    def held_oauth():
        started.set()
        assert release.wait(5)
        return _response(value={"access_token": ACCESS})

    monkeypatch.setattr(auth.MLflowCredentialProvider, "_locked", expire_waiter_after_lock)
    exchange.oauth = held_oauth
    with ThreadPoolExecutor(max_workers=2) as pool:
        leader = pool.submit(_get, provider, deadline=110)
        try:
            assert started.wait(5)
            waiter = pool.submit(_get, provider, deadline=102)
            assert joined.wait(5)
        finally:
            release.set()
        first = leader.result(timeout=5)
        with pytest.raises(auth.AuthFailure) as failure:
            waiter.result(timeout=5)
        assert failure.value.error_code == "DEPENDENCY_TIMEOUT"
    assert _get(provider, deadline=110).generation is first.generation
    assert len(exchange.calls) == 2


def test_refresh_publication_times_out_and_resolves_waiters_without_state_lock(
    secret_file, exchange, monkeypatch
):
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    previous = _get(provider)
    provider.invalidate(previous.generation)
    joined = _observe_waiters(monkeypatch, 2)
    completed, release = threading.Event(), threading.Event()
    run_exchange = auth._run_exchange

    def held_exchange(settings, deadline):
        issued = run_exchange(settings, deadline)
        completed.set()
        assert release.wait(5)
        return issued

    with monkeypatch.context() as scoped, ThreadPoolExecutor(max_workers=3) as pool:
        scoped.setattr(auth, "_run_exchange", held_exchange)
        started = time.monotonic()
        leader_deadline = started + 0.85
        leader = pool.submit(_get, provider, deadline=leader_deadline)
        try:
            assert completed.wait(5), "Exchange did not complete"
            short = pool.submit(_get, provider, deadline=time.monotonic() + 0.30)
            long = pool.submit(_get, provider, deadline=time.monotonic() + 3)
            assert joined.wait(5), "Both waiters did not join the existing flight"
            with provider._lock:
                release.set()
                with pytest.raises(auth.AuthFailure) as leader_failure:
                    leader.result(timeout=max(0, leader_deadline + 0.75 - time.monotonic()))
                elapsed = time.monotonic() - started
                with pytest.raises(auth.AuthFailure) as short_failure:
                    short.result(timeout=0.5)
                with pytest.raises(auth.AuthFailure) as long_failure:
                    long.result(timeout=0.5)
                assert leader_failure.value.error_code == "DEPENDENCY_TIMEOUT"
                assert long_failure.value.error_code == "DEPENDENCY_TIMEOUT"
                assert short_failure.value.failure_stage == "LOCK_WAIT"
                assert provider._cached is None
                assert provider._flight is not None and provider._flight.done()
                assert len(exchange.calls) == 4
        finally:
            release.set()

    replacement = _get(provider)
    provider.invalidate(previous.generation)
    assert replacement.generation is not previous.generation
    assert _get(provider).generation is replacement.generation
    assert len(exchange.calls) == 6
    print(f"publication_lock_budget_ms=850 leader_elapsed_ms={elapsed * 1000:.0f}")


@pytest.mark.parametrize("leader_minimum, waiter_minimum", [(20, 90), (90, 20)])
def test_shared_refresh_respects_mixed_minimum_validity(
    secret_file, exchange, monkeypatch, leader_minimum, waiter_minimum
):
    clock = Clock()
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    joined = _observe_waiters(monkeypatch, 1)
    started, release = threading.Event(), threading.Event()

    def held_oauth():
        started.set()
        assert release.wait(5)
        return _response(value={"access_token": ACCESS})

    exchange.oauth = held_oauth
    exchange.jwt = lambda: _response(value={"jwt": JWT, "expires_in_mins": 1})
    with ThreadPoolExecutor(max_workers=2) as pool:
        leader = pool.submit(_get, provider, deadline=110, minimum_validity_seconds=leader_minimum)
        try:
            assert started.wait(5)
            waiter = pool.submit(
                _get, provider, deadline=110, minimum_validity_seconds=waiter_minimum
            )
            assert joined.wait(5)
        finally:
            release.set()

        with pytest.raises(auth.AuthFailure) as failure:
            waiter.result(timeout=5)
        assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
        if leader_minimum == 20:
            assert leader.result(timeout=5).token == JWT
        else:
            with pytest.raises(auth.AuthFailure) as failure:
                leader.result(timeout=5)
            assert failure.value.error_code == "MLFLOW_TOKEN_RESPONSE_INVALID"
        assert len(exchange.calls) == 2
    assert _get(provider, deadline=110, minimum_validity_seconds=20).token == JWT
    assert len(exchange.calls) == (2 if leader_minimum == 20 else 4)


def test_oauth_and_jwt_share_deadline(secret_file, exchange, monkeypatch):
    clock = Clock()
    monkeypatch.setattr(time, "monotonic", clock)

    def consume_oauth_budget():
        clock.now += 0.75
        return _response(value={"access_token": ACCESS})

    exchange.oauth = consume_oauth_budget
    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    _get(provider, deadline=101)
    oauth, jwt = exchange.calls
    assert oauth.extensions["timeout"]["read"] == 1
    assert jwt.extensions["timeout"]["read"] == 0.25
    provider.invalidate(_get(provider, deadline=101).generation)
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider, deadline=101)
    assert failure.value.error_code == "DEPENDENCY_TIMEOUT"
    assert [request.method for request in exchange.calls] == ["POST", "GET", "POST"]


def test_late_helper_result_is_not_published(secret_file, exchange, monkeypatch):
    clock = Clock()

    def late_result(settings, deadline):
        clock.now = 101
        return auth._Issued(JWT, 60)

    provider = auth.MLflowCredentialProvider(_config(secret_file), clock=clock)
    immediate = auth._run_exchange
    monkeypatch.setattr(auth, "_run_exchange", late_result)
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider, deadline=101)
    assert failure.value.error_code == "DEPENDENCY_TIMEOUT"
    monkeypatch.setattr(auth, "_run_exchange", immediate)
    assert _get(provider, deadline=106).token == JWT
    assert len(exchange.calls) == 2


def test_unexpected_helper_error_is_sanitized_and_recoverable(secret_file, exchange, monkeypatch):
    provider = auth.MLflowCredentialProvider(_config(secret_file))

    def broken_helper(settings, deadline):
        raise RuntimeError(SECRET + ACCESS + JWT)

    with monkeypatch.context() as scoped:
        scoped.setattr(auth, "_run_exchange", broken_helper)
        with pytest.raises(auth.AuthFailure) as failure:
            _get(provider)
    assert failure.value.diagnostics() == {
        "error_code": "UNEXPECTED_ERROR",
        "failure_stage": "HELPER",
        "http_status": None,
        "retryable": False,
    }
    assert failure.value.__cause__ is None and failure.value.__context__ is None
    assert _get(provider).token == JWT
    assert len(exchange.calls) == 2


@contextmanager
def _running(server: socketserver.TCPServer) -> Iterator[int]:
    with server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            yield int(server.server_address[1])
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture(scope="module")
def tls_fixture(tmp_path_factory: pytest.TempPathFactory) -> tuple[ssl.SSLContext, Path]:
    directory = tmp_path_factory.mktemp("auth-tls")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    identity = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "DMA loopback test")])
    now = datetime.now(UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(identity)
        .issuer_name(identity)
        .serial_number(x509.random_serial_number())
        .public_key(key.public_key())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ip_address("127.0.0.1"))]), False
        )
        .sign(key, hashes.SHA256())
    )
    ca_file = directory / "synthetic-ca.pem"
    key_file = directory / "synthetic-key.pem"
    ca_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.touch(mode=0o600)
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(ca_file, key_file)
    return tls, ca_file


@pytest.fixture
def local_tls(tls_fixture):
    tls, ca_file = tls_fixture
    requests: list[tuple[str, str, str | None, str | None, bytes]] = []
    modes: dict[str, str | int] = {}
    released = threading.Event()
    body_started = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _handle(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            requests.append(
                (
                    self.command,
                    self.path,
                    self.headers.get("Authorization"),
                    self.headers.get("Cookie"),
                    body,
                )
            )
            stage = "oauth" if self.command == "POST" else "jwt"
            mode = modes.get(stage, 200)
            if mode == "headers":
                released.wait(5)
                return
            response = json.dumps(
                {"access_token": ACCESS}
                if stage == "oauth"
                else {"jwt": JWT, "expires_in_mins": 120}
            ).encode()
            if mode == "drip":
                response = b" " * 96 + response
            try:
                self.send_response(mode if isinstance(mode, int) else 200)
                self.send_header("Content-Length", str(len(response)))
                self.send_header("Content-Type", "application/json")
                if stage == "oauth":
                    self.send_header("Set-Cookie", "synthetic-oauth-cookie=marker; Path=/")
                if isinstance(mode, int) and 300 <= mode <= 399:
                    self.send_header("Location", "/must-not-follow")
                self.end_headers()
                if mode == "drip":
                    body_started.set()
                    for char in response:
                        self.wfile.write(bytes([char]))
                        self.wfile.flush()
                        if released.wait(0.055):
                            return
                else:
                    self.wfile.write(response)
            except OSError:
                return

        do_POST = _handle
        do_GET = _handle

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    with _running(server) as port:
        try:
            yield f"https://127.0.0.1:{port}", ca_file, requests, modes, body_started
        finally:
            released.set()


def _loopback_config(secret_file, local_tls, **kwargs):
    origin, ca_file, *_ = local_tls
    return _config(
        secret_file,
        **{
            "oauth_endpoint": origin + "/v1/oauth",
            "jwt_endpoint": origin + "/v1/mlflow",
            "ca_file": ca_file,
            **kwargs,
        },
    )


def test_real_two_stage_tls_explicit_ca_ambient_isolation_and_no_output_files(
    secret_file, local_tls, monkeypatch, caplog, tmp_path
):
    _, ca_file, requests, *_ = local_tls
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("SSL_CERT_FILE", str(ca_file))
    monkeypatch.setenv("MLFLOW_TRACKING_INSECURE_TLS", "true")
    monkeypatch.setenv("MLFLOW_TRACKING_TOKEN", "synthetic-existing-token")
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    netrc = tmp_path / "netrc"
    netrc.touch(mode=0o600)
    netrc.write_text("machine 127.0.0.1 login synthetic-netrc password synthetic-password\n")
    monkeypatch.setenv("NETRC", str(netrc))
    before = set(tmp_path.iterdir())
    original = dict(os.environ)
    with caplog.at_level(logging.DEBUG), pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_loopback_config(secret_file, local_tls, ca_file=None)))
    assert failure.value.error_code == "MLFLOW_AUTH_TLS_FAILED"
    assert not failure.value.retryable and not requests
    with caplog.at_level(logging.DEBUG):
        provider = auth.MLflowCredentialProvider(_loopback_config(secret_file, local_tls))
        first = _get(provider)
        assert first.token == JWT
        provider.invalidate(first.generation)
        assert _get(provider).token == JWT
    assert len(requests) == 4
    oauth, jwt = requests[:2]
    assert oauth[:4] == ("POST", "/v1/oauth", None, None)
    assert parse_qs(oauth[-1].decode()) == {
        "grant_type": ["client_credentials"],
        "client_id": [CLIENT_ID],
        "client_secret": [SECRET],
    }
    assert jwt == ("GET", "/v1/mlflow?get_jwt_key=true", f"Bearer {ACCESS}", None, b"")
    delimited = (
        caplog.text + repr(failure.value) + str(failure.value) + repr(failure.value.diagnostics())
    )
    assert all(marker not in delimited for marker in (SECRET, ACCESS, JWT, "synthetic-password"))
    assert set(tmp_path.iterdir()) == before and dict(os.environ) == original


@pytest.mark.parametrize("stage, status", [("oauth", 302), ("jwt", 307), ("jwt", 403)])
def test_real_redirect_and_error_are_sanitized(secret_file, local_tls, stage, status):
    _, _, requests, modes, _ = local_tls
    modes[stage] = status
    with pytest.raises(auth.AuthFailure) as failure:
        _get(auth.MLflowCredentialProvider(_loopback_config(secret_file, local_tls)))
    assert failure.value.error_code == (
        "AUTHORIZATION_FAILURE" if status == 403 else "REQUEST_REJECTED"
    )
    assert failure.value.http_status == status
    assert not any(row[1] == "/must-not-follow" for row in requests)
    assert len(requests) == (1 if stage == "oauth" else 2)
    assert SECRET not in "".join(traceback.format_exception(failure.value))


def test_invalid_ca_file_does_not_fall_back(secret_file, local_tls, tmp_path):
    _, _, requests, _, _ = local_tls
    ca_file = tmp_path / "invalid-ca"
    ca_file.write_text("synthetic invalid CA material")
    with pytest.raises(auth.AuthFailure) as failure:
        _get(
            auth.MLflowCredentialProvider(_loopback_config(secret_file, local_tls, ca_file=ca_file))
        )
    assert failure.value.error_code == "MLFLOW_AUTH_TLS_FAILED"
    assert not failure.value.retryable and not requests


def test_real_explicit_proxy_tunnels_only_to_configured_tls_origin(secret_file, local_tls):
    origin, _, requests, _, _ = local_tls
    target_port = int(origin.rsplit(":", 1)[1])
    connects: list[str] = []

    class Proxy(socketserver.StreamRequestHandler):
        def handle(self):
            request = self.rfile.readline(1024).decode("ascii")
            if not request.startswith(f"CONNECT 127.0.0.1:{target_port} "):
                return
            while self.rfile.readline(1024).strip():
                pass
            connects.append(request.split()[1])
            self.connection.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            with socket.create_connection(("127.0.0.1", target_port), timeout=2) as upstream:
                peers = {self.connection: upstream, upstream: self.connection}
                while readable := select.select(list(peers), [], [], 2)[0]:
                    for source in readable:
                        try:
                            if not (data := source.recv(8192)):
                                return
                            peers[source].sendall(data)
                        except OSError:
                            return

    with _running(socketserver.ThreadingTCPServer(("127.0.0.1", 0), Proxy)) as port:
        config = _loopback_config(secret_file, local_tls, proxy=f"http://127.0.0.1:{port}")
        assert _get(auth.MLflowCredentialProvider(config)).token == JWT
    assert connects and set(connects) == {f"127.0.0.1:{target_port}"}
    assert [row[0] for row in requests] == ["POST", "GET"]


def _track_helper_reaping(monkeypatch):
    original = auth.subprocess.Popen
    processes = []

    def launch(*args, **kwargs):
        assert kwargs["env"] == {} and len(args[0]) == 4
        assert not any(marker in " ".join(args[0]) for marker in (CLIENT_ID, SECRET, ACCESS, JWT))
        proc = original(*args, **kwargs)
        processes.append(proc)
        return proc

    monkeypatch.setattr(auth.subprocess, "Popen", launch)
    return processes


@pytest.mark.parametrize("stage,mode", [("oauth", "headers"), ("jwt", "drip")])
def test_real_deadline_reaps_helper_and_later_recovers(
    secret_file, local_tls, monkeypatch, stage, mode
):
    _, _, requests, modes, body_started = local_tls
    modes[stage] = mode
    timeout = 1.25
    provider = auth.MLflowCredentialProvider(
        _loopback_config(secret_file, local_tls, acquisition_timeout_seconds=timeout)
    )
    processes = _track_helper_reaping(monkeypatch)
    start = time.monotonic()
    with pytest.raises(auth.AuthFailure) as failure:
        _get(provider, deadline=start + 5)
    elapsed = time.monotonic() - start
    assert failure.value.error_code == "DEPENDENCY_TIMEOUT"
    assert 1.1 <= elapsed <= timeout + 0.50
    assert len(processes) == 1 and processes[0].returncode is not None
    with pytest.raises(ChildProcessError):
        os.waitpid(processes[0].pid, os.WNOHANG)
    if stage == "oauth":
        assert [row[0] for row in requests] == ["POST"]
    else:
        assert body_started.is_set() and [row[0] for row in requests] == ["POST", "GET"]
        assert processes[0].returncode < 0
    modes.clear()
    assert _get(provider).token == JWT
    print(
        f"deadline_case={stage}_{mode} elapsed_ms={elapsed * 1000:.0f} budget_ms=1250 reaped=true"
    )


def test_real_blocked_tls_handshake_obeys_deadline(secret_file, tls_fixture, monkeypatch):
    released = threading.Event()
    accepted = threading.Event()

    class Blackhole(socketserver.BaseRequestHandler):
        def handle(self):
            accepted.set()
            released.wait(5)

    class Server(socketserver.ThreadingTCPServer):
        daemon_threads = True

    processes = _track_helper_reaping(monkeypatch)
    with _running(Server(("127.0.0.1", 0), Blackhole)) as port:
        try:
            endpoint = f"https://127.0.0.1:{port}/blocked"
            provider = auth.MLflowCredentialProvider(
                _config(secret_file, oauth_endpoint=endpoint, ca_file=tls_fixture[1])
            )
            started = time.monotonic()
            with pytest.raises(auth.AuthFailure) as failure:
                _get(provider, deadline=started + 1)
            elapsed = time.monotonic() - started
            assert accepted.is_set()
            assert 0.9 <= elapsed <= 1.5
            assert failure.value.error_code == "DEPENDENCY_TIMEOUT" and failure.value.retryable
            assert len(processes) == 1 and processes[0].returncode is not None
            with pytest.raises(ChildProcessError):
                os.waitpid(processes[0].pid, os.WNOHANG)
            print(
                f"deadline_case=tls_handshake elapsed_ms={elapsed * 1000:.0f} "
                "budget_ms=1000 reaped=true"
            )
        finally:
            released.set()


@pytest.mark.parametrize(
    ("mode", "operation", "expected"),
    [
        ("expired", "run.get", "success"),
        ("expired", "run.create", "AUTHENTICATION_FAILURE"),
        ("denied", "run.get", "AUTHORIZATION_FAILURE"),
        ("redirect", "run.get", "UNEXPECTED_ERROR"),
        ("issuer_denied", "run.get", "AUTHORIZATION_FAILURE"),
    ],
)
def test_runtime_transport_uses_real_exchange_and_sdk_over_tls(
    tls_fixture, secret_file, monkeypatch, caplog, mode, operation, expected
):
    from src.infrastructure.mlflow.transport import MLflowTransport, NotDispatched, RemoteFailure

    tls, ca_file = tls_fixture
    issuer, issued, sdk = [], [], []
    run_id = "a" * 32

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, response, *, location=None):
            payload = json.dumps(response).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            if location:
                self.send_header("Location", location)
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if self.path == "/oauth":
                issuer.append(parse_qs(data.decode()))
                self.respond(200, {"access_token": ACCESS})
            else:
                self._sdk()

        def do_GET(self):
            if self.path == "/jwt?get_jwt_key=true":
                assert self.headers["Authorization"] == f"Bearer {ACCESS}"
                if mode == "issuer_denied":
                    self.respond(403, {"message": SECRET})
                    return
                jwt = f"{JWT}.{len(issued) + 1}"
                issued.append(jwt)
                self.respond(200, {"jwt": jwt, "expires_in_mins": 10})
            else:
                self._sdk()

        def _sdk(self):
            sdk.append((self.command, self.path, self.headers["Authorization"]))
            if mode == "redirect":
                self.respond(302, {"message": SECRET}, location="/must-not-follow")
            elif mode == "denied" or (mode == "expired" and len(sdk) == 1):
                code = 403 if mode == "denied" else 401
                self.respond(code, {"error_code": "PERMISSION_DENIED", "message": SECRET})
            else:
                self.respond(
                    200,
                    {
                        "run": {
                            "info": {"run_id": run_id, "experiment_id": "1", "status": "RUNNING"},
                            "data": {},
                        }
                    },
                )

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    previous = dict(os.environ)
    for key in ("MLFLOW_TRACKING_TOKEN", "MLFLOW_TRACKING_USERNAME", "MLFLOW_TRACKING_PASSWORD"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("MLFLOW_TRACKING_SERVER_CERT_PATH", str(ca_file))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    monkeypatch.setenv("ML_MLFLOW_WRITER_SECRET_FILE", str(secret_file))
    configured = dict(os.environ)
    with _running(server) as port:
        url = f"https://127.0.0.1:{port}"
        provider = auth.MLflowCredentialProvider(
            _config(
                secret_file,
                oauth_endpoint=url + "/oauth",
                jwt_endpoint=url + "/jwt",
                ca_file=ca_file,
            )
        )
        transport = MLflowTransport(url, credentials=provider)
        args = (run_id,) if operation == "run.get" else ("1", {}, "synthetic")
        if expected == "success":
            assert transport.call(operation, *args)["run_id"] == run_id
            assert transport.call(operation, *args)["run_id"] == run_id
            assert len(issuer) == 2 and len(sdk) == 3
            assert [request[2] for request in sdk] == [
                f"Bearer {issued[0]}",
                f"Bearer {issued[1]}",
                f"Bearer {issued[1]}",
            ]
        else:
            with pytest.raises(RemoteFailure) as failure:
                transport.call(operation, *args)
            assert failure.value.code == expected
            assert isinstance(failure.value, NotDispatched) == (mode == "issuer_denied")
            assert len(issuer) == 1 and len(sdk) == (0 if mode == "issuer_denied" else 1)
            if mode == "issuer_denied":
                assert failure.value.evidence["auth_http_status"] == 403
                assert "http_status" not in failure.value.evidence
            else:
                assert sdk[0][2] == f"Bearer {issued[0]}"
    assert all(request["client_secret"] == [SECRET] for request in issuer)
    assert all("/must-not-follow" not in request[1] for request in sdk)
    assert all(value not in caplog.text for value in (JWT, ACCESS, SECRET, str(secret_file)))
    assert dict(os.environ) == configured
    assert (previous.keys() - configured.keys()) <= {
        "MLFLOW_TRACKING_TOKEN",
        "MLFLOW_TRACKING_USERNAME",
        "MLFLOW_TRACKING_PASSWORD",
    }


def test_transport_401_does_not_invalidate_already_published_new_generation(
    secret_file, monkeypatch
):
    from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure

    tokens = iter(("synthetic-first", "synthetic-current"))
    monkeypatch.setattr(auth, "_run_exchange", lambda *_: auth._Issued(next(tokens), 180))
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    transport = MLflowTransport(
        "https://runtime.example.invalid", credentials=provider, authentication={}
    )
    attempts = []

    def deliver(operation, args, deadline, timeout, authentication, lease, fence):
        attempts.append(lease.generation)
        if len(attempts) == 1:
            provider.invalidate(lease.generation)
            current = provider.get_credentials(deadline=deadline)
            assert current.generation is not lease.generation
            raise RemoteFailure("AUTHENTICATION_FAILURE", "HTTP_RESPONSE", http_status=401)
        assert lease.token == "synthetic-current"
        return "matching-model"

    monkeypatch.setattr(transport, "_invoke", deliver)
    assert transport.call("model_version.lookup", "name", "attempt") == "matching-model"
    assert len(attempts) == 2
    assert provider.get_credentials(deadline=time.monotonic() + 1).generation is attempts[-1]


@pytest.mark.parametrize("operation", ["run.get", "run.terminate"])
def test_transport_401_respects_deadline_while_provider_state_is_locked(
    secret_file, monkeypatch, operation
):
    from src.infrastructure.mlflow.transport import MLflowTransport, RemoteFailure

    exchange = iter(("synthetic-rejected", "synthetic-replacement"))
    monkeypatch.setattr(auth, "_run_exchange", lambda *_: auth._Issued(next(exchange), 120))
    provider = auth.MLflowCredentialProvider(_config(secret_file))
    rejected = _get(provider)
    transport = MLflowTransport(
        "https://runtime.example.invalid", credentials=provider, authentication={}
    )
    request_started = threading.Event()
    respond = threading.Event()
    dispatched = []

    def reject(*arguments):
        dispatched.append(arguments[0])
        request_started.set()
        assert respond.wait(3)
        raise RemoteFailure("AUTHENTICATION_FAILURE", "HTTP_RESPONSE", http_status=401)

    monkeypatch.setattr(transport, "_invoke", reject)
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(transport.call, operation, "run", deadline=time.time() + 0.5)
        assert request_started.wait(3)
        # The lock cannot be released until the caller has returned its 401.
        with provider._lock:
            respond.set()
            with pytest.raises(RemoteFailure) as error:
                result.result(timeout=1.5)
            assert error.value.code == "AUTHENTICATION_FAILURE"
            assert error.value.evidence["http_status"] == 401

    assert dispatched == [operation]
    refreshed = _get(provider)
    assert refreshed.token == "synthetic-replacement"
    provider.invalidate(rejected.generation)
    assert _get(provider).generation is refreshed.generation
