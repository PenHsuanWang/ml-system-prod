# Frontend Integration Guide

This guide is the integration entry point for frontend engineers and coding agents consuming the ML platform's public HTTP APIs. Authoritative schemas come from the running Management and Prediction Gateway applications; see the [frontend integration foundation contract](frontend/integration-contract.md), [API standard](standards/api-design-standard.md), [architecture](architecture.md), [implementation status](implementation-status.md), and [prediction contract](prediction-contract.md) for full backend specifications.

## 1. Contract Acquisition and Verification

The platform exposes two distinct HTTP applications with separate OpenAPI 3.1 documents:

| Application | Role (`platform/info.service`) | Reference local URL | Compose acceptance internal URL | Exported file |
| --- | --- | --- | --- | --- |
| Management API | `management` | `http://localhost:8000` | `http://management:8000` | `management.openapi.json` |
| Prediction Gateway | `prediction-gateway` | `http://localhost:8001` | `http://control:8001` | `prediction.openapi.json` |

Prediction Gateway shares the Control service network namespace in the Compose acceptance topology (`http://control:8001`). Do not combine both schemas into one artificial API document.

### Exporting contracts locally

Use [export_openapi.py](../scripts/export_openapi.py) against running applications:

```sh
python scripts/export_openapi.py \
  --management-url http://localhost:8000 \
  --prediction-url http://localhost:8001 \
  --output-dir var/contracts \
  --profile local-dev
```

The exporter verifies each service's role through `GET /api/v1/platform/info`, fetches its advertised `openapi_url`, validates structure, operation IDs, security declarations, and local `$ref` pointers, serializes deterministic UTF-8 JSON, computes SHA-256 digests, and atomically publishes:

```text
var/contracts/
├── management.openapi.json
├── prediction.openapi.json
└── manifest.json
```

### CI artifacts, SHA-256 integrity, and provenance

The `backend-stack` job in [ml-ci.yml](../.github/workflows/ml-ci.yml) exports and verifies the contract bundle only after the disposable stack acceptance suite passes, uploading `frontend-api-contracts-compose-acceptance` (14-day retention) separately from diagnostic logs (`ml-backend-acceptance`).

Verify any downloaded or local bundle before generating client code:

```sh
python scripts/export_openapi.py \
  --verify-only \
  --output-dir var/contracts \
  --require-verified-provenance
```

Interpret `manifest.json` fields strictly:

- **`deployment_profile`:** Optional routes depend on server configuration. Do not use a schema exported from one profile (for example, base Management without ingestion) to drive a deployment running a different profile.
- **`provenance_status` (`VERIFIED` vs. `UNVERIFIED`):** Local exports without build/container evidence — or self-declared JSON files supplied outside a matching CI run (`GITHUB_ACTIONS=true` with matching `GITHUB_RUN_ID`) — are marked `UNVERIFIED` with `source_revision: null` and cannot satisfy `--require-verified-provenance`. CI Compose acceptance builds the stack images once, records the checked-out Git revision (`git rev-parse HEAD`) and built local Docker image IDs (`local_docker_image_id`, not registry digests) before container startup, starts services with `--no-build`, and compares the running containers' `.Image` IDs against those independently recorded expected build image IDs before exporting `VERIFIED` provenance.
- **Contextual CI evidence and integrity boundaries:** GitHub Actions environment variables (`GITHUB_ACTIONS`, `GITHUB_RUN_ID`) serve as contextual execution evidence, not cryptographic proof of execution origin. Offline `--verify-only` checks SHA-256 byte integrity, OpenAPI structure, and internal manifest consistency; it does not provide cryptographic publisher authentication or supply-chain signatures.

## 2. Frontend Architecture Boundary

```text
Browser / Frontend UI
  ├── Public Management API (Identity, Discovery, Ingestion, Datasets, Training, Governance)
  └── Public Prediction Gateway API (Endpoint Discovery, Inference)
```

Frontend code must communicate exclusively through these two public HTTP boundaries:

- Never connect directly to PostgreSQL, MongoDB, Redis, RabbitMQ, MLflow internal servers, MinIO/object storage, worker processes, or internal Serving runtimes.
- Never embed infrastructure credentials, warehouse tokens, or private connection paths in browser assets or environment bundles.
- Treat every public artifact or snapshot response as metadata-only; raw snapshot bytes and private filesystem paths are never exposed over HTTP.

## 3. Authentication and Session Handling

Management hosts the session-backed Identity API when `APP_IDENTITY_ENABLED=true`:

- `POST /api/v1/identity/login` — Tenant-scoped login (`tenant_id`, `username`, `password`) returning `{access_token, token_type: "bearer", expires_in}`. Not idempotent; each login creates a distinct session.
- `GET /api/v1/identity/me` — Validates the current Bearer session and returns the authenticated principal and permissions.
- `POST /api/v1/identity/logout` — Revokes the current session immediately.

Security and session rules:

- Send `Authorization: Bearer <access_token>` on authenticated Management and Prediction Gateway calls. Both services validate sessions against the deployment's Identity backend.
- Keep tokens strictly in memory, as implemented in [auth-client.ts](../frontend/auth-client.ts). Do not store access tokens in `localStorage`, `sessionStorage`, or persistent browser storage, and do not assume an OAuth refresh-token endpoint exists (none is implemented).
- Distinguish `401` (missing, invalid, expired, or revoked session — clear session state and prompt re-authentication) from `403` (authenticated session lacks required permission or policy grant — keep session, display permission denial).
- Use same-origin URLs or the deployment's trusted HTTPS Identity URL; do not follow redirects on authenticated requests (`redirect: "error"`).

## 4. Platform Capability Discovery

Start client bootstrap with:

1. `GET /api/v1/platform/info` (public, unauthenticated) — Returns `service` (`management` or `prediction-gateway`), `swagger_url`, `redoc_url`, `openapi_url`, `capabilities_url`, `identity` links when configured on the origin (or via `ML_GATEWAY_IDENTITY_PREFIX`), and `sign_in` guidance. All paths include any configured proxy `root_path`.
2. `GET /api/v1/platform/capabilities` (authenticated Bearer session) — Returns enabled entry points filtered by the caller's permissions (`Cache-Control: private, no-store`).

Keep availability layers separate in UI state:

- **`404`:** Optional router is not mounted in this deployment profile (for example, ingestion or catalog disabled).
- **`401`:** Session is absent, invalid, or revoked.
- **`403`:** Route is mounted and caller is authenticated, but lacks permission or policy scope.
- **`503`:** Route is mounted and caller is authorized, but the backing capability or dependency is unconfigured or unavailable (for example, `ML_INGESTION_ENABLED=true` with `ML_DATABRICKS_ENABLED=false` on `/api/v1/ingestion/connections`).
- Capability presence never guarantees worker liveness, active model readiness, or external warehouse reachability. Re-fetch `/api/v1/platform/capabilities` after login, role updates, or deployment changes.

## 5. Error Handling and Correlation

Public HTTP routes return one of three established error shapes depending on the layer that produced the error:

1. **ML domain, validation, and Catalog/Ingestion errors** (`CollectionError`):

```json
{
  "code": "INVALID_REQUEST",
  "message": "Safe error message",
  "request_id": "synthetic-correlation-id",
  "retryable": false
}
```

2. **Production template and Identity errors** (`PlatformErrorEnvelope`):

```json
{
  "error": {
    "code": "http_error",
    "message": "Authentication required"
  },
  "request_id": "synthetic-correlation-id"
}
```

3. **Direct FastAPI `HTTPException` responses** (for example, standalone injected wiring or certain auth exceptions):

```json
{
  "detail": "Authentication required"
}
```

Additional error-contract rules:

- **`413 Payload Too Large`:** Application-wide `BodyLimitMiddleware` (`src/api/ml_body_limit.py`) enforces 64 KiB on Management routes and 8 MiB on Prediction Gateway. The `413` JSON body omits `request_id`; read `X-Request-ID` from the HTTP response header:

```json
{
  "code": "PAYLOAD_TOO_LARGE",
  "message": "Request body is too large",
  "retryable": false
}
```

- **`422` correlation authority:** For `422` validation responses, use the `X-Request-ID` response header as the authoritative correlation ID (the shared validation handler may generate an independent body `request_id`).
- **`frontend/auth-client.ts` limitation:** The existing lightweight client in [auth-client.ts](../frontend/auth-client.ts) only extracts `body.error?.code` and `body.error?.message` (falling back to `"http_error"`). Frontend modules calling ML domain routes must additionally parse top-level `code`, `message`, `retryable`, and FastAPI `detail` without modifying error semantics.

## 6. Mutation Retry Semantics

Do not treat `retryable: true` or HTTP `503` as blanket authorization to automatically retry every request:

| Operation class | Safe retry rule |
| --- | --- |
| Read-only `GET` queries | Safe for bounded exponential backoff on transient `503` / `504` / `429`. |
| `Idempotency-Key` submissions (`POST /api/v1/training/jobs`, `POST /api/v1/ingestion/jobs`, `POST /api/v1/datasets/build-jobs`) | Safe to retry with the **exact same** `Idempotency-Key` and canonical request payload within each API's retention contract; reusing an active key with a different payload returns `409`. **Retention differs by service:** Training (`POST /api/v1/training/jobs`) has a default **86,400-second (24 h)** retention window — reusing an expired Training key may create a new job. Ingestion (`POST /api/v1/ingestion/jobs`, `ingestion_keys`) and Dataset Build (`POST /api/v1/datasets/build-jobs`, unique `key_digest`) store keys without a short-term TTL expiry (`expires_at` absent); ingestion replay is evaluated before source lookup. |
| Immutable source version registration (`POST /api/v1/ingestion/sources`, `POST /api/v1/ingestion/sources/{source_id}/versions`) | No `Idempotency-Key` header. Repeating the identical canonical definition returns `201` preserving the current `enabled` flag; different configuration for an existing version returns `409`. Re-read `GET /api/v1/ingestion/sources/{source_id}/versions/{version}` after ambiguous `503`. |
| State transitions & governance mutations (cancel, enable/disable, approve, deploy, rollback, login, register) | Do **not** blindly retry on ambiguous `503` or network timeout. Re-read durable resource state (`status_url`, bindings, deployments, or user record) before deciding whether to act again. |
| Prediction (`POST /api/v1/prediction/predict`) | No idempotency-key or replay guarantee. A retry re-executes inference and may hit a newer deployment generation; always inspect returned `provenance`. |

## 7. Data Source and Ingestion Workflow

The data preparation sequence is explicit and permission-separated; see [runtime-source-management.md](runtime-source-management.md) and [data-ingress-implementation.md](data-ingress-implementation.md):

```text
1. Governed Catalog Discovery (ml:catalog:read)
   GET /api/v1/catalog/connections -> /catalogs -> /schemas -> /tables -> /columns
2. Explicit Source Registration (ml:source:manage)
   GET /api/v1/ingestion/connections
   POST /api/v1/ingestion/sources  (or /sources/{source_id}/versions)
3. Eligible Source Discovery (ml:ingest)
   GET /api/v1/ingestion/available-sources
4. Async Ingestion Submission & Polling (ml:ingest / ml:ingestion:read / ml:ingestion:operate)
   POST /api/v1/ingestion/jobs  (Idempotency-Key required) -> 202 IngestionJobMetadata
   GET  /api/v1/ingestion/jobs/{job_id}  (poll status_url until terminal state)
5. Published Raw Snapshot Metadata
   GET  /api/v1/ingestion/jobs/{job_id}/result  (or /api/v1/ingestion/snapshots/{snapshot_id})
```

Key contract details:

- Catalog discovery is read-only and never registers sources, triggers ingestion, or grants permissions. It reports `version_discovery: "unavailable"` and uses Catalog-specific errors (`429 CAPACITY_EXCEEDED`, `503 CATALOG_UNAVAILABLE`, `504 CATALOG_TIMEOUT`).
- Registered source versions are immutable, pin `delta_version` and extraction budgets, and always return `external_qualification: "not_verified"`. Unknown `connection_ref` returns `403 FORBIDDEN`.
- Disabling a source version blocks new submissions **and** queued/retry worker executions that have not yet passed pre-acquisition `for_execution` source validation (`SourceRejected`), while preserving already-published raw snapshots and idempotent replay of existing job metadata.
- `snapshot_id` is pre-allocated at submission time, but `GET /api/v1/ingestion/jobs/{job_id}/result` returns `409 STALE_REVISION` until `state == "PUBLISHED"`. Corrupted stored snapshot metadata returns `503 DEPENDENCY_UNAVAILABLE`.
- Pagination differs across three established page shapes (do not assume one universal envelope):
  - **`AvailableSourcePage` and Catalog pages** (`GET /api/v1/ingestion/available-sources`, `/api/v1/catalog/...`): `{items, limit, next_offset, has_more}`.
  - **`MetadataPage`** (`GET /api/v1/ingestion/jobs`, `/api/v1/ingestion/snapshots`, `/api/v1/datasets`, `/api/v1/datasets/{dataset_id}/versions`, `/api/v1/datasets/build-jobs`, `/api/v1/training/jobs`, `/api/v1/model_registry/...`, `/api/v1/deployments`): `{items, limit, offset, next_offset}` (nullable `next_offset`, no `has_more`).
  - **Legacy `SourcePage`** (`GET /api/v1/ingestion/sources`, `/api/v1/ingestion/sources/{source_id}/versions`): `{items, limit, offset, next_offset}` where `next_offset = offset + limit` (no `has_more`, SQL pagination precedes policy filtering).

## 8. Dataset Workflow

Dataset builds are explicit asynchronous operations and are never triggered automatically by ingestion completion:

```text
1. Discover approved builders:  GET  /api/v1/datasets/builders
2. Inspect builder version:     GET  /api/v1/datasets/builders/{builder_id}/versions/{version}
3. Submit dataset build:        POST /api/v1/datasets/build-jobs  (Idempotency-Key + raw snapshot IDs & manifest digests)
4. Poll build job:              GET  /api/v1/datasets/build-jobs/{job_id}
5. Read build result:           GET  /api/v1/datasets/build-jobs/{job_id}/result
6. Discover immutable dataset:  GET  /api/v1/datasets, /api/v1/datasets/{dataset_id}/versions,
                                     /api/v1/datasets/{dataset_id}/versions/{version},
                                     /api/v1/datasets/{dataset_id}/versions/{version}/lineage
```

Pass the exact `snapshot_id` and `manifest_digest` returned by published raw snapshot metadata when submitting a dataset build.

### Builder versions (`1.0.0` vs. `2.0.0`), native inputs, and lineage receipts

- **Version discovery and per-version schemas:** `GET /api/v1/datasets/builders` returns both approved versions of `ebm-dataset-builder`:
  - **`1.0.0`** (`input_schema_version: "ebm-raw-input-v1"`): canonical raw JSONL input contract; remains the backward-compatible default when `builder_version` is omitted on `POST /api/v1/datasets/build-jobs`.
  - **`2.0.0`** (`input_schema_version: "ebm-native-row-v1"`): native tabular row input contract with integrated canonical transformation (`ebm-canonical-transform` `1.0.0`) prior to dataset building; requires explicit `"builder_version": "2.0.0"`.
  Query `GET /api/v1/datasets/builders/{builder_id}/versions/{version}` before rendering a submission form to obtain the version-specific `request_schema`, `submit_example`, `input_roles` (`["fdc", "wafer"]`), aggregate bounds (`max_input_snapshots`, `max_input_bytes`, `max_input_records`), and (for `2.0.0` only) `native_limits` (`row_bytes`, `trace_groups`, `selected_lots`, `observations_per_trace`, `wafer_rows`, `canonical_bytes`, `feature_array_bytes`, `build_seconds`). For detailed canonical transformation rules, see [data-ingress-implementation.md](data-ingress-implementation.md) and [ADR 025](adr/025-self-service-and-dataset-build.md).
- **Expanded lineage receipt union:** `GET /api/v1/datasets/{dataset_id}/versions/{version}/lineage` returns `DatasetLineage.receipt` as `BuildReceipt | NativeBuildReceipt | None`:
  - `BuildReceipt` (`receipt_version: "ebm-dataset-build-receipt-v1"`) records v1.0.0 builds.
  - `NativeBuildReceipt` (`receipt_version: "ebm-dataset-build-receipt-v2"`) extends the shared receipt fields with `transformation: TransformationEvidence` (`id: "ebm-canonical-transform"`, `version: "1.0.0"`, `input_contract`, `canonical_contract`, `quality_policy`, `canonical_content_digest`, and selected row/trace/lot/wafer counts).
- **Generated-client compatibility:** Because `BuildRequest.builder_version` is an enum (`"1.0.0" | "2.0.0"`), `BuilderDetail.native_limits` is omitted on v1 responses (`response_model_exclude_none=True`), and `DatasetLineage.receipt` is a tagged union keyed by `receipt_version`, regenerate typed clients from the latest verified OpenAPI bundle and narrow receipt handling on `receipt.receipt_version` with a safe fallback for future versions.

## 9. Training Workflow

```text
1. Discover recipes & datasets: GET  /api/v1/training/recipes, GET /api/v1/datasets
2. Submit training job:         POST /api/v1/training/jobs  (Idempotency-Key required) -> 202
3. Poll job & attempts:         GET  /api/v1/training/jobs/{job_id}, /attempts
4. Cancel if permitted:         POST /api/v1/training/jobs/{job_id}/cancel
5. Discover registered model:   GET  /api/v1/model_registry/bindings (or /models)
```

Keep lifecycle dimensions distinct in the UI:

- **`state` vs. `phase` vs. attempt state:** A job's durable `state` (such as `QUEUED`, `RUNNING`, `NEEDS_RECONCILIATION`, `SUCCEEDED`, `FAILED`, `CANCELLED`) is separate from execution `phase` and per-attempt records.
- **Fit completion is not publication:** Model registration occurs only after full training, exact-bundle verification, and MLflow/SQL publication commit. MLflow experiment parameters and metric history are recorded on the backend tracking store; do not assume public HTTP experiment-query routes exist unless they appear in the target deployment's exported OpenAPI schema.

## 10. Model Governance

Model promotion requires explicit verification and approval before deployment:

- Discover registered bindings and immutable model versions via `GET /api/v1/model_registry/bindings`, `GET /api/v1/model_registry/models`, and `GET /api/v1/model_registry/models/{name}/versions`.
- Inspect durable exact-bundle evaluation records (`GET /api/v1/model_registry/bindings/{binding_id}/evaluations`). Legacy `metrics_json` is a serialized JSON string; parse it defensively rather than assuming a normalized JSON object.
- Submit approvals (requiring `ml:model:approve`) via either supported route:
  - `POST /api/v1/model_registry/bindings/{binding_id}/approvals`
  - `POST /api/v1/model_registry/models/{name}/versions/{version}/approvals`
  Pass `evaluation_id` and target `environment`; the referenced evaluation must be `APPROVED_BY_POLICY` and match the binding's immutable evidence and manifest digest. Policy or evidence mismatches return explicit domain errors (`400`/`403`/`404`/`409`).

## 11. Deployment and Prediction Workflow

```text
1. Request deployment (Management):  POST /api/v1/deployments  (endpoint_id, model_binding_id, approval_id)
2. Observe rollout (Management):     GET  /api/v1/deployments/{deployment_id}, GET /api/v1/deployments
3. Roll back if needed (Management): POST /api/v1/deployments/{deployment_id}/rollback
4. Discover endpoints (Gateway):     GET  /api/v1/prediction/endpoints  (ml:predict)
5. Inspect workload contract:        GET  <detail_url from endpoint item>
6. Execute inference (Gateway):      POST /api/v1/prediction/predict
```

Important deployment semantics:

- Deployment acceptance (`202`) does not mean traffic is immediately serving. Track `generation`, `desired_state`, `observed_state`, active SQL route assignment, and runtime readiness separately.
- Rollback creates a new immutable deployment generation bound to the prior approved version rather than mutating history.
- Every successful prediction response includes `provenance` (`endpoint_id`, `deployment_id`, `generation`, `registered_model`, `model_version`, `input_schema_version`, `spec_digest`, `manifest_digest`, `pod_uid`) and `request_id`. Display or log `provenance` whenever inference results are audited.

## 12. Prediction Contract Limitations

Static `prediction.openapi.json` defines the Prediction Gateway transport envelope (`PredictionRequest | EBMPredictionRequest` and `GatewayPredictionResult`), not every future model's feature schema:

- Always query `GET /api/v1/prediction/endpoints` and each endpoint's `detail_url` to retrieve the active workload's reviewed description, input/output schema, and synthetic `request_example` (see [prediction-contract.md](prediction-contract.md)).
- Do not hardcode MLP (`sensor_a`, `sensor_b`) or EBM (`[7, 4, 9, 31]` spectrogram) shapes as universal across all endpoints.

## 13. Frontend Implementation Guidance

- **Contract-first typing:** Generate TypeScript types or typed request wrappers from a verified `var/contracts/` bundle matching the target deployment profile. Regenerate whenever the target revision's `manifest.json` digests change.
- **Same-origin and proxy prefixes:** Configure browser calls against same-origin paths (for example, `/management/...` and `/prediction/...` behind a reverse proxy) and honor origin-relative `status_url`, `result_url`, `detail_url`, and `platform/info` links rather than hardcoding `localhost:8000` or `localhost:8001`.
- **Framework neutrality:** This repository does not prescribe a frontend UI framework or bundle an SDK generator; adopt standard OpenAPI 3.1 tooling in the future frontend workspace while preserving the security and error-handling boundaries documented here.
