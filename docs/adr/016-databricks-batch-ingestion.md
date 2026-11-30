# ADR-016: Approved Databricks SQL Warehouse Batch Ingestion

Approved external Warehouse and production qualification use the
[Databricks runbook](../databricks-ingestion-runbook.md).

## Context

The platform already provides `BatchSourceAdapter.acquire(extraction, control)`,
approved source registration, tenant-scoped SQL jobs, fenced publication intents
and immutable JSONL Raw Snapshots. Databricks must reuse those contracts without
provider-specific branches in `IngestionService` or `IngestionSupervisor`.

The first Databricks source is a Unity Catalog Delta table queried through a SQL
Warehouse. The official Python SQL Connector supports OAuth M2M authentication
and bounded `fetchmany()` result retrieval. See the [official connector reference](https://docs.databricks.com/aws/en/dev-tools/python-sql-connector).

## Decision

Use an explicitly registered `databricks-sql@1` Infrastructure adapter with the
official SQL Connector and an OAuth service-principal credentials provider.
Separate approved connection/template configuration from each ingestion request.
SDK imports, connection/cursor objects and authentication state remain inside
Infrastructure. Bootstrap owns construction and registration.

The worker executes an approved bounded query at the pinned source version and
publishes an immutable Raw Snapshot through the same staging and intent contract.
An independently requested dataset build can consume that snapshot. Streaming,
SQL Jobs orchestration, Parquet and remote snapshot pointers are outside the
adapter's contract.

## Approved source identity and version

A Source Definition keeps the existing raw format fields `jsonl` and
`raw-json-object-v1`. Its `configuration_json` contains exactly:

- `template_ref`: approved server-side template identifier;
- `template_digest`: SHA-256 of the effective public template/connection contract;
- `serialization_version`: `dbx-jsonl-v1`.

The template selects a connection reference, three-part catalog/schema/table,
nonnegative fixed `delta_version`, explicit typed projection and structured
predicates. HTTP callers cannot submit SQL, tables, endpoints, credential values,
Python import paths or replacement template parameters. Existing request bounds
may only narrow the approved Source Definition's extraction limits.

The template fingerprint binds the connection hostname, Warehouse HTTP path,
service-principal client ID, table, Delta version, ordered column names/types,
predicates and serialization version. Changing these requires a new source
approval/version. Credential-file paths and secret contents are excluded so that
secret rotation does not silently alter query identity. Worker validation compares
the approved fingerprint again before acquisition; changed deployment templates
fail closed instead of changing an accepted source's meaning.

Identifier components use an ASCII allowlist and are quoted independently.
Projection is explicit, nonempty, unique ignoring SQL name case and limited to
128 columns; at most 32 structured predicates reference projected columns. The
supported operators are `eq`, `ge`, `gt`, `le`, `lt` and `is_null`. Values are
bounded primitives and use driver parameter binding. Noncanonical Unicode
predicate strings are rejected to keep fingerprint and query semantics aligned.

## Query and source revision

Each query uses a validated integer literal in `VERSION AS OF`, bound predicate
values, deterministic ordering by the entire projection, and a bound
`LIMIT = max_records + 1`. An extra returned row makes extraction fail rather than
quietly truncating the approved result. Retries keep the exact Delta version.

Databricks documents fixed-version Delta reads in the [table-reference syntax](https://docs.databricks.com/aws/en/sql/language-manual/sql-ref-syntax-qry-select-table-reference).
Pinned history can become unavailable because of retention; this adapter must
report failure and must never fall back to the latest table. Version availability
requires an operational retention policy; [table history is not a backup](https://docs.databricks.com/gcp/en/tables/history).

Provenance binds the fixed revision and effective template digest. It contains no
secret, credential file path, query result, Spark object or SDK client. Raw data
and Source Definition metadata remain separate from approved ML Dataset Versions.

## SQL-to-JSONL contract: `dbx-jsonl-v1`

Each row is one UTF-8 JSON object in projection order, followed by a newline.
Column names and declared kinds are approved schema, not inferred from arbitrary
Python objects. Null is allowed for each declared kind.

| Approved kind | Accepted value and JSON representation |
| --- | --- |
| `boolean` | Python boolean → JSON boolean |
| `integer` | Signed 64-bit integer; booleans are rejected → JSON integer |
| `float` | Finite float only → JSON number; NaN and infinities rejected |
| `decimal` | Finite Decimal with at most 38 coefficient digits and exponent magnitude 38 → exact fixed-point JSON string, preserving scale without float conversion |
| `string` | Valid UTF-8 string → JSON string; no model-specific normalization |
| `date` | Date, excluding datetime → ISO calendar-date string |
| `timestamp` | Datetime → UTC ISO string with six fractional digits and `Z`; a naive value is explicitly interpreted as UTC |
| `binary` | Bytes/bytearray/contiguous memoryview → base64 ASCII string |

The SQL session timezone is UTC. An operator must verify that the approved
timestamp column semantics match the explicit naive-as-UTC policy, including any
TIMESTAMP_NTZ columns. A different interpretation requires a new codec/template
version. Unknown types, mismatched row widths, nonfinite numbers and invalid UTF-8
fail extraction; there is no `default=str` fallback.

Serialization accounts for keys, escaping, base64 expansion and the final newline.
It accumulates each field under the remaining line budget instead of building an
unbounded multi-column JSON object. The existing stager additionally enforces
record/byte/line budgets and rejects empty or partial data before publication.

## Authentication, resources and failure handling

OAuth M2M uses a least-privilege service principal with approved Warehouse access
and read-only Unity Catalog grants for the selected table. Server-side connection
configuration allows official Databricks hostnames and Warehouse paths only.
Secrets are read from a private mounted credential file by Infrastructure, not
stored in Source Catalog, Job metadata, manifests or API requests.

The concrete client must stream `fetchmany()` batches with finite batch budgets,
close cursors/connections in `finally`, and keep the existing cooperative control
checks active. Because connect/OAuth/SDK calls may block, acquisition uses a bounded
isolated runtime with a parent-enforced deadline and lease-loss/cancellation stop.
Stopping a local process is not proof that a remote SQL operation was cancelled;
remote cancellation is best effort and Warehouse-side timeout/resource policies
remain required. Query ordering and LIMIT constrain returned data, not all remote
scan/sort work.

Authentication revocation, invalid schema/values and unavailable pinned versions
fail safely; transient transport failures follow bounded retry policy. No retry
changes the source version. SDK exception strings and bound values must not reach
public error metadata/logs. Before intent persistence, failure/timeout/cancellation
may discard private staging. After durable intent, existing publication recovery
reconciles that same candidate and does not fetch Databricks again.

## Validation and acceptance

Required automated evidence includes strict source/connection/template validation,
fingerprint drift, SQL injection rejection, actual parameter binding, all codec
kinds/boundaries, bounded fetch/overflow, timeout/cancel/lease-loss, handle cleanup,
error redaction, Registry integration and existing File/ML regression tests.
Neither a mock client nor an installed connector proves a live integration works.

For environment qualification, run the live procedure in the
[Databricks runbook](../databricks-ingestion-runbook.md) against an approved
fixed Delta version. Verify terminal publication, actual digest/count,
source provenance and no automatic Dataset Version registration.
