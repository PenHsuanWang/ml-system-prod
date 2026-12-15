# IDE_PR03_ORACLE_DISCOVERY_DELIVERY_REPORT

## A. Executive summary

**IDE_PR03_READY_FOR_REVIEW**

Oracle Catalog now verifies exact owner/table identities and searches
literal table-name prefixes within one granted owner. The latest fetched
`master` was `bec98f005cfeb2148229ff43a2936e28b84ac1ae`, the PR #95 merge.
The executable candidate is `5cea53118520c7a3697e1cf92153dc21421daeb8`.

PR #95's merge records independent review PASS, five successful workflows,
12 successful jobs, four conditional skips and no failed jobs. Its Backend
Stack accepted 2,514 tests with zero failures, errors or skips including EBM
runtime evidence. Kubernetes governed acceptance passed. Backend Run
`49380678992`, Job `151985212566` and Artifact `16805734030` belong to PR #95.
The record confirms both historical recovery probes and all eight runtime
isolation cases passed. **IDE_PR01_FIX02_CI_CLOSED** remains in effect.
[PR #95](https://github.com/PenHsuanWang/ml-system-prod/pull/95) · [Prior Backend Stack](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49380678992/job/151985212566)

This candidate still requires its own Backend Stack gate. Local build
storage blocked that gate. **SITE_QUALIFICATION_PENDING** remains in effect
for live provider and deployment evidence.

## B. Baseline and architecture

Management's Native Catalog router uses `OracleDiscovery`,
`NativePolicy[OracleScope]`, `OracleMetadataProvider`, the shared
`NativeRuntime`, and the pinned Oracle Thin driver. The existing dictionary
operations use fixed `ALL_TABLES` and `ALL_TAB_COLUMNS` projections.

The four production changes extend the Oracle query in `domain/catalog/native.py`,
centralize existing Oracle dispatch and grant revalidation in
`application/catalog/native.py`, add dictionary query projections in
`infrastructure/catalog/oracle_metadata.py`, and add strict routes in
`api/catalog/native.py`. Existing protocol signatures and policy envelopes
are reused. The API's Oracle search DTO specializes the existing bounded
search response's limit description to retain Oracle's default of 25.
There are no new architecture boundaries or deployment components.

The changes preserve the existing Oracle owner/table/column browse contract,
including column allowlists, native types and conservative handling of
timezone-bearing timestamps. Databricks, S3, production NativeRuntime, the
historical FIX02 tests, acquisition, ML lifecycle, database migrations,
deployment and CI configuration match the selected master in their protected
paths.

## C. Domain and HTTP contract

`OracleQuery` appends an optional `prefix` argument. Existing positional
arguments keep their meaning. `table_lookup` requires owner and table,
`limit=1` and `offset=0`. `table_search` requires owner and prefix, with no
table field. Both use the existing uppercase ASCII identifier grammar
`[A-Z][A-Z0-9_]{0,127}`, with no case normalization.

**Exact lookup** · `verify_oracle_catalog_table`

```http
GET /api/v1/catalog/native/oracle/shared/table?owner=LAB&table=MEASURE_TRACE
```

```json
{
  "status": "found",
  "owner": "LAB",
  "table": "MEASURE_TRACE",
  "item": {"name":"MEASURE_TRACE","table_type":null,"data_format":null,"native_type":null,"nullable":null,"ingestion_type":null,"supported":null},
  "version_discovery": "unavailable"
}
```

A complete query with no visible match returns HTTP 200 with
`status=not_visible` and `item=null`. An unexpected table or multiple rows
returns HTTP 200 with `status=inconclusive` and `item=null`. Both retain
the requested owner/table and unavailable version discovery. A malformed
provider row or contradictory parent can return sanitized HTTP 503.
`not_visible` describes visibility for the enrolled discovery identity.

**Scoped prefix search** · `search_oracle_catalog_tables`

```http
GET /api/v1/catalog/native/oracle/shared/tables/search?owner=LAB&prefix=MEASURE_&limit=1&offset=0
```

```json
{
  "items": [{"name":"MEASURE_TEMP","table_type":null,"data_format":null,"native_type":null,"nullable":null,"ingestion_type":null,"supported":null}],
  "limit": 1,
  "next_offset": 1,
  "has_more": true,
  "version_discovery": "unavailable"
}
```

Default limit is 25, maximum 100, offset bounds 0–1,000,000. A filtered
empty page can keep `has_more=true` and a valid continuation. At the offset
ceiling `has_more=true` and `next_offset=null` indicate more raw results
with no supported continuation. `has_more=false` and `next_offset=null`
complete the search window. Unknown query parameters are rejected.

| Condition | Existing HTTP behavior |
|---|---|
| Missing authentication | 401 |
| Missing Catalog scope, wrong tenant/actor/connection, unauthorized target or changed policy | 403 `FORBIDDEN` |
| Oracle disabled | 404 through the existing provider dependency when the router is mounted |
| Invalid query | 422 `SCHEMA_MISMATCH` |
| Shared slots occupied | 429 `CAPACITY_EXCEEDED` |
| Failed metadata operation | 503 `CATALOG_UNAVAILABLE` |
| Deadline exceeded | 504 `CATALOG_TIMEOUT` |

The real factory mounts the shared native router with any configured Catalog
provider, including Databricks-only. For those mounted profiles Oracle routes
remain discoverable in OpenAPI and require enabled Oracle at execution.
The all-off profile omits the router.

## D. SQL and security evidence

Both operations project only `OWNER, TABLE_NAME` from `ALL_TABLES`.
The exact statement below shows one authorized scope.

```sql
SELECT DISTINCT OWNER, TABLE_NAME
FROM ALL_TABLES
WHERE OWNER = :selected_owner
  AND TABLE_NAME = :selected_table
  AND (OWNER = :owner_0 AND TABLE_NAME = :table_0)
ORDER BY OWNER, TABLE_NAME
OFFSET :skip ROWS FETCH NEXT :take ROWS ONLY
```

For lookup the synthetic binds are `LAB`, `MEASURE_TRACE`,
`LAB`, `MEASURE_TRACE`, `skip=0`, and `take=2`. Search uses
`INSTR(TABLE_NAME, :prefix) = 1` in place of the exact table predicate,
with `prefix=MEASURE_` and `take=limit+1`. Explicit owner/table grants
are joined as a bound union within the selected owner.

The Oracle acquisition documentation identifies 19c as the intended
compatibility floor. This uses Oracle's standard `INSTR` substring
position predicate and the existing row-limiting syntax. The server's
character comparison follows Oracle's collation rules. The application
uses exact case-sensitive Python comparison and table membership for
returned evidence. A direct Oracle documentation fetch returned HTTP 403
in this environment. Neither the local SQL emulation nor the controlled
SDK cases establish the enrolled database's version or collation behavior.
[Existing Oracle floor](docs/oracle-ingestion-adapter.md) · [Oracle 19c INSTR](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/INSTR.html)

The test harness executes the fixed statement with synthetic rows using a
local literal `INSTR` equivalent and translates pagination for SQLite.
`MEASURE_TRACE` and `MEASURE_TEMP` match, while `MEASUREX` and ungranted
siblings are excluded. The pinned driver tests independently assert the
dictionary SQL, bound values, two-row lookup and bounded fetch. Invalid
row shapes, wrong owners and unsupported identifiers are rejected.
Application tests cover hidden siblings, identity changes and malformed
policy before dispatch, and show revocation withholds in-flight evidence.

The eight real factory profiles use controlled provider edges with
acquisition disabled, fail if acquisition composition is called, and
observe zero SQL persistence during the discovery requests. SQL reads
only the dictionary. There are no application-table reads, SCN lookups,
Source Definitions or ML writes in the new operations.
[Tests](tests/ml/catalog/test_oracle_table_verification.py) · [Profile matrix](tests/ml/catalog/test_discovery_foundation.py)

## E. Runtime qualification

The 30 s envelope, two shared Oracle/S3 slots, 256 KiB response bound,
spawn, cleanup retry, fail-closed reservation and sanitized diagnostics
are byte-identical to master. SDK regressions exercise Thin mode,
TCPS ConnectParams, server DN matching, required certificates, connect
and call budgets, zero retries, bounded cursor fetch and resource closure.
The actual pinned driver rejects an untrusted local TLS listener. Discovery
identity isolation remains covered by the existing enrollment tests.

Both new HTTP routes were exercised with a real spawned Oracle child and
a concurrent real spawned S3 child, using controlled fetch edges.
With both slots occupied a third read returned 429 while Management
platform info remained responsive. Injecting ASGI HTTP disconnect stopped
the Oracle worker. Observed child count fell from two to one before a
fresh Oracle operation reused the slot. The S3 operation completed after
its own release, and the child count returned to baseline. Neither
local termination nor controlled metadata is evidence of remote Oracle
query termination.

The local Docker preflight found Docker 29.9.2 with `vfs`, Compose 2.40.3,
no candidate acceptance image, and 236 MiB available on the workspace
filesystem. The 16 GiB documented container qualification preflight could
not be met. The existing workflow, acceptance Compose, preparation script
and `verify_ml_acceptance.py --require-stack` were inspected. The candidate
container build and full Backend Stack were **BLOCKED** locally and the
zero-failure, zero-skipped GitHub gate is pending. No workflow was dispatched.
[Container procedure](docs/deployment/multi-source-integrated-qualification.md#host-and-storage-preflight) · [Workflow](.github/workflows/ml-ci.yml)

## F. Regression ledger

Except for the explicitly named baseline imports, these checks used
`5cea53118520c7a3697e1cf92153dc21421daeb8`. Host Python 3.12.14 used
hash-locked Oracle SDK 3.4.2, boto3 1.42.42 and botocore 1.42.42.
Private RAM from the earlier environment was unavailable. Local service
fixtures were rebuilt from signed Debian packages with PostgreSQL 17.12,
RabbitMQ 4.0.5 and Redis 8.0.2. These AMQP/cache versions differ from PR #95's
container images. The PostgreSQL profile set `ML_TEST_DATABASE_URL`, the
disposable Identity role test URLs and `ML_REQUIRE_SERVING_RECOVERY=1`.
Both SQL profiles supplied disposable `ML_TEST_AMQP_URL` and `ML_TEST_REDIS_URL`.
Frontend used the existing npm lockfile, Node 24.22.3, npm 11.19.1, and
Chromium 156.0.8078.79.

| Command or profile | Exit | Passed | Failed | Skipped | Seconds |
|---|---:|---:|---:|---:|---:|
| `python -m pytest tests/ml/catalog/test_oracle_table_verification.py -q -rs` | 0 | 43 | 0 | 0 | 6.23 |
| `python -m pytest tests/ml/catalog/test_native_discovery.py tests/ml/catalog/test_native_discovery_sdk.py tests/ml/catalog/test_native_runtime_isolation.py -q -rs` | 0 | 41 | 0 | 2 | 8.23 |
| `python -m pytest tests/ml/catalog -q -rs` | 0 | 238 | 0 | 2 | 32.59 |
| `python -m pytest tests/test_boundaries.py -q` | 0 | 162 | 0 | 0 | 0.54 |
| `python -m pytest tests/ml/catalog/test_databricks_table_verification.py tests/ml/catalog/test_databricks_metadata.py tests/ml/catalog/test_catalog_authorization.py tests/ml/catalog/test_catalog_api.py -q -rs` | 0 | 110 | 0 | 0 | 8.61 |
| `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py -q` | 0 | 35 | 0 | 0 | 5.54 |
| `python -m pytest tests/ml/ingestion/test_multi_source_approval.py tests/ml/ingestion/test_source_management.py tests/ml/integration/test_multi_source_operations.py tests/ml/integration/test_multi_source_lifecycle.py -q` | 0 | 90 | 0 | 0 | 16.41 |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, SQLite | 0 | 2,580 | 0 | 39 | 274.26 |
| Same full command, PostgreSQL | 0 | 2,597 | 0 | 22 | 338.13 |
| `npm --prefix frontend run verify:codegen` and `npm --prefix frontend run typecheck` | 0 each | Gate | 0 | 0 | 1.78 / 6.64 |
| `npm --prefix frontend test` with Chromium styles and Python schema checks enforced | 0 | 416 | 0 | 0 | 15.49 |
| `npm --prefix frontend run build` | 0 | Gate | 0 | 0 | 7.24 |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e`, default fixture | 0 | 7 | 0 | 0 | 9.6 |
| Same profile with `DIE_BROWSER_DISCOVERY_ONLY=oracle`, `-- --grep 'actual discovery-only fixture: oracle'` | 0 | 1 | 0 | 0 | 1.5 |
| Same with `DIE_BROWSER_DISCOVERY_ONLY=s3`, `-- --grep 'actual discovery-only fixture: s3'` | 0 | 1 | 0 | 0 | 1.3 |
| `python scripts/check_ingestion.py`, `python scripts/check_boundaries.py`, and `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | 0 each | Gates | 0 | 0 | Ruff, strict scoped mypy, boundaries, Pyflakes |
| `python scripts/check_docs.py`, `python scripts/update_manifest.py --check` and `git diff --check` | 0 each | Gates | 0 | 0 | Final documentation and manifest |

The two Catalog skips are the unprovisioned live Oracle and S3 discovery
cases. The full profiles skipped two native live-discovery cases, three live
acquisition cases, 15 MLflow and tracking cases, one disposable Backend
Stack case and one disposable Management/Gateway HTTP case. SQLite also
skipped 15 PostgreSQL-specific and two SQL Identity TCP recovery cases.
Skip reasons match the previous candidate. All owned browser and local service listeners
were cleaned up. A preliminary SDK check without dependencies skipped
optional packages. The ledger uses the rerun with pinned SDKs installed.

The runtime HTTP exporter and frontend codegen ran against both Management
and Prediction. Baseline comparison independently exported PR #95's
`bec98f0` using the same factory profiles. The Databricks-enabled profile
preserved 78 paths and 118 schemas. The actual Oracle-only, acquisition-off
profile preserved 57 paths and 95 schemas. The only additions were the
two Oracle GETs and their DTOs. The Prediction export was byte-identical
in both comparisons. Both candidate bundles passed codegen and TypeScript. The full frontend
checks were repeated on this executable candidate to measure wall-clock
durations in the ledger.
The local bundles have unverified deployment provenance by design. Their
generated files are ignored under the repository's generated-contract policy.
[API workflow](docs/frontend/integration-contract.md#7-openapi-export-type-generation-and-clean-checkout-build-order)

| Qualification layer | Status | Evidence |
|---|---|---|
| Host and controlled SDK/runtime | PASS | API, scope, SQL binds, driver, real processes, disconnect and recovery |
| Disposable SQLite and PostgreSQL | PASS | Full local contracts, separate from the container gate |
| Synthetic Chromium | PASS | Default, Oracle-only and S3-only built-asset profiles |
| Actual Backend Stack | BLOCKED | Same acceptance contract retained; local storage insufficient |
| Live Oracle | NOT_RUN | Approved independent discovery fixture not enrolled |
| Actual Kubernetes | NOT_RUN | No approved namespace or context enrolled |

## G. Acceptance matrix

| ID | Status | Evidence |
|---|---|---|
| AC01 | PASS | Fetched master `bec98f0` includes PR #95 |
| AC02 | PASS | PR #95 merge records FIX02 CI closure; tests preserved |
| AC03 | PASS | Existing Management, dictionary adapter and native runtime reused |
| AC04 | PASS | Production changes limited to Oracle discovery |
| AC05 | PASS | Prefix appended positionally, legacy constructors and browse tests pass |
| AC06 | PASS | Exact Oracle GET exported and exercised |
| AC07 | PASS | Exact LAB/MEASURE_TRACE with grant returns `found` |
| AC08 | PASS | Complete empty authorized response returns `not_visible` |
| AC09 | PASS | Unexpected table and duplicate/conflicting rows are inconclusive; malformed rows rejected |
| AC10 | PASS | Sibling target rejected with zero provider calls |
| AC11 | PASS | SDK fixture rejects wrong and case-mismatched parent owners |
| AC12 | PASS | Fixed dictionary projection, native bound values, two-row exact lookup |
| AC13 | PASS | Scoped Oracle search GET exported and exercised |
| AC14 | PASS | Owner predicate bound and other-owner grant rejected |
| AC15 | PASS | Exact table grant union in SQL and membership checked again in application |
| AC16 | PASS | Bound `INSTR` predicate and exact Python prefix |
| AC17 | PASS | Controlled SQL and HTTP cases exclude `MEASUREX` for `MEASURE_` |
| AC18 | PASS | Strict query rejects malformed and unknown fields |
| AC19 | PASS | Invalid query input returns 422 before provider invocation |
| AC20 | PASS | Bounds verified; `limit+1` and accepted continuation |
| AC21 | PASS | Empty filtered page retains valid continuation |
| AC22 | PASS | Search at ceiling shows more raw evidence and null continuation |
| AC23 | PASS | Both new routes exercised as Catalog-only reader |
| AC24 | PASS | Tenant, actor, permission and connection rejection before fetch |
| AC25 | PASS | Both routes withhold data after in-flight revocation |
| AC26 | PASS | Existing native column, policy and timezone regressions |
| AC27 | PASS | Existing Thin, TCPS, certificate and separate credential tests |
| AC28 | PASS | Production runtime unchanged, native budget/oversize tests pass |
| AC29 | PASS | Observed disconnect at both new routes, local children stopped |
| AC30 | PASS | Concurrent S3, rejection at capacity, verified slot reuse and cleanup |
| AC31 | PASS | Standard HTTP errors and sanitized runtime regression |
| AC32 | PASS | Existing Oracle paths/response schemas identical in runtime export |
| AC33 | PASS | Databricks contract equality and suite pass |
| AC34 | PASS | S3 controlled TLS, API and browser coverage |
| AC35 | PASS | Eight factory profiles, active and disabled routes verified |
| AC36 | PASS | Acquisition-disabled matrix observed zero persistence and excluded ingestion routes |
| AC37 | PASS | Both real runtime profile comparisons, codegen and typecheck |
| AC38 | PASS | Lifecycle, policy, schema, runtime, deployment and CI paths protected |
| AC39 | PASS | Catalog, local SQL profiles and eight historical runtime cases |
| AC40 | PASS | TypeScript, 416 frontend tests, build and nine Chromium tests |
| AC41 | BLOCKED | Docker storage preflight; candidate Backend Stack pending hosted CI |
| AC42 | PASS | Revision, report, tests and outstanding site obligations recorded |

## H. Remaining site qualification

Use the existing authorized site procedures in IDE-PR06 for actual Oracle
dictionary SQL execution and collation verification, native Oracle identity
and TCPS chain, Databricks-only browser coverage, proxy, provider-enabled
Compose, Kubernetes and live Databricks/S3/MinIO. Prior controlled evidence
and the PR #95 governed acceptance remain tied to their own candidates.
[Site checklist](docs/deployment/independent-data-exploration-qualification.md#ide-pr06-qualification-to-carry-forward)

## I. Git delivery

| Reference | Value |
|---|---|
| Master | `bec98f005cfeb2148229ff43a2936e28b84ac1ae` |
| Implementation and executable candidate | `5cea53118520c7a3697e1cf92153dc21421daeb8` |
| Final delivery HEAD | Commit containing this report. Verify with `git ls-remote origin refs/heads/feature/ide-oracle-discovery`. |
| Working tree | Clean at delivery |

The candidate changes four Oracle Catalog source modules,
`test_discovery_foundation.py`, `test_native_discovery_sdk.py`,
`test_oracle_table_verification.py`, `test_openapi_export.py` and the manifest.
The final commit changes this report, the Catalog guide, the IDE blueprint,
the qualification guide and their manifest entries. The executable candidate
and delivery have identical executable files and settings. [Review branch](https://github.com/PenHsuanWang/ml-system-prod/tree/feature/ide-oracle-discovery)
