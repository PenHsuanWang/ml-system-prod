# FE-PR03 Browser Integration Spike Evidence Report

This report records the implemented FE-PR03 integration spike, actual verification evidence, environmental blockers, and the Milestone M1 Stop Gate decision. It complements [integration-contract.md](integration-contract.md) without duplicating transport or session architecture specifications.

## 1. Baseline & Environment Profile

- **Base `master` SHA:** `1ae2c78559d980b9f74272b341e533ac61e5e371` (includes PR #42 FE-PR01, PR #43 FE-PR02, and PR #41 Kubernetes acceptance docs).
- **Feature branch:** `feature/frontend-browser-integration-spike`
- **Local verification host:** macOS (Apple Silicon), Node.js `v26.4.0`, npm, Python `3.12.12`, PyTorch `2.15.0`, local MongoDB (`/opt/homebrew/bin/mongod`), Google Chrome (headless Chromium via `@playwright/test@1.65.2`).
- **Docker / Compose status on host:** `docker info` failed (`Cannot connect to the Docker daemon at unix:///Users/pwang/.docker/run/docker.sock`) — Docker daemon is stopped locally.
- **OpenAPI contract bundle (`var/contracts`, profile `local-dev`):**
  - Verification command: `python scripts/export_openapi.py --verify-only --output-dir var/contracts` → `VERIFIED_BUNDLE` (`provenance_status: "UNVERIFIED"`, `source_revision: null`).
  - Deterministic generated TypeScript SHA-256 (`openapi-typescript@7.13.0`):
    - `management.ts`: `9e14a401f468796fdd8512f97e13ca7a3abd2196d586fccd780c0758258bddd6`
    - `prediction.ts`: `ab9274438f8d1e16dad9a2a9730e25b992b96be1d546c278fb38c5473661bd04`

## 2. Synthetic Fixture & Preparation Boundary

All verification used disposable synthetic credentials and built-in synthetic `dataset-demo` (`2026-10-28-v1`) in an ephemeral temporary directory deleted on exit:

| Resource | Preparation Mechanism | Qualification Note |
| --- | --- | --- |
| Tenant admins (`alpha_admin`, `beta_admin`) | Operator CLI `manage.py create-admin --password-stdin` | Real MongoDB Identity persistence |
| Least-privilege actors (`alpha_predictor` [`ml.predict`], `alpha_trainer`, `beta_predictor`) | Real HTTP `POST /mgmt/api/v1/identity/register` | Real MongoDB RBAC |
| Synthetic MLP model (`nn_classifier` v1.0.0) | Real `MLTrainingSupervisor` + `PyTorchRuntime` | Local fixture supervisor execution |
| Complete endpoint (`synthetic-mlp`) | Real `ContractPublicationService` + `extract_public_contract` + `DeploymentService.create` + local route activation + real `bootstrap.ml_serving:create_app` Uvicorn process | Real Serving runtime over loopback TCP; Compose controller/container activation remains blocked on Docker |
| Incomplete legacy endpoint (`legacy-incomplete`) | Real `DeploymentService.create` without `ContractPublicationService.publish` | Real `contract_status="incomplete"` discovery |
| S07 nonterminal job (`933b6652-4500-4cbd-b4d1-7f283cce050a`) | Real HTTP `POST /mgmt/api/v1/training/jobs` (`202`, `ACCEPTED`) with `Idempotency-Key`, then real `MLTrainingSupervisor` execution triggered after initial browser observation | Real SQL state/revision progression (`ACCEPTED` → `SUCCEEDED`) + real `model_binding_id` |

## 3. Spike Playbook Evidence (S01 – S08)

Evidence boundaries distinguish **real local full-stack HTTP + Playwright Chromium (via Vite preview proxy)** from **mandatory Docker Compose hardened Nginx Web container E2E** (currently `BLOCKED` locally).

| Step | Scenario | Local Full-Stack (Real MongoDB + PyTorch Serving + Vite Preview + Playwright Chromium) | Isolated Docker Compose Nginx Container (`scripts/run_frontend_compose_e2e.py`) |
| --- | --- | --- | --- |
| **S01** | Stack startup, readiness, synthetic fixtures | **PASS (local host profile):** `mongod`, `ml_serving` (`serving.ready`), `ml_api` (`/mgmt`), `ml_gateway` (`/gateway`), `vite preview` all `200` on `/health/ready` | **BLOCKED:** Docker daemon not running (`exit 2`) |
| **S02** | Dual platform info, OpenAPI 3.1, health probes, unknown API 404 | **PASS (Playwright S02):** `200` on `/mgmt` & `/gateway` info/openapi/health; JSON `404` on `/mgmt/unknown`, `/gateway/unknown`, `/api/v1/platform/info` | **BLOCKED** (Docker required for Nginx container) |
| **S03** | Real login/me, prediction-only vs Management permissions, cross-tenant negative isolation | **PASS (Playwright S03–S06 & S08):** `alpha_predictor` gets `200` on Gateway and `403` on Management datasets while preserving session; `beta_predictor` sees `0` endpoints and `404` on `synthetic-mlp` | **BLOCKED** (Docker required) |
| **S04** | Independent capability discovery | **PASS (Playwright S03–S06):** `alpha_predictor` displays Management `Status: empty` and Prediction `Status: available` | **BLOCKED** (Docker required) |
| **S05** | Dataset list, Gateway endpoint list/detail, incomplete legacy contract | **PASS (Playwright S03–S07):** `dataset-demo` listed (`MetadataPage`), `synthetic-mlp` (`complete`, `readiness: unknown`) and `legacy-incomplete` (`incomplete`, submission disabled) inspected | **BLOCKED** (Docker required) |
| **S06** | Schema-driven editing, raw JSON sync, real inference HTTP 200, provenance, 413/422 negative evidence | **PASS (Playwright S03–S06 + Negative HTTP):** Ajv blocked out-of-range `250`, allowed valid `0.85`/`0.75`, real `POST /gateway/api/v1/prediction/predict` returned HTTP `200` with `class_id`, `uncalibrated_softmax`, full `provenance`, `X-Request-ID`; bypassed negative HTTP returned `422` (backend) and `413` (>8 MiB Vite proxy) | **BLOCKED** (Docker required for Nginx 413/proxy proof) |
| **S07** | Real nonterminal-to-terminal Training Job observation | **PASS (Playwright S07):** Observed `ACCEPTED` → stopped observing (`user_stopped`, no `/cancel`) → resumed → real `MLTrainingSupervisor` completed to `SUCCEEDED` with `model_binding_id` and timeline `>= 2` entries | **BLOCKED** (Docker required) |
| **S08** | Logout 204, revoked-token 401, account switch, cache isolation, reload, safe `returnTo` | **PASS (Playwright S03–S08 + Negative HTTP):** `POST /logout` returned `204`, subsequent `/me` & `/endpoints` returned `401`; deep-link `/spike?endpoint=synthetic-mlp` restored read-only; Tenant B switch cleared cache; reload lost volatile token; `localStorage=0`, `sessionStorage=0`, `cookies=""`, `unapproved_origins=[]` | **BLOCKED** (Docker required) |

## 4. Verification Matrix Summary (`FE03-V01` – `FE03-V42`)

| Group | Test IDs | Evidence Class | Observed Result | Status |
| --- | --- | --- | --- | --- |
| Build, contracts & codegen | `FE03-V01`–`V03` | Local build + Python exporter (`var/contracts`) | `npm ci` (84 pkgs), `VERIFIED_BUNDLE`, `GENERATED_AND_DETERMINISTIC`, `tsc --noEmit` 0 errors, Vite build `494.80 kB`, `BUNDLE_CLEAN` | **PASS** |
| Hardened Web container & Compose E2E | `FE03-V04`, `FE03-V40` | `scripts/run_frontend_compose_e2e.py` | `BLOCKED: Docker runtime prerequisite failed (docker info)` (`exit 2`) | **BLOCKED** |
| Routing, auth, capabilities, cross-tenant, lists, contracts, prediction, polling, logout, reload | `FE03-V05`–`V18`, `V25`–`V27`, `V29`–`V30`, `V32`–`V34`, `V36`–`V39` | Real local full-stack (`mongod` + `ml_api` + `ml_gateway` + `ml_serving` + `vite preview` + Playwright Chromium) | `npm run test:e2e`: **4 passed (5.9s), exit 0** (Note: Vite preview proxy used locally; Compose Nginx container path remains **BLOCKED** on Docker) | **PASS (local runtime) / BLOCKED (Compose container)** |
| Runtime schema, EBM `[7,4,9,31]` fallback, UTF-8 limits, provenance mismatch, no auto-replay, polling policy, FE-PR01/02 regressions | `FE03-V19`–`V24`, `V28`, `V31`, `V35`, `V41` | Vitest unit & local HTTP integration (`cd frontend && npm test`) | **9 test files, 134/134 passed**, 0 failures, 0 warnings (includes actual MLP/EBM schemas, Ajv security bounds, multibyte UTF-8 limits, provenance mismatch, polling stop rules, F01–F07 & F01-A/F02-A regressions) | **PASS** |
| Docs, manifest & backend regressions | `FE03-V42` | `scripts/update_manifest.py --check`, `scripts/check_docs.py`, `scripts/check_boundaries.py`, `pytest` | Manifest valid, Docs valid, Boundaries passed, `214 passed` backend OpenAPI/boundary tests | **PASS** |

## 5. Runtime Schema Capabilities, Limitations & Security Notes

- **Supported basic form subset:** Objects with bound `endpoint_id`/`schema_version` and `instances` arrays of scalar properties (`number`, `integer`, `string`, `boolean`, `enum`, `const`, `minimum`, `maximum`, local `#/$defs/...` references), exercised against the actual emitted MLP schema.
- **Unsupported form fallback (EBM `[7,4,9,31]`):** Multidimensional nested arrays fail basic-form analysis cleanly and open in the lossless Raw JSON Editor while retaining full Ajv Draft 2020-12 runtime validation and exact UTF-8 byte measurement (`8,388,608` byte cap).
- **CSP note:** `ajv@8.20.0` compiles schemas via runtime `Function` code generation. Production M4 hardening must evaluate precompiled validators or a zero-eval validator rather than adding `unsafe-eval` to production CSP headers.
- **Test artifact safety:** [playwright.config.ts](../../frontend/playwright.config.ts) disables `trace`, `video`, and `screenshot` by default; `frontend/test-results/` and `frontend/playwright-report/` are gitignored.

## 6. Reproduction & Safe Teardown Commands

```sh
# 1. Unit, codegen, typecheck, and production build checks (no Docker required)
cd frontend
npm ci --no-audit --no-fund
npm run verify:codegen
npm run typecheck
npm test
npm run build

# 2. Full isolated Docker Compose + hardened Nginx Web container Playwright E2E (requires Docker daemon)
python scripts/run_frontend_compose_e2e.py --port 18080 --report-json var/playwright-spike-report.json
# Teardown runs automatically in `finally` (`docker compose -p <project> --profile frontend --profile contract-export down --volumes --remove-orphans` + disposable workdir removal).
```

## 7. M1 Stop Gate Decision

- **FE-PR03 Implementation Status:** `FE-PR03_IMPLEMENTED_VERIFICATION_BLOCKED`
- **Milestone M1 Status:** `M1_NOT_ACCEPTED`
- **Mandatory Blocker Remaining:** Real Playwright E2E through the **hardened read-only Compose Nginx Web container** (`FE03-V04`, `FE03-V40`, and Compose-backed `S01`–`S08` via [run_frontend_compose_e2e.py](../../scripts/run_frontend_compose_e2e.py)) could not execute on this local macOS host because the Docker daemon was stopped. Once executed with exit code `0` on a Docker-enabled host or Linux CI runner, M1 can be evaluated for acceptance.
- **Out-of-scope / Deferred Gates:** Gate 0B (full backend stack qualification), Gate 0C (verified release OpenAPI artifact), WP D (backend session-revival hardening), FE-PR04–FE-PR06 (production UI/Portal), and M4 (Kubernetes Production site qualification, multi-replica, signing-key rotation).
