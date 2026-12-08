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

PostgreSQL entrypoint initialization scripts (`15-ml-identity.sh`) execute only
when a data directory is initialized for the first time. Reattaching an existing
PostgreSQL volume to a recreated container does **not** automatically enroll
missing roles or adopt legacy object ownership.

### 1. Offline configuration preparation

Re-running `ml-system init --profile compose` or `ml-system init --profile hybrid`
remains strictly offline: it neither starts/stops Docker containers nor connects
to PostgreSQL. When an existing `.env.ml` or `.env.ml.hybrid` is missing newly
required PostgreSQL role password fields (`ML_DB_MIGRATOR_PASSWORD`,
`ML_DB_RUNTIME_PASSWORD`, `ML_IDENTITY_*_PASSWORD`), setup:

- Preserves valid existing credentials (`ML_DB_PASSWORD`, existing role
  passwords, `APP_JWT_SECRET`, RabbitMQ/Redis/MLflow/Databricks settings).
- Fails closed if an existing Reference or Hybrid configuration is missing
  `ML_DB_PASSWORD`, requiring the operator to restore the retained bootstrap
  password instead of silently generating a replacement that could disagree
  with the persisted volume.
- Rejects empty or malformed existing password entries without rewriting them.
- Generates only missing non-bootstrap configuration fields while leaving
  persisted PostgreSQL passwords untouched.
- Emits an upgrade warning and directs the operator to the read-only preflight
  before starting application services (omitting unconditional Hybrid full-stack
  startup commands).

### 2. Read-only upgrade preflight

Before recreating containers, running enrollment, or starting application
consumers, run the read-only local upgrade preflight (`mutation_performed=false`)
from the updated checkout:

```sh
# Reference local Compose
python -m scripts.verify_local_upgrade \
  --profile compose \
  --project-name '<existing Reference Compose project name>' \
  --env-file .env.ml \
  --compose-file compose.ml.yaml

# Hybrid with local PostgreSQL (add --compose-file compose.ml.catalog.yaml if discovery is enabled)
python -m scripts.verify_local_upgrade \
  --profile hybrid \
  --project-name '<existing ML_HYBRID_PROJECT>' \
  --env-file .env.ml.hybrid \
  --compose-file compose.ml.external-mlflow.yaml \
  --compose-file compose.ml.hybrid.yaml
```

Preflight fails closed on non-local (`tcp://`, `ssh://`), conflicting
(`DOCKER_HOST` + `DOCKER_CONTEXT`), or unverifiable Docker endpoints without
switching contexts, always derives the expected `/var/lib/postgresql/data` named
volume and effective `PGDATA` from the rendered Compose model (treating
`--volume-name` strictly as an additional assertion), verifies that Compose
`PGDATA`, running container `PGDATA`, and live PostgreSQL `SHOW data_directory`
all agree within the verified named volume, and classifies volume existence into
three states (`PRESENT`, `ABSENT_CONFIRMED`, `UNKNOWN`) so Docker errors can
never masquerade as a fresh install.

It validates dotenv and Hybrid private role JSONs (`ML_DATABASE_URL` and scoped
`APP_IDENTITY_DATABASE_URL` / `ML_LOCAL_SERVING_IDENTITY_DATABASE_URL`) under a
strict local DSN contract that rejects query/fragment redirects (`?host=`,
`?hostaddr=`, `?service=`), non-5432 ports, or external hosts, and checks
effective Compose database/Identity bindings across all enabled Reference
services (`migrate`, `management`, `relay`, `supervisor`, `control`, `gateway`,
and optional `ingestion-worker` / `dataset-build-worker`) as well as Hybrid
`runtime_<role>` secret mounts. Against the running `postgres` container, it
enforces `PGREQUIREAUTH=scram-sha-256` over the container's non-loopback IP for
bootstrap and all seven logins (passing passwords privately over stdin, never
in argv/logs; `trust` authentication fails closed as `UNVERIFIED`), verifies
role safety flags/memberships, confirms all 28 required ML and Identity objects
at Alembic head, and runs exhaustive read-only catalog privilege checks across
all 22 ML runtime tables and Identity table/column grants.

| Status | Exit | Meaning & required operator action |
| --- | ---: | --- |
| `READY` | `0` | Local Docker target, volume, data directory, effective Compose bindings, all 7 SCRAM-verified roles, 28 head objects, ownership, and exhaustive scoped grants verified. Safe to start application services. |
| `FRESH_INSTALL` | `0` | Zero project `postgres` containers and expected named volume positively confirmed absent (`ABSENT_CONFIRMED`). Safe for fresh Compose initialization. |
| `UPGRADE_REQUIRED` | `10` | Missing/invalid role configuration fields or running `postgres` container lacks updated env/enrollment mounts. Update configuration or recreate only `postgres` (preserving volume), then re-run preflight. |
| `ENROLLMENT_REQUIRED` | `11` | Verified volume and SCRAM bootstrap auth passed, but required roles are missing or migration objects remain bootstrap-owned. Follow the explicit enrollment sequence below. |
| `MIGRATION_REQUIRED` | `12` | All 7 roles exist and authenticate over SCRAM and ownership is adopted, but Alembic head or one or more required scoped runtime grants are missing. Run the one-shot `migrate` service. |
| `CREDENTIAL_MISMATCH` | `4` | Bootstrap or existing role SCRAM TCP authentication failed, or Hybrid private role JSON password disagrees with `.env.ml.hybrid`. **Stop** — preflight never rotates passwords automatically; reconcile credentials via operator-approved procedures before continuing. |
| `UNSAFE_ROLE_CONFIGURATION` | `3` | Superuser/createrole/createdb/replication/bypassrls/membership violation, unexpected object owner/kind, missing required head objects, unknown Alembic revision, or overprivileged runtime role. **Stop and audit**; do not auto-repair or downgrade. |
| `TARGET_MISMATCH` | `2` | Ambiguous/external target, strict local DSN violation (including query/fragment redirects), Reference/Hybrid binding or secret mount mismatch, multiple `postgres` containers, `PGDATA`/`data_directory` mismatch, or actual vs. expected/asserted data volume mismatch. **Stop** and verify project/volume identity. |
| `UNVERIFIED` | `20` | Remote/conflicting/unverifiable Docker endpoint, Docker volume inspection error (`UNKNOWN`), unavailable `PGDATA`/`data_directory` evidence, PostgreSQL unavailable/timeout, `trust`/non-SCRAM authentication (`AUTH_METHOD_NOT_SCRAM`), or existing volume with a stopped/absent container (never assumed fresh). Start only the verified local `postgres` service and re-run preflight. |

### 3. Maintenance, explicit enrollment, and migration

Take approved backups and record a baseline of ML records and migration history.
Confirm the Docker context and actual Compose project name from the existing
deployment. Drain or retire existing Serving generations through the governed
rollout, then quiesce the application's writers and work consumers and confirm
they are stopped. Retain the existing PostgreSQL volume and its bootstrap
password (`ML_DB_PASSWORD`). Prepare and review the new migration, ML runtime
and Identity credentials before the maintenance window.

> **Enrollment mutation notice:** `deploy/ml-compose-postgres.sh` /
> `deploy/ml-compose-postgres.sql` is an explicit mutation operation (never run
> from `init` or read-only preflight). It creates missing roles and issues
> `ALTER ROLE ... PASSWORD` for existing roles. Distinguish enrolling missing
> roles from reapplying verified matching credentials or intentionally rotating
> credentials; never run enrollment to bypass a `CREDENTIAL_MISMATCH`.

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

Run `python -m scripts.verify_local_upgrade ...` again to confirm the recreated
container mounts the exact recorded volume, passes bootstrap authentication, and
reports `ENROLLMENT_REQUIRED` (stop on `CREDENTIAL_MISMATCH`,
`UNSAFE_ROLE_CONFIGURATION`, or `TARGET_MISMATCH`). Confirm the recreated
container can read the enrollment inputs:

```sh
"${compose[@]}" exec -T --user postgres postgres sh -ec '
  test -x /docker-entrypoint-initdb.d/15-ml-identity.sh
  test -r /run/ml-db-enrollment/enroll.sql
'
```

After preflight confirms `ENROLLMENT_REQUIRED`, explicitly run the existing
enrollment script:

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

Before admitting runtime traffic, re-run `python -m scripts.verify_local_upgrade ...`
and confirm it returns `READY` (exit `0`). Compare ML record counts and
identities with the baseline, and verify preserved Identity accounts and login
behavior. Keep consumers stopped on any disagreement or failed check.

### 4. External PostgreSQL, Kubernetes, and synthetic qualification

External PostgreSQL and Kubernetes are **outside** the scope of
`scripts/verify_local_upgrade.py` and local enrollment (`deploy/ml-compose-postgres.sh`);
they require separate DBA approval, the release migration Job, and
[the grant template](../../deploy/identity-grants.sql) with approved roles
before runtime admission. Only the Minikube disposable profile runs local
enrollment and grants. Use the Kubernetes production tools and reviewed Secret
inputs for enterprise plans.

To reproduce the local PostgreSQL 17 Reference and Hybrid qualification
(fresh install, legacy existing-volume `0011_training_liveness` ->
`0012_identity` ML data preservation, PostgreSQL Identity preservation across
container recreation on the same volume, real `bootstrap.ml_cli migrate` +
repository grant execution, `trust` authentication rejection under
`PGREQUIREAUTH=scram-sha-256`, exhaustive 7-role privilege revocation/forbidden-grant
checks, and negative scenarios) locally using isolated disposable Docker
volumes:

```sh
python -m scripts.qualify_local_upgrade --output var/irh-pr04/local-upgrade-report.json
```

Synthetic local qualification validates the local Reference and Hybrid Compose
PostgreSQL upgrade contract only; it does not cover historical MongoDB account
import (handled separately by `scripts/import_identity_accounts.py` below) and
does not substitute for enterprise DBA review or external PostgreSQL
qualification.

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
