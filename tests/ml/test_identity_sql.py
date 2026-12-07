"""Identity SQL contracts. PostgreSQL tests own exact, disposable names."""

import asyncio
import os
import secrets
import shutil
import subprocess
import threading
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from time import monotonic
from uuid import uuid4

import jwt
import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from psycopg import sql
from sqlalchemy.engine import URL
from sqlalchemy.exc import DBAPIError

from src.application.identity.service import IdentityService
from src.domain.identity.errors import AuthenticationFailed, IdentityUnavailable, UserAlreadyExists
from src.domain.identity.models import Session, User
from src.domain.identity.ports import IdentityRepository
from src.domain.ml import AuthenticationRequired, Forbidden, TransientDependency, Unavailable
from src.infrastructure.ml_identity_sql import SQLActiveActorResolver, SQLActorResolver
from src.infrastructure.persistence.identity_schema import (
    active_actors,
    active_sessions,
    login_attempts,
    sessions,
    users,
)
from src.infrastructure.persistence.identity_sql import (
    IdentityConnectionUnavailable,
    IdentitySQL,
    SQLIdentityRepository,
    _storage_error,
    decode_identity_permissions,
)
from src.infrastructure.security import JwtTokenCodec

PREVIOUS = "0011_training_liveness"
REVISION = "0012_identity"
NOW = datetime(2026, 12, 5, 12, 10, 5, 123456, tzinfo=UTC)
SECRET = "pr01-synthetic-token-signing-key-only"
TENANT = "site-A"
USER = User("Account-A", TENANT, "alpha", "synthetic-hash", frozenset({"ml.predict"}), True, NOW)
SESSION = Session("Session-A", USER.user_id, TENANT, "jti-A", NOW + timedelta(minutes=1))
GRANTS = Path("deploy/identity-grants.sql")
RUNTIME_ROLES = ("management", "operator", "gateway", "serving", "builder")


def migration(url: URL | str) -> Config:
    config = Config("alembic.ini")
    config.attributes["database_url"] = sa.make_url(url).render_as_string(hide_password=False)
    return config


@dataclass
class PostgresTarget:
    admin: URL
    owner: URL
    logins: dict[str, URL]

    def grant_roles(self) -> None:
        psql = shutil.which("psql")
        assert psql, "Install psql for authenticated Identity role tests"
        arguments = [
            psql,
            "-X",
            "-h",
            str(self.owner.host),
            "-p",
            str(self.owner.port or 5432),
            "-U",
            str(self.owner.username),
            "-d",
            str(self.owner.database),
            "-f",
            str(GRANTS),
        ]
        for role in RUNTIME_ROLES:
            arguments.extend(("-v", f"{role}_role={self.logins[role].username}"))
        result = subprocess.run(
            arguments,
            env={**os.environ, "PGPASSWORD": self.owner.password or ""},
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert result.returncode == 0, result.stderr


@pytest.fixture(scope="session")
def postgres_url():
    url = os.getenv("IDENTITY_TEST_POSTGRES_ADMIN_URL")
    if not url:
        pytest.skip("Dedicated disposable PostgreSQL test environment not enrolled")
    url = sa.make_url(url)
    assert url.drivername == "postgresql+psycopg"
    assert url.host in ("localhost", "127.0.0.1", "::1"), (
        "Use a local disposable PostgreSQL cluster"
    )
    assert not {"host", "hostaddr", "service"} & url.query.keys()
    return url


@pytest.fixture
def postgres(postgres_url, owned_postgres_database):
    roles = ("owner", *RUNTIME_ROLES, "control")
    suffix = uuid4().hex[:16]
    logins = {}
    bootstrap = sa.create_engine(postgres_url, hide_parameters=True)
    try:
        with bootstrap.begin() as connection:
            for role in roles:
                name, password = f"id_{role}_{suffix}", secrets.token_hex(18)
                statement = sql.SQL(
                    "CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB "
                    "NOINHERIT NOBYPASSRLS PASSWORD {}"
                ).format(sql.Identifier(name), sql.Literal(password))
                connection.exec_driver_sql(statement.as_string())
                logins[role] = postgres_url.set(username=name, password=password)
        with owned_postgres_database(postgres_url, owner=logins["owner"].username) as url:
            logins = {role: login.set(database=url.database) for role, login in logins.items()}
            yield PostgresTarget(url, logins["owner"], logins)
    finally:
        with bootstrap.begin() as connection:
            for login in logins.values():
                statement = sql.SQL("DROP ROLE IF EXISTS {}").format(sql.Identifier(login.username))
                connection.exec_driver_sql(statement.as_string())
        bootstrap.dispose()


@pytest.fixture(params=("sqlite", "postgres"))
def target(request, tmp_path):
    if request.param == "sqlite":
        url = "sqlite:///" + str(tmp_path / "identity.db")
        command.upgrade(migration(url), "head")
        return url
    postgres = request.getfixturevalue("postgres")
    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    return postgres.logins["management"]


@pytest.fixture
async def repository(target):
    resource = IdentitySQL(target, role="management")
    try:
        repository: IdentityRepository = SQLIdentityRepository(resource, clock=lambda: NOW)
        await repository.ensure_indexes()
        yield resource, repository
    finally:
        await resource.aclose()


def test_fresh_migration_and_empty_downgrade(target, request):
    owner_url = target
    if sa.make_url(target).get_backend_name() == "postgresql":
        owner_url = request.getfixturevalue("postgres").owner
    config = migration(owner_url)
    engine = sa.create_engine(owner_url)
    with engine.connect() as connection:
        assert connection.scalar(sa.text("SELECT version_num FROM alembic_version")) == REVISION
    engine.dispose()
    if sa.make_url(target).get_backend_name() == "sqlite":
        command.downgrade(config, PREVIOUS)
        assert "sessions" not in inspect_tables(target)
        command.upgrade(config, "head")
        assert "sessions" in inspect_tables(target)
        resource = IdentitySQL(target, role="management")
        try:
            with resource.transaction() as connection:
                connection.execute(users.insert().values(**user_values(USER)))
            with pytest.raises(RuntimeError, match="discard Identity data"):
                command.downgrade(config, PREVIOUS)
            assert "sessions" in inspect_tables(target)
        finally:
            resource.close()


def inspect_tables(url):
    engine = sa.create_engine(url)
    try:
        return sa.inspect(engine).get_table_names()
    finally:
        engine.dispose()


def test_postgres_upgrade_preserves_ml_data_and_owner(postgres):
    config = migration(postgres.owner)
    command.upgrade(config, PREVIOUS)
    engine = sa.create_engine(postgres.owner)
    try:
        with engine.begin() as connection:
            assert connection.execute(
                sa.text(
                    "SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles "
                    "WHERE rolname=current_user"
                )
            ).one() == (False, False, False)
            connection.execute(
                sa.text("INSERT INTO ml_tenants (tenant_id, revision) VALUES ('old', 7)")
            )
        command.upgrade(config, "head")
        with engine.connect() as connection:
            ddl = connection.begin()
            assert (
                connection.scalar(sa.text("SELECT revision FROM ml_tenants WHERE tenant_id='old'"))
                == 7
            )
            assert connection.scalar(sa.text("SELECT version_num FROM alembic_version")) == REVISION
            connection.exec_driver_sql(
                "ALTER TABLE ml_tenants ADD COLUMN identity_owner_probe integer"
            )
            ddl.rollback()
        assert "identity_owner_probe" not in {
            column["name"] for column in sa.inspect(engine).get_columns("ml_tenants")
        }
        assert set(sa.inspect(engine).get_view_names(schema="identity")) == {
            "v_active_actors",
            "v_active_sessions",
        }
        command.downgrade(config, PREVIOUS)
        assert "identity" not in sa.inspect(engine).get_schema_names()
        command.upgrade(config, "head")
        with engine.begin() as connection:
            connection.execute(users.insert().values(**user_values(USER)))
        with pytest.raises(RuntimeError, match="discard Identity data"):
            command.downgrade(config, PREVIOUS)
        with engine.connect() as connection:
            assert connection.scalar(sa.text("SELECT version_num FROM alembic_version")) == REVISION
            assert connection.scalar(sa.select(users.c.user_id)) == USER.user_id
    finally:
        engine.dispose()


def test_postgres_precreated_schema_requires_exact_owner(postgres):
    config = migration(postgres.owner)
    command.upgrade(config, PREVIOUS)
    engine = sa.create_engine(postgres.admin)
    try:
        with engine.begin() as connection:
            preparer = connection.dialect.identifier_preparer
            database = preparer.quote_identifier(postgres.admin.database)
            owner = preparer.quote_identifier(postgres.owner.username)
            connection.exec_driver_sql("CREATE SCHEMA identity")
            connection.exec_driver_sql(f"REVOKE CREATE ON DATABASE {database} FROM {owner}")
        with pytest.raises(sa.exc.DBAPIError, match="Identity schema must belong"):
            command.upgrade(config, REVISION)
        with engine.begin() as connection:
            assert connection.scalar(sa.text("SELECT version_num FROM alembic_version")) == PREVIOUS
            connection.exec_driver_sql(f"ALTER SCHEMA identity OWNER TO {owner}")
        command.upgrade(config, REVISION)
        assert set(sa.inspect(engine).get_table_names(schema="identity")) == {
            "users",
            "sessions",
            "login_attempts",
        }
    finally:
        engine.dispose()


def user_values(user):
    return {
        "user_id": user.user_id,
        "tenant_id": user.tenant_id,
        "username": user.username,
        "password_hash": user.password_hash,
        "permissions": sorted(user.permissions),
        "active": user.active,
        "created_at": user.created_at,
    }


async def test_repository_scoping_uniqueness_fk_and_revocation(repository):
    resource, repo = repository
    offset = timezone(timedelta(hours=5, minutes=45))
    old = datetime(1969, 12, 31, 23, 59, 59, 999999, tzinfo=UTC)
    user = replace(USER, permissions=frozenset({"ml.predict", "ml.dataset.read"}), created_at=old)
    await repo.create_user(replace(user, created_at=old.astimezone(offset)))
    assert await repo.get_user(TENANT, user.user_id) == user
    assert await repo.get_user(TENANT.lower(), user.user_id) is None
    assert await repo.get_user(TENANT, user.user_id.lower()) is None
    assert await repo.find_username(TENANT, user.username.upper()) is None
    with pytest.raises(UserAlreadyExists):
        await repo.create_user(replace(user, user_id="Duplicate"))
    with pytest.raises(IdentityUnavailable, match="^Identity storage is unavailable$"):
        await repo.create_user(replace(user, username="other"))
    await repo.create_user(replace(user, tenant_id="foreign", user_id="Foreign"))
    assert await repo.list_users(TENANT, 1) == [user]
    assert await repo.find_username("foreign", user.username) is not None
    with resource.transaction() as connection:
        if connection.dialect.name == "sqlite":
            assert connection.exec_driver_sql(
                "SELECT typeof(created_at), created_at FROM users WHERE tenant_id = ?", (TENANT,)
            ).one() == ("integer", -1)
        assert connection.scalar(
            sa.select(users.c.permissions).where(users.c.tenant_id == TENANT)
        ) == [
            "ml.dataset.read",
            "ml.predict",
        ]
    with pytest.raises(IdentityUnavailable):
        await repo.create_session(replace(SESSION, tenant_id="foreign"))
    with pytest.raises(IdentityUnavailable):
        await repo.create_session(replace(SESSION, expires_at=NOW.replace(tzinfo=None)))
    await repo.create_session(replace(SESSION, expires_at=SESSION.expires_at.astimezone(offset)))
    session = await repo.get_session(TENANT, SESSION.session_id)
    assert session == SESSION
    assert session.expires_at.tzinfo is UTC
    assert await repo.get_session("foreign", SESSION.session_id) is None
    assert await repo.get_session(TENANT, SESSION.session_id.lower()) is None
    await repo.revoke_session("foreign", SESSION.session_id)
    assert (await repo.get_session(TENANT, SESSION.session_id)).revoked is False
    await repo.revoke_session(TENANT, SESSION.session_id)
    await SQLIdentityRepository(resource, clock=lambda: NOW + timedelta(seconds=5)).revoke_session(
        TENANT,
        SESSION.session_id,
    )
    assert (await repo.get_session(TENANT, SESSION.session_id)).revoked is True
    with resource.transaction() as connection:
        stamp = connection.scalar(sa.select(sessions.c.revoked_at))
        assert stamp == NOW and stamp.tzinfo is UTC


def token(overrides=None, *, secret=SECRET, algorithm="HS256", omit=None):
    now = datetime.now(UTC)
    claims = {
        "sub": USER.user_id,
        "tenant": TENANT,
        "session": SESSION.session_id,
        "jti": SESSION.jti,
        "iat": now,
        "exp": now + timedelta(minutes=5),
        "iss": "identity-test",
        "aud": "gateway-test",
    }
    claims.update(overrides or {})
    if omit:
        del claims[omit]
    return jwt.encode(claims, secret, algorithm=algorithm)


async def test_resolvers_recheck_current_session_and_active_user(repository, request):
    resource, repo = repository
    target = request.getfixturevalue("target")
    if sa.make_url(target).get_backend_name() == "postgresql":
        postgres = request.getfixturevalue("postgres")
        gateway_url, builder_url = postgres.logins["gateway"], postgres.logins["builder"]
    else:
        gateway_url = builder_url = target
    gateway = IdentitySQL(gateway_url, role="gateway")
    builder = IdentitySQL(builder_url, role="dataset-build")
    now = SESSION.expires_at - timedelta(microseconds=1)
    resolver = SQLActorResolver(gateway, SECRET, "identity-test", "gateway-test", clock=lambda: now)
    active = SQLActiveActorResolver(builder)
    try:
        await repo.create_user(USER)
        await repo.create_session(SESSION)
        assert await resolver.ready() and active.ready()
        assert (await resolver.resolve(token())).permissions == {"ml.predict", "ml:predict"}
        assert active.resolve_active(TENANT, USER.user_id).permissions == {
            "ml.predict",
            "ml:predict",
        }
        for bad in (
            token(secret="a" * 32),
            token(secret="a" * 64, algorithm="HS512"),
            token({"iss": "wrong"}),
            token({"aud": "wrong"}),
            token({"exp": 1}),
            token({"iat": None}),
            token(omit="iat"),
            token({"tenant": TENANT.lower()}),
            token({"sub": USER.user_id.lower()}),
            token({"jti": SESSION.jti.lower()}),
            token({"session": SESSION.session_id.lower()}),
            token({"tenant": ""}),
        ):
            with pytest.raises(AuthenticationRequired):
                await resolver.resolve(bad)
        await repo.update_user(
            TENANT, USER.user_id, active=None, permissions=frozenset({"ml.train"})
        )
        assert (await resolver.resolve(token())).permissions == {"ml.train", "ml:train"}
        assert active.resolve_active(TENANT, USER.user_id).permissions == {"ml.train", "ml:train"}
        with pytest.raises(Forbidden):
            active.resolve_active(TENANT.lower(), USER.user_id)
        now = SESSION.expires_at
        for _ in range(2):
            with pytest.raises(AuthenticationRequired):
                await resolver.resolve(token())
            now += timedelta(microseconds=1)
        now = NOW
        await repo.update_user(TENANT, USER.user_id, active=False, permissions=None)
        with pytest.raises(AuthenticationRequired):
            await resolver.resolve(token())
        with pytest.raises(Forbidden):
            active.resolve_active(TENANT, USER.user_id)
        await repo.update_user(TENANT, USER.user_id, active=True, permissions=None)
        await repo.revoke_session(TENANT, SESSION.session_id)
        with pytest.raises(AuthenticationRequired):
            await resolver.resolve(token())
        assert active.resolve_active(TENANT, USER.user_id).permissions == {"ml.train", "ml:train"}
        await gateway.aclose()
        with pytest.raises(Unavailable):
            await resolver.resolve(token())
        assert not await resolver.ready()
    finally:
        await gateway.aclose()
        await builder.aclose()


async def test_authentication_locally_rejects_invalid_jwt_before_database(tmp_path):
    resource = IdentitySQL("sqlite:///" + str(tmp_path / "no-schema.db"), role="serving")
    resolver = SQLActorResolver(resource, SECRET, "identity-test", "gateway-test")
    try:
        with pytest.raises(AuthenticationRequired):
            await resolver.resolve(token(omit="jti"))
        with pytest.raises(Unavailable):
            await resolver.resolve(token())
        assert not await resolver.ready()
    finally:
        await resolver.aclose()


def limiter_state(resource, tenant=TENANT):
    with resource.transaction() as connection:
        return connection.execute(
            sa.select(login_attempts.c.count, login_attempts.c.expires_at).where(
                login_attempts.c.tenant_id == tenant,
            )
        ).one_or_none()


async def test_limiter_atomic_insert_increment_rollover_and_clear(repository, target):
    resource, first = repository
    second_resource = IdentitySQL(target, role="management")
    second = SQLIdentityRepository(second_resource)
    cutoff = NOW + timedelta(minutes=5)
    try:
        attempts = await asyncio.gather(
            *(
                (first if index % 2 else second).consume_login_attempt(TENANT, "unknown", NOW)
                for index in range(24)
            )
        )
        assert attempts.count(True) == 5
        assert limiter_state(resource) == (24, cutoff)
        assert not await first.consume_login_attempt(
            TENANT, "unknown", cutoff - timedelta(microseconds=1)
        )
        assert limiter_state(resource) == (25, cutoff)
        rollover = await asyncio.gather(
            *(
                (first if index % 2 else second).consume_login_attempt(TENANT, "unknown", cutoff)
                for index in range(12)
            )
        )
        assert rollover.count(True) == 5
        assert limiter_state(resource) == (12, cutoff + timedelta(minutes=5))
        cleared, _ = await asyncio.gather(
            first.clear_login_attempts(TENANT, "unknown"),
            second.consume_login_attempt(TENANT, "unknown", cutoff),
        )
        assert cleared is None
        assert limiter_state(resource) in (None, (1, cutoff + timedelta(minutes=5)))
        await first.clear_login_attempts(TENANT, "unknown")
        assert await second.consume_login_attempt(
            TENANT, "unknown", cutoff + timedelta(microseconds=1)
        )
        assert limiter_state(resource) == (1, cutoff + timedelta(minutes=5, microseconds=1))
    finally:
        await second_resource.aclose()


async def test_limiter_collision_fails_closed_without_touching_existing_tenant(repository):
    resource, repo = repository
    key = SQLIdentityRepository._attempt_key(TENANT, "unknown")
    with resource.transaction() as connection:
        connection.execute(
            login_attempts.insert().values(
                attempt_key=key,
                tenant_id="foreign",
                count=2,
                expires_at=NOW,
            )
        )
    with pytest.raises(IdentityUnavailable):
        await repo.consume_login_attempt(TENANT, "unknown", NOW)
    await repo.clear_login_attempts(TENANT, "unknown")
    assert limiter_state(resource, "foreign") == (2, NOW)


async def test_login_preserves_casefold_dummy_verification_and_success_reset(repository):
    resource, repo = repository

    class Passwords:
        checked = []

        async def hash(self, password):
            return USER.password_hash

        async def verify(self, password, password_hash):
            self.checked.append(password_hash)
            return password == "synthetic-pass" and password_hash == USER.password_hash

    passwords = Passwords()

    def clock():
        return datetime.now(UTC).replace(microsecond=123456)

    codec = JwtTokenCodec(SECRET, "identity-test", "gateway-test")
    service = IdentityService(
        repo,
        passwords,
        codec,
        access_token_seconds=60,
        dummy_password_hash="dummy",
        clock=clock,
    )
    admin = await service.bootstrap_admin(TENANT, "CaseTest", "synthetic-pass")
    assert admin.username == "casetest"
    for _ in range(6):
        with pytest.raises(AuthenticationFailed):
            await service.login(TENANT, "MISSING", "synthetic-pass")
    assert passwords.checked == ["dummy"] * 5
    with pytest.raises(AuthenticationFailed):
        await service.login(TENANT, "CASETEST", "incorrect")
    result = await service.login(TENANT, "CaseTest", "synthetic-pass")
    assert (await service.authenticate(result.access_token)).user_id == admin.user_id
    claims = codec.decode(result.access_token)
    assert (await repo.get_session(TENANT, claims.session_id)).expires_at.microsecond == 0
    with resource.transaction() as connection:
        assert connection.scalars(sa.select(login_attempts.c.count)).all() == [6]


async def test_cleanup_is_bounded_and_retains_users_and_live_rows(repository):
    resource, repo = repository
    expired = NOW - timedelta(hours=24)
    await repo.create_user(USER)
    with resource.transaction() as connection:
        connection.execute(
            sessions.insert(),
            [
                {
                    "session_id": f"past-{index:03d}",
                    "tenant_id": TENANT,
                    "user_id": USER.user_id,
                    "jti": "shared-jti",
                    "expires_at": expired,
                    "revoked": True,
                }
                for index in range(201)
            ],
        )
        connection.execute(
            login_attempts.insert(),
            [
                {
                    "attempt_key": f"past-{index:03d}",
                    "tenant_id": TENANT,
                    "count": 1,
                    "expires_at": NOW,
                }
                for index in range(201)
            ],
        )
    await repo.create_session(
        replace(SESSION, session_id="retained", expires_at=expired + timedelta(microseconds=1))
    )
    await repo.create_session(SESSION)
    await repo.consume_login_attempt(TENANT, "fresh", NOW)
    assert await repo.cleanup_expired(NOW) == (200, 200)
    assert await repo.cleanup_expired(NOW) == (1, 1)
    assert await repo.cleanup_expired(NOW) == (0, 0)
    assert await repo.get_user(TENANT, USER.user_id) == USER
    assert await repo.get_session(TENANT, "retained") is not None
    assert await repo.get_session(TENANT, SESSION.session_id) == SESSION
    assert limiter_state(resource) == (1, NOW + timedelta(minutes=5))
    with pytest.raises(ValueError):
        await repo.cleanup_expired(NOW, limit=201)


async def test_postgres_unelevated_roles_and_lookup_plans(postgres, capsys):
    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    owner = sa.create_engine(postgres.owner, hide_parameters=True)
    try:
        with owner.begin() as connection:
            control = connection.dialect.identifier_preparer.quote_identifier(
                postgres.logins["control"].username,
            )
            connection.exec_driver_sql(f"GRANT SELECT ON ml_tenants TO {control}")
            connection.execute(users.insert().values(**user_values(USER)))
            connection.execute(
                sessions.insert().values(
                    session_id=SESSION.session_id,
                    user_id=USER.user_id,
                    tenant_id=TENANT,
                    jti=SESSION.jti,
                    revoked=False,
                    expires_at=SESSION.expires_at,
                )
            )
            connection.exec_driver_sql("""
                INSERT INTO identity.users
                SELECT 'user-' || i, 'plan-tenant', 'name-' || i, 'plan-hash',
                       ARRAY['ml.predict'], TRUE, CURRENT_TIMESTAMP
                FROM generate_series(1, 2000) AS i
            """)
            connection.exec_driver_sql("""
                INSERT INTO identity.sessions
                    (session_id, tenant_id, user_id, jti, expires_at, revoked)
                SELECT 'session-' || i, 'plan-tenant', 'user-' || i, 'jti',
                       CURRENT_TIMESTAMP, FALSE
                FROM generate_series(1, 2000) AS i
            """)
            connection.exec_driver_sql("ANALYZE identity.users")
            connection.exec_driver_sql("ANALYZE identity.sessions")
    finally:
        owner.dispose()

    for role in ("gateway", "serving", "builder"):
        resource = IdentitySQL(
            postgres.logins[role],
            role="dataset-build" if role == "builder" else role,
        )
        session_reader = role != "builder"
        allowed, denied = (
            (active_sessions, active_actors) if session_reader else (active_actors, active_sessions)
        )
        try:
            assert resource.ready(allowed)
            with resource.engine.connect() as connection:
                assigned = sa.select(allowed).where(
                    allowed.c.tenant_id == TENANT,
                    allowed.c.user_id == USER.user_id,
                )
                if session_reader:
                    assigned = assigned.where(allowed.c.session_id == SESSION.session_id)
                row = connection.execute(assigned).mappings().one()
                assert row["permissions"] == ["ml.predict"]
                assert "password_hash" not in row
                for operation in ("INSERT", "UPDATE", "DELETE", "TRUNCATE"):
                    assert not connection.scalar(
                        sa.text(
                            "SELECT has_table_privilege(:view, :operation)",
                        ),
                        {"view": allowed.fullname, "operation": operation},
                    )
                plan = assigned.compile(connection, compile_kwargs={"literal_binds": True})
                nodes = connection.exec_driver_sql(f"EXPLAIN (FORMAT JSON) {plan}").scalar()
                assert nodes[0]["Plan"]["Node Type"]
                with capsys.disabled():
                    plan_root = nodes[0]["Plan"]
                    children = [node["Node Type"] for node in plan_root.get("Plans", [])]
                    print(f"Identity {role} plan: {plan_root['Node Type']} {children}")
                connection.rollback()
                for forbidden in (
                    f"SELECT * FROM identity.{denied.name}",
                    "SELECT password_hash FROM identity.users",
                    "SELECT * FROM identity.sessions",
                    "SELECT * FROM identity.login_attempts",
                    "SELECT * FROM ml_tenants",
                    "DELETE FROM identity.v_active_actors",
                    "UPDATE identity.v_active_actors SET permissions = ARRAY['other']",
                    "INSERT INTO identity.v_active_actors (tenant_id, user_id) VALUES ('x', 'y')",
                    "CREATE TABLE identity.denied (id text)",
                ):
                    with pytest.raises(DBAPIError) as error:
                        connection.exec_driver_sql(forbidden)
                    assert error.value.orig.sqlstate == "42501"
                    connection.rollback()
        finally:
            await resource.aclose()

    operator = IdentitySQL(postgres.logins["operator"], role="operator")
    try:
        provisioning = SQLIdentityRepository(operator)
        await provisioning.ensure_indexes()
        new_user = replace(USER, user_id="operator-created", username="operator-user")
        await provisioning.create_user(new_user)
        assert await provisioning.get_user(TENANT, new_user.user_id) == new_user
        with pytest.raises(IdentityUnavailable):
            await provisioning.get_session(TENANT, SESSION.session_id)
        with pytest.raises(IdentityUnavailable):
            await provisioning.consume_login_attempt(TENANT, new_user.username, NOW)
        with pytest.raises(IdentityUnavailable):
            await provisioning.revoke_session(TENANT, SESSION.session_id)
    finally:
        await operator.aclose()

    for role, statements in {
        "management": ["DELETE FROM identity.users", "CREATE TABLE identity.denied (id text)"],
        "control": [
            "SELECT * FROM identity.users",
            "SELECT * FROM identity.v_active_sessions",
            "SELECT * FROM identity.v_active_actors",
        ],
    }.items():
        engine = sa.create_engine(postgres.logins[role], hide_parameters=True)
        try:
            with engine.connect() as connection:
                if role == "control":
                    assert connection.exec_driver_sql("SELECT * FROM ml_tenants").all() == []
                for statement in statements:
                    with pytest.raises(DBAPIError) as error:
                        connection.exec_driver_sql(statement)
                    assert error.value.orig.sqlstate == "42501"
                    connection.rollback()
        finally:
            engine.dispose()


async def test_postgres_cleanup_skips_locked_rollover_and_checks_expiry(postgres):
    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    resource = IdentitySQL(postgres.logins["management"], role="management")
    repository = SQLIdentityRepository(resource)
    try:
        assert await repository.consume_login_attempt(
            TENANT, "rollover", NOW - timedelta(minutes=5)
        )
        with resource.transaction() as connection:
            connection.execute(sa.select(login_attempts.c.attempt_key).with_for_update()).one()
            # The other physical connection must skip this in-use window.
            assert await repository.cleanup_expired(NOW) == (0, 0)
            with pytest.raises(IdentityUnavailable):
                await repository.consume_login_attempt(TENANT, "rollover", NOW)
            connection.execute(
                login_attempts.update().values(count=1, expires_at=NOW + timedelta(minutes=5))
            )
        assert await repository.cleanup_expired(NOW) == (0, 0)
        assert limiter_state(resource) == (1, NOW + timedelta(minutes=5))
        assert await repository.consume_login_attempt(TENANT, "rollover", NOW)
        assert limiter_state(resource) == (2, NOW + timedelta(minutes=5))
    finally:
        await resource.aclose()


async def test_cancellation_holds_physical_admission_and_shutdown(tmp_path):
    resource = IdentitySQL("sqlite:///" + str(tmp_path / "bounds.db"), role="operator")
    started, release = threading.Event(), threading.Event()
    loop_thread = threading.get_ident()

    def hold_connection():
        assert threading.get_ident() != loop_thread
        with resource.transaction() as connection:
            assert connection.scalar(sa.text("SELECT 1")) == 1
            started.set()
            assert release.wait(timeout=8)

    blocked = asyncio.create_task(resource.run(hold_connection))
    try:
        assert await asyncio.to_thread(started.wait, 3)
        blocked.cancel()
        with pytest.raises(asyncio.CancelledError):
            await blocked
        with pytest.raises(IdentityUnavailable):
            await resource.run(lambda: pytest.fail("Physical work exceeded admission"))
        with pytest.raises(IdentityUnavailable):
            with resource.transaction():
                pytest.fail("Pool checked out more than one connection")
    finally:
        release.set()
        await resource.aclose()
    assert resource.engine.pool.checkedout() == 0
    with pytest.raises(IdentityUnavailable):
        await resource.run(lambda: pytest.fail("A closed resource accepted work"))


async def test_postgres_role_timeouts_connection_loss_and_recovery(postgres, capsys):
    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    resource = IdentitySQL(postgres.logins["gateway"], role="gateway")
    admin = sa.create_engine(postgres.admin, hide_parameters=True)
    enough = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def session_read_after_loss():
        with resource.transaction() as connection:
            pid = connection.scalar(sa.text("SELECT pg_backend_pid()"))
            loop.call_soon_threadsafe(enough.set)
            assert release.wait(timeout=6)
            connection.execute(sa.select(active_sessions).limit(1))
            return pid

    start = monotonic()
    waiting = None
    try:
        with resource.transaction() as connection:
            assert connection.exec_driver_sql("SHOW lock_timeout").scalar() == "250ms"
            assert connection.exec_driver_sql("SHOW statement_timeout").scalar() == "1s"
            parameters = connection.connection.driver_connection.info.get_parameters()
            expected = {
                "target_session_attrs": "primary",
                "connect_timeout": "3",
                "keepalives": "1",
                "keepalives_idle": "5",
                "keepalives_interval": "2",
                "keepalives_count": "3",
                "tcp_user_timeout": "12000",
            }
            assert {key: parameters.get(key) for key in expected} == expected
        with pytest.raises(IdentityUnavailable):
            with resource.transaction() as connection:
                connection.exec_driver_sql("SELECT pg_sleep(2)")
        waiting = asyncio.create_task(resource.run(session_read_after_loss))
        await asyncio.wait_for(enough.wait(), 3)
        with admin.begin() as connection:
            pid = connection.execute(
                sa.text(
                    "SELECT pid FROM pg_stat_activity WHERE datname=:db AND usename=:login",
                ),
                {"db": postgres.admin.database, "login": postgres.logins["gateway"].username},
            ).scalar_one()
            assert (
                connection.execute(
                    sa.text("SELECT pg_terminate_backend(:pid, 1500)"),
                    {"pid": pid},
                ).scalar_one()
                is True
            )
        release.set()
        with pytest.raises(IdentityUnavailable, match="^Identity storage is unavailable$"):
            await asyncio.wait_for(waiting, 4)
        assert await resource.run(lambda: resource.ready(active_sessions))
        with resource.transaction() as connection:
            assert connection.scalar(sa.text("SELECT pg_backend_pid()")) != pid
        with capsys.disabled():
            print(
                f"Identity PostgreSQL timeout, disconnect and reconnect: {monotonic() - start:.2f}s"
            )
    finally:
        release.set()
        if waiting is not None:
            await asyncio.gather(waiting, return_exceptions=True)
        await resource.aclose()
        admin.dispose()


@pytest.mark.parametrize("mongo_configured", [False, True])
async def test_postgres_runtime_management_gateway_and_operator_without_mongo(
    postgres,
    monkeypatch,
    tmp_path,
    mongo_configured,
):
    from fastapi.testclient import TestClient

    from bootstrap.ml_api import create_app as management_app
    from bootstrap.ml_gateway import create_app as gateway_app
    from manage import create_admin

    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    owner = sa.create_engine(postgres.owner, hide_parameters=True)
    try:
        with owner.begin() as connection:
            name = connection.dialect.identifier_preparer.quote_identifier(
                postgres.logins["control"].username
            )
            connection.exec_driver_sql(f"GRANT SELECT ON ALL TABLES IN SCHEMA public TO {name}")
    finally:
        owner.dispose()

    def set_identity(role):
        monkeypatch.setenv(
            "APP_IDENTITY_DATABASE_URL", postgres.logins[role].render_as_string(hide_password=False)
        )

    monkeypatch.setenv("APP_IDENTITY_ENABLED", "true")
    monkeypatch.setenv("APP_TASK_BACKEND", "disabled")
    monkeypatch.setenv("APP_JWT_SECRET", SECRET)
    if mongo_configured:
        monkeypatch.setenv("APP_MONGO_ENABLED", "true")
        monkeypatch.setenv("APP_MONGO_URI", "mongodb://127.0.0.1:1")
    else:
        monkeypatch.delenv("APP_MONGO_ENABLED", raising=False)
        monkeypatch.delenv("APP_MONGO_URI", raising=False)
    monkeypatch.setenv(
        "ML_DATABASE_URL", postgres.logins["control"].render_as_string(hide_password=False)
    )
    monkeypatch.setenv("ML_ARTIFACT_ROOT", str(tmp_path / "artifacts"))
    monkeypatch.setenv("ML_DATASET_ROOT", str(tmp_path / "datasets"))
    monkeypatch.setenv("ML_EXECUTION_ROOT", str(tmp_path / "executions"))

    set_identity("operator")
    await create_admin(
        "runtime-test",
        "SqlOperator",
        "synthetic-password",
        additional_permissions=frozenset({"ml.predict"}),
    )
    set_identity("management")
    with TestClient(management_app()) as management:
        assert management.get("/health/ready").json() == {"ready": True}
        assert "mongodb" not in management.app.state.runtime.resources
        response = management.post(
            "/api/v1/identity/login",
            json={
                "tenant_id": "runtime-test",
                "username": "SqlOperator",
                "password": "synthetic-password",
            },
        )
        assert response.status_code == 200
        headers = {"Authorization": "Bearer " + response.json()["access_token"]}
        assert (
            management.get("/api/v1/identity/me", headers=headers).json()["username"]
            == "sqloperator"
        )

        set_identity("gateway")
        with TestClient(gateway_app()) as gateway:
            assert gateway.get("/health/ready").json() == {"ready": True}
            assert gateway.get("/api/v1/prediction/endpoints", headers=headers).status_code == 200
            assert management.post("/api/v1/identity/logout", headers=headers).status_code == 204
            assert gateway.get("/api/v1/prediction/endpoints", headers=headers).status_code == 401
            assert management.get("/api/v1/identity/me", headers=headers).status_code == 401


def test_postgres_cutover_validates_preserves_and_repeats_account_import(postgres, tmp_path):
    from bson.json_util import dumps

    from scripts.import_identity_accounts import accounts, import_accounts

    command.upgrade(migration(postgres.owner), "head")
    postgres.grant_roles()
    path = tmp_path / "private-accounts.json"
    row = {
        "_id": "a" * 32,
        "tenant_id": "fixture",
        "username": "CaseThing",
        "active": True,
        "password_hash": "synthetic-original-hash",
        "permissions": ["ml.train", "ml.predict", "ml.train"],
        "created_at": NOW.replace(microsecond=123000),
    }
    path.write_text(dumps([row, {**row, "_id": "b" * 32, "username": "CASETHING"}]))
    path.chmod(0o600)
    with pytest.raises(ValueError, match="normalized username"):
        accounts(path)
    path.write_text(dumps([row]))
    rows = accounts(path)
    resource = IdentitySQL(postgres.logins["management"], role="management")
    try:
        assert import_accounts(resource, rows, apply=False) == 1
        with resource.transaction() as connection:
            assert connection.execute(sa.select(users)).all() == []
        assert import_accounts(resource, rows, apply=True) == 1
        assert import_accounts(resource, rows, apply=True) == 1
        with resource.transaction() as connection:
            account = connection.execute(sa.select(users)).one()
            assert account.user_id == row["_id"]
            assert account.username == "casething"
            assert account.password_hash == row["password_hash"]
            assert account.permissions == ["ml.predict", "ml.train"]
        with pytest.raises(ValueError, match="differ"):
            import_accounts(resource, [{**rows[0], "active": False}], apply=True)
        with resource.transaction() as connection:
            assert connection.scalar(sa.select(users.c.active)) is True
    finally:
        resource.close()


async def test_management_cleanup_waits_one_interval_per_batch(monkeypatch):
    from types import SimpleNamespace

    from bootstrap import identity

    ticks = []
    runs = []
    stopped = asyncio.Event()

    async def sleep(seconds):
        ticks.append(seconds)
        if len(ticks) == 3:
            stopped.set()
            await asyncio.Future()

    async def cleanup(now):
        runs.append(now)
        if len(runs) == 1:
            raise IdentityUnavailable("synthetic storage failure")

    monkeypatch.setattr(identity, "asyncio", SimpleNamespace(sleep=sleep))
    task = asyncio.create_task(identity._cleanup(SimpleNamespace(cleanup_expired=cleanup)))
    try:
        await asyncio.wait_for(stopped.wait(), 1)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert ticks == [300, 300, 300]
    assert len(runs) == 2 and all(value.tzinfo is UTC for value in runs)


def test_authentication_required_canonical_and_legacy_identity():
    from src.infrastructure import ml_identity as legacy_ml_identity

    assert legacy_ml_identity.AuthenticationRequired is AuthenticationRequired
    assert AuthenticationRequired.code == "UNAUTHENTICATED"
    assert AuthenticationRequired.status == 401
    assert AuthenticationRequired.retryable is False
    assert not issubclass(AuthenticationRequired, AuthenticationFailed)


def test_decode_identity_permissions_validates_and_fails_closed():
    empty = decode_identity_permissions([])
    assert empty == frozenset() and isinstance(empty, frozenset)
    deduped = decode_identity_permissions(["ml.predict", "ml.train", "ml.predict"])
    assert deduped == frozenset({"ml.predict", "ml.train"}) and isinstance(deduped, frozenset)
    for malformed in (None, "ml.predict", {"ml.predict"}, ("ml.predict",), [123], ["ml.ok", None]):
        with pytest.raises(IdentityUnavailable, match="^Identity storage is unavailable$"):
            decode_identity_permissions(malformed)


async def test_storage_error_classification_and_resolver_mappings(tmp_path):
    class FakeOrig(Exception):
        def __init__(self, sqlstate: str | None) -> None:
            super().__init__("synthetic driver error")
            self.sqlstate = sqlstate

    assert isinstance(_storage_error(sa.exc.TimeoutError("pool")), IdentityConnectionUnavailable)
    assert isinstance(
        _storage_error(
            sa.exc.DBAPIError("stmt", {}, FakeOrig("42501"), connection_invalidated=True)
        ),
        IdentityConnectionUnavailable,
    )
    for code in ("08006", "55P03", "57014", "57P01", "57P02", "57P03"):
        assert isinstance(
            _storage_error(sa.exc.DBAPIError("stmt", {}, FakeOrig(code))),
            IdentityConnectionUnavailable,
        )
    assert isinstance(
        _storage_error(sa.exc.OperationalError("stmt", {}, FakeOrig(None))),
        IdentityConnectionUnavailable,
    )
    non_transient = _storage_error(sa.exc.DBAPIError("stmt", {}, FakeOrig("42501")))
    assert type(non_transient) is IdentityUnavailable
    integrity = _storage_error(sa.exc.IntegrityError("stmt", {}, FakeOrig("23505")))
    assert type(integrity) is IdentityUnavailable

    class FailingSQL:
        def __init__(self, error: Exception) -> None:
            self._error = error

        def transaction(self):
            raise self._error

        async def run(self, function):
            return function()

    with pytest.raises(ValueError, match="32 bytes"):
        SQLActorResolver(
            FailingSQL(IdentityUnavailable("unused")),
            "too-short",
            "identity-test",
            "gateway-test",
        )

    active_transient = SQLActiveActorResolver(
        FailingSQL(IdentityConnectionUnavailable("Identity storage is unavailable"))
    )
    with pytest.raises(TransientDependency, match="^Identity storage is unavailable$"):
        active_transient.resolve_active(TENANT, USER.user_id)

    active_non_transient = SQLActiveActorResolver(
        FailingSQL(IdentityUnavailable("Identity storage is unavailable"))
    )
    with pytest.raises(Unavailable, match="^Identity storage is unavailable$") as active_err:
        active_non_transient.resolve_active(TENANT, USER.user_id)
    assert not isinstance(active_err.value, TransientDependency)

    session_transient = SQLActorResolver(
        FailingSQL(IdentityConnectionUnavailable("Identity storage is unavailable")),
        SECRET,
        "identity-test",
        "gateway-test",
    )
    with pytest.raises(Unavailable, match="^Identity storage is unavailable$") as session_err:
        await session_transient.resolve(token())
    assert not isinstance(session_err.value, TransientDependency)

    url = "sqlite:///" + str(tmp_path / "malformed-perms.db")
    command.upgrade(migration(url), "head")
    resource = IdentitySQL(url, role="management")
    try:
        with resource.transaction() as connection:
            connection.exec_driver_sql(
                "INSERT INTO users (user_id, tenant_id, username, password_hash, permissions, "
                "active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (USER.user_id, TENANT, "alpha", "synthetic-hash", '{"bad": true}', 1, 0),
            )
            connection.execute(
                sessions.insert().values(
                    session_id=SESSION.session_id,
                    tenant_id=TENANT,
                    user_id=USER.user_id,
                    jti=SESSION.jti,
                    expires_at=SESSION.expires_at,
                    revoked=False,
                )
            )
        active = SQLActiveActorResolver(resource)
        with pytest.raises(Unavailable) as active_bad:
            active.resolve_active(TENANT, USER.user_id)
        assert not isinstance(active_bad.value, TransientDependency)

        resolver = SQLActorResolver(
            resource,
            SECRET,
            "identity-test",
            "gateway-test",
            clock=lambda: NOW,
        )
        with pytest.raises(Unavailable) as session_bad:
            await resolver.resolve(token())
        assert not isinstance(session_bad.value, TransientDependency)
    finally:
        await resource.aclose()
