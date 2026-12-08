# Frontend Application Shell & Workspace Architecture (FE-PR04)

This document defines the implemented **FE-PR04 Application Shell** architecture, workspace and route inventory, capability-aware navigation, shared presentation components, session integration, Agent B feature integration handoff, and current limitations. For reusable workflow hooks, domain job observation, protected cache invalidation, configuration schemas, resource pickers, and mutation safety (FE-PR05), see [resource-workflow-foundation.md](resource-workflow-foundation.md). For low-level HTTP transport, proxy routing, OpenAPI generation, and session security contracts, see [integration-contract.md](integration-contract.md). For M1 real-HTTP spike evidence, see [browser-integration-spike.md](browser-integration-spike.md).

> **Qualification Status Note:** FE-PR04 has been merged into `master` via PR #46 (`652327b74339b840d0466e6cf3c108f174800e24`) under owner authorization, but remains **`UNQUALIFIED`** until formal M1/M2 real Compose Nginx browser acceptance (Agent C) and human IA/wireframe sign-off are supported by actual runtime evidence. All visual tokens and routing choices are intentionally reversible and add zero new npm dependencies.

## 1. High-level Architecture & Workspace Boundaries

The frontend is a single workload-independent SPA with three logical workspaces operating under one shared volatile memory-only `SessionManager`, one epoch-isolated TanStack `QueryClient`, and independent Management (`/mgmt`) and Prediction Gateway (`/gateway`) capability discovery:

```mermaid
flowchart TB
  Browser["Browser (Single SPA)"] --> Router["History Router (router.tsx)"]
  Router --> AuthGate{"Authenticated Session?"}
  AuthGate -- "No" --> LoginShell["Unauthenticated Sign-In Shell + Service Discovery"]
  AuthGate -- "Yes (Epoch-keyed QueryClientProvider)" --> Caps["CapabilitiesProvider (independent services and current principal grants)"]
  Caps --> Shell["AppShell (Header, WorkspaceSwitcher, Sidebar, Breadcrumb)"]
  Shell --> Guard{"matchApplicationRoute + evaluateRouteAccess"}
  Guard -- "Allow: Management Studio" --> Studio["Overview, Data Discovery & Ingestion, Dataset Workspace, Training, Registry, Deployments"]
  Studio -- "Verified deployment handoff" --> Portal
  Guard -- "Allow: Model Service Portal" --> Portal["PortalCatalogPage (/portal), PortalEndpointDetailPage (/portal/endpoints/:endpointId) & PortalEndpointPlaygroundPage (/portal/endpoints/:endpointId/playground)"]
  Guard -- "Allow: Platform Operations" --> Ops["PlatformOperationsPage (/operations, /diagnostics) & Spike Harness (/spike)"]
  Guard -- "Planned M3 Route" --> Planned["PlannedFeatureNotice (Never Fake UI)"]
  Guard -- "Forbidden / Unavailable / Invalid / 404" --> States["ForbiddenState / UnavailableState / ErrorState / NotFoundState"]
```

- **Workload independence:** EBM is the first real workload consumer, never the architectural foundation. Shared shell, routing, capability guards, and presentation primitives contain zero EBM- or MLP-specific assumptions.
- **Same-origin proxy boundary preserved:** All browser requests remain same-origin under `/mgmt` (`management`) and `/gateway` (`prediction-gateway`). Unknown `/mgmt/*`, `/gateway/*`, `/api/*`, and missing `/assets/*` paths continue to return `404` at the reverse proxy and never fall back to SPA HTML.

## 2. Implemented vs. Planned Route Inventory

The authoritative route contract lives in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (re-exported for compatibility by [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts)), which strictly separates implemented routes (`IMPLEMENTED_ROUTES`) from reserved M3 feature routes (`PLANNED_FEATURE_ROUTES`).

### 2.1 Implemented Routes

| Route Pattern | Workspace | Route ID | Required Capabilities | Implementation |
| --- | --- | --- | --- | --- |
| `/`, `/studio` | Management Studio | `root`, `studio-overview` | Authenticated session (per-card authorized reads) | [LifecycleOverviewPage.tsx](../../frontend/src/features/overview/LifecycleOverviewPage.tsx) |
| `/studio/catalog` | Management Studio | `studio-catalog` | `management`: `catalog` (`optionalProfile: true`) | [CatalogExplorerPage.tsx](../../frontend/src/features/data-discovery/CatalogExplorerPage.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/sources` | Management Studio | `studio-sources` | `management`: `ingestion-submit` (`optionalProfile: true`) | [ApprovedSourcesPage.tsx](../../frontend/src/features/data-discovery/ApprovedSourcesPage.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/ingestion/jobs` | Management Studio | `studio-ingestion-jobs` | `management`: `snapshot-read` or `ingestion-submit` (`optionalProfile: true`) | [IngestionJobsPage.tsx](../../frontend/src/features/ingestion/IngestionJobsPage.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/ingestion/jobs/:jobId` | Management Studio | `studio-ingestion-job-detail` | `management`: `snapshot-read` or `ingestion-submit` (`:jobId` validated) | [IngestionJobDetail.tsx](../../frontend/src/features/ingestion/IngestionJobDetail.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/snapshots` | Management Studio | `studio-snapshots` | `management`: `snapshot-read` (`optionalProfile: true`) | [RawSnapshotsPage.tsx](../../frontend/src/features/snapshots/RawSnapshotsPage.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/snapshots/:snapshotId` | Management Studio | `studio-snapshot-detail` | `management`: `snapshot-read` (`:snapshotId` validated) | [RawSnapshotDetail.tsx](../../frontend/src/features/snapshots/RawSnapshotDetail.tsx) ([data-discovery-ingestion.md](data-discovery-ingestion.md)) |
| `/studio/datasets`, `/studio/datasets/:datasetId/versions`, `/studio/datasets/:datasetId/versions/:datasetVersion` | Management Studio | Dataset family, versions, version | `management`: `dataset-read` | [Dataset Workspace](dataset-workspace.md) |
| `/studio/builders`, `/studio/builders/:builderId/versions/:builderVersion` | Management Studio | Builder list and version | `management`: `dataset-build`; submission also needs `snapshot-read` | [Dataset Workspace](dataset-workspace.md) |
| `/studio/dataset-builds`, `/studio/dataset-builds/:buildJobId` | Management Studio | Build Jobs and detail | Authenticated owner or same-tenant operator per API | [Dataset Workspace](dataset-workspace.md) |
| `/studio/training/recipes`, `/studio/training/recipes/:recipeId/versions/:recipeVersion` | Management Studio | Recipe list and version | `management`: `training` | [Training & Experiment Studio](training-experiment-studio.md) |
| `/studio/training/jobs`, `/studio/training/jobs/:trainingJobId` | Management Studio | Training Jobs and detail | Authenticated owner or same-tenant operator per API | [Training & Experiment Studio](training-experiment-studio.md) |
| `/studio/models`, `/studio/models/:bindingId` | Management Studio | `studio-models`, `studio-model-binding` | `management`: `model-registry` (`ml:model:read`; approval additionally checks `ml:model:approve`) | [Model Registry & Governance](model-registry-governance.md) |
| `/studio/deployments`, `/studio/deployments/:deploymentId` | Management Studio | `studio-deployments`, `studio-deployment` | Management `deployment-read` or `deployment-submit` | [Deployment & Requalification](deployment-requalification.md) |
| `/studio/deployments/endpoints`, `/studio/deployments/endpoints/:endpointId` | Management Studio | `studio-deployment-endpoints`, `studio-deployment-endpoint` | Management `deployment-read` or `deployment-submit` | [Deployment & Requalification](deployment-requalification.md) |
| `/studio/deployments/new` | Management Studio | `studio-deployment-new` | Management `deployment-submit`; review also requires `model-registry` | [Deployment & Requalification](deployment-requalification.md) |
| `/portal` | Model Service Portal | `portal-catalog` | `prediction`: `prediction-discovery` | [PortalPages.tsx](../../frontend/src/features/portal/PortalPages.tsx) |
| `/portal/endpoints/:endpointId` | Model Service Portal | `portal-endpoint-detail` | `prediction`: `prediction-discovery` (`:endpointId` validated by `assertValidEndpointId`) | [PortalPages.tsx](../../frontend/src/features/portal/PortalPages.tsx) ([model-service-portal.md](model-service-portal.md)) |
| `/portal/endpoints/:endpointId/playground` | Model Service Portal | `portal-endpoint-playground` | `prediction`: `prediction-discovery` and `prediction` (`:endpointId` validated by `assertValidEndpointId`) | [PortalPages.tsx](../../frontend/src/features/portal/PortalPages.tsx) ([model-service-portal.md](model-service-portal.md)) |
| `/operations`, `/diagnostics` | Platform Operations | `operations-status`, `diagnostics` | Authenticated session | [PlatformOperationsPage.tsx](../../frontend/src/features/operations/PlatformOperationsPage.tsx) |
| `/spike` | Platform Operations | `spike` | Authenticated session | Preserved FE-PR03 [IntegrationSpikeWorkspace.tsx](../../frontend/src/features/integration-spike/IntegrationSpikeWorkspace.tsx) |

### 2.2 Reserved Planned Feature Routes (Agent B — Not Mounted as Functional Pages)

Direct navigation to any reserved path renders `PlannedFeatureNotice` (never fake UI):

- **Platform Operations (FE-PR12–FE-PR13):** `/operations/audit`, `/operations/identity`.
- **Not supported as standalone API:** No standalone `/studio/experiments` page is registered; per-job metrics belong under Training Job Detail (`GET /api/v1/training/jobs/{job_id}/metrics`), and full experiment comparison belongs to external MLflow.

## 3. Capability-Aware Navigation & Route Guards

Implemented in [CapabilitiesContext.tsx](../../frontend/src/app/CapabilitiesContext.tsx) and [routeGuard.ts](../../frontend/src/app/routeGuard.ts):

- Management (`GET /mgmt/api/v1/platform/capabilities`) and Prediction Gateway (`GET /gateway/api/v1/platform/capabilities`) are queried independently under the single active session epoch.
- Known capability advertisements are intersected with the current principal’s grants. A principal refresh can withhold an action while the corresponding service advertisement is still cached. The Management API and Prediction Gateway continue to authorize their own operations.
- All 8 capability states (`idle`, `loading`, `available`, `empty`, `forbidden`, `unavailable`, `unsupported`, `invalid`) are preserved without collapsing `unavailable` into `empty` or `forbidden`.
- Workspace switcher availability honors `evaluateWorkspaceAvailability()`: inaccessible workspaces (`accessible: false`, e.g., Portal for Management-only accounts or an unavailable/forbidden service) render as non-navigable `aria-disabled="true"` status indicators while direct URL navigation remains guarded by `evaluateRouteAccess`.
- Prediction-only users (`ml.predict`) with `management.status === "empty"` remain able to navigate directly to `/portal` and `/portal/endpoints/:endpointId`; on Management Studio Overview, dataset reads are gated by the `dataset-read` capability while owner-based Training Job reads remain available without requiring `training` submission capability.
- When authorization is denied (`403`) or a required capability is lost after a prior successful read, Overview and Portal Catalog suppress previously cached protected rows instead of rendering stale data or collapsing `403` into an empty list.
- Management-only users without `prediction-discovery` are blocked from `/portal` by `ForbiddenState` (`role="alert"`) while keeping their session active.
- Navigation uses advertised capabilities for dataset reads and build submission. Build job reads defer to the backend’s owner and same-tenant operator rules. The existing Identity grant distinguishes missing optional Dataset Build configuration from insufficient access. Backend authorization remains authoritative.

## 4. Shared Presentation Components & Design Tokens

Desktop-first bright light-theme Design System 2.0 tokens and shared presentation styles live in [tokens.css](../../frontend/src/shared/styles/tokens.css) and [shell.css](../../frontend/src/shared/styles/shell.css) (zero external CSS/UI framework dependencies; authoritative standard in [design-system-v2.md](design-system-v2.md)). For the UX-PR02 Application Shell, Account Menu, collapsible workflow-oriented Sidebar, redesigned Login experience, and capability-aware default post-login workspace selection, see [application-shell-and-login.md](application-shell-and-login.md). For the UX-PR03 Lifecycle Home (`/` and `/studio`), collapsible ML Lifecycle Guide, capability-aware Quick Actions, Optional Catalog entry fallback, and bounded `Recent activity & resources` previews, see [lifecycle-home.md](lifecycle-home.md). Public primitives are exported from [shared/ui/index.ts](../../frontend/src/shared/ui/index.ts):

- **Shell & Navigation:** `AppShell`, `Breadcrumb`, `PageHeader`.
- **Interactive & Form:** `Button`, `FieldPrimitive`, `ConfirmDialog` (ARIA `role="dialog" aria-modal="true"`, Tab/Shift+Tab modal focus containment, Escape handling decoupled from `busy`/callback updates so focus never resets mid-open, focus restoration on close).
- **Data & Detail:** `ResourceTable` (accessible `<caption>` + `scope="col"`, pagination-contract agnostic footer slot preserved even when a paginated page returns zero rows), `ResourceDetailLayout`.
- **Status & States:** `StatusIndicator` (symbol + explicit text label; never color alone, never reinterprets backend state semantics), `LoadingState`, `EmptyState`, `ErrorState`, `ForbiddenState`, `UnavailableState`, `NotFoundState`, `PlannedFeatureNotice`, `DiagnosticReference` (sanitized `X-Request-ID` copy without tokens or payloads).

## 5. Session Integration & Security Guarantees Preserved

- Single volatile memory-only [SessionManager](../../frontend/src/shared/auth/sessionManager.ts) (`#accessToken`, zero `localStorage`/`sessionStorage`/cookie persistence) wired via [sessionRuntime.ts](../../frontend/src/app/sessionRuntime.ts).
- Epoch-keyed `<QueryClientProvider key={queryState.epoch}>` tears down all workspace queries and state on logout, 401 invalidation, or account switch.
- Workspace switching preserves the active session epoch without re-authenticating or leaking cross-tenant data.
- [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) derives ReturnTo path eligibility and post-logout static routes directly from `IMPLEMENTED_ROUTES` (`allowReturnTo: true`) in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) without maintaining a duplicate route allowlist, while retaining independent URL safety, configured service-prefix rejection, and non-sensitive query validation (`deployment`, `generation`, `section`, `tab`, `endpoint`, `job`, `dataset`, `binding`, `source`, `version`, `snapshot`, `connection`). Every successful login enforces `resolvePostLoginDestination()` unconditionally, replacing rejected or unsafe active URLs/query strings with `/` while preserving validated deep links; explicit logout strips resource-scoped query parameters and parameterized resource IDs.
- Pure internal URL parsing (`parseInternalLocation`) lives in [internalLocation.ts](../../frontend/src/shared/navigation/internalLocation.ts) and is shared directly by [router.tsx](../../frontend/src/app/router.tsx) (React context, History API, `AppLink`) and [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts) without a reverse dependency on `app/`. Together with [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts), it validates and canonicalizes internal navigation consistently against browser URL normalization, rejecting dot-segment traversal, double separators, encoded path separators, literal `:param` placeholders, and `/mgmt`, `/gateway`, `/api`, or `/assets` prefixes while keeping browser History synchronized with validated router state.
- Overview URL parameters (`dataset`, `job`, `binding`, `endpoint`) are validated against backend resource identifier contracts, labeled explicitly as unverified navigation intent (never confirmed lineage), and synchronized when selecting or clearing a training job.

## 6. Agent B Integration Handoff Contract

Agent B integrates Release 1 business features (`FE-PR06`–`FE-PR13`) against the actual implemented FE-PR04 interfaces below (without rewriting `AppShell`, `SessionManager`, or `router.tsx`):

| Integration Area | Implemented FE-PR04 Interface | Agent B Procedure |
| --- | --- | --- |
| Route registration | `IMPLEMENTED_ROUTES` & `PLANNED_FEATURE_ROUTES` in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (re-exported by [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts)) | Move target route entry from `PLANNED_FEATURE_ROUTES` to `IMPLEMENTED_ROUTES` with explicit `allowReturnTo: true \| false` (automatically consumed by `returnTo.ts`), register an ID validator in `ROUTE_PARAM_VALIDATORS` if parameterized, and add the case in `App.tsx` route switch. |
| Navigation & guards | `evaluateRouteAccess` & `canNavigateSidebarRoute` in [routeGuard.ts](../../frontend/src/app/routeGuard.ts) | Declare `requiredCapabilities` using actual backend capability IDs (e.g. `dataset-read`, `training`, `model-registry`, `deployment-read`, `prediction-discovery`). Set `optionalProfile: true` for optional backend modules (`catalog`, `dataset-build`, `source-management`, `ingestion-submit`). |
| Capabilities access | `useCapabilities()` in [CapabilitiesContext.tsx](../../frontend/src/app/CapabilitiesContext.tsx) | Read `management`, `prediction`, `hasCapability(service, id)`, and `predictionCapabilityGate`. |
| Routing & links | `AppLink`, `useLocation`, `useNavigate` in [router.tsx](../../frontend/src/app/router.tsx) | Use `<AppLink to="...">` for SPA transitions; never construct `/mgmt` or `/gateway` navigation links via router. |
| Page & detail layout | `PageHeader`, `ResourceTable`, `ResourceDetailLayout`, `StatusIndicator` in [shared/ui/index.ts](../../frontend/src/shared/ui/index.ts) | Compose feature pages inside `AppShell` without duplicating layout CSS; pass existing `pagination.ts` adapters into `ResourceTable` footer. |
| Error & state presentation | `LoadingState`, `EmptyState`, `ErrorState`, `ForbiddenState`, `UnavailableState`, `DiagnosticReference` | Pass normalized `ApiFailure` from [apiFailure.ts](../../frontend/src/shared/errors/apiFailure.ts). |
| API clients & retry | `ManagementApiClient`, `PredictionApiClient`, `executeReadWithRetry` | Use the single `ManagementApiClient` facade ([client.ts](../../frontend/src/api/management/client.ts)) for authenticated Management operations and DTO imports (pure multi-caller post-response validators live in [resourceValidation.ts](../../frontend/src/api/management/resourceValidation.ts)); never auto-retry non-idempotent mutations or `predict`. |
| Feature ownership | `frontend/src/features/<domain>/` | Keep domain forms, domain widgets, and feature tests isolated inside `features/<domain>/`; coordinate edits to `App.tsx`, `routeRegistry.ts`, `package*.json`, and `FILE-MANIFEST.json`. |
| Regression coverage | `frontend/tests/` & `frontend/e2e/` | Preserve all M1 spike (`integration-spike.spec.ts`) and FE-PR04 shell (`application-shell.spec.ts`, `routeRegistryAndGuard.test.ts`, `shellAndComponents.test.tsx`) tests. |

### Minimal Real Consumer Example (`PortalCatalogPage`)

See [PortalPages.tsx](../../frontend/src/features/portal/PortalPages.tsx) for a live consumer pattern:
1. Registered in `IMPLEMENTED_ROUTES` with explicit `allowReturnTo: true | false`, `requiredCapabilities: [{ service: "prediction", anyOf: ["prediction-discovery"] }]`, and (for any new `:param` segment) a validator in `ROUTE_PARAM_VALIDATORS`.
2. When `allowReturnTo: true`, [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) automatically derives ReturnTo path eligibility and static `ALLOWED_UI_ROUTES` membership from [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (never auto-authorizing planned routes), verified by `frontend/tests/routeRegistryAndGuard.test.ts` and `frontend/tests/navigationBoundaries.test.ts`.
3. Uses `buildProtectedQueryKeyFromPrincipal(...)`, `executeReadWithRetry(...)`, and `interpretGatewayCursorPage(...)` from FE-PR02.
4. Renders `PageHeader`, `LoadingState`, `ErrorState`, `ResourceTable`, `StatusIndicator`, `FieldPrimitive`, and `AppLink` from `shared/ui` and `app/router`.

## 7. Known Limitations & Deferred FE-PR05 Scope

- **Unqualified pre-gate status:** PR #46 (FE-PR04), PR #47 (C2 EBM Public API Acceptance), PR #48 (FE-PR06 Model Service Portal), PR #49 (FE-PR05 Resource Workflow Foundation), and PR #51 (FE-PR07 Data Discovery & Ingestion) are merged into `master`, but formal M1/M2/M3 real Compose Nginx browser acceptance (Agent C) and human IA/wireframe sign-off remain required before declaring runtime qualification.
- **Implemented in FE-PR05 (PR #49):** Generalized domain-parameterized bounded job observation, targeted session-fenced cache invalidation, schema-driven configuration validation and editor (Dataset Builder + MLP/EBM Training Recipes), controlled `ResourcePicker`, domain-preserving immutable `ResourceRef` + context handoff, operation-aware mutation safety + synchronous double-submit mutex, and sanitized diagnostics / `RoleHandoffCard` — see [resource-workflow-foundation.md](resource-workflow-foundation.md).
- **Implemented in FE-PR06 (PR #48):** Complete Model Service Portal, Technical Contract Inspector, Integration Guide, and Dedicated Prediction Playground (`/portal/endpoints/:endpointId/playground`) — see [model-service-portal.md](model-service-portal.md).
- **Implemented in FE-PR07 (PR #51):** Governed Data Catalog, Approved Sources, Durable Ingestion Jobs, and Published Raw Snapshots (`/studio/catalog`, `/studio/sources`, `/studio/ingestion/jobs`, `/studio/snapshots`) — see [data-discovery-ingestion.md](data-discovery-ingestion.md).
- **Implemented in FE-PR09:** [Training & Experiment Studio](training-experiment-studio.md) with explicit admission and persisted experiment evidence.
- **Implemented in FE-PR11:** [Deployment & Requalification](deployment-requalification.md) provides fixed-generation discovery, explicit reviewed rollout and rollback, SQL and Gateway assignment verification, and non-mutating Prediction Portal handoff.
- **Implemented in FE-PR10:** [Model Registry & Governance](model-registry-governance.md) with immutable binding discovery, contract/lineage/evaluation inspection, explicit non-idempotent approval & recovery, and immutable Deployment Workspace handoff.
- **Implemented in FE-PR08:** [Dataset Workspace](dataset-workspace.md) with explicit build admission and immutable training handoff.
- **Deferred to M3 (Agent B):** Deployment workflows (FE-PR11), Audit & Identity Admin (FE-PR12/13).


### Integrated frontend acceptance (A4)

The [mounted MVP regression](../../frontend/tests/mvpWorkflowIntegration.test.tsx) exercises one synthetic identity chain from published snapshots through dataset build, training, model approval, deployment, and explicit Portal prediction. It checks fresh readback across workspace boundaries, current permissions, and request counts at each explicit confirmation.

Agent C can use the [public HTTP lifecycle runner](../ebm-public-api-acceptance.md) for separate C2 evidence, then drive the same chain through the browser against disposable services for C3. Keep the exact snapshot manifests, dataset version and digest, training job and binding, evaluation and approval, deployment generation, and prediction provenance in the acceptance record. C4 qualifies those contracts on the enrolled enterprise Kubernetes deployment. The controlled development bundle and mounted responses are frontend engineering evidence.
