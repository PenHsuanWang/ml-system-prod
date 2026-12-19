# DMA-PR03 dynamic MLflow configuration and deployment integration

## Candidate and outcome

| Field | Value |
| --- | --- |
| Reviewed master | `5497220c5e1521179700f941de2e5b1ba12d2c04` |
| Development ref | `feature/mlflow-dynamic-auth-deployment` |
| Final executable candidate | `6485428655c6daf0bed6f5e08e84d8e78fef322d` |
| Executable Git tree | `5eb18a77ebb9678d889b8bba4ebf480e4f1ce86a` |
| Deployment qualification | `SITE_QUALIFICATION_PENDING` |
| Release status | `RELEASE_NO_GO` |

Master matched the supplied baseline. The checked-out tree contains the merged
DMA-PR01, credential lifecycle requirements, DMA-PR02 and FIX01. New enrollment
selects an independent authentication profile for each MLflow identity in
External and Hybrid Compose. The local development default and native
Kubernetes static Serving enrollment remain available.

## Configuration, projection and rotation

| Profile | Credentials and identity checks |
| --- | --- |
| Basic | Complete username and password for that scope |
| Static bearer | One nonblank bearer value for that scope |
| Dynamic | Explicit HTTPS OAuth and JWT endpoints, client ID and scoped private secret file. Optional exchange CA and proxy |
| Mixed | Independent static and dynamic scopes in either direction. A dynamic writer always has an explicit reader |
| Legacy local | Deliberately unauthenticated development remains supported |

Setup uses the existing private-file transaction. Keep preserves saved profiles.
An explicit change removes the previous mechanism's role fields and updates the
overlay list. Secret-only re-enrollment retains the saved exchange trust and
proxy by default. Cancellation before commit leaves saved settings intact.
Operators can restore approved role files and credentials from private backups
without changing live database passwords or removing named volumes. The
rotation regression retains an existing artifact marker and Management SQL
configuration while checking the replacement secret and separate backup.

| Runtime | Writer | Reader |
| --- | --- | --- |
| Supervisor | Configured writer | Explicit reader for a dynamic writer or an enrolled dynamic reader |
| Control | Configured writer | Explicit scoped reader |
| Operator | Configured writer | Scoped reader for approved retrieval and qualification |
| Contract Publisher | No writer | Scoped reader |
| Management, Gateway, Relay, Ingestion Worker, Dataset Build Worker, Migration | None | None |
| Local Serving prepared-bundle child | None | Receives only prepared bundle context for MLflow |
| Native Kubernetes Serving | None | Existing static enrollment |

The Operator and Contract Publisher run as one-shot Compose commands under
their respective `ops` and `publish` profiles. The publisher's separate service and role file give it its own
mount inventory. Directory binds use fixed paths under `/run/mlflow-auth`.
Provider secrets stay in distinct owner-only host files and mounts. Private
role JSON, writable runtime storage and backups use separate paths. The
entrypoint rejects ambient dynamic authentication inputs and unexpected mounts.
The offline verifier also checks provenance, mount aliasing and role
ownership. Control's child environment excludes authentication material;
processes sharing Control's container and UID share its filesystem boundary.

Do not treat a refreshed JWT as proof of secret rotation. Recreate affected
containers using the same project and existing volumes, then recheck
authentication and positive and negative permissions. Use a fresh one-shot
container for Operator and Contract Publisher. The actual mount-replacement
witness remains blocked by the reported Docker storage failure.
[Enrollment and rotation](docs/deployment/dynamic-mlflow-authentication.md#external-and-hybrid-compose-enrollment)

## Qualification boundaries

- The actual loopback test uses MLflow, HTTPS, an owned CONNECT proxy and two
  controlled exchange identities. It exercises the enrolled writer's run,
  metric, proxied proof upload, digest and registration workflow. An isolated
  reader verifies the same artifact and observes explicit tracking and registry
  mutation denials. The dynamic path uses the existing credential provider
  and SDK helper. Mutating operations have no automatic replay on authentication
  failure. Reported run IDs allow reconciliation after an uncertain result.
- Rendered models exercise 12 existing and new deployment combinations,
  including fully dynamic External and static writer with dynamic reader in
  Hybrid. They also cover reference development, legacy external authentication,
  local build options and provider enrollment. Rendered models establish
  configuration and recorded mount layouts.
- Docker answered on the local daemon with Engine 29.9.2 and Compose 2.40.3.
  The workspace filesystem had about 131 MiB free before a disposable
  mount probe. The daemon failed creating VFS container layers with
  `ENOSPC`. No probe container reached its mount or rotation assertions.
  The owned Compose project had no listed containers after cleanup. No
  unrelated volumes, images or caches were removed.
- Executable qualification moved to an isolated RAM-backed checkout. Its
  PostgreSQL 17.12, Redis 8.0.2, RabbitMQ 4.0.5, MLflow 3.18.0 and Python
  3.12.14 processes used private loopback fixtures and unused ports. The
  inherited workspace was full, so an isolated Python startup configuration
  supplied a private RAM-backed temporary directory only when an allowlisted
  child received no `TMPDIR`. The executable, deadlines, authorization
  assertions and test selections were preserved. SDKs came from the locked
  provider dependencies.
- An initial low-storage trial recorded errors in local subprocesses and
  could not reliably write results. A subsequent fixture had a missing-key
  cleanup error when switching from static to dynamic authentication.
  The offline Kubernetes suite then found a consumer of the pre-existing static
  role helper. The compatibility fix restores that interface and rejects dynamic
  enrollment when the entrypoint is used for native Kubernetes. Full suite
  runs on that revision each found three legacy Compose failures. The
  Publisher now uses its own profile, and metadata-only static preflight
  preserves its existing behavior. The same 139 focused Compose and
  qualification cases passed after the correction. Historical DMA,
  DIE, IDE, IRH and MQR release gates retain their existing requirements.

## Regression ledger

Baseline command on the reviewed master, before the implementation

```sh
python -m pytest tests/ml/init_setup tests/ml/test_deployment_entrypoint.py \
  tests/ml/test_deployment_qualification.py tests/ml/test_mlflow_runtime_config.py \
  -q -rs --junitxml="$EVIDENCE_DIR/baseline.xml"
```

Baseline result was 341 passed, zero failed or skipped, in 14.25 seconds.
Final-candidate suites used the executable SHA above. Counts come from the
original pytest summaries and retained JUnit. Local CPU, RAM and filesystem
limits apply.

| Gate | Exact command or profile | Result |
| --- | --- | --- |
| Focused AuthConfig, initialization, deployment, runtime and Serving | `python -m pytest tests/ml/init_setup tests/ml/ingestion/test_ingestion_deployment.py tests/ml/test_deployment_entrypoint.py tests/ml/test_deployment_qualification.py tests/ml/test_mlflow_runtime_config.py tests/ml/test_mlflow_auth.py tests/ml/test_mlflow_recovery.py tests/ml/test_serving_runtime.py tests/ml/test_local_serving_recovery.py -q -rs --junitxml="$EVIDENCE_DIR/focus.xml"` | PASS. 592 passed, 0 failures, 0 errors, 2 skipped in 48.12s. Exit 0. |
| Architecture and OpenAPI | `python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/api.xml"` | PASS. 197 passed, 0 failures, 0 errors, 0 skipped in 6.15s. Exit 0. |
| OpenAPI byte equality | Run `pytest tests/ml/test_openapi_export.py -k live_network_http_export` against the baseline, then `cmp` the live HTTP exports against the candidate's same factory profile | PASS. Management and Prediction byte comparisons both exited 0. |
| Actual controlled MLflow and recovery | `ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py -q -rs --junitxml="$EVIDENCE_DIR/tracking-http.xml"` | PASS. 97 passed, 0 failures, 0 errors, 0 skipped in 230.92s. Exit 0. |
| SQLite full contracts | `python -m pytest tests/ml tests/test_boundaries.py -q -rs --junitxml="$EVIDENCE_DIR/sqlite.xml"`, with disposable RabbitMQ and Redis plus the default SQLite store | PASS. 2,881 passed, 0 failures, 0 errors, 40 skipped in 464.38s. Exit 0. |
| PostgreSQL full contracts | Same suite with PostgreSQL, documented Identity SQL fixture URLs and `ML_REQUIRE_SERVING_RECOVERY=1` | PASS. 2,898 passed, 0 failures, 0 errors, 23 skipped in 567.66s. Exit 0. |
| Real Compose renderer | `python -m scripts.verify_init_compose` | PASS. 12 rendered profiles and nine literal dotenv checks. Exit 0. |
| Lint, typing and boundaries | `python scripts/check_init.py`, `python scripts/check_deployment.py`, `python scripts/check_boundaries.py`, `python scripts/check_ingestion.py`, changed-file Ruff and `python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | PASS. All commands exited 0 with the expanded strict typing scope. |
| Offline Kubernetes and MQR provenance | `python -m pytest tests/ml/test_qualification_provenance.py tests/ml/test_acceptance_failures.py tests/ml/k8s tests/k8s -q -rs --junitxml="$EVIDENCE_DIR/governance.xml"` | PASS. 371 passed, 0 failures, 0 errors, 1 skipped in 89.26s. Exit 0. |
| Documentation and manifest | `python scripts/check_docs.py`, `python scripts/update_manifest.py --check`, `git diff --check` | PASS. Documentation integrity, canonical manifest and whitespace checks exited 0. |
| Docker mount and rotation | Disposable Compose project using candidate overlays, owned synthetic mounts and an existing local image | BLOCKED at VFS layer creation, before assertions |
| Exact-candidate full Docker Backend and production-shaped Compose | Existing acceptance tooling, pinned Backend image and local Docker capacity | NOT_RUN because storage preflight failed |
| Approved external and SITE qualification | Separate operator-managed deployment and authorized provider fixture | NOT_RUN within this work package |

- Focused skip reasons
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
- Offline Kubernetes and MQR skip reasons
  - 1 × requires an explicitly enrolled disposable admission test API server
- SQLite skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 15 × Dedicated disposable PostgreSQL test environment not enrolled
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Requires disposable HTTP MLflow
  - 1 × Requires the disposable backend stack
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 2 × Set disposable Identity SQL writer, Gateway and Serving URLs for TCP recovery
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL
- PostgreSQL skip reasons
  - 1 × DIE_LIVE_DATABRICKS_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_ORACLE_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_LIVE_S3_DISCOVERY private synthetic fixture not enrolled
  - 1 × DIE_ORACLE_LIVE_CONFIG must point to an approved private test fixture
  - 1 × DIE_S3_LIVE_CONFIG is not enrolled
  - 1 × Disposable RabbitMQ, Redis and MLflow are required
  - 1 × Requires approved Databricks fixture, OAuth secret files and PostgreSQL
  - 1 × Requires disposable HTTP MLflow
  - 1 × Requires the disposable backend stack
  - 1 × Set ML_TEST_TRACKING_RECOVERY_URI for MLflow ACK qualification
  - 12 × Set ML_TEST_TRACKING_RECOVERY_URI to a disposable MLflow server
  - 1 × Set isolated ML_TEST_MANAGEMENT_URL and ML_TEST_PREDICTION_URL

The first overlapping SQLite attempt aborted after the unchanged S3 stall
case timed out before its controlled server observed a request. The same
earlier executable and test then passed three isolated retries. The full
runs were staggered to reduce overlap of the catalog startup cases.

Retained candidate-bound JUnit SHA-256 digests

- FOCUS `2fd8044800f46276d7dbd6195eaf1cca61209cba307b3d21a3a4f5ce679b0c52`
- API `cb047e9eb387610ba5b55f20cc1e19b919d7dc20bd930705e1e0f2f31f393f61`
- GOVERNANCE `5aeb8784d97562917de6a9b0498d2c2e419ee49e669c15dc760ceb3798caca3b`
- TRACKING `7f904d805241c9a41223b68fb8a58d97c2245b372a81e05741fc0927b9b0ca87`
- SQLITE `b9702e1cc03fda0e4833e746dbc9bb139fab883856875fe3a26161300542ea90`
- POSTGRES `1cd3ff76157cf9b9448ddc418345fd1e891f53258f755f53b95de17f06602747`

Byte-identical HTTP export SHA-256 digests

- Management `48cb2202f2763ceb358d429a879e0b8a437b6acf5c6dec77a2a4fb073fd00be4`
- Prediction `21040049ba0473394ae37478d7b71a6e9565504176fa2c86d70a48b046a488be`

Both full contract fixtures confirmed that their owned service ports were released.

## Historical engineering crosswalk

The matrix contains 46 PASS and two BLOCKED.

The assignment groups 48 criteria by category. The checks below map those
numbers to concrete evidence delivered in this package. The item labels below are the historical report's
engineering crosswalk. The [FIX01 acceptance trace](docs/deployment/dma-pr03-acceptance-traceability.md)
records the restored original item wording and its candidate-bound assessments.

| ID | Requirement | Status and evidence |
| --- | --- | --- |
| AC01 | Shared typed dynamic loader | PASS. Setup, entrypoint and qualifier use the runtime `AuthConfig` validation. |
| AC02 | Basic authentication preserved | PASS. Existing role and qualification regressions. |
| AC03 | Static bearer authentication preserved | PASS. Legacy setup, projection and operator tests. |
| AC04 | Fully dynamic profile | PASS. Both scoped profiles generated and checked. |
| AC05 | Mixed profiles in either direction | PASS. Writer-only and reader-only dynamic setup matrix. |
| AC06 | Required explicit reader | PASS. Dynamic writer fails for a missing or invalid reader. |
| AC07 | Ambiguity and shared identity rejection | PASS. Blank, insecure, duplicate and mixed-mechanism controls. |
| AC08 | Unauthenticated development profile | PASS. Reference setup and runtime tests. |
| AC09 | Interactive dynamic selection | PASS. Hidden prompt and private import regression. |
| AC10 | Fresh setup | PASS. Generated roles, files and optional overlays. |
| AC11 | Repeat initialization | PASS. Stable credential file identity under Keep. |
| AC12 | Keep existing role credentials | PASS. Scoped Keep preserves dynamic and legacy profile evidence. |
| AC13 | Explicit profile migration | PASS. Dynamic-to-token transition removes obsolete dynamic fields and overlay selection. |
| AC14 | Cancellation | PASS. Cancellation before write leaves generated role state untouched. |
| AC15 | Transaction and rollback | PASS. Existing transaction and rollback regressions plus private rotation backup. |
| AC16 | Existing data and passwords | PASS for plan and controlled upgrade regression. Existing artifact and SQL configuration preserved. |
| AC17 | Separate writer and reader secret files | PASS. Distinct identities, fixed paths and duplicate secret rejection. |
| AC18 | Ownership, modes and file shape | PASS. Protected input reader and role regression. |
| AC19 | Symlink, hardlink and mount alias rejection | PASS. Existing private-file suite and new scope negative controls. |
| AC20 | Bounded secret and certificate loading | PASS. Credential validator and private file parsing. |
| AC21 | Distinct CA and proxy inputs | PASS. Rotation preserves exchange settings and SDK tracking uses separate CA. |
| AC22 | Explicit container paths and backups | PASS. Scoped read-only mounts and separate backups. |
| AC23 | Safe rotation and rollback runbook | PASS. Reimport, review, recreation and recovery procedure documented. |
| AC24 | Actual mount replacement and client-secret rotation | BLOCKED. Disposable Docker VFS creation failed before the witness. |
| AC25 | Strict role allowlists | PASS. Ambient and unclaimed mount negative controls. |
| AC26 | Supervisor and Control scoped credentials | PASS. Both dynamic identities resolved only for eligible roles. |
| AC27 | Operator approved writer and reader | PASS. Scoped role and controlled TLS probe. |
| AC28 | Dedicated reader-only publisher | PASS. Separate Compose service, role file and mount tests. |
| AC29 | Non-consuming role projection | PASS. Management, Gateway, Relay, Ingestion, Builder and Migration exclusions. |
| AC30 | Local Serving prepared-bundle isolation | PASS. Historical FIX01 and Serving regressions in the executed suites. |
| AC31 | Native static Serving and release checks | PASS. Static production entrypoint and release provenance tests. |
| AC32 | Tracking HTTPS, CA, proxy and ambient inputs | PASS. EntryPoint and controlled TLS requirements exercised. |
| AC33 | Optional reusable Compose mounts | PASS. Independent read-only overlays verified by Compose rendering. |
| AC34 | Reference, External, Hybrid and provider compatibility | PASS. Model and existing provider initialization regressions. |
| AC35 | Non-root and private runtime files | PASS. Offline ownership validation and negative mount controls. |
| AC36 | Model and image preflight integrity | PASS. Offline verification uses scoped private input checks and existing provenance checks. |
| AC37 | Dynamic Operator bounded writer and reader | PASS. Real controlled TLS exchange and SDK assertions. |
| AC38 | Writer, artifact digest and registry witnesses | PASS. Actual controlled MLflow dependency path. |
| AC39 | Explicit reader mutation denials | PASS. Tracking and registry denials, including negative controls for wrong status or code. |
| AC40 | Actual dynamic Compose runtime | BLOCKED. Docker VFS storage, before candidate runtime startup. |
| AC41 | Full SQLite and PostgreSQL contracts | PASS. See the exact-candidate regression ledger. |
| AC42 | MLflow recovery and Serving including FIX01 | PASS. See focused, full contract and controlled MLflow suites. |
| AC43 | Architecture, API and OpenAPI bytes | PASS. The Management and Prediction factory profile has identical exported bytes. |
| AC44 | Initialization, deployment and Compose modeling | PASS. Existing checks and added mount controls. |
| AC45 | Existing MQR and immutable-image gates preserved | PASS for scope. Full Docker and SITE execution remain separate. |
| AC46 | Sanitized docs and file manifest | PASS. Updated runbooks, role diagram and canonical manifest. |
| AC47 | Reviewable branch and evidence provenance | PASS after matching remote and local refs and verifying executable equality. |
| AC48 | External deployment, SITE and release authority | PASS for scope. Existing pending and no-go statuses retained. |

## Remaining qualification

DMA-PR04 retains actual approved deployment execution, client-secret mount
rotation through recreation, issuer token coexistence, expiry, revocation,
exact-bundle permissions and positive and negative resource boundaries.
Collect only sanitized scope and image evidence from the real path. Actual
identity isolation, proxy handling and issuer behavior require approved external
test identities.

DMA-K01 retains native Kubernetes dynamic enrollment and actual workload
verification under separately approved configuration. Static Serving
enrollment and existing Kubernetes and production release gates remain in
effect. The lack of enterprise approval and provider fixtures leaves
`SITE_QUALIFICATION_PENDING` and `RELEASE_NO_GO`.

## Git delivery and file inventory

| Area | Files |
| --- | --- |
| Configuration and initializer | `bootstrap/ml_config.py`, `bootstrap/mlflow_deployment_auth.py`, `bootstrap/init_config.py`, `bootstrap/init_cli.py` |
| Deployment and bounded operator qualification | `bootstrap/deployment_entrypoint.py`, `bootstrap/deployment_cli.py`, `bootstrap/mlflow_qualification_transport.py` |
| Scoped Compose | `compose.ml.external-mlflow.yaml`, `compose.ml.mlflow-writer.yaml`, `compose.ml.mlflow-reader.yaml`, `scripts/verify_init_compose.py`, `scripts/check_deployment.py` |
| Shared infrastructure | `src/infrastructure/mlflow/auth.py`, `src/infrastructure/mlflow/environment.py`, `src/infrastructure/mlflow/transport.py` |
| Regression tests | `tests/ml/init_setup/test_cli.py`, `tests/ml/init_setup/test_config.py`, `tests/ml/test_deployment_entrypoint.py`, `tests/ml/test_deployment_qualification.py`, `tests/ml/test_mlflow_network_contract.py` |
| Operator docs and evidence | `docs/configuration-reference.md`, `docs/deployment/compose-configuration-mounts.md`, `docs/deployment/day1-deployment-runbook.md`, `docs/deployment/dynamic-mlflow-authentication.md`, `docs/deployment/hybrid-enterprise-compose-quickstart.md`, `docs/deployment/interactive-setup.md`, this report and `FILE-MANIFEST.json` |

The executable changes are in `20dd022`, `a776b46`, `a455137`,
`ac51adc`, `89bf8d8` and `6485428`. Commit `da215a5` extends strict deployment typing. The delivery commit adds this report and regenerates the
canonical manifest. The delivered executable paths are compared against
`6485428655c6daf0bed6f5e08e84d8e78fef322d` before push. Git identifies the
report commit on the feature ref. Local HEAD, remote HEAD and the working tree
are verified after push. The published branch contains sanitized summaries.
Actual credentials, operational records and raw provider responses remain
outside Git.
