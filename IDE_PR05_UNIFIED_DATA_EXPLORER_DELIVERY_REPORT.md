# IDE-PR05 Unified Data Explorer Delivery Report

## A. Executive summary

IDE-PR05 integrates Browse, Find, Verify, inspection and copy at
`/studio/catalog` (`studio-catalog`) for Databricks, Oracle and S3-compatible
discovery. The base is `5d74b3c917457253cf9ffe1b87169c8df2e6906d`, the
fetched PR #97 merge. The tested executable candidate is
`d0ca7b79bd16ed6309b2c2f1d14cc627d9e72c2e`. The final documentation
commit is identified in section J.

PR #97's merge receipt records independent review PASS, five successful
workflows, 12 passed jobs, four conditional skips and zero failures. Backend
acceptance passed 2,733 cases with zero failures, errors or skips, including
EBM Live E2E. S3 and Oracle shared cancellation passed 4/4, NativeRuntime
isolation 8/8, and Kubernetes governed lifecycle and pod training passed 12/12
and 7/7 respectively. IDE-PR04 stands at 48/49 and FIX01 at 35/36. AC48 /
FIX-AC35 is closed for PR #97. AC47 / FIX-AC34 remains blocked and carries
forward to IDE-PR06. [PR #97](https://github.com/PenHsuanWang/ml-system-prod/pull/97) ·
[Backend receipt](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/50228312967/job/154918083512) ·
[Kubernetes receipt](https://github.com/PenHsuanWang/ml-system-prod/actions/runs/50228313007/job/154912054561)

**Disposition** `IDE_PR05_READY_FOR_REVIEW`. All controlled engineering and actual Management/Chromium gates passed. The local full container Backend Stack is blocked by Docker storage. `IDE_PR01_FIX02_CI_CLOSED` and `SITE_QUALIFICATION_PENDING` are retained.

## B. Existing and new architecture

| Concern | Baseline | IDE-PR05 |
|---|---|---|
| Provider selection | Always selected Databricks initially. Native Browse fetched provider flags in its own component. A native-only user had to change a disabled default. | The shared workspace reads authoritative provider flags, selects the sole enabled provider or defaults in Databricks, Oracle, S3 order. Configured and authorized describe separate evidence. No provider-wide metadata prefetch. |
| Databricks Browse | `useCatalogExplorer` manages scoped connections, hierarchy, inspector, copy, filtered offsets and sequential refresh. | Same controller, branch components, query admission, copy and retry behavior. A scoped Browse/Find/Verify control opens new observations alongside the existing Browse flow. |
| Native Browse | Oracle owner/table/columns and S3 bucket/prefix/object metadata used scoped `useDiscoveryRead` and current-page state. | Retains the provider hierarchies and read infrastructure, adds an active scope, provider-native Inspector and shared operation controls. |
| Remote Find and Verify | Six deployed API operations lacked frontend integration. | Existing Management client transports typed GETs. A submitted discriminated query owns its protected read, response validation, continuation and optional inspector selection. |
| Acquisition | Independent permission, registration and approved templates. | Approved Sources remains an independently governed navigation handoff. All new Explorer operations are read-only Management metadata GETs. |

`CatalogExplorerPage` owns the shared header and selector. `DiscoveryModes`
separates draft, submitted query and results. `discoveryOperations` validates
provider-specific evidence. `DiscoveryInspector` presents the native
identity and column/object metadata. The shared read hook supplies protected
keys, the existing read budgets, manual retry and AbortSignal. The Backend
production tree, SDKs, policies, runtime cancellation tests and lifecycle
contracts are byte-identical to the base. The only Python source change is
the disposable browser fixture.

## C. Provider UX matrix

| Operation | Databricks | Oracle | S3-compatible |
|---|---|---|---|
| Browse | Connection → Catalog → Schema → Table → Columns, loaded-item filter and lazy reads | Connection → Owner → Table → Columns | Connection → Bucket → Approved root → Child prefix → Object |
| Find | Literal table-name prefix in selected catalog and schema | Literal uppercase prefix for selected owner | Literal object-name prefix, immediate children of selected directory |
| Verify | Exact catalog, schema and table | Exact uppercase owner and table | Exact bucket and key under the selected connection, including outside the current Browse directory |
| Inspect | Observed format/type and column mapping | Native types, nullability and supported/unsupported ingestion types | Literal key, bytes, derived size, timestamp and opaque ETag |
| Copy | `catalog.schema.table` | `owner.table` | Exact literal object key with connection and bucket displayed separately |
| Pagination | Existing Browse accumulation cap of 50 pages per scope. Find reads one filtered offset page at a time. | Bounded offset pages | Opaque handles bound to the active operation and scope. Invalid search handles offer explicit restart. |
| Cancel | Existing Browse cancellation and new bounded remote read cancellation | Native HTTP AbortSignal | Native HTTP AbortSignal |
| Refresh | Existing sequential Browse refresh and active-result refresh | Active native scope or result | Active native scope or result |
| Errors | Restricted, unavailable, timeout, busy and invalid evidence | Same, with manually retryable native busy state | Same, plus explicit invalid continuation recovery |

A completed page is a view under the current authorization. An empty
filtered page with continuation retains Next. `has_more=true` without a
progressing offset at the ceiling is incomplete. Exact statuses identify a
visible match, no visible exact match, or incomplete verification. Version
discovery is unavailable across all providers.

## D. API integration

| Client | Management GET route | Operation ID |
|---|---|---|
| `verifyCatalogTable` | `/api/v1/catalog/{connection}/table` | `verify_catalog_table` |
| `searchCatalogTables` | `/api/v1/catalog/{connection}/tables/search` | `search_catalog_tables` |
| `verifyOracleTable` | `/api/v1/catalog/native/oracle/{connection}/table` | `verify_oracle_catalog_table` |
| `searchOracleTables` | `/api/v1/catalog/native/oracle/{connection}/tables/search` | `search_oracle_catalog_tables` |
| `verifyS3Object` | `/api/v1/catalog/native/s3/{connection}/object` | `verify_s3_catalog_object` |
| `searchS3Objects` | `/api/v1/catalog/native/s3/{connection}/objects/search` | `search_s3_catalog_objects` |

All six calls reuse authenticated Management transport, the configured base
path, resource ID validation and request options. Query strings use
`URLSearchParams` once. The frontend validates exact parent/leaf echoes,
status/payload agreement, typed metadata, page size/progression, literal
prefix and S3 immediate child semantics. Duplicate evidence is rejected
within each resource kind. A virtual prefix remains a navigation item.
Provider-disabled profiles compile through optional generated-schema
fallbacks. Runtime capability and provider evidence govern usage. A missing
optional availability route leaves the existing capability-absent probe and
Databricks capability path authoritative. The full Management and Prediction
OpenAPI exports are byte-identical to the base. The four genuine
discovery-only or off profile bundles also generated and typechecked.

## E. State and security evidence

Protected keys include principal, tenant, epoch, provider, operation,
connection, exact identity or submitted search prefix, parent, page limit,
position and request instance. Browse evidence gates native descendants.
An operation pages using immutable submitted parameters, and local draft
changes do not reinterpret prior observations. Scope change unmounts the
read and its inspector. Cancellation and replacement discard obsolete
responses. The existing authenticated transport fences obsolete sessions.

Databricks uses the existing 110-second attempt, 130-second total and
95-second retry guard. Native uses 35 seconds and manual retry. Browsing and
finding S3 use distinct keys and handle state. Continuations and metadata
stay in memory. Clipboard completion is fenced by the active inspector and
authorization. Restricted or contradictory verification cannot produce a
copyable item. S3 identity is compared and copied verbatim.

Mounted UI and Chromium tests exercise session and capability transitions,
provider switching during pending reads, cancellation, scoped copy and
ingestion separation. The discovery-only fixtures use an actual Catalog-only
login. They assert no acquisition API requests or business mutations.
The S3 cursor-expiry browser case injects the 422 response to exercise
recovery. The positive Find continuation and all three positive provider
workflows use actual Management HTTP operations with controlled provider
edges.

## F. Visual evidence

The sanitized archive is `IDE-PR05-Chromium-screenshots.zip` in the shared
workspace's `/workspace/ide-pr05-evidence/` directory. Its manifest records
the candidate SHA, provider fixture, Chromium version, dimensions and
SHA-256 for each of 16 PNGs. These are captured views of the built candidate
in Chromium 156.0.8078.79.

| View | Evidence path inside archive | Fixture |
|---|---|---|
| Unified workspace and Databricks Browse and Inspector | `default/explorer-databricks-browse.png` | Mixed Management fixture, synthetic Catalog-only actor |
| Databricks Find and Verify | `databricks/explorer-databricks-find.png`, `databricks/explorer-databricks-verify.png` | Databricks-only Management fixture |
| Oracle Browse and Inspector | `oracle/explorer-oracle-browse.png` | Oracle-only Management fixture |
| Oracle Find and Verify | `oracle/explorer-oracle-find.png`, `oracle/explorer-oracle-verify.png` | Oracle-only Management fixture |
| S3 Browse and Inspector | `s3/explorer-s3-browse.png` | S3-only Management fixture |
| S3 Find and Verify | `s3/explorer-s3-find.png`, `s3/explorer-s3-verify.png` | S3-only Management fixture |
| Incomplete search and cancellation | `s3/explorer-s3-incomplete.png`, `default/explorer-cancelled.png` | Expired S3 cursor injection and delayed Databricks request |
| Narrow layout | `s3/explorer-narrow.png` | 390 CSS pixel viewport with asserted absence of page-wide horizontal overflow |

## G. Regression ledger

Every candidate row ran against `d0ca7b79bd16ed6309b2c2f1d14cc627d9e72c2e`.
Linux local fixtures used Python 3.12.14, PostgreSQL 17.12, RabbitMQ 4.0.5,
Redis 8.0.2 and provider SDKs from the repository hash lock. The PostgreSQL
run used the migrated schema and required Identity/Serving recovery. Frontend
used Node 24.22.3, npm 11.19.1 and Chromium 156.0.8078.79 using built assets
and real loopback HTTP. The package defines typecheck, codegen, build and test
scripts for frontend static and behavioral verification.

| Gate | Command | Exit | Passed | Failed | Errors | Skipped | Duration |
|---|---|---:|---:|---:|---:|---:|---:|
| frontend-focused | `vitest run tests/dataDiscoveryUX04.test.tsx tests/dataDiscoveryAndIngestionUI.test.tsx tests/dataDiscoveryAndIngestionDomain.test.ts tests/unifiedDataExplorerDomain.test.ts` | 0 | 57 | 0 | 0 | 0 | 3.80s |
| frontend-verify-codegen | `npm --prefix frontend run verify:codegen` | 0 | — | — | — | — | 2 s wall |
| frontend-typecheck | `npm --prefix frontend run typecheck` | 0 | — | — | — | — | 6 s wall |
| frontend-test | `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm --prefix frontend test` | 0 | 435 | 0 | 0 | 0 | 14.62s |
| frontend-build | `npm --prefix frontend run build` | 0 | — | — | — | — | 7 s wall |
| browser-default | `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e (mixed fixture)` | 0 | 8 | 0 | 0 | 0 | 12.0s |
| browser-oracle | `npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: oracle&#124;unified explorer: Oracle'` | 0 | 2 | 0 | 0 | 0 | 3.0s |
| browser-s3 | `npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: s3&#124;unified explorer: S3'` | 0 | 2 | 0 | 0 | 0 | 3.6s |
| browser-databricks | `npm --prefix frontend run test:e2e -- --grep 'actual discovery-only fixture: databricks&#124;unified explorer: Databricks'` | 0 | 1 | 0 | 0 | 0 | 2.5s |
| catalog | `python -m pytest tests/ml/catalog -q -rs` | 0 | 403 | 0 | 0 | 2 | 55.49 s |
| native-runtime | `python -m pytest tests/ml/catalog/{test_native_runtime_isolation,test_oracle_table_verification,test_s3_object_verification,test_s3_metadata_encoding}.py -q -rs` | 0 | 196 | 0 | 0 | 0 | 33.07 s |
| boundaries | `python -m pytest tests/test_boundaries.py -q` | 0 | 162 | 0 | 0 | 0 | 0.43 s |
| openapi | `python -m pytest tests/ml/{test_openapi_contract,test_openapi_export}.py -q` | 0 | 35 | 0 | 0 | 0 | 5.27 s |
| sqlite | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (SQLite)` | 0 | 2750 | 0 | 0 | 39 | 292.80 s |
| postgres | `python -m pytest tests/ml tests/test_boundaries.py -q -rs (PostgreSQL, Identity and required serving recovery)` | 0 | 2767 | 0 | 0 | 22 | 336.58 s |
| boundary-check | `python scripts/check_boundaries.py` | 0 | — | — | — | — | 1 s wall |
| ruff | `python -m ruff check tests/ml/catalog/native_browser_fixture.py` | 0 | — | — | — | — | 0 s wall |
| pyflakes | `python -m pyflakes tests/ml/catalog/native_browser_fixture.py` | 0 | — | — | — | — | 0 s wall |
| export-off | `scripts.export_openapi` against Management fixture `--discovery-only off`, then `npm run verify:codegen` and `npm run typecheck` | 0 | — | — | — | — | 10 s wall |
| export-databricks | `scripts.export_openapi` against Management fixture `--discovery-only databricks`, then `npm run verify:codegen` and `npm run typecheck` | 0 | — | — | — | — | 10 s wall |
| export-oracle | `scripts.export_openapi` against Management fixture `--discovery-only oracle`, then `npm run verify:codegen` and `npm run typecheck` | 0 | — | — | — | — | 10 s wall |
| export-s3 | `scripts.export_openapi` against Management fixture `--discovery-only s3`, then `npm run verify:codegen` and `npm run typecheck` | 0 | — | — | — | — | 9 s wall |

The same real Management/Gateway export on baseline `5d74b3c` ran
`test_live_network_http_export_against_real_management_and_gateway_factories`
with exit 0, 1 pass and zero skips/failures in 2.30 s.
`cmp` found the documents byte-identical. Management SHA-256 is
`48cb2202f2763ceb358d429a879e0b8a437b6acf5c6dec77a2a4fb073fd00be4`. Prediction SHA-256 is
`21040049ba0473394ae37478d7b71a6e9565504176fa2c86d70a48b046a488be`. The local codegen bundle has local
`UNVERIFIED` deployment provenance. The tested source is independently
identified by the exact Git candidate. All owned loopback service and
Chromium fixture listeners were released. Final documentation,
architecture and manifest checks also passed.

**catalog skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled

**sqlite skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
- [2] tests/ml/tracking_fixture.py:24: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/ebm/test_realdata_e2e.py:86: Requires the disposable backend stack
- [1] tests/ml/ingestion/oracle/test_oracle_live.py:79: DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
- [1] tests/ml/ingestion/s3/test_s3_live.py:145: DIE_S3_LIVE_CONFIG is not enrolled
- [1] tests/ml/ingestion/test_databricks_live.py:28: Requires approved Databricks fixture, OAuth secret files and PostgreSQL
- [1] tests/ml/integration/test_backend_stack.py:75: Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- [1] tests/ml/integration/test_receiver.py:31: Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
- [1] tests/ml/integration/test_receiver.py:208: Disposable RabbitMQ, Redis and MLflow are required
- [2] tests/ml/test_experiment_tracking.py:125: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:189: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:230: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:286: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:437: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_identity_sql.py:163: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:196: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:244: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:282: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:351: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:443: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:484: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:502: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:545: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:592: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:723: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:780: Dedicated disposable PostgreSQL test environment not enrolled
- [2] tests/ml/test_identity_sql.py:851: Dedicated disposable PostgreSQL test environment not enrolled
- [1] tests/ml/test_identity_sql.py:932: Dedicated disposable PostgreSQL test environment not enrolled
- [2] tests/ml/serving_fixture.py:45: Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
- [1] tests/ml/test_mlflow_network_contract.py:102: Requires disposable HTTP MLflow

**postgres skip reasons**

- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
- [1] tests/ml/catalog/test_native_discovery_sdk.py:248: DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
- [2] tests/ml/tracking_fixture.py:24: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/ebm/test_realdata_e2e.py:86: Requires the disposable backend stack
- [1] tests/ml/ingestion/oracle/test_oracle_live.py:79: DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
- [1] tests/ml/ingestion/s3/test_s3_live.py:145: DIE_S3_LIVE_CONFIG is not enrolled
- [1] tests/ml/ingestion/test_databricks_live.py:28: Requires approved Databricks fixture, OAuth secret files and PostgreSQL
- [1] tests/ml/integration/test_backend_stack.py:75: Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- [1] tests/ml/integration/test_receiver.py:31: Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
- [1] tests/ml/integration/test_receiver.py:208: Disposable RabbitMQ, Redis and MLflow are required
- [2] tests/ml/test_experiment_tracking.py:125: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:189: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_experiment_tracking.py:230: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:286: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [3] tests/ml/test_experiment_tracking.py:437: Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
- [1] tests/ml/test_mlflow_network_contract.py:102: Requires disposable HTTP MLflow

## H. Acceptance matrix

| ID | Status | Candidate evidence |
|---|---|---|
| AC01 | PASS | Git fetch, merge receipt and exact base ancestry. |
| AC02 | PASS | Mounted route/access regressions and 13 actual Chromium runs at `/studio/catalog`. |
| AC03 | PASS | Protected Backend diff is empty aside from the disposable test fixture. |
| AC04 | PASS | Shared scoped query hooks, retry policy and Management transport. Existing strict-mode tests passed. |
| AC05 | PASS | PR #97 acceptance history and mandatory independent MinIO/site obligations retained. |
| AC06 | PASS | Shared workspace, page header, selector and modes verified in Chromium. |
| AC07 | PASS | Eight flag combinations unit-tested and sole-provider selection in native Chromium fixtures. |
| AC08 | PASS | Disabled selections send no provider reads in actual Oracle/S3 profiles. |
| AC09 | PASS | Actual single-provider Management fixtures for all three families. |
| AC10 | PASS | Mixed fixture, all-off OpenAPI fixture, eight factory combinations and existing absent-capability probes. |
| AC11 | PASS | Existing Databricks mounted Browse, filtered offset, cancellation and refresh regressions. |
| AC12 | PASS | Actual Oracle Owner → Table → Columns browser sequence. |
| AC13 | PASS | Actual S3 approved root, child prefix and return navigation. |
| AC14 | PASS | Object records and virtual-prefix actions have distinct identity and presentation. |
| AC15 | PASS | Six Management GET client assertions and positive HTTP/browser integration. |
| AC16 | PASS | Browse loaded-items filter and distinct Find form and submission. |
| AC17 | PASS | Explicit submitted scoped query, valid provider inputs and no keystroke-triggered requests. |
| AC18 | PASS | Actual Databricks literal search returns an unlisted table. |
| AC19 | PASS | Actual Oracle uppercase literal search returns authorized table evidence. |
| AC20 | PASS | Actual S3 literal prefix and immediate-child validation. |
| AC21 | PASS | Actual Databricks exact out-of-page table verification. |
| AC22 | PASS | Actual Oracle exact verification and restricted owner rejection. |
| AC23 | PASS | Actual S3 exact verification of literal percent/Unicode identity. |
| AC24 | PASS | Databricks and Oracle fixture exact targets omitted from Browse and inspected from results. |
| AC25 | PASS | Found, no visible exact match and inconclusive remain distinct in domain and UI. |
| AC26 | PASS | Invalid identity, contradictory or malformed result, duplicate and progress checks. |
| AC27 | PASS | Exact progressing offset validation and explicit Next. |
| AC28 | PASS | Filtered-empty offset and opaque progress tests. |
| AC29 | PASS | Domain ceiling test retains `has_more=true` with null offset and explicit incomplete text. |
| AC30 | PASS | Separate Browse/Search keys, submitted position and protected request identity. |
| AC31 | PASS | Chromium expired-cursor injection and successful explicit first-page restart. |
| AC32 | PASS | Client URL encoding and literal Management object comparison/copy. |
| AC33 | PASS | S3 space, plus, percent and Unicode fixtures through real Management and clipboard. |
| AC34 | PASS | Provider-native metadata inspector in all four Chromium profiles. |
| AC35 | PASS | Existing Databricks mapping and Oracle native type/unsupported columns. |
| AC36 | PASS | S3 Inspector reports bytes, timestamp and opaque ETag. |
| AC37 | PASS | Shared metadata boundary and explicit version-discovery limitation. |
| AC38 | PASS | Clipboard readback for the three provider-native references. |
| AC39 | PASS | Existing clipboard race regression and new restricted verification withholding Copy. |
| AC40 | PASS | Keyboard-focused Oracle browse, Enter submission and narrow no-overflow assertion. |
| AC41 | PASS | Existing Databricks retry constants and protected read wrapper, native 35-second/no-auto-retry path. |
| AC42 | PASS | Existing Browse and actual Chromium Find/Verify cancellation workflows. |
| AC43 | PASS | Held native and Databricks provider-transition browser responses and existing parent/connection regressions. |
| AC44 | PASS | Existing mounted session/capability fences and browser logout/relogin and protected key regression. |
| AC45 | PASS | Existing deterministic Databricks Refresh tests and active QueryClient refetch joining. |
| AC46 | PASS | Real restricted Browser Verify, browser dependency/timeout cases and shared-runtime busy regression. |
| AC47 | PASS | Catalog-only workspace in actual discovery-only profiles. This is the IDE-PR05 criterion. |
| AC48 | PASS | Discovery-only request ledger asserts zero acquisition and business mutation requests. |
| AC49 | PASS | Full frontend regression includes the 416 baseline cases. |
| AC50 | PASS | Added client authentication, encoding, domain and response-validation tests. |
| AC51 | PASS | Existing nine Chromium cases executed and passed. |
| AC52 | PASS | Four added Chromium scenarios pass, including Databricks-only. |
| AC53 | PASS | Full Catalog, shared runtime, FIX01/FIX02 and full contract regressions. |
| AC54 | PASS | Byte-equivalent API exports and full/off/Databricks/Oracle/S3 codegen+typecheck. |
| AC55 | BLOCKED | Candidate-bound hosted Backend Stack pending. Local Docker overlay preflight failed. |
| AC56 | PASS | Candidate-bound report, verified screenshots and remaining IDE-PR06 obligations. |

## I. Outstanding IDE-PR06 obligations

The existing Docker data-root parent overlay reported 218 MiB free with
Docker 29.9.2, VFS and Compose 2.40.3. This is below the repository's
documented 16 GiB storage preflight. No local candidate image build or full
container Backend Stack was attempted. Its candidate-bound hosted gate
still requires zero failures, errors and skips.

Actual disposable TLS MinIO (IDE-PR04 AC47 / FIX-AC34) remains mandatory and
blocked under the prior approved continuation. Carry forward actual
Databricks Warehouse, Oracle version/SQL/collation and remote Oracle
cancellation, approved site S3-compatible identities and wire encoding,
provider-enabled Compose, enterprise Kubernetes, proxy and ingress
qualification. Browser fixtures provide controlled Management behavior
for all selected local profiles. Actual external-provider browser behavior
remains part of IDE-PR06.
[Repository storage preflight](docs/deployment/multi-source-integrated-qualification.md#3-provider-enabled-docker-compose-runtime-q2)

## J. Git delivery

| Item | Evidence |
|---|---|
| Base/master | `5d74b3c917457253cf9ffe1b87169c8df2e6906d` |
| Implementation commit and tested executable candidate | `d0ca7b79bd16ed6309b2c2f1d14cc627d9e72c2e` |
| Final delivery SHA | Commit containing this report. Resolve with `git log -1 --format=%H -- IDE_PR05_UNIFIED_DATA_EXPLORER_DELIVERY_REPORT.md`. The verified local and remote SHA is recorded in the delivery message. |
| Remote branch | `origin/feature/ide-unified-data-explorer` |
| Working tree | The final tracked checkout is clean. |

The executable commit changes the Management Catalog client/types/validation,
the Catalog page, Native Browse, feature stylesheet and protected read hook.
It adds `DiscoveryModes`, `DiscoveryInspector` and
`discoveryOperations`, and extends frontend focused and Chromium tests and
the disposable Management fixture. The delivery commit changes only the
four guides, this report and the generated manifest. The final executable
diff against the tested candidate is empty.
