# DMA-PR02-FIX01 Authentication Configuration and Runtime Boundary Hardening

| Item | Evidence |
| --- | --- |
| Review baseline | `6879b24df228bdb130894ed1f624e20a2305fc2c`, verified against the remote feature branch |
| Branch | `feature/mlflow-dynamic-auth-runtime` |
| Tested executable | `c372be12edfa6e08ac08444a687b6c875f12e8df` |
| Tested Git tree | `117f9f1b3c75f0d0c55410b65cab0856703dc0a7` |
| Delivery | The documentation commit carrying this report keeps the tested executable files byte-identical. |
| Implementation readiness | **READY_FOR_REVIEW** |
| External deployment and SITE | **PENDING** |

The [original DMA-PR02 report](DMA_PR02_DYNAMIC_MLFLOW_RUNTIME_DELIVERY_REPORT.md)
continues to describe its own tested executable. The results below are
specific to FIX01.

## Findings, reproduction and corrections

The first targeted run added controlled witnesses against the reviewed
production source, before changing it. It yielded **14 passes and 9
expected failures**. The failures comprised six configuration and
composition cases, two timed 401 cases and one stale SQL completion case.
Fixtures used synthetic identities and reserved example domains.

| Finding | Baseline witness | Correction |
| --- | --- | --- |
| F01 | Dynamic writer configuration could leave the reader with an empty credential map. Supervisor and Control accepted it, and contract publication reached the SDK dispatch boundary. A whitespace-only bearer was also accepted. A scoped static reader paired with a dynamic writer missed the prepared-bundle local Control path. | Validate the reader in the shared materializer composition. Require a distinct dynamic reader or complete scoped static Basic or bearer configuration when a dynamic writer is configured. Reject incomplete, conflicting or blank profiles before SDK dispatch. Local Control prepares verified artifacts with its reader in both dynamic and mixed profiles. Legacy static and deliberately unauthenticated profiles remain supported. |
| F02 | A test held the provider lock after a simulated SDK HTTP 401, with a 500 ms caller budget. Both a lookup and a mutation were still waiting when the 1.5-second witness timed out. | Revoke the matching cached snapshot without taking the state-publication lock. The next credential read cannot reuse that snapshot. Old and foreign generations cannot revoke a replacement. The lookup may use its existing single safe retry budget. An uncertain mutation is never replayed. |
| F03 | Acquisition near or beyond the synchronization deadline was already bounded. A separate lock witness demonstrated a concrete persistence defect. Completion sampled time before the database lock wait, then returned `DONE` with the original lease already expired. | Lock and read the matching pending lease before sampling the expiry clock. The SQLite write transaction and PostgreSQL row lock both establish the boundary. A successor re-observes the exact remote run before deciding whether termination is needed. |

### Protected boundaries

- The configuration matrix covers paired dynamic credentials, scoped
  Basic and bearer credentials, ambient-only and missing credentials,
  incomplete Basic, whitespace bearer, conflicting profiles, reused
  identities, and legacy anonymous and static modes.
- Supervisor evaluation and Control use the shared validated materializer.
  Prediction publication stops before MLflow dispatch when an explicit
  reader is missing. Tests verify that dynamic and mixed local Serving
  paths pass only the prepared bundle context to the child. Exact digest
  verification, cache-miss denial, failed candidate behavior and ACTIVE
  route fencing remain exercised.
- The 401 tests hold the provider lock until the transport has returned
  the original remote rejection. A blocked safe retry remains within
  the existing deadline. A later read acquires a replacement JWT.
  Generation-safety coverage verifies that a late 401 cannot invalidate
  an already published replacement.
- Terminal tests exercise acquisition just within the reserved window,
  expiry of the operation window while SQL authority is still valid,
  expiry of SQL ownership during initial acquisition, and a remote
  termination whose read-back credential acquisition expires. The stale
  owner cannot establish SQL completion. A successor can verify the
  existing terminal state without another mutation. The separate database
  contention test exercises the lease check after the lock wait.
- The existing journal, SDK dispatch classifications, 12-second and
  30-second operation budgets, terminal lease length, retry rules,
  public API and authentication enrollment contracts are retained.

## Verification ledger

The corrected executable ran in Linux with Python 3.12.14, the existing
locked provider SDK dependencies, and isolated loopback fixtures.
Full SQLite and PostgreSQL runs used private PostgreSQL 17.12, Redis 8.0.2
and RabbitMQ 4.0.5 fixtures as applicable. The separate actual MLflow
suite used MLflow 3.18.0 and the isolated PostgreSQL Identity scope.

| Check | Exit | Passed | Failures / errors | Skipped | Duration |
| --- | ---: | ---: | ---: | ---: | ---: |
| Controlled baseline reproduction | 1 | 14 | 9 / 0 | 0 | 3.99 s |
| Corrected targeted boundary cases | 0 | 31 | 0 / 0 | 0 | 1.73 s |
| MLflow, Serving, Control and publication | 0 | 307 | 0 / 0 | 3 | 63.77 s |
| Architecture tests and OpenAPI | 0 | 197 | 0 / 0 | 0 | 5.95 s |
| SQLite complete contracts | 0 | 2,849 | 0 / 0 | 40 | 514.80 s |
| PostgreSQL complete contracts | 0 | 2,866 | 0 / 0 | 23 | 558.79 s |
| Tracking and recovery on local disposable MLflow | 0 | 97 | 0 / 0 | 0 | 229.51 s |

Baseline command and corrected targeted command used these selectors:

```bash
python -m pytest tests/ml/test_mlflow_runtime_config.py \
  tests/ml/test_mlflow_auth.py::test_transport_401_respects_deadline_while_provider_state_is_locked \
  tests/ml/test_mlflow_recovery.py::test_sync_credential_acquisition_is_bounded_by_terminal_authority \
  tests/ml/test_mlflow_recovery.py::test_sync_completion_rechecks_lease_after_waiting_for_database_lock \
  -q --tb=short
```

The corrected targeted run additionally selects
`test_transport_401_does_not_invalidate_already_published_new_generation`
and `test_dynamic_reader_prepares_only_verified_bytes_before_local_launch`.
It also includes the additional confirmation-expiry case in the
terminal authority test.

Candidate-bound focused and full commands:

```bash
python -m pytest tests/ml/test_mlflow_runtime_config.py tests/ml/test_mlflow_auth.py \
  tests/ml/test_mlflow_recovery.py tests/ml/test_mlflow_network_contract.py \
  tests/ml/test_local_serving_recovery.py tests/ml/test_serving_runtime.py \
  tests/ml/test_runtime_logging.py tests/ml/test_prediction_catalog_e2e.py -q -rs
python -m pytest tests/test_boundaries.py tests/ml/test_openapi_contract.py \
  tests/ml/test_openapi_export.py -q
python -m pytest tests/ml tests/test_boundaries.py -q -rs
ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py \
  tests/ml/test_mlflow_network_contract.py tests/ml/test_experiment_tracking.py -q -rs
python -m pytest tests/test_summarize_qualification.py -q
python -m pyflakes bootstrap src tests/ml scripts/export_openapi.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check
```

Management and Prediction HTTP OpenAPI documents match the reviewed
baseline byte-for-byte. Ruff lint and formatting, scoped strict typing,
the CI Pyflakes command, documentation, file manifest, architecture,
Serving, deployment, Ingestion, Training Runtime, Kubernetes acceptance
definitions, EBM typing, MQR evidence aggregation (23 tests) and Git diff
checks all passed.

The controlled MLflow/Serving suite retains its three unenrolled HTTP
MLflow and Serving TCP skips. The full contract profiles retain the
existing gated external live-provider and full-stack fixture skips.
SQLite also skips PostgreSQL Identity and Serving TCP enrollment cases.
The dedicated actual loopback MLflow run exercises real SDK tracking and
recovery, including the synthetic TLS issuer, separate writer and reader
artifact access, and an actual simulated authorization denial over HTTP.
Its server and PostgreSQL Identity fixtures are local test services.

All owned SQL, broker, cache and tracking ports were released. Full Docker, native Kubernetes live deployment and enterprise provider or SITE campaigns remain unexecuted.

## Delivery files

| Responsibility | Files |
| --- | --- |
| Reader enrollment and Control composition | `bootstrap/ml_wiring.py`, `bootstrap/ml_cli.py` |
| Credential state and transport configuration | `src/infrastructure/mlflow/auth.py`, `src/infrastructure/mlflow/transport.py` |
| Terminal synchronization | `src/infrastructure/persistence/tracking_operations.py` |
| Controlled regression cases | `tests/ml/test_mlflow_runtime_config.py`, `tests/ml/test_mlflow_auth.py`, `tests/ml/test_mlflow_recovery.py`, `tests/ml/test_local_serving_recovery.py` |
| Maintained documentation | `docs/dependency-recovery.md`, `docs/deployment/dynamic-mlflow-authentication.md`, `docs/serving-runtime-recovery.md` |
| Reports and inventory | The original and FIX01 DMA-PR02 reports and `FILE-MANIFEST.json` |

Public APIs, Domain and Application source, native provider implementations,
frontend, deployment configuration, requirements locks and CI workflows
have no FIX01 changes. Historical DIE, IDE and MQR qualification gates
retain their existing requirements and evidence. Actual external deployment
and SITE qualification remain pending.

`SITE_QUALIFICATION_PENDING`
