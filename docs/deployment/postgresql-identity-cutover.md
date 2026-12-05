# PostgreSQL Identity runtime cutover

ML Management, Gateway, Serving, Dataset Build and Operator use the existing
application PostgreSQL database. Keep the public Identity and JWT contracts
described in the [foundation guide](postgresql-identity-foundation.md).
The standard ML images omit PyMongo. Generic deployments can enable
MongoDB Identity and Export with the `mongo` package extra. The generic Compose
and validation images include it.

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

Take approved backups and record a baseline of ML records and migration history.
Confirm the Docker context and actual Compose project name from the existing
deployment. Drain or retire existing Serving generations through the governed
rollout, then quiesce the application's writers and work consumers and confirm
they are stopped. Retain the existing PostgreSQL volume and its bootstrap
password (`ML_DB_PASSWORD`). Prepare and review the new migration, ML runtime
and Identity credentials before the maintenance window.

From the updated checkout in Bash, define `compose` for the deployed profile.
Use the existing project name and keep the site's complete env-file, profile
and overlay order. The base Reference deployment uses `.env.ml` and
`compose.ml.yaml`. If the site enables additional Reference services, use its
existing flags and overlays, such as the `.env.ml.ingestion` and Databricks
combination in the [Reference setup](../../README.md#reference-development-stack).

```sh
project='<existing Reference Compose project name>'
compose=(docker compose --project-name "$project" --env-file .env.ml -f compose.ml.yaml)
```

Hybrid uses `.env.ml.hybrid` and the original `ML_HYBRID_PROJECT`. If discovery
is enabled, put the Catalog overlay between the external base and the Hybrid
file, as in the [Hybrid Quick Start](hybrid-enterprise-compose-quickstart.md#3-render-and-check-the-release-on-the-host).

```sh
project='<existing ML_HYBRID_PROJECT>'
hybrid_catalog=()
# With Catalog discovery enabled, set hybrid_catalog=(-f compose.ml.catalog.yaml).
compose=(docker compose --project-name "$project" --env-file .env.ml.hybrid
  -f compose.ml.external-mlflow.yaml "${hybrid_catalog[@]}" -f compose.ml.hybrid.yaml)
```

Validate the updated configuration, then identify the existing PostgreSQL
container and record its data volume. For the stock Compose files, this is
the project's `app-db` volume, normally `<project>_app-db`. If the site uses
a volume override, confirm the updated configuration still selects that same
volume. Stop if the container or volume cannot be verified.

```sh
"${compose[@]}" config --quiet
"${compose[@]}" ps -a
pg_mount='{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}} {{.Name}} {{.Source}}{{end}}{{end}}'
docker inspect --format "$pg_mount" "$("${compose[@]}" ps -aq postgres)"
```

Recreate only `postgres` with the updated configuration so it receives the
new script mounts and credential environment. Preserve all volumes and leave
application consumers stopped. Compare the reported mount with the recorded
volume and stop on any difference. PostgreSQL init scripts run only on a
fresh volume, so recreation alone does not enroll roles for an existing one.

```sh
"${compose[@]}" up -d --no-deps --force-recreate --wait --wait-timeout 180 postgres
docker inspect --format "$pg_mount" "$("${compose[@]}" ps -aq postgres)"
```

Confirm the recreated container can read the enrollment inputs and connect
to the existing database over TCP using the retained bootstrap credential.
These checks print no credential values. Proceed to enrollment only after
they pass.

```sh
"${compose[@]}" exec -T --user postgres postgres sh -ec '
  test -x /docker-entrypoint-initdb.d/15-ml-identity.sh
  test -r /run/ml-db-enrollment/enroll.sql
  : "${ML_DB_MIGRATOR_PASSWORD:?}" "${ML_DB_RUNTIME_PASSWORD:?}"
  : "${ML_IDENTITY_MANAGEMENT_PASSWORD:?}" "${ML_IDENTITY_OPERATOR_PASSWORD:?}"
  : "${ML_IDENTITY_GATEWAY_PASSWORD:?}" "${ML_IDENTITY_SERVING_PASSWORD:?}"
  : "${ML_IDENTITY_BUILDER_PASSWORD:?}"
  PGPASSWORD="${POSTGRES_PASSWORD:?}" psql -X -w -v ON_ERROR_STOP=1 \
    -h 127.0.0.1 -U "${POSTGRES_USER:?}" -d "${POSTGRES_DB:?}" -Atqc "SELECT 1"
'
```

If the probe returns `1`, explicitly run the existing enrollment script.

```sh
"${compose[@]}" exec -T --user postgres -e PGHOST=127.0.0.1 postgres \
  /docker-entrypoint-initdb.d/15-ml-identity.sh
```

The enrollment script changes only the named local roles and known ML
migration-managed relations owned by the bootstrap account or the designated
migration owner. Stop on unexpected ownership or any enrollment failure.
Run the one-shot migration and grants service only after enrollment succeeds.
For Reference, build it from the updated checkout with
`"${compose[@]}" run --build --rm --no-deps migrate`. For Hybrid, verify the
approved immutable release image, then run `"${compose[@]}" run --rm --no-deps migrate`.

Before admitting runtime traffic, verify the migration head, compare ML
record counts and identities with the baseline, and check role flags and
object ownership. Connect as each scoped login to verify its allowed access
and representative denials. Verify that ML runtime cannot read Identity
tables, session and actor readers cannot read password hashes, and the
Operator cannot change sessions or limiter data. Keep the consumers stopped
on any disagreement or failed check.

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
python -m pip install '.[mongo]'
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
