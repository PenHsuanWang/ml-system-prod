# Databricks EBM staging evidence hardening

The follow-up on `fix/databricks-ebm-staging-evidence` builds on reviewed commit
`ee052a24dcfe9fb81b4c31198f5514949d04e1ad` and master baseline
`f63a650b6179ab59ffefa768c0796e3c403c37e5`.

## Findings

| Finding | Disposition |
| --- | --- |
| CR-01 | The CLI returned success for a request naming snapshot A after its catalog JSON was replaced with a valid snapshot B. The follow-up reuses the catalog identity verifier and scopes the query by tenant, ownership and publication state. The result endpoint uses the job's authoritative snapshot ID. |
| CR-02 | The [ingestion runbook](../databricks-ingestion-runbook.md) documents the trusted operator entry point, identity and storage checks, and safe failure diagnostics. |
| CR-03 | Management logs the cumulative value and configured limit for each exceeded Dataset Build input dimension with the request ID. The HTTP error envelope is unchanged and no job is created. |
| CR-04 | Ingestion logs the effective approved limits and parent observations for record and byte overflow. Both errors remain non-retryable. The IPC protocol still sends only fixed error categories. |
| CR-05 | Deferred. The operator CLI retains its generic failure envelope. Catalog identity corruption is normalized to a safe storage error. |
| CR-06 | The existing JSON formatter carries request and job correlation. |
| CR-07 | Regression coverage includes substituted and mismatched metadata, manifest and payload tampering, admission, both subprocess overflow paths, SQL failure state, publication, cleanup and redaction. |
| CR-08 | This report and the tracked-file manifest record the release evidence. |

## Implementation

| Source files | Change |
| --- | --- |
| `src/infrastructure/ingestion/persistence/ingestion_jobs.py`, `src/application/ingestion/service.py` | Use authoritative SQL identity for snapshot reads and job results. |
| `src/application/datasets/builder.py`, `src/application/datasets/build_jobs.py`, `src/domain/datasets/ebm_builder.py` | Carry and log only the exceeded input dimensions and their cumulative totals. |
| `src/domain/ingestion/errors.py`, `src/infrastructure/ingestion/adapters/databricks_client.py`, `src/application/ingestion/supervisor.py` | Attach parent stream counts to the existing typed errors and log the effective budgets. |

Implementation fingerprint is the SHA-256 of
`git diff --binary ee052a2 HEAD -- src tests docs/databricks-ingestion-runbook.md`,
`1de73a894398daa643bd65a1415d7b0b314dd7e958db29194a92537068107d6f`.

## Verification

Commands used Python 3.12.16 with CPU PyTorch 2.6.0. PostgreSQL 17, RabbitMQ
4.4 and Redis 7 used disposable local containers. The pre-fix CLI regression
failed as expected because it returned exit zero for the substituted snapshot.

| Command | Outcome |
| --- | --- |
| `python scripts/check_boundaries.py` | PASS |
| `python scripts/check_ingestion.py` | PASS, including ingestion lint, format and typing |
| `python scripts/check_ebm_typing.py` | PASS |
| `python scripts/check_docs.py` | PASS |
| `python scripts/update_manifest.py` and `python scripts/update_manifest.py --check` | PASS |
| `git diff --check` | PASS |
| `python -m pytest -q -rs -p no:cacheprovider tests/ml/ingestion tests/ml/dataset_builder` | SQLite and PostgreSQL each had 534 passed, 1 skipped. The skipped Databricks case requires approved live fixtures and credentials. |
| `python -m pytest -q -rs -p no:cacheprovider tests/ml tests/test_boundaries.py` | 1,545 passed, 3 skipped. The skips were the protected Databricks fixture and two cases that need the isolated Compose stack. |
| `docker-compose … run --rm --no-deps acceptance` | BLOCKED in the combined run. The outer 420-second limit expired before pytest completed. The reported CLI snapshot verification case passed on its own inside the acceptance container. |
| `docker-compose … run --rm --no-deps -e ML_REQUIRE_STACK_ACCEPTANCE=1 acceptance python -m pytest -q -p no:cacheprovider tests/ml/ebm/test_realdata_e2e.py::test_raw_snapshots_to_real_worker_mlflow_controller_and_http_gateway` | 1 passed, `ENGINEERING_E2E_PASSED`. Synthetic inputs completed the lifecycle through the local MLflow run and model registry, Controller and HTTP Gateway. |
| `docker-compose … run --rm --no-deps -e ML_REQUIRE_STACK_ACCEPTANCE=1 acceptance python -m pytest -q -p no:cacheprovider tests/ml/integration/test_backend_stack.py` | 1 passed in a fresh disposable stack, including rollout, rollback and revocation. |
| Live Databricks, real-data EBM and enterprise MLflow | NOT_RUN. Approved Databricks fixtures and credentials, enterprise labels and target MLflow access were unavailable. |

## Staging retest

1. Use the same approved source versions and predicates to publish bounded FDC and
   lot occupation snapshots. Save the job IDs, source revisions and digests.
2. Use the approved operator role and published storage to run `verify-snapshot`
   against both snapshots. Compare its counts, sizes and digests with the API.
3. Use disposable fixtures for deliberate corruption and limit overflow. Check
   request or job correlation, SQL outcomes, and the absence of a partial snapshot.
   Parent counters describe row frames consumed by its stream. Warehouse scan
   counts and child processing totals require separate evidence.

Live Databricks, enterprise MLflow registration and real-data EBM reproduction
require approved target-environment fixtures and credentials.
