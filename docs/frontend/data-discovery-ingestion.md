# Data Discovery and Ingestion (FE-PR07)

This document describes the implemented **FE-PR07 Data Discovery and Ingestion** workflows in Management Studio (Data Engineering). For Application Shell navigation and capability guards, see [architecture.md](architecture.md). For transport, same-origin proxy boundaries, OpenAPI generation, and volatile session guarantees, see [integration-contract.md](integration-contract.md). For backend ingress, catalog, and source governance semantics, see [data-ingress-implementation.md](../data-ingress-implementation.md), [runtime-source-management.md](../runtime-source-management.md), [ADR-022](../adr/022-runtime-data-source-management.md), and [ADR-023](../adr/023-governed-metadata-discovery.md).

> **Qualification Status Note:** FE-PR07 is implemented on feature branch `feature/frontend-data-discovery-ingestion` from the post-PR-#48 `master` checkpoint (`bd8e405bcbe26cea6c742e6052334f4d6b746c17`) as **`FE_PR07_UNQUALIFIED_IMPLEMENTATION`** while real Compose browser qualification (`PLAYWRIGHT_E2E_PROFILE=ingestion-mvp`), a `VERIFIED` Management + Prediction Gateway OpenAPI contract bundle, and optional live Databricks metadata infrastructure qualification remain pending Agent C execution.

## 1. Implemented Routes & Capability Guards

All FE-PR07 pages live under Management Studio → **Data Engineering** and are registered in [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts) with safe deep-link allowlisting in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts):

| Route Pattern | Route ID | Required Management Capabilities | Implementation |
| --- | --- | --- | --- |
| `/studio/catalog` | `studio-catalog` | `catalog` (`ml:catalog:read`, `optionalProfile: true`) | [CatalogExplorerPage.tsx](../../frontend/src/features/data-discovery/CatalogExplorerPage.tsx) |
| `/studio/sources` | `studio-sources` | `ingestion-submit` (`ml:ingest`, `optionalProfile: true`) | [ApprovedSourcesPage.tsx](../../frontend/src/features/data-discovery/ApprovedSourcesPage.tsx) |
| `/studio/ingestion/jobs` | `studio-ingestion-jobs` | `snapshot-read` or `ingestion-submit` (`optionalProfile: true`) | [IngestionJobsPage.tsx](../../frontend/src/features/ingestion/IngestionJobsPage.tsx) |
| `/studio/ingestion/jobs/:jobId` | `studio-ingestion-job-detail` | `snapshot-read` or `ingestion-submit` (`:jobId` validated) | [IngestionJobDetail.tsx](../../frontend/src/features/ingestion/IngestionJobDetail.tsx) |
| `/studio/snapshots` | `studio-snapshots` | `snapshot-read` (`ml:ingest \| ml:ingestion:read \| ml:ingestion:operate`, `optionalProfile: true`) | [RawSnapshotsPage.tsx](../../frontend/src/features/snapshots/RawSnapshotsPage.tsx) |
| `/studio/snapshots/:snapshotId` | `studio-snapshot-detail` | `snapshot-read` (`:snapshotId` validated) | [RawSnapshotDetail.tsx](../../frontend/src/features/snapshots/RawSnapshotDetail.tsx) |

**Capability Semantics Verified Against `src/api/ml_platform.py`:**

- `/studio/sources` requires `ingestion-submit` (`ml:ingest`), **not** `source-management` (`ml:source:manage`), so ingestion-only accounts can discover admitted sources and submit jobs without administrative grants.
- There is no dedicated `ingestion-read` or `ingestion-cancel` capability ID in `GET /api/v1/platform/capabilities`. Reading jobs and snapshots uses `snapshot-read` (`ml:ingest | ml:ingestion:read | ml:ingestion:operate`). Job cancellation (`POST /api/v1/ingestion/jobs/{job_id}/cancel`) checks authenticated principal permissions (`ml.ingestion.cancel` / `ml:ingestion:cancel` / `ml.ingestion.operate` / `ml:ingestion:operate`) while keeping the backend authoritative on every request.
- When `capabilities.management` is `available` without advertising `catalog`, direct navigation to `/studio/catalog` delegates to `CatalogExplorerPage` for one authoritative `GET /mgmt/api/v1/catalog/connections` read so an unmounted optional Catalog profile (`404` / `503 DEPENDENCY_UNAVAILABLE`) renders `UnavailableState` distinctly from `403 FORBIDDEN`. Prediction-only users (`management.status === "empty"` or `"forbidden"`) are blocked at the route guard with zero Catalog requests.

## 2. Public Management API Operations

All operations execute through the existing same-origin `/mgmt` proxy via [ManagementApiClient](../../frontend/src/api/management/client.ts) using generated OpenAPI types (`frontend/src/api/generated/management.ts`):

| Browser-Facing Operation | Backend Operation ID | Pagination Contract | Retry Policy |
| --- | --- | --- | --- |
| `GET /mgmt/api/v1/catalog/connections` | `connections_api_v1_catalog_connections_get` | `interpretFilteredOffsetPage` (default 50, max 100) | Bounded read retry |
| `GET /mgmt/api/v1/catalog/{connection_ref}/catalogs` | `catalogs_api_v1_catalog__connection_ref__catalogs_get` | `interpretFilteredOffsetPage` | Bounded read retry |
| `GET /mgmt/api/v1/catalog/{connection_ref}/schemas` | `schemas_api_v1_catalog__connection_ref__schemas_get` | `interpretFilteredOffsetPage` | Bounded read retry |
| `GET /mgmt/api/v1/catalog/{connection_ref}/tables` | `tables_api_v1_catalog__connection_ref__tables_get` | `interpretFilteredOffsetPage` | Bounded read retry |
| `GET /mgmt/api/v1/catalog/{connection_ref}/columns` | `columns_api_v1_catalog__connection_ref__columns_get` | `interpretFilteredOffsetPage` | Bounded read retry |
| `GET /mgmt/api/v1/ingestion/available-sources` | `available_sources_api_v1_ingestion_available_sources_get` | `interpretFilteredOffsetPage` (default 50, max 100) | Bounded read retry |
| `POST /mgmt/api/v1/ingestion/jobs` | `submit_api_v1_ingestion_jobs_post` | N/A (`Idempotency-Key` header required) | **Zero automatic retries** |
| `GET /mgmt/api/v1/ingestion/jobs` | `list_ingestion_jobs` | `interpretMetadataPage` (default 25, max 100) | Bounded read retry |
| `GET /mgmt/api/v1/ingestion/jobs/{job_id}` | `get_job_api_v1_ingestion_jobs__job_id__get` | N/A (validates trusted `status_url` / `result_url`) | Bounded read retry |
| `GET /mgmt/api/v1/ingestion/jobs/{job_id}/result` | `get_result_api_v1_ingestion_jobs__job_id__result_get` | N/A (Publication Gate; `409` before `PUBLISHED`) | Bounded read retry |
| `POST /mgmt/api/v1/ingestion/jobs/{job_id}/cancel` | `cancel_job_api_v1_ingestion_jobs__job_id__cancel_post` | N/A (requires cancel/operate permission) | **Zero automatic retries** |
| `GET /mgmt/api/v1/ingestion/snapshots` | `list_raw_snapshots` | `interpretMetadataPage` (default 25, max 100) | Bounded read retry |
| `GET /mgmt/api/v1/ingestion/snapshots/{snapshot_id}` | `get_snapshot_api_v1_ingestion_snapshots__snapshot_id__get` | N/A (validates matching `snapshot_id` & `manifest_digest`) | Bounded read retry |

## 3. Feature Workflows & Safety Guarantees

- **FE07-T01 Governed Catalog Explorer:** Explores `Connection -> Catalog -> Schema -> Table -> Columns` using validated identifiers (`assertValidResourceIdentifier`, `assertValidCatalogIdentifier`). Truthfully displays `version_discovery = "unavailable"` without inventing Delta version selectors, SQL execution, row sampling, or auto-registration. Parent changes immediately reset descendant selections and cancel in-flight descendant queries. Policy-filtered empty pages with `has_more === true` preserve valid `Next Page` continuation, and invalid pagination responses fail closed with explicit recovery.
- **FE07-T02 / T03 Approved Sources & Inspection:** Uses `GET /mgmt/api/v1/ingestion/available-sources` with loaded-page-only filtering clearly labeled. Requires explicit immutable version selection, displays actual configured extraction limits (`max_bytes`, `max_records`, `max_line_bytes`, `timeout_seconds`), explains `source_id`, `version`, `source_revision`, `snapshot_id`, and `manifest_digest` distinctions, and documents that source registration, editing, enable/disable, and credential/policy management remain operator-controlled outside FE-PR07.
- **FE07-T04 Explicit Ingestion Submission & Idempotency ([IngestionSubmitForm.tsx](../../frontend/src/features/ingestion/IngestionSubmitForm.tsx)):** Optional limits (`max_bytes`, `max_records`, `timeout_seconds`) may only narrow the approved source budget and respect hard backend bounds (distinguishing extraction `max_bytes` from the 64 KiB HTTP body limit). A synchronous lock prevents duplicate concurrent submits. Reuses `createIdempotentSubmissionIntent` and `evaluateIdempotentReplay` from [retryPolicy.ts](../../frontend/src/shared/retry/retryPolicy.ts) so ambiguous outcomes preserve the exact original `Idempotency-Key` and payload for explicit recovery while blocking key reuse after payload edits. `409 IDEMPOTENCY_CONFLICT` and `400 SOURCE_REJECTED` are surfaced explicitly without silent key regeneration or source substitution. HTTP `202` is presented strictly as durable admission (not completion or snapshot publication).
- **FE07-T05 / T06 Job Explorer, Bounded Observation & Cancellation ([IngestionJobsPage.tsx](../../frontend/src/features/ingestion/IngestionJobsPage.tsx), [IngestionJobDetail.tsx](../../frontend/src/features/ingestion/IngestionJobDetail.tsx)):** Supports exact backend filters (`source_id`, `source_version`, `state`, UTC `created_after`/`created_before`) with manual refresh on the collection (no full-collection background polling). Job Detail renders all authoritative states (`QUEUED`, `ACQUIRING`, `VALIDATING`, `PUBLISHING`, `RETRY_WAIT`, `NEEDS_RECONCILIATION` as non-terminal; `PUBLISHED`, `FAILED`, `CANCELLED` as terminal) without fabricated percentages. Bounded non-overlapping status polling stops on terminal state, user stop, logout, `jobId` change, unmount, `401`/`403`/`404`, or observation budget exhaustion; stopping UI observation never calls `/cancel`. Cancellation requires explicit confirmation via `ConfirmDialog`, immediately rereads authoritative status after `202`, and requires an authoritative status reread before retry after `409` or ambiguous failure.
- **FE07-T07 / T08 Publication Gate, Raw Snapshots & Dataset Workspace Handoff ([RawSnapshotsPage.tsx](../../frontend/src/features/snapshots/RawSnapshotsPage.tsx), [RawSnapshotDetail.tsx](../../frontend/src/features/snapshots/RawSnapshotDetail.tsx), [snapshotHandoff.ts](../../frontend/src/features/snapshots/snapshotHandoff.ts)):** Preallocated `snapshot_id` values are never shown as published before `PUBLISHED`. Once `PUBLISHED`, `GET /result` is validated (handling `409` truthfully). Snapshot Detail keeps `source_configuration_digest`, `content_digest`, and `manifest_digest` strictly distinct, exposes governed metadata only (no invented raw payload downloads), and produces a copyable `{ snapshot_id, manifest_digest }` handoff reference for future Dataset Workspace (FE-PR08 / B3) without enabled links to unimplemented routes.
- **Protected Cache & Session Isolation:** All queries use `buildProtectedQueryKeyFromPrincipal`. Confirmed `403`/`404` authorization/visibility loss cancels and strips/evicts only the affected FE-PR07 query cache entries without disturbing unrelated Portal or Management session queries. Logout aborts and fences in-flight reads and mutations.

## 4. Cross-Agent Integration & Acceptance Profiles

### 4.1 Agent A (FE-PR05 Integration Handoff)

- **Shared files modified minimally:** [urlResolver.ts](../../frontend/src/api/transport/urlResolver.ts), [client.ts](../../frontend/src/api/management/client.ts), [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts), [App.tsx](../../frontend/src/app/App.tsx), [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts).
- **Feature-local candidates for FE-PR05 consolidation:** [ingestionDomain.ts](../../frontend/src/features/ingestion/ingestionDomain.ts) (`evaluateIngestionPollDecision` reuses `shared/training/jobPolling.ts` constants and error sentinels) and [snapshotHandoff.ts](../../frontend/src/features/snapshots/snapshotHandoff.ts) (`PublishedSnapshotHandoff`).

### 4.2 Agent C (Runtime Qualification & Playwright Profiles)

Playwright profile configuration in [playwright.config.ts](../../frontend/playwright.config.ts) preserves all existing `m1`, `ebm-mvp`, and `all` profiles unchanged and adds an explicit fail-closed ingestion qualification profile:

- `PLAYWRIGHT_E2E_PROFILE=m1` (default): 6 tests in 3 files (`FE04-SHELL`, `S02`–`S08`, `FE03-V29/V30/V36`, `B1-E2E-MLP`) — zero skipped tests, compatible with strict `scripts/run_frontend_compose_e2e.py`.
- `PLAYWRIGHT_E2E_PROFILE=ebm-mvp`: 1 test (`B1-E2E-EBM`, fail-closed on missing `PORTAL_EBM_ENDPOINT_ID`).
- `PLAYWRIGHT_E2E_PROFILE=all`: 7 tests (existing M1 + EBM Portal contract preserved).
- `PLAYWRIGHT_E2E_PROFILE=ingestion-mvp`: 1 test ([data-ingestion-qualification.spec.ts](../../frontend/e2e/data-ingestion-qualification.spec.ts), `B2-E2E-INGESTION`), failing closed when `INGESTION_TENANT`, `INGESTION_USER`, `INGESTION_PASSWORD`, or `INGESTION_SOURCES` (e.g. `c2-fdc:v1,c2-wafer:v1` matching C2 fixtures in [ebm_public_api.py](../../scripts/fixtures/ebm_public_api.py)) is absent.

Live Databricks governed Catalog discovery qualification (`ML_CATALOG_ENABLED=true` with external discovery connection and policy files) is reported separately from local synthetic file-adapter ingestion qualification.
