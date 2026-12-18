# IDE-PR06-FIX01 Qualification Coverage Delivery Report

## A. Executive summary

The existing `test/ide-multi-source-qualification` branch was advanced from
`2bc2538f76eebbcc37393e75fa194c6cb5bd2ec4`. Its master base is PR #98 merge
`4aa53c7e618f04a50d9d99eafa420231ed8c633e`. The tested executable
candidate is `aa7ed2539c10ce83f74213784c79d5c595536af3`, tree
`df1b8c8bd3f177f872ce08293c173ed25cc5e2e5`.

F01 adds nine mandatory Oracle and S3 scenarios to the existing Nginx
runner. F02 adds authorization checks for an existing MinIO discovery object,
an eight-context cursor rejection matrix, and a Catalog-only stage following
the existing Compose acquisition stage. The review found gaps in qualification
coverage. This work did not establish a production runtime defect.

The local actual Nginx execution stopped at image preflight, and a separate
owned bridge probe returned `EADDRNOTAVAIL`. Docker storage was below the
16 GiB floor. Actual disposable TLS MinIO, the provider-enabled and Catalog-only
Compose stages, reference Kubernetes and Full Backend Stack remain blocked
locally. The historical IDE-PR04 AC47 / FIX-AC34 gate is still open, and
enterprise site qualification remains pending.

## B. Baseline characterization

The baseline includes `5a4e197d036156e6f8264cc00fef153f5553bbcf`,
`65d0d644b5ab3cf96b39e70389f8e7818980a9c6`,
`cfb49a6111e57a7e473c92e0469eb6af8a1abfc1` and
`2bc2538f76eebbcc37393e75fa194c6cb5bd2ec4`. Git ancestry and the remote
references were checked before editing.

| Finding | Runner at baseline | Missing evidence | Baseline witness |
|---|---|---|---|
| F01 | `qualify_catalog_runtime.execute_qualification` and `_execute_scenarios` mounted Databricks in disposable Management. Gateway and Nginx had separate listeners. The allowlist contained the eleven legacy IDs below. | No NativeCatalog enrollment, Oracle or S3 routes, shared native child saturation, native disconnect/timeout recovery or native policy replacement through the proxy. | Static route and manifest inspection. The baseline's legacy-only manifest cannot fulfill the new native manifest. |
| F02-A | `_setup_disposable_tls_minio` listed the discovery scope, denied a sibling, denied HEAD on an acquisition sample and denied version listing. | HEAD and GET denied against the same existing object legitimately listed by the discovery principal. Access to an existing discovery object and the acquisition sample are distinct permissions. | The baseline SDK probe logic accepted a controlled reader with permission to HEAD and GET the existing discovery object. |
| F02-B | `_verify_minio_discovery` checked Browse and Search pagination and Browse-to-Search replay. | Search-to-Browse and changed literal prefix, limits, authorized directories and a second actor with the same scope. | The baseline verifier passed controlled transports that accepted Search-to-Browse, changed Search prefix or cross-actor replay. |
| F02-C | The initializer generated the integrated profile and the real manager exercised discovery with `ml.catalog.read` and `ml.source.manage`. | A discovery-only initializer selection, actual mutually isolated stages, least-privilege Identity actor, runtime acquisition flags/routes/workloads/mount absence and before/after business-state evidence. | Static provisioner, initializer, Compose and API inspection. The baseline had no stage result or guard for this profile. |

The baseline negative-control command was `python legacy-negative-control.py`
using the private harness and the reviewed runner obtained with
`git show 2bc2538:scripts/qualify_provider_compose_runtime.py`. It returned
exit 0 after observing all four false positives above. Inputs were controlled
responses. Neither this experiment nor the static inspection exercised a real
proxy or provider.

The PR #97 and PR #98 receipts are retained in the preceding reports.
PR #98's Backend result was 2,733 passing cases with zero failures, errors
and skips. Its 12/12 governed and 7/7 pod Training results are historical.
The PR06 pre-FIX01 estimate of roughly 2,736 tests is a planning baseline.
This candidate's Backend Acceptance total will come from its actual JUnit.

## C. Architectural correction

- The existing Nginx container, rendered configuration verification, disposable
  bridge, Gateway and Management harness remain the entry point for actual proxy
  qualification. Management enrolls production NativeCatalog, OracleDiscovery,
  S3Discovery, policy evaluation, HTTP routes and one shared production
  NativeRuntime. The four qualified paths are Oracle `table` and
  `tables/search`, and S3 `object` and `objects/search`, under
  `/mgmt/api/v1/catalog/native/{provider}/{connection}/`.
- External provider fetches use controlled module-level, spawn-compatible
  callables. Private marker files associate child starts with the owned process
  set. Disconnect validation closes an actual client socket. Before using
  recovered capacity the runner checks that the cancelled child physically
  exited, while the peer remains active. The production defaults are two
  slots, 30 seconds and 262,144 bytes. An independently constructed shared test
  runtime has a five-second deadline for deterministic timeout observations.
- MinIO still provisions fixture, acquisition and discovery principals
  separately. The pinned SDK uses verified TLS. The authorized ListObjectsV2
  wire observation precedes verified form-style enrollment. The discovery
  principal's content and version permission is tested against existing
  objects using denial responses. An unexpected GET success closes the body
  without reading and fails the campaign.
- The real Catalog-only actor is provisioned via the public Identity API.
  The runner checks effective permissions, uses the official initializer
  with discovery-only capabilities and explicitly sets
  `ML_INGESTION_ENABLED=false` in its disposable runtime override. The same
  owned Compose project removes the earlier Management and acquisition
  worker, retains its database and MinIO fixture, and creates a new
  Management container. Candidate image, source revision, flags, private
  file permissions, actual mount destinations and running workload
  inventory are rechecked.
- The proxy runner requires every unique scenario and mandatory worker
  evidence before PASS. The provider report requires the integrated,
  Catalog-only and disposable-provider results and verified teardown.
  Diagnostic fields carry bounded categories, role names and status
  assertions. Raw cursor strings, credentials and provider bodies are
  excluded.

## D. Proxy scenario ledger

Every native row below passed in the controlled TCP campaign
`test_native_scenarios_over_controlled_tcp_without_nginx`, on the executable
candidate in section A. That suite used the real Management route stack and
spawned children. It added fixture response headers for the controlled
topology. **Actual Nginx status for each row is BLOCKED.** The preflight JSON
has zero executed scenarios, 20 missing IDs, `rendered_nginx_verified=false`,
no observed image ID and zero remaining children. Its CLI returned 1
with `failure_stage=preflight` and `error_category=IMAGE_UNAVAILABLE`.

| Required scenario ID | Asserted observation | Controlled result |
|---|---|---|
| `route_isolation_and_local_connections` | Management/Gateway route separation and local connection enumeration. | Legacy runner and regression retained. |
| `fast_query_1s` | Fast Databricks metadata read. | Legacy runner and regression retained. |
| `slow_query_15s` | Slow metadata read with Management responsiveness. | Legacy runner and regression retained. |
| `cold_start_45s` | Existing Catalog upstream timeout allowance. | Legacy runner and regression retained. |
| `cold_start_60s` | Existing Catalog upstream timeout allowance. | Legacy runner and regression retained. |
| `ordinary_mgmt_30s_timeout_preserved` | Ordinary Management proxy timeout preserved. | Legacy runner and regression retained. |
| `capacity_saturation` | Existing Databricks capacity and concurrent responsiveness. | Legacy runner and regression retained. |
| `hard_timeout_2s` | Existing short-deadline Databricks case. | Legacy runner and regression retained. |
| `capacity_recovery_after_timeout` | Existing Databricks recovery. | Legacy runner and regression retained. |
| `mid_query_policy_revocation` | Existing Databricks mid-query policy gate. | Legacy runner and regression retained. |
| `client_cancellation_mid_query` | Existing Databricks client disconnect. | Legacy runner and regression retained. |
| `native_route_admission_and_isolation` | Oracle and S3 advertised and readable, missing/invalid auth rejected, denied scope dispatches no child, Gateway returns 404 and security headers present. | PASS |
| `native_shared_capacity_saturation` | Two physical children, responsive ordinary Management, third native request returns 429 `CAPACITY_EXCEEDED` and dispatches no child. | PASS |
| `oracle_lookup_disconnect` | Oracle Lookup child physically exits after disconnect. S3 peer remains active, another read succeeds before release and the peer then completes. | PASS |
| `oracle_search_disconnect` | Oracle literal-prefix Search with the same child, peer, slot and recovery observations. | PASS |
| `s3_lookup_disconnect` | S3 exact-key child physically exits after disconnect. Oracle peer remains active, recovery read succeeds and the peer then completes. | PASS |
| `s3_search_disconnect` | S3 scoped Search with the same child, peer, slot and recovery observations. | PASS |
| `oracle_native_timeout_recovery` | Held Oracle read returns typed 504 `CATALOG_TIMEOUT`. Physical child exit precedes the successful recovery read. | PASS |
| `s3_native_timeout_recovery` | Held S3 read returns typed 504 `CATALOG_TIMEOUT`. Physical child exit precedes the successful recovery read. | PASS |
| `native_policy_revocation` | Live Oracle worker observes the fixture boundary. Policy replacement denies the final response, leaks no metadata and restores the child baseline. | PASS |

Separate negative controls reject missing scenario rows, child start,
physical exit, peer preservation, correct capacity error or cleanup.
Interruption, missing image and teardown failure remain visible. Child
exit evidence concerns the local process in this topology. Oracle database
session cancellation remains an operator-qualified site boundary.

## E. MinIO IAM and cursor ledger

The credential and IAM tests used controlled responses. Actual disposable
TLS MinIO image ID, manifest, server and MC versions, IAM results and wire
convention remain unobserved on this candidate. The runner requires approved,
preloaded digest-pinned MinIO and MC images, checks their actual observed
image IDs and records versions at runtime.

| Provider probe, all under the discovery principal | Required result | Controlled result |
|---|---|---|
| ListObjectsV2, approved scope and existing discovery object | Success and exact expected key in the response. | PASS. Missing object control fails. |
| ListObjectsV2, unauthorized sibling | 403 `AccessDenied`. | PASS. Unexpected success fails. |
| HeadObject, same existing discovery object | 403 `AccessDenied` or the SDK's bodyless HEAD code `403`. | PASS. 404, unexpected success and wrong denial semantics fail. |
| GetObject, same existing discovery object | 403 `AccessDenied`. | PASS. Unexpected body is closed without reading and the verifier fails. |
| HeadObject, acquisition-only sample | 403 authorization denial. | PASS. Original assertion retained. |
| ListObjectVersions, approved discovery prefix | 403 `AccessDenied`. | PASS. Unexpected success fails. |

Transport exceptions, wrong denial codes and missing objects cannot qualify
IAM. The actual runner uses SDK calls in the candidate container. The
synthetic fixtures cover space, plus, percent and encoded-looking literal
keys, Unicode, a combining character, marker objects, virtual prefixes
and a sibling scope.

| Origin | Modified request | Expected actual Management evidence | Controlled result |
|---|---|---|---|
| Browse | Search | 422 `SCHEMA_MISMATCH` | PASS |
| Search | Browse | 422 `SCHEMA_MISMATCH` | PASS |
| Search | Different literal name prefix | 422 `SCHEMA_MISMATCH` | PASS |
| Search | Different valid limit | 422 `SCHEMA_MISMATCH` | PASS |
| Browse | Different valid limit | 422 `SCHEMA_MISMATCH` | PASS |
| Browse | Different authorized directory | 422 `SCHEMA_MISMATCH` | PASS |
| Search | Different authorized directory | 422 `SCHEMA_MISMATCH` | PASS |
| Search | Distinct same-tenant actor with the same scope | 422 `SCHEMA_MISMATCH` | PASS |

A fresh cursor-free request verifies each altered context is authorized.
The 403 unauthorized sibling case is asserted separately. Every incorrect
acceptance in the mock transport fails its negative-control test. A valid
fresh first page and valid Browse and Search continuation recover after the
rejections. Existing controlled cursor expiry, eviction, connection and
tenant binding, restart and provider token regressions remain required.
The full actual cursor matrix remains BLOCKED.

## F. Compose qualification ledger

| Stage | Required runtime and evidence | Controlled result | Actual result |
|---|---|---|---|
| `provider_enabled_integrated` | Candidate Management, acquisition worker, isolated credentials, approved source registration and digest, positive/negative authorization and approved acquisition publication. | Existing verified controls retained. | BLOCKED |
| `catalog_only_discovery` | Fresh candidate Management, Postgres, `catalog` capability only, Oracle/S3 discovery enabled, no acquisition worker, active flag, enrollment or mounts. Actual Identity permissions exactly `ml.catalog.read`. Oracle local configuration/authorization only. S3 local enumeration, actual Browse/Lookup/Search and cursor recovery. | Official initializer and Compose model render, permission/route checks, topology negatives and mandatory read evidence pass. | BLOCKED |
| `minio_disposable_provider` | Verified TLS, immutable MinIO/MC images and actual versions, separate provisioning/discovery/acquisition principals, wire encoding before enrollment, IAM denial matrix, identity and cursor results. | Pinned SDK probe and response negatives pass. | BLOCKED |

Inside the Catalog-only observation window, unauthenticated and unauthorized
reads yield 401 and 403. GET and empty JSON POST on disabled ingestion
sources and jobs yield 404. Unexpected successful writes are qualification
failures. The ledger records method, path and status. A read-only,
repeatable-read PostgreSQL witness compares row counts and row digests for
the twelve selected source, job, snapshot, dataset, model, deployment,
routing and outbox tables. This observation excludes fixture initialization,
Identity login and the earlier approved publication. An isolated migrated PostgreSQL database accepted all twelve read-only
queries, and its teardown was independently confirmed. The controlled
API verifier detects a changed before/after witness. Queue-side
activity is unobserved. Owned cleanup verifies container/network/volume scope,
disposable MinIO and private fixture removal. No actual provider teardown
claim is made on this host.

## G. Regression ledger

All results below cover `aa7ed2539c10ce83f74213784c79d5c595536af3`.
The local Linux host used Python 3.12.14 with
`oracledb==3.4.2`, `boto3==1.42.42` and `botocore==1.42.42` installed
from the existing provider lock. SQLite and PostgreSQL used disposable
loopback RabbitMQ 4.0.5 and Redis 8.0.2. PostgreSQL 17.12 used the documented
serving-recovery flag and dedicated Identity DSNs. Provider and external
workload evidence retains its opt-in classification. Durations are suite
times unless the row specifies wall time.

Use these command group expansions from the repository root.
`EVIDENCE_DIR` is a private directory supplied by the operator.

```bash
focused=(
  tests/ml/catalog/test_qualify_catalog_runtime.py
  tests/ml/init_setup/test_qualify_provider_compose_runtime.py
  tests/ml/init_setup/test_provider_compose_deployment.py
  tests/ml/test_qualification_provenance.py
  tests/ml/test_acceptance_failures.py
)
native=(
  tests/ml/catalog/test_native_runtime_isolation.py
  tests/ml/catalog/test_oracle_table_verification.py
  tests/ml/catalog/test_s3_object_verification.py
  tests/ml/catalog/test_s3_metadata_encoding.py
  tests/ml/catalog/test_native_discovery_sdk.py
)
python -m pytest "${focused[@]}" -q -rs --junitxml="$EVIDENCE_DIR/focused.xml"
python -m pytest "${native[@]}" -q -rs --junitxml="$EVIDENCE_DIR/native.xml"
```

| Command / profile | Exit | Passed | Failures / errors | Skipped | Duration |
|---|---:|---:|---:|---:|---:|
| Focused verifier, provenance, failure and Compose tests above | 0 | 138 | 0 / 0 | 0 | 30.61 s |
| NativeRuntime, Oracle, S3, encoding and SDK tests above | 0 | 235 | 0 / 0 | 3 | 46.28 s |
| `python -m pytest tests/ml/catalog tests/test_boundaries.py -q -rs` | 0 | 575 | 0 / 0 | 3 | 75.91 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, SQLite | 0 | 2,795 | 0 / 0 | 40 | 328.71 s |
| `python -m pytest tests/ml tests/test_boundaries.py -q -rs`, PostgreSQL | 0 | 2,812 | 0 / 0 | 23 | 382.82 s |
| `python -m pytest tests/ml/init_setup tests/ml/test_acceptance_failures.py -q -rs` | 0 | 253 | 0 / 0 | 0 | 26.32 s |
| `python -m pytest tests/ml/k8s tests/k8s -q -rs`, offline | 0 | 321 | 0 / 0 | 1 | 66.88 s |
| `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py -q` | 0 | 35 | 0 / 0 | 0 | 6.32 s |
| `python -m pytest tests/test_summarize_qualification.py -q -rs` | 0 | 23 | 0 / 0 | 0 | 0.38 s |
| `npm --prefix frontend run verify:codegen`, full/off/Databricks/Oracle/S3, each | 0 | — | — | — | 2 s each, wall |
| `npm --prefix frontend run typecheck`, full/off/Databricks/Oracle/S3, each | 0 | — | — | — | 7 s each, wall |
| `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm --prefix frontend test` | 0 | 463 | 0 / 0 | 0 | 24.97 s |
| `npm --prefix frontend run build` | 0 | — | — | — | 8 s, wall |
| `PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e`, mixed | 0 | 8 | 0 / 0 | 0 | 12.09 s |
| Same browser command, Oracle-only | 0 | 3 | 0 / 0 | 0 | 3.84 s |
| Same browser command, S3-only | 0 | 2 | 0 / 0 | 0 | 3.33 s |
| Same browser command, Databricks-only | 0 | 2 | 0 / 0 | 0 | 3.40 s |
| `python -m scripts.verify_init_compose` | 0 | — | — | — | 6 s, wall |
| Execute the runner's `_BUSINESS_WITNESS` against a separately migrated disposable PostgreSQL database | 0 | 12 table observations | 0 / 0 | 0 | <1 s |
| `python -m scripts.qualify_catalog_runtime --output "$EVIDENCE_DIR/catalog-runtime.json"` | 1 | 0 | Preflight | 0 executed | <1 s |
| Actual provider Compose, disposable TLS MinIO, reference Kubernetes and Full Backend Stack | BLOCKED | — | — | — | Not executed |

Full contract runs also wrote profile JUnit XML. The 42 additional
cases per SQL profile come from new internal verifier scenarios and
fault controls. All three Catalog/SDK skips are unenrolled private
Databricks, Oracle and S3 Discovery fixtures. Both full profiles also
skip unenrolled live ingestion, disposable MLflow recovery and
HTTP Backend Stack tests. SQLite excludes 17 SQL-identity and
TCP-recovery cases that PostgreSQL runs. The offline Kubernetes skip
requires an explicitly enrolled disposable admission API server. The
summaries and individual skip reasons are in the evidence archive. The SQL-run cleanup
released all five fixture ports. The PostgreSQL run left one detached
Serving fixture, which was identified by the candidate's private fixture
environment and stopped with confirmed physical exit. A pre-existing
Serving process was left untouched.

Both historical FIX02 tests, all eight NativeRuntime Isolation tests,
all four Oracle/S3 shared-runtime cancellation tests and both encoding
TLS roundtrips passed. Five Management and Prediction export pairs
compare byte-for-byte with the identically configured feature baseline.
For each fixture export the existing command was
`python -m scripts.export_openapi --management-url "$BASE_URL/mgmt" --prediction-url "$BASE_URL/gateway" --output-dir "$PROFILE_DIR"`
with `--profile ide05-$PROFILE` and matching fixture profiles.
The full profile used the production HTTP exporter test.

Static exit codes were 0 for `python -m pip check`, Pyflakes against
`bootstrap src` plus the six touched executable files, and `python -m ruff
check` and `python -m ruff format --check` against those six files.
The existing `python scripts/check_<area>.py` checks for
`boundaries`, `deployment`, `init`, `ingestion`, `k8s`,
`k8s_acceptance`, `training_runtime`, `serving_runtime`, `docs` and
`ebm_typing` passed. Scoped strict typing passed over 57 source files.
The first manifest check during report editing detected unindexed
documentation. The delivery manifest was regenerated and validated before
commit. A frontend lint command is unavailable in the repository.

Chromium 156.0.8078.79 ran all four real Management fixture profiles
with controlled external provider edges. Case selection matched the
baseline's mixed 8, Oracle-only 3, S3-only 2 and Databricks-only 2. The
frontend test run produced zero React `act()` warnings. Candidate
browser summaries accompany the report. The prior
[visual evidence archive](docs/deployment/evidence/ide-pr06-chromium.zip)
is byte-identical and still belongs to browser candidate `cfb49a6`.

## H. Acceptance matrices

### FIX01 criteria

| ID | Status | Evidence |
|---|---|---|
| FIX-AC01 | PASS | Verified remote refs and all four reviewed commit ancestors. |
| FIX-AC02 | PASS | Section B identifies the 11-scenario proxy manifest and missing NativeCatalog. |
| FIX-AC03 | PASS | Section B includes IAM and cursor false-positive controls and the missing initializer/actor stage. |
| FIX-AC04 | PASS | Byte-level protected path diff and five OpenAPI profile comparisons. |
| FIX-AC05 | PASS | Existing Nginx entry point, rendered config guard, bridge and listeners retained. |
| FIX-AC06 | PASS | Native providers use the same real NativeRuntime. Controlled TCP scenario verifies both spawned children. |
| FIX-AC07 | PASS | Capability, authorization, route isolation, ordinary Management responsiveness and shared saturation assertions. |
| FIX-AC08 | PASS | Both Oracle disconnect cases execute under controlled TCP. |
| FIX-AC09 | PASS | Both S3 disconnect cases execute under controlled TCP. |
| FIX-AC10 | PASS | Owned child exit, peer remains live during recovery, then completes. Evidence-negative controls. |
| FIX-AC11 | PASS | Both typed native 504 responses with physical exit and recovered capacity in controlled execution. |
| FIX-AC12 | PASS | Required 20-ID completeness, mandatory witnesses, unavailable image, interruption and scoped cleanup checks. |
| FIX-AC13 | BLOCKED | Actual Nginx command stops at image preflight. Independent bridge probe fails with errno 99. |
| FIX-AC14 | PASS | Existing disposable provisioning, list-only discovery and acquisition principals preserved in runner. Actual enforcement tracked under FIX-AC23. |
| FIX-AC15 | PASS | ListObjectsV2 requires the known existing discovery key. Missing fixture rejected. |
| FIX-AC16 | PASS | Exact same key gets HEAD and GET probes. Expected typed 403 enforced and unexpected GET body closed. |
| FIX-AC17 | PASS | Existing sibling, acquisition sample HEAD and version probes retained. |
| FIX-AC18 | PASS | Dedicated controls for unexpected success, absent fixture, invalid authorization response and transport error. |
| FIX-AC19 | PASS | Both cross-operation directions required by actual Management HTTP verifier. |
| FIX-AC20 | PASS | First-page authorized alternate prefix, limits and directories before typed 422 requirements. |
| FIX-AC21 | PASS | Distinct same-scope tenant actor and fresh/continued recovery required. |
| FIX-AC22 | PASS | Controlled acceptance of any of eight invalid cursor contexts fails the verifier. |
| FIX-AC23 | BLOCKED | TLS MinIO did not run. Candidate image build blocked by storage. |
| FIX-AC24 | PASS | Catalog-only real Identity provisioning and exact effective-permission verifier. |
| FIX-AC25 | PASS | Official initializer and offline rendered acquisition-disabled profile test. |
| FIX-AC26 | PASS | Runtime inventory, fresh container, explicit false flag and private/provider mount assertions verified with controls. |
| FIX-AC27 | PASS | Runner requires positive Catalog-only Browse, Lookup, Search and pagination when MinIO is enrolled. |
| FIX-AC28 | PASS | Route probes, rejected-write witness, sanitized method/path/status ledger and selected read-only SQL state comparison. |
| FIX-AC29 | PASS | Catalog-only profile and negative controls in focused JUnit. |
| FIX-AC30 | BLOCKED | Acquisition-disabled Compose runtime and live provider stage did not run. |
| FIX-AC31 | PASS | Existing acquisition-enabled publication path and provider verifier retained. Actual run remains blocked. |
| FIX-AC32 | PASS | Controlled, frontend, browser, SQLite, PostgreSQL and OpenAPI ledger in section G. |
| FIX-AC33 | PASS | Historical FIX02 and four shared-runtime cancellation cases pass. |
| FIX-AC34 | BLOCKED | Full Backend Stack and EBM JUnit pending eligible host or owner-authorized exact-candidate CI. |
| FIX-AC35 | PASS | Candidate identity and actual versus controlled evidence boundaries are explicit. Controlled resource checks pass. |
| FIX-AC36 | PASS | Superseding original matrix below, independent MinIO gate open and site authorization retained. |

### Superseding IDE-PR06 criteria

| ID | Status | Candidate evidence or outstanding requirement |
|---|---|---|
| AC01 | PASS | Latest origin/master resolves to PR #98. Its tree matches reviewed feature HEAD. |
| AC02 | PASS | Current Docker 192 MiB, free inodes, missing Nginx image and owned bridge probe are documented. |
| AC03 | PASS | PR #97 and #98 merge receipts retained, including previous conditional skips and independent MinIO gate. |
| AC04 | PASS | Q0–Q6 overlay, MQR G01–G30, workflows and release authority retained. |
| AC05 | PASS | Protected source, deploy and dependency diffs are empty. |
| AC06 | PASS | Full Vitest passes all 463 cases and 37 files with computed-style and Python schema checks. |
| AC07 | PASS | SQLite 2,795 and PostgreSQL 2,812 passed. Original profile skip classifications retained. |
| AC08 | PASS | Catalog and boundaries 575 passed. Native/SDK/TLS suite 235 passed. Three external discovery opt-ins skipped in each. |
| AC09 | PASS | Both historical FIX02 witnesses and all eight NativeRuntime cases in candidate JUnit. |
| AC10 | PASS | Oracle Lookup and Search disconnect, S3 Lookup and Search disconnect. |
| AC11 | PASS | Strict-percent and form-url-encoded controlled TLS cross-operation roundtrips. |
| AC12 | PASS | All five profile pairs byte-identical and all five codegen/typecheck pass. |
| AC13 | PASS | Candidate full 463-case frontend suite has zero React act() diagnostics. |
| AC14 | PASS | Deterministic test updates columns, clears filtered selection and Copy, and fails closed on fresh 403. |
| AC15 | PASS | Mixed Management browser, eight scenarios. |
| AC16 | PASS | Databricks-only Management browser, two scenarios. |
| AC17 | PASS | Oracle-only Management browser, three scenarios. |
| AC18 | PASS | S3-only Management browser, two scenarios. |
| AC19 | PASS | Mounted lifecycle and Inspector tests plus actual resumed Browse after held requests in Databricks/Oracle browsers. |
| AC20 | PASS | Existing Catalog-only browser HTTP assertions were rerun. This PASS covers those browser request and authorization boundaries. Actual Compose runtime and SQL business-state observation remain blocked under AC30. |
| AC21 | PASS | Earlier Git-accessible 25-screenshot archive remains pinned to cfb49a6. Current candidate separately reran 15 browser cases and publishes sanitized results. |
| AC22 | BLOCKED | Actual runner exits IMAGE_UNAVAILABLE with zero executed scenarios. Separate bridge bind fails errno 99. Nine native scenarios passed controlled TCP. |
| AC23 | BLOCKED | 192 MiB available against 16 GiB floor. No provider-enabled candidate image built. |
| AC24 | BLOCKED | Actual disposable TLS MinIO did not run because candidate image and storage prerequisites were unmet. |
| AC25 | BLOCKED | Strict MinIO/MC immutable references and image observations are mandatory in the runner. No actual version, image ID or digest was observed. |
| AC26 | BLOCKED | Extended IAM controls and real actor provisioning implemented and checked locally. Actual MinIO IAM negative enforcement and Compose role runtime still blocked. |
| AC27 | BLOCKED | Controlled TLS encoding tests passed. Actual MinIO wire encoding awaiting server execution. |
| AC28 | BLOCKED | Controlled exact literal key cross-operation checks passed. Actual MinIO walkthrough not run. |
| AC29 | BLOCKED | Eight cursor negative controls pass. Actual marker, sibling, pagination and cursor boundaries not run against MinIO. |
| AC30 | BLOCKED | 253 initializer/verifier/failure tests pass, including Catalog-only model and SQL verifier controls. Both actual Compose stages still require an eligible host. |
| AC31 | BLOCKED | Owned browser fixtures, bridge, PostgreSQL/Redis/RabbitMQ and controlled child cleanup observed. No actual provider run to verify its teardown. |
| AC32 | BLOCKED | Historical IDE-PR04 AC47 / FIX-AC34 still BLOCKED. Actual candidate-bound disposable TLS MinIO mandatory. |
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
| AC49 | BLOCKED | Controlled restart/invalid-cursor recovery and cursor-context negatives pass. Actual Management replica routing and replacement await the authorized site. |
| AC50 | BLOCKED | Controlled native in-flight revocation and typed denial passed. Actual proxy execution and approved policy rollout/rollback await an eligible host or site. |
| AC51 | BLOCKED | 192 MiB below local floor. Candidate-bound zero-skip Full Backend Stack and EBM JUnit pending. |
| AC52 | BLOCKED | Historical conditional skips retained. No additional hosted campaign or private provider execution was authorized. |
| AC53 | PASS | Affected actions and supported maintenance path recorded. Workflows unchanged. |
| AC54 | PASS | Executable SHA and tree, suite digests, sanitized JUnit/browser results and exact actual proxy preflight captured. No protected release receipt created. |
| AC55 | PASS | MQR workflow semantics, G01–G30 and independent owner approval retained. |
| AC56 | PASS | Delivery separates code review, integrated-provider and site evidence with individual statuses. |

No actual-runtime status was raised on controlled evidence. The prior matrix
and this update each report 27 PASS, 19 BLOCKED and 10 NOT_RUN. Historical IDE-PR04
remains **48/49**, and historical IDE-PR04-FIX01 remains **35/36**.
IDE-PR06 AC32 is the independent disposable MinIO gate.
IDE-PR06 AC47 refers to enterprise DEV/Staging. Historical
`IDE_PR01_FIX02_CI_CLOSED` remains valid and its two tests passed here.

## I. Remaining blockers

| Gate | Current evidence | Unblocking requirement |
|---|---|---|
| Local Docker storage | Docker 29.9.2, Compose 2.40.3, VFS. The Docker-root filesystem had 192 MiB available and 1,670,983 free inodes. | At least 16 GiB free on the actual Docker data-root filesystem. |
| Nginx availability | `docker image inspect nginxinc/nginx-unprivileged:1.27-alpine` returned no local image. Runner exited at preflight. | Preload the approved image or supply an approved compatible immutable reference. |
| Bridge access | A disposable network could be created. Binding its host gateway returned `EADDRNOTAVAIL` (errno 99). The owned probe network was removed. | A host on which Management and Gateway can bind the owned bridge gateway and Nginx can reach both listeners. |
| Actual TLS MinIO and Compose | No candidate image build or container execution on this host. | Docker floor, approved immutable Backend and MinIO/MC references as applicable, and local bridge access. |
| Full Backend Stack and EBM | Local capacity blocked and candidate-bound hosted qualification pending. | Eligible host or separate owner authorization for hosted execution. Keep zero failures, errors and skips. |
| Reference Kubernetes | Offline model passes. No candidate-bound owned cluster acceptance campaign executed. | Eligible owned cluster and build capacity, then repeat governed 12-case and pod Training 7-case gates. |
| External providers and enterprise site | No approved live fixtures, site context or namespace. | Approved Identity, policy and TLS material, actual provider-side audit, authorized cluster/site access and approved deployment and rollback window. |

No additional hosted campaign was dispatched. Historical conditional jobs
remain classified by their prior outcomes. No local report is an MQR
release receipt.

## J. QA / Staging execution handoff

Use [the site qualification checklist](docs/deployment/ide-site-qualification-checklist.md#inspect-the-ide-pr06-fix01-runtime-witnesses)
and the [existing integrated qualification instructions](docs/deployment/multi-source-integrated-qualification.md).
The operator needs a compatible Linux host, Docker with Compose on an
eligible data-root filesystem, isolated loopback ports, owned bridge
binding, approved images and a private evidence directory. The proxy
runner creates its own Management and Gateway upstreams and checks
its rendered Nginx configuration. The Compose runner creates its own
project, database and synthetic identities. Keep the evidence directory
private until its contents have been reviewed for disclosure.

Use a clean dedicated worktree at the executable candidate for the
exact tested tool version. Use the exact same revision for builds and
runner provenance. Set the variables containing approved images
before executing the commands.

```bash
CANDIDATE_SHA=aa7ed2539c10ce83f74213784c79d5c595536af3
test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"
test -z "$(git status --porcelain)"
git rev-parse 'HEAD^{tree}'
df -h
df -i
DOCKER_ROOT=$(docker info --format '{{.DockerRootDir}}')
df -h "$DOCKER_ROOT"
df -i "$DOCKER_ROOT"
docker system df
docker version
docker compose version
docker image inspect "$NGINX_IMAGE"

umask 077
EVIDENCE_DIR=$(mktemp -d)
python -m scripts.qualify_catalog_runtime \
  --nginx-image "$NGINX_IMAGE" \
  --output "$EVIDENCE_DIR/catalog-runtime.json"

PROVIDER_IMAGE="ide-pr06-backend:${CANDIDATE_SHA}"
docker build -f Dockerfile.ml --target production \
  --build-arg "ML_RELEASE_CODE_REVISION=$CANDIDATE_SHA" \
  -t "$PROVIDER_IMAGE" .
docker image inspect --format '{{.Id}}' "$PROVIDER_IMAGE"
docker pull "$MINIO_IMAGE"
docker pull "$MC_IMAGE"
python -m scripts.qualify_provider_compose_runtime \
  --image "$PROVIDER_IMAGE" \
  --with-disposable-minio \
  --minio-image "$MINIO_IMAGE" \
  --mc-image "$MC_IMAGE" \
  --expected-candidate "$CANDIDATE_SHA" \
  --strict-provenance \
  --output "$EVIDENCE_DIR/provider-compose-runtime.json"
```

For Nginx use the approved default `nginxinc/nginx-unprivileged:1.27-alpine`
or an approved immutable alternative. Use `@sha256:` references for
`MINIO_IMAGE` and `MC_IMAGE`. For registry-pinned Backend verification,
pass the approved immutable equivalent as `--image` with
`--require-immutable-image`. Before building or starting Compose, confirm
the storage floor and gateway bind. Run the campaigns sequentially.

Require the proxy JSON to contain exactly the 20 IDs in section D, 20
completed observations, verified Nginx config and owned cleanup.
Require provider JSON to include passing `provider_enabled_integrated`,
`catalog_only_discovery` and `minio_disposable_provider` stages, actual
image identity and resolvable image digests where applicable, real
provider version observations, all IAM and cursor witnesses in section
E and the Catalog-only workload and SQL evidence in section F.
An unavailable image, assertion, unconfirmed cleanup or failed stage
blocks that gate. On failure, escalate the sanitized result with its
failure stage, scenario ID or status and candidate/image identity.
Do not attempt broad Docker cleanup. Remove only the disposable
resources whose ownership has been verified.

For Full Backend Stack follow the
[`backend-stack` job](.github/workflows/ml-ci.yml) using
[`compose.ml.acceptance.yaml`](compose.ml.acceptance.yaml) and the
[existing Q2 operator procedure](docs/deployment/multi-source-integrated-qualification.md#2-full-docker-backend-stack-q2).
The procedure includes disposable credentials, acceptance image builds,
`python scripts/prepare_backend_acceptance.py --project "$PROJECT"`,
the Compose acceptance service and `scripts/verify_ml_acceptance.py
--require-stack`. Require `FUNCTIONAL_BACKEND_ACCEPTED` with original
JUnit showing zero failures, errors and skips and successful EBM E2E.
Retain original reports and the existing provenance records. For
reference Kubernetes, external providers, the site ingress, egress,
cursor replacement and approved rollback, continue the same site
checklist with the authorized context and private fixtures. No
site, release or hosted dispatch authority is implied by this handoff.

## K. Git delivery and evidence access

- Origin master `4aa53c7e618f04a50d9d99eafa420231ed8c633e`.
- Original feature HEAD `2bc2538f76eebbcc37393e75fa194c6cb5bd2ec4`.
- Executable commit `aa7ed2539c10ce83f74213784c79d5c595536af3`,
  `test(qualification): close native proxy and Catalog-only provider coverage`.
- Delivery branch `origin/test/ide-multi-source-qualification`. The
  documentation commit containing this report is the delivery HEAD.
  Its hash and remote verification are recorded in the delivery receipt.
  The executable file diff between that HEAD and the tested candidate
  is empty.
- Executable paths changed are
  `scripts/catalog_native_qualification.py`,
  `scripts/qualify_catalog_runtime.py`,
  `scripts/qualify_provider_compose_runtime.py`,
  `tests/ml/catalog/test_qualify_catalog_runtime.py`,
  `tests/ml/init_setup/test_provider_compose_deployment.py` and
  `tests/ml/init_setup/test_qualify_provider_compose_runtime.py`.
- Delivery paths also include this report, the three affected qualification
  documents under `docs/deployment/`, the candidate evidence archive and
  the regenerated `FILE-MANIFEST.json`.
- The protected diff from the original feature HEAD is empty for `src/`,
  `bootstrap/`, `frontend/src/`, `frontend/nginx/`, `deploy/`,
  `.github/workflows/` and provider dependency locks. The diff from the
  tested candidate to the delivery commit is documentation, evidence and
  generated manifest only.
- The prior visual browser archive is retained. The
  [candidate result archive](docs/deployment/evidence/ide-pr06-fix01-candidate.zip)
  includes sanitized per-case JUnit, browser execution summaries, the actual
  proxy preflight JSON and a digest index. Original JUnit, browser JSON and
  runner logs are retained in the private local evidence directory. The
  archive SHA-256 is `6cd69d88850749e8aa153ac14f5962e31e665f025e476868577420efa32f6638`.

`IDE_PR06_FIX01_READY_FOR_REVIEW`

`IDE_PR01_FIX02_CI_CLOSED`

`SITE_QUALIFICATION_PENDING`
