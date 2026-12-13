# DIE-PR06 Integrated E2E & Release Qualification Delivery Report

## A. Executive Summary

- **Work Package**: DIE-PR06 — Integrated E2E & Release Qualification (final qualification package for DIE-PR01..DIE-PR05).
- **Development Baseline**: Verified merged `master` commit `59393b9a20e7798fec92b4b46fe3e936277f2561` (PR #92 merged under explicit owner merge exception; prior PR #92 reviewed HEAD `8c5fc476d12c6eb1dc7562a0f406723786c4987d`).
- **Implemented Qualification Capabilities**:
  - Extended Compose configuration, upgrade, disablement, and hybrid enterprise topology qualification (`tests/ml/init_setup/test_provider_compose_deployment.py`, 8 cases).
  - Added live provider-enabled Compose runtime qualification (`scripts/qualify_provider_compose_runtime.py`) verifying real running `postgres`, `migrate`, `management`, and `ingestion-worker` containers generated through `bootstrap.init_config` / `bootstrap.init_providers` without hand-editing.
  - Added provider-enabled Kubernetes runtime verification (`scripts/verify_k8s_provider_runtime.py` + `tests/ml/k8s/test_provider_runtime_qualification.py`).
  - Added integrated cross-provider Data-to-ML lifecycle qualification (`tests/ml/integration/test_multi_source_lifecycle.py`) covering `DATA-01` (File Batch), `DATA-02` (Controlled Oracle), `DATA-03` (Controlled S3), `DATA-04` (Controlled Oracle FDC + Controlled S3 Wafer -> EBM Dataset Build -> Real CPU EBM Training -> Evaluation -> 5-role Separation of Duties Governance -> Deployment -> HTTP Serving Prediction -> Complete Immutable Lineage + Fresh Isolated Repeat), and M5 negative security/tampering cases.
  - Added multi-source operational reliability qualification (`tests/ml/integration/test_multi_source_operations.py`) covering credential/CA rotation, S3 discovery cursor TTL expiry / restart / revocation / cross-tenant rejection, and bounded acquisition row/byte limits.
  - Added operator & QA documentation (`docs/deployment/multi-source-integrated-qualification.md`) linked from `docs/README.md`.
- **Actual Runtime Results**:
  - `Q0` Static/Architecture/Typing/Docs/Manifest checks: **PASS** (13/13 checks passed; macOS-only `os.pidfd_*` mypy platform notice recorded for `check_serving_runtime.py`).
  - `Q1` Controlled Oracle/S3 SDK, Native Discovery, Multi-source Approval & Source Management (Linux container, Python 3.12.13, `oracledb==3.4.2`, `boto3==1.42.42`, `botocore==1.42.42`): **300 passed, 4 skipped** (exact 4 opt-in external live provider cases).
  - `Q1/Q2` PostgreSQL `ingestion-container` qualification (`postgres:17-alpine` + `Dockerfile.ml` `ingestion-test` target): **10 passed, 0 skipped**.
  - `Q2` Provider-enabled Compose model qualification (8 cases) + `scripts.verify_init_compose`: **PASS** (8/8 passed; all profiles verified).
  - `Q2` Live provider-enabled Compose runtime (`scripts/qualify_provider_compose_runtime.py`): **PASSED** in 28.89s (real non-root containers, exact role-specific secret isolation verified inside containers, pinned SDKs verified, readiness + Management HTTP APIs verified, CPU/RSS measured).
  - `Q2` Frontend build, OpenAPI codegen determinism, Vitest unit suite (36 files: 415 passed, 1 skipped), and 5 Native Discovery Chromium E2E flows against Linux `native_browser_fixture`: **PASS** (5/5 Chromium passed in 7.4s).
  - `Q2` Cross-provider Data-to-ML lifecycle (`DATA-01`..`DATA-04` + M6 real CPU EBM training & serving + isolated repeat + M5 negatives) & M7 operational reliability on Linux (`torch==2.6.0` CPU): **8 passed, 0 skipped** in 6.42s.
  - `Q2` Kubernetes storage fault contracts on Linux (`tests/ml/k8s/test_storage_faults.py`): **22/22 passed** (offline K8s foundation/production suite: 289 passed + 2 new provider isolation tests passed).
  - `Q4` Real TLS-verified disposable MinIO live acquisition (`test_enrolled_live_object`) and live discovery (`test_opt_in_live_native_discovery[s3]`) with separate read-only IAM principals: **2 passed, 0 skipped** in 0.95s.
- **Confirmed Product Defects**: None requiring product-code changes. (Platform-specific observations on macOS host: Linux-only `renameat2(RENAME_NOREPLACE)` and `os.pidfd_open` require Linux execution; macOS `/var -> /private/var` symlink requires `TMPDIR=/private/tmp` for `PrivateFiles` symlink guard.)
- **Remaining Blockers**:
  - Full Docker Backend Stack (`verify_ml_acceptance.py --require-stack` inside `acceptance` container): **BLOCKED** locally (`INSUFFICIENT_DOCKER_STORAGE`: Docker Desktop VM has only 4.8 GiB free out of 58.4 GiB; 50.6 GiB belongs to user-owned projects that must be preserved).
  - Live Kubernetes cluster execution (`.github/workflows/k8s-acceptance.yml` and live `verify_k8s_provider_runtime.py`): **BLOCKED** locally (`NO_KUBERNETES_CLUSTER`: `minikube` not installed, `kubectl` current-context unset).
  - External live Oracle, AWS S3, and Databricks fixtures: **NOT_RUN / BLOCKED** (`EXTERNAL_FIXTURE_UNAVAILABLE`).
  - Hosted GitHub Actions CI: **BLOCKED** (`HOSTED_CI_EXECUTION_BLOCKED` — prior runs `49128886469` and `49128886589` concluded before runner execution; no unauthorized dispatch attempted; `gh` CLI not installed locally).
  - Enterprise target-site (`SITE`) qualification and MLflow DMA-PR02 runtime integration: **NOT_VERIFIED / PENDING**.
- **Decisions**:
  - Engineering implementation: `DIE_PR06_IMPLEMENTATION_READY_FOR_REVIEW`
  - Overall production release: `RELEASE_NO_GO` (explicit owner approval and all mandatory deferred gates remain required).

---

## B. Git Evidence

- **Starting `origin/master`**: `59393b9a20e7798fec92b4b46fe3e936277f2561`
- **Actual development baseline**: `59393b9a20e7798fec92b4b46fe3e936277f2561` (exact match; master did not advance)
- **Target branch**: `test/multi-source-integrated-qualification`
- **Commit sequence** (before final docs/manifest commit):
  1. `fbb78e3` — `test(compose): qualify native provider runtime deployment`
  2. `0c58912` — `test(k8s): qualify provider-enabled private runtime configuration`
  3. `0dc4153` — `test(e2e): qualify cross-provider dataset and ML lifecycle`
  4. `57391d4` — `test(operations): qualify provider recovery and resource boundaries`
  5. Final commit — `docs(qualification): integrate multi-source evidence and release gates` (includes `docs/deployment/multi-source-integrated-qualification.md`, `docs/README.md`, `DIE_PR06_INTEGRATED_QUALIFICATION_DELIVERY_REPORT.md`, and regenerated `FILE-MANIFEST.json`)
- **Changed-file inventory**:
  - `scripts/qualify_provider_compose_runtime.py` (new)
  - `scripts/verify_k8s_provider_runtime.py` (new)
  - `tests/ml/init_setup/test_provider_compose_deployment.py` (extended)
  - `tests/ml/k8s/test_provider_runtime_qualification.py` (new)
  - `tests/ml/integration/test_multi_source_lifecycle.py` (new)
  - `tests/ml/integration/test_multi_source_operations.py` (new)
  - `docs/deployment/multi-source-integrated-qualification.md` (new)
  - `docs/README.md` (updated index link)
  - `DIE_PR06_INTEGRATED_QUALIFICATION_DELIVERY_REPORT.md` (new)
  - `FILE-MANIFEST.json` (regenerated via `scripts/update_manifest.py`)
- **Preserved user-owned untracked files**: `FULLSTACK_ENGINEERING_DEVELOPMENT_PLAN_v1.1.1.md` and `docs/architecture/` were left completely untouched and unstaged.

---

## C. Existing Framework Reuse

Reused without creating a competing E2E framework:

- **Init & Compose**: `bootstrap.init_config`, `bootstrap.init_providers`, `bootstrap.init_files.PrivateFiles`, `scripts.verify_init_compose`, `scripts.create_ml_env.operator_identity_url`, `tests.ml.init_setup.conftest`, `tests.ml.ingestion.multi_source_fixture`.
- **Backend & Acceptance**: `Dockerfile.ml` (`ingestion-test` target), `requirements-providers.lock`, `scripts/verify_ml_acceptance.py`, `tests/ml/test_acceptance_failures.py`, `tests/test_summarize_qualification.py`, `bootstrap.ebm_cli`.
- **Ingestion & Catalog**: `bootstrap.ingestion_wiring.build_ingestion`, `OracleSQLBatchAdapter`, `S3ObjectBatchAdapter`, `LocalRawSnapshotStore`, `S3Discovery`, `FileDiscoveryPolicy`, `tests/ml/catalog/native_browser_fixture.py`, `tests/ml/ingestion/s3/test_s3_live.py`, `tests/ml/catalog/test_native_discovery_sdk.py`.
- **Dataset Build, Training & Serving**: `bootstrap.dataset_build_wiring.build_worker`, `DatasetBuildService`, `EBMNativeDatasetBuilder` (`v1.1.0`), `EBMFileDatasetSource`, `bootstrap.ml_wiring.build_components`, `bootstrap.ml_api.create_app`, `bootstrap.ml_serving.create_app`, `EBMRuntime`, `tests.ml.dataset_builder.conftest.raw_records`, `tests.ml.ebm.test_platform_training.ebm_intent`.
- **Kubernetes**: `scripts/k8s_production.py`, `deploy/k8s/base/files/prepare_runtime.py`, `tests/ml/k8s/*`, `tests/k8s/*`.

Newly introduced components (only where persistent qualification coverage was missing):

1. `scripts/qualify_provider_compose_runtime.py` — automated live Docker Compose runtime & container-internal isolation verifier for all 4 native capabilities.
2. `scripts/verify_k8s_provider_runtime.py` + `tests/ml/k8s/test_provider_runtime_qualification.py` — live Kubernetes pod isolation & NetworkPolicy verifier (explicit context/namespace only) + offline unit tests.
3. `tests/ml/integration/test_multi_source_lifecycle.py` — cross-provider `DATA-01`..`DATA-04` + M6 real CPU EBM training/governance/serving + isolated repeat + M5 negative cases.
4. `tests/ml/integration/test_multi_source_operations.py` — M7 credential/CA rotation, S3 cursor lifecycle, and bounded acquisition limits.

---

## D. Deferred DIE-PR05 Qualification

- **Provider SDK lock pins (`requirements-providers.lock`)**: Verified via `pip install --require-hashes -r requirements-providers.lock` and `pip check` on both Python 3.12.12 host venv and Linux `Dockerfile.ml` `ingestion-test` image (`Python 3.12.13`):
  - `oracledb==3.4.2`
  - `boto3==1.42.42`
  - `botocore==1.42.42`
  - `torch==2.6.0` (CPU)
- **Full Docker Backend Stack (`--require-stack`, strict zero-skipped gate)**: **BLOCKED** on this local host due to insufficient Docker VM storage (4.8 GiB available in 58.4 GiB VM; user-owned images/volumes preserved). Must run on a Linux host or authorized hosted CI runner with >=16 GiB free Docker storage.
- **PostgreSQL `ingestion-container` job (`ml-ci.yml`)**: **PASSED** (10 passed, 0 skipped in 3.90s against real `postgres:17-alpine`).
- **Actual provider-enabled Compose runtime**: **PASSED** (`PROVIDER_COMPOSE_RUNTIME: PASSED` in 28.89s). Verified inside live containers:
  - `management` (UID 501, GID 20): acquisition config/policy read-only regular `0o600` files; acquisition secrets **UNAVAILABLE** (`exists: false`); discovery config/policy/secrets readable; `/health/ready` = `true`; `/api/v1/catalog/native/providers` = `{"databricks": false, "oracle": true, "s3": true}`.
  - `ingestion-worker` (UID 501, GID 20): acquisition config/policy/secrets read-only regular `0o600` files; discovery config/secrets **UNAVAILABLE** (`exists: false`); `bootstrap.ingestion_cli health` = `{"ready": true, ...}`.
- **Actual Kubernetes runtime**: Offline foundation/production manifests & Linux storage fault contracts **PASSED** (289 + 22 + 2 tests); live cluster execution **BLOCKED** locally (`minikube` not installed, no active cluster context).

---

## E. Provider Matrix

| Provider | Controlled SDK (`Q1`) | Live Acquisition (`Q4`) | Live Discovery (`Q4`) | Runtime Deployment (`Q2`/`Q3`) |
|---|---|---|---|---|
| File Batch | PASS (`DATA-01`, `test_file_adapter.py`) | N/A (local approved root) | N/A | PASS (Compose model & `ingestion-container`); Full Backend Stack BLOCKED locally |
| Databricks | PASS (controlled contracts & browser regression) | NOT_RUN (approved external Warehouse unavailable) | NOT_RUN (approved external Warehouse unavailable) | PASS (Compose model & `verify_init_compose`); Live cluster BLOCKED |
| Oracle | PASS (Linux controlled SDK + `DATA-02` + `DATA-04`) | NOT_RUN (`DIE_ORACLE_LIVE_CONFIG` unavailable) | NOT_RUN (`DIE_LIVE_ORACLE_DISCOVERY` unavailable) | PASS (Compose live runtime + isolation); Live K8s cluster BLOCKED |
| MinIO | PASS (Linux controlled S3 SDK + `DATA-03` + `DATA-04`) | **PASS** (disposable TLS-verified MinIO, separate IAM principal, 1/1 passed) | **PASS** (disposable TLS-verified MinIO, separate IAM principal, 1/1 passed) | PASS (Compose live runtime + isolation); Live K8s cluster BLOCKED |
| AWS S3 | PASS (Linux controlled S3 SDK) | NOT_RUN (`DIE_S3_LIVE_CONFIG` AWS fixture unavailable) | NOT_RUN (`DIE_LIVE_S3_DISCOVERY` AWS fixture unavailable) | PASS (Compose live runtime + isolation); Live K8s cluster BLOCKED |

---

## F. Multi-source Data Lifecycle

Executed on Linux (`tests/ml/integration/test_multi_source_lifecycle.py`, 5/5 passed):

- `DATA-01` (File Batch FDC + Wafer) -> Raw Snapshots -> EBM Dataset Build v1.0.0 -> verified `(12, 7, 4, 9, 31)` artifact integrity.
- `DATA-02` (Controlled Oracle FDC + Wafer) -> Raw Snapshots (`oracle:scn:1001:...`, `oracle:scn:1002:...`) -> EBM Native Dataset Build v1.1.0 -> verified `(12, 7, 4, 9, 31)` artifact integrity.
- `DATA-03` (Controlled S3 FDC + Wafer) -> Raw Snapshots (`s3:content:...`) -> EBM Native Dataset Build v1.1.0 -> verified `(12, 7, 4, 9, 31)` artifact integrity.
- `DATA-04` (Cross-provider Controlled Oracle FDC + Controlled S3 Wafer) -> Governed Management HTTP API (`/api/v1/ingestion/connections`, `/templates`, `/sources`, `/available-sources`, `/jobs`) -> authoritative Raw Snapshots -> single EBM `DatasetVersion` `(20, 7, 4, 9, 31)` -> verified artifact integrity and deterministic splits.
- `DATA-05` (Databricks + compatible source): **NOT_RUN** against live Warehouse; existing Databricks Dataset Build tests remain preserved in `tests/ml/dataset_builder/test_native.py`.
- **Negative cases verified**: unauthorized registration (`403`), stale template digest (`400`), revoked policy before acquisition (`FAILED`), cross-tenant source use rejected, disabled source version rejected, S3 expected-content mismatch (`SourceChanged`), unsupported Oracle column kind (`SourceRejected`), mismatched Dataset Build manifest digest rejected.

---

## G. Integrated ML Lifecycle

Executed on Linux (`test_data04_cross_provider_full_ml_lifecycle_and_isolated_repeat`, **PASSED**):

- Cross-provider `DatasetVersion` (Oracle FDC + S3 Wafer) submitted to `POST /api/v1/training/jobs` (`ebm_poc_replay_v1`, `ebm_cnn_v1`).
- Real CPU EBM training (`torch==2.6.0`) executed via `components.supervisor().execute(outbox_cmd)`.
- Verified frozen bundle `manifest.json` lineage (`dataset_digest`, `producer.job_id`) and independent evaluation (`ebm-neural-v1`, `engineering-test-only-v1`, `APPROVED_BY_POLICY`).
- Verified 5-role separation of duties: `source_manager`, `data_scientist` (denied `403` on approval & deployment), `model_reviewer` (`201` approval), `deployment_operator` (`202` deployment), `inference_consumer` (`200` prediction matching `EBMRuntime` with `model_version`, `deployment_id`, `x-request-id`; cross-tenant caller rejected `404`).
- Verified complete immutable end-to-end lineage chain and executed a fresh isolated repeat (`tenant-die-run1` vs `tenant-die-run2`) proving distinct immutable snapshot/training/model/deployment IDs with identical deterministic `dataset_digest`.
- Standalone EBM CPU smoke & independent bundle verification (`bootstrap.ebm_cli smoke` + `verify`): **PASSED** (`golden_io: passed`).

---

## H. Browser and API Evidence

- `npm --prefix frontend run verify:codegen`: **PASS** (`GENERATED_AND_DETERMINISTIC`, `openapi-typescript` 7.13.0).
- `npm --prefix frontend run typecheck && npm --prefix frontend run build`: **PASS** (`vite` 8.4.0, 273 modules, built in 262ms).
- `npm --prefix frontend test`: **PASS** (36 test files, 415 passed, 1 skipped in 12.30s).
- Native Discovery Chromium E2E (`PLAYWRIGHT_E2E_PROFILE=native-discovery` against Linux `native_browser_fixture`): **PASS** (5/5 tests passed in 7.4s — Oracle/S3 discovery, Databricks typed registration, stale digest reload & review for both `oracle-sql` and `s3-object`, real browser S3 ingestion & snapshot handoff).
- Reference full-stack Compose browser lifecycle (`run_frontend_compose_e2e.py` / `run_ebm_full_browser_e2e.py`): **BLOCKED** locally by Docker VM storage capacity (4.8 GiB free).

---

## I. Operational Evidence

- **Credential & CA rotation** (`test_multi_source_operations.py`): **PASS** — atomic secret-only and CA content replacement at the enrolled path preserves logical template digest; principal or endpoint changes alter digest and require reapproval.
- **S3 discovery cursor behavior** (`test_multi_source_operations.py`): **PASS** — verified 300s TTL expiration, process restart rejection (process-local cursor state limitation documented), policy revocation rejection, and cross-tenant cursor rejection.
- **Bounded acquisition limits** (`test_multi_source_operations.py`): **PASS** — Oracle record limit and S3 byte limit fail closed.
- **Linux storage & crash recovery** (`tests/ml/k8s/test_storage_faults.py`): **PASS** (22/22 passed on Linux: `renameat2(RENAME_NOREPLACE)`, SIGKILL before/after cut points, concurrent independent publishers, checkpoint resume).
- **Measured Compose runtime resource observations** (`qualify_provider_compose_runtime.py`, idle/post-readiness baseline):
  - `postgres` (`postgres:17-alpine`): `0.09% CPU`, `31.68 MiB` RSS
  - `management` (all 4 native capabilities enabled): `0.13% CPU`, `91.05 MiB / 512 MiB` RSS
  - `ingestion-worker` (Oracle + S3 acquisition enabled): `0.18% CPU`, `40.34 MiB / 512 MiB` RSS
  - Startup + readiness + isolation + API qualification wall time: `28.89s`
- **Storage observations**:
  - Host macOS `/System/Volumes/Data`: 926 GiB total, 43 GiB available, 452M free inodes.
  - Docker Desktop VM (`Docker.raw`): 58.4 GiB total, 50.6 GiB used by pre-existing user projects, 4.8 GiB available before DIE-PR06 (disposable DIE-PR06 images `die-pr06-ingestion-test:local` and `die-pr06-e2e-linux:local` removed after execution).
  - Standard runner 16 GiB storage lifecycle in `.github/workflows/ml-ci.yml` and `k8s-acceptance.yml` preserved unchanged.
  - **Capacity limitation**: Production capacity/SLO compliance is **NOT_VERIFIED** without site-approved workloads and numerical SLO targets.

---

## J. Full Acceptance Matrix

| ID | Command / Test | Candidate | Result | Evidence |
|---|---|---|---|---|
| A01 | `git rev-parse origin/master` | `59393b9a` | PASS | Exact match to `59393b9a20e7798fec92b4b46fe3e936277f2561` |
| A02 | `git show --no-patch 59393b9a` | `59393b9a` | PASS | PR #92 merge exception recorded; `RELEASE_NO_GO` retained |
| A03 | `git rev-parse HEAD` | branch HEAD | PASS | Exact SHA and changed-file inventory recorded |
| A04 | `df -h`, `df -i`, `sysctl`, `docker info` | `59393b9a` | PASS | 8 CPU, 24 GiB RAM, 43 GiB host disk, 4.8 GiB Docker VM free |
| A05 | Tool & daemon preflight | `59393b9a` | PASS | Docker 29.1.3/Compose v5.1.2 active; `minikube`/`gh` absent; no k8s context |
| A06 | External fixture inventory | `59393b9a` | PASS | Local TLS MinIO provisioned; Oracle/AWS S3/Databricks unavailable |
| B01 | `pip install --require-hashes -r requirements-providers.lock` + `pip check` | `59393b9a` | PASS | `oracledb==3.4.2`, `boto3==1.42.42`, `botocore==1.42.42`, `torch==2.6.0` |
| B02 | SQLite Contracts & static checks | branch HEAD | PASS (partial host) | Static checks 13/13 PASS; Linux controlled SDK 300 passed / 4 skipped; EBM smoke PASS |
| B03 | PostgreSQL `ingestion-container` | `59393b9a` | PASS | 10 passed, 0 skipped on `postgres:17-alpine` |
| B04 | `pytest tests/ml/init_setup/test_provider_compose_deployment.py` | branch HEAD | PASS | 8 passed (expanded from 6) on Docker-enabled host |
| B05 | `pytest tests/ml/init_setup` | `59393b9a` | PASS (Linux) / 1 macOS pty | 156 passed on macOS (`test_real_terminal_hides_secret_echo` macOS pty timeout) |
| B06 | `verify_ml_acceptance.py` `EXTERNAL_PROVIDER_CASES` | `59393b9a` | PASS | Exact 4 external live cases preserved in deselection list |
| B07 | `tests/ml/test_acceptance_failures.py` + `tests/test_summarize_qualification.py` | branch HEAD | PASS | Zero-skip gate & negative rejection verified |
| B08 | Full Docker Backend Stack (`compose.ml.acceptance.yaml`) | branch HEAD | BLOCKED | `INSUFFICIENT_DOCKER_STORAGE` (4.8 GiB free in Docker VM) |
| B09 | Strict zero-skipped `FUNCTIONAL_BACKEND_ACCEPTED` | branch HEAD | BLOCKED | Depends on B08 |
| B10 | Existing EBM Live E2E (`test_realdata_e2e.py`) | branch HEAD | BLOCKED | Depends on B08 |
| C01 | `test_provider_disabled_and_upgrade_enable_disable_roundtrip` | branch HEAD | PASS | Provider-disabled Compose model verified |
| C02 | `test_imported_providers_render_only_role_scoped_mounts` | branch HEAD | PASS | All 4 independent capabilities verified |
| C03 | `qualify_provider_compose_runtime.py` | branch HEAD | PASS | Combined 4-capability runtime startup succeeded |
| C04 | `qualify_provider_compose_runtime.py` (`/health/ready`) | branch HEAD | PASS | Management ready + `/api/v1/catalog/native/providers` verified |
| C05 | `qualify_provider_compose_runtime.py` (`ingestion_cli health`) | branch HEAD | PASS | Ingestion Worker `ready: true` |
| C06 | `qualify_provider_compose_runtime.py` container inspect | branch HEAD | PASS | UID 501 / GID 20, read-only mounts, regular `0o600` files |
| C07 | `qualify_provider_compose_runtime.py` Management inspect | branch HEAD | PASS | `oracle/acquisition/secrets` & `s3/acquisition/secrets` `exists: false` |
| C08 | `qualify_provider_compose_runtime.py` Worker inspect | branch HEAD | PASS | `oracle/discovery/*` & `s3/discovery/*` `exists: false` |
| C09 | `test_provider_compose_deployment.py` | branch HEAD | PASS | Unrelated services have zero `/providers/` mounts |
| C10 | `test_hybrid_topology_with_combined_native_providers_and_external_mlflow` | branch HEAD | PASS | External MLflow preserved; no local `mlflow` service |
| C11 | `test_provider_disabled_and_upgrade_enable_disable_roundtrip` | branch HEAD | PASS | Disabled -> enabled -> repeat init (inode preserved) |
| C12 | `test_provider_disabled_and_upgrade_enable_disable_roundtrip` | branch HEAD | PASS | Disablement preserves historical provider files |
| D01 | `.github/workflows/k8s-acceptance.yml` governed lifecycle | branch HEAD | BLOCKED | `NO_KUBERNETES_CLUSTER` (`minikube` absent, no kube context) |
| D02 | Governed Kubernetes fault scenarios | branch HEAD | BLOCKED | Depends on D01 (Linux storage faults 22/22 passed standalone) |
| D03 | Live provider-enabled K8s deployment (`verify_k8s_provider_runtime.py`) | branch HEAD | BLOCKED | `NO_KUBERNETES_CLUSTER`; offline manifest tests PASS (289+2) |
| D04 | `tests/ml/k8s/test_foundation.py` + `tests/k8s/test_production_foundation.py` | `59393b9a` | PASS | Atomic writer & private `0400` projection verified offline |
| D05 | `test_provider_runtime_qualification.py` + `test_production_foundation.py` | branch HEAD | PASS (offline) / BLOCKED (live) | Manifest & verifier isolation passed; live pod exec blocked |
| D06 | `test_provider_runtime_qualification.py` | branch HEAD | PASS (offline) / BLOCKED (live) | Non-root UID check enforced |
| D07 | `test_native_projection_rejects_unsafe_kube_links` + `test_provider_runtime_qualification.py` | branch HEAD | PASS | Unsafe symlinks & mode violations rejected |
| D08 | `test_production_foundation.py` + `verify_k8s_provider_runtime.py` | branch HEAD | NOT_VERIFIED (live CNI) | Manifest CIDR/ports verified; CNI enforcement unverified without cluster |
| D09 | `test_foundation.py` + `test_production_foundation.py` | `59393b9a` | PASS | Immutable `@sha256:` image pins enforced |
| D10 | K8s pod restart & recovery | branch HEAD | BLOCKED | `NO_KUBERNETES_CLUSTER` |
| D11 | `scripts/check_k8s.py` | `59393b9a` | PASS | 37 foundation resources validated; no expanded RBAC |
| D12 | `test_production_foundation.py` | `59393b9a` | PASS | Approved storage & namespace isolation verified offline |
| E01 | `test_oracle_live.py::test_live_oracle_enrolled_read_only_fixture` | `59393b9a` | NOT_RUN | `EXTERNAL_FIXTURE_UNAVAILABLE` (`DIE_ORACLE_LIVE_CONFIG`) |
| E02 | `test_native_discovery_sdk.py::test_opt_in_live_native_discovery[oracle]` | `59393b9a` | NOT_RUN | `EXTERNAL_FIXTURE_UNAVAILABLE` (`DIE_LIVE_ORACLE_DISCOVERY`) |
| E03 | `test_s3_live.py::test_enrolled_live_object` (MinIO) | `59393b9a` | PASS | Real TLS-verified MinIO container + dedicated `s3:GetObject` IAM principal |
| E04 | `test_native_discovery_sdk.py::test_opt_in_live_native_discovery[s3]` (MinIO) | `59393b9a` | PASS | Real TLS-verified MinIO container + dedicated `s3:ListBucket` IAM principal |
| E05 | `test_s3_live.py::test_enrolled_live_object` (AWS S3) | `59393b9a` | NOT_RUN | `EXTERNAL_FIXTURE_UNAVAILABLE` (AWS S3 fixture) |
| E06 | `test_native_discovery_sdk.py::test_opt_in_live_native_discovery[s3]` (AWS S3) | `59393b9a` | NOT_RUN | `EXTERNAL_FIXTURE_UNAVAILABLE` (AWS S3 fixture) |
| E07 | `test_databricks_live.py` | `59393b9a` | NOT_RUN | `EXTERNAL_FIXTURE_UNAVAILABLE` (Databricks Warehouse) |
| E08 | MinIO TLS CA + separate IAM principals | `59393b9a` | PASS (MinIO) / NOT_RUN (others) | Verified HTTPS CA + separate acquisition/discovery users |
| E09 | Read-only IAM policies (`s3:GetObject`, `s3:ListBucket`) | `59393b9a` | PASS (MinIO) / NOT_RUN (others) | Read-only discipline enforced |
| E10 | Separate provider reporting | branch HEAD | PASS | MinIO reported independently from AWS S3/Oracle/Databricks |
| F01–F16 | `tests/ml/integration/test_multi_source_lifecycle.py` | branch HEAD | PASS | `DATA-01`..`DATA-04` + negative cases: 5/5 passed on Linux |
| G01–G14 | `test_data04_cross_provider_full_ml_lifecycle_and_isolated_repeat` | branch HEAD | PASS (in-process HTTP + CPU training) | Real CPU EBM training, evaluation, 5-role governance, serving prediction, lineage & isolated repeat passed; containerized Gateway/MLflow stack blocked by B08 |
| H01 | `PLAYWRIGHT_E2E_PROFILE=native-discovery` | `59393b9a` | PASS | 5/5 Chromium tests passed in 7.4s |
| H02 | Full reference Compose browser lifecycle | branch HEAD | BLOCKED | `INSUFFICIENT_DOCKER_STORAGE` |
| H03–H08 | `native-source-discovery.spec.ts` + `frontend/tests/` | `59393b9a` | PASS | 5/5 Chromium + 415/415 Vitest passed |
| H09–H10 | `verify:codegen`, `typecheck`, `build` | `59393b9a` | PASS | Deterministic OpenAPI codegen & production Vite build passed |
| I01–I09 | `test_multi_source_operations.py` + `test_multi_source_lifecycle.py` + `test_storage_faults.py` | branch HEAD | PASS | Policy update/revocation, rotation, cursor lifecycle, bounded acquisition, storage faults passed |
| I10–I12 | `qualify_provider_compose_runtime.py` + `df` / `docker stats` | branch HEAD | PASS (baseline) / NOT_VERIFIED (site SLO) | Baseline CPU/RSS/disk measured; production capacity requires site workload |
| J01–J04 | Workflow & budget discipline | branch HEAD | PASS | Standard runners & 16 GiB floor retained; no paid capacity or unauthorized dispatch |
| J05–J07 | Evidence & MQR compatibility | branch HEAD | PASS | `Q0`–`Q6` overlay mapped cleanly to MQR `G01`–`G30` |
| J08 | Enterprise `SITE` qualification | branch HEAD | NOT_VERIFIED | Requires approved exact-candidate `FULL` + site enrollment |
| J09 | DMA-PR02 boundary | branch HEAD | PASS | `DMA_RUNTIME_INTEGRATION_PENDING` preserved; not implemented in DIE-PR06 |
| J10 | Owner release approval | branch HEAD | PASS | `RELEASE_NO_GO` retained; no PR/merge/tag created |

---

## K. Hosted CI Status

- **Status**: `HOSTED_CI_EXECUTION_BLOCKED`
- **Prior DIE-PR05 hosted runs**:
  - `https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49128886469`
  - `https://github.com/PenHsuanWang/ml-system-prod/actions/runs/49128886589`
  - Both concluded before runner execution (reported billing/spending-limit blocker).
- **DIE-PR06 actions**: No workflow dispatched, no billing/runner/visibility changes made, no `mqr:full` label added.
- **Prepared command for authorized hosted execution** (once budget/billing is cleared and owner authorizes):

```sh
gh workflow run mvp-qualification.yml \
  --ref test/multi-source-integrated-qualification \
  -f profile=FULL \
  -f candidate="<EXACT_40_CHAR_BRANCH_HEAD_SHA>"
```

---

## L. Remaining External and Enterprise Requirements

1. **Docker-provisioned Linux host or authorized hosted CI runner** (>=16 GiB free Docker storage) to execute:
   - Full Docker Backend Stack (`verify_ml_acceptance.py --require-stack` -> `FUNCTIONAL_BACKEND_ACCEPTED`, 0 skips).
   - Full reference Compose browser & public API lifecycle (`run_frontend_compose_e2e.py`, `run_ebm_public_api_e2e.py`, `run_ebm_full_browser_e2e.py`).
2. **Supported Minikube / Kubernetes cluster** to execute:
   - `.github/workflows/k8s-acceptance.yml` (governed lifecycle and fault scenarios).
   - Live `scripts/verify_k8s_provider_runtime.py` and CNI NetworkPolicy enforcement check.
3. **Approved external read-only live provider fixtures**:
   - Oracle TCPS acquisition & discovery (`DIE_ORACLE_LIVE_CONFIG`, `DIE_LIVE_ORACLE_DISCOVERY`).
   - AWS S3 acquisition & discovery (`DIE_S3_LIVE_CONFIG`, `DIE_LIVE_S3_DISCOVERY` with least-privilege IAM).
   - Databricks SQL Warehouse (`tests/ml/ingestion/test_databricks_live.py`).
4. **Enterprise `SITE` qualification**: Approved Kubernetes context, namespace/UID, storage claim, immutable images, external dependencies, and exact-candidate `FULL` receipts.

---

## M. DMA Compatibility

- DMA-PR01 is merged; DMA-PR02 runtime OAuth M2M enrollment remains a separate workstream and was **not** implemented in DIE-PR06.
- Controlled qualification used the existing supported MLflow authentication contract.
- For enterprise external MLflow targets requiring OAuth M2M runtime token acquisition: `DMA_RUNTIME_INTEGRATION_PENDING`.

---

## N. Release Gate Mapping

- `Q0` (`G02`, `G04`, `G05`, `G28`): **PASS** locally.
- `Q1` (`G04`, `G05`, `G06`): **PASS** locally on Linux (`oracledb==3.4.2`, `boto3==1.42.42`, `botocore==1.42.42`).
- `Q2` (`G03`, `G06`, `G08`–`G11`, `G17`, `G18`): **PARTIAL** — Provider Compose model/runtime, `ingestion-container`, Frontend/OpenAPI/Native Discovery Chromium, and Linux cross-provider Data-to-ML lifecycle **PASSED**; Full Docker Backend Stack (`G03`) and full Compose browser lifecycle (`G09`/`G10`) **BLOCKED** locally by Docker VM disk space.
- `Q3` (`G07`, `G15`–`G18`): **PARTIAL** — Offline foundation/production manifests and Linux storage faults **PASSED**; live cluster runtime (`G15`/`G16`) **BLOCKED** locally.
- `Q4` (External live providers): **PARTIAL** — Disposable TLS-verified MinIO **PASSED**; Oracle, AWS S3, and Databricks **NOT_RUN**.
- `Q5` (`G12`–`G14`, `G19`–`G25`, `G27`): **NOT_VERIFIED**.
- `Q6` (Release approval): **RELEASE_NO_GO** — mandatory deferred gates (`G03`, `G09`, `G10`, `G15`, `G16`, `Q4` external providers, `Q5` site, and explicit owner sign-off) remain blocking.

---

## O. Final Decisions

```text
IMPLEMENTATION_STATUS=DIE_PR06_IMPLEMENTATION_READY_FOR_REVIEW
BACKEND_QUALIFICATION_STATUS=BLOCKED_INSUFFICIENT_DOCKER_STORAGE
COMPOSE_QUALIFICATION_STATUS=PASSED
KUBERNETES_QUALIFICATION_STATUS=BLOCKED_NO_KUBERNETES_CLUSTER
INTEGRATED_LIFECYCLE_STATUS=PASSED_CONTROLLED_LINUX_FULL_STACK_BLOCKED
LIVE_PROVIDER_QUALIFICATION_STATUS=PARTIAL_MINIO_PASSED_ORACLE_AWSS3_DATABRICKS_NOT_RUN
ENTERPRISE_SITE_QUALIFICATION_STATUS=NOT_VERIFIED
HOSTED_CI_STATUS=HOSTED_CI_EXECUTION_BLOCKED
RELEASE_STATUS=RELEASE_NO_GO
```
