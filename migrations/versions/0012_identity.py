"""Add the Identity persistence foundation alongside existing ML objects."""

import sqlalchemy as sa
from alembic import op
from alembic.operations.ops import CreateIndexOp, CreateTableOp

from src.infrastructure.persistence.identity_schema import IDENTITY_SCHEMA, identity_tables

revision = "0012_identity"
down_revision = "0011_training_liveness"
branch_labels = depends_on = None


def upgrade() -> None:
    postgres = op.get_context().dialect.name == "postgresql"
    schema = IDENTITY_SCHEMA if postgres else None
    prefix = "identity." if postgres else ""
    if postgres:
        op.execute("""
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'identity'
                ) THEN
                    CREATE SCHEMA identity;
                ELSIF NOT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_namespace
                    WHERE nspname = 'identity' AND nspowner = (SELECT oid FROM pg_catalog.pg_roles
                                    WHERE rolname = CURRENT_USER)
                ) THEN
                    RAISE EXCEPTION 'Identity schema must belong to the migration owner';
                END IF;
            END
            $$;
        """)
    for table in identity_tables(schema):
        op.invoke(CreateTableOp.from_table(table))
        for index in sorted(table.indexes, key=lambda item: str(item.name)):
            op.invoke(CreateIndexOp.from_index(index))

    op.execute(f"""
        CREATE VIEW {prefix}v_active_sessions AS
        SELECT s.session_id, s.tenant_id, s.user_id, s.jti, s.expires_at, u.permissions
        FROM {prefix}sessions AS s
        JOIN {prefix}users AS u ON u.tenant_id = s.tenant_id AND u.user_id = s.user_id
        WHERE NOT s.revoked AND u.active
    """)
    op.execute(f"""
        CREATE VIEW {prefix}v_active_actors AS
        SELECT user_id, tenant_id, permissions
        FROM {prefix}users
        WHERE active
    """)


def downgrade() -> None:
    postgres = op.get_context().dialect.name == "postgresql"
    schema = IDENTITY_SCHEMA if postgres else None
    prefix = "identity." if postgres else ""
    tables = ("sessions", "login_attempts", "users")
    connection = op.get_bind()
    if postgres:
        connection.exec_driver_sql(
            "LOCK TABLE identity.sessions, identity.login_attempts, identity.users "
            "IN ACCESS EXCLUSIVE MODE"
        )
    else:
        # Acquire the SQLite write lock before checking for data, including
        # with the driver's legacy transaction mode.
        connection.exec_driver_sql("UPDATE sessions SET revoked = revoked WHERE 1 = 0")
    for table in tables:
        if connection.execute(sa.text(f"SELECT 1 FROM {prefix}{table} LIMIT 1")).first():
            raise RuntimeError("Downgrade would discard Identity data")
    op.execute(f"DROP VIEW {prefix}v_active_sessions")
    op.execute(f"DROP VIEW {prefix}v_active_actors")
    for table in tables:
        op.drop_table(table, schema=schema)
    if postgres:
        op.execute("DROP SCHEMA identity")
