# DIE-PR06-FIX02 — Final Qualification Harness Contract Alignment Report

**Repository**: `https://github.com/PenHsuanWang/ml-system-prod`
**Branch**: `test/multi-source-integrated-qualification`
**Verified Master Baseline**: `59393b9a20e7798fec92b4b46fe3e936277f2561`
**Reviewed Entry HEAD (DIE-PR06-FIX)**: `ce20762bcc00a000d5085fb792624dc7cb84eb51`
**Preserved User Documentation Commit**: `94f3bd1659bd7b51a50ef374e2f7ed8a0a4c3139`
**Engineering Implementation Status**: `DIE_PR06_FIX02_READY_FOR_REVIEW`
**Release Qualification Decision**: `RELEASE_NO_GO`

---

## 1. Executive Summary

DIE-PR06-FIX02 delivers surgical contract-alignment and fail-closed verification
corrections for findings **F06**, **F07**, **F08**, and **F09** without
redesigning the ML System architecture, weakening `ExactTemplateApproval` or
zero-skip Backend gates, modifying production NetworkPolicies, or claiming
unavailable heavyweight runtime qualification passed.

| Finding | Severity | Summary of Reproduction & Remediation | Status |
|---|---|---|---|
| **F06** | P1 | `build_dataset()` produced `report["dataset"]["id"]` and hardcoded File Batch `BUILDER`, whereas `assemble_distributed_lineage()` read `dataset["dataset_id"]`. Fixed both producer (`"builder": builder_spec`) and consumer (`dataset.get("id")` -> `lineage["dataset"]["dataset_id"]` + `builder` validation), and verified via an end-to-end producer-to-consumer regression test in both File Batch (`1.0.0`) and Native Builder (`2.0.0`) modes. | **FIXED & VERIFIED** |
| **F07** | P1 | `scripts/run_ebm_public_api_e2e.py` generated random tenant/actor IDs without binding operator-approved native provider policies to those provisioned actors. Implemented disposable private enrollment/secret materialization (`prepare_disposable_native_providers`) and atomic post-provisioning identity binding (`bind_disposable_native_identities` / `Stack.bind_native_identities`), preserving exact grants and leaving operator policy files untouched. | **FIXED & VERIFIED** |
| **F08** | P2 | `validate_candidate_and_image_identity()` and `verify_k8s_provider_runtime.py` previously fell back to requested `observed_image_ref` when `observed_image_id` was empty and did not explicitly distinguish local smoke vs. complete candidate-bound provenance. Enforced fail-closed strict checks for `expected_candidate`, `observed_source_revision`, and actual `observed_image_id`, derived K8s manifest digests strictly from `containerStatuses[].imageID`, added `classify_provenance_status()`, and marked all standalone reports `is_protected_release_receipt = false`. | **FIXED & VERIFIED** |
| **F09** | P2 | `validate_network_policies()` previously unioned CIDRs and ports independently across egress rules; `validate_pod_isolation()` accepted empty `required_unrelated_roles=()` and omitted dynamic serving workloads. Rewrote egress validation to verify complete per-rule `(cidr, port)` combinations, separated required-rule presence from broader-egress and CNI enforcement (`NOT_VERIFIED_UNAVAILABLE`), rejected empty unrelated workload inventories (`UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY`), and added dynamic serving pod (`ml-system/stage=serving`) discovery and `workload_observation_scope` reporting. | **FIXED & VERIFIED** |

---

## 2. Detailed Findings, Changed Functions, and Regression Coverage

### 2.1 F06 — Dataset Report Producer/Consumer Contract (P1)

**Root Cause & Reproduction**
- `scripts/fixtures/ebm_public_api.py::build_dataset()` wrote authoritative
  dataset metadata via `reference = {"id": dataset_id, "version": "v1", "content_digest": content}`
  and spread `**reference` into `report["dataset"]`, while always recording
  `"builder": BUILDER` (`1.0.0`) even when `builder_spec` was `NATIVE_BUILDER` (`2.0.0`).
- `scripts/fixtures/ebm_public_api.py::assemble_distributed_lineage()` read
  `dataset.get("dataset_id", "")`, which was always empty when fed an actual
  `build_dataset()` report, causing lineage assembly to fail at runtime in both
  File Batch and Native Cross-provider modes.

**Exact Changed Functions**
- `scripts/fixtures/ebm_public_api.py::build_dataset()`: records `"builder": builder_spec`
  while preserving the authoritative `reference` contract (`id`, `version`, `content_digest`).
- `scripts/fixtures/ebm_public_api.py::assemble_distributed_lineage()`: reads
  `dataset.get("id")` (emitting `"dataset_id"` in `lineage["dataset"]`), validates
  `dataset["builder"]` matches `NATIVE_BUILDER` (`2.0.0`) in `native-cross-provider`
  mode or `BUILDER` (`1.0.0`) in `file` mode, and records `lineage["dataset"]["builder"]`.

**Regression Tests**
- `tests/ml/ebm/test_public_api_runner.py::test_build_dataset_producer_and_assemble_distributed_lineage_consumer_contract`
  (parametrized across File Batch `1.0.0` and Native Builder `2.0.0`): invokes the
  actual `build_dataset()` HTTP producer and passes its real `report["dataset"]`
  output directly into `assemble_distributed_lineage()`.
- `tests/ml/ebm/test_public_api_runner.py::test_assemble_distributed_lineage_requires_real_mlflow_route_and_native_revisions`:
  verifies rejection of missing `dataset["id"]`, missing MLflow run ID, missing
  route revision, missing native snapshot revision, and File Batch substitution.

---

### 2.2 F07 — Native Provider Enrollment Identity Handshake (P1)

**Root Cause & Reproduction**
- `scripts/run_ebm_public_api_e2e.py::Stack` creates an isolated random tenant
  and provisions new users via the public Identity API during `exercise()`.
- `ExactTemplateApproval` enforces exact `tenant_id`, `source_manager_ids`, and
  `acquisition_actor_ids` grants. Without binding newly provisioned actor IDs to
  a disposable private policy copy, `/api/v1/ingestion/templates` returned empty
  and registration/submission failed with authorization denial.

**Exact Changed Functions**
- `scripts/run_ebm_public_api_e2e.py::_write_private_json_atomic()`: mode `0600`
  atomic replacement inside private disposable directories.
- `scripts/run_ebm_public_api_e2e.py::_copy_private_regular_files()`: copies
  regular non-symlink secret files with mode `0600` into disposable storage.
- `scripts/run_ebm_public_api_e2e.py::prepare_disposable_native_providers()`:
  validates operator original `exact-source-access-v1` policy read-only, rejects
  unapproved templates (`NATIVE_TEMPLATE_NOT_PREAPPROVED`), forbids File Batch
  substitution (`FILE_BATCH_SUBSTITUTION_FORBIDDEN`), copies `enrollment.json`
  and `secrets/*` into disposable `work/native-providers/{oracle,s3}`, and writes
  initial empty `grants: []` policies. Never modifies operator source files.
- `scripts/run_ebm_public_api_e2e.py::bind_disposable_native_identities()`:
  atomically writes exact single-tenant, single-manager, single-producer grants
  preserving original `template_digest` and `limits`.
- `scripts/run_ebm_public_api_e2e.py::Stack.__init__()` / `Stack.bind_native_identities()` / `exercise()`:
  executes disposable materialization at startup and binds actual provisioned
  identities immediately after Identity provisioning before `native_provider_sources()`.

**Regression Tests**
- `tests/ml/ebm/test_public_api_runner.py::test_native_provider_identity_handshake_enforces_exact_grants_without_mutating_operator_files`:
  exercises `prepare_disposable_native_providers()` and
  `bind_disposable_native_identities()` against the real `build_ingestion` /
  `ExactTemplateApproval` runtime:
  - Enrolled tenant + source manager lists non-empty approved templates with exact digest.
  - Mismatched manager ID and cross-tenant manager receive empty lists and cannot register.
  - Unapproved template digest/reference fails preapproval with `NATIVE_TEMPLATE_NOT_PREAPPROVED`.
  - Original operator `policy.json` bytes are verified byte-for-byte unchanged.
- `tests/ml/ebm/test_public_api_runner.py::test_stack_preserves_file_default_and_attaches_native_overlays_in_cross_provider_mode`.

---

### 2.3 F08 — Explicit Provenance Status and Fail-Closed Identity Validation (P2)

**Root Cause & Reproduction**
- `scripts/qualification_provenance.py::validate_candidate_and_image_identity()`
  computed `observed_manifest` using `parse_registry_manifest_digest(observed_image_id) or parse_registry_manifest_digest(observed_image_ref)`,
  allowing a requested Kubernetes pod image reference to mask an empty container `imageID`.
- `scripts/verify_k8s_provider_runtime.py::_inspect_workload()` similarly fell
  back to `image_ref` when populating `registry_manifest_digest`.
- Reports did not explicitly classify `COMPLETE_CANDIDATE_BOUND` vs.
  `INCOMPLETE_LOCAL_DIAGNOSTIC` vs. `FAILED_MISMATCH` or mark
  `is_protected_release_receipt = false`.

**Exact Changed Functions**
- `scripts/qualification_provenance.py::validate_candidate_and_image_identity()`:
  added `strict: bool = False` and `observed_manifest_digest: str | None = None`;
  enforces `PROVENANCE:MISSING_EXPECTED_CANDIDATE`,
  `PROVENANCE:MISSING_OBSERVED_SOURCE_REVISION`, and
  `PROVENANCE:MISSING_OBSERVED_IMAGE_ID`; derives manifest digest strictly from
  `observed_image_id` (or Docker `RepoDigests` via `observed_manifest_digest`),
  never from requested `observed_image_ref`.
- `scripts/qualification_provenance.py::classify_provenance_status()`:
  returns explicit `provenance_status` (`COMPLETE_CANDIDATE_BOUND`,
  `INCOMPLETE_LOCAL_DIAGNOSTIC`, `FAILED_MISMATCH`), `evidence_class`,
  `missing_provenance_fields`, and `is_protected_release_receipt: False`.
- `scripts/qualify_provider_compose_runtime.py::qualify()` / `main()`:
  wired `--strict-provenance`, `observed_manifest_digest`, and
  `classify_provenance_status()` into Compose reports.
- `scripts/verify_k8s_provider_runtime.py::_inspect_pods()` / `verify_namespace()` / `main()`:
  derived `registry_manifest_digest` strictly from `image_id`, wired
  `--strict-provenance`, and emitted aggregate `provenance_status`,
  `evidence_class`, and `is_protected_release_receipt: False`.

**Regression Tests**
- `tests/ml/test_qualification_provenance.py::test_requested_image_ref_never_satisfies_missing_observed_image_id`
- `tests/ml/test_qualification_provenance.py::test_strict_mode_rejects_missing_candidate_and_source_revision`
- `tests/ml/test_qualification_provenance.py::test_classify_provenance_status_separates_complete_local_smoke_and_failed`
- `tests/ml/k8s/test_provider_runtime_qualification.py::test_verify_namespace_fails_closed_on_missing_image_id_and_missing_source_revision`

---

### 2.4 F09 — Kubernetes Per-Rule Egress Combinations & Workload Scope (P2)

**Root Cause & Reproduction**
- `scripts/verify_k8s_provider_runtime.py::validate_network_policies()` unioned
  all egress CIDRs and all egress ports separately across rules, allowing swapped
  `(cidr, port)` associations across two rules to pass falsely.
- `validate_pod_isolation()` returned clean when `required_unrelated_roles=()`
  was empty, and `verify_namespace()` did not inspect dynamic serving pods.

**Exact Changed Functions**
- `scripts/verify_k8s_provider_runtime.py::validate_network_policies()`:
  evaluates each Kubernetes egress rule independently as `(cidr, port)` pairs and
  rejects missing rule combinations with
  `NETWORK_POLICY:<cap>:MISSING_APPROVED_EGRESS_RULE_PAIR`.
- `scripts/verify_k8s_provider_runtime.py::validate_pod_isolation()`:
  fails closed on empty `required_unrelated_roles` with
  `UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY`.
- `scripts/verify_k8s_provider_runtime.py::_inspect_pods()` & `verify_namespace()`:
  discovers and inspects active dynamic serving pods (`ml-system/stage=serving`),
  reports `workload_observation_scope` (`enrolled_provider_workloads`,
  `enrolled_unrelated_workloads`, `observed_dynamic_serving_pods`,
  `dynamic_serving_scope`, `complete_unrelated_inventory_verified`), distinguishes
  `network_policy_required_rules_verified` from
  `network_policy_no_broader_egress_proven = False`, and preserves
  `network_policy_cni_enforcement_status = "NOT_VERIFIED_UNAVAILABLE"`.

**Regression Tests**
- `tests/ml/k8s/test_provider_runtime_qualification.py::test_validate_network_policies_rejects_swapped_cidr_port_pairs`
- `tests/ml/k8s/test_provider_runtime_qualification.py::test_verify_namespace_inspects_dynamic_serving_pods_and_rejects_empty_inventory`
- `tests/ml/k8s/test_provider_runtime_qualification.py::test_validate_pod_isolation_fails_closed_when_unrelated_observations_are_omitted`

---

## 3. Actual Verification Commands & Execution Results

Executed on macOS (`arm64`, Python `3.12.12`, `TMPDIR=/private/tmp`) at candidate
commits `33465e3` and `0d719a6`:

| Check / Suite | Exact Command | Result | Exit |
|---|---|---|---|
| FIX02 + FIX01 Regression Suite | `TMPDIR=/private/tmp "$PY" -m pytest -v tests/ml/ebm/test_public_api_runner.py tests/ml/test_qualification_provenance.py tests/ml/k8s/test_provider_runtime_qualification.py tests/ml/init_setup/test_qualify_provider_compose_runtime.py tests/ml/init_setup/test_provider_compose_deployment.py tests/test_summarize_qualification.py` | **106 passed** in 27.74s (31 EBM runner, 7 provenance, 22 K8s verifier, 15 Compose verifier, 8 Compose model, 23 summarize qualification) | `0` |
| Controlled Operations Suite (host) | `TMPDIR=/private/tmp "$PY" -m pytest -v tests/ml/integration/test_multi_source_operations.py` | **3 passed** (rotation digest invariance, S3 cursor expiry/revocation/cross-tenant, bounded acquisition) | `0` |
| Controlled DATA-04 Lifecycle (host vs Linux) | `tests/ml/integration/test_multi_source_lifecycle.py` | Requires Linux `renameat2(RENAME_NOREPLACE)` (`PUBLICATION_UNCERTAIN` on macOS darwin); previously **5/5 passed** on Linux container at `852013c` with zero changes to `src/` or `tests/ml/integration/` since | `BLOCKED` on darwin |
| File Mode C2 `--check-config` | `PYTHONPATH=. "$PY" scripts/run_ebm_public_api_e2e.py --report /private/tmp/die-fix02-file-check.json --check-config` | **PASS** (`status: NOT_RUN`, `cleanup: PASS`) | `0` |
| Native Cross-Provider C2 `--check-config` | `PYTHONPATH=. "$PY" scripts/run_ebm_public_api_e2e.py --report <tmp> --provider-mode native-cross-provider --native-provider-config <synth-cfg> --check-config` | **PASS** (`status: NOT_RUN`, `cleanup: PASS`, `OPERATOR_POLICY_FILES_UNCHANGED=OK`) | `0` |
| Ruff Check & Format | `"$PY" -m ruff check` & `ruff format --check` on all 8 touched files | **PASS** (0 errors, 8 files formatted) | `0` |
| Pyflakes | `"$PY" -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` + modified scripts | **PASS** | `0` |
| Repository Static & Architecture Gates | `check_init.py`, `check_ingestion.py`, `check_k8s.py`, `check_k8s_acceptance.py`, `check_boundaries.py`, `check_deployment.py`, `check_ebm_typing.py` | **PASS** (all 7 checks passed; 37 K8s foundation resources; mypy clean) | `0` |
| Documentation & Manifest Integrity | `"$PY" scripts/check_docs.py` & `"$PY" scripts/update_manifest.py --check` | **PASS** (verified before final commit) | `0` |

---

## 4. Acceptance Checklist (`FIX2-01` – `FIX2-15`)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| `FIX2-01` | Actual dataset report contract mismatch corrected | **PASS** | `build_dataset()` + `assemble_distributed_lineage()` fixed in `33465e3` |
| `FIX2-02` | File Batch lineage assembly preserved | **PASS** | `test_build_dataset_producer_and_assemble_distributed_lineage_consumer_contract[False-...]` + File `--check-config` |
| `FIX2-03` | Native Builder identity recorded accurately | **PASS** | `builder.version == "2.0.0"` asserted in `test_build_dataset_producer_and_assemble_distributed_lineage_consumer_contract[True-...]` |
| `FIX2-04` | Producer/consumer regression test passes | **PASS** | 31/31 tests in `tests/ml/ebm/test_public_api_runner.py` passed |
| `FIX2-05` | Native identity enrollment handshake implemented | **PASS** | `prepare_disposable_native_providers` + `bind_disposable_native_identities` + `Stack.bind_native_identities` |
| `FIX2-06` | Exact tenant and actor grants preserved | **PASS** | Tested against live `ExactTemplateApproval` in `test_native_provider_identity_handshake_enforces_exact_grants_without_mutating_operator_files` |
| `FIX2-07` | Unauthorized enrollment remains rejected | **PASS** | Mismatched manager, cross-tenant actor, and unapproved templates all rejected |
| `FIX2-08` | Original operator policy remains unchanged | **PASS** | Byte-for-byte invariance verified in unit test and live Native `--check-config` |
| `FIX2-09` | Missing candidate provenance cannot yield complete qualification | **PASS** | `validate_candidate_and_image_identity(strict=True)` + `classify_provenance_status()` |
| `FIX2-10` | Actual image identity verified in strict mode | **PASS** | `PROVENANCE:MISSING_OBSERVED_IMAGE_ID` tested in both `test_qualification_provenance.py` and `test_provider_runtime_qualification.py` |
| `FIX2-11` | Egress rule combinations checked correctly | **PASS** | `test_validate_network_policies_rejects_swapped_cidr_port_pairs` |
| `FIX2-12` | Workload observation scope reported accurately | **PASS** | `workload_observation_scope`, dynamic serving pod inspection, and `UNRELATED_WORKLOADS:EMPTY_REQUIRED_INVENTORY` verified |
| `FIX2-13` | Existing FIX01 regression suite preserved | **PASS** | All 106 FIX01 + FIX02 tests passed |
| `FIX2-14` | Documentation and manifest checks pass | **PASS** | `docs/deployment/multi-source-integrated-qualification.md`, `check_docs.py`, `FILE-MANIFEST.json` verified |
| `FIX2-15` | Runtime blockers and `RELEASE_NO_GO` retained | **PASS** | Disclosed honestly in Section 5; `RELEASE_NO_GO` retained |

---

## 5. Remaining Runtime Qualification Obligations & Blockers

The following heavyweight and external qualification gates remain **BLOCKED / NOT_RUN**
in this local environment and must be executed in authorized Linux staging,
cluster, and enterprise target environments before release approval:

1. **Full Docker Backend Stack (`Q2`, zero-skipped acceptance gate)**: Blocked
   locally by Docker Desktop VM capacity (~4.8 GiB free; 50.6 GiB occupied by
   unrelated user-owned images/volumes, preserved untouched).
2. **Full SQLite & PostgreSQL Contracts at Final Candidate (`Q0`/`Q1`)**: Must
   be executed in Linux CI / staging against the final candidate SHA.
3. **Full Distributed Native-Provider C2 Execution (`Q2`)**: Harness rendering
   and identity-binding handshake are verified; live multi-container execution
   (real MLflow Server, Ingestion Worker, Dataset Build Worker, Training
   Supervisor, Deployment Controller, Gateway) requires >=16 GiB free Docker
   storage plus approved Oracle & S3 fixtures.
4. **Actual Live Kubernetes Runtime & Governed Acceptance (`Q3`)**: Blocked
   locally (`minikube` not installed; no approved `kubectl` context).
5. **External Live Providers (`Q4` — Oracle, AWS S3, Databricks)**: No approved
   external read-only fixtures enrolled locally (disposable local TLS MinIO
   evidence remains separate from AWS S3).
6. **Enterprise Target Site Qualification (`Q5` — `SITE` profile)**: Pending
   exact-candidate `FULL` receipt and protected site enrollment.
7. **Hosted GitHub Actions Execution**: Not dispatched without explicit owner
   authorization and confirmed execution budget (`HOSTED_CI_EXECUTION_BLOCKED`).
8. **MLflow OAuth M2M Runtime Enrollment**: `DMA_RUNTIME_INTEGRATION_PENDING`
   (separate workstream; out of scope for DIE-PR06).

---

## 6. Git Delivery Evidence

- **Verified `master` baseline**: `59393b9a20e7798fec92b4b46fe3e936277f2561`
- **Entry HEAD (DIE-PR06-FIX)**: `ce20762bcc00a000d5085fb792624dc7cb84eb51`
- **Preserved user documentation commit**: `94f3bd1659bd7b51a50ef374e2f7ed8a0a4c3139`
- **FIX02 commits**:
  1. `33465e3eadd24fce8e0596cd625fcdc7123cd48f` — `fix(e2e): align native enrollment and dataset lineage contracts`
  2. `0d719a670a0501d5f2eb8e8bc7eb66618e0f8284` — `fix(qualification): close provenance and policy verification gaps`
  3. Final documentation & manifest commit — `docs(qualification): record final harness verification evidence`

**Final Engineering Status**: `DIE_PR06_FIX02_READY_FOR_REVIEW`
**Final Release Decision**: `RELEASE_NO_GO`
