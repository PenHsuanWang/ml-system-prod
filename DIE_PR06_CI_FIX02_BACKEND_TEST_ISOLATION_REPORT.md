# DIE-PR06-CI-FIX02 — Backend Qualification Test Isolation Report

**Repository**: `https://github.com/PenHsuanWang/ml-system-prod`
**Branch**: `test/multi-source-integrated-qualification`
**Open PR**: `https://github.com/PenHsuanWang/ml-system-prod/pull/93`
**Engineering Status**: `DIE_PR06_CI_FIX02_READY_FOR_REVIEW`
**Release Decision**: `RELEASE_NO_GO`

---

## A. Git Evidence

- **Starting `origin/master`**: `59393b9a20e7798fec92b4b46fe3e936277f2561`
- **Starting feature HEAD (reviewed baseline)**: `9adff7e91f760feb8c47b57bf0acbeb14044e4d0`
  - Prior confirmed CI-F01 commit preserved: `ba3dbdcb9c188a82dbb287e3b56b790791f78874`
  - Prior confirmed CI-F02 commit preserved: `9adff7e91f760feb8c47b57bf0acbeb14044e4d0`
- **Commit message**: `fix(tests): isolate candidate identity from backend acceptance environment`
- **Production-code diff**: **Zero files** (`scripts/`, `src/`, `bootstrap/`, `deploy/`, `Dockerfile.ml`, and `.github/workflows/` are completely unmodified)
- **Changed-file inventory**:
  - `tests/ml/k8s/test_provider_runtime_qualification.py` (primary test-isolation fix)
  - `tests/ml/test_qualification_provenance.py` (4 unmocked fail-closed `git_candidate_identity()` regression tests)
  - `DIE_PR06_CI_FIX02_BACKEND_TEST_ISOLATION_REPORT.md` (this report)
  - `FILE-MANIFEST.json` (regenerated via `python scripts/update_manifest.py`)
- **Final local & remote HEAD**: Verified identical after single push to `origin/test/multi-source-integrated-qualification` with clean tracked working tree.

---

## B. Root Cause

- **Failed hosted workflow / job**: `ML Contracts and CPU Lifecycle` run `49217154007`, job `backend-stack` (`151413521270`), Step 10 (`Require supported runtime and zero skipped integration cases`), artifact `ml-backend-acceptance` (`16720637947`).
- **Original counts at `9adff7e`**: `2,446` tests total — `2,424` passed, `22` failures, `0` errors, `0` skipped; `ebm-junit.xml` (`1` passed, `0` failures/errors/skips); all other acceptance checks (`boundaries`, `core-typing`, `ebm-typing`, `deployment`, `unused-imports`, `compile`, `ebm-live-e2e`) exited `0`.
- **Original 22 failure cases** (6 test functions in `tests/ml/k8s/test_provider_runtime_qualification.py`):
  1. `test_verify_namespace_passes_only_with_complete_multi_replica_and_unrelated_evidence` (1)
  2. `test_verify_namespace_fails_closed_on_every_f01_negative_case` (17 parametrized cases)
  3. `test_verify_namespace_inspects_dynamic_serving_pods_and_rejects_empty_inventory` (1)
  4. `test_verify_namespace_fails_closed_on_missing_image_id_and_missing_source_revision` (1)
  5. `test_r01_accepts_independent_serving_image_without_source_revision_file_and_rejects_mismatches` (1)
  6. `test_r03_network_policy_requires_complete_nonempty_protocol_checked_expected_rules` (1)
- **Actual exception**:
  `scripts.qualification_provenance.ProvenanceError: Unable to resolve Git candidate identity`
  caused by `subprocess.CalledProcessError: Command '['git', 'rev-parse', 'HEAD']' returned non-zero exit status 128`.
- **Why host execution succeeds vs. why the acceptance container fails**:
  - Developer checkouts include `.git/`, so `git_candidate_identity(ROOT)` resolves `HEAD` and `HEAD^{tree}`.
  - The `acceptance` stage in `Dockerfile.ml` intentionally copies source and test files without `.git/`. Consequently, both the direct test calls (`git_candidate_identity(ROOT)`) and the internal call inside `verify_namespace()` failed with exit `128` before running the mocked Kubernetes verifier assertions.

---

## C. Implementation

- **Deterministic test fixture** (`tests/ml/k8s/test_provider_runtime_qualification.py`):

```python
TEST_CANDIDATE_SHA = "a" * 40
TEST_TREE_ID = "b" * 40


@pytest.fixture
def candidate_identity(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    """Provide a deterministic test candidate identity isolated from host Git metadata."""
    identity = {
        "candidate_sha": TEST_CANDIDATE_SHA,
        "git_tree_id": TEST_TREE_ID,
    }
    monkeypatch.setattr(
        provider_verifier,
        "git_candidate_identity",
        lambda _repo_root: dict(identity),
    )
    return identity
```

- **Both identity resolution paths isolated**:
  1. Removed direct `git_candidate_identity(ROOT)` calls from all 6 test functions and replaced them with `candidate_identity["candidate_sha"]`.
  2. Patched `scripts.verify_k8s_provider_runtime.git_candidate_identity` (the actual module-level symbol imported and invoked by `verify_namespace()`).
- **Test-scope isolation**: Function-scoped pytest `monkeypatch` automatically restores `provider_verifier.git_candidate_identity` after each test; no unrelated module is patched.
- **Strict runtime provenance preserved**:
  - `scripts/qualification_provenance.py::git_candidate_identity()` and `scripts/verify_k8s_provider_runtime.py::verify_namespace()` are **completely untouched**.
  - Added 4 unmocked resolver regression tests in `tests/ml/test_qualification_provenance.py` (`test_git_candidate_identity_fails_closed_outside_git_repository` and 3 parametrized cases in `test_git_candidate_identity_fails_closed_on_git_errors_and_malformed_output`) confirming that missing `.git`, missing `git` binary, failed `git` exit status, and malformed SHAs all raise `ProvenanceError`.

---

## D. Reproduction Evidence (No-Git Snapshot vs. Normal Host Checkout)

### Before Fix — Disposable `.git`-free Exported Snapshot (`/private/tmp/die-no-git-before-*`)

- Command confirming non-Git tree: `git rev-parse --is-inside-work-tree`
  - Result: `fatal: not a git repository (or any of the parent directories): .git` (`exit 128`)
- Test command: `PYTHONPATH="$SNAP" TMPDIR=/private/tmp "$PY" -m pytest tests/ml/k8s/test_provider_runtime_qualification.py -q`
  - Result: **`22 failed, 2 passed in 1.19s`** (`exit 1`), reproducing the exact 22 `ProvenanceError: Unable to resolve Git candidate identity` failures.

### After Fix — Disposable `.git`-free Exported Snapshot (`/private/tmp/die-no-git-after-*`)

- Command confirming non-Git tree: `git rev-parse --is-inside-work-tree`
  - Result: `fatal: not a git repository (or any of the parent directories): .git` (`exit 128`)
- Test commands:
  1. `PYTHONPATH="$SNAP" TMPDIR=/private/tmp "$PY" -m pytest tests/ml/k8s/test_provider_runtime_qualification.py -q`
     - Result: **`24 passed in 0.16s`** (`exit 0`, 0 failed, 0 errors, 0 skipped)
  2. `PYTHONPATH="$SNAP" TMPDIR=/private/tmp "$PY" -m pytest tests/ml/test_qualification_provenance.py -q`
     - Result: **`11 passed in 0.05s`** (`exit 0`, 0 failed, 0 errors, 0 skipped)

---

## E. Normal-Host Regression & Static Verification Evidence

| Check / Suite | Exact Command | Result | Duration | Exit |
|---|---|---|---|---|
| Full affected module (host) | Included in focused suite below (`tests/ml/k8s/test_provider_runtime_qualification.py`) | **24 passed** | included | `0` |
| Focused DIE-PR06 suite (117 prior + 4 new resolver tests) | `TMPDIR=/private/tmp "$PY" -m pytest tests/ml/ebm/test_public_api_runner.py tests/ml/test_qualification_provenance.py tests/ml/k8s/test_provider_runtime_qualification.py tests/ml/init_setup/test_qualify_provider_compose_runtime.py tests/ml/init_setup/test_provider_compose_deployment.py tests/test_summarize_qualification.py -q` | **121 passed** (`0` failed, `0` errors, `0` skipped) | `24.57s` | `0` |
| Exact K8s Foundation CI test command (`k8s-foundation.yml`) | `TMPDIR=/private/tmp "$PY" -m pytest tests/ml/k8s/test_foundation.py tests/k8s/test_production_foundation.py tests/k8s/test_production_acceptance.py tests/ml/k8s/test_storage_configuration.py tests/ml/k8s/test_acceptance.py tests/ml/test_deployment_entrypoint.py --noconftest -q` | **331 passed, 1 warning** (preserves 330 + CI-F02 workflow contract test) | `69.24s` | `0` |
| Exact K8s Foundation scoped Ruff (`k8s-foundation.yml`) | `"$PY" -m ruff check scripts/check_k8s.py scripts/k8s_foundation.py scripts/k8s_production.py scripts/k8s_serving_admission.py scripts/k8s_mlflow_smoke.py scripts/storage_contracts.py scripts/verify_k8s_storage.py scripts/verify_k8s_production_acceptance.py deploy/k8s/base/files/prepare_runtime.py tests/ml/k8s tests/k8s` | **All checks passed** (`0` violations) | `<1s` | `0` |
| Ruff format & Pyflakes | `"$PY" -m ruff format --check ...` & `"$PY" -m pyflakes bootstrap src tests/ml scripts/export_openapi.py` | **PASS** | `<2s` | `0` |
| Boundaries, Init, Ingestion, K8s, Acceptance, Deployment, EBM Typing, Core Typing | `check_boundaries.py`, `check_init.py`, `check_ingestion.py`, `check_k8s.py`, `check_k8s_acceptance.py`, `check_deployment.py`, `check_ebm_typing.py`, `mypy src/domain src/application --ignore-missing-imports` | **PASS** (`37` K8s foundation resources; `102` core files + `57` EBM files + `78` ingestion files + `12` deployment files + `5` init files clean) | `~15s` | `0` |
| Docs & Manifest Integrity | `"$PY" scripts/check_docs.py` & `"$PY" scripts/update_manifest.py --check` | **PASS** (`122` docs valid; `986` tracked files valid) | `<2s` | `0` |

---

## F. Acceptance Criteria Mapping (`AC01` – `AC20`)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| `AC01` | Latest reviewed Git baseline verified | **PASS** | `9adff7e91f760feb8c47b57bf0acbeb14044e4d0` / `origin/master` `59393b9a20e7798fec92b4b46fe3e936277f2561` |
| `AC02` | All 22 failures reproduced or accounted for | **PASS** | Reproduced `22 failed, 2 passed` in `.git`-free snapshot before fix |
| `AC03` | Git metadata dependency removed from mocked K8s tests | **PASS** | `git_candidate_identity` and `ROOT` removed from `test_provider_runtime_qualification.py` |
| `AC04` | Direct test resolver dependency isolated | **PASS** | All 6 test functions consume `candidate_identity["candidate_sha"]` |
| `AC05` | `verify_namespace` resolver dependency isolated | **PASS** | `monkeypatch.setattr(provider_verifier, "git_candidate_identity", ...)` |
| `AC06` | All original 22 regression cases retained | **PASS** | `24 passed` in `test_provider_runtime_qualification.py` (22 isolated + 2 helper cases) |
| `AC07` | Synthetic candidate fixture confined to tests | **PASS** | Fixture lives exclusively in `tests/ml/k8s/test_provider_runtime_qualification.py` |
| `AC08` | Real provenance resolver remains fail-closed | **PASS** | `scripts/qualification_provenance.py` unchanged; 4 new fail-closed tests pass in `test_qualification_provenance.py` |
| `AC09` | Candidate and image mismatch regressions preserved | **PASS** | All F01/F08/R01 mismatch cases pass in both host and `.git`-free runs |
| `AC10` | No-Git source snapshot tests pass | **PASS** | `24 passed` + `11 passed` inside `.git`-free snapshot (`git rev-parse` exit `128`) |
| `AC11` | Normal host regression suite passes | **PASS** | `121 passed` (focused) + `331 passed` (K8s Foundation) |
| `AC12` | No skips, xfails or new deselections | **PASS** | `0 skipped`, `verify_ml_acceptance.py` untouched |
| `AC13` | Kubernetes Foundation lint correction preserved | **PASS** | Scoped Ruff command exited `0` |
| `AC14` | Governed output-directory correction preserved | **PASS** | `k8s-acceptance.yml` untouched; `test_workflow_keeps_governed_acceptance_output_directory_fresh_before_execution` passed |
| `AC15` | Strict Backend zero-skipped gate preserved | **PASS** | `scripts/verify_ml_acceptance.py` and `.github/workflows/ml-ci.yml` untouched |
| `AC16` | Existing EBM Live E2E preserved | **PASS** | Unmodified (`1` passed in hosted run `49217154007`) |
| `AC17` | No product architecture changes | **PASS** | Zero production code files modified |
| `AC18` | No unapproved CI dispatch or paid runners | **PASS** | Single push to open PR #93 only; no manual workflow dispatch |
| `AC19` | Documentation and manifest integrity pass | **PASS** | `check_docs.py` and `update_manifest.py --check` exited `0` |
| `AC20` | Actual qualification blockers honestly reported | **PASS** | Section G below |

---

## G. Runtime & CI Limitations and Final Status

- **Local focused & no-Git reproduction vs. actual Full Backend Stack**: Local Docker Desktop VM remains storage-constrained (~4.8 GiB free; 50.6 GiB occupied by user-owned images/volumes, preserved untouched), so full containerized `backend-stack` was not executed locally. Final `FUNCTIONAL_BACKEND_ACCEPTED` requires the PR #93 hosted `backend-stack` job triggered by this push to pass with `0` failures, `0` errors, `0` skipped, and passing EBM Live E2E.
- **Latest hosted CI at prior HEAD (`9adff7e`)**: `Documentation Integrity` (`49217154081`), `Kubernetes Foundation` (`49217154018`), and `Kubernetes Governed Acceptance` (`49217154023`) all **PASSED**; `ML Contracts and CPU Lifecycle` (`49217154007`) passed all jobs except `backend-stack`'s 22 isolated Git-metadata failures fixed here.
- **Open non-blocking review items (retained visible on PR #93)**:
  - `S01`: Kubernetes ConfigMap projection compatibility for Serving spec observations.
  - `S02`: Single-read enrollment materialization consistency.
  - `S03`: Full NetworkPolicy selector and IPBlock exception limitations.
- **Remaining release blockers**: Hosted PR #93 `backend-stack` re-verification at the new HEAD, approved external live providers (`Oracle`, `AWS S3`, `Databricks`), protected exact-candidate `FULL` and `SITE` enterprise qualification, and `DMA_RUNTIME_INTEGRATION_PENDING`.

**Final Engineering Status**: `DIE_PR06_CI_FIX02_READY_FOR_REVIEW`
**Final Release Decision**: `RELEASE_NO_GO`
