-- Run as the approved object owner after Alembic 0012_identity.
-- The role variables name existing, distinct logins. Audit inherited privileges,
-- column grants, role ownership and default grants separately before admission.
\set ON_ERROR_STOP on
BEGIN;
REVOKE ALL ON SCHEMA identity FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM PUBLIC;

REVOKE ALL ON SCHEMA identity FROM :"management_role", :"operator_role",
    :"gateway_role", :"serving_role", :"builder_role";
REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM :"management_role", :"operator_role",
    :"gateway_role", :"serving_role", :"builder_role";
GRANT USAGE ON SCHEMA identity TO :"management_role", :"operator_role",
    :"gateway_role", :"serving_role", :"builder_role";

GRANT SELECT, INSERT ON identity.users, identity.sessions, identity.login_attempts
    TO :"management_role";
GRANT UPDATE (active, permissions) ON identity.users TO :"management_role";
GRANT UPDATE (revoked, revoked_at) ON identity.sessions TO :"management_role";
GRANT UPDATE (count, expires_at) ON identity.login_attempts TO :"management_role";
GRANT DELETE ON identity.sessions, identity.login_attempts TO :"management_role";
GRANT SELECT, INSERT ON identity.users TO :"operator_role";
GRANT SELECT ON identity.v_active_sessions TO :"gateway_role", :"serving_role";
GRANT SELECT ON identity.v_active_actors TO :"builder_role";
COMMIT;
