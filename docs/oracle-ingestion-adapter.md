# Oracle SQL batch source adapter

DIE-PR01 adds `oracle-sql` version `1` for `batch_extract`. The adapter
implements the existing BatchSourceAdapter contract structurally. The
Registry, IngestionService, IngestionSupervisor and LocalRawSnapshotStore
supply admission, ownership, staging and publication. Explicit manual Oracle
enrollment adds this adapter and an exact template approval policy to the
shared Management, CLI and Worker composition. See
[runtime source management](runtime-source-management.md#manual-oracle-and-s3-enrollment). See the
[Compose and Kubernetes enrollment guide](deployment/multi-source-provider-enrollment.md). [Ingestion architecture](data-ingress-implementation.md#2-程式位置與-port-ownership)

## Operator-approved inputs

Construct the adapter with immutable `ConnectionConfig` and `Template`
entries plus a client and the existing stager. Duplicate references and
templates referring to unknown connections are rejected. The pure source
validator resolves these three fields without opening files or using the SDK.

```json
{
  "template_ref": "sensor-measurements-v1",
  "template_digest": "<approved-template-sha256>",
  "serialization_version": "oracle-jsonl-v1"
}
```

The SourceDefinition carries tenant, source ID/version, adapter ID/version,
approved limits, and `jsonl` / `raw-json-object-v1`. Only approved templates
can supply connection references. The template digest binds the approved
destination (host, port, service and transport), Oracle username, projection,
predicate values, ordering, SCN choice and encoding version. A principal
change requires a newly approved digest. Password rotation and secret-file
relocation preserve the digest. The source and manifest contain the digest
without the raw username, password, secret path, endpoint or CA material.

Use explicitly approved host, port, service and read-only Oracle account. The
password file is an absolute path to a regular, non-symlink file, readable by
and private to the worker UID. The worker bounds it to 16 KiB and reads it
only when establishing a connection. An optional absolute CA PEM path is
limited to 1 MiB and rejects symlinks. A configured CA replaces system roots.
The TCP connection timeout is positive and at most 60 seconds, further
restricted by the remaining acquisition budget.

A template uses canonical uppercase unquoted-name syntax for one owner,
table and up to 32 projected scalar columns, with unique output fields.
Identifiers are emitted quoted. Operators must confirm the explicit
`order_by` tuple orders rows uniquely at the approved revision. Optional
`eq`, `ge` and `lt` predicates use typed text or integer binds against
compatible projected columns. There is no free-form predicate, expression,
join or query configuration. A `ROWNUM` condition over the ordered inner
query requests `max_records + 1` rows so overflow fails instead of producing
a partial successful snapshot. The outer statement also orders by the
approved key.

## Consistency and serialization

Choose an approved positive SCN or explicitly select current-statement
acquisition with `scn=None`. Pinned templates bind the SCN in `AS OF SCN` on
the single table read and record `oracle:scn:<scn>:<template-digest>` in the
staged batch. Missing or expired pinned revisions fail with the existing
`SOURCE_CHANGED` category. Current-statement results use
`oracle:current:<template-digest>:<content-digest>`. Verified copied bytes
establish integrity. Repeatable Oracle history requires actual Flashback
qualification against the approved object, database version, privileges and
undo retention. The intended SQL compatibility floor is Oracle Database 19c.
[Oracle SQL SELECT reference](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/SELECT.html)

| Approved scalar mapping | JSONL representation |
| --- | --- |
| SQL NULL | JSON null |
| Integral NUMBER, `integer` | JSON integer, with integral validation |
| NUMBER, `number` | Precision-preserving decimal string. The driver is asked for Decimal. |
| BINARY_FLOAT / BINARY_DOUBLE, `float` | Finite JSON number |
| Character data, `text` | UTF-8 JSON string |
| Oracle DATE, `date` | Naive ISO datetime preserving time of day. A date-only value uses ISO date. |
| TIMESTAMP, `timestamp` | ISO datetime without offset, explicitly representing a source wall-clock value |
| TIMESTAMP WITH TIME ZONE, `timestamp-tz` | ISO datetime with actual offset when supplied by the codec input. The selected SDK returns naive datetimes by default for Oracle timezone types, so that driver result is rejected. |

Oracle result metadata must agree with every approved column name and data
type before fetching. Binary, LOB, LONG, complex and timezone-losing
values are rejected. Rows have one UTF-8 JSON object and newline, with
fields in projection order. The adapter bounds row and stream sizes and
preserves the existing rejection of an empty batch.
[python-oracledb 3.4.2 SQL execution and fetch types](https://github.com/oracle/python-oracledb/blob/v3.4.2/doc/src/user_guide/sql_execution.rst)

## Deadline, recovery and security

One disposable spawned Oracle process owns the Thin SDK session and cursor.
Its environment is cleared before loading the driver. Connection uses
explicit TCPS parameters and certificate and hostname matching. No DSN,
wallet alias or authentication is derived from source JSON. Operator
approved destination configuration defines this adapter's application
allowlist. Any listener redirection, DNS and egress constraints require
separate site validation and enforcement. The account needs only read access
to the approved object and, where approved, table-specific Flashback
privileges.

A single monotonic acquisition budget includes connection, execution,
bounded fetch, row encoding, transfer and final staged evidence. SDK
connection and call timeouts use remaining time. A bounded socket stream
checks parent cancellation and ownership while waiting, including while a
frame is partial. The parent can kill and reap a blocked SDK process.
Process start, OS scheduling, reaping and native storage operations can add
overhead. The adapter checks approval and deadline before returning staging
evidence. Remote statement termination requires separate database evidence
when the local process is killed.

Cursor and connection are closed by the child on normal completion or
handled SDK failure. The parent discards a completed stage on a late error
and preserves the earlier error across cleanup failures. The existing
workflow owns retries and final publication. Confirmed revision unavailability
maps to `SOURCE_CHANGED`, known timeout/network errors to existing deadline
or acquisition failure, and authorization, schema and unknown driver
rejections fail closed. Only fixed error categories cross the process
boundary. [Oracle adapter and client](../src/infrastructure/ingestion/adapters/oracle/)

## Isolated verification

Use the repository's prepared development/test dependencies in an isolated
Python 3.12 environment. Install the optional SDK into that environment
only. The frozen dependency and deployment declarations are unaffected.

```sh
python -m pip install 'oracledb==3.4.2'
python -m pytest tests/ml/ingestion/oracle -q -rs
python -m pytest tests/ml/ingestion -q -rs
python scripts/check_boundaries.py
```

The controlled suite uses synthetic SDK metadata and rows, real spawned
processes, and real SQLite ingestion state and Raw Snapshot publication.
It also exercises the installed Thin SDK against an admitted loopback
connection refusal. These results do not establish live Oracle extraction.

The separate live test uses an operator-approved `DIE_ORACLE_LIVE_CONFIG`
containing a private one-line JSON file with `connection` and `template`
objects matching the constructor keywords, `expected_records` greater than
16 and `expected_content_digest` for the exact expected JSONL. Column objects
contain `name`, `field` and `kind`. An optional `predicates` array contains
objects with `column`, `operation` and `value`. Omit it or use an empty array
for an unfiltered template. Use an authorized Oracle 19c-or-newer
endpoint, approved read-only credentials, a synthetic table with a unique
order, the applicable CA, and an explicitly approved SCN or current-state
policy. Keep fixture paths and contents outside Git. The test is skipped
when this fixture is absent.
[Live test](../tests/ml/ingestion/oracle/test_oracle_live.py)

## Deferred integration

Controlled acquisition and exact-template approval can be reviewed while
live Oracle and pinned SCN qualification are pending. Later work owns Catalog
Discovery, packaged dependencies, Init Wizard support, Compose and Kubernetes
enrollment, and enterprise site qualification.
