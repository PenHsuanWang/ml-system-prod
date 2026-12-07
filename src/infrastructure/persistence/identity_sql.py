"""PostgreSQL Identity resources and repository, without runtime enrollment."""

import asyncio
import hashlib
import sqlite3
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from contextvars import copy_context
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, TypeVar

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import URL, Connection, RowMapping
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.pool import QueuePool

from src.domain.identity.errors import IdentityUnavailable, UserAlreadyExists
from src.domain.identity.models import Session, User
from src.infrastructure.persistence.identity_schema import (
    IDENTITY_SCHEMA,
    USERNAME_UNIQUE,
    login_attempts,
    sessions,
    users,
)

IdentityRole = Literal["management", "gateway", "serving", "dataset-build", "operator"]
# Pool size, admission/checkout seconds, statement and lock milliseconds.
_ROLE_BOUNDS: dict[IdentityRole, tuple[int, float, int, int]] = {
    "management": (4, 1, 2000, 500),
    "gateway": (4, 0.25, 1000, 250),
    "serving": (2, 0.25, 1000, 250),
    "dataset-build": (1, 1, 2000, 500),
    "operator": (1, 1, 5000, 1000),
}
_TCP_OPTIONS = {
    "connect_timeout": 3,
    "keepalives": 1,
    "keepalives_idle": 5,
    "keepalives_interval": 2,
    "keepalives_count": 3,
    "tcp_user_timeout": 12000,
}
_UNAVAILABLE = "Identity storage is unavailable"
_T = TypeVar("_T")


class IdentityConnectionUnavailable(IdentityUnavailable):
    """A connection or resource failure that permits later reauthorization."""


def _storage_error(error: SQLAlchemyError) -> IdentityUnavailable:
    if isinstance(error, sa.exc.TimeoutError):
        return IdentityConnectionUnavailable(_UNAVAILABLE)
    if isinstance(error, sa.exc.DBAPIError):
        state = getattr(error.orig, "sqlstate", None)
        if (
            error.connection_invalidated
            or (
                isinstance(state, str)
                and (
                    state.startswith("08")
                    or state
                    in {
                        "55P03",
                        "57014",
                        "57P01",
                        "57P02",
                        "57P03",
                    }
                )
            )
            or (state is None and isinstance(error, sa.exc.OperationalError))
        ):
            return IdentityConnectionUnavailable(_UNAVAILABLE)
    return IdentityUnavailable(_UNAVAILABLE)


def _database_options(url: URL, timeout: float, statement: int, lock: int) -> dict[str, Any]:
    if url.get_backend_name() == "sqlite":
        return {"check_same_thread": False, "timeout": timeout}
    if url.drivername != "postgresql+psycopg":
        raise ValueError("Identity requires SQLite or PostgreSQL with the psycopg driver")
    options = url.query.get("options", "")
    if not isinstance(options, str):
        raise ValueError("PostgreSQL client options must be a single value")
    if url.query.get("target_session_attrs") not in (None, "primary", "read-write"):
        raise ValueError("Identity requires a primary PostgreSQL endpoint")
    connect_args: dict[str, Any] = {
        "target_session_attrs": url.query.get("target_session_attrs", "primary"),
        "options": f"{options} -c statement_timeout={statement} -c lock_timeout={lock}".strip(),
    }
    # A URL may use 'host' in its query string (including libpq multi-host form).
    hosts = url.query.get("host") or url.query.get("hostaddr") or url.host
    if isinstance(hosts, str):
        hosts = tuple(hosts.split(","))
    if hosts and all(host and not host.startswith(("/", "@")) for host in hosts):
        connect_args.update(_TCP_OPTIONS)
    return connect_args


class IdentitySQL:
    """Own one bounded engine and executor for a role and its SQL credential.

    Close after the role stops submitting work. Async admission remains occupied
    until the underlying SQL function completes, independently of its caller.
    """

    def __init__(self, url: str | URL, *, role: IdentityRole) -> None:
        self.role = role
        size, self._timeout, statement, lock = _ROLE_BOUNDS[role]
        database_url = sa.make_url(url)
        self.engine = sa.create_engine(
            database_url,
            poolclass=QueuePool,
            pool_size=size,
            max_overflow=0,
            pool_timeout=self._timeout,
            pool_pre_ping=True,
            hide_parameters=True,
            connect_args=_database_options(database_url, self._timeout, statement, lock),
        )
        if self.engine.dialect.name == "sqlite":
            self.engine.update_execution_options(schema_translate_map={IDENTITY_SCHEMA: None})
            sa.event.listen(self.engine, "connect", self._sqlite_foreign_keys)
        self._capacity = asyncio.Semaphore(size)
        self._executor = ThreadPoolExecutor(max_workers=size, thread_name_prefix="identity-sql")
        self._closed = False

    @staticmethod
    def _sqlite_foreign_keys(connection: sqlite3.Connection, _: object) -> None:
        connection.execute("PRAGMA foreign_keys=ON").close()

    async def run(self, function: Callable[[], _T]) -> _T:
        try:
            async with asyncio.timeout(self._timeout):
                await self._capacity.acquire()
        except TimeoutError:
            raise IdentityConnectionUnavailable(_UNAVAILABLE) from None
        try:
            if self._closed:
                raise IdentityConnectionUnavailable(_UNAVAILABLE)
            future = asyncio.get_running_loop().run_in_executor(
                self._executor, copy_context().run, function
            )
        except RuntimeError:
            self._capacity.release()
            raise IdentityConnectionUnavailable(_UNAVAILABLE) from None
        except BaseException:
            self._capacity.release()
            raise

        def finished(done: asyncio.Future[_T]) -> None:
            self._capacity.release()
            if not done.cancelled():
                done.exception()

        future.add_done_callback(finished)
        return await asyncio.shield(future)

    @contextmanager
    def transaction(self) -> Iterator[Connection]:
        if self._closed:
            raise IdentityConnectionUnavailable(_UNAVAILABLE)
        try:
            with self.engine.begin() as connection:
                yield connection
        except SQLAlchemyError as error:
            raise _storage_error(error) from None

    def ready(self, *relations: sa.Table) -> bool:
        try:
            with self.transaction() as connection:
                for relation in relations:
                    connection.execute(sa.select(relation).limit(0)).close()
        except IdentityUnavailable:
            return False
        return True

    def close(self) -> None:
        self._closed = True
        self._executor.shutdown(wait=True)
        self.engine.dispose()

    async def aclose(self) -> None:
        await asyncio.to_thread(self.close)


def decode_identity_permissions(value: object) -> frozenset[str]:
    """Decode and validate a persisted SQL permission list into an immutable frozenset."""
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise IdentityUnavailable(_UNAVAILABLE)
    return frozenset(value)


def _user(row: RowMapping) -> User:
    return User(
        row["user_id"],
        row["tenant_id"],
        row["username"],
        row["password_hash"],
        decode_identity_permissions(row["permissions"]),
        row["active"],
        row["created_at"],
    )


def _username_conflict(error: IntegrityError) -> bool:
    original = error.orig
    if getattr(original, "sqlstate", None) == "23505":
        return getattr(getattr(original, "diag", None), "constraint_name", None) == USERNAME_UNIQUE
    return (
        getattr(original, "sqlite_errorcode", None) == sqlite3.SQLITE_CONSTRAINT_UNIQUE
        and str(original) == "UNIQUE constraint failed: users.tenant_id, users.username"
    )


class SQLIdentityRepository:
    """IdentityRepository backed by short transactions on the primary database."""

    def __init__(
        self, sql: IdentitySQL, *, clock: Callable[[], datetime] = lambda: datetime.now(UTC)
    ):
        self._sql = sql
        self._clock = clock

    async def ready(self) -> bool:
        relations = (users,) if self._sql.role == "operator" else (users, sessions, login_attempts)
        return await self._sql.run(lambda: self._sql.ready(*relations))

    async def ensure_indexes(self) -> None:
        # The existing port calls this at startup. Alembic owns Identity DDL.
        if not await self.ready():
            raise IdentityUnavailable(_UNAVAILABLE)

    async def create_user(self, user: User) -> None:
        def insert() -> None:
            with self._sql.transaction() as connection:
                try:
                    connection.execute(
                        users.insert().values(
                            user_id=user.user_id,
                            tenant_id=user.tenant_id,
                            username=user.username,
                            password_hash=user.password_hash,
                            permissions=sorted(user.permissions),
                            active=user.active,
                            created_at=user.created_at,
                        )
                    )
                except IntegrityError as error:
                    if _username_conflict(error):
                        raise UserAlreadyExists("Username already exists in this tenant") from None
                    raise

        await self._sql.run(insert)

    def _rows(self, statement: sa.Executable) -> list[RowMapping]:
        with self._sql.transaction() as connection:
            return [row for row in connection.execute(statement).mappings()]

    async def find_username(self, tenant_id: str, username: str) -> User | None:
        statement = sa.select(users).where(
            users.c.tenant_id == tenant_id, users.c.username == username
        )
        rows = await self._sql.run(lambda: self._rows(statement))
        return _user(rows[0]) if rows else None

    async def get_user(self, tenant_id: str, user_id: str) -> User | None:
        statement = sa.select(users).where(
            users.c.tenant_id == tenant_id, users.c.user_id == user_id
        )
        rows = await self._sql.run(lambda: self._rows(statement))
        return _user(rows[0]) if rows else None

    async def list_users(self, tenant_id: str, limit: int) -> list[User]:
        statement = sa.select(users).where(users.c.tenant_id == tenant_id)
        rows = await self._sql.run(
            lambda: self._rows(statement.order_by(users.c.username).limit(limit))
        )
        return [_user(row) for row in rows]

    async def update_user(
        self,
        tenant_id: str,
        user_id: str,
        *,
        active: bool | None,
        permissions: frozenset[str] | None,
    ) -> User | None:
        changes: dict[str, object] = {}
        if active is not None:
            changes["active"] = active
        if permissions is not None:
            changes["permissions"] = sorted(permissions)
        if not changes:
            return await self.get_user(tenant_id, user_id)
        statement = (
            users.update()
            .where(
                users.c.tenant_id == tenant_id,
                users.c.user_id == user_id,
            )
            .values(**changes)
            .returning(*users.c)
        )
        rows = await self._sql.run(lambda: self._rows(statement))
        return _user(rows[0]) if rows else None

    async def create_session(self, session: Session) -> None:
        await self._write(
            sessions.insert().values(
                session_id=session.session_id,
                tenant_id=session.tenant_id,
                user_id=session.user_id,
                jti=session.jti,
                expires_at=session.expires_at,
                revoked=session.revoked,
            )
        )

    async def get_session(self, tenant_id: str, session_id: str) -> Session | None:
        statement = sa.select(sessions).where(
            sessions.c.tenant_id == tenant_id,
            sessions.c.session_id == session_id,
        )
        rows = await self._sql.run(lambda: self._rows(statement))
        if not rows:
            return None
        row = rows[0]
        return Session(
            row["session_id"],
            row["user_id"],
            row["tenant_id"],
            row["jti"],
            row["expires_at"],
            row["revoked"],
        )

    async def revoke_session(self, tenant_id: str, session_id: str) -> None:
        await self._write(
            sessions.update()
            .where(
                sessions.c.tenant_id == tenant_id,
                sessions.c.session_id == session_id,
                ~sessions.c.revoked,
            )
            .values(revoked=True, revoked_at=self._clock())
        )

    async def _write(self, statement: sa.Executable) -> None:
        def execute() -> None:
            with self._sql.transaction() as connection:
                connection.execute(statement)

        await self._sql.run(execute)

    @staticmethod
    def _attempt_key(tenant_id: str, username: str) -> str:
        return hashlib.sha256(f"{tenant_id}\x00{username}".encode()).hexdigest()

    async def consume_login_attempt(self, tenant_id: str, username: str, now: datetime) -> bool:
        attempts = login_attempts
        insert = sqlite_insert if self._sql.engine.dialect.name == "sqlite" else postgres_insert
        proposed = insert(attempts).values(
            attempt_key=self._attempt_key(tenant_id, username),
            tenant_id=tenant_id,
            count=1,
            expires_at=now + timedelta(minutes=5),
        )
        expired = attempts.c.expires_at <= now
        statement = proposed.on_conflict_do_update(
            index_elements=[attempts.c.attempt_key],
            set_={
                "count": sa.case((expired, 1), else_=attempts.c.count + 1),
                "expires_at": sa.case(
                    (expired, proposed.excluded.expires_at), else_=attempts.c.expires_at
                ),
            },
            where=attempts.c.tenant_id == proposed.excluded.tenant_id,
        ).returning(attempts.c.count)
        rows = await self._sql.run(lambda: self._rows(statement))
        if not rows:
            raise IdentityUnavailable(_UNAVAILABLE)
        return int(rows[0]["count"]) <= 5

    async def clear_login_attempts(self, tenant_id: str, username: str) -> None:
        await self._write(
            login_attempts.delete().where(
                login_attempts.c.tenant_id == tenant_id,
                login_attempts.c.attempt_key == self._attempt_key(tenant_id, username),
            )
        )

    async def cleanup_expired(
        self,
        now: datetime,
        *,
        limit: int = 200,
        session_retention: timedelta = timedelta(hours=24),
    ) -> tuple[int, int]:
        if not 1 <= limit <= 200 or session_retention < timedelta(0):
            raise ValueError("Invalid Identity cleanup bounds")

        def delete_batch(connection: Connection, table: sa.Table, cutoff: datetime) -> int:
            key = next(iter(table.primary_key))
            eligible = table.c.expires_at <= cutoff
            batch = sa.select(key).where(eligible).order_by(table.c.expires_at, key).limit(limit)
            if connection.dialect.name == "postgresql":
                locked = batch.with_for_update(skip_locked=True).cte("expiry_batch")
                # Evaluate the bounded lock selection only once for the delete.
                batch = sa.select(locked.prefix_with("MATERIALIZED").c[key.name])
            deleted = table.delete().where(key.in_(batch), eligible).returning(key)
            return len(connection.execute(deleted).all())

        def cleanup() -> tuple[int, int]:
            with self._sql.transaction() as connection:
                expired_sessions = delete_batch(connection, sessions, now - session_retention)
                expired_attempts = delete_batch(connection, login_attempts, now)
                return expired_sessions, expired_attempts

        return await self._sql.run(cleanup)
