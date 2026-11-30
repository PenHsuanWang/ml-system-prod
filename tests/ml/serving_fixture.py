"""Disposable MongoDB identity and the real TCP Gateway shared by Serving qualifications."""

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
from pymongo import MongoClient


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


def disposable_mongo_uri(*, required=False):
    uri = os.getenv("ML_TEST_SERVING_MONGO_URI")
    if not uri:
        message = (
            "Set ML_TEST_SERVING_MONGO_URI to disposable MongoDB for authenticated TCP recovery"
        )
        if required or os.getenv("ML_REQUIRE_SERVING_RECOVERY") == "1":
            pytest.fail(message)
        pytest.skip(message)
    return uri


@contextmanager
def authenticated_gateway(
    settings, actor, monkeypatch, tmp_path, *, required=False, environment=None
):
    mongo_uri = disposable_mongo_uri(required=required)
    mongo_name, secret = "recovery_" + uuid4().hex, secrets.token_hex(32)
    env = {
        "APP_MONGO_URI": mongo_uri,
        "APP_MONGO_DATABASE": mongo_name,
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
    mongo = MongoClient(mongo_uri, serverSelectionTimeoutMS=3000)
    try:
        now = datetime.now(UTC)
        expires = now + timedelta(minutes=5)
        mongo[mongo_name].identity_users.insert_one(
            {
                "_id": actor.actor_id,
                "tenant_id": actor.tenant_id,
                "active": True,
                "permissions": ["ml:predict"],
            }
        )
        mongo[mongo_name].identity_sessions.insert_one(
            {
                "_id": "disposable-session",
                "user_id": actor.actor_id,
                "tenant_id": actor.tenant_id,
                "revoked": False,
                "jti": "test-only",
                "expires_at": expires,
            }
        )
        token = jwt.encode(
            {
                "sub": actor.actor_id,
                "tenant": actor.tenant_id,
                "session": "disposable-session",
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
                scoped.setenv(key, value)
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
        mongo.drop_database(mongo_name)
        mongo.close()
