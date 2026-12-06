"""Disposable SQL Identity and the real TCP Gateway shared by Serving qualifications."""

import asyncio
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import jwt
import pytest

from src.domain.identity.models import Session
from src.infrastructure.persistence.identity_schema import users
from src.infrastructure.persistence.identity_sql import IdentitySQL, SQLIdentityRepository


def await_condition(operation, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            value = operation()
            if value:
                return value
        except httpx.TransportError:
            pass
        time.sleep(0.2)
    pytest.fail("Disposable Serving recovery exceeded its test deadline")


def disposable_sql_urls(*, required=False):
    writer = os.getenv("ML_TEST_WRITER_IDENTITY_DATABASE_URL")
    reader = os.getenv("ML_TEST_GATEWAY_IDENTITY_DATABASE_URL")
    serving = os.getenv("ML_TEST_SERVING_IDENTITY_DATABASE_URL")
    if not (writer and reader and serving):
        message = "Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery"
        if required or os.getenv("ML_REQUIRE_SERVING_RECOVERY") == "1":
            pytest.fail(message)
        pytest.skip(message)
    return writer, reader, serving


def local_control_environment(environment: dict[str, str], serving_reader: str) -> dict[str, str]:
    control = {
        **environment,
        "ML_DEPLOYMENT_ROLE": "control",
        "ML_SERVING_BACKEND": "local",
        "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL": serving_reader,
    }
    for key in (
        "APP_IDENTITY_DATABASE_URL",
        "ML_TEST_WRITER_IDENTITY_DATABASE_URL",
        "ML_TEST_GATEWAY_IDENTITY_DATABASE_URL",
        "ML_TEST_SERVING_IDENTITY_DATABASE_URL",
        "ML_TEST_BUILDER_IDENTITY_DATABASE_URL",
    ):
        control.pop(key, None)
    return control


def control_exit_message(returncode: int | None, stderr: bytes) -> str:
    message = f"Local Control exited with status {returncode}"
    for line in reversed(stderr.splitlines()):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("event") != "runtime.command.failed":
            continue
        if record.get("error_code") == "INVALID_RUNTIME_CONFIGURATION":
            for key in (
                "APP_IDENTITY_DATABASE_URL",
                "ML_LOCAL_SERVING_IDENTITY_DATABASE_URL",
                "ML_DEPLOYMENT_ROLE",
                "ML_SERVING_BACKEND",
            ):
                if record.get("message") == f"Invalid runtime setting {key}":
                    return f"{message}: INVALID_RUNTIME_CONFIGURATION ({key})"
            return f"{message}: INVALID_RUNTIME_CONFIGURATION"
    return message


@contextmanager
def authenticated_gateway(
    settings, actor, monkeypatch, tmp_path, *, required=False, environment=None
):
    writer, reader, serving = disposable_sql_urls(required=required)
    secret, session_id = secrets.token_hex(32), uuid4().hex
    user_id = uuid4().hex
    env = {
        "APP_IDENTITY_DATABASE_URL": reader,
        "APP_JWT_SECRET": secret,
        "ML_DATABASE_URL": settings.database_url,
        "ML_ARTIFACT_ROOT": str(settings.artifact_root),
        "ML_DATASET_ROOT": str(settings.dataset_root),
        "ML_EXECUTION_ROOT": str(settings.execution_root),
        "ML_DEPLOYMENT_ROLE": "gateway",
        "ML_LOG_LEVEL": "INFO",
        **(environment or {}),
    }
    gateway = None
    sql = IdentitySQL(writer, role="management")
    repository = SQLIdentityRepository(sql)
    try:
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=5)
        with sql.transaction() as connection:
            connection.execute(
                users.insert().values(
                    user_id=user_id,
                    tenant_id=actor.tenant_id,
                    username=user_id,
                    active=True,
                    password_hash="unusable-test-hash",
                    permissions=["ml:predict"],
                    created_at=now,
                )
            )
        # These private test sessions are revoked during disposal.
        asyncio.run(
            repository.create_session(
                Session(session_id, user_id, actor.tenant_id, "test-only", expires)
            )
        )
        token = jwt.encode(
            {
                "sub": user_id,
                "tenant": actor.tenant_id,
                "session": session_id,
                "jti": "test-only",
                "exp": expires,
                "iat": now,
                "iss": "backend",
                "aud": "backend-api",
            },
            secret,
            algorithm="HS256",
        )
        with monkeypatch.context() as scoped:
            for key, value in env.items():
                if key != "APP_IDENTITY_DATABASE_URL":
                    scoped.setenv(key, value)
            scoped.delenv("APP_IDENTITY_DATABASE_URL", raising=False)
            scoped.setenv("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL", serving)
            gateway_env = {**os.environ, "APP_IDENTITY_DATABASE_URL": reader}
            gateway_env.pop("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL", None)
            with socket.socket() as listener, (tmp_path / "gateway.log").open("wb") as log:
                listener.bind(("127.0.0.1", 0))
                listener.listen()
                gateway_port = listener.getsockname()[1]
                gateway = subprocess.Popen(
                    [
                        sys.executable,
                        "-m",
                        "uvicorn",
                        "bootstrap.ml_gateway:create_app",
                        "--factory",
                        "--fd",
                        str(listener.fileno()),
                    ],
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    pass_fds=(listener.fileno(),),
                    env=gateway_env,
                )
            with httpx.Client(
                base_url=f"http://127.0.0.1:{gateway_port}",
                trust_env=False,
                timeout=2,
                headers={"Authorization": f"Bearer {token}"},
            ) as client:
                await_condition(lambda: client.get("/health/ready").status_code == 200)
                yield client
    finally:
        if gateway is not None:
            if gateway.poll() is None:
                gateway.kill()
            gateway.wait(timeout=5)
        try:
            asyncio.run(repository.revoke_session(actor.tenant_id, session_id))
        finally:
            sql.close()
