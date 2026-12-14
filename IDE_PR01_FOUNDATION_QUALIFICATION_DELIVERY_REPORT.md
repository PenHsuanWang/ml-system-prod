# IDE_PR01_FOUNDATION_QUALIFICATION_DELIVERY_REPORT

Sections A–P preserve the original IDE-PR01 evidence for the `12d80b87eaa3b96661a29951bb9daa0b38244619` candidate. The review closure below identifies the later tested revisions. Log names refer to private qualification artifacts. This report includes their sanitized summaries.

## A. Executive Summary

IDE-PR01 qualifies the existing provider-native Catalog as an independent
read-only workflow. It adds eight configuration profiles, Catalog-only
authorization and no-write assertions, bounded native execution fault tests,
and browser coverage. One confirmed Catalog defect was corrected. An exception
during native child cleanup could release the slot of an unconfirmed worker.

- Selected master with PR #93: `a0f4acad8650bbd10efe670b8e39d7c541a5368f`. No intervening commits were present.
- Source candidate: `12d80b87eaa3b96661a29951bb9daa0b38244619`.
- Controlled engineering decision: **IDE_PR01_READY_FOR_REVIEW**.
- Site decision: **SITE_QUALIFICATION_PENDING**. Live providers and a suitable
  site have not been enrolled. The local Nginx bridge is unavailable and the
  host lacks capacity for a new provider-enabled Compose or Kubernetes stack.

## B. Baseline Inventory

| Provider | API and actual call path | Configuration and authorization | Existing qualification |
|---|---|---|---|
| Databricks | `src/api/catalog/routers.py` maps `/catalog/connections` and hierarchy GETs to `CatalogService`, then `DatabricksDiscoveryPolicy` and `DatabricksMetadataProvider`. | `ML_CATALOG_ENABLED` and its Connections/Policy paths. Dedicated OAuth or the reserved discovery PAT reference. Policy pins tenant, actor, connection, relational path and columns. | Catalog API/authorization tests, bounded spawned child and SQL adapter tests, actual proxy harness. |
| Oracle | `src/api/catalog/native.py` maps native connection/owner/table/column GETs to `OracleDiscovery`, `FileDiscoveryPolicy`, `OracleMetadataProvider` and `NativeRuntime`. | `ML_CATALOG_ORACLE_ENABLED` and native Connections/Policy paths. Thin TCPS, explicit file credential, owner/table/column grants. | Native API and policy tests, driver parameters/binds and certificate rejection, native process tests. |
| S3 family | Native connections/buckets/prefixes/objects GETs enter `S3Discovery`, `FileDiscoveryPolicy`, `S3MetadataProvider` and `NativeRuntime`. | `ML_CATALOG_S3_ENABLED` and native Connections/Policy paths. Explicit file-based key material and verified HTTPS. Bucket/prefix/ListObjectsV2 grants and opaque process-local cursors. | Native hierarchy/page tests, signed SDK/TLS fixture, stale cursor and role separation tests. |

All three use `bootstrap/catalog_wiring.py`. The configured option is advertised
through `bootstrap/ml_api.py`. The existing `catalog` capability uses
`/api/v1/catalog/connections` with Databricks or
`/api/v1/catalog/native/providers` when only native providers are enabled.
A configured provider advertises its Boolean before any remote connection is
opened. All-off omits the routes. The files and approval policy are independently
enrolled. Acquisition connection DTOs and private file readers already shared
with discovery remain shared. File Batch has no remote discovery path.

Baseline work read ADR-023, the provider enrollment and integrated qualification
guides, existing frontend Catalog guides and the DIE-PR06 delivery report.
DIE-PR06 reports a disposable TLS MinIO run and container isolation for its
candidate. That evidence retains its original provenance and is separate here.

## C. Architecture Boundaries

The Management factory still has its existing Identity, SQL and platform
requirements. Discovery has no business call to Source Management,
Ingestion or downstream ML operations. Native Oracle/S3 share two slots,
a 30-second deadline and 256 KiB per response. Databricks uses its own
multiprocessing envelope and defaults to 90 seconds outer and at most
80 seconds of SQL execution. Cancellation semantics remain provider-specific.
An unconfirmed native process cleanup withholds its slot. Actual remote
principal separation requires provider account and audit evidence.

## D. Confirmed Findings

- **IDE01-F01, P1, `src/infrastructure/catalog/native_runtime.py`.** Set a
  live spawned worker's cleanup `join()` to raise `OSError`. The reviewed
  source returned a sanitized failure but left the capacity flag in its
  pre-spawn releasable state. A second call could acquire the same slot before
  the previous child stopped. The regression failed on the baseline with a
  live child. The fix marks the slot occupied once the child starts and moves
  socket close into the guarded cleanup region. Static scope is Catalog only.
  `test_native_join_failure_does_not_release_a_live_workers_slot` now passes
  and its fixture explicitly reaps the child. `native-baseline.log`, `native-fixed.log`

## E. Implementation Changes

| Path | Reason |
|---|---|
| `src/infrastructure/catalog/native_runtime.py` | Retain capacity until worker exit is confirmed. Only production change. |
| `tests/ml/catalog/test_native_runtime_isolation.py` | Spawn/join/abnormal exit, invalid response, descriptor recovery, real child disconnect and no over-admission. |
| `tests/ml/catalog/test_discovery_foundation.py` | Eight real-wiring profiles, SQL observation, access/revocation and active-read Management responsiveness. |
| `tests/ml/catalog/native_browser_fixture.py` | Catalog-only Identity fixture using existing permission/policy. |
| `frontend/e2e/native-source-discovery.spec.ts` | Oracle-only and S3-only UI evidence with real controlled native reads and availability interception. |
| `docs/architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md` | Product boundaries, native resource identities, future semantics and work sequence. |
| `docs/deployment/independent-data-exploration-qualification.md` | Enrollment and repeatable host, browser, runtime and site checks. |
| `docs/README.md`, `docs/adr/023-governed-metadata-discovery.md` | Link the bounded extension and operator guide. |
| `FILE-MANIFEST.json` | Regenerated by repository tooling. |

## F. Provider Enablement Matrix

| ID | Databricks | Oracle | S3 | Advertising and routes | Result |
|---|---|---|---|---|---|
| CFG-01 | Off | Off | Off | No Catalog capability or mounted routes | PASS |
| CFG-02 | On | Off | Off | Legacy entry point and native availability; native reads disabled | PASS |
| CFG-03 | Off | On | Off | Native entry point and Oracle browse | PASS |
| CFG-04 | Off | Off | On | Native entry point and S3 browse | PASS |
| CFG-05 | On | On | Off | Legacy entry point, native availability and Oracle browse | PASS |
| CFG-06 | On | Off | On | Legacy entry point, native availability and S3 browse | PASS |
| CFG-07 | Off | On | On | Native entry point, both native browse routes, shared NativeRuntime | PASS |
| CFG-08 | On | On | On | Legacy entry point and all three browse families | PASS |

The fixture uses the production factory, file-backed enrollment/policies,
and controlled Identity and remote fetch edges. Unrelated Management path
sets are equal across the matrix, disabled file paths do not resolve and
disabled SDKs produce no availability checks or fetches. Per-provider enabled
metadata fetch counts equal the number of requested providers. `foundation-focused.xml`

## G. Functional Isolation Matrix

| Check | Controlled HTTP/ASGI | Production Management smoke |
|---|---|---|
| Acquisition disabled; no source/job API | All eight combinations pass | Real PostgreSQL and Identity ready, three providers configured, ingestion returns 404 |
| Catalog-only permissions | Only dot-to-colon reader accepted per scope | Logged in using SQL Identity and exact ML permission `ml.catalog.read` |
| No lifecycle effects | No SQL touched in the controlled browse profile, no ingress construction, unchanged unrelated routes | Policy-scoped connection lists returned after actual grant update, no remote read attempted |
| No source registration UI requirement | Dedicated Catalog-only Chromium cases complete native metadata reads with zero business mutations | Covered at the controlled browser boundary |

The smoke used the unpatched Management factory with a disposable migrated
SQL database. Connection listings here are authorization evidence only.
`sql-factory.log`

## H. Security Qualification

The three provider families deny unauthenticated, cross-tenant, ungranted
same-tenant, source-only, ingest-only, training-only and prediction-only
browse. Invalid bounds/scope produce zero provider calls. Revocation during
fetch withholds metadata. Synthetic metadata intentionally outside the grant
is filtered. S3 provider continuation values never enter responses. Existing
OAuth/PAT, Oracle/S3 identity-separation, certificate, private-file and exact
template tests continued to run. No authorization, credential distribution
or ingestion code changed. Actual runtime files in newly deployed provider
containers/Pods and remote principals remain separate obligations.
`catalog.xml`, `deployment-offline.xml`

## I. Runtime Qualification

Native local fault tests cover timeout, response size, spawn failure, abrupt
exit, malformed response, socket closure, failure recovery and capacity held
until physical cleanup is confirmed. The native disconnect bridge was exercised
with real spawned children and a simulated ASGI disconnect. A controlled
in-flight browse for each provider left the actual Management info endpoint
responsive. Existing Databricks tests cover bounded completion after the
client abandons the wait through the server-deadline and physical cleanup
contract. No claim is made about immediate remote cancellation. Controlled
per-provider failures retained the availability flags and peer metadata.

The existing real Nginx harness returned `FAIL` with exit
`1` in `network_init`. A disposable bridge
diagnostic confirmed `EADDRNOTAVAIL` binding to the managed Docker bridge
gateway because the host process cannot bind that address. Both attempts
verified cleanup. The proxy gate is **BLOCKED** and no remote scenario ran.
Compose rendering and Kubernetes projection are offline results. A new
candidate deployment and disposable TLS MinIO were **BLOCKED** by host
storage well below the documented 16 GiB floor. No approved Kubernetes context
or namespace was supplied. Cluster application and inspection are **NOT_RUN**.
`catalog-runtime.json`, `catalog-network-diagnostic.log`, `compose-render.log`

## J. Browser Qualification

Chromium 156 executed seven native-discovery workflows. Two new Catalog-only
cases sign in on `/studio/catalog`, present Oracle-only or S3-only availability
and browse real controlled native metadata without writes. Switching to a
disabled native provider causes no connection GET. The provider flags for
these two browser cases are controlled at the HTTP boundary. Existing cases
exercise unauthorized/empty/unavailable/timeout states, switching and logout,
and the ingestion regression. Existing mounted frontend tests cover
Databricks hierarchy selection and the existing optional-profile behavior.
`native-browser.log`, `frontend-tests.log`

## K. Regression Results

| Command or environment | Result |
|---|---|
| Catalog backend including controlled SDK: `python -m pytest tests/ml/catalog -q -rs` | Exit 0. 145 passed, 0 failed, 0 errors, 2 skipped in 20.72s. Two live-native fixtures unconfigured. |
| Focused factory and runtime regression | Exit 0. 20 passed, 0 failed, 0 errors, 0 skipped in 6.68s. |
| Multi-source approval, source management, operations, lifecycle and `tests/test_boundaries.py` | Exit 0. 252 passed, 0 failed, 0 errors, 0 skipped in 17.83s. |
| Full Contracts, SQLite, local RabbitMQ/Redis: `python -m pytest tests/ml tests/test_boundaries.py -q -rs` | Exit 0. 2,487 passed, 0 failed, 0 errors, 39 skipped in 270.13s. |
| Full Contracts, PostgreSQL/SQL Identity, local RabbitMQ/Redis, recovery required | Exit 0. 2,504 passed, 0 failed, 0 errors, 22 skipped in 335.40s. |
| Offline provider Compose and Kustomize/private projection suites | Exit 0. 156 passed, 0 failed, 0 errors, 0 skipped in 31.16s. |
| OpenAPI contract and export suites | Exit 0. 35 passed, 0 failed, 0 errors, 0 skipped in 5.45s. |
| Deterministic codegen, TypeScript, mandatory Chromium-computed styles, frontend build | Exit 0. 415 Vitest passed, zero failed, one existing skip in 36 files. Same unchanged API bundle reused. |
| Existing Playwright `native-discovery` | Exit 0. Seven passed, zero failed. |
| `check_ingestion.py`, pyflakes, scoped Ruff and mypy, `check_docs.py`, `update_manifest.py --check` | PASS. |
| Actual Catalog proxy harness | Exit 1. Environment blocker before proxy startup. |
| New provider-enabled Compose, disposable MinIO and K8s | BLOCKED or NOT_RUN, see sections I and M. |

Local suites used Python 3.12.14 with provider pins from the unchanged hash
lock and disposable PostgreSQL 17.12, Redis 7.4.12 and RabbitMQ 4.4.1.
Contracts used the normal repository command. A local hook routed subordinate
scratch data to RAM to keep the capacity-constrained host stable. Frontend
and synthetic tests used the same executable source tree as the committed
candidate. The generated OpenAPI schema is unaffected by the sole
production change. All test skips are kept in the per-suite logs. The three SDK pins and all 12 installed provider packages match the existing hash lock. The frontend suite's single skip was the opt-in Python-backed Builder and Training schema cross-check. Python and Chromium checks are separately enabled in the closure run below. `Package check`.
`sqlite.log`, `postgres.log`

### Original candidate skip accounting

Catalog skipped two opt-in native live cases. The full SQLite and PostgreSQL
runs each skipped 22 cases for unprovisioned prerequisites. These were two
native live-discovery cases, three live acquisition cases, 12 tracking
recovery cases and three other MLflow-dependent cases, one disposable Backend
Stack case and one disposable Management/Gateway HTTP case. SQLite also
skipped 15 PostgreSQL-specific cases and two SQL Identity TCP recovery cases.
This accounts for 39 SQLite and 22 PostgreSQL skips.

## L. Acceptance Criteria Matrix

Candidate `12d80b87eaa3b96661a29951bb9daa0b38244619`. Each row describes the evidence boundary for its result.

| ID | Expected and observed result | Status | Evidence / limitations |
|---|---|---|---|
| AC01 | Latest master verified and selected | PASS | Git SHA and PR #93 merge ancestry |
| AC02 | Three provider call paths and existing DIE boundaries inventoried | PASS | Sections B/C and blueprint |
| AC03 | No new infrastructure service, schema or framework | PASS | Feature Git diff |
| AC04 | Protected lifecycle semantics unaffected | PASS | Cumulative diff and acquisition/ML tests |
| AC05 | Eight combinations run | PASS | CFG-01 through CFG-08 |
| AC06 | Capabilities and routes agree | PASS | Actual Management factory OpenAPI and response comparison |
| AC07 | Oracle-only and S3-only browsing succeeds | PASS | Factory and controlled Chromium phases |
| AC08 | Disabled paths do not resolve, initialize SDKs or fetch | PASS | Poison paths, SDK counters, fetch counters |
| AC09 | Discovery functions with acquisition off | PASS | Controlled factory, unpatched SQL smoke |
| AC10 | Catalog-only needs no other ML authority | PASS | SQL reader token and synthetic browser account |
| AC11 | No Source Definition, IngestionJob, Dataset, TrainingJob or deployment | PASS | Read-only HTTP with no observed SQL or ingress construction |
| AC12 | No acquisition command or snapshot publication | PASS | Ingress composition trap and no business mutations |
| AC13 | Existing identity mapping retained | PASS | Dot scope and alias plus real login |
| AC14 | Cross-tenant and actor isolation | PASS | All three controlled HTTP/API families deny |
| AC15 | Connection, hierarchy, column and prefix policy enforced | PASS | Controlled valid/invalid metadata and filtered response |
| AC16 | Revoked metadata withheld after fetch | PASS | Atomic policy replacement inside each in-flight controlled fetch |
| AC17 | Provider credential references stay isolated | PASS | Existing identity separation and projection regressions; site identity not verified |
| AC18 | No private provider detail in response or evidence | PASS | Synthetic redaction, denied metadata and evidence-scope review |
| AC19 | Sanitized remote failure semantics preserved | PASS | Runtime failures and controlled HTTP errors |
| AC20 | Deadlines and response bounds enforced | PASS | Native runtime and Databricks tests |
| AC21 | Explicit capacity failure and confirmed cleanup recovery | PASS | Native slot exhaustion, real child release and subsequent successful read |
| AC22 | Child ownership and cleanup verified | PASS | Runtime tests and IDE01-F01 |
| AC23 | Peer providers survive remote failure; capacity sharing explicit | PASS | HTTP isolation and native shared runtime identity |
| AC24 | Management endpoints stay responsive during held reads | PASS | Actual Management ASGI info endpoint, three controlled providers; proxy gate blocked |
| AC25 | Provider-specific cancel behavior correctly scoped | PASS | Native disconnect and physical reap, Databricks bounded deadline/cleanup |
| AC26 | Catalog-only session opens existing route | PASS | Chromium fixture |
| AC27 | All provider selections usable against controlled fixtures | PASS | Native Chromium and controlled Databricks mounted UI suite |
| AC28 | Truthful disabled, empty, denied and unavailable states | PASS | Chromium and mounted UI |
| AC29 | Provider/session switch fences obsolete evidence | PASS | Existing stale-response and logout test |
| AC30 | Frontend typecheck, tests and build complete | PASS | Verification ledger |
| AC31 | IDE v2.0 blueprint delivered | PASS | docs/architecture |
| AC32 | Independent operator/qualification guide delivered | PASS | docs/deployment |
| AC33 | Future semantic categories documented without API mutations | PASS | Blueprint and unchanged API schemas |
| AC34 | Executed acquisition, dataset and ML regressions pass | PASS | Full SQL profiles and focused suites |
| AC35 | Blocked and opt-in live evidence disclosed | PASS | Sections I/K/M |
| AC36 | Only authorized scope changed | PASS | Exact protected diff and Git status |

## M. Live Provider Evidence

| Provider | Controlled | Disposable live | Enterprise live | DEV K8s |
|---|---|---|---|---|
| Databricks | PASS, synthetic HTTP, SDK seam and spawned process | NOT_RUN, real proxy setup blocked at bridge bind | NOT_RUN, no approved Warehouse fixture | NOT_RUN, no approved context |
| Oracle | PASS, controlled Native HTTP/driver/TLS evidence | NOT_RUN, no disposable Oracle fixture | NOT_RUN, no approved Oracle fixture | NOT_RUN, no approved context |
| MinIO / S3 | PASS, controlled Native HTTP and signed TLS SDK tests | BLOCKED, new container stack exceeds current storage | NOT_RUN, no enrolled MinIO or AWS fixture | NOT_RUN, no approved context |

The existing approved Databricks live entry point is
`tests/ml/ingestion/test_databricks_live.py`. Oracle/S3 use their opt-in
native-discovery SDK cases. No enterprise service was contacted. The only
local proxy image used for diagnosis is a mutable local tag, with no
candidate registry digest claim.

## N. Remaining Work

IDE-PR02 implements Databricks exact lookup and scoped search. IDE-PR03 adds
the Oracle equivalents. IDE-PR04 adds bounded S3 prefix search and exact
object verification. IDE-PR05 delivers the unified explorer UX. IDE-PR06
qualifies a suitable disposable runtime and approved site. IDE-PR07 is the
optional content preview. Preserve provider-native schemas, scopes,
immutability and the existing lifecycle boundaries.

## O. Original Git Delivery Evidence

- Base: `master` at `a0f4acad8650bbd10efe670b8e39d7c541a5368f`.
- Branch: `test/ide-discovery-foundation`.
- Commits: `9264b7c` native cleanup fence, `12d80b8` controlled matrix/browser/docs.
- Exact tested source and final local HEAD: `12d80b87eaa3b96661a29951bb9daa0b38244619`.
- Remote HEAD: `12d80b87eaa3b96661a29951bb9daa0b38244619`.
- Worktree: clean. Original checkout and unrelated files preserved. The task-owned SQL, RabbitMQ, Redis and browser fixture listeners were stopped. `Cleanup`.
- No PR opened, merge performed or release tag created.

<details><summary>Verified cumulative diff</summary>

```text
M	FILE-MANIFEST.json
M	docs/README.md
M	docs/adr/023-governed-metadata-discovery.md
A	docs/architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md
A	docs/deployment/independent-data-exploration-qualification.md
M	frontend/e2e/native-source-discovery.spec.ts
M	src/infrastructure/catalog/native_runtime.py
M	tests/ml/catalog/native_browser_fixture.py
A	tests/ml/catalog/test_discovery_foundation.py
A	tests/ml/catalog/test_native_runtime_isolation.py
```

</details>

[Feature branch](https://github.com/PenHsuanWang/ml-system-prod/tree/test/ide-discovery-foundation)

## P. Final Decision

**IDE_PR01_READY_FOR_REVIEW** for controlled source review.

**SITE_QUALIFICATION_PENDING** for new actual proxy/provider containers,
Kubernetes and enterprise site evidence. This work package carries no release
or production approval.

## IDE-PR01-FIX · Independent Foundation Review Closure

| Evidence scope | Revision |
|---|---|
| Reviewed master, PR #93 | `a0f4acad8650bbd10efe670b8e39d7c541a5368f` |
| Reviewed remote feature HEAD and original evidence above | `12d80b87eaa3b96661a29951bb9daa0b38244619` |
| Renewed Python contracts and proxy-harness candidate | `2d468707383aba546984170da87c8754a23394b7` |
| Final executable candidate, frontend build and Chromium evidence | `81928af4884392c7237192e4b38acb24e81245e2` |

The original worktree on the feature branch was clean. The final executable
candidate adds only frontend presentation and browser assertions after the
renewed Python candidate. Compare those two revisions using
`git diff --name-status 2d468707383aba546984170da87c8754a23394b7 81928af4884392c7237192e4b38acb24e81245e2`.
The delivery commit after the final executable candidate contains this report,
the operator guide, the blueprint clarification and the generated manifest.
The branch SHA can be verified with
`git ls-remote origin refs/heads/test/ide-discovery-foundation`.

### F01 · Candidate-bound report

The original report was present locally. The command
`git cat-file -e 12d80b87eaa3b96661a29951bb9daa0b38244619:IDE_PR01_FOUNDATION_QUALIFICATION_DELIVERY_REPORT.md`
returned exit 128 because that revision did not contain the report. Sections
A–P preserve the actual results and each of AC01–AC36. This tracked copy
includes the sanitized result summaries and omits private evidence paths and
raw logs. The original Catalog result was 145 passed and two live skips.
The SQLite and PostgreSQL totals were 2,487 passed with 39 skips and
2,504 passed with 22 skips. The original Chromium profile passed all seven
tests. The renewed runs below are recorded separately.

### F02 · Bounded worker cleanup

A fault-injected join on a live spawned child returned a generic error on the
reviewed runtime. The slot remained reserved, as confirmed by the original
live-child regression. The two new cases expecting useful diagnostics and
bounded recovery failed before the correction. The test run exited 1 with
two failures and six passes.

The post-start `stopped = False` fence is retained. Cleanup leaves a 50 ms
graceful join, then attempts forced stop at most twice with up to 500 ms per
join. Only observed physical exit releases capacity. A retry recovered from
synthetic join and kill errors and the next request acquired the same slot.
Persistent kill failure produced exactly two attempts, one sanitized
`catalog.native.cleanup_incomplete` event, and zero replacement workers.
The timeout and HTTP disconnect tests verified physical cleanup and a
successful subsequent read. Focused post-fix run exited 0 with eight passes.
The generic response and logs contained no injected private details.

If exit is still unconfirmed, permanently reserving that slot for the
Management process is a deliberate safety fallback. Two such failures can
exhaust the shared Oracle/S3 capacity. Follow the drain, termination
verification, replacement and authorized readback steps in the operator
guide. [Runtime regressions](tests/ml/catalog/test_native_runtime_isolation.py) · [Operator guide](docs/deployment/independent-data-exploration-qualification.md#recover-native-discovery-capacity)

### F03 · Genuine discovery-only application configuration

The default fixture and seven existing tests remain available. The two
previous mocked-availability cases are still controlled UI tests. The new
fixture choices `--discovery-only oracle` and `--discovery-only s3` provide
real configuration to the production Management factory. They use private
synthetic enrollment and a Catalog-only principal, disable acquisition and
control the provider fetch edge. The browser uses Management's actual
availability response. Fixture startup asserts no ingestion path is mounted
and would fail if Management tried to construct ingestion. Each browser case
also made two authenticated negative GET probes to Source Management and
Ingestion, both returning 404.

The first actual-profile runs exposed an unnecessary Databricks connection GET
returning 404 at the native-only entry point. The final browser regression
also failed when run with pre-fix assets from `2d468707` (exit 1). Switching
to Databricks did not show the disabled state and the server recorded the
unexpected connections GET. The frontend now honors the validated Catalog
capability URL for that deployment. Legacy configured
Databricks and the authoritative probe for an unadvertised optional profile
retain their previous behavior. Oracle's first retest also exposed a
case-insensitive Playwright selector matching both `NUMBER` and `number`.
The final assertion distinguishes the native and ingestion type cells.

| Chromium evidence | Configured providers | Enabled metadata GETs | Disabled metadata GETs | Non-Identity business writes | Result |
|---|---|---|---|---|---|
| Existing native-discovery fixture | Oracle and S3, with acquisition | Existing workflow assertions | Controlled switching assertions | Existing approved registration and ingestion assertions | PASS, 7 passed |
| Browser-Q01 | Oracle only, acquisition off | 4, connection → owner → table → columns | 0 | 0 | PASS, 1 passed |
| Browser-Q02 | S3 only, acquisition off | 4, connection → bucket → prefix → objects | 0 | 0 | PASS, 1 passed |

The native availability GET is separate from the four metadata GETs. Login
uses the existing Identity POST. The request assertions and screenshots are
from Chromium against built assets and local HTTP. These runs do not qualify
an Oracle database or MinIO remote endpoint. Genuine Databricks-only browser
qualification remains unexecuted. Controlled Databricks factory and mounted
UI evidence is available. [Browser assertions](frontend/e2e/native-source-discovery.spec.ts) · [Fixture](tests/ml/catalog/native_browser_fixture.py)

### F04 · Deployment and live qualification

Reproduced on Linux 6.18.64 with managed Docker 29.9.2 using `vfs` and Compose
2.40.3. The following command produced the report.

```sh
python -m scripts.qualify_catalog_runtime --nginx-image nginx:1.28-alpine \
  --output "$PRIVATE_EVIDENCE/catalog-runtime.json"
```

The runner returned exit 1, `network_init` / `INTERNAL_ERROR`, zero scenarios
and verified cleanup. A separate owned Docker bridge reproduced
`errno=99 (EADDRNOTAVAIL)` when a host socket tried to bind its gateway.
It verified the bridge was removed. The proxy qualification is **BLOCKED**
by this environment before Nginx or any metadata scenario starts. No network
configuration was changed.

The workspace had approximately 258 MiB available and the documented
provider-container qualification uses a 16 GiB storage preflight. Newly
built candidate provider-enabled Compose and disposable TLS MinIO remain
**BLOCKED**. Offline Compose and Kubernetes results are shown separately.
Live Kubernetes, enterprise Databricks, Oracle and S3/MinIO were **NOT_RUN**
because no approved contexts or site fixtures were enrolled. IDE-PR06 retains
these obligations, including a genuine Databricks-only browser scenario.
[IDE-PR06 qualification checklist](docs/deployment/independent-data-exploration-qualification.md#ide-pr06-qualification-to-carry-forward)

### Renewed verification

The contracts used Python 3.12.14 and the unchanged pinned provider SDKs
`oracledb 3.4.2`, `boto3 1.42.42` and `botocore 1.42.42`. Isolated local
services used PostgreSQL 17.12, Redis 7.4.12 and RabbitMQ 4.4.1. The host
allocated four CPU equivalents and 32 GiB cgroup memory with no swap.
Frontend verification used Node 24.22.3, npm 11.19.1 and Chromium
156.0.8078.79 on Debian 13. The frontend reused lock-identical installed
dependencies and the unchanged OpenAPI input bundle. Codegen regenerated
and compared the artifacts. The frontend test run enforced both actual
Chromium computed styles and the Python-backed schema cross-check.

| Executed command or profile | Exit | Observed |
|---|---:|---|
| `python -m pytest tests/ml/catalog/test_native_runtime_isolation.py -q -rs`, reviewed runtime, extended regressions | 1 | 6 passed, 2 failed in 3.05 s |
| Same focused tests after F02 | 0 | 8 passed in 3.10 s |
| `python -m pytest tests/ml/catalog -q -rs` | 0 | 147 passed, 2 live-native skips in 22.76 s |
| `python -m pytest tests/test_boundaries.py -q` | 0 | 162 passed |
| `python -m pytest` on multi-source approval, source management, multi-source operations and multi-source lifecycle | 0 | 90 passed in 18.14 s |
| `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py -q` | 0 | 35 passed |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, SQLite with local broker and cache | 0 | 2,489 passed, 39 skipped in 300.04 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, PostgreSQL with SQL Identity and required serving recovery | 0 | 2,506 passed, 22 skipped in 333.79 s |
| `python scripts/check_ingestion.py` and `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | 0 | Ruff lint and format, scoped strict mypy and Pyflakes passed |
| `python scripts/check_boundaries.py` | 0 | Architecture boundaries passed |
| `python -m scripts.verify_init_compose` | 0 | Generated profiles, build models, offline Compose merge and literal env checks passed |
| `python -m pytest tests/ml/init_setup/test_provider_compose_deployment.py tests/ml/k8s/test_foundation.py tests/ml/k8s/test_provider_runtime_qualification.py -q -rs` | 0 | 53 offline deployment checks passed |
| `npm --prefix frontend run verify:codegen` | 0 | Deterministic artifacts verified |
| `npm --prefix frontend run typecheck` | 0 | TypeScript passed |
| `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 REQUIRE_PYTHON_SCHEMA_VERIFICATION=1 npm --prefix frontend test` with the supported Python interpreter set in `ML_PYTHON_BIN` | 0 | 416 passed in 36 files, zero skips |
| `npm --prefix frontend run build` | 0 | Production assets built, existing bundle size warning |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` | 0 | Seven existing tests passed in 10.7 s on the default fixture |
| Same Playwright command with `DIE_BROWSER_DISCOVERY_ONLY=oracle` and `-- --grep 'actual discovery-only fixture: oracle'` | 0 | Browser-Q01 passed in 1.7 s |
| Same Playwright command with `DIE_BROWSER_DISCOVERY_ONLY=s3` and `-- --grep 'actual discovery-only fixture: s3'` | 0 | Browser-Q02 passed in 1.5 s |
| `python scripts/check_docs.py`, `python scripts/update_manifest.py --check` and `git diff --check` | 0 | Final documentation, manifest and whitespace verified |

The backend and file-based qualification commands ran on the renewed Python
candidate or with the identical Python and deployment code. The focused
multi-source command selected `tests/ml/ingestion/test_multi_source_approval.py`,
`tests/ml/ingestion/test_source_management.py`,
`tests/ml/integration/test_multi_source_operations.py` and
`tests/ml/integration/test_multi_source_lifecycle.py` with `-q -rs`.
The Python runs also wrote private JUnit reports. The PostgreSQL run enabled
`ML_REQUIRE_SERVING_RECOVERY=1` and used the provisioned database and Identity role test
URLs configured for the same owned database listener. SQL skip reasons
match the original skip categories above. The three browser fixtures stopped
and released their ports. The SQL, broker, cache and test-only Erlang listeners also released all five fixture ports.

### Review closure diff

| Path | Scope |
|---|---|
| `src/infrastructure/catalog/native_runtime.py` | Bounded forced-stop retry and retained-capacity diagnostic |
| `tests/ml/catalog/test_native_runtime_isolation.py` | Deterministic cleanup failure, timeout and capacity recovery |
| `tests/ml/catalog/native_browser_fixture.py` | Genuine single-provider Management composition while retaining the default fixture |
| `frontend/e2e/native-source-discovery.spec.ts` | Real availability and metadata reads, disabled-provider and write counts, unmounted route probes |
| `frontend/src/app/App.tsx` | Pass the validated Native Catalog capability evidence to the existing route |
| `frontend/src/features/data-discovery/CatalogExplorerPage.tsx` | Suppress the Databricks metadata probe when Management advertises native-only discovery |
| `docs/deployment/independent-data-exploration-qualification.md` | Fixture commands, workload recovery and IDE-PR06 obligations |
| `docs/architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md` | Record bounded stop attempts and the shared slot recovery boundary |
| `IDE_PR01_FOUNDATION_QUALIFICATION_DELIVERY_REPORT.md` and `FILE-MANIFEST.json` | Sanitized evidence and tracked-file digests |

The Catalog API, acquisition adapters, approval, downstream ML lifecycle,
schemas, migrations and deployment configuration are unchanged. Existing
architecture diagrams still describe the same boundaries and call paths.
Only retry and recovery details inside the native worker boundary changed.

### Review closure acceptance

| ID | Status | Evidence |
|---|---|---|
| FIX01 | PASS | Sanitized tracked report at the remote feature HEAD |
| FIX02 | PASS | Sections L and IDE-PR01-FIX preserve each original criterion and its scope |
| FIX03 | PASS | Original, Python, frontend and delivery revisions distinguished |
| FIX04 | PASS | Fault tests retain the slot when physical exit cannot be confirmed |
| FIX05 | PASS | One sanitized event on bounded cleanup failure |
| FIX06 | PASS | Operator guide documents shared capacity, replacement and readback |
| FIX07 | PASS | Browser-Q01 browsed the authorized Oracle hierarchy |
| FIX08 | PASS | Browser-Q02 browsed the authorized S3 hierarchy |
| FIX09 | PASS | Real factory starts both profiles with acquisition off, no mounted routes, two authenticated 404 probes per profile |
| FIX10 | PASS | New browser assertions use the real provider availability response |
| FIX11 | PASS | Default native-discovery Playwright profile passed all seven tests |
| FIX12 | PASS | Catalog, boundary suites and architecture checker passed |
| FIX13 | PASS | Reproduced Docker bridge blocker and recorded site work in IDE-PR06 |
| FIX14 | PASS | Only Catalog runtime, Catalog presentation/routing, tests, documentation and manifest changed |
| FIX15 | PASS | Executable candidate verified and final delivery reconciled with the remote feature ref |

**IDE_PR01_FIX_READY_FOR_REVIEW**

**SITE_QUALIFICATION_PENDING**
