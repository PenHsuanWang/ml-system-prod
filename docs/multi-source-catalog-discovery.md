# Multi-source Catalog Discovery

Discovery requires `ml:catalog:read`. Source Manager and template discovery
require `ml:source:manage`. Submitting ingestion requires `ml:ingest`.
Each service makes its own authorization decision. Remote resources never
become an approved template or a registered source through browsing.

## Provider routes

The Databricks `/api/v1/catalog/connections` and
`/{connection_ref}/{catalogs,schemas,tables,columns}` routes retain their
existing behavior. The following paths are relative to
`/api/v1/catalog/native` and select a provider before the connection.

| Path | Contract |
| --- | --- |
| `/providers` | Configured provider flags for callers with discovery access. |
| `/{oracle,s3}/connections` | Current policy-scoped connection references. |
| `/oracle/{connection}/owners` | Authorized owners using limit and offset. |
| `/oracle/{connection}/tables?owner=LAB` | Table names in the exact approved owner scope. |
| `/oracle/{connection}/columns?owner=LAB&table=MEASUREMENTS` | Column identifiers, native types and nullability, with an ingestion type where supported. |
| `/s3/{connection}/buckets` | Approved bucket references derived from policy. |
| `/s3/{connection}/prefixes?bucket=sample-data` | Approved prefix roots derived from policy. |
| `/s3/{connection}/objects?bucket=sample-data&prefix=equipment/` | Bounded page of direct child prefixes and object metadata. Add the returned cursor to continue. |

The Oracle provider selects fixed dictionary fields from ALL_TABLES and
ALL_TAB_COLUMNS. Owner, table, column scope and pagination are bound values.
Metadata comes from Thin mode over TCPS with certificate verification and
server DN matching. The supported identifier subset is unquoted uppercase
Oracle names. Unsupported native types are reported separately. Discovery
reports both Oracle timestamp types with a time zone as unsupported. The
pinned driver can return a timestamp without its offset for these types, and
the acquisition serializer rejects that value to preserve timezone integrity.
The approved acquisition template governs the SCN.

The S3 provider performs only ListObjectsV2 against the exact approved HTTPS
destination, bucket and prefix, with explicit identity, TLS verification,
one SDK attempt and no redirect. A prefix root terminates in slash or is the
explicit empty root for a bucket. Object keys retain UTF-8 metadata semantics.
The bounded cursor is an opaque process-local handle. It binds tenant, actor,
connection, bucket, prefix, page size and matching policy scope. A Management
restart, another replica, five minutes of age, or eviction after 1,024
handles invalidates continuation. Restart from the first page after a
cursor rejection. ETags are opaque provider validators. Version discovery
is unavailable. The adapter never requests an object body.

## Databricks exact lookup and prefix search

Both operations use the existing Databricks Catalog route group and require
`ml:catalog:read` and a matching `databricks-discovery-v1` grant. They work
with acquisition disabled.

| Operation | Required query values | Response |
|---|---|---|
| `GET /api/v1/catalog/{connection_ref}/table` | `catalog`, `schema`, `table` | Exact requested identity, status, optional metadata item and version-discovery state |
| `GET /api/v1/catalog/{connection_ref}/tables/search` | `catalog`, `schema`, `prefix` | Metadata page with `limit`, `next_offset` and `has_more` |

Lookup authorizes the entire path before querying the warehouse. A sibling
table grant does not cover the requested table. `found` means a single exact
authorized result. `not_visible` means the query completed without a visible
match for the enrolled discovery identity. `inconclusive` means the returned
evidence did not establish a single exact match. Only `found` includes an
item. Malformed warehouse rows can produce the sanitized Catalog error.

Search is limited to one catalog and schema. Catalog and schema grants cover
their matching descendants. A table grant covers only that exact table. A
prefix uses the existing ASCII identifier character set and preserves case.
The SQL `startswith` predicate takes a bound literal, so `event_` matches
`event_trace` and leaves out `eventX` and `EVENT_trace`. The service checks
case-sensitive scope and prefix again after the query. Both operations reread
the relevant policy grants before returning evidence.

Search defaults to `limit=50` and `offset=0`, with limits of 1–100 and
offsets of 0–1,000,000. A page can be empty after filtering while still
returning a continuation. `has_more=true` with `next_offset=null` means
the bounded search reached the offset ceiling with additional raw evidence.
A narrower authorized prefix can be used to investigate further.

These are metadata reads against `system.information_schema.tables`.
`version_discovery` is always `unavailable`. Table visibility carries no
source registration or ingestion authority. The existing browser hierarchy
continues using its browse routes.

[Databricks SQL startswith reference](https://docs.databricks.com/aws/en/sql/language-manual/functions/startswith) ·
[API examples and qualification](../IDE_PR02_DATABRICKS_DISCOVERY_DELIVERY_REPORT.md)

## Oracle exact lookup and prefix search

Both operations require a Catalog reader and matching tenant, actor,
connection, owner and table grants in `oracle-discovery-v1`.

| Management GET | Required query | Result |
|---|---|---|
| `/api/v1/catalog/native/oracle/{connection}/table` | `owner`, `table` | `found`, `not_visible` or `inconclusive` for the exact authorized identity |
| `/api/v1/catalog/native/oracle/{connection}/tables/search` | `owner`, `prefix` | A bounded page of matching granted tables in that owner |

Table lookup is limited to the exact grant. `not_visible` means a complete
authorized dictionary read had no visible match for the enrolled identity.
Only a verified `found` response includes a metadata item. Conflicting or
unexpected evidence yields `inconclusive` or a sanitized Catalog error.

Search uses `INSTR(TABLE_NAME, :prefix) = 1` with a literal bound value in
`ALL_TABLES`. The identifier and prefix grammar is uppercase ASCII
`[A-Z][A-Z0-9_]{0,127}`. `MEASURE_` matches `MEASURE_TRACE` and leaves out
`MEASUREX`. Oracle can derive character comparison from database collation.
The provider checks the returned owner, and the service rechecks exact
case-sensitive prefix and table membership after refreshing the grants.

Search defaults to `limit=25` and `offset=0`. The bounds are 1–100 for the
limit and 0–1,000,000 for the offset. A filtered empty page can retain a
continuation. `has_more=true` with `next_offset=null` means additional raw
results exist beyond the supported continuation range. Verify database
version and effective comparison behavior on the enrolled site.

The shared native router exposes these paths in OpenAPI whenever any Catalog
provider is configured. Oracle-disabled requests get 404 without using
Oracle credentials or calling its provider. Both operations use the same
disconnect handling and shared worker capacity as Oracle browse. They
return metadata only and always report `version_discovery=unavailable`.

[Oracle SQL INSTR reference](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/INSTR.html) ·
[API examples and evidence](../IDE_PR03_ORACLE_DISCOVERY_DELIVERY_REPORT.md)

## S3 exact object lookup and prefix search

Both operations require `ml:catalog:read` and an explicit matching
`s3-discovery-v1` grant for the tenant, actor, connection and bucket.

| Management GET | Required query | Result |
|---|---|---|
| `/api/v1/catalog/native/s3/{connection}/object` | `bucket`, `key` | `found`, `not_visible` or `inconclusive` for the exact authorized key |
| `/api/v1/catalog/native/s3/{connection}/objects/search` | `bucket`, `prefix`, `name_prefix` | Bounded page of immediate child objects and virtual prefixes |

Exact lookup reads a single two-entry ListObjectsV2 page with the full key
as the remote prefix and `Delimiter=/`. Only one exact `Contents` record
establishes `found`, including on a truncated page. Without that record,
an incomplete page or a virtual prefix equal to the key is inconclusive.
A real folder-marker object ending in slash is visible when the provider
returns it in `Contents`. Virtual prefixes are separate evidence.
A complete authorized page without an exact match provides `not_visible`
for the enrolled identity.

Search first authorizes the directory in `prefix`, then appends the literal
`name_prefix` to the provider prefix. Only an explicitly granted bucket root
allows an empty directory. Names containing slash cannot be search prefixes.
The service keeps direct child objects and virtual child prefixes separate.
It filters out deeper descendants and values outside the literal prefix.
Search defaults to 25 entries per page, with a limit of 1–100.

Keys and name prefixes retain their case, spaces, plus signs and UTF-8 bytes.
Use standard query-string encoding for Browse, Exact Lookup and Scoped Search.
Send `%2B` for a literal plus and `%25` for a literal percent. For example,
`trace%25ZZ` in the query identifies the literal key portion `trace%ZZ`.
The three routes reject malformed percent escapes, malformed UTF-8 and repeated
identity fields before dispatch.

The pinned SDK explicitly requests `EncodingType=url`. Browse, Exact Lookup
and Scoped Search decode listing identities once using the enrolled connection
mode. The default `strict_percent` rejects a bare plus as ambiguous.
Operators can enroll `form_urlencoded` for a verified server convention
where a bare plus represents a space. Both modes preserve encoded `%2B`
as a literal plus and `%20` as a space. A decoded key containing literal
`%2F` remains distinct from a key containing slash. Continuation tokens and
ETags remain opaque. Unsafe listing evidence yields the existing sanitized
unavailable response. [Provider enrollment](deployment/multi-source-provider-enrollment.md)

Search continuations bind the operation, directory, literal name, limit,
bucket, connection, caller and matching grants. Browse and search handles
cannot be interchanged. An empty filtered search page may have a continuation.
The existing five-minute, 1,024-handle process-local registry applies.
Restart the authorized search when a handle is no longer valid. The service
rejects immediately repeated provider tokens and handles all continuation
server-side. Exact lookup accepts and issues no cursor.

These operations use the same approved HTTPS destination and dedicated
list-only credentials as browse, with no access to object contents.
An ETag is opaque and version discovery is unavailable. A mounted native
router returns 404 when S3 discovery is disabled.
[API examples and evidence](../IDE_PR04_S3_OBJECT_DISCOVERY_DELIVERY_REPORT.md)

## Manual enrollment

The [deployment enrollment guide](deployment/multi-source-provider-enrollment.md)
uses these contracts for independently enabled native discovery in Compose and
Kubernetes. The manual settings below remain available for isolated qualification.

Use private bounded approved JSON files with no symlink components. The files
are read as the runtime user and must have owner-only mode and one link.
Flags are `ML_CATALOG_ORACLE_ENABLED` and `ML_CATALOG_S3_ENABLED`. For
each enabled provider set its `ML_CATALOG_<PROVIDER>_CONNECTIONS_FILE` and
`ML_CATALOG_<PROVIDER>_POLICY_FILE` to absolute paths. A disabled provider
requires no SDK or credential reads. Install `oracledb==3.4.2` or
`boto3==1.42.42` with `botocore==1.42.42` in the disposable runtime
environment as applicable.

Connections follow the corresponding adapter DTO shape with a separate
enrollment envelope. For example:

~~~json
{
  "contract": "oracle-discovery-connections-v1",
  "connections": {
    "metadata-reader": {
      "host": "oracle.example.org",
      "port": 2484,
      "service": "LAB",
      "username": "DISCOVERY",
      "password_file": "/private/discovery/oracle-password",
      "ca_file": "/private/discovery/oracle-ca.pem"
    }
  }
}
~~~

For S3 use `s3-discovery-connections-v1` with explicit endpoint_url, region,
addressing_style, principal, access_key_id_file and secret_access_key_file.
An optional session_token_file and ca_file follow the existing S3 connection
contract. The optional discovery-only `response_key_encoding` field
defaults to `strict_percent`. Verify the provider's wire convention before
enrolling `form_urlencoded` and use the controlled configuration rollout
when changing modes. Discovery settings must point to distinct credential files from
acquisition. When acquisition definitions are present, startup rejects
overlapping Oracle identity or password reference and overlapping S3
principal alias or credential references. Operators must verify the actual
remote identities independently and provision the minimal metadata grants.
Discovery has no acquisition or MLflow credential fallback.

An Oracle policy binds exact owners, tables and column lists:

~~~json
{
  "contract": "oracle-discovery-v1",
  "grants": [{
    "tenant_id": "synthetic",
    "actor_ids": ["metadata-reviewer"],
    "connection_ref": "metadata-reader",
    "scope": {"owner": "LAB", "table": "MEASUREMENTS", "columns": ["READING_ID"]}
  }]
}
~~~

An S3 policy uses `s3-discovery-v1` and the scope
`{"bucket":"sample-data","prefix":"equipment/","operations":["list"]}`.
The listing scope covers direct child prefixes and basic object metadata.
Only a local list of approved bucket and root names is derived from grants.
Replace policy atomically within a visible directory. Connection definitions
are startup-loaded. Current policy is loaded again before return. Changed
scope denies the response. The empty grant list authorizes no discovery.

Native providers share two concurrent SDK workers per Management process.
Each has a 30-second total deadline and a 256 KiB result bound. SDK execution
runs in an isolated child with cancellation on observed disconnect. The
child is reaped before releasing capacity. Errors are mapped to sanitized
authorization, capacity, timeout or unavailable responses.

## Operator and browser workflow

In **Data Catalog**, choose Databricks, Oracle or S3. Oracle and S3 remote
discovery do not expose a direct registration action. An exact authorized
template can be picked independently in **Source Manager**. Review the source
ID/version, approved template and digest, actors and limits before submitting.
Oracle and S3 submissions include the reviewed digest as
`expected_template_digest`. Both registration endpoints accept this optional
precondition for callers. Management authorizes the current enrollment and
rejects a digest mismatch with HTTP 400 and `SOURCE_CHANGED` before persisting
a source version. Reload approved templates, reselect the template, and review
the new digest before submitting again. Clients that omit the field continue
to register against the current approved enrollment. The existing **Approved
Sources** workflow allows ingest-only users to select published source
definitions without Source Manager access.

Run the backend Catalog and Ingestion suites, the existing OpenAPI export
and frontend generation, and the `native-discovery` Playwright profile.
To exercise a built frontend against the disposable synthetic fixture, run
`python -m tests.ml.catalog.native_browser_fixture --work <private-directory>
--assets frontend/dist --port <owned-loopback-port>` from the checkout root.
Use the reader ID in the fixture's `actors.json` as `DIE_BROWSER_READER_ID`,
set the fixture origin as `PLAYWRIGHT_BASE_URL`, then run
`PLAYWRIGHT_E2E_PROFILE=native-discovery npm run test:e2e` from frontend.
Use a fresh directory and stop the owned fixture after the test.

Opt-in live native discovery uses `DIE_LIVE_ORACLE_DISCOVERY` or
`DIE_LIVE_S3_DISCOVERY` with an approved private JSON path. The file includes
tenant_id, actor_id and connection_ref, plus owner/table/column for Oracle or
bucket/prefix/key for S3. Enroll the approved dedicated connections and
policy first. Run `pytest tests/ml/catalog/test_native_discovery_sdk.py -k
opt_in_live_native_discovery -q -rs`. Record the exact provider version and
synthetic scenario privately. Shared SDK packaging, Init Wizard,
Compose, Kubernetes, egress and site qualification remain deferred.
