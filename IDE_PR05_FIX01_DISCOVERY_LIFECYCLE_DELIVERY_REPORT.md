# IDE-PR05-FIX01 Discovery Lifecycle Delivery Report

## A. Executive summary

**IDE_PR05_FIX01_READY_FOR_REVIEW**

The selected baseline is feature HEAD `640f2fee704dfcee7b855e56c05d0aae6275d859`.
It contains the original implementation `d0ca7b79bd16ed6309b2c2f1d14cc627d9e72c2e`
and starts from master `5d74b3c917457253cf9ffe1b87169c8df2e6906d` (PR #97).
The tested frontend production code was introduced by
`845f7862b442561ce8ed580e30434f63eddfbd27`. The full browser/Frontend
candidate is `5fa46e255980fea804e989070251ae47cc2ed15b`, whose only later
executable change is a Playwright selector. The final delivery adds this
report and the file manifest. The Git delivery receipt identifies the final SHA.

F01 is reproduced and corrected. Switching modes now retires obsolete
Browse reads and stops the Databricks Refresh sequence. F02 is reproduced
by explicitly refetching the mounted protected query through the existing
QueryClient. The Inspector resolves its selection against the latest valid
page. Local Backend Stack remains blocked by available image storage.
Hosted qualification is pending for this exact candidate. IDE-PR04 AC47 /
FIX-AC34 actual disposable TLS MinIO remains a separate IDE-PR06 prerequisite.

## B. Baseline reproduction

The baseline command was `cd frontend && node_modules/.bin/vitest run
tests/dataDiscoveryUX04.test.tsx -t IDE-PR05-FIX01`. The baseline checkout
was `640f2fe` with only the reproduction tests applied. The run exited 1
after 1.70 s with nine expected failures and four passes. Selection skipped
17 historical tests in the file. The full suite reruns them in section F.
Evidence is in `baseline-vitest.log` and `baseline-investigation.md` in the
review archive. The transport controls completion of successful reads
independently from the supplied AbortSignal.

| Reproduction | Request sequence and observation | Baseline result |
|---|---|---|
| F01-A Databricks | Valid catalog/schema → held table GET → Find. Selected table → held column GET → Verify. The new operation finished with the prior signal still active in both cases. Late results stayed out of the newly rendered operation. | Reproduced in both variants. |
| F01-B Oracle | Valid Owner → held Tables GET → Find or Verify. Owner remained usable and the old Tables signal was still active after the new result. | Reproduced in both variants. |
| F01-C S3 | Valid bucket/root → held Objects GET → Find or Verify. The old signal aborted and the new operation succeeded. Returning to Browse displayed an existing cancellation marker and required Retry. | Partial. Cancellation worked. The mode transition recorded an avoidable manual retry step. |
| F01-D Refresh | Connections → held Catalogs → Find → release Catalogs. The Browse sequence then issued one further Schemas and one further Tables request, moving each count from one to two. | Reproduced through the real Refresh controller. |
| F02-A Updated | Find returns A and B → select B at 10 bytes → refetch current protected key over Management transport. New page contains B at 25 bytes with a different ETag, but the Inspector keeps 10 bytes and the old ETag. | Reproduced by explicit cache revalidation. No ordinary browser auto-refetch trigger was asserted. |
| F02-B Removed | Same selection → bounded refetch returns A and C. Inspector retains B and Copy remains visible. | Reproduced by explicit cache revalidation. |
| F02-C Denial / invalid | Duplicate contradictory object metadata and 401/403/404 all removed visible Inspector evidence in the baseline reproduction. During subsequent runs, confirmed 403/404 could also produce an extra GET after a whole-entry eviction. | Existing fail-closed rendering verified. The follow-up measured and corrected an observer rebind after eviction. |

StrictMode can mount an observer, abort its first transport and mount it
again during development. The tests separately measure dispatched calls,
aborted signals and completed current operations. They assert exactly
one current operation and count any duplicate after a confirmed denial
as a separate request. Chromium exercises the production bundle.

## C. Architectural correction

`Provider availability / authorized connection → active provider and scope
→ Browse | submitted Find | submitted Verify → current Inspector → Copy`

Provider availability and admission reads are shared. Databricks suspends
Catalogs, Schemas, Tables and Columns on leaving Browse, using the current
controller’s scoped abort and refresh invalidation. It cancels the root
request when that request is part of the interrupted Browse Refresh.
Already validated catalog and schema choices remain available. Completed
pages are reused within the still-mounted scope. Missing pages resume via
one bounded read when Browse is selected again, and explicit Refresh and
Retry retain their original behavior.

Oracle keeps Owner evidence, and S3 keeps bucket and approved-prefix
evidence. Those parent reads remain visible with their existing read states
when scope is still being established. The Browse Tables or Objects observer
is paused and its exact pending query is cancelled. This transition creates
no manual-cancellation marker. Oracle and S3 re-enter through their normal
bounded read. A previously explicit user cancellation still offers Retry.
Browse Inspector selection is cleared when leaving Browse.

Submitted Find and Verify continue to use immutable query keys, provider
budgets, observer unmount and session fencing. A Find row stores a serialized
tuple of complete, provider-native identity. Each render derives the resource
from current validated page data. A committed page that omits the selection
clears it. Inspector column reads and clipboard feedback are scoped to that
same resource identity. A confirmed 403/404 drops cached protected data
while preserving the denial on the exact mounted query. This prevents an
extra automatic read before operator action.

## D. Provider lifecycle

| Provider | Browse → Find or Verify | Return to Browse | Parent and late-response guarantees |
|---|---|---|---|
| Databricks | Cancel pending Browse tier and invalidate sequential Refresh before the mode update. | A missing read resumes within the existing budget. Completed parent pages remain available and the table Inspector requires a fresh selection. | Connection/catalog/schema remain within the same session. No late reply can continue Refresh or retry after abort. Budget remains 110 s per attempt, 130 s total, 95 s minimum before retry. |
| Oracle | Abort the exact pending Tables query and retire the Browse Inspector columns on unmount. | Tables loads via the normal bounded read for the same verified Owner. | A held list or column response stays out of the current mode. Native transport uses a 35-second timeout without automatic retry. |
| S3 compatible | Abort the exact pending Browse listing without setting the user-cancel marker. | Listing resumes in the active bucket and directory. Find and Browse retain different continuations. | Scope remains literal. Authorized Verify works outside the current directory. Late listing and exact results stay out of the current operation. |

Browser cancellation demonstrates that the application stopped observing.
The provider-specific bounds and cleanup requirements govern any remote
Databricks, Oracle or S3 work.

## E. Inspector and clipboard evidence

| Transition | Verified observation |
|---|---|
| Same key, new size and ETag | Selected row stays active. Inspector shows the fresh size and ETag. |
| Selected object omitted, then present again | Inspector and Copy clear. A third response cannot resurrect the cleared selection. |
| Contradictory duplicate, 401, 403 or 404 | Inspector hides previously valid evidence. Each completed protected refetch dispatches once. |
| Page/cursor switch | Prior selection clears even if the next page contains the same key. Browse and Find continuations stay separate. |
| Provider and session transitions | Held results abort and stay out of the new view. Unrelated active protected evidence survives same-session transitions. |
| Clipboard | Valid Copy writes a literal object key including spaces, plus, percent sequences and combining Unicode. An old click handler cannot dispatch after the resource unmounts. Pending success and rejection give no feedback to the new selection or revoked view. |
| Object and directory | Structured tuple binds resource kind as well as provider, connection and full parent/child identity. |

## F. Regression ledger

The Cloud worker used Debian 13, Node 24.22.3, Python 3.12.14 and Chromium
156.0.8078.79. Native SDKs came from the repository's hash-locked provider
file. PostgreSQL 17.12, Redis 8.0.2, RabbitMQ 4.0.5 and kubectl v1.37.0 used
disposable user-local packages. Socket-bound PostgreSQL used the documented
identity DSNs and `ML_REQUIRE_SERVING_RECOVERY=1`. Clean-up checked all
five service ports, including RabbitMQ distribution and EPMD.

The Backend-only rows executed at `845f786`. `git diff --exit-code
845f786 5fa46e2 -- src bootstrap deploy tests/ml frontend/src` verified
identical production and Python test inputs. The final frontend and browser
rows executed at `5fa46e2`. Temporary generated outputs were excluded.

| Check / command | Exit | Passed | Failed/errors | Skipped | Wall time |
|---|---:|---:|---:|---:|---:|
| `npm --prefix frontend run verify:codegen` (full) | 0 | — | — | — | 1 s |
| `npm --prefix frontend run typecheck` (full) | 0 | — | — | — | 7 s |
| `npm --prefix frontend run verify:codegen` (off) | 0 | — | — | — | 1 s |
| `npm --prefix frontend run typecheck` (off) | 0 | — | — | — | 7 s |
| `npm --prefix frontend run verify:codegen` (databricks) | 0 | — | — | — | 1 s |
| `npm --prefix frontend run typecheck` (databricks) | 0 | — | — | — | 7 s |
| `npm --prefix frontend run verify:codegen` (oracle) | 0 | — | — | — | 2 s |
| `npm --prefix frontend run typecheck` (oracle) | 0 | — | — | — | 6 s |
| `npm --prefix frontend run verify:codegen` (s3) | 0 | — | — | — | 1 s |
| `npm --prefix frontend run typecheck` (s3) | 0 | — | — | — | 7 s |
| `cd frontend && vitest run` (five discovery, client/UI and retry suites) | 0 | 95 | 0 | 0 | 6 s |
| `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 REQUIRE_PYTHON_SCHEMA_VERIFICATION=1 npm --prefix frontend test` (with `ML_PYTHON_BIN`) | 0 | 462 | 0 | 0 | 16 s |
| `npm --prefix frontend run build` | 0 | — | — | — | 6 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (default fixture) | 0 | 8 | 0 | 0 | 11 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (oracle fixture) | 0 | 3 | 0 | 0 | 4 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (s3 fixture) | 0 | 2 | 0 | 0 | 3 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (databricks fixture) | 0 | 2 | 0 | 0 | 3 s |
| `python -m pytest tests/test_boundaries.py -q` | 0 | 162 | 0 | 0 | 0.455 s |
| `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py -q` | 0 | 35 | 0 | 0 | 5.896 s |
| `python -m pytest tests/ml/catalog -q -rs` | 0 | 403 | 0 | 2 | 62.829 s |
| `python -m pytest` (NativeRuntime isolation, Oracle Table Verification, S3 Object Verification and S3 metadata encoding) | 0 | 196 | 0 | 0 | 36.163 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs` (SQLite) | 0 | 2750 | 0 | 39 | 311.406 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs` (PostgreSQL with Redis/RabbitMQ) | 0 | 2767 | 0 | 22 | 339.565 s |
| Local Docker Backend Stack | BLOCKED | — | — | — | — |
| Hosted exact-candidate Backend Stack | PENDING | — | — | — | — |

OpenAPI byte comparisons pass for the full, off, Databricks-only, Oracle-only
and S3-only exports. Local fixture exports are intentionally unverified for
release provenance. Runtime bytes were compared directly, and the export
tests validated their existing manifest and contract behavior.

Catalog skips are the two unenrolled private Oracle and S3 discovery fixtures.
The full SQLite and PostgreSQL suites match the previous 39 and 22 skips respectively.
The reasons are recorded by `-rs` in the private test logs. Both profiles skip approved
live providers, disposable MLflow, and stand-alone Backend Stack fixtures that were
unavailable for this task. SQLite additionally skips 15 PostgreSQL Identity
cases and two Identity/Serving TCP recovery cases. The PostgreSQL run executes those.

Vite reported its existing large-chunk advisory. An initial browser run at
`845f786` had one Oracle test failure because a substring label selected both
the form input and its region. The committed follow-up targets the textbox
role and exact accessible name, then reruns all four browser profiles. The first exploratory full Vitest run skipped
the optional Python schema assertion because `ML_PYTHON_BIN` was unset.
The final run required this assertion and browser-computed styles.

The focused runtime ledger covers both S3 and both Oracle disconnect
parameterizations, along with all eight NativeRuntime isolation cases.
The historical FIX02 recovery test passes in the focused and full Catalog
runs. The exact browser and contract-export fixtures released all nine
recorded loopback ports.

## G. Browser evidence

The candidate-bound ZIP, `IDE-PR05-FIX01-Chromium-screenshots.zip`, contains
30 screenshots and is downloadable in the originating Codex conversation. It contains actual PNGs
with SHA-256, viewport dimensions, fixture, tested candidate and Chromium
version. Desktop captures are 1280 × 720. The narrow capture uses a 390 × 844
viewport and is exported as a 390 × 2164 full-page screenshot. The ZIP SHA-256 is
`e0e42c6f50ad8cba5e35f8c32303dbb1d0fdbdd871dd264e5412cca41d131384`.
The original IDE-PR05 16-screenshot archive remains separately
available. Only synthetic views and test metadata are included. Raw
Playwright traces and fixture server logs are outside the archive.

| Operation | Fixture | Evidence inside candidate ZIP |
|---|---|---|
| Held Browse → Find → recovered Browse | Databricks-only | `databricks/fix01-databricks-browse-pending.png`, `databricks/fix01-databricks-find-active.png`, `databricks/fix01-databricks-browse-recovered.png` |
| Held Browse → Find → recovered Browse | Oracle-only | `oracle/fix01-oracle-browse-pending.png`, `oracle/fix01-oracle-find-active.png`, `oracle/fix01-oracle-browse-recovered.png` |
| Literal object identity and narrow viewport | S3-only | `s3/explorer-s3-verify.png`, `s3/explorer-narrow.png` |
| Provider transitions and existing acquisition boundary coverage | Mixed | `default/explorer-databricks-browse.png`, `default/explorer-cancelled.png` |

Both new scenarios fetch actual Management Browse responses. Playwright delays
their delivery, observes Chromium's failed request event on leaving Browse,
then attempts a late obsolete payload. Find succeeds on its actual
Management endpoint and Browse recovers on return, with no obsolete rows.
The selected synthetic fault-injection verifies browser behavior. F02
revalidation and clipboard races use deterministic mounted tests because
the production screen lacks an ambient revalidation control.

## H. Acceptance matrices

### FIX01 criteria

| ID | Status | Evidence |
|---|---|---|
| FIX-AC01 | PASS | Git ancestry includes `d0ca7b7` and `640f2fe`; master resolves to PR #97 merge. |
| FIX-AC02 | PASS | Held-tables, held-columns and sequential Refresh baseline failures in section B. |
| FIX-AC03 | PASS | Protected refetch changes size/ETag and removes selected objects in mounted reproduction. |
| FIX-AC04 | PASS | Protected tree diff, zero API expansion and byte comparisons in sections F and I. |
| FIX-AC05 | PASS | Mode ownership and admission/parent evidence rules in section C and updated guides. |
| FIX-AC06 | PASS | Mounted Databricks table → Find and column → Verify signals abort. |
| FIX-AC07 | PASS | Mounted sequential Refresh aborts Catalogs and emits zero further Schema/Table requests. |
| FIX-AC08 | PASS | Oracle table and column cancellation assertions and Oracle Chromium recovery. |
| FIX-AC09 | PASS | Both S3 transitions cancel the listing, retain directory, and resume on Browse. |
| FIX-AC10 | PASS | Mounted valid Databricks catalog/schema, Oracle owner and S3 bucket/prefix retain context. |
| FIX-AC11 | PASS | Mounted recovery for all three providers and Databricks/Oracle Chromium confirmations. |
| FIX-AC12 | PASS | Retryable late 503 plus five seconds of fake-clock advancement emits zero obsolete Databricks retries. |
| FIX-AC13 | PASS | Mounted deferred response scenarios and browser marker injection show no obsolete Inspector evidence. |
| FIX-AC14 | PASS | Unrelated protected dataset fixture stays cached through operation and capability changes in the same session. |
| FIX-AC15 | PASS | OperationResult stores serialized complete provider-native identity. |
| FIX-AC16 | PASS | Inspector consumes the selected record only from current valid query evidence. |
| FIX-AC17 | PASS | B's new 25-byte size and ETag replace the earlier 10-byte metadata. |
| FIX-AC18 | PASS | A/C replacement removes B and Copy. B returning on a later refetch leaves the Inspector empty. |
| FIX-AC19 | PASS | 401/403/404 and contradictory duplicate tests revoke Copy; capability and cancelled queries fence dispatch. |
| FIX-AC20 | PASS | Page, mode, provider, connection and session transitions tested with current and held responses. |
| FIX-AC21 | PASS | Kind-aware domain identity and S3 virtual-prefix browser navigation. |
| FIX-AC22 | PASS | Controlled completion of old clipboard success and rejection after selection and capability changes. |
| FIX-AC23 | PASS | Exact literal clipboard assertion and existing S3 Unicode/percent browser fixture. |
| FIX-AC24 | PASS | Focused Vitest includes all new mounted lifecycle and identity cases. |
| FIX-AC25 | PASS | Full Vitest and the 13 existing Chromium executions rerun. |
| FIX-AC26 | PASS | Additional Databricks-only and Oracle-only lifecycle Chromium cases with screenshots. |
| FIX-AC27 | PASS | Catalog, Runtime, contract suite, boundary and OpenAPI evidence in section F. |
| FIX-AC28 | BLOCKED | Local Docker storage below documented 16 GiB; hosted exact-candidate gate pending. |
| FIX-AC29 | PASS | Candidate provenance, evidence archive and both acceptance matrices delivered. |
| FIX-AC30 | PASS | IDE-PR04 AC47/FIX-AC34 and SITE obligations retained below. |

### Superseding IDE-PR05 matrix

| ID | Status | Candidate evidence |
|---|---|---|
| AC01 | PASS | Git fetch, merge receipt and exact base ancestry. |
| AC02 | PASS | Existing route verified with all 15 candidate Chromium executions. |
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
| AC30 | PASS | Mounted test advances Browse and Find separately and asserts no cursor crosses operations. |
| AC31 | PASS | Chromium expired-cursor injection and successful explicit first-page restart. |
| AC32 | PASS | Client URL encoding and literal Management object comparison/copy. |
| AC33 | PASS | S3 space, plus, percent and Unicode fixtures through real Management and clipboard. |
| AC34 | PASS | Provider-native metadata inspector in all four Chromium profiles. |
| AC35 | PASS | Existing Databricks mapping and Oracle native type/unsupported columns. |
| AC36 | PASS | S3 Inspector reports bytes, timestamp and opaque ETag. |
| AC37 | PASS | Shared metadata boundary and explicit version-discovery limitation. |
| AC38 | PASS | Clipboard readback for the three provider-native references. |
| AC39 | PASS | **Requalified.** Updated/removed evidence, 401/403/404, capability transition, and two late clipboard completions. |
| AC40 | PASS | Keyboard-focused Oracle browse, Enter submission and narrow no-overflow assertion. |
| AC41 | PASS | Existing Databricks retry constants and protected read wrapper, native 35-second/no-auto-retry path. |
| AC42 | PASS | **Requalified.** Mounted pending table/column/object signal checks and two browser mode transitions. |
| AC43 | PASS | **Requalified.** Deferred transports across provider, connection, scope, operation, new submission, session and capability boundaries. |
| AC44 | PASS | Existing mounted session/capability fences and browser logout/relogin and protected key regression. |
| AC45 | PASS | **Requalified.** Held Catalogs Refresh aborts with zero downstream Schema/Table requests; prior refresh mutex and duplicate protection pass. |
| AC46 | PASS | Real restricted Browser Verify, browser dependency/timeout cases and shared-runtime busy regression. |
| AC47 | PASS | Catalog-only workspace in actual discovery-only profiles. This is the IDE-PR05 criterion. |
| AC48 | PASS | Discovery-only request ledger asserts zero acquisition and business mutation requests. |
| AC49 | PASS | 462 Vitest cases pass, including all original 435 cases. |
| AC50 | PASS | 95 focused tests include the new mounted lifecycle and structured identity cases. |
| AC51 | PASS | All 13 previous Chromium executions repeated successfully. |
| AC52 | PASS | Both new mode-transition scenarios pass in Databricks-only and Oracle-only fixtures; 15 executions overall. |
| AC53 | PASS | 403 Catalog, 196 focused NativeRuntime/Oracle/S3 checks, and current SQLite and PostgreSQL full runs. |
| AC54 | PASS | Byte-identical Management and Prediction exports plus codegen/typecheck for all five profiles. |
| AC55 | BLOCKED | Local Docker capacity blocked; exact-candidate hosted Backend Stack pending. |
| AC56 | PASS | Candidate-linked evidence, screenshot archive and IDE-PR06 obligations recorded in this report. |

## I. Protected architecture

`git diff --exit-code 640f2fee HEAD -- src bootstrap deploy
.github/workflows tests/ml frontend/src/api frontend/package.json
frontend/package-lock.json` exited 0. Production Backend, API/auth
contracts, NativeRuntime, provider enrollment, acquisition and all historical
shared-runtime/FIX02 Python tests therefore have the same tracked inputs.
Cross-provider browser work reuses existing Management fixtures. The existing dependency lock and state-management library are retained. The prior frontend tests were
retained and only augmented.

## J. Remaining IDE-PR06 obligations

- **IDE_PR01_FIX02_CI_CLOSED** remains in force based on the historical qualification. The local isolation regression reran on FIX01.
- **IDE-PR04 AC47 / FIX-AC34 is BLOCKED.** Actual disposable TLS MinIO with a dedicated list-only principal remains mandatory. IDE-PR04 AC48 / FIX-AC35 passed for PR #97. These older results are independent of the current IDE-PR05 AC55 gate.
- Approved Databricks Warehouse, actual Oracle version/SQL/collation and remote Oracle cancellation remain open.
- Approved enterprise S3/MinIO identity and encoding convention, provider-enabled Compose, Kubernetes, and proxy/ingress compatibility remain open.
- **SITE_QUALIFICATION_PENDING.** Live and production release approvals remain outstanding.

Docker Engine 29.9.2 with VFS and Compose 2.40.3 was available. The Docker
data-root filesystem had about 214 MiB available, below the documented
16 GiB integrated acceptance preflight. No image builds or test deletions
were used to manufacture capacity. Candidate-bound hosted Backend Stack is
pending. Its authoritative outcome must come from the exact candidate's
JUnit, with zero failures, errors and skips.

## K. Git delivery

| Item | Value |
|---|---|
| Master baseline | `5d74b3c917457253cf9ffe1b87169c8df2e6906d` |
| Original feature baseline | `640f2fee704dfcee7b855e56c05d0aae6275d859` |
| Production fix and mounted tests | `845f7862b442561ce8ed580e30434f63eddfbd27` |
| Executable browser candidate | `5fa46e255980fea804e989070251ae47cc2ed15b` |
| Final delivery | Git commit containing this report. The pushed hash and clean status are recorded in the downloadable Git receipt supplied with delivery. |
| Remote | `origin/feature/ide-unified-data-explorer` |

The final report commit changes only documentation and `FILE-MANIFEST.json`.
Candidate verification checks executable paths against `5fa46e2`. The
delivery records exact branch ancestry through `git rev-list` and confirms
matching local and remote HEAD via `git ls-remote`.

| Path | Purpose |
|---|---|
| `frontend/src/features/data-discovery/CatalogExplorerPage.tsx` | Mode admission and preservation of confirmed parent scope. |
| `frontend/src/features/data-discovery/useCatalogExplorer.ts` | Databricks scoped suspension and invalidation of Refresh. |
| `frontend/src/features/data-discovery/NativeCatalogExplorer.tsx` | Oracle and S3 Browse observers paused by mode. |
| `frontend/src/features/data-discovery/useDiscoveryRead.tsx` | Separate pause and explicit Cancel; targeted retention of denial state. |
| `frontend/src/features/data-discovery/DiscoveryModes.tsx` | Find selection derived from current page; native parent read states remain visible. |
| `frontend/src/features/data-discovery/DiscoveryInspector.tsx` | Stable identity and synchronous clipboard invalidation at commit. |
| `frontend/src/features/data-discovery/discoveryOperations.ts` | Complete provider-native identity tuples. |
| `frontend/tests/dataDiscoveryUX04.test.tsx`, `frontend/tests/unifiedDataExplorerDomain.test.ts` | Deterministic mounted and identity regressions. |
| `frontend/e2e/native-source-discovery.spec.ts` | Databricks and Oracle browser lifecycle tests. |
| `docs/frontend/data-discovery-experience.md`, `docs/frontend/integration-contract.md` | Operation ownership, recovery and Inspector contract. |
| `IDE_PR05_FIX01_DISCOVERY_LIFECYCLE_DELIVERY_REPORT.md`, `FILE-MANIFEST.json` | Qualification report and generated manifest. |
