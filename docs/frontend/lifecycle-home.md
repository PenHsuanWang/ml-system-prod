# Frontend Lifecycle Home Experience (UX-PR03)

This document specifies the implemented **UX-PR03 — Lifecycle Home Experience** (`/` and `/studio`) built on top of [Design System 2.0](design-system-v2.md) (PR #69), the [Application Shell & Login Experience](application-shell-and-login.md) (PR #73), and the [Frontend Route & Capability Architecture](architecture.md) (PR #68 / PR #72).

---

## 1. Purpose and Scope

Lifecycle Home transforms the earlier engineering-oriented overview into a compact, capability-aware Management Studio homepage that helps authenticated users immediately understand:

- What Management Studio enables for their current capabilities.
- How the governed eight-stage ML lifecycle works and where role and Operator CLI handoffs occur.
- Which authorized next task they can navigate to immediately.
- Which bounded datasets, owner-visible training jobs, and assigned prediction endpoints are currently returned for their session.
- How to continue observing an existing training job or inspect an unverified URL navigation reference without losing backend authority.

Lifecycle Home is strictly presentational over existing backend APIs, capability discovery, route contracts, and session-isolated TanStack Query caches. It introduces **no new backend APIs**, **no global activity/KPI aggregation**, **no new dependencies**, and **no mutations**.

---

## 2. Relationship to Design System 2.0 and UX-PR02 Shell

- Consumes Design System 2.0 light-theme tokens (`--ml-*`) and shared primitives (`ResourceTable`, `StatusIndicator`, `Button`, `LoadingState`, `EmptyState`, `ErrorState`, `ForbiddenState`, `UnavailableState`) from [shared/ui](../../frontend/src/shared/ui/index.ts).
- Renders inside the UX-PR02 `AppShell` without duplicating the Global Header, Workspace Switcher, Account Menu, or Sidebar (`Home` remains the sidebar label).
- Preserves the UX-PR02 capability-aware default post-login landing policy (`defaultWorkspace.ts`), session-action fencing, and shell-mounted admission/recovery banners rendered above homepage content.

---

## 3. Compact Layout Architecture

Implemented inside [frontend/src/features/overview/](../../frontend/src/features/overview/):

```text
LifecycleOverviewPage.tsx (.ml-lifecycle-home)
├── Compact Workspace Welcome (.ml-home-welcome: "Welcome to Studio")
├── Conditional Unverified Navigation Context (.ml-home-context-banner, omitted when inactive)
├── Single Collapsible ML Lifecycle Guide (LifecycleGuide.tsx)
├── Capability-Aware Quick Actions (OverviewQuickActions.tsx + overviewActions.ts)
├── Bounded Recent Activity & Resources (OverviewActivity.tsx)
│   ├── Segmented view filter (All | Training jobs | Datasets | Assigned endpoints)
│   ├── Training jobs bounded preview (limit=10)
│   ├── Datasets bounded preview (limit=10)
│   └── Assigned endpoints bounded preview (limit=10, when Prediction discovery is authorized/degraded)
└── Selected Training Job Observation (TrainingJobPollingPanel, when a job is selected)
```

Redundant permanent engineering cards (`Authorized Workspace Entry Points`, permanent empty `Navigation Context`, and inline M1 Verification Harness cards) were removed from the homepage; M1 Integration Spike remains accessible through Platform Operations (`/spike`).

---

## 4. Lifecycle Guide Semantics

Implemented in [LifecycleGuide.tsx](../../frontend/src/features/overview/LifecycleGuide.tsx):

- **Educational reference only:** Explicitly labeled **`Workflow reference — not live completion status.`**
- **Never a progress tracker:** Displays zero completion checkmarks, zero global current-stage indicators, zero completion percentages, zero synthetic project objects, and zero inferred cross-resource lineage.
- **Single collapsible disclosure:** Expanded by default (`useState(true)`, local presentation state only) with keyboard-operable `aria-expanded` / `aria-controls` toggle (`lifecycle-guide-toggle`). Collapsing meaningfully reduces vertical space (`~151px` → `~46px` at desktop viewports) without affecting active resource queries or job observation.

---

## 5. Eight Governed Workflow Stages

The guide presents the exact governed lifecycle sequence:

1. **Discover** — Discover permitted data assets or approved sources (`Data Engineer / Scientist`).
2. **Ingest** — Extract approved data into a published Raw Snapshot (`Data Engineer`).
3. **Prepare** — Build and inspect an immutable Dataset Version (`Data Engineer / Scientist`).
4. **Train** — Execute an approved training recipe against a verified Dataset Version (`Data Scientist`).
5. **Review** — Inspect evaluation evidence and record the authorized approval (`Model Reviewer`).
6. **Publish** — Authorized operator publishes the technical contract through the CLI (`Authorized Operator` · **`Operator CLI required`**).
7. **Deploy** — Verify approved evidence and request a deployment generation (`Deployment Operator`).
8. **Predict** — Discover an assigned endpoint and execute authorized inference (`Model Service Consumer`).

Stages render subtle navigation links only when `evaluateRouteAccess()` returns `"allow"` for an existing implemented destination.

---

## 6. Role and Operator CLI Handoffs

- Stage role labels describe platform workflow responsibilities, never inferred account roles or job titles.
- The **Publish** stage explicitly renders **`Operator CLI required`**, has **no clickable route or fake Publish button**, never fabricates API endpoints or CLI commands with synthetic credentials/bindings, and never implies that model approval automatically publishes a contract or deploys a model.

---

## 7. Quick Action Selection Policy

Implemented as a pure deterministic helper (`selectOverviewQuickActions`) in [overviewActions.ts](../../frontend/src/features/overview/overviewActions.ts) and rendered by [OverviewQuickActions.tsx](../../frontend/src/features/overview/OverviewQuickActions.tsx):

- Selects **at most four** distinct navigation-only `<AppLink>` actions from four workflow domains:
  1. **Data discovery:** `Explore data` (`studio-catalog`) → fallback `Browse approved sources` (`studio-sources`) → `Browse ingestion jobs` (`studio-ingestion-jobs`).
  2. **Datasets:** `Prepare datasets` (`studio-builders`) → read-only `Browse datasets` (`studio-datasets`) → `Browse build jobs` (`studio-dataset-builds`, only when snapshot access is also present).
  3. **Model development:** `Train a model` (`studio-training-recipes`) → read-only owner-visible `Observe training jobs` (`studio-training-jobs`).
  4. **Governance, delivery, services & operations:** `Review models` (`studio-models`), `Manage deployments` (`studio-deployments`), `Browse services` (`portal-catalog`), and `Platform status` (`operations-status`, included when degraded or fewer than three task actions exist).
- Never forces four cards when fewer legitimate destinations exist, never renders fake or disabled placeholder cards, never labels read-only routes with submission verbs, and never triggers any mutation on click.

---

## 8. Capability and Route-Authority Boundaries

- Every Quick Action resolves its path strictly from `IMPLEMENTED_ROUTES` ([routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts)) and validates eligibility via authoritative `evaluateRouteAccess()` ([routeGuard.ts](../../frontend/src/app/routeGuard.ts)).
- Management API and Prediction Gateway capabilities remain independent: a Management `503`/`invalid` state preserves `Browse services` and `Platform status`; a Prediction Gateway outage preserves all authorized Management actions.
- While both services are still loading capabilities, Quick Actions display a truthful loading state (`quick-actions-loading`) rather than prematurely classifying actions as restricted.

---

## 9. Optional Catalog Entry and Approved Sources Fallback

| Capability / Profile Evidence | Quick Action Presentation | Extra Homepage API Calls |
| --- | --- | ---: |
| `catalog` advertised & `studio-catalog` allowed | `Explore data` → `/studio/catalog` | 0 |
| `catalog` unadvertised, `studio-sources` allowed | `Browse approved sources` → `/studio/sources` with `"Data Catalog is not currently advertised..."` | 0 |
| `management.status === "unsupported"`, `studio-sources` allowed | `Browse approved sources` → `/studio/sources` with optional-profile note | 0 |
| `catalog` denied (`403`) or unadvertised, `studio-sources` allowed | Offers Approved Sources without claiming `"Catalog is disabled"` | 0 |
| `catalog` unavailable due to Management service failure | Truthful unavailable notice; independently authorized Services/Operations actions retained | 0 |
| Capabilities still loading | `Checking authorized workspace actions...` | 0 |
| Neither Catalog nor Approved Sources authorized | No enabled exploration action | 0 |

Homepage rendering **never** executes automatic `GET /mgmt/api/v1/catalog/connections` prefetching; direct optional-profile verification remains owned by `CatalogExplorerPage` (`/studio/catalog`).

---

## 10. Existing Resource Preview API Inventory

| Preview Category | Client Method | Bound | Authorization Gate |
| --- | --- | --- | --- |
| Training jobs | `managementClient.listTrainingJobs` | `limit=10, offset=0` | `authenticated` & `management.status` in `{"available", "empty"}` |
| Datasets | `managementClient.listDatasets` | `limit=10, offset=0` | `authenticated` & `hasCapability("management", "dataset-read")` |
| Assigned endpoints | `predictionClient.listEndpoints` | `limit=10` | `authenticated` & `hasCapability("prediction", "prediction-discovery")` |

Zero recursive pagination, zero N+1 fan-out queries, and zero automatic background polling are introduced.

---

## 11. Resource Timestamp and Ordering Semantics

- **Datasets (`DatasetFamily`):** Backend SQL orders by `dataset_id` ascending (not chronological activity). Displays `dataset_id` (validated link to `/studio/datasets/:datasetId/versions`), `version_count`, and `last_published_at` (recorded publication time, Unix seconds → UTC ISO-8601).
- **Training jobs (`JobSummary`):** Displays `job_id`, exact backend `state` (preserving `CANCEL_REQUESTED`, `RETRY_WAIT`, `NEEDS_RECONCILIATION`, etc. without collapsing states or inventing completion percentages), `created_at` (admission/creation time, Unix seconds → UTC ISO-8601), and `Observe` action.
- **Assigned endpoints (`EndpointSummary`):** Represents assigned routes, not recent inference usage. Displays `endpoint_id`, `registered_model@model_version`, `contract_status`, exact backend `readiness` (`unknown` remains `unknown`), validated `Inspect` link, and page `observed_at` UTC timestamp.
- **Timestamp honesty (`formatOverviewUtcTimestamp`):** Preserves valid unusual values including Unix epoch `0` (`1970-01-01T00:00:00.000Z`) and renders `"Unavailable"` for missing, `NaN`, or invalid inputs.

---

## 12. Bounded Pagination and Partial Failure Behavior

- Footers display `Showing N returned item(s)` plus `More pages available` when `next_offset !== null` or `next_cursor !== null`, with links to authoritative full resource pages. Never claims global totals (`"N total"` or `"No resources exist"`).
- Empty pages with continuation (`items.length === 0` and non-null `next_offset`/`next_cursor`) explicitly state `"No ... on this page"` and `"More pages available"`.
- Each preview query is independent: a failure (`403`, `503`, network error) on one resource never suppresses other legitimately authorized previews.

---

## 13. Owner-Visible Training Job Access

`GET /api/v1/training/jobs` remains enabled whenever `management.status === "available" || management.status === "empty"` without requiring the `training` submission capability. Read-only and empty-Management accounts retain owner-visible job observation (`Observe training jobs` and `jobs-list`), with backend authorization remaining authoritative.

---

## 14. Existing Observation Behavior

Selecting a training job (`select-job-*`) synchronizes `?job=<jobId>` via `buildUpdatedJobSelectionUrl` (`replace: true`) and mounts `TrainingJobPollingPanel` (`overview-selected-job-observation`). Collapsing the Lifecycle Guide or switching `Recent activity & resources` category filters (`All`, `Training jobs`, `Datasets`, `Assigned endpoints`) does not remount or reset active observation and never invokes any `/cancel` endpoint.

---

## 15. Unverified Navigation Context

- Reuses `parseUnverifiedOverviewContext()` and `buildUpdatedJobSelectionUrl()` from [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts) (preserving existing exports).
- The `lifecycle-context-card` notice renders **conditionally** only when valid URL refs (`dataset`, `job`, `binding`, `endpoint`), a selected job, or rejected invalid query keys are present.
- Labels all URL references explicitly as `Unverified URL Reference` (`unverified-context-badge`). `Clear Selected Job` removes only `job`, preserves unrelated valid query parameters, ends local observation, and never cancels backend work.

---

## 16. Session and Query-Cache Isolation

- Preserves `buildProtectedQueryKeyFromPrincipal(deployment_profile, session.epoch, principal, service, resource, [10])` and bounded `executeReadWithRetry` with `AbortSignal`.
- Suppresses stale cached rows immediately on `403`, capability revocation, invalid capability responses, logout, or session-epoch transitions (`canDisplayDatasets`, `canDisplayJobs`, `canDisplayEndpoints`).

---

## 17. Accessibility Requirements

- Preserves WCAG 2.2 AA contrast, semantic heading hierarchy (`h1` Welcome → `h2` ML Lifecycle / Quick actions / Recent activity & resources → `h3` category cards), visible keyboard focus, non-color-only `StatusIndicator` symbols, and logical reading order.
- Lifecycle Guide uses native `<button aria-expanded aria-controls>` disclosure semantics; Activity category filter uses native `<button aria-pressed>` controls inside `role="group"` without half-implemented ARIA tablist traps.

---

## 18. Browser Regression Migration & QA Instructions

- Preserved stable overview selectors: `lifecycle-overview-page`, `datasets-list`, `datasets-restricted`, `datasets-error`, `jobs-list`, `jobs-restricted`, `jobs-error`, `overview-endpoints-list`, `overview-endpoints-error`, `select-job-*`, `lifecycle-context-card` (when context is active), `unverified-context-badge`, `unverified-context-refs`, `clear-selected-job-button`.
- **QA Qualification Distinction:** QA reviewers must verify separately:
  1. Educational Lifecycle Guide (no progress claims, `Operator CLI required` on Publish).
  2. Authorized navigation-only Quick Actions (zero mutations, truthful Optional Catalog fallback).
  3. Bounded `limit=10` resource previews (no global totals, `unknown` readiness preserved, empty-page continuation).
  4. Actual training job observation and URL synchronization.
  5. Live Docker Compose C1/C3 browser qualification against real backend services.
- Historical Release 1 QA candidate evidence and frozen tags remain unmodified.

---

## 19. First-Viewport Acceptance Criteria

Verified in Chromium (`1366×768` and `1440×900`, expanded Sidebar, expanded Lifecycle Guide, 4 eligible Quick Actions, standard defaults, no blocking error/recovery banner):

- `Welcome to Studio` heading visible (`~86.7px`).
- Expanded `ML Lifecycle` guide visible (`~151.3px`; collapsed `~46px`) with unclipped `Operator CLI required` badge.
- Four eligible Quick Actions aligned on **1 row** (`~109.3px`).
- `Recent activity & resources` heading visible without scrolling.
- Active resource previews (`Training jobs` & `Datasets`) and loaded rows visible without scrolling (`0` horizontal overflow).

---

## 20. Runtime Qualification Limitations

- Local host verification uses synthetic mocked-HTTP Chromium fixtures for visual/layout/keyboard qualification and Vitest `<StrictMode>` suites (`lifecycleHomeUX03.test.tsx`, `shellAndComponents.test.tsx`, `shellAndLoginUX02.test.tsx`, `shellAndLoginReviewFixes.test.tsx`).
- Live Docker Compose C1/C3 qualification (`m1`, `ebm-mvp`, `full-lifecycle-mvp`) requires a Docker-enabled host and remains explicitly tracked as **BLOCKED** when Docker is unavailable; local Python `3.10.12` (missing `datetime.UTC` / `PyJWT`) blocks backend Python identity SQL tests and `F07-R1`.

---

## 21. UX-PR04 Handoff — Data Discovery Experience

When implementing **UX-PR04 — Data Discovery Experience**:

1. Preserve the Lifecycle Home `Explore data` (`/studio/catalog`) vs. `Browse approved sources` (`/studio/sources`) decision table in [overviewActions.ts](../../frontend/src/features/overview/overviewActions.ts) — do not add automatic `/catalog/connections` prefetching to Lifecycle Home.
2. Keep authoritative optional-profile detection (`404` / `503` unmounted vs. `403` forbidden) owned strictly inside `CatalogExplorerPage` (`/studio/catalog`).
3. Reuse existing `routeContract.ts` routes, `interpretFilteredOffsetPage`, and `ManagementApiClient` / `resourceValidation.ts` (PR #72) without moving validators back into the client.
