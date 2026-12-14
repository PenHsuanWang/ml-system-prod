# IDE_PR02_DATABRICKS_DISCOVERY_DELIVERY_REPORT

## A. Executive summary

**IDE_PR02_READY_FOR_REVIEW**

The Databricks Catalog now supports exact table verification and authorized
literal-prefix search. Both use the existing metadata provider and independent
Catalog identity. PR #94 was merged at
`f988414647ee757ca0cc9043e3207115db315a13` with the owner's explicit exception for two
failing Backend Stack tests. That merge was the latest fetched master at the
start of this work. FIX02 is a separate test-only change before the feature.

The executable candidate is `de1198f13dd10e0329f661032a60aea37427a3e4`.
**IDE_PR01_FIX02_LOCAL_PASS_CI_PENDING** remains in effect until its complete
Backend Stack gate passes. **SITE_QUALIFICATION_PENDING** remains in effect
for live provider and deployment qualification.

## B. Inherited CI debt

The PR #94 historical Backend Stack summary recorded 2,472 executed, 2,470
passed, two failed, zero skips and zero errors. The EBM live E2E passed.
The historical artifact ID is `16794130604`. The two failed cases were
`test_native_cleanup_after_join_failure[retry-confirms-exit]` and
`test_native_timeout_releases_slot_after_confirmed_exit`. The reported
`DiscoveryTimeout` occurred inside the successful probe's IPC read, after
the probe acquired the existing semaphore. [PR #94](https://github.com/PenHsuanWang/ml-system-prod/pull/94) · [Run 49351755610, job 151881135137](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49351755610/job/151881135137)

A disposable copy of the test injected 650 ms into the success callback,
keeping the real spawn and IPC. On the original 500 ms budget the same two
cases failed with `DiscoveryTimeout` after acquiring capacity. On the
corrected code, both passed. This reproduces sensitivity to a delayed
successful probe. It does not measure the hosted runner's startup latency
or establish its exact timing.

Commit `5fd65002bcabd0834658883466a27edf9f6beca8` keeps the intentional 500 ms
timeout and physical-cleanup assertions. The successful probe uses an 8 s
budget on the same runtime and semaphore. The exact retry count, persistent
failure, `CapacityExceeded` and diagnostic assertions remain. The production
NativeRuntime matches the master version byte for byte.
[Regression](tests/ml/catalog/test_native_runtime_isolation.py)

Host command for all repetitions:

```sh
python -m pytest tests/ml/catalog/test_native_runtime_isolation.py -q -rs
```

| Run | Exit | Passed | Failed | Skipped | Seconds |
|---:|---:|---:|---:|---:|---:|
| 1 | 0 | 8 | 0 | 0 | 3.07 |
| 2 | 0 | 8 | 0 | 0 | 3.14 |
| 3 | 0 | 8 | 0 | 0 | 3.29 |
| 4 | 0 | 8 | 0 | 0 | 3.23 |
| 5 | 0 | 8 | 0 | 0 | 3.21 |
| 6 | 0 | 8 | 0 | 0 | 3.27 |
| 7 | 0 | 8 | 0 | 0 | 3.10 |
| 8 | 0 | 8 | 0 | 0 | 3.15 |
| 9 | 0 | 8 | 0 | 0 | 3.23 |
| 10 | 0 | 8 | 0 | 0 | 3.14 |

These runs used the FIX02 source worktree, whose two-line test change was
committed as `5fd6500`. The temporary injected probe used
`python -m pytest <private-test-copy> -q -k 'retry-confirms-exit or timeout_releases_slot'`.
Exit 1 before correction produced two failures and six deselections in 2.24 s.
Exit 0 afterward produced two passes and six deselections in 2.68 s.

Backend acceptance composition was inspected, including its acceptance build,
dependency setup and `verify_ml_acceptance.py --require-stack` zero-skipped
gate. Docker 29.9.2 with the `vfs` driver and Compose 2.40.3 were available,
but no matching acceptance image was present and the filesystem had 245 MiB
available. The current container qualification guide requires a 16 GiB
storage preflight. The image build, in-container focused probe and full
Backend Stack were **BLOCKED** locally. The post-authorization GitHub
Backend Stack gate is still mandatory.
[Workflow](.github/workflows/ml-ci.yml) · [Host capacity procedure](docs/deployment/multi-source-integrated-qualification.md#host-and-storage-preflight)

## C. Architecture and code changes

The call path is Management HTTP → CatalogService → DiscoveryPolicy →
MetadataProvider → the existing bounded Databricks worker →
`system.information_schema.tables`. The same policy envelopes, scopes,
credentials, interface methods and provider defaults are reused. The
90 s outer budget, SQL budget up to 80 s, two default workers and 256 KiB
response bound are unchanged. The production feature stays inside the
Databricks Catalog slice, with no schema, deployment, Oracle, S3 or
acquisition source changes.

`MetadataQuery` adds a three-segment `table_lookup` and a two-segment
`table_search` with a non-empty literal prefix. Exact lookup allows one
returned item and reads up to two rows to detect ambiguity. Search reads
`limit+1` and orders by name, table type and data format. Newly selected
parent identifiers are checked against the requested catalog and schema.
The service checks the exact name for lookup and the literal prefix plus
grant scope for search. Invalid or ambiguous lookup evidence yields an
inconclusive result or the existing sanitized error.

Sanitized exact SQL with a single granted table:

```sql
SELECT DISTINCT table_name, table_type, data_source_format, table_catalog, table_schema
FROM system.information_schema.tables
WHERE table_catalog = :path_0 AND table_schema = :path_1 AND table_name = :path_2
  AND (table_catalog = :scope_0_0 AND table_schema = :scope_0_1 AND table_name = :scope_0_2)
ORDER BY table_name LIMIT :page_size OFFSET :page_offset
```

Example binds are `fixture`, `sensor`, and `event_trace` for both paths,
and `2` / `0` for page size and offset. Search uses
`startswith(table_name, :prefix)` in place of the exact table predicate,
with `prefix=event_`, and orders by all three table metadata fields. Grant
predicates are generated from fixed metadata columns and bound scope values.

A local check of Databricks SQL Connector 4.2.6 confirmed that it kept the
statement and seven native binds separate for each sample operation. The
controlled SQL test used a declared literal-prefix function on fixture rows
to test the emitted predicate, bindings, scope intersection and row bounds.
The official Databricks function reference was unreachable from this host
(HTTP 403). The upstream Spark expression also defines literal starts-with
matching. The Databricks Warehouse execution remains **NOT_RUN**.
[Databricks SQL function reference](https://docs.databricks.com/aws/en/sql/language-manual/functions/startswith) · [Upstream Spark expression](https://github.com/apache/spark/blob/master/sql/catalyst/src/main/scala/org/apache/spark/sql/catalyst/expressions/stringExpressions.scala)

## D. API contract

These Management examples assume an authenticated Catalog reader and the
matching synthetic grant. The two GETs mount only with Databricks Catalog
enabled. `verify_catalog_table` and `search_catalog_tables` are the new
operation IDs. Version discovery remains unavailable.

**Found**, HTTP 200

```http
GET /api/v1/catalog/shared/table?catalog=fixture&schema=sensor&table=event_trace
```

```json
{
  "status": "found", "catalog": "fixture", "schema": "sensor", "table": "event_trace",
  "item": {
    "name": "event_trace", "table_type": "MANAGED", "data_format": "DELTA",
    "native_type": null, "nullable": null, "ingestion_type": null, "supported": null
  },
  "version_discovery": "unavailable"
}
```

**Not visible**, HTTP 200 for a complete authorized query with no visible
table. This result is scoped to the enrolled discovery identity.

```http
GET /api/v1/catalog/shared/table?catalog=fixture&schema=sensor&table=event_missing
```

```json
{"status":"not_visible","catalog":"fixture","schema":"sensor","table":"event_missing","item":null,"version_discovery":"unavailable"}
```

**Inconclusive**, HTTP 200 for ambiguous or nonmatching evidence

```http
GET /api/v1/catalog/shared/table?catalog=fixture&schema=sensor&table=event_trace
```

```json
{"status":"inconclusive","catalog":"fixture","schema":"sensor","table":"event_trace","item":null,"version_discovery":"unavailable"}
```

**Scoped search**, HTTP 200

```http
GET /api/v1/catalog/shared/tables/search?catalog=fixture&schema=sensor&prefix=event_
```

```json
{
  "items": [
    {"name":"event_trace","table_type":"MANAGED","data_format":"DELTA","native_type":null,"nullable":null,"ingestion_type":null,"supported":null}
  ],
  "limit": 50, "next_offset": null, "has_more": false, "version_discovery": "unavailable"
}
```

**Paginated search**, HTTP 200. Here the first raw row was suppressed by
defensive filtering and the extra raw row preserves progress.

```http
GET /api/v1/catalog/shared/tables/search?catalog=fixture&schema=sensor&prefix=event_&limit=1&offset=0
```

```json
{"items":[],"limit":1,"next_offset":1,"has_more":true,"version_discovery":"unavailable"}
```

Continue with the same catalog, schema and prefix at `offset=1`.
`has_more=true` and `next_offset=null` indicate incomplete search at the
offset ceiling. A page with `has_more=false` completed that search window.

**Forbidden**, HTTP 403 for a target outside the caller's grants

```http
GET /api/v1/catalog/shared/table?catalog=fixture&schema=sensor&table=restricted
```

```json
{"code":"FORBIDDEN","message":"Discovery access is not authorized","request_id":"fixture-request","retryable":false}
```

**Timeout**, HTTP 504 if the bounded metadata operation exceeds its deadline

```http
GET /api/v1/catalog/shared/tables/search?catalog=fixture&schema=sensor&prefix=event_
```

```json
{"code":"CATALOG_TIMEOUT","message":"Metadata request exceeded its deadline","request_id":"fixture-request","retryable":true}
```

**Unavailable**, HTTP 503 if the provider operation fails

```http
GET /api/v1/catalog/shared/table?catalog=fixture&schema=sensor&table=event_trace
```

```json
{"code":"CATALOG_UNAVAILABLE","message":"Metadata request failed","request_id":"fixture-request","retryable":false}
```

## E. Security evidence

The exact path is authorized before dispatch. Ancestor grants apply to their
descendants. A table grant remains constrained to its own table, including
during a search. Overlapping grants use the existing union of scopes in SQL
and during service-side filtering. Tests reject unauthenticated, cross-tenant,
wrong-actor, wrong-connection, wrong-parent, invalid-policy and out-of-scope
requests before the provider is called. A policy change from a schema grant
to a table grant during a call returns 403 and withholds the metadata, even
when the returned table would match the new grant.

Scope and case tests cover `event_` versus `eventX` and `EVENT_trace`,
conflicting exact records, invalid parent identity, an empty filtered
page with a continuation, and the offset ceiling. Malformed inputs never
become SQL fragments. The controlled workers retain the existing sanitization,
IPC cleanup, credential and runtime limit assertions.
[HTTP tests](tests/ml/catalog/test_databricks_table_verification.py) · [SQL tests](tests/ml/catalog/test_databricks_metadata.py) · [Profile matrix](tests/ml/catalog/test_discovery_foundation.py)

## F. Regression evidence

Unless otherwise stated, the local runs used executable candidate
`de1198f13dd10e0329f661032a60aea37427a3e4` with Python 3.12.14, locked provider
SDKs, Node 24.22.3, npm 11.19.1 and Chromium 156.0.8078.79. SQLite and
PostgreSQL contracts used disposable local RabbitMQ 4.4.1 and Redis 7.4.12.
PostgreSQL used 17.12 with disposable Identity role test URLs and
`ML_REQUIRE_SERVING_RECOVERY=1`. The frontend used the unchanged dependency
lock and reproduced API artifacts from the exported runtime schema.

| Local command or evidence | Exit | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| FIX02 focused suite, 10 repeats | 0 each | 8 each | 0 | 0 |
| `python -m pytest tests/ml/catalog/test_databricks_metadata.py tests/ml/catalog/test_catalog_authorization.py tests/ml/catalog/test_catalog_api.py -q -rs` | 0 | 75 | 0 | 0 |
| `python -m pytest tests/ml/catalog -q -rs` | 0 | 189 | 0 | 2 |
| `python -m pytest tests/test_boundaries.py -q` | 0 | 162 | 0 | 0 |
| `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py -q` | 0 | 35 | 0 | 0 |
| `python -m pytest tests/ml/ingestion/test_multi_source_approval.py tests/ml/ingestion/test_source_management.py tests/ml/integration/test_multi_source_operations.py tests/ml/integration/test_multi_source_lifecycle.py -q` | 0 | 90 | 0 | 0 |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, SQLite | 0 | 2,531 | 0 | 39 |
| Same full command, PostgreSQL | 0 | 2,548 | 0 | 22 |
| `npm --prefix frontend run verify:codegen` | 0 | Pass | 0 | 0 |
| `npm --prefix frontend run typecheck` | 0 | Pass | 0 | 0 |
| `python scripts/export_openapi.py --management-url <fixture>/mgmt --prediction-url <fixture>/gateway --output-dir <private-bundle> --profile local-oracle-only`, then codegen and typecheck with that bundle | 0 each | Pass | 0 | 0 |
| `npm --prefix frontend test`, Chromium computed styles and Python schema cross-check required | 0 | 416 | 0 | 0 |
| `npm --prefix frontend run build` | 0 | Pass | 0 | 0 |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` | 0 | 7 | 0 | 0 |
| Same Playwright profile with `DIE_BROWSER_DISCOVERY_ONLY=oracle` and `-- --grep 'actual discovery-only fixture: oracle'` | 0 | 1 | 0 | 0 |
| Same with `DIE_BROWSER_DISCOVERY_ONLY=s3` and `-- --grep 'actual discovery-only fixture: s3'` | 0 | 1 | 0 | 0 |
| `python scripts/check_ingestion.py`, `python scripts/check_boundaries.py` and `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | 0 | Ruff, strict scoped mypy, architecture and Pyflakes | 0 | 0 |
| `python scripts/check_docs.py`, `python scripts/update_manifest.py --check`, `git diff --check` | 0 | Pass | 0 | 0 |

The Catalog skips are opt-in live Oracle and S3 discovery without enrolled
fixtures. Full-suite skip accounting appears below. Browser cases used built
assets, actual fixture routes and controlled provider edges. Disposable
services were shut down and their ports verified released.

The existing live TCP exporter test populated the OpenAPI bundle from the
actual Management and Gateway factories. `scripts/export_openapi.py
--verify-only --output-dir <private-bundle>` exited 0. The local bundle's
provenance is intentionally `UNVERIFIED`. Comparison with the prior same
profile export from the IDE-PR01-FIX Python candidate (`2d468707`) confirmed all 76 previous Management routes and 116 schemas
were identical, plus an unchanged Prediction document. Codegen produced
both new operation types. A separate actual Oracle-only HTTP export omitted the two new routes and passed deterministic codegen and typecheck. The generated modules and bundle are gitignored
by repository policy. The backend contract is reproducible through export
and codegen. No frontend consumer changes are needed in this package.
[Contract workflow](docs/frontend/integration-contract.md#7-openapi-export-type-generation-and-clean-checkout-build-order)

Both full profiles skipped two native-live discovery cases, three live
acquisition cases, 15 MLflow and tracking cases, one disposable Backend
Stack case and one disposable Management/Gateway HTTP case. SQLite also
skipped 15 PostgreSQL-specific cases and two SQL Identity TCP recovery
cases. The unprovisioned cases and their reasons match the previous
candidate's private JUnit evidence. No new skips were introduced. The
SQLite run took 281.35 s. The PostgreSQL run took 333.14 s.

| Qualification class | Status | Evidence boundary |
|---|---|---|
| Local HTTP, controlled SDK and process runtime | PASS | Catalog, typed HTTP export, worker and connector regressions |
| Local SQLite and PostgreSQL contracts | PASS | Disposable local service profile |
| Synthetic browser | PASS | Three native-discovery fixtures, for nine tests |
| Full Backend Stack and in-container FIX02 | BLOCKED | Insufficient local Docker build storage; mandatory hosted gate remains pending |
| Live Databricks metadata | NOT_RUN | No approved Warehouse fixture enrolled |
| Actual Kubernetes | NOT_RUN | No approved context or namespace enrolled |

## G. Acceptance matrix

| ID | Status | Evidence |
|---|---|---|
| AC01 | PASS | Both named recovery probes passed the focused reruns and delayed success check |
| AC02 | PASS | Same Runtime instance reuses the same semaphore |
| AC03 | PASS | Intentional low timeout and observed physical cleanup preserved |
| AC04 | PASS | Persistent failure still withholds capacity and rejects a replacement |
| AC05 | PASS | Ten results recorded in section B |
| AC06 | PASS | NativeRuntime production file is identical to master |
| AC07 | BLOCKED | Local storage preflight blocked container build; Backend Stack gate pending GitHub CI |
| AC08 | PASS | Exact GET route, HTTP responses and OpenAPI exported |
| AC09 | PASS | Authorized exact identifier and valid table metadata returned |
| AC10 | PASS | Sibling and case-mismatched exact targets return 403 without provider calls |
| AC11 | PASS | Empty complete authorized query returns `not_visible` |
| AC12 | PASS | Wrong identity and conflicting or invalid metadata tests |
| AC13 | PASS | Fixed relation, bound exact path, scope and page values, native parameter encoding |
| AC14 | PASS | Metadata projection only; no row query or Delta history |
| AC15 | PASS | Scoped search GET route, HTTP responses and OpenAPI exported |
| AC16 | PASS | Parent scopes tested through actual application policy and SQL binds |
| AC17 | PASS | Bound literal prefix with independent Python verification |
| AC18 | PASS | Executed controlled SQL and HTTP cases exclude `eventX` for `event_` |
| AC19 | PASS | Limit and offset constraints, `limit+1`, bounded continuation |
| AC20 | PASS | Filtered empty page retains raw continuation |
| AC21 | PASS | Invalid identifiers, unknown queries, wildcard, injection and bounds rejected before fetch |
| AC22 | PASS | Offset ceiling returns `has_more=true` without an invalid continuation |
| AC23 | PASS | Catalog-only identity executes both routes in the factory matrix |
| AC24 | PASS | Tenant, actor, connection and parent rejections precede fetch |
| AC25 | PASS | Table grants constrained by SQL policy and application filter |
| AC26 | PASS | Revocation and relevant grant changes withhold in-flight results |
| AC27 | PASS | Existing configuration and credentials unchanged; controlled connector tests |
| AC28 | PASS | Default budgets, response bounds, capacity and physical cleanup suite |
| AC29 | PASS | Existing HTTP envelopes and sanitized worker failure regressions |
| AC30 | PASS | All prior Databricks browse routes and exported schemas equal |
| AC31 | PASS | Oracle/S3 source unchanged, native tests and browser regressions pass |
| AC32 | PASS | All eight profile combinations verify mounting and 404 behavior |
| AC33 | PASS | Acquisition-disabled factory and SQL instrumentation observe no lifecycle effects |
| AC34 | PASS | HTTP export, old-schema diff, generated types and build verified |
| AC35 | PASS | Frozen lifecycle, CI, deployment and schema diff check clean |
| AC36 | PASS | Catalog, boundaries, Ruff and strict scoped mypy passed |
| AC37 | PASS | Full SQLite and PostgreSQL local regression ledger |
| AC38 | PASS | Codegen, typecheck, 416 tests, build and nine Chromium cases |
| AC39 | PASS | Separate Backend Stack, browser, container and live-site statuses |
| AC40 | PASS | Exact executable candidate verified; report and manifest delivered on the reconciled remote branch |

## H. Remaining qualification

The release owner should run the existing Backend Stack job on this candidate
after PR authorization. Preserve the zero-failure and zero-skipped integration
gate, including the separate EBM runtime case. IDE-PR06 retains Databricks-only
browser qualification, Nginx proxy qualification (earlier Docker bridge
`EADDRNOTAVAIL`), provider-enabled Compose, live Kubernetes and enrolled live
Databricks, Oracle and S3/MinIO. No enterprise service was contacted.
[Site checklist](docs/deployment/independent-data-exploration-qualification.md#ide-pr06-qualification-to-carry-forward)

## I. Git delivery

| Item | Value |
|---|---|
| Master baseline | `f988414647ee757ca0cc9043e3207115db315a13` |
| FIX02 | `5fd65002bcabd0834658883466a27edf9f6beca8` |
| Feature and exact executable candidate | `de1198f13dd10e0329f661032a60aea37427a3e4` |
| Delivery HEAD | Commit containing this report. Obtain its SHA with `git ls-remote origin refs/heads/feature/ide-databricks-discovery`. |
| Working tree | Clean at delivery |

The diff comprises the two-line FIX02 test correction, Databricks Catalog
domain/service/SQL/API changes, Catalog and OpenAPI regressions, release
evidence, operator documentation and the generated source manifest. The
delivery commit changes only documentation and the manifest relative to the
tested executable candidate. [Remote review branch](https://github.com/PenHsuanWang/ml-system-prod/tree/feature/ide-databricks-discovery)
