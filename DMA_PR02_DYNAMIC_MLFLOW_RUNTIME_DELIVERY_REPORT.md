# DMA-PR02 Dynamic MLflow Runtime and Recovery Integration

## Candidate and readiness

| Item | Result |
| --- | --- |
| Repository base | `19ba3eba3cc6e6b17994dc0906401e5cb30e64e1`, fetched from `origin/master` |
| Target branch | `feature/mlflow-dynamic-auth-runtime` |
| Tested executable commit | `0c4f3cd656cdf02b1f1ee05ee83fda1931dc61c9` |
| Tested Git tree | `efa972ee47d35f404ae39636bb00beb950c9528e` |
| Delivery commit | The documentation commit carrying this report. The final delivery receipt records its hash and confirms executable equality. |
| Implementation readiness | **READY_FOR_REVIEW** |
| Runtime evidence | Both full contract profiles passed. Actual loopback MLflow recovery passed 92 tests. |
| External deployment and SITE | **NOT_RUN**, no external deployment or production release decision |

The pulled base is the expected PR #100 commit. PR #99 and the DMA-PR01
implementation from PR #87 are ancestors. The feature branch was started
in a separate worktree to preserve the prior development branches.

The first executable commit, `1da5ec82e1939c5c4fc52ba8d204cd7974206c00`,
passed the focused and isolated SDK tests. Its SQLite run then exposed
12 Control runtime logging failures. The default static composition passed
an optional reader parameter to existing two-argument adapter call sites.
The compatibility commit preserves that original invocation whenever
dynamic local Serving is absent. All 48 runtime logging tests then passed.
The full suites below qualify the corrected candidate.

## Implementation and acceptance mapping

| Work package | Implementation | Evidence |
| --- | --- | --- |
| WP01, optional transport authentication | The existing `MLflowTransport` accepts the DMA-PR01 provider. It projects only a leased JWT into the isolated SDK helper. Unauthenticated, Basic and static bearer settings remain supported. Conflicting credentials for the same scope fail before an SDK process starts. | Real controlled TLS exchange followed by SDK calls, isolated subprocess environment and credential conflict tests. |
| WP02, budget and failure evidence | A single monotonic deadline covers the earlier caller deadline, the 12-second or 30-second transport budget, lease acquisition and remaining SDK work. The provider receives a minimum validity requirement. Observed SDK 401 invalidates the used generation. Explicit observation operations have one bounded retry. SDK 403 and uncertain mutations keep their original handling. | Deterministic deadline checks, real 401/403 and redirect probes, generation-race test, late spawn rejection and legacy kill/reap tests. |
| WP03, tracking and recovery | Credential failure uses `NotDispatched`. The existing journal records that evidence under its SQL fence. A dynamic mutation rechecks authority after credential acquisition and before helper dispatch. An unconfirmed SDK auth classification stays ambiguous for a dynamic write. The store ID, fingerprints, run-origin checks and finalization contracts remain intact. | RUN and VERSION before-dispatch controls, lost authority control, historical recovery CLI, and existing durable-fit and ambiguous-result tests. |
| WP04, runtime composition | Each Supervisor or Control composition reuses its writer transport. Evaluation and local Serving preparation use the reader's separate provider and artifact materializer. The writer is never passed to a dynamic reader operation. | Distinct synthetic exchange identities, per-identity generation reuse, TLS artifact SDK integration and legacy reader regression. |
| WP05, local Serving and operators | Control materializes and verifies exact bundle content outside the SQL guard, then reacquires current authority before spawn. The child re-verifies prepared cache content with remote reads disallowed for that startup profile. Contract publication uses the reader. Historical recovery uses the writer. | Candidate authentication denial preserves ACTIVE, revoked launch fence, exact bundle and cache miss/tampering controls, plus tracking recovery and contract publication tests. |
| WP06, verification and documentation | Existing suites expanded and existing CI conditions retained. Runtime and dependency recovery documents and the credential diagram describe the integration and its scope. | See verification, negative controls and changed file inventory below. |

## Architecture and credential boundaries

- Runtime construction accepts optional typed writer/reader `AuthConfig`
  values and minimal, role-prefixed environment input. Bootstrap constructs
  process-local providers and passes narrow transport/materializer dependencies.
  The writer and reader configuration reject a shared client identifier or
  declared secret path. The service and artifact boundary remain authoritative
  for principal privileges and resource-level access.
- Credential generation and caching remain owned by
  `MLflowCredentialProvider`. The transport only consumes a lease and
  invalidates its generation on observed SDK 401. The OAuth/JWT exchange status
  is evidence about that dependency and appears under `auth_http_status`.
  No new service, database, cache, migration or public API is introduced.
- Dynamic transport requires HTTPS and tracking-proxied artifacts. The SDK
  helper operates on the repository chosen from the verified run artifact URI.
  A verified URI is reused directly for artifact I/O. Redirects remain
  disabled. No OAuth secret, client identity configuration or unrelated
  credentials are added to the helper. Dynamic local Serving additionally
  receives neither the writer identity nor a reader JWT. It uses a verified
  cache entry under the configured artifact root.
- Known reader authorization failure or lost SQL authority cannot activate a
  candidate. A process may hold its inherited lifetime reservation while
  external work is bounded. Already-loaded predictions retain their existing
  verification and authorization behavior.
- Local file-system cleanup, process creation or reaping can add a small
  return overhead to the operation deadline. A local timeout does not establish
  remote non-commit. A 403 never triggers transport refresh or retry.
- The legacy ambient profile remains available for evaluator and publication
  reads without scoped reader or dynamic writer configuration. Scoped static
  `ML_SERVING_MLFLOW_*` settings remain supported. Dynamic configuration is
  described in the maintained
  [credential guide](docs/deployment/dynamic-mlflow-authentication.md#runtime-configuration-and-role-ownership).

### Production SDK call-site inventory

| Site | Authentication and scope |
| --- | --- |
| `src/infrastructure/mlflow/transport.py` | The governed SDK client, tracking and Registry operations, metrics, termination and artifact I/O. Handles static and dynamic profiles. |
| `src/infrastructure/mlflow/diagnostics.py` | Imports SDK exception types for classification. It issues no SDK requests. |
| Supervisor and Control | Training tracking, governed registration and run-finalization reconciliation use the writer path. Evaluation reads use the reader materializer. |
| Local Serving and prediction contract publication | The read path uses the scoped reader. Dynamic local Serving reads already-materialized bytes. Contract publication checks the current code and exact bundle. |
| `bootstrap/mlflow_recovery.py` | Offline store-ID display and writer-protected historical remote-origin enrollment. |
| `bootstrap/deployment_cli.py` and `bootstrap/ebm_e2e.py` | Existing dependency qualification and EBM acceptance harnesses with direct SDK probes. Their existing static fixture contracts remain in force. |
| Native Kubernetes Serving | Its current static enrollment and startup path remain in force. Native dynamic authentication is outside DMA-PR02. |

### Negative controls

Tests use reserved example domains, loopback listeners, disposable SQL scopes,
and synthetic credentials. Three isolated copies of the candidate were
temporarily altered for negative checks. These copies are excluded from the
delivery diff.

| Isolated change | Test | Result |
| --- | --- | --- |
| Add an OAuth secret-file input to the SDK child environment | `test_mlflow_sdk_environment_projects_only_the_selected_identity[dynamic]` | Exit 1. The SDK environment allowlist assertion detected the new credential input. |
| Remove durable non-dispatch recording | `test_dynamic_acquisition_failure_leaves_mutation_retryable_only_as_non_dispatch[RUN]` | Exit 1. The SQL witness stayed `DISPATCH_POSSIBLE` instead of `NOT_DISPATCHED`. |
| Treat a 403 as eligible for a credential refresh and retry | `test_runtime_transport_uses_real_exchange_and_sdk_over_tls[denied-run.get-AUTHORIZATION_FAILURE]` | Exit 1. The real controlled TLS endpoint observed two exchanges for the single denied read. |

## Verification

Baseline before changes, on `19ba3eb`:

```bash
python -m pytest tests/ml/test_mlflow_auth.py tests/ml/test_mlflow_recovery.py \
  tests/ml/test_mlflow_network_contract.py tests/ml/test_local_serving_recovery.py \
  tests/ml/test_serving_runtime.py -q -rs
```

Exit 0. **199 passed, 3 skipped** in 22.68 seconds. The three skips were
unenrolled HTTP MLflow tracking recovery, the TLS proxy backed by actual
HTTP MLflow, and the Serving TCP recovery configuration.

Candidate runs use Linux, Python 3.12.14, the existing SDK dependencies and
MLflow 3.18.0, Torch 2.6.0 CPU and isolated synthetic credentials. The SQL profiles use private Redis 8.0.2
and RabbitMQ 4.0.5 listeners. PostgreSQL 17.12 additionally uses the
documented writer, Gateway and Serving Identity DSNs and required Serving
TCP recovery. Shell variables below denote owned synthetic fixtures.

```bash
python -m pytest tests/ml tests/test_boundaries.py -q -rs \
  --junitxml="$EVIDENCE_DIR/sqlite.xml"
python -m pytest tests/ml tests/test_boundaries.py -q -rs \
  --junitxml="$EVIDENCE_DIR/postgres.xml"
python -m pytest tests/ml/test_mlflow_auth.py tests/ml/test_mlflow_recovery.py \
  tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py \
  tests/ml/test_local_serving_recovery.py tests/ml/test_serving_runtime.py \
  tests/ml/test_prediction_catalog_e2e.py -q -rs --junitxml="$EVIDENCE_DIR/scoped-auth.xml"
python -m pytest tests/ml/catalog tests/ml/ingestion tests/test_boundaries.py \
  -q -rs --junitxml="$EVIDENCE_DIR/ide-runtime.xml"
python -m pytest tests/ml/test_openapi_contract.py tests/ml/test_openapi_export.py \
  -q --junitxml="$EVIDENCE_DIR/openapi.xml"
ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py \
  tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py \
  -q -rs --junitxml="$EVIDENCE_DIR/tracking-http.xml"
```

| Check | Exit | Passed | Failures / errors | Skipped | Duration |
| --- | ---: | ---: | ---: | ---: | ---: |
| Focused MLflow, Serving and publication, initial executable | 0 | 235 | 0 / 0 | 13 | 55.66 s |
| DIE / IDE and architecture, initial executable, RAM retry | 0 | 1,316 | 0 / 0 | 6 | 132.56 s |
| Initial OpenAPI suite | 0 | 35 | 0 / 0 | 0 | 5.53 s |
| Corrected candidate, focused Control, MLflow and Serving | 0 | 273 | 0 / 0 | 3 | 37.05 s |
| Corrected candidate, architecture and OpenAPI | 0 | 197 | 0 / 0 | 0 | 5.95 s |
| Corrected candidate, full SQLite contracts | 0 | 2,822 | 0 / 0 | 40 | 521.82 s |
| Corrected candidate, full PostgreSQL contracts | 0 | 2,839 | 0 / 0 | 23 | 578.71 s |
| Corrected candidate, tracking/recovery over actual loopback MLflow | 0 | 92 | 0 / 0 | 0 | 227.96 s |

The corrected-candidate focused check adds `tests/ml/test_runtime_logging.py`
to the baseline command. The corrected architecture and OpenAPI check runs
`python -m pytest tests/test_boundaries.py tests/ml/test_openapi_contract.py
tests/ml/test_openapi_export.py -q`. Baseline and candidate HTTP exports from
`test_live_network_http_export` are byte-identical for Management and
Prediction (`cmp` exit 0 for each). The initial and corrected focused suites
use different test selections.

The exact CI Pyflakes command
`python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py`
passed on both executable revisions. Scoped strict mypy passed for MLflow
Infrastructure and typed configuration. The repository's boundaries,
deployment, Init, Ingestion, Kubernetes model, Kubernetes acceptance,
Serving Runtime, Training Runtime, EBM typing, documentation, manifest
and Git whitespace checks passed. The updated SVG rendered successfully
and was inspected.

The first standalone Catalog/Ingestion pass ran out of working-filesystem
space. It ended with exit 1, 945 passes, 1 failure, 370 setup or teardown
errors and 6 skips. Its unchanged executable subsequently passed all
1,316 applicable cases in isolated memory-backed storage. The first full
SQLite run ended with exit 1 and 12 Control runtime logging failures,
2,810 passes and 40 skips. That compatibility fault is addressed by the
corrected candidate. The first PostgreSQL run was interrupted by executor
loss before reporting a result. Those initial runs are excluded from the
passing full-contract counts.

The standalone DIE/IDE suite retains six intentional live-provider
opt-in skips. The controlled focused suite skips its unenrolled actual
MLflow and Serving TCP fixtures. The full profiles retain unavailable
external-provider, full-stack and dedicated tracking fixture skips.
SQLite additionally skips cases that require PostgreSQL Identity and
TCP recovery. The dedicated actual MLflow run enables its active recovery
fixtures and uses the disposable PostgreSQL Identity roles. Its TLS
proxy case includes the real SDK and synthetic issuer with authenticated
writer upload, reader download, exact digest verification and observed
403 denial of a reader mutation. It exercises a local disposable service.

The isolated runs released all provisioned database, broker, cache and
tracking ports. One detached Serving fixture from the corrected PostgreSQL run
was stopped, with physical exit confirmed. Previous-session orphaned PostgreSQL and EPMD fixtures
were stopped after proving task ownership. Full Docker and enterprise
provider or SITE campaigns were left unexecuted. The shared workspace
reached its storage limit during the first run and is unsuitable for
a full Docker campaign.

## Qualification and handoff

- DMA-PR03 owns operator enrollment, initializer and deployment overlay
  integration, secret mount projection and rotation procedure. Preserve
  writer/reader identity separation and the no-secret Serving process.
- DMA-PR04 owns deployment/runtime qualification, including independent
  issuer token coexistence, revocation, exact-bundle permission boundaries,
  TLS trust, resource authorization and actual identity isolation.
- Distinct configured client IDs do not establish independently authorized
  actors. Verify effective privileges, denial of writes by the reader and
  access denial for unshared resources with each approved service.
- Preserved release gates remain authoritative. No external deployment, SITE
  exercise, release approval or release tagging was performed.
- Full Docker Backend and native Kubernetes live gates remain separate from
  the disposable process-based results in this report.

## Git delivery inventory

The implementation is in `feat(mlflow): integrate scoped dynamic credentials
with runtime and recovery` and `fix(runtime): preserve static Control
serving composition`. A documentation commit adds the qualification report
and synchronizes the manifest. Protected Domain, Application, HTTP APIs, provider
ingestion/catalog source, frontend, deployment definitions, dependencies and
CI workflow files have no changes from the selected master.

| Responsibility | Changed paths |
| --- | --- |
| Bootstrap runtime composition | `bootstrap/ml_cli.py`, `bootstrap/ml_config.py`, `bootstrap/ml_serving.py`, `bootstrap/ml_serving_wiring.py`, `bootstrap/ml_wiring.py` |
| Operator entry points | `bootstrap/mlflow_recovery.py`, `bootstrap/prediction_contract_cli.py` |
| MLflow Infrastructure | `src/infrastructure/mlflow/auth.py`, `src/infrastructure/mlflow/environment.py`, `src/infrastructure/mlflow/tracking.py`, `src/infrastructure/mlflow/transport.py` |
| Local deployment and materialization | `src/infrastructure/deployment/local_serving.py`, `src/infrastructure/serving/materializer.py` |
| Tests | `tests/ml/test_local_serving_recovery.py`, `tests/ml/test_mlflow_auth.py`, `tests/ml/test_mlflow_network_contract.py`, `tests/ml/test_mlflow_recovery.py`, `tests/ml/test_prediction_catalog_e2e.py` |
| Maintained documentation | `docs/architecture.md`, `docs/dependency-recovery.md`, `docs/deployment/dynamic-mlflow-authentication.md`, `docs/diagrams/dynamic-mlflow-credential-exchange.svg`, `docs/serving-runtime-recovery.md` |
| Delivery | This report and `FILE-MANIFEST.json` |

The delivery receipt includes the matching local and remote HEADs, clean
working tree and comparison with the tested executable. Raw test output
and runtime credentials are kept out of Git.

`SITE_QUALIFICATION_PENDING`

## FIX01 follow-up

The [FIX01 delivery report](DMA_PR02_FIX01_AUTHENTICATION_BOUNDARY_DELIVERY_REPORT.md)
records the reader enrollment, generation invalidation and terminal lease
findings, their corrections and independently rerun qualification. The
results above remain bound to the original DMA-PR02 executable.
