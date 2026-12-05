# FE-PR03 Browser Integration Spike Evidence Report

This report records the implemented FE-PR03 integration spike, actual verification evidence, environmental blockers, and the Milestone M1 Stop Gate decision. It complements [integration-contract.md](integration-contract.md) without duplicating transport or session architecture specifications.

## 1. Baseline & Environment Profile

- **Base `master` SHA:** `1ae2c78559d980b9f74272b341e533ac61e5e371` (includes PR #42 FE-PR01, PR #43 FE-PR02, and PR #41 Kubernetes acceptance docs).
- **Feature branch:** `feature/frontend-browser-integration-spike` (final surgical corrections atop reviewed revision `a0a110fc21257e8835393057505f5bf298b35b43`).
- **Local verification host:** macOS (Apple Silicon), Node.js `v26.4.0`, npm, Python `3.12.12`, PyTorch `2.15.0`, local MongoDB (`mongod` bound to loopback `127.0.0.1`), headless Chromium via `@playwright/test@1.65.2`.
- **Docker / Compose status on host:** `docker info` failed (Docker daemon unavailable on local socket) — `python scripts/run_frontend_compose_e2e.py --port 18080 --report-json var/playwright-spike-summary.json` failed closed with `BLOCKED` and exit code `2`.
- **OpenAPI contract bundle (`var/contracts`, profile `local-dev`):**
  - Verification command (from repo root): `python scripts/export_openapi.py --verify-only --output-dir var/contracts` → `VERIFIED_BUNDLE` (`provenance_status: "UNVERIFIED"`, `source_revision: null`).
  - Deterministic generated TypeScript SHA-256 (`openapi-typescript@7.13.0`):
    - `management.ts`: `9e14a401f468796fdd8512f97e13ca7a3abd2196d586fccd780c0758258bddd6`
    - `prediction.ts`: `ab9274438f8d1e16dad9a2a9730e25b992b96be1d546c278fb38c5473661bd04`

## 2. Synthetic Fixture & Preparation Boundary

All verification used disposable synthetic credentials and built-in synthetic `dataset-demo` (`2026-10-28-v1`) in an isolated ephemeral working directory removed on exit:

| Resource | Compose Runner Mechanism (`scripts/run_frontend_compose_e2e.py`) | Local Host Verification Mechanism |
| --- | --- | --- |
| Required runtime dependencies | Starts and verifies `postgres`, `mlflow-db`, `rabbitmq`, `redis`, `minio`, `minio-init`, `mlflow`, `migrate`, `management`, `relay`, `supervisor`, `control`, `gateway`, plus opt-in `contract-export` and `frontend`. Application PostgreSQL also stores Identity. | Historical evidence used local `mongod`, SQLite, `bootstrap.ml_api`, `bootstrap.ml_gateway`, `bootstrap.ml_serving`, and `vite preview`. |
| Tenant admins (`alpha_admin`, `beta_admin`) | One-shot `python manage.py create-admin --password-stdin` with the scoped SQL Operator login | Local `python manage.py create-admin --password-stdin` |
| Least-privilege actors (`alpha_predictor` [`ml.predict`], `alpha_trainer`, `beta_predictor`) | Real HTTP `POST /mgmt/api/v1/identity/register` | Real HTTP `POST /mgmt/api/v1/identity/register` |
| Synthetic MLP models (`nn_classifier` v1.0.0) | Two real HTTP `POST /mgmt/api/v1/training/jobs` (`Idempotency-Key`) executed by real `relay` + `supervisor` containers | Real `MLTrainingSupervisor` + `PyTorchRuntime` |
| Complete endpoint (`synthetic-mlp`) | Authoritative `bootstrap.prediction_contract_cli` inside `control` container (private `0600` token file, deleted immediately) + paginated `GET /mgmt/api/v1/model_registry/bindings/{id}/evaluation-results` (`MetadataPage[EvaluationRecord]`) + Management HTTP approvals (`201`) / deployments (`202`) + active `control`/`gateway` serving wait | Real `ContractPublicationService` + `extract_public_contract` + `DeploymentService.create` + real `bootstrap.ml_serving:create_app` over loopback TCP |
| Incomplete legacy endpoint (`legacy-incomplete`) | Second trained binding approved & deployed via real Management HTTP without contract publication (`contract_status="incomplete"`) | Real `DeploymentService.create` without contract publication |
| S07 nonterminal job | Pause `supervisor`, submit real HTTP `POST /mgmt/api/v1/training/jobs` (`202`, `ACCEPTED`), pass `SPIKE_TRAINING_JOB_ID`, resume `supervisor` via loopback hook after browser confirms `ACCEPTED` and Stop Observing (`0` `/cancel` calls) | Real HTTP `POST /mgmt/api/v1/training/jobs` (`202`, `ACCEPTED`), supervisor triggered via loopback hook after Stop Observing (`0` `/cancel` calls) |

## 3. Spike Playbook Evidence (S01 – S08)

Evidence boundaries distinguish **real local full-stack HTTP + Playwright Chromium (strict mode `SPIKE_STRICT_ACCEPTANCE=1`, via Vite preview proxy)** from **mandatory Docker Compose hardened Nginx Web container E2E** (currently `BLOCKED` locally).

| Step | Scenario | Local Full-Stack (Real MongoDB + PyTorch Serving + Vite Preview + Playwright Chromium, `SPIKE_STRICT_ACCEPTANCE=1`) | Isolated Docker Compose Nginx Container (`scripts/run_frontend_compose_e2e.py`) |
| --- | --- | --- | --- |
| **S01** | Stack startup, readiness, synthetic fixtures | **PASS (local host profile):** `mongod`, `ml_serving` (`serving.ready`), `ml_api` (`/mgmt`), `ml_gateway` (`/gateway`), `vite preview` all `200` on `/health/ready` | **BLOCKED:** Docker daemon unavailable (`exit 2`) |
| **S02** | Dual platform info, hypermedia links, OpenAPI 3.1 role checks, `/health/live`, `/health/ready`, unknown API JSON 404 | **PASS (Playwright S02):** Verified all hypermedia links, OpenAPI 3.1.x role isolation, `200` on `/health/live` & `/health/ready`, JSON `404` on `/mgmt/unknown`, `/gateway/unknown`, `/api/v1/platform/info` | **BLOCKED** (Docker required for Nginx container) |
| **S03** | Real login/me, prediction-only vs Management permissions, cross-tenant negative isolation | **PASS (Playwright S03–S06 & S08):** `alpha_predictor` gets `200` on Gateway and `403` on Management datasets while preserving session; `beta_predictor` sees `0` endpoints and `404` on `synthetic-mlp` | **BLOCKED** (Docker required) |
| **S04** | Independent capability discovery & Prediction capability submission gate | **PASS (Playwright S03–S06):** `alpha_predictor` displays Management `Status: empty` and Prediction `Status: available` | **BLOCKED** (Docker required) |
| **S05** | Dataset list, Gateway endpoint list/detail, mandatory incomplete legacy contract check | **PASS (Playwright S03–S07):** `dataset-demo` listed (`MetadataPage`), `synthetic-mlp` (`complete`, `readiness: unknown`) and mandatory `legacy-incomplete` (`incomplete`, submission disabled, prior result cleared on switch) verified | **BLOCKED** (Docker required) |
| **S06** | Schema-driven editing, raw JSON sync, real inference HTTP 200, provenance match, 413/422 negative evidence | **PASS (Playwright S03–S06 + Negative HTTP):** Ajv blocked out-of-range `250`, allowed valid `0.85`/`0.75`, real `POST /gateway/api/v1/prediction/predict` returned HTTP `200` with `class_id`, `uncalibrated_softmax`, full `provenance` matching prepared `deployment_id` & `generation`, `X-Request-ID`; bypassed negative HTTP returned `422` (backend) and `413` (>8 MiB Vite proxy) | **BLOCKED** (Docker required for Nginx 413/proxy proof) |
| **S07** | Real nonterminal-to-terminal Training Job observation | **PASS (Playwright S07):** Observed `ACCEPTED` → Stop Observing (`user_stopped`, verified `0` `/cancel` requests) → Resume → real `MLTrainingSupervisor` completed to `SUCCEEDED` with observed revision advancement (`final > initial`), `model_binding_id`, and timeline `>= 2` entries | **BLOCKED** (Docker required) |
| **S08** | Logout 204, revoked-token 401, account switch, cache isolation, reload, safe `returnTo` | **PASS (Playwright S03–S08 + Negative HTTP):** `POST /logout` returned `204`, subsequent `/me` & `/endpoints` returned `401`; deep-link `/spike?endpoint=synthetic-mlp` restored read-only; Tenant B switch cleared cache; reload lost volatile token; `localStorage=0`, `sessionStorage=0`, `cookies=""`, `unapproved_origins=[]` | **BLOCKED** (Docker required) |

## 4. Verification Matrix Summary (`FE03-V01` – `FE03-V42`)

| Group | Test IDs | Evidence Class | Observed Result | Status |
| --- | --- | --- | --- | --- |
| Build, contracts & codegen | `FE03-V01`–`V03` | Local build + Python exporter (`var/contracts`) | `VERIFIED_BUNDLE`, `GENERATED_AND_DETERMINISTIC`, `tsc --noEmit` 0 errors, Vite build `506.55 kB`, zero storage/secret leaks in `dist/` | **PASS** |
| Hardened Web container & Compose E2E | `FE03-V04`, `FE03-V40` | `scripts/run_frontend_compose_e2e.py` | `BLOCKED: Docker runtime prerequisite failed (docker info)` (`exit 2`); runner contract & safety unit tests (`tests/test_frontend_compose_e2e_runner.py`) passed for dependency list, env allowlisting, port check, paginated `/evaluation-results` contract, loopback proxy/redirect isolation, safe failed-teardown preservation, and fail-closed sanitized report validation | **BLOCKED (Docker) / PASS (runner unit tests)** |
| Routing, auth, capabilities, cross-tenant, lists, contracts, prediction, polling, logout, reload | `FE03-V05`–`V18`, `V25`–`V27`, `V29`–`V30`, `V32`–`V34`, `V36`–`V39` | Real local full-stack (`mongod` + `ml_api` + `ml_gateway` + `ml_serving` + both `vite dev` React 19 StrictMode and `vite preview` + Playwright Chromium, `SPIKE_STRICT_ACCEPTANCE=1`) | `npm run test:e2e`: **4 passed, 0 failed, 0 skipped, 0 flaky, 0 violations** in both StrictMode (`vite dev`) and built SPA (`vite preview`) (`fe-pr03-sanitized-summary-v1`; Compose Nginx container path remains **BLOCKED** on Docker and Vite preview is NOT treated as Compose acceptance) | **PASS (local runtime) / BLOCKED (Compose container)** |
| Runtime schema hardening, EBM `[7,4,9,31]` fallback, UTF-8 limits, stale-contract & detail-failure & capability gates, polling cancellation & budget enforcement, ID validation, FE-PR01/02 regressions | `FE03-V19`–`V24`, `V28`, `V31`, `V35`, `V41` | Vitest unit & local HTTP integration (`cd frontend && npm test`) | **9 test files, 140/140 passed**, 0 failures, 0 warnings (covers F04–F07 & final surgical regressions: narrow MLP/EBM keyword subset, exact reviewed regex `pattern` allowlist `^[a-z][a-z0-9-]{0,63}$`, no `uniqueItems`/combinators, whole-schema `$ref` cycles & expansion caps, over-limit Ajv bypass, non-finite edit rejection without `null` coercion, numeric/boolean enum fidelity, stale-contract & detail-fetch failure locks, capability gate, immediate stop abort & remaining observation budget, fallback ID validation) | **PASS** |
| Docs, manifest & backend regressions | `FE03-V42` | `scripts/update_manifest.py --check`, `scripts/check_docs.py`, `scripts/check_boundaries.py`, `pytest` | Manifest valid, Docs valid, Boundaries passed, `111 passed` (`test_frontend_compose_e2e_runner.py` + backend OpenAPI/portal/contract tests) | **PASS** |

## 5. Runtime Schema Capabilities, Limitations & Security Notes

- **Supported keyword subset & strict compilation:** Runtime schema preparation enforces a narrow JSON Schema Draft 2020-12 keyword allowlist matched to actual emitted MLP and EBM schemas, restricts `pattern` to an exact allowlist of explicitly reviewed backend DTO patterns (`^[a-z][a-z0-9-]{0,63}$`), rejects unknown keywords, `format`, `uniqueItems`, combinators (`anyOf`/`oneOf`/`allOf`/`not`), and any unreviewed `pattern` fail-closed, validates the complete local `$ref` graph for unresolved targets, cycles, depth, and exponential expansion before compiling with `Ajv2020({ strict: true, allowUnionTypes: true, ... })`, enforces UTF-8 byte limits and finite-number checks before invoking Ajv, and prevents structured draft edits from silently serializing non-finite numbers (`NaN`/`Infinity`) to `null`.
- **Supported basic form subset:** Objects with bound `endpoint_id`/`schema_version` and `instances` arrays of scalar properties (`number`, `integer`, `string`, `boolean`, index-preserving `enum`, `const`, `minimum`, `maximum`, local `#/$defs/...` references), exercised against the actual emitted MLP schema.
- **Unsupported form fallback (EBM `[7,4,9,31]`):** Multidimensional nested arrays fail basic-form analysis cleanly and open in the lossless Raw JSON Editor while retaining full Ajv Draft 2020-12 runtime validation and exact UTF-8 byte measurement (`8,388,608` byte cap).
- **CSP note:** `ajv@8.20.0` compiles schemas via runtime `Function` code generation. Production M4 hardening must evaluate precompiled validators or a zero-eval validator rather than adding `unsafe-eval` to production CSP headers.
- **Test artifact & report sanitization:** [playwright.config.ts](../../frontend/playwright.config.ts) disables `trace`, `video`, and `screenshot` by default, and `frontend/test-results/` and `frontend/playwright-report/` are gitignored. Raw Playwright JSON is written only to an isolated temporary file deleted during cleanup; `--report-json` writes a sanitized summary (`fe-pr03-sanitized-summary-v1`) containing only counts, test titles, statuses, durations, and acceptance violation messages (no stdout, stderr, request bodies, attachments, or credentials).

## 6. Reproduction & Safe Teardown Commands

Run all commands from the repository root:

```sh
# 1. Unit, codegen, typecheck, and production build checks (no Docker required)
(
  cd frontend &&
  npm ci --no-audit --no-fund &&
  npm run verify:codegen &&
  npm run typecheck &&
  npm test &&
  npm run build
)

# 2. Python Compose runner & backend contract checks (no Docker required)
pytest -q tests/test_frontend_compose_e2e_runner.py tests/ml/test_openapi_export.py tests/ml/test_openapi_contract.py

# 3. Full isolated Docker Compose + hardened Nginx Web container Playwright E2E (requires Docker daemon)
python scripts/run_frontend_compose_e2e.py --port 18080 --report-json var/playwright-spike-summary.json
# Teardown runs automatically in `finally` (`docker compose -p <project> --profile frontend --profile contract-export down --volumes --remove-orphans` + isolated workdir removal) and reports teardown errors explicitly.
```

## 7. M1 Stop Gate Decision

- **FE-PR03 Implementation Status:** `FE-PR03_IMPLEMENTED_VERIFICATION_BLOCKED`
- **Milestone M1 Status:** `M1_NOT_ACCEPTED`
- **Mandatory Blocker Remaining:** Real Playwright E2E through the **hardened read-only Compose Nginx Web container** (`FE03-V04`, `FE03-V40`, and Compose-backed `S01`–`S08` via [run_frontend_compose_e2e.py](../../scripts/run_frontend_compose_e2e.py)) could not execute on this local host because the Docker daemon was stopped. Once executed with exit code `0` (and zero skipped/failed/flaky mandatory scenarios) on a Docker-enabled host or Linux CI runner, M1 can be evaluated for acceptance.
- **Out-of-scope / Deferred Gates:** Gate 0B (full backend stack qualification), Gate 0C (verified release OpenAPI artifact), WP D (backend session-revival hardening), FE-PR04–FE-PR06 (production UI/Portal), and M4 (Kubernetes Production site qualification, multi-replica, signing-key rotation).
