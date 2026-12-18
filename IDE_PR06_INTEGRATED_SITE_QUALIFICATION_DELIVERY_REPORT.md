# IDE-PR06 Integrated and Site Qualification Delivery Report

## A. Executive summary and candidate

**IDE_PR06_READY_FOR_REVIEW**

The backend regression candidate is `5a4e197d036156e6f8264cc00fef153f5553bbcf`,
Git tree `7bb973aaa6b1ca7a05ac15cf397f899c5c115128`. Final frontend and
browser evidence binds to `cfb49a6111e57a7e473c92e0469eb6af8a1abfc1`, tree
`65cf5ff5d7480eb7b57677ad046a7a3baa05759a`. The baseline is master `4aa53c7e618f04a50d9d99eafa420231ed8c633e`, the PR #98
merge. Its tree matches reviewed feature HEAD `be484e7c0a4a5e9cd7fbf1672eb9ef1594364de0`.

| Overlay | Actual disposition |
|---|---|
| Q0 Static | PASS on the candidate. |
| Q1 Controlled provider and component | PASS with three private live discovery cases separately classified. |
| Q2 Integrated | Browser PASS. Full Backend Stack, actual proxy, Compose runtime and actual disposable TLS MinIO are BLOCKED locally. |
| Q3 Reference Kubernetes | Offline PASS. Reference governed lifecycle, pod Training and provider runtime are BLOCKED. |
| Q4 Approved external | NOT_RUN. Approved fixtures and remote observation authority are required. |
| Q5 Enterprise site | BLOCKED. Target deployment, networking and authorization are pending. |
| Q6 Aggregation and approval | NOT_RUN. Existing exact-candidate hosted and protected SITE procedures apply. |

IDE-PR04 AC47 / FIX-AC34 stays **BLOCKED / NOT_RUN** and remains
independent of IDE-PR06 AC47, which concerns an enterprise DEV/Staging
deployment. Maintain **IDE_PR01_FIX02_CI_CLOSED** and
**SITE_QUALIFICATION_PENDING**.

## B. Environment and resource preflight

Cloud Debian 13, 5 CPUs, 33 GiB RAM with about 25 GiB available, no swap.
Node 24.22.3, npm 11.19.1, Python 3.12.14 and Chromium 156.0.8078.79.
Docker server/client 29.9.2, Compose 2.40.3, VFS data root under
`/home/dockerd/.local/share/docker`. Workspace and Docker data-root
parent filesystem reported **209 MiB** available and **1,671,381** free
inodes. The documented integrated floor is **16 GiB**. `docker system df`
showed 12 images (3.479 GB), zero containers, 29 local volumes and an
existing build cache. Existing host images were not enrolled for this
candidate. The isolated bridge probe returned errno 99
(`EADDRNOTAVAIL`) and released its network. Browser used fresh private
fixtures and unused loopback ports.

Full local contracts used private PostgreSQL 17.12, Redis 8.0.2 and
RabbitMQ 4.0.5, packaged from signed Debian indexes. Kustomize ran with
checksum-verified kubectl. Provider SDK installation used the existing
hashed package lock. No approved live Warehouse, Oracle or S3 discovery
fixture, approved Kubernetes target or enterprise operation was enrolled
in the local campaign. Hosted dispatch, compute upgrades and enterprise
deployment require separate authorization.

## C. Baseline coverage map and previous receipts

| Scope | Existing coverage / receipt | Remaining obligation and infrastructure |
|---|---|---|
| PR #97 | Backend run 50228312967 / job 154918083512 / artifact 17198651217. NativeRuntime 8/8, shared disconnect 4/4, both controlled encoding modes and historical FIX02 passed. Governed reference run 50228313007 and artifact 17197241466. | Actual TLS MinIO and site gate retained by the merge receipt. |
| PR #98 | Frontend run 50280046057 (job 155083742472), 462 tests in 37 files. Backend run 50280046078 (job 155089016750, artifact 17223105035), 2,733 passing, zero failed/errors/skipped and EBM live E2E. SQLite artifact 17218559488, PostgreSQL artifact 17219189979, Compose OpenAPI artifact 17223075292. | Five workflows passed with 12 successful jobs and 4 conditional skips for the prior reviewed tree. New candidate needs current artifacts. |
| PR #98 Kubernetes | Run 50280046132 / job 155083742724 / artifact 17221192287. Governed 12/12 and pod Training 7/7. | New candidate needs an eligible reference cluster and an approved provider deployment for runtime checks. |
| Browser and protected state | 43 mounted discovery tests, 19 unified domain tests, 15 actual Management fixture executions previously reported. | Refresh/revocation coverage, React synchronization, durable accessible visual and request evidence. Existing Playwright and real local Management fixture. |
| Provider evidence | Existing Compose generation, image/SDK provenance helpers, Nginx and MinIO runner, Oracle/S3 opt-in Browse, Databricks opt-in acquisition. | Actual TLS MinIO, candidate images, live Lookup/Search for each provider, warehouse/collation/version/audit and enterprise ingress. Dedicated read-only test grants and approved remote test data. |
| Site and release | Existing offline kube tests, live observer, Q0–Q6 overlay and MQR G01–G30. | Approved target context/namespace, immutable Backend and Serving references, enforced Secret and egress boundaries, exact FULL receipt and owner release approval. |

The prior PR #98 receipt closed IDE-PR05 AC55 / FIX-AC28 and records
56/56 and 30/30 for the reviewed tree. PR #97 retained IDE-PR04 48/49
and FIX01 35/36. These receipts provide provenance for the baseline.

## D. Architecture and changed files

- `frontend/tests/dataDiscoveryUX04.test.tsx` delivers scheduled Query
  observer notifications inside React `act()`, settles deferred cleanup and
  adds a deterministic metadata freshness and policy denial regression.
- `frontend/e2e/native-source-discovery.spec.ts` captures disabled and denied
  views and records Catalog-only requests without query strings.
- `tests/ml/catalog/test_native_discovery_sdk.py` extends opt-in service
  fixtures for actual Warehouse, Oracle and S3 Browse/Lookup/Search.
  `scripts/verify_ml_acceptance.py` classifies only the additional Databricks
  live node ID beside the existing external provider nodes. Ordinary internal
  acceptance retains its zero-skip requirement.
- `scripts/qualify_provider_compose_runtime.py` retains the integrated
  initializer/verifier and accepts immutable MinIO and MC references for
  strict diagnostics. The runner compares observed server config ID, records
  versions and verifies literal identities, IAM denials and cursor boundaries.
  `tests/ml/init_setup/test_qualify_provider_compose_runtime.py` checks the
  revised evidence contract with controlled mock transport.
- Deployment guides, the operator checklist, this report and the sanitized
  browser archive supplement the existing evidence formats. Git tracks the
  archive so independent reviewers with repository access can download it.

The `src/`, `bootstrap/`, `frontend/src/`, `deploy/`, workflows, dependency
locks and existing provider SDK versions match the PR #98 baseline. Management
routes, discovery IAM/policy, process-local cursors, NativeRuntime and the
acquisition and ML boundaries retain their existing implementations.

## E. Q0/Q1 ledger

Backend candidate `5a4e197` and final frontend candidate `cfb49a6`. Start/completion dates and individual digests
are available in the qualification ledger. The underlying JUnit and
runner outputs remain in the private evidence directory. Init identified one
test formatting difference. Commit `65d0d644b5ab3cf96b39e70389f8e7818980a9c6`
applies that layout change with an identical Python AST, and adds the handoff
and archive. All 20 affected verifier tests and the Init, documentation and
manifest checks passed at that follow-up. Production and tooling source bytes match `5a4e197`. A later
browser-only commit captures the full Oracle denial view, including the
message below the desktop fold. All four browser fixtures and the entire
frontend suite ran again against that final build.

| Gate / command | Exit | Passed | Failed / errors | Skipped | Duration |
|---|---:|---:|---:|---:|---:|
| `npm --prefix frontend test` (required Python schema and Chromium style checks) | 0 | 463 | 0 | 0 | 16.00 s |
| `npm --prefix frontend run build` | 0 | — | — | — | 7.00 s |
| `npm --prefix frontend run verify:codegen` (full) | 0 | — | — | — | 1.00 s |
| `npm --prefix frontend run typecheck` (full) | 0 | — | — | — | 7.00 s |
| `npm --prefix frontend run verify:codegen` (off) | 0 | — | — | — | 1.00 s |
| `npm --prefix frontend run typecheck` (off) | 0 | — | — | — | 7.00 s |
| `npm --prefix frontend run verify:codegen` (databricks) | 0 | — | — | — | 2.00 s |
| `npm --prefix frontend run typecheck` (databricks) | 0 | — | — | — | 7.00 s |
| `npm --prefix frontend run verify:codegen` (oracle) | 0 | — | — | — | 2.00 s |
| `npm --prefix frontend run typecheck` (oracle) | 0 | — | — | — | 7.00 s |
| `npm --prefix frontend run verify:codegen` (s3) | 0 | — | — | — | 1.00 s |
| `npm --prefix frontend run typecheck` (s3) | 0 | — | — | — | 7.00 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (default) | 0 | 8 | 0 | 0 | 11.00 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (oracle) | 0 | 3 | 0 | 0 | 5.00 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (s3) | 0 | 2 | 0 | 0 | 4.00 s |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e` (databricks) | 0 | 2 | 0 | 0 | 3.00 s |
| `python -m pytest tests/ml/catalog tests/test_boundaries.py -q -rs` | 0 | 565 | 0 | 3 | 70.20 s |
| `python -m pytest` (focused NativeRuntime, Oracle, S3 and TLS suites) | 0 | 196 | 0 | 0 | 38.05 s |
| `python -m pytest tests/ml/init_setup tests/ml/test_acceptance_failures.py -q -rs` | 0 | 221 | 0 | 0 | 26.58 s |
| `python -m pytest` (OpenAPI contract and HTTP export) | 0 | 35 | 0 | 0 | 6.43 s |
| `python -m pytest tests/ml/k8s tests/k8s -q -rs` (offline) | 0 | 321 | 0 | 1 | 70.84 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs` (SQLite) | 0 | 2753 | 0 | 40 | 315.16 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs` (PostgreSQL) | 0 | 2770 | 0 | 23 | 367.49 s |
| `python scripts/check_boundaries.py` | 0 | — | — | — | 1.00 s |
| `python scripts/check_deployment.py` | 0 | — | — | — | 1.00 s |
| `python scripts/check_ingestion.py` | 0 | — | — | — | 0.00 s |
| `python scripts/check_k8s.py` | 0 | — | — | — | 1.00 s |
| `python scripts/check_k8s_acceptance.py` | 0 | — | — | — | 0.00 s |
| `python scripts/check_training_runtime.py` | 0 | — | — | — | 0.00 s |
| `python scripts/check_serving_runtime.py` | 0 | — | — | — | 0.00 s |
| `python scripts/check_ebm_typing.py` | 0 | — | — | — | 2.00 s |
| `python -m pyflakes` (Bootstrap, source and changed qualification modules) | 0 | — | — | — | 0.00 s |
| `python scripts/check_init.py` (after handoff) | 0 | — | — | — | 1.00 s |
| `python scripts/check_docs.py` (after handoff) | 0 | — | — | — | 0.00 s |
| `python scripts/update_manifest.py --check` (handoff manifest) | 0 | — | — | — | 0.00 s |
| `python -m pytest tests/ml/init_setup/test_qualify_provider_compose_runtime.py -q` | 0 | 20 | 0 | 0 | 0.06 s |

The three opt-in Catalog skips reflect unenrolled Databricks, Oracle and S3
fixtures. Full contract skips retain the historical fixture requirements,
with one additional opt-in Databricks discovery case. SQLite additionally
excludes the PostgreSQL Identity and Serving TCP recovery cases. The
PostgreSQL profile used isolated Identity DSNs and required Serving TCP
recovery. Temporary services were scoped to the candidate and cleaned up.

The selected lock and installed packages are `oracledb==3.4.2`,
`boto3==1.42.42`, `botocore==1.42.42`. Full native controlled
regression includes all eight runtime isolation tests, both Oracle and
both S3 disconnect cases and both encoding TLS roundtrips. The full Catalog
suite includes both historical FIX02 recovery cases.

Full, disabled, Databricks-only, Oracle-only and S3-only Management and
Prediction export pairs match byte-for-byte under identical local
profiles. Code generation and typecheck pass for each profile. Local
contract export is candidate-linked engineering evidence, with fixture
release provenance explicitly marked unverified.

## F. Browser and frontend lifecycle

- **Q01 React synchronization**. The baseline mounted file passed 43 tests
  while emitting 26 `act()` diagnostics. Those warnings occurred because
  TanStack Query scheduled notifications outside the existing React call
  during deterministic polling and deferred cleanup. The revised suite
  uses the normal notification timing with test-local React batching and
  runs 44 tests without those warnings. The full candidate frontend runner
  reports no escaped `act()` warnings.
- **Q02 Freshness**. The mounted test starts with an observed column and
  valid Copy. A Browse→Find→Browse transition reuses valid table evidence
  without a new table read and clears the Inspector selection. Explicit
  Refresh shows changed metadata, a fresh filtered page removes the old
  table and Copy, and a later 403 withholds the workspace. The test asserts
  request counts and no Column read after the selected table is removed.
  Existing tests exercise held refresh and connection/provider/session
  transitions. Remote policy becomes observable on the next authorized
  read. This does not change the decision to reuse mounted Browse pages.
- **Q03 Browser**. Mixed 8, Oracle-only 3, S3-only 2 and Databricks-only 2.
  These use Chromium and the actual Management HTTP factory with synthetic
  upstream providers. Held or injected requests exercise UI races, not
  remote shutdown or live enterprise compatibility. Catalog-only requests
  permit only metadata/platform GETs apart from identity, and directly
  probe absent ingestion routes in the dedicated native profiles.
  Mixed tests also exercise session replacement and distinct authorized
  ingestion actor workflows.

The candidate-bound [browser archive](docs/deployment/evidence/ide-pr06-chromium.zip)
contains 25 lossless screenshots, 15 scenario entries and 8 sanitized
request ledgers (SHA-256
`5e4c88182627ad548624d2ea9b177ab7429594d7ee4b246a13388b5733325113`).
It includes desktop and narrow layouts, disabled/denied states, incomplete
results, cancellation and recovery. Fixtures were stopped and all nine
Management/export loopback ports released.

## G. Nginx proxy and provider Compose

The supported `python -m scripts.qualify_catalog_runtime --output $EVIDENCE_DIR/catalog-runtime.json` command exited 1 at preflight with `IMAGE_UNAVAILABLE` for its default unprivileged Nginx image. The independent owned bridge network probe also returned `EADDRNOTAVAIL` on the address the runner binds. Cleanup released the probe network. The runtime report is a preflight failure and contains zero proxy scenarios. An eligible host must preload the default image and allow binding on its Docker bridge.

The existing proxy runner includes Databricks route, ordinary Management
timeout, policy revocation, and cancellation exercises. Native HTTP disconnect
and capacity recovery executed in the controlled suite. They still need
candidate evidence through actual proxy and reference runtime deployment.
The existing Compose model and Runtime verifier tests cover configuration,
private file modes, disabled profiles and mount/isolation validation. Live
Compose, candidate image provenance, actual container identity and roles
remain blocked by storage.

## H. Actual Disposable TLS MinIO

**Q04 follow-up / IDE-PR04 AC47 / FIX-AC34 / IDE-PR06 AC32 — BLOCKED.**
No disposable provider server or candidate Backend image ran. The measured
209 MiB free is below the 16 GiB preflight. No MinIO/MC immutable image,
server version, actual IAM, TLS wire or runtime cleanup receipt is claimed.

The extended runner supports separate digest-pinned server and Client images.
It records observed image IDs and versions, verifies form-style wire data
before enrollment, tests list-only IAM with dedicated fixture identities
and checks all three actual Management operations. Browse and Search
continuations, cross-operation rejection, combining Unicode, encoded root,
marker/virtual directory and unauthorized-sibling evidence are checked in
the runner. The local mock and controlled TLS results are Q1 evidence.

## I. Actual external provider qualification

| Provider | Q4 status | Evidence still required |
|---|---|---|
| Databricks | NOT_RUN | Approved dedicated discovery identity and Warehouse. Live Browse, exact match, literal underscore Search, bounded operation and provider-side audit. |
| Oracle | NOT_RUN | Approved TCPS trust, actual version/grants and collation, live Owner/Table/Column, Lookup and Search. Remote Oracle cancellation needs independent operator observation. |
| Enterprise MinIO / AWS S3 | NOT_RUN | Separate approved fixture for each enrolled target. IAM isolation and TLS, recorded wire encoding, actual literal Browse/Lookup/Search and continuation. |

The [private fixture inventory](docs/deployment/multi-source-integrated-qualification.md#external-live-provider-operator-handoff-q4)
documents mandatory fixture fields. Ordinary acceptance deselects this
separate live suite according to the existing runner boundary.

## J. Kubernetes reference and enterprise site

**Q05 follow-up**. Offline foundation, Kustomize, site generation and
provider verifier regression ran. One admission API test skipped because
an explicitly enrolled disposable API server was unavailable. Candidate reference governed lifecycle
12/12, pod Training runtime 7/7 and actual provider workload evidence
remain blocked without a suitable approved cluster and candidate images.
Private Secret projection, UID/GID, replicas, workload provenance and CNI
enforcement require runtime observation. The prior PR #98 cluster
evidence remains baseline only. The operator checklist covers authorized
DEV/Staging enrollment, rollout, complete DNS/TLS/Ingress browser path and
separate negative egress checks. A single-node exercise would qualify only
its reference topology.

## K. Policy, cancellation and rollback

Controlled Catalog tests verify before/after-read policy checks and
scoped revocation while native reads are held. NativeRuntime tests verify
the default two-slot shared capacity, 30 s Backend budget and 256 KiB
response boundary through existing tests, with physical local cleanup
checked independently of browser cancellation. Controlled cursor tests
verify replacement of the S3 discovery runtime and operation/actor/scope
isolation. Site-level routing across replicas and actual workload
replacement remain open. The ordered atomic policy replacement,
immutable Secret rollout, scoped disable/restart and retained acquisition
procedure are linked in the operator checklist. Approved target-site
rollback execution remains pending.

## L. Hosted candidate and evidence controls

PR #98's four conditional skips stay classified as skips.
`databricks-live` requires a dispatch with `qualify_databricks`.
`shared-runtime-browser` and `public-runtime-lifecycle` accept
`inputs.full` or their respective direct dispatch flags.
`training-runtime-comparison` requires a direct dispatch with
`qualify_training_runtime`. None were enrolled for this task. Owner-authorized
FULL uses the exact feature ref and SHA, and SITE requires an approved
external evidence origin, matching FULL ledger, and protection checks.
The existing call graph and MQR gates remain authoritative.

**Q06 CI tooling**. Relevant workflow definitions still use
`actions/checkout@v4`, `actions/setup-python@v5`, `actions/setup-node@v4`,
`actions/upload-artifact@v4` and `actions/download-artifact@v4`. The PR #98
receipt reports the runner migration from Node 20-targeted actions to Node 24
execution. Scoped maintenance should verify checked-in action metadata,
runner minimums and supported Node 24 releases for each action, retain
dependency caches and verify artifact name, digest, upload and download
semantics across STANDARD/FULL/SITE. No workflow condition or warning
handling was changed in this candidate.

The candidate ledger records local execution only. It does not issue a
protected release receipt. The Git receipt confirms selected tree,
final SHA, remote verification and executable equality.

## M. Acceptance matrix

| ID | Status | Candidate evidence |
|---|---|---|
| AC01 | PASS | Latest origin/master resolves to PR #98. Its tree matches reviewed feature HEAD. |
| AC02 | PASS | Storage, inode, Docker, Chromium, CPU/RAM and bridge preflights captured. |
| AC03 | PASS | PR #97 and #98 merge receipts retained, including previous conditional skips and independent MinIO gate. |
| AC04 | PASS | Q0–Q6 overlay, MQR G01–G30, workflows and release authority retained. |
| AC05 | PASS | Protected source, deploy and dependency diffs are empty. |
| AC06 | PASS | Full Vitest passes all 463 cases and 37 files with computed-style and Python schema checks. |
| AC07 | PASS | SQLite and PostgreSQL full contract results in section E. |
| AC08 | PASS | Catalog and boundary suites plus controlled SDK/TLS and native isolation. Three external discovery opt-ins skipped. |
| AC09 | PASS | Both historical FIX02 witnesses and all eight NativeRuntime cases in candidate JUnit. |
| AC10 | PASS | Oracle Lookup and Search disconnect, S3 Lookup and Search disconnect. |
| AC11 | PASS | Strict-percent and form-url-encoded controlled TLS cross-operation roundtrips. |
| AC12 | PASS | All five profile pairs byte-identical and all five codegen/typecheck pass. |
| AC13 | PASS | Baseline 26 act diagnostics. Candidate mounted and full frontend runs show zero. |
| AC14 | PASS | Deterministic test updates columns, clears filtered selection and Copy, and fails closed on fresh 403. |
| AC15 | PASS | Mixed Management browser, eight scenarios. |
| AC16 | PASS | Databricks-only Management browser, two scenarios. |
| AC17 | PASS | Oracle-only Management browser, three scenarios. |
| AC18 | PASS | S3-only Management browser, two scenarios. |
| AC19 | PASS | Mounted lifecycle and Inspector tests plus actual resumed Browse after held requests in Databricks/Oracle browsers. |
| AC20 | PASS | Eight sanitized request ledgers and Catalog-only fixture assertions. Native-only forbidden acquisition endpoints return 404. |
| AC21 | PASS | Git-accessible sanitized archive includes 25 lossless screenshots, 15 scenarios and capture hashes. |
| AC22 | BLOCKED | Default Nginx image unavailable locally. Owned bridge network additionally fails bind with errno 99. No proxy scenario executed. |
| AC23 | BLOCKED | 209 MiB available against 16 GiB floor. No provider-enabled candidate image built. |
| AC24 | BLOCKED | Disposable TLS MinIO not started because candidate image/run preflight was blocked. |
| AC25 | BLOCKED | Immutable MinIO/MC support verified under controlled tests. Real image and version observation needs the server run. |
| AC26 | BLOCKED | Provisioning, list-only discovery and acquisition separation is encoded. Actual IAM server enforcement not run. |
| AC27 | BLOCKED | Both controlled encodings pass. Disposable server wire encoding awaiting actual MinIO. |
| AC28 | BLOCKED | Controlled cross-operation identity checks pass. Actual TLS MinIO read sequence not run. |
| AC29 | BLOCKED | Controlled marker, sibling, pagination and cursor checks pass. Actual TLS MinIO not run. |
| AC30 | BLOCKED | 221 initializer/verifier/acceptance tests pass. Running Compose roles need candidate image and storage. |
| AC31 | BLOCKED | Owned browser, bridge and PostgreSQL/Redis/RabbitMQ cleanup passed. No disposable provider runtime ran to verify its teardown. |
| AC32 | BLOCKED | IDE-PR04 AC47 / FIX-AC34 remains an independent actual server gate. |
| AC33 | NOT_RUN | No enrolled external Databricks discovery identity or Warehouse. |
| AC34 | NOT_RUN | Opt-in Databricks live Browse/Lookup/Search fixture awaits approved data. |
| AC35 | NOT_RUN | No authorized Oracle TCPS fixture, server/version or granted audit access. |
| AC36 | NOT_RUN | Opt-in Oracle Browse/Lookup/Search awaiting live fixture and collation evidence. |
| AC37 | NOT_RUN | Actual Oracle database session cancellation needs independent operator observation. |
| AC38 | NOT_RUN | No approved enterprise S3 or MinIO IAM and TLS fixture. |
| AC39 | NOT_RUN | Opt-in enterprise Browse/Lookup/Search and actual wire encoding remain unenrolled. |
| AC40 | NOT_RUN | Approved provider-side separate identities, scoped audit and actual least privilege evidence outstanding. |
| AC41 | PASS | Offline Kubernetes cases pass. Explicitly opted-in API admission server was separately skipped. |
| AC42 | BLOCKED | Reference cluster and build capacity unavailable. PR #98's governed 12/12 remains historical. |
| AC43 | BLOCKED | Reference cluster and build capacity unavailable. PR #98's pod Training 7/7 remains historical. |
| AC44 | NOT_RUN | Approved site context/namespace, role image digests and replica observations required. |
| AC45 | NOT_RUN | Offline Secret and verifier cases passed. Real projections and workload isolation await site. |
| AC46 | PASS | Offline policy tests pass. Required rules, broader-egress proof and actual CNI enforcement remain explicitly distinct and no site enforcement is claimed. |
| AC47 | BLOCKED | No approved DEV/Staging target or deployment authorization. |
| AC48 | BLOCKED | Enterprise DNS/TLS/Ingress and browser routing have not been enrolled. |
| AC49 | BLOCKED | Controlled process replacement and browser invalid-cursor recovery pass. Actual Management replica routing/replacement awaits site. |
| AC50 | BLOCKED | Controlled revocation tests pass. Actual policy rollout and approved site rollback remain outstanding. |
| AC51 | BLOCKED | Below integrated Docker storage floor. Exact candidate Full Backend Stack plus EBM JUnit pending owner-authorized execution. |
| AC52 | BLOCKED | Four historical conditional skips and current conditions classified correctly. Applicable hosted/live gates were not executed. |
| AC53 | PASS | Affected actions and supported maintenance path recorded. Workflows unchanged. |
| AC54 | PASS | Candidate and evidence digests, local JUnit, request/visual artifacts and explicit unexecuted gates recorded. |
| AC55 | PASS | MQR workflow semantics, G01–G30 and independent owner approval retained. |
| AC56 | PASS | Delivery separates code review, integrated-provider and site evidence with individual statuses. |

## N. Remaining blockers and owner handoff

- Use a host meeting the integrated Docker capacity floor and able to bind
  the test bridge address. Build the exact candidate image and preload
  approved immutable MinIO/MC artifacts. Execute actual proxy, Compose
  runtime, MinIO and Backend Stack with saved JUnit and JSON.
- Enroll the three dedicated provider fixtures and approved audit
  procedures. Perform the reference and enterprise runtime stages through
  the existing workflows and the [standalone site checklist](docs/deployment/ide-site-qualification-checklist.md).
- Submit any owner-approved exact-candidate FULL and SITE evidence through
  the existing workflow and site controls. Separate production approval,
  DMA runtime integration and protected release decisions remain under
  their existing owners.

## O. Decision

**IDE_PR06_READY_FOR_REVIEW**. Controlled engineering and candidate browser
verification passed. Actual MinIO, integrated runtime and enterprise site
qualification remain open. **SITE_QUALIFICATION_PENDING**.

## P. Git delivery and artifact accessibility

Branch `test/ide-multi-source-qualification`, baseline
`4aa53c7e618f04a50d9d99eafa420231ed8c633e`. The final report and manifest
commit preserve the executable frontend candidate
`cfb49a6111e57a7e473c92e0469eb6af8a1abfc1`. Git confirms tooling and
production code equality against the Backend candidate `5a4e197`. The
post-format AST comparison and verifier retest cover the one formatting
difference in a Python test. The
Git receipt accompanying final delivery records the exact final HEAD and
its matching remote ref. The screenshot archive is downloadable from the
pushed branch. Private evidence contains local logs, original JUnit and
sanitized runner JSON. A PR, merge, release tag and additional hosted
dispatch were outside the authorized delivery.
