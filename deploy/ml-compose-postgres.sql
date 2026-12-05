-- Only for the local ML database. Run with applications quiesced on upgrades.
\getenv migrator_password ML_DB_MIGRATOR_PASSWORD
\getenv runtime_password ML_DB_RUNTIME_PASSWORD
\getenv management_password ML_IDENTITY_MANAGEMENT_PASSWORD
\getenv operator_password ML_IDENTITY_OPERATOR_PASSWORD
\getenv gateway_password ML_IDENTITY_GATEWAY_PASSWORD
\getenv serving_password ML_IDENTITY_SERVING_PASSWORD
\getenv builder_password ML_IDENTITY_BUILDER_PASSWORD

BEGIN;
SELECT pg_advisory_xact_lock(270012)
\g /dev/null
CREATE TEMP TABLE enrollment_roles (login name PRIMARY KEY, password text NOT NULL UNIQUE);
INSERT INTO enrollment_roles VALUES
    ('ml_db_migrator', :'migrator_password'),
    ('ml_db_runtime', :'runtime_password'),
    ('ml_identity_management', :'management_password'),
    ('ml_identity_operator', :'operator_password'),
    ('ml_identity_gateway', :'gateway_password'),
    ('ml_identity_serving', :'serving_password'),
    ('ml_identity_builder', :'builder_password');
DO $$
BEGIN
    IF current_database() <> 'ml' OR current_user <> 'ml' THEN
        RAISE EXCEPTION 'Local ML enrollment requires the database bootstrap administrator';
    END IF;
    IF EXISTS (SELECT 1 FROM enrollment_roles WHERE password = '') OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles AS r JOIN enrollment_roles AS e ON r.rolname = e.login
        WHERE r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = r.oid)
    ) THEN
        RAISE EXCEPTION 'Local ML database role configuration is incompatible';
    END IF;
END
$$;
SELECT format(
    '%s ROLE %I LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT NOBYPASSRLS PASSWORD %L',
    CASE WHEN r.oid IS NULL THEN 'CREATE' ELSE 'ALTER' END, e.login, e.password
)
FROM enrollment_roles AS e LEFT JOIN pg_catalog.pg_roles AS r ON r.rolname = e.login
\gexec

GRANT CREATE ON DATABASE ml TO ml_db_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO ml_db_migrator;
GRANT USAGE ON SCHEMA public TO ml_db_runtime;

-- Adopt only this release's known migration objects from the local bootstrap role.
DO $$
DECLARE
    relation record;
    old_owner text;
BEGIN
    SELECT pg_get_userbyid(nspowner) INTO old_owner
    FROM pg_namespace WHERE nspname = 'identity';
    IF old_owner = current_user THEN
        ALTER SCHEMA identity OWNER TO ml_db_migrator;
    ELSIF old_owner IS NOT NULL AND old_owner <> 'ml_db_migrator' THEN
        RAISE EXCEPTION 'Unexpected owner of the Identity schema';
    END IF;

    FOR relation IN
        SELECT n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE (n.nspname = 'public' AND c.relname IN (
            'alembic_version', 'audit_events', 'dataset_build_jobs', 'dataset_build_lineage',
            'dataset_versions', 'deployments', 'endpoint_routes', 'evaluation_results',
            'idempotency_keys', 'ingestion_attempts', 'ingestion_idempotency_keys',
            'ingestion_jobs', 'ingestion_source_definitions', 'ml_tenants', 'mlflow_tracking_operations',
            'model_public_contracts', 'model_usage_reviews', 'model_version_bindings',
            'outbox_events', 'promotion_approvals', 'raw_snapshots', 'training_attempts',
            'training_jobs'
        )) OR (n.nspname = 'identity' AND c.relname IN (
            'users', 'sessions', 'login_attempts', 'v_active_actors', 'v_active_sessions'
        ))
    LOOP
        IF relation.relkind NOT IN ('r', 'v') OR relation.owner NOT IN (current_user, 'ml_db_migrator') THEN
            RAISE EXCEPTION 'Unexpected kind or ownership of an ML migration object';
        END IF;
        IF relation.owner = current_user THEN
            EXECUTE format(
                'ALTER %s %I.%I OWNER TO ml_db_migrator',
                CASE relation.relkind WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END,
                relation.nspname, relation.relname
            );
        END IF;
    END LOOP;
END
$$;
COMMIT;

-- The acceptance overlay alone enrolls a fixture owner for disposable test databases.
\getenv fixture_password ML_ACCEPTANCE_SQL_PASSWORD
\if :{?fixture_password}
SELECT format(
    'CREATE ROLE ml_acceptance_fixture LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD %L',
    :'fixture_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_acceptance_fixture')
\gexec
SELECT 'CREATE DATABASE ml_acceptance OWNER ml_acceptance_fixture'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'ml_acceptance')
\gexec
\endif
