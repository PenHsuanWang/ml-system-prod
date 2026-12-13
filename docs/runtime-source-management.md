# Runtime source management operator walkthrough

Management and the Ingestion Worker share explicit approval dispatch for
`databricks-sql@1`, `oracle-sql@1` and `s3-object@1`. The dispatcher applies
provider-specific policy to management and execution separately. SQL remains
authoritative for the immutable source identity, enablement, jobs and audit.
File Batch retains its administrative enrollment and execution path.

## Existing Databricks setup

Initialize with ml-system init --profile compose or --profile external.
Select Databricks and provide the connection reference, hostname, Warehouse path
and OAuth M2M or token authentication. Accept the default runtime template option.
No table information is required. Existing templates default to keep.
Private file replacements retain the existing confirmation and backup flow.

Before startup, a deployment operator approves tenant/table access in the generated
private `databricks/config/access-policy.json`. The default empty policy denies runtime
registration. Further sources within approved scope require no deployment changes.

The following synthetic policy illustrates an approved table scope.

~~~json
{
  "contract": "databricks-access-v1",
  "grants": [{
    "tenant_id": "synthetic-tenant",
    "manager_ids": ["source-operator"],
    "actor_ids": ["ingestion-client"],
    "table_scope": ["example_catalog", "example_schema"],
    "template": {
      "connection_ref": "warehouse-main",
      "table": ["example_catalog", "example_schema", "example_table"],
      "delta_version": 128,
      "projection": [{"name": "temperature", "type": "float"}],
      "predicates": [{"column": "temperature", "operator": "ge", "value": 0}]
    },
    "limits": {
      "max_bytes": 16777216,
      "max_records": 100000,
      "max_line_bytes": 1048576,
      "timeout_seconds": 30
    }
  }]
}
~~~

A grant uses exact tenant and connection identity. Optional table_scope is a validated catalog/schema/table prefix with one to three identifiers. Omission restricts access to the exact example table. A two-part scope permits new tables within one approved schema. It permits subsets of
its typed columns and requires all listed predicates. Additional predicates use
AND and narrow the extraction. The grant's delta_version is example metadata.
A source may freeze any structurally valid nonnegative history version within
that table scope. Availability requires separate live qualification.
A source requires a nonempty actor subset of the grant's actor_ids. Manager
authority and execution authority are checked independently.

The wizard sets `ML_DATABRICKS_CONFIG_DIR` and
`ML_DATABRICKS_POLICY_FILE=/app/config/databricks/access-policy.json`. Compose
mounts the configuration directory read-only into Management and the worker.
Extraction OAuth secrets and tokens remain worker-only. See [Compose configuration and
mounts](deployment/compose-configuration-mounts.md) for atomic grant updates and actor lookup.
Existing deployments without those settings retain legacy template operation.
Bootstrap permits an omitted ML_DATABRICKS_SOURCES_FILE. Existing Compose profiles
retain the empty legacy sources.json placeholder for mount compatibility.

Start the system with the command printed by init. Authenticate through the
existing Identity login API as the source operator and ingestion client.
Grant ml.source.manage and ml.ingest respectively. Existing aliases map these to
ml:source:manage and ml:ingest. Use the existing deployment identity administration
to provision those users and permissions. See the
[Identity API contract](microservice-contracts.md). Supply tokens through the
client's secure environment and set BASE_URL to Management.

~~~sh
curl --fail-with-body -H "Authorization: Bearer $SOURCE_OPERATOR_TOKEN" \
  "$BASE_URL/api/v1/ingestion/connections"

curl --fail-with-body -X POST \
  -H "Authorization: Bearer $SOURCE_OPERATOR_TOKEN" -H 'Content-Type: application/json' \
  "$BASE_URL/api/v1/ingestion/sources" -d '{
    "source_id":"example-source", "version":"v1",
    "connection_ref":"warehouse-main",
    "table":["example_catalog","example_schema","example_table"], "delta_version":128,
    "projection":[{"name":"temperature","type":"float"}],
    "predicates":[{"column":"temperature","operator":"ge","value":0}],
    "allowed_actor_ids":["ingestion-client"]
  }'

curl --fail-with-body -H "Authorization: Bearer $SOURCE_OPERATOR_TOKEN" \
  "$BASE_URL/api/v1/ingestion/sources?limit=50&offset=0"

curl --fail-with-body -X POST \
  -H "Authorization: Bearer $INGESTION_CLIENT_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: synthetic-extraction-v1' \
  "$BASE_URL/api/v1/ingestion/jobs" \
  -d '{"source_id":"example-source","source_version":"v1","max_records":1000}'
~~~

The submission response supplies status_url and result_url. Poll status_url and
GET result_url after PUBLISHED with the ingestion client's token. Results include
source_configuration_digest, content_digest, manifest_digest and source_revision.
A source registration response always reports external_qualification=not_verified.
Registration proves structure and policy authorization. Warehouse authentication,
schema compatibility and Delta history availability require live qualification.

Create v2 with POST /api/v1/ingestion/sources/example-source/versions and the same
body without source_id, using version=v2 and the new fixed Delta version.
Jobs referencing v1 retain its original configuration. Disable v1 with POST
/api/v1/ingestion/sources/example-source/versions/v1/disable. Published snapshots
retain existing result-read authorization and immutable content.

## Manual Oracle and S3 enrollment

Use a disposable runtime with the normal Identity, SQL and ingestion settings.
Set `ML_INGESTION_ENABLED=true` for Management. Supply the same approved
connection, template and policy versions to Management, CLI and Worker. Set
each provider flag independently. Disabled providers leave their files and SDK
unloaded.

| Provider | Enablement | Static enrollment | Reloaded policy | Optional SDK |
| --- | --- | --- | --- | --- |
| Oracle | `ML_ORACLE_ENABLED=true` | `ML_ORACLE_ENROLLMENT_FILE` | `ML_ORACLE_POLICY_FILE` | `oracledb==3.4.2` |
| S3 | `ML_S3_ENABLED=true` | `ML_S3_ENROLLMENT_FILE` | `ML_S3_POLICY_FILE` | `boto3==1.42.42` and `botocore==1.42.42` |

The [deployment enrollment guide](deployment/multi-source-provider-enrollment.md)
describes how to import these same envelopes via the initializer or Kubernetes
site preparation. For a manual local composition test, use absolute paths to operator-approved
regular files owned by the runtime account with mode `0600` or `0400`.
The files must have one link and no symlink path components. Each file is
bounded to 1 MiB. Run the documented SDK installation in a disposable Python
environment. Enabled providers reject missing dependencies or invalid initial
enrollment or policy during composition. Startup resolves metadata and file
paths. Acquisition credentials are read by the Worker on demand. Keep actual
credential files on the Worker and outside the configuration directory.

Synthetic Oracle enrollment:

~~~json
{
  "contract": "oracle-ingestion-enrollment-v1",
  "connections": {
    "reader": {
      "host": "oracle.example.org", "port": 2484, "service": "LAB", "username": "READER",
      "password_file": "/private/oracle/password", "ca_file": "/private/oracle/trust.pem"
    }
  },
  "templates": {
    "measurements-v1": {
      "connection_ref": "reader", "owner": "LAB", "table": "MEASUREMENTS",
      "columns": [{"name": "READING_ID", "field": "reading_id", "kind": "integer"}],
      "order_by": ["READING_ID"], "scn": 12345
    }
  }
}
~~~

Synthetic S3 enrollment:

~~~json
{
  "contract": "s3-ingestion-enrollment-v1",
  "connections": {
    "reader": {
      "endpoint_url": "https://objects.example.org",
      "region": "us-east-1", "addressing_style": "path", "principal": "lab-reader",
      "access_key_id_file": "/private/s3/access-id",
      "secret_access_key_file": "/private/s3/access-secret"
    }
  },
  "templates": {
    "measurements-v1": {
      "connection_ref": "reader", "bucket": "example-samples", "key": "measurements.jsonl",
      "revision_mode": "version", "version_id": "enrolled-test-version"
    }
  }
}
~~~

The provider contract covers startup-loaded connections and exact templates.
Restart affected processes after changing that enrollment. Compute the grant's
digest through the existing typed adapter algorithm. For example, in the
repository's isolated Python environment:

~~~sh
python - "$ML_ORACLE_ENROLLMENT_FILE" <<'PYTHON'
import sys
from pathlib import Path
from bootstrap.ingestion_enrollment import oracle_enrollment

connections, templates = oracle_enrollment(Path(sys.argv[1]))
template = templates["measurements-v1"]
print(template.digest(connections[template.connection_ref]))
PYTHON
~~~

Use `s3_enrollment` and `ML_S3_ENROLLMENT_FILE` for S3. The policy file for
each provider binds each grant to the exact type, version, connection, template
and digest. One grant must cover the tenant, requesting manager or execution
actor, every source actor, and all stored limits. Permissions from separate grants
are never combined. An empty grants list denies all access. The policy is
validated again on each relevant operation.

~~~json
{
  "contract": "exact-source-access-v1",
  "grants": [{
    "tenant_id": "synthetic-tenant",
    "manager_ids": ["source-operator"],
    "actor_ids": ["ingestion-client"],
    "adapter_type": "oracle-sql",
    "adapter_version": "1",
    "connection_ref": "reader",
    "template_ref": "measurements-v1",
    "template_digest": "<digest from exact approved enrollment>",
    "limits": {
      "max_bytes": 16777216,
      "max_records": 100000,
      "max_line_bytes": 1048576,
      "timeout_seconds": 30
    }
  }]
}
~~~

An operator can use `GET /api/v1/ingestion/connections?adapter_type=oracle-sql`
or `adapter_type=s3-object` to list permitted connection references. Obtain the
exact template reference from the Source Manager or
`GET /api/v1/ingestion/templates?adapter_type=oracle-sql&connection_ref=reader`.
Use `adapter_type=s3-object` for S3. Template listing requires
`ml:source:manage`, checks the current grant, and returns approved references
and digests only. The same reference can exist in multiple providers.
Registration independently checks the actor list and limits under one current
grant. Register Oracle with this body on the existing
POST /api/v1/ingestion/sources endpoint:

~~~json
{
  "source_id": "oracle-measurements",
  "version": "v1",
  "adapter_type": "oracle-sql",
  "connection_ref": "reader",
  "template_ref": "measurements-v1",
  "allowed_actor_ids": ["ingestion-client"]
}
~~~

For S3, choose `adapter_type=s3-object` and a distinct source_id or version.
The server resolves the exact template and computes the adapter configuration
without accepting raw SQL, connection settings, credentials, object locations
or revision overrides. Treat provider options as disjoint. The CLI
`register-source` path also validates the complete source and its current grant.
CLI Oracle/S3 registration requires a grant for the existing trusted CLI identity
`ingestion-operator`. The existing `templates` CLI output remains the
legacy Databricks template digest list.

Rotate credentials within the same principal contract to retain source identity.
A changed principal, approved query, endpoint, object identity or revision
requires an updated operator grant and a new immutable source version.
Registration returns `external_qualification=not_verified`. See the
[Oracle adapter](oracle-ingestion-adapter.md) and [S3 adapter](s3-ingestion-adapter.md)
for acquisition limits and opt-in provider checks. Packaging, Init Wizard,
Compose, Kubernetes and enterprise site qualification remain deferred.

## API contract

All paths below are under /api/v1/ingestion. Management operations require
authentication, ml:source:manage and matching deployment policy grants.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | /connections?adapter_type={provider} | Permitted connection references for one provider. Omitting the filter selects Databricks and preserves the legacy response. |
| GET | /templates?adapter_type={exact-provider}&connection_ref={ref} | Authorized Oracle or S3 template metadata |
| POST | /sources | Register source_id plus immutable version, 201 |
| GET | /sources | Authorized metadata page |
| GET | /sources/{source_id}/versions | Authorized version page |
| GET | /sources/{source_id}/versions/{version} | Version metadata including enabled |
| POST | /sources/{source_id}/versions | Register a version, 201 |
| POST | /sources/{source_id}/versions/{version}/enable | Set lifecycle flag, 200 |
| POST | /sources/{source_id}/versions/{version}/disable | Set lifecycle flag, 200 |

Databricks requests keep the existing flat fields and default adapter_type.
Oracle requests use `adapter_type=oracle-sql`, `connection_ref` and `template_ref`.
S3 requests use `adapter_type=s3-object` and the same two provider-scoped references.
All three require a version and nonempty allowed_actor_ids. The creation path
also requires source_id. Limits are optional and are checked against one grant.
Unknown fields are rejected at every DTO level. Tenant identity comes from the
Actor. The server computes the digests.

Responses contain source_id, version, adapter_type, configuration_digest,
configuration, limits, allowed_actor_ids, enabled and external_qualification.
Databricks configuration contains the approved typed table settings.
Oracle and S3 return only the approved template reference, template digest and
serialization version. Connection endpoints, query details, object locations
and credential metadata stay private.

Equivalent same-version replay returns the same resource with 201, including its
current enabled flag. Different content returns 409. Replay never enables a
disabled resource. Configuration updates require a new immutable version.

Lists use limit=1..100, default 50, and offset=0..10000, default 0.
Ordering is source_id and version lexicographically. SQL pagination precedes
policy filtering. next_offset=offset+limit advances the scanned page, including
empty policy-filtered pages. Stop at the offset ceiling. Concurrent registration
can shift offset pages. Snapshot-consistent pagination is not promised.
Disabled sources remain queryable to authorized managers.

Existing sanitized error envelopes return 401 for missing authentication,
403 for missing grants, 404 for absent tenant resources, 409 for immutable conflicts,
422 for invalid HTTP DTOs, 400 for invalid domain contracts and 503 for unconfigured
source management. Existing job and snapshot APIs retain their own permissions.

Audits retain actor, tenant, action and timestamp. Every version registration uses
ingestion.source.register. Lifecycle actions use ingestion.source.enable/disable.
Join audit subject_id to the tenant's source configuration_digest for exact
immutable source identity. Audit events never include credentials or table data.

## Revocation and compatibility

Admission and acquisition recheck enablement, actor grants, immutable digest,
current policy and public connection identity. Policies are bounded JSON read on
each check. Deployment administration owns policy changes and cross-instance
propagation. Replace a policy file atomically within the same visible directory.
A single-file Docker bind mount may retain the old inode after replacement.
Recreate an affected single-file mount before relying on the new policy.

Submission and the Worker authorization checkpoint before each new acquisition
read the current policy independently. Revocation or a missing/invalid policy
at that checkpoint blocks further acquisition. Active requests already past
authorization can continue. SQL checks source enablement and immutable source
identity again at stage completion. Durable publication intents continue
reconciling their frozen candidates under the existing recovery contract.
Historical snapshots are retained.

Legacy template sources retain their fingerprints, static resolution and CLI
management commands. New HTTP management of a legacy source additionally requires
a matching policy grant. File Batch and downstream dataset/training contracts
retain their existing paths.

Kubernetes engineering acceptance retains its File Batch profile. A Databricks
deployment must separately mount public connections, optional legacy templates
and policy into the applicable roles, with worker-only credentials. Live
Databricks Kubernetes qualification remains separate.

See [ADR-022](adr/022-runtime-data-source-management.md) and the
[implementation status](implementation-status.md).

## Synthetic request and response examples

Authenticate each pre-provisioned principal through the existing login endpoint.
The following credentials illustrate a disposable test deployment.

~~~sh
curl --fail-with-body -H 'Content-Type: application/json' \
  "$BASE_URL/api/v1/identity/login" \
  -d '{"tenant_id":"synthetic-tenant","username":"source-operator","password":"synthetic-example-only"}'
~~~

Use the returned access_token for SOURCE_OPERATOR_TOKEN. Authenticate the
ingestion-client principal separately for INGESTION_CLIENT_TOKEN.

A registration response has the following shape. Digest text is illustrative.

~~~json
{
  "source_id": "example-source",
  "version": "v1",
  "adapter_type": "databricks-sql",
  "configuration_digest": "server-generated-sha256",
  "configuration": {
    "connection_ref": "warehouse-main",
    "table": ["example_catalog", "example_schema", "example_table"],
    "delta_version": 128,
    "projection": [{"name": "temperature", "type": "float"}],
    "predicates": [{"column": "temperature", "operator": "ge", "value": 0}]
  },
  "limits": {
    "max_bytes": 16777216,
    "max_records": 100000,
    "max_line_bytes": 1048576,
    "timeout_seconds": 30
  },
  "allowed_actor_ids": ["ingestion-client"],
  "enabled": true,
  "external_qualification": "not_verified"
}
~~~

Retrieve the job result using the job_id returned by submission, then create v2
and disable v1 with the following requests.

~~~sh
curl --fail-with-body -H "Authorization: Bearer $INGESTION_CLIENT_TOKEN" \
  "$BASE_URL/api/v1/ingestion/jobs/$JOB_ID"
curl --fail-with-body -H "Authorization: Bearer $INGESTION_CLIENT_TOKEN" \
  "$BASE_URL/api/v1/ingestion/jobs/$JOB_ID/result"

curl --fail-with-body -X POST \
  -H "Authorization: Bearer $SOURCE_OPERATOR_TOKEN" -H 'Content-Type: application/json' \
  "$BASE_URL/api/v1/ingestion/sources/example-source/versions" -d '{
    "version":"v2", "connection_ref":"warehouse-main",
    "table":["example_catalog","example_schema","example_table"], "delta_version":129,
    "projection":[{"name":"temperature","type":"float"}],
    "predicates":[{"column":"temperature","operator":"ge","value":0}],
    "allowed_actor_ids":["ingestion-client"]
  }'
curl --fail-with-body -X POST -H "Authorization: Bearer $SOURCE_OPERATOR_TOKEN" \
  "$BASE_URL/api/v1/ingestion/sources/example-source/versions/v1/disable"
~~~

## Governed runtime metadata discovery

External discovery is independent of the registered SQL Source Catalog.
`ml:catalog:read` (Identity alias `ml.catalog.read`) permits discovery only when
an operator-owned discovery grant also matches the tenant, actor and connection.
It grants neither `ml:source:manage` nor `ml:ingest`. Existing users receive no
implicit permission. Provision this permission through the existing Identity
administration, whose administrator must already hold it to delegate it.

Discovery is opt-in. Leave `ML_CATALOG_ENABLED=false` to preserve existing
Management startup without a Databricks discovery SDK or identity. When disabled
or the two discovery configuration paths are absent, the catalog routes are not
mounted (404). Invalid explicitly supplied configuration fails closed.

A deployment operator supplies a separate connection mapping in
`ML_CATALOG_CONNECTIONS_FILE`. It uses the existing connection schema but a
**dedicated least-privilege metadata identity**. PAT references must use the
reserved `ML_DISCOVERY_DATABRICKS_TOKEN` variable. OAuth M2M uses a separate client
ID and private secret file. Shared ingestion client IDs, secret paths or token
references are rejected when ingestion connection configuration is present.
No credential fallback exists. Operators must also ensure that distinct opaque
credentials actually represent different external identities. Configure Warehouse
usage and minimum Unity Catalog metadata visibility for the discovery principal.

Supply `ML_CATALOG_POLICY_FILE` as a separate read-only file. Example:

~~~json
{
  "contract": "databricks-discovery-v1",
  "grants": [{
    "tenant_id": "synthetic-tenant",
    "actor_ids": ["metadata-browser"],
    "connection_ref": "warehouse-main",
    "table_scope": ["example_catalog", "example_schema"],
    "columns": ["sample_group", "temperature"]
  }]
}
~~~

Scope is an exact catalog, catalog/schema or catalog/schema/table prefix. Columns
are an explicit allowlist, with no wildcard. Grants may be combined. Empty grants
deny access. Existing databricks-access-v1 grants are unchanged and do not grant
discovery. The policy is bounded and reloaded before and after every remote call.
A change to effective grants discards the response. Distribute operator policy
updates consistently across instances; there is no policy synchronization service.

For the reference Compose stack, append `-f compose.ml.catalog.yaml` after the
existing ingestion/Databricks overlays. Set `ML_CATALOG_CONFIG_DIR` to a dedicated
directory containing `connections.json` and `policy.json`. This overlay installs the
existing ingestion image target's SQL Connector in Management and mounts only
discovery credentials there. OAuth uses `ML_DISCOVERY_CLIENT_SECRET_FILE`, mounted
at `/run/secrets/discovery_client_secret`; PAT uses the dedicated token variable.
The worker retains its existing identity and mounts. Do not use this development
build overlay alone on the external release profile. In Hybrid, keep
`compose.ml.hybrid.yaml` after Catalog so Management retains its prebuilt image. Kubernetes uses the same Management-only Secret/configuration
boundary; no topology change is required. New live Kubernetes discovery has not
been qualified by fixture tests.

Use the existing authentication API and a securely supplied bearer token:

~~~sh
curl --fail-with-body -H "Authorization: Bearer $CATALOG_TOKEN" \
  "$BASE_URL/api/v1/catalog/connections?limit=50&offset=0"
curl --fail-with-body -H "Authorization: Bearer $CATALOG_TOKEN" \
  "$BASE_URL/api/v1/catalog/warehouse-main/catalogs"
curl --fail-with-body -H "Authorization: Bearer $CATALOG_TOKEN" \
  "$BASE_URL/api/v1/catalog/warehouse-main/schemas?catalog=example_catalog"
curl --fail-with-body -H "Authorization: Bearer $CATALOG_TOKEN" \
  "$BASE_URL/api/v1/catalog/warehouse-main/tables?catalog=example_catalog&schema=example_schema"
curl --fail-with-body -H "Authorization: Bearer $CATALOG_TOKEN" \
  "$BASE_URL/api/v1/catalog/warehouse-main/columns?catalog=example_catalog&schema=example_schema&table=example_table"
~~~

All operations are GET. Responses contain `items`, `limit`, nullable `next_offset`
and `has_more`. Connections are reference strings. Metadata items contain `name`
and applicable `table_type`, `data_format`, `native_type`, `nullable`, `ingestion_type`, `supported`
fields; inapplicable fields are null. Unsupported native types remain visible with
`supported=false` and no ingestion type. Names unsupported by the source identifier
contract produce a sanitized invalid-metadata response. No locations, comments,
properties or row values are returned. Example column item:

~~~json
{"name":"temperature","table_type":null,"data_format":null,"native_type":"DOUBLE","nullable":true,"ingestion_type":"float","supported":true}
~~~

The primary implementation uses fixed parameterized SQL Connector 4.2.6 queries
against system.information_schema. Approved scopes are part of the SQL filter,
then checked again in the application. The dedicated identity must have access
to that Unity Catalog metadata interface. No competing metadata client is used.
Every metadata page reports `version_discovery=unavailable`. Obtain an explicitly
verified fixed Delta version separately, then use the existing registration API
above; never assume zero/latest. Discovery neither approves extraction nor proves
live table schema compatibility. Views/unsupported table types may be browsed,
but the existing fixed-Delta ingestion contract still governs registration/execution.

Limits are 1–100 items (default 50), offset 0–1,000,000, 256 KiB response, and two
physical operations per Management process (per-process bounded semaphore, not a
globally distributed quota). Sync routes run in the HTTP threadpool. Local capacity
exhaustion returns 429 (`CAPACITY_EXCEEDED`); denied scope/permission returns 403;
malformed input returns 422; sanitized provider/credential/metadata failures return
503 (`CATALOG_UNAVAILABLE`, `retryable=false`); and deadline expiry returns 504
(`CATALOG_TIMEOUT`, `retryable=true`). No raw SDK errors are exposed.

### Catalog discovery deadline contract

Remote metadata operations (`catalogs`, `schemas`, `tables`, `columns`) follow a
fixed, aligned end-to-end deadline hierarchy designed to tolerate Databricks SQL
Warehouse cold-start latency (~30–60 seconds) without weakening isolation or
affecting Databricks Ingestion or ordinary Management routes:

| Layer | Budget / default | Scope and semantics |
| --- | ---: | --- |
| Discovery SQL connector (`_socket_timeout` cap and `STATEMENT_TIMEOUT`) | 80 s | Discovery-only SQL budget (`_retry_stop_after_attempts_count=1`, `TIMEZONE=UTC`). Derived strictly below the outer provider deadline. Databricks Ingestion retains its existing 10 s socket timeout cap and approved `ExtractionLimits`. |
| Backend Catalog provider (`DatabricksMetadataProvider`) | 90 s (hard max 120 s in test overrides) | Controlling wall-clock execution bound for the spawned child process (startup, OAuth/PAT auth, `OpenSession`, SQL query, decoding, pipe receipt). Cleanup (`stop_process` + pipe-reader join) runs before releasing capacity. |
| Nginx reverse proxy (`frontend/nginx/default.conf.template`) | 110 s read (`5s` connect, `30s` send) | Scoped to `location ^~ /mgmt/api/v1/catalog/`. Exact `location = /mgmt/api/v1/catalog/connections` and ordinary `location ^~ /mgmt/api/v1/` retain `30s`; Prediction Gateway retains `60s`. |
| Browser remote metadata read policy (`CATALOG_REMOTE_READ_RETRY_POLICY`) | 130 s total / 110 s per attempt | Single retry owner (`executeReadWithRetry`) across at most 2 attempts (`baseDelayMs=500`, `maxDelayMs=5000`). Total deadline never resets. Automatic retry requires at least 95 s remaining after backoff so a late 90 s / 110 s timeout requires manual retry instead of launching a second doomed query. Local `GET /api/v1/catalog/connections` retains the existing 8 s default read budget. |
| Concurrency capacity | 2 slots per Management process | Non-blocking admission; occupied slots fail fast with HTTP 429 `CAPACITY_EXCEEDED`. Frontend Refresh runs selected remote tiers sequentially (joining already-pending identical queries rather than issuing duplicate parallel refreshes) to avoid capacity storms. |

These defaults are fixed in code (not caller-supplied over HTTP). Constructor
overrides exist for deterministic tests and reject non-finite, zero, negative,
boolean, excessive, or inconsistent inner/outer combinations.

**Cancellation, physical cleanup, and revocation:**
- Browser cancellation aborts the client HTTP request immediately, discards any
  late response, and shows a neutral cancelled state (not a system outage) stating
  that the user stopped waiting for the request, backend execution remains bounded,
  and the remote warehouse query may not stop immediately.
  Backend execution remains bounded by the 90 s provider deadline.
- Post-acquisition resource initialization (multiprocessing context, pipes, child
  process, reader thread) is guarded by bounded cleanup. If initialization fails
  before starting a child or reader and local resources close cleanly, capacity is
  released. Child termination and pipe-reader shutdown precede capacity release. If
  physical cleanup cannot be confirmed, the provider logs `stop_confirmed=false`,
  returns 503 `CATALOG_UNAVAILABLE`, and intentionally retains the capacity slot
  rather than risking oversubscription.
- Policy grants are reloaded before and after every remote query (`Authorize ->
  Bounded Query -> Revalidate -> Filter -> Return`). Revoking or changing a grant
  mid-query rejects the response with HTTP 403 and discloses no unauthorized
  metadata.

**Local proxy runtime qualification (synthetic):**
- Reproduce the real Nginx (`frontend/nginx/default.conf.template` + entrypoint)
  to Management API to spawned `DatabricksMetadataProvider` deadline contract
  locally with Docker using:

~~~sh
python -m scripts.qualify_catalog_runtime --output var/catalog-runtime-report.json
~~~

- Prerequisites: Python 3.12 runtime dependencies, Docker Engine, and the
  unprivileged Nginx image (`--nginx-image`, default
  `nginxinc/nginx-unprivileged:1.27-alpine`). The script scrubs ambient
  platform/cloud/telemetry environment variables for the duration of the run,
  uses disposable synthetic Management and Gateway components with a per-run
  ephemeral bearer token on a task-owned Docker bridge network, publishes Nginx
  strictly on an ephemeral loopback port as a non-root read-only container with
  memory/PID limits, verifies 45 s / 60 s cold-start queries, 30 s ordinary
  route timeout, capacity saturation, hard timeout recovery, in-flight
  synchronized atomic policy revocation, and client cancellation, enforces
  finite subprocess timeouts, verifies cleanup of all owned containers,
  networks, servers, databases, and child processes, and reports only bounded
  allowlisted diagnostics.

**Operator troubleshooting and live qualification:**
- `429 CAPACITY_EXCEEDED`: Two remote metadata queries are already occupying this
  Management process's discovery slots; wait briefly and retry, or check logs for
  `event="catalog.discovery.failed"` / `stop_confirmed=false` if slots remain held.
- `504 CATALOG_TIMEOUT`: The SQL Warehouse did not complete startup and metadata
  execution within the 90 s hard deadline (or 80 s inner SQL budget). Confirm
  Warehouse state, network reachability, and discovery identity grants, then retry
  manually.
- `503 CATALOG_UNAVAILABLE`: Sanitized provider, credential, or invalid-metadata
  failure (never auto-retried when `retryable=false`). Verify the dedicated
  discovery credential and `system.information_schema` permissions.
- Live enterprise qualification requires separately approved enterprise network
  access, a dedicated discovery identity, approved connection/policy files, and
  an approved test SQL Warehouse (do not stop or restart an enterprise Warehouse
  without approval). Verify first-query latency, OAuth/PAT connectivity, all four
  metadata endpoints, timeout handling, and deny-by-default scoping. Synthetic
  delayed-provider tests do not substitute for live Warehouse qualification.

## Sources available to an ingestion client

`GET /api/v1/ingestion/available-sources?limit=50&offset=0` requires `ml:ingest`.
It reuses ingestion admission checks for tenant, enabled state, actor grants,
source digest, current execution policy, adapter contract and connection identity.
It performs no remote Databricks calls. This is configuration/authorization
eligibility at the time of listing, not a reservation or connectivity guarantee.
Submission and worker execution recheck their original authorization contracts.

Items contain only source_id, version, adapter_type, data_format, schema_version
and limits. Follow `has_more`/`next_offset`, including when an authorization-filtered
page contains zero items. At most limit+1 SQL keys and limit definitions are read.
Offsets refer to the scanned tenant catalog, so concurrent insertions may shift
pages; repeat a fresh scan if a stable browse is needed. Existing GET /sources
management semantics are unchanged.
