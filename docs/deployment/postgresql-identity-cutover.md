# PostgreSQL Identity runtime cutover

ML Management, Gateway, Serving, Dataset Build and Operator use the existing
application PostgreSQL database. Keep the public Identity and JWT contracts
described in the [foundation guide](postgresql-identity-foundation.md).
Generic deployments can continue to use their optional MongoDB capabilities.

## Runtime credential inventory

| Role | Private PostgreSQL connection | Authority |
| --- | --- | --- |
| Migration | `ML_DATABASE_URL` | Non-runtime owner of Alembic-managed ML and Identity objects |
| Management | `APP_IDENTITY_DATABASE_URL` | Identity users, sessions and limiter DML |
| Gateway | `APP_IDENTITY_DATABASE_URL` | SELECT on `identity.v_active_sessions` |
| Serving | `APP_IDENTITY_DATABASE_URL` | Its own SELECT login on the session view |
| Dataset Build | `APP_IDENTITY_DATABASE_URL` | SELECT on `identity.v_active_actors` |
| Operator enrollment | `APP_IDENTITY_DATABASE_URL` | SELECT and INSERT on `identity.users` |
| Contract publication | `APP_IDENTITY_DATABASE_URL` | Session view to verify the authorized reviewer token |
| Local Control | `ML_LOCAL_SERVING_IDENTITY_DATABASE_URL` | A restricted Serving login passed to the child as `APP_IDENTITY_DATABASE_URL` |
| Kubernetes Control | `ML_DATABASE_URL` | ML DML. It references the approved Serving Secret by name. |
| Relay, Supervisor, Ingestion | `ML_DATABASE_URL` | ML DML |

Provision the Identity logins separately from each other and the application
and migration logins. Keep the same JWT signing material, issuer and audience
among token issuers and verifiers. The local parent process can read the
Serving credential it forwards. In Kubernetes only the governed Serving
workload mounts its reader Secret. The Control Pod has neither Identity DSN.

## Fresh Reference or Hybrid Compose

1. Use `ml-system init --profile compose` or [Hybrid setup](hybrid-enterprise-compose-quickstart.md)
   with a unique project and approved storage.
2. Start Compose in dependency order. For a fresh database, the PostgreSQL
   entrypoint enrolls the fixed bootstrap, migration, ML runtime and Identity
   logins. The migration service uses only the migration owner, upgrades
   to the Alembic head, and applies the scoped grants before runtime starts.
   PostgreSQL reads `deploy/ml-compose-postgres.sh` and
   `deploy/ml-compose-postgres.sql` as read-only mounts. If a restrictive
   checkout umask hides these public repository files from the container UID,
   set the shell script to 0755 and the SQL file to 0644 before startup.
3. Provision the initial account with `manage.py create-admin` under the
   restricted Operator credential. The Reference profile example is in the
   [README](../../README.md). Hybrid mounts its generated `operator.json`.
   Contract publication uses the one-shot `contract-publisher.json` from
   setup to select session-view access for token validation.
4. Verify Management and Gateway readiness, the Dataset Build health check,
   login, session revocation and the new Serving generation before admitting
   live traffic. Management periodically invokes one bounded cleanup batch.

## Existing local application volume

Make authorized backups and stop the application writers and work consumers.
Drain or retire existing Serving generations through the governed rollout.
Confirm you are on the approved project and retain its original volumes and
PostgreSQL bootstrap password. Generate and review the additional credentials.
PostgreSQL init scripts run only on a fresh volume.

From the checkout, use the same Compose file order, env files and project name
as the running site. Run these operations with the local postgres service
available and all runtime consumers quiesced. For Hybrid, add
`compose.ml.external-mlflow.yaml` and `compose.ml.hybrid.yaml` in its normal order
instead of the Reference file.

```sh
compose=(docker compose --env-file .env.ml -f compose.ml.yaml)
"${compose[@]}" exec -T -e PGHOST=127.0.0.1 postgres \
  /docker-entrypoint-initdb.d/15-ml-identity.sh
"${compose[@]}" run --rm --no-deps migrate
```

The enrollment script changes only the named local roles and known ML
migration-managed relations owned by the bootstrap account or the designated
migration owner. Stop on unexpected ownership. Then verify the version table,
ML record counts, role flags, ownership and actual access as each login.
Confirm the ML runtime cannot read Identity tables and that the readers
cannot read the password hashes. Never remove the old data volume as part of
an upgrade.

External PostgreSQL and Kubernetes require separate approval from the site
DBA. Use the existing release migration Job and apply
[the grant template](../../deploy/identity-grants.sql) with approved roles
before runtime admission. Only the Minikube disposable profile runs the local
enrollment and grant procedure. Use the Kubernetes production tools and
reviewed Secret inputs for enterprise plans.

## Existing accounts and transition

Use one Identity authority at a time. After backups, inventory all legacy
account IDs, tenant IDs, case-folded usernames, permissions and password hashes.
Reconcile the tenant/actor references in ML records with the inventory,
including owner IDs in training jobs, actors in audit events, dataset builds
and ingestion, and explicitly documented system actors. Resolve ambiguous
or mismatched references before starting the new authority.

Freeze writes and protected requests at the former authority. Export
`identity_users` as an Extended JSON **array** using an approved read-only
operator and private files, with a filesystem mode of 0600. Keep the export
within the existing 1 MiB private input limit. The importer verifies the
existing account format, normalization and uniqueness, and preserves the
exact user ID, tenant, hash and current permissions. It verifies a clean
destination and treats an exact previously imported inventory as a repeat.

On the approved host from the repository root, enroll only the destination
Management Identity connection in `APP_IDENTITY_DATABASE_URL`, then compare
the validated count to the independently reviewed inventory. Apply only when
both authorities have been quiesced.

```sh
python -m scripts.import_identity_accounts /private/approved-accounts.json
python -m scripts.import_identity_accounts /private/approved-accounts.json --apply
```

This cutover invalidates prior sessions, so users sign in again. Leave login
closed for at least the old five-minute limiter window measured from the last
possible old login attempt. Retire or replace Mongo-backed Serving generations
before enabling a new SQL-backed route. Save an auditable receipt without raw
hashes or tokens.

Before enabling application writes to the SQL authority, rollback can restore
the reviewed former runtime and retained MongoDB backup. Once the new
authority records writes, stop and reconcile or roll forward with operator
approval. An automatic switch to the older authority risks losing account,
permission and revocation changes.
