# DIE-PR06-FIX — Qualification Correctness, Distributed E2E Coverage and Evidence Integrity Report

## 1. Executive Summary

- **Work Package**: DIE-PR06-FIX (remediation of independent review findings `F01`–`F05` on DIE-PR06).
- **Branch**: `test/multi-source-integrated-qualification`
- **Starting Feature HEAD**: `852013c0567df89c3d5ff529b6265f67a15eaa4a`
- **Verified `origin/master`**: `59393b9a20e7798fec92b4b46fe3e936277f2561`
- **Architecture & Policy Compliance**: Zero changes to Domain/Application boundaries, source approval, tenant governance, Raw Snapshot semantics, database migrations, private-file rules, MQR `G01`–`G30` semantics, or DMA-PR02 scope. All user-owned Docker images/volumes and untracked files (`FULLSTACK_ENGINEERING_DEVELOPMENT_PLAN_v1.1.1.md`, `docs/architecture/`) preserved untouched.
- **Final Status**:
  - `IMPLEMENTATION_STATUS=DIE_PR06_FIX_READY_FOR_REVIEW`
  - `RELEASE_STATUS=RELEASE_NO_GO`

---

## 2. F01–F05 Before / After Remediation Summary

### F01 (P1) — Fail-closed Kubernetes Runtime Qualification
- **Before (`852013c`)**: `scripts/verify_k8s_provider_runtime.py` inspected only `deploy/ml-management` and `deploy/ml-ingestion-worker` (single pod each), never passed unrelated workload observations into `validate_pod_isolation()`, did not validate file owner UID, did not verify required config/credential completeness or reject empty secret dirs, did not verify Deployment rollout or Pod Ready conditions, listed NetworkPolicy names without validating selector/egress scope, and did not validate candidate SHA or container `imageID`.
- **After (`32372dd`)**:
  - Verifies namespace identity & UID, Deployment rollout completion (`observedGeneration`, `readyReplicas`, `updatedReplicas`, `availableReplicas`), and Ready conditions across **every** running Pod of `ml-management`, `ml-ingestion-worker`, and required unrelated workloads (`ml-gateway`, `ml-supervisor`, `ml-control`, `ml-dataset-build-worker`, `ml-relay`).
  - Fails closed when any required workload or unrelated observation is missing (`validate_pod_isolation()` rejects `unrelated=None` or partial maps).
  - Validates runtime `uid > 0`/`gid > 0`, pinned SDKs, symlink-free restricted directories (`dir_mode & 0o077 == 0`, `dir_uid == uid`), required config files (`enrollment.json`/`connections.json` + `policy.json`), non-empty derived credential inventories from approved config, regular-file type, `mode == 0o400`, `file.uid == runtime_uid`, actual readability, and zero provider secret mounts on shared dataset/Raw Snapshot PVCs.
  - Validates NetworkPolicy `podSelector`, `policyTypes`, and CIDR/port egress rules while explicitly keeping `network_policy_cni_enforcement_status = "NOT_VERIFIED_UNAVAILABLE"` unless runtime connectivity probes run.
  - Validates candidate SHA, observed `/etc/ml-system-source-revision`, and immutable `@sha256:...` `imageID`, writing mode `0600` reports with `evidence_sha256`.
  - **Regression evidence**: `tests/ml/k8s/test_provider_runtime_qualification.py` — **19/19 passed** (exercises full `verify_namespace()` orchestration via controlled mocked `kubectl` across all 13+ F01 negative cases; explicitly labeled offline verifier tests, NOT live cluster qualification).

### F02 (P1) — Compose Runtime Verifier Correctness
- **Before (`852013c`)**: `scripts/qualify_provider_compose_runtime.py` collected file mode/owner/writability without asserting all fields, did not inspect actual Docker `.Mounts` metadata or unrelated services, accepted ambiguous `status_code in {200, 403}` on `/templates`, did not provision real enrolled actor IDs, did not register/readback sources or verify ingestion admission vs publication, and did not fail acceptance on cleanup leftovers.
- **After (`32372dd`)**:
  - Added fail-closed `validate_compose_isolation()` asserting actual Docker `.Mounts` (`Type == "bind"`, `RW is False`), non-root UID/GID matching setup identity, file owner/mode (`0o400`/`0o600`), symlink-free restricted dirs (`0o700`), complete config & derived credential inventories, readability, and unrelated container isolation (`postgres` checked for zero `/providers/` mounts and zero `ML_ORACLE_*`/`ML_S3_*`/`ML_CATALOG_*` env keys).
  - Provisions four distinct real identities (`manager`, `data_scientist`, `unauthorized_user`, `other_tenant_user`) through public Identity APIs, then runs the official initializer (`load_providers` + `build_plan`) with the real provisioned `user_id`s (zero hand-editing).
  - Separates positive authorized manager (`200` + exact template digest), unauthorized same-tenant rejection (`[]` / `403`), cross-tenant rejection (`[]` / `403`), stale template digest rejection (`400`), `oracle-sql` + `s3-object` source registration (`201`) and immutable readback (`200`), and `available-sources`.
  - Supports `--with-disposable-minio` for real TLS-verified MinIO S3 publication through live Compose `management` + `ingestion-worker` (`PASSED_DISPOSABLE_TLS_MINIO`), while keeping synthetic Oracle endpoints explicitly `NOT_EXECUTED_SYNTHETIC_ENDPOINT` / `NOT_VERIFIED_NO_LIVE_ORACLE` (zero uncontrolled remote attempts).
  - Sanitizes inherited `ML_*`/`COMPOSE_*`/`AWS_*`/`DATABRICKS_*`/`MLFLOW_*` env vars, verifies zero leftover Compose containers/volumes/networks after teardown (failing acceptance if cleanup fails), and binds reports to candidate/image provenance + `evidence_sha256`.
  - **Regression & live evidence**:
    - `tests/ml/init_setup/test_qualify_provider_compose_runtime.py`: **15/15 passed**.
    - Live execution `python -m scripts.qualify_provider_compose_runtime --image die-pr06-fix-compose:local --postgres-image postgres:17-alpine --with-disposable-minio`: **PASSED** in 36.973s (`violations: []`, `cleanup_status: "CLEANED"`, live MinIO S3 `snapshot_id: 8dd3448f-c5a4-489e-a41e-19c2eda5363c`, `evidence_sha256: sha256:5df635ae6a82e678e7c4c5e4bf10fdc4e4fffc2a6b45dcf82d2febceca9224e5`).

### F03 (P1) — Complete Distributed Native-provider E2E Entry Point
- **Before (`852013c`)**: Only controlled in-process component integration (`tests/ml/integration/test_multi_source_lifecycle.py`) existed for `DATA-04`; no distributed Compose runner entry point exercised native Oracle FDC + S3 Wafer through real MLflow Server, Deployment Controller, and Gateway.
- **After (`7782cae`)**:
  - Preserved `tests/ml/integration/test_multi_source_lifecycle.py` intact and explicitly classified it as controlled component integration.
  - Extended the existing `scripts/run_ebm_public_api_e2e.py` and `scripts/fixtures/ebm_public_api.py` (zero runner duplication) with `--provider-mode native-cross-provider` and `--native-provider-config <PATH>`, attaching official overlays (`compose.ml.native-provider-runtime.yaml`, `compose.ml.oracle-acquisition.yaml`, `compose.ml.s3-acquisition.yaml`), provisioning `source_manager`, registering `oracle-sql` FDC and `s3-object` Wafer via real Management HTTP API (`native_provider_sources()` — forbidding File Batch substitution), running real `ingestion-worker`, `dataset-build-worker` (`v2.0.0`, `ebm-native-row-v1`), `supervisor`, real `mlflow` Server, `governance`, `control` Deployment Controller, and `gateway` prediction + rollout/rollback, and validating complete lineage via `assemble_distributed_lineage()`.
  - Default `--provider-mode file` preserves all existing File Batch C2 scenarios (`S01`–`S20`).
  - **Regression & config evidence**:
    - `tests/ml/ebm/test_public_api_runner.py`: **25/25 passed** (including 3 new F03 tests verifying Management API registration, File Batch substitution rejection, MLflow/route lineage fail-closed checks, and Compose overlay attachment).
    - `python -m scripts.run_ebm_public_api_e2e --check-config` (both `file` and `native-cross-provider`): **exit 0**, `compose_config: "PASS"`, `cleanup: "PASS"`.
    - Live distributed stack execution remains **BLOCKED** locally by Docker VM storage capacity (`4.8 GiB` free in `58.4 GiB` VM).

### F04 (P2) — Candidate-bound Qualification Evidence
- **Before (`852013c`)**: New provider qualification scripts did not record Git candidate SHA, tree ID, Docker config ID vs registry manifest digest distinction, source revision validation, cleanup status, or evidence SHA-256 digests.
- **After (`a22209c`)**:
  - Added `scripts/qualification_provenance.py` used by `qualify_provider_compose_runtime.py`, `verify_k8s_provider_runtime.py`, and `run_ebm_public_api_e2e.py`.
  - Records `candidate_sha`, `git_tree_id`, `observed_source_revision`, `requested_image`, `observed_docker_image_id` / Kubernetes `imageID`, `registry_manifest_digest` (`null` for mutable local tags), `execution_environment`, `command`, `exit_code`, `cleanup_status`, and atomic mode-`0600` `evidence_sha256`.
  - Rejects mismatched candidate SHA, mismatched source revision, mismatched image digest, and mutable references when immutable provenance is required.
  - **Regression evidence**: `tests/ml/test_qualification_provenance.py` — **4/4 passed**.

### F05 (P2) & Operational Coverage Clarification
- Updated `scripts/verify_ml_acceptance.py` and `docs/deployment/multi-source-provider-enrollment.md` from "six" to **eight** provider Compose model cases (`test_provider_compose_deployment.py`: 8/8 passed).
- Corrected `DIE_PR06_INTEGRATED_QUALIFICATION_DELIVERY_REPORT.md` and `docs/deployment/multi-source-integrated-qualification.md` to eliminate grouped partial `PASS` statuses and explicitly separate every controlled, partial, blocked, and live obligation.
- Clarified `tests/ml/integration/test_multi_source_operations.py` docstring to distinguish digest invariance from live rotation/rollout, and executed a live disposable TLS MinIO secret rotation + CA trust check (`MINIO_RUNTIME_ROTATION_AND_TLS_CA_QUALIFICATION: PASSED`).

---

## 3. Acceptance Matrix (`FIX01`–`FIX28`)

| ID | Requirement | Command / Evidence | Exit | Status |
|---|---|---|---|---|
| FIX01 | K8s required observations fail closed | `pytest tests/ml/k8s/test_provider_runtime_qualification.py` (19/19) | 0 | PASS (verifier) / BLOCKED (live cluster) |
| FIX02 | Actual Pod readiness checked | `test_verify_namespace_fails_closed_on_every_f01_negative_case[unready_pod]` + `[incomplete_rollout]` | 0 | PASS (verifier) / BLOCKED (live cluster) |
| FIX03 | Required file inventory verified | `[empty_secret_dir]` + `[missing_config_file]` + derived credential checks | 0 | PASS (verifier) / BLOCKED (live cluster) |
| FIX04 | Private file ownership & modes verified | `[wrong_file_owner]` + `[unsafe_file_mode]` + `[unsafe_symlink]` + `[symlink_parent_dir]` | 0 | PASS (verifier) / BLOCKED (live cluster) |
| FIX05 | Unrelated workload isolation verified | `[missing_unrelated_deployment]` + `[unrelated_secret_leak]` + `[shared_pvc_secret]` | 0 | PASS (verifier) / BLOCKED (live cluster) |
| FIX06 | Missing evidence cannot produce PASS | `test_validate_pod_isolation_fails_closed_when_unrelated_observations_are_omitted` | 0 | PASS |
| FIX07 | CNI enforcement distinguished from manifests | `network_policy_manifests_verified` vs `network_policy_cni_enforcement_status` + `[missing_policy_scope]` | 0 | PASS |
| FIX08 | K8s negative regressions pass | `pytest tests/ml/k8s/test_provider_runtime_qualification.py` (19 passed) | 0 | PASS |
| FIX09 | Compose actual mount restrictions verified | `validate_compose_isolation` Docker `.Mounts` (`RW is False`, `Type == "bind"`) + live Compose v2 run | 0 | PASS |
| FIX10 | Compose private-file assertions complete | `test_qualify_provider_compose_runtime.py` (15/15) + live Compose v2 run | 0 | PASS |
| FIX11 | Authorized & unauthorized API cases separated | Live Compose v2 run: `authorized_manager_verified: true`, `unauthorized_same_tenant_rejected: true`, `cross_tenant_rejected: true` | 0 | PASS |
| FIX12 | Source registration & readback coverage | Live Compose v2 run: `oracle-qual` + `s3-qual` registered (`201`) & read back (`200`) | 0 | PASS |
| FIX13 | Ingestion admission distinguished from publication | Live Compose v2 run: S3 `PASSED_DISPOSABLE_TLS_MINIO`; Oracle `NOT_EXECUTED_SYNTHETIC_ENDPOINT` / `NOT_VERIFIED_NO_LIVE_ORACLE` | 0 | PASS |
| FIX14 | Compose negative regressions pass | `pytest tests/ml/init_setup/test_qualify_provider_compose_runtime.py` (15 passed) | 0 | PASS |
| FIX15 | Existing controlled DATA-04 preserved | `tests/ml/integration/test_multi_source_lifecycle.py` preserved intact (classified as controlled component integration) | 0 | PASS |
| FIX16 | Existing File Batch E2E preserved | `tests/ml/ebm/test_public_api_runner.py` (25/25) + `run_ebm_public_api_e2e --check-config` (`file`) | 0 | PASS (code & config) / BLOCKED (live stack) |
| FIX17 | Distributed native-provider scenario implemented | `run_ebm_public_api_e2e --provider-mode native-cross-provider --check-config` + 3 new runner tests | 0 | PASS (code & config) / BLOCKED (live stack) |
| FIX18 | Actual MLflow evidence or truthful blocker | `assemble_distributed_lineage` enforces real 32-hex MLflow `run_id`; local stack reported `BLOCKED` | 0 | PASS |
| FIX19 | Actual Gateway & route evidence or truthful blocker | `assemble_distributed_lineage` enforces `route_revision >= 1` & Gateway `request_id`; local stack reported `BLOCKED` | 0 | PASS |
| FIX20 | Exact candidate & image identity recorded | `scripts/qualification_provenance.py` wired into K8s, Compose, and C2 verifiers; verified in live Compose v2 report | 0 | PASS |
| FIX21 | Evidence mismatch rejection tested | `test_qualification_provenance.py` (4/4) + K8s `[wrong_image_identity]` & `[wrong_candidate_revision]` | 0 | PASS |
| FIX22 | Individual qualification statuses corrected | Updated `DIE_PR06_INTEGRATED_QUALIFICATION_DELIVERY_REPORT.md` (Section J & O) | 0 | PASS |
| FIX23 | Eight Compose model cases remain mandatory on host | `test_provider_compose_deployment.py` (8/8 passed); `verify_ml_acceptance.py` & enrollment doc updated to eight | 0 | PASS |
| FIX24 | Backend zero-skipped gate preserved | `verify_ml_acceptance.py` strict gate & `EXTERNAL_PROVIDER_CASES` intact | 0 | PASS |
| FIX25 | Existing MQR release semantics preserved | `pytest tests/test_summarize_qualification.py` (passed in 97-test run) | 0 | PASS |
| FIX26 | Architecture & documentation checks pass | `ruff`, `pyflakes`, `check_init`, `check_ingestion`, `check_k8s`, `check_k8s_acceptance`, `check_boundaries`, `check_deployment`, `check_ebm_typing`, `check_docs`, `update_manifest --check` | 0 | PASS |
| FIX27 | No paid runner or unauthorized hosted execution | Zero workflows dispatched; no billing/visibility/runner changes | 0 | PASS |
| FIX28 | Actual external & enterprise limitations disclosed | Disclosed in both delivery reports and `multi-source-integrated-qualification.md` | 0 | PASS |

---

## 4. Controlled vs. Distributed Lifecycle Inventory

| Suite / Entry Point | Classification | Real MLflow Server | Real Deployment Controller & Gateway | Current Host Status |
|---|---|---|---|---|
| `tests/ml/integration/test_multi_source_lifecycle.py` | Controlled component integration (`LocalExperimentTracker` + direct ASGI Serving) | No | No | PASS (Linux container) |
| `scripts/qualify_provider_compose_runtime.py --with-disposable-minio` | Live provider Compose runtime (`postgres`, `migrate`, `management`, `ingestion-worker`, TLS MinIO) | N/A | N/A | PASS (36.97s; mutable local image; Oracle remote `NOT_VERIFIED`) |
| `scripts/run_ebm_public_api_e2e.py --provider-mode file` | Distributed File Batch C2 E2E | Yes | Yes | Config check PASS; live stack BLOCKED (`INSUFFICIENT_DOCKER_STORAGE`) |
| `scripts/run_ebm_public_api_e2e.py --provider-mode native-cross-provider` | Distributed Native Cross-Provider C2 E2E (Oracle FDC + S3 Wafer) | Yes | Yes | Config check & unit tests PASS; live stack BLOCKED (`INSUFFICIENT_DOCKER_STORAGE`) |
| `scripts/verify_k8s_provider_runtime.py` | Live Kubernetes multi-replica & unrelated workload verifier | N/A | Verifies Gateway/Control/Supervisor isolation | Offline verifier tests PASS (19/19); live cluster BLOCKED (`NO_KUBERNETES_CLUSTER`) |

---

## 5. Executed Commands & Observed Results

1. Static & architecture checks (`ruff check`, `pyflakes`, `check_init.py`, `check_ingestion.py`, `check_k8s.py`, `check_k8s_acceptance.py`, `check_boundaries.py`, `check_deployment.py`, `check_ebm_typing.py`): **exit 0** (all passed).
2. Combined F01–F04 verifier, runner, Compose model, and qualification summary tests (`pytest tests/ml/test_qualification_provenance.py tests/ml/k8s/test_provider_runtime_qualification.py tests/ml/init_setup/test_qualify_provider_compose_runtime.py tests/ml/ebm/test_public_api_runner.py tests/ml/init_setup/test_provider_compose_deployment.py tests/test_summarize_qualification.py`): **97 passed, 0 failed, 0 skipped** (exit 0, 23.51s).
3. C2 Compose config render (`python -m scripts.run_ebm_public_api_e2e --check-config` for both `file` and `native-cross-provider`): **exit 0** (`compose_config: "PASS"`, `cleanup: "PASS"`).
4. Live provider-enabled Compose runtime (`python -m scripts.qualify_provider_compose_runtime --image die-pr06-fix-compose:local --postgres-image postgres:17-alpine --with-disposable-minio`): **exit 0** (`status: "PASSED"`, `cleanup_status: "CLEANED"`, `violations: []`, `elapsed_seconds: 36.973`, `evidence_sha256: sha256:5df635ae6a82e678e7c4c5e4bf10fdc4e4fffc2a6b45dcf82d2febceca9224e5`).
5. Live disposable TLS MinIO secret rotation & CA trust validation: **exit 0** (`MINIO_RUNTIME_ROTATION_AND_TLS_CA_QUALIFICATION: PASSED`).
6. Documentation & manifest validation (`scripts/check_docs.py`, `scripts/update_manifest.py --check`): **exit 0** (verified before final push).

---

## 6. Remaining Environment Blockers

- **Local Docker VM storage**: 4.8 GiB available in 58.4 GiB VM (50.6 GiB used by preserved user-owned projects) blocks Full Docker Backend Stack (`verify_ml_acceptance.py --require-stack`), distributed C2 E2E runtime, and full Compose browser E2E.
- **No local Kubernetes cluster**: `minikube` not installed and `kubectl` current-context unset; blocks `.github/workflows/k8s-acceptance.yml`, live `verify_k8s_provider_runtime.py`, and CNI NetworkPolicy enforcement probes.
- **External live providers**: No approved external Oracle TCPS, AWS S3, or Databricks Warehouse fixtures enrolled on this host.
- **Hosted Actions CI**: `HOSTED_CI_EXECUTION_BLOCKED` (prior spending-limit/billing block; no unauthorized dispatch attempted).
- **Enterprise `SITE` & MLflow DMA-PR02**: `NOT_VERIFIED` / `DMA_RUNTIME_INTEGRATION_PENDING`.

---

## 7. Final Decisions

```text
IMPLEMENTATION_STATUS=DIE_PR06_FIX_READY_FOR_REVIEW
BACKEND_QUALIFICATION_STATUS=BLOCKED_INSUFFICIENT_DOCKER_STORAGE
COMPOSE_QUALIFICATION_STATUS=PASSED_LOCAL_IMAGE_ORACLE_REMOTE_NOT_VERIFIED
KUBERNETES_QUALIFICATION_STATUS=BLOCKED_NO_KUBERNETES_CLUSTER
INTEGRATED_LIFECYCLE_CONTROLLED_STATUS=PASSED
INTEGRATED_LIFECYCLE_DISTRIBUTED_STATUS=BLOCKED_INSUFFICIENT_DOCKER_STORAGE
LIVE_PROVIDER_QUALIFICATION_STATUS=PARTIAL_MINIO_PASSED_ORACLE_AWSS3_DATABRICKS_NOT_RUN
ENTERPRISE_SITE_QUALIFICATION_STATUS=NOT_VERIFIED
HOSTED_CI_STATUS=HOSTED_CI_EXECUTION_BLOCKED
RELEASE_STATUS=RELEASE_NO_GO
```
