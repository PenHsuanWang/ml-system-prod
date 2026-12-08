# PostgreSQL Identity persistence foundation

Alembic `0012_identity` extends `0011_training_liveness` in the existing ML
database. ML Management, Gateway, Native/Local Serving, Dataset Build and the ML
Operator use the SQL foundation. Generic optional Mongo Identity remains
available in the template. Public APIs, JWTs, Argon2 password verification
and ML ownership records retain their existing contracts. See the
[cutover procedure](postgresql-identity-cutover.md) for runtime configuration.

## Storage and authorization

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : "tenant_id and user_id"
    USERS {
        text user_id PK
        text tenant_id
        text username
        text_array permissions
        boolean active
        timestamp created_at
    }
    SESSIONS {
        text session_id PK
        text tenant_id FK
        text user_id FK
        text jti
        timestamp expires_at
        boolean revoked
        timestamp revoked_at
    }
    LOGIN_ATTEMPTS {
        text attempt_key PK
        text tenant_id
        bigint count
        timestamp expires_at
    }
```

`IdentityService` validates and casefolds usernames before persistence.
`SQLIdentityRepository` implements the existing `IdentityRepository` port,
including tenant-scoped username uniqueness and consistent case-sensitive
comparison of opaque keys. Password hashes are stored as supplied. SQL writes
sort and deduplicate permissions. PostgreSQL uses C collation for keys,
`TIMESTAMPTZ` and `TEXT[]`. The file-backed SQLite test adapter translates the
Identity schema to the default database, uses BINARY collation, preserves UTC
microseconds with signed integer epoch arithmetic, and stores permissions in
JSON arrays. Persistence rejects timestamps without an offset.

`v_active_sessions` joins nonrevoked sessions to active users by tenant and
user. After local JWT validation, the session resolver reads that view by
tenant, user and session IDs, compares the signed JTI in constant time, and
rejects the session at `expires_at <= now`. Revocation sets `revoked_at` once.
Dataset Build's active-actor resolver reads `v_active_actors` by tenant and user
for background reauthorization. Both read current permissions and require a
strongly consistent database connection. The PostgreSQL adapter selects a
primary endpoint through libpq. The views constrain the available
data. Service-side tenant predicates still enforce the authorization boundary.

`SQLActorResolver` and `SQLActiveActorResolver` in
[ml_identity_sql.py](../../src/infrastructure/ml_identity_sql.py) depend only on
canonical framework-free ML domain errors (`AuthenticationRequired`, `Forbidden`,
`TransientDependency`, `Unavailable` in [ml.py](../../src/domain/ml.py)),
`IdentityUnavailable`, and the explicit SQL persistence contracts (`IdentitySQL`,
`IdentityConnectionUnavailable`, `decode_identity_permissions` in
[identity_sql.py](../../src/infrastructure/persistence/identity_sql.py)). They
have no import dependency on the optional legacy MongoDB actor resolver
([ml_identity.py](../../src/infrastructure/ml_identity.py)), which remains
available for optional MongoDB deployments and re-exports the same canonical
`AuthenticationRequired` class. JWT decoding remains intentionally separate
between `SQLActorResolver`, `MongoActorResolver`, and `JwtTokenCodec` to
preserve their existing claim-format and exception-mapping contracts.

The five-minute limiter increments denied attempts as well as admitted
attempts, including unknown usernames with valid input format. One UPSERT
admits the first five attempts and resets the window at its expiration. A
successful login clears its record. Cleanup primitives delete up to 200
eligible records per table in one transaction, retaining expired sessions for
24 hours by default. PostgreSQL skips rows under concurrent use. Management runs one batch every five minutes.

## DBA enrollment

Use an approved **non-runtime** login to own the Identity schema, existing
Alembic-managed ML objects and `alembic_version`. It needs DDL rights for the
managed objects and permission to create the Identity schema if absent. A DBA
can precreate it owned by that login. Database role creation and credentials
are provisioned outside Alembic. The migration owner needs neither SUPERUSER
nor CREATEROLE. Quiesce writers and use existing backup and migration
procedures for a real deployment. The downgrade rejects populated Identity
tables. Verify downgrade only in a disposable database.

After migrating, the authorized DBA or owner can run the template from the
repository root using an approved libpq service and credential store. Example
identifiers name existing, separate logins. The template changes only grants
for Identity objects.

```bash
psql "service=approved_migration_owner" -f deploy/identity-grants.sql \
  -v management_role=site_identity_management -v operator_role=site_identity_operator \
  -v gateway_role=site_identity_gateway -v serving_role=site_identity_serving \
  -v builder_role=site_identity_builder
```

| Principal | Required access |
| --- | --- |
| Migration owner | Managed schema and object DDL, including Alembic history |
| Management | Identity DML for accounts, sessions and limiter. User updates are limited to active status and permissions. |
| Operator | Select and insert accounts |
| Gateway and Serving | Select `identity.v_active_sessions` only, using independent logins |
| Dataset Build | Select `identity.v_active_actors` only |
| Control, Relay, Training Supervisor, Ingestion | No Identity grants |

The template revokes direct schema and relation grants from PUBLIC and the
named logins before applying the table above. Before integration, the DBA
must also audit column grants, default ACLs, privileges inherited through
role membership, database privileges and object ownership. Test with actual
logins, including denied access to the other view, password hashes, writes
and unrelated ML tables. A login that can assume an owner or superuser role
fails this review. The v1.0.1 Hybrid bootstrap login is the initial PostgreSQL
superuser on new volumes. Separate its responsibilities before any runtime
admission. For existing local Reference or Hybrid Compose volumes, run
`python -m scripts.verify_local_upgrade` and follow the
[existing-volume upgrade procedure](postgresql-identity-cutover.md#existing-local-application-volume).
cutover. Follow the explicit ownership procedure for an existing application volume.

## Resource boundaries and verification

Use one `IdentitySQL` resource per process and role credential. Management,
Gateway, Serving, Dataset Build and Operator pool sizes are 4, 4, 2, 1 and 1
respectively, with no overflow. Admission and checkout are bounded at 1 s
for Management, Dataset Build and Operator and 250 ms for Gateway and Serving.
PostgreSQL statement/lock budgets are 2 s/500 ms, 1 s/250 ms, 1 s/250 ms,
2 s/500 ms and 5 s/1 s respectively. The direct TCP settings are a 3 s
connection timeout, keepalive enabled with idle 5 s, interval 2 s and count 3,
and TCP user timeout 12 s. The timeouts cover different phases. Cancelled
async callers keep their physical slot occupied until the worker returns.
The resource owner stops admitting work before shutdown and disposes the
pool after its work has finished. Readiness verifies SELECT access to the
assigned Identity relations without fetching rows. Operator repository readiness
checks users. Management checks users, sessions and login attempts. Gateway,
Serving and Dataset Build check their assigned views.

The existing ML Contracts matrix independently executes
`tests/ml/test_identity_sql.py` and records its JUnit results in
`ml-results-sqlite` and `ml-results-postgres`. The SQLite job exercises SQLite
cases. The PostgreSQL job supplies the disposable admin URL and runs the
PostgreSQL cases as well. Backend Stack Acceptance records Identity SQL under
`separate_qualifications` and still requires zero skips within its own scope.

From the repository root, run `python -m pytest tests/ml/test_identity_sql.py -q`.
Set `IDENTITY_TEST_POSTGRES_ADMIN_URL` only for a dedicated, disposable
loopback PostgreSQL test cluster. PostgreSQL tests use `psql` and
allocate their own database and roles, remove those exact objects afterward,
and report skipped PostgreSQL cases if that environment is absent. Existing
PostgreSQL migration fixtures also allocate a database per test because the
Identity schema has a canonical name. Use a test login with those provisioning
privileges only in the disposable environment.

The foundation tests verify isolated roles and database behavior. Site enrollment and network fault qualification require separate evidence.
