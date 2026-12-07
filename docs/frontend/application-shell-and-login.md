# Frontend Application Shell & Login Experience (UX-PR02)

This document specifies the implemented **UX-PR02 Application Shell & Login Experience** built on top of [Design System 2.0](design-system-v2.md) (PR #69) and the consolidated route boundary architecture (PR #68 / `AH-PR02`).

For visual tokens, typography, and shared primitives, see [design-system-v2.md](design-system-v2.md). For workspace route contracts and capability guards, see [architecture.md](architecture.md). For transport, same-origin proxy boundaries, and volatile session guarantees, see [integration-contract.md](integration-contract.md).

---

## 1. Application Shell Structure

Implemented in [AppShell.tsx](../../frontend/src/shared/ui/AppShell.tsx) and styled in [shell.css](../../frontend/src/shared/styles/shell.css):

```text
Application Shell (.ml-shell)
├── Skip-to-main link (.ml-skip-link -> #main-content)
├── Sticky Global Header (.ml-header, min-height 60px)
│   ├── Sidebar collapse/expand toggle (sidebar-toggle-button)
│   ├── Platform brand link (Enterprise ML Platform -> /studio)
│   ├── Workspace Switcher (Studio, Services, Operations)
│   └── Account & Session Menu (AccountMenu.tsx)
└── Application Body (.ml-body)
    ├── Collapsible Independently Scrolling Sidebar (.ml-sidebar, 236px / 60px)
    └── Main Content Region (#main-content, tabIndex=-1)
        ├── Breadcrumb (Breadcrumb.tsx)
        ├── Dismissible restored-route notice (when applicable)
        ├── Session action error banner (when applicable)
        ├── Shell-mounted admission/recovery banners
        └── Active feature page
```

- **Sticky header, dynamic height tracking, and scrolling model:** The global header is sticky (`position: sticky; top: 0`) and measured via `ResizeObserver` into `--ml-header-actual-height` so a wrapped multi-row header never overlaps the sticky sidebar or Account Menu popover. Both expanded and collapsed sidebars scroll independently (`position: sticky`, `top: var(--ml-header-actual-height, var(--ml-header-height))`, `height: calc(100vh - var(--ml-header-actual-height, var(--ml-header-height)))`, `.ml-sidebar-scroll { overflow-y: auto; overflow-x: hidden }`), while collapsed icon tooltips render via a fixed floating tooltip outside the scroll container so tooltips are never clipped by vertical scrolling. Main content uses standard document scrolling (preserving native browser focus navigation, modal dialogs, and bounded horizontal table scrolling).
- **Non-remounting main content:** Collapsing the sidebar, toggling the Account Menu, or dismissing the restored-route banner updates shell-local UI state only and never remounts authenticated feature subtrees or clears shell-mounted recovery/admission controllers (`useDatasetBuildAdmission`, `useTrainingAdmission`, `useModelApprovalMutation`, `useDeploymentMutation`).
- **Restored-route notice lifecycle:** Scoped locally by `(session.epoch, restoredRouteEventId, restoredRoute)` against `activeFullPath` without mutating `AuthNavigationController` or `ReturnTo` state. The notice appears on genuine deep-link restoration, supports explicit dismissal, ends immediately when the user leaves the restored destination, does not reappear if the user returns during the same acknowledged restoration event, clears across session transitions, and reappears for genuinely new restoration events.

---

## 2. Workspace Switcher Behavior

- **Concise header labels** (presentation mapping in [shellNavigation.ts](../../frontend/src/shared/ui/shellNavigation.ts)):
  - `studio` → **Studio** (`/studio`)
  - `portal` → **Services** (`/portal`)
  - `operations` → **Operations** (`/operations`)
- **Authoritative IDs & routes preserved:** Workspace identifiers (`studio`, `portal`, `operations`), `data-testid="workspace-tab-*"` selectors, and full names in page headings/breadcrumbs remain unchanged.
- **Availability & service independence:** Driven strictly by `evaluateWorkspaceAvailability()` ([routeGuard.ts](../../frontend/src/app/routeGuard.ts)). Management and Prediction Gateway remain independent: a Management outage never disables an authorized Services workspace, and a Prediction Gateway outage never disables authorized Studio navigation.
- **Truthful states:** Authorized workspaces render clean tabs without large status badges; restricted, unavailable, invalid, or empty inaccessible workspaces render non-navigable `<span aria-disabled="true">` indicators with compact status badges. Operations remains accessible to any authenticated user for status and diagnostics.

---

## 3. Account & Session Menu Interaction

Implemented in [AccountMenu.tsx](../../frontend/src/shared/ui/AccountMenu.tsx):

- **Header trigger (`account-menu-trigger`):** Displays derived username initials, visible username (`principal-username`), and tenant ID (`principal-tenant`) without inferring personal identity, job titles, or admin roles.
- **Popover disclosure (`account-menu-popover`):** Contains username, tenant ID (with safe line wrapping for long identifiers), concise authenticated status badge, a secondary `<details>` disclosure for technical session diagnostics (`session-status` with epoch), **Refresh Session** (`refresh-session-button`), **Diagnostics** (`/diagnostics`), and **Sign Out** (`sign-out-button`). Bounded to viewport height (`max-height: calc(100vh - var(--ml-header-actual-height, var(--ml-header-height)) - 16px); overflow-y: auto`) so Refresh and Sign Out remain reachable on short viewports even with expanded diagnostics and session errors.
- **Existing callbacks, Retry vs. Dismiss, and session-action fencing:** Reuses `onRefreshSession` and `onSignOut` from `App.tsx`, fenced synchronously by an operation-identity and epoch-scoped ref (`sessionActionRef`) so rapid repeated clicks cannot issue duplicate refreshes, unauthenticated sessions cannot invoke refresh, explicit logout supersedes in-flight refreshes, and late settlement of a prior session's refresh cannot clear a newer session's busy state or surface stale errors. Shell-level refresh failures (`shell-session-error`) remain discoverable outside the Account Menu and expose distinct **Retry** (invokes `onRefreshSession` when authenticated and retryable; omitted when non-retryable or unauthenticated) and **Dismiss** (clears presentation error only with zero session requests) controls.
- **Accessibility:** Uses consistent disclosure semantics (`aria-expanded`, `aria-controls`, controlled `role="region"`, and no mismatched `aria-haspopup`), natural Tab order, Escape dismissal restoring focus to the trigger while yielding to active modal dialogs (`[role="dialog"][aria-modal="true"]`), outside pointer dismissal, and automatic closure on full-path route, session-epoch, or session-status transitions.

---

## 4. Sidebar Display Groups and Ordering

Presentation metadata lives in [shellNavigation.ts](../../frontend/src/shared/ui/shellNavigation.ts), keyed strictly by authoritative `ImplementedRouteId` from [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (zero duplicated paths, capabilities, or validators):

- **Studio:**
  - `Workspace`: Home (`/studio`)
  - `Data`: Data Catalog, Data Sources, Ingestion Jobs, Raw Snapshots
  - `Datasets`: **Dataset Builders → Build Jobs → Datasets** (operational workflow sequence)
  - `Model Development`: Training Recipes, Training Jobs
  - `Model Delivery`: Model Registry, Deployments
- **Services:** `Services`: Service Catalog (`/portal`)
- **Operations:** `Operations`: Platform Status (`/operations`), Diagnostics (`/diagnostics`); subdued secondary `Verification` group: Integration Spike (M1) (`/spike`).
- **Authoritative capability-state classification:** Sidebar items are evaluated directly via `evaluateRouteAccess()` ([routeGuard.ts](../../frontend/src/app/routeGuard.ts)). Only `"allow"` entries render as enabled `<AppLink>` controls; all non-allow items remain non-navigable (`aria-disabled="true"`) inside a neutral disclosure (`Checking access (N)` when all entries are loading; `Unavailable navigation (N)` otherwise) preserving accurate per-item status badges and reasons:
  - `loading` → **Checking access**
  - `forbidden` → **Restricted** (preserving distinct reasons for missing capability vs. HTTP `403` capability discovery denial)
  - `unavailable` → **Unavailable** (never mislabeled as account restriction during a Management API outage; preserves optional-profile deployment explanations and defers optional Data Catalog accounts with `hasCapabilityGrant("catalog", ...)` without claiming Catalog is disabled)
  - `invalid` → **Invalid capability response** (fail-closed)
- **Collapsed discoverability & scheduled routes:** When the sidebar is collapsed, non-enabled items remain discoverable via a compact focusable status trigger (`sidebar-collapsed-unavailable-trigger`) exposing status/reason tooltips and expanding the disclosure on activation. Planned M3 route notices remain in a compact secondary disclosure (`Scheduled routes (N)`).

---

## 5. Expanded and Collapsed Navigation Behavior

- Controlled by local presentation state (`sidebarCollapsed`, zero browser storage).
- Expanded width: `236px`; collapsed width: `60px`.
- Every navigation item renders a restrained native inline SVG line icon ([NavIcons.tsx](../../frontend/src/shared/ui/NavIcons.tsx), `aria-hidden="true"`).
- In collapsed mode, icon-only links carry `aria-label`, `title`, and a fixed high-contrast floating tooltip (`sidebar-floating-tooltip`) revealed on both pointer hover and keyboard focus so vertical scrolling in `.ml-sidebar-scroll` never clips tooltips or blocks lower navigation items on short viewports.
- Below `820px`, the sidebar degrades cleanly to a stacked layout without horizontal overflow. Responsive layout behavior is verified in Chromium across `1280×720` (expanded & collapsed), `1366×768`, `1440×900`, `1920×1080`, `2560×1440`, short-viewport collapsed scrolling (`1280×500`), wrapped headers (`840×720`), bounded scrollable Account Menu (`1280×480`), and reduced CSS viewport equivalents (`960×540`, `640×360`).

---

## 6. Active Route-Family Mapping & Breadcrumbs

Implemented in `resolveActiveSidebarMatch()` and `buildShellBreadcrumbs()` in [shellNavigation.ts](../../frontend/src/shared/ui/shellNavigation.ts):

- **Authoritative match only:** Active sidebar state is derived strictly from `matchApplicationRoute()` — never broad pathname prefix matching. At most one sidebar link is active; unknown and planned routes highlight none.
- **Exact vs. parent family semantics:** Exact page matches set `aria-current="page"`; detail child routes (e.g., `/studio/datasets/:datasetId/versions/:datasetVersion`, `/studio/training/jobs/:trainingJobId`, `/studio/deployments/new`, `/portal/endpoints/:endpointId/playground`) highlight their single parent resource family with `aria-current="location"` and `data-active="true"`.
- **Breadcrumbs:** Preserves `buildBreadcrumbs()` as the authoritative foundation and adds contract-derived ancestor links for detail routes while preserving full immutable identifiers.

---

## 7. Login Page Layout and States

Implemented in [LoginView.tsx](../../frontend/src/shared/ui/LoginView.tsx):

- **Bright two-region desktop layout:** Left brand panel (~42%, subtle `#FFFFFF` → `#EFF6FF` gradient, inline lifecycle SVG, zero dark backgrounds or external assets) and right focused sign-in card (`max-width: 420px`). Stacks cleanly below `900px`.
- **Preserved authentication contract:** Retains `tenant-input`, `username-input`, `password-input`, `sign-in-button`, password clearing on submit, `requireDiscoveredIdentity: true`, and memory-only `SessionManager`. Zero SSO, OAuth, registration, password reset, or persistent login controls.
- **Truthful login states:** Distinct UI for discovery loading (`Checking connection...`), discovery unavailable (`UnavailableState` with Retry), discovery conflict/invalid (`ErrorState` blocking login bypass), authenticating (`Signing in...`), signing out (`Signing out...`), session expired (`session-expired-notice`), pending deep-link return (`pending-return-to`), and sanitized auth errors (`auth-error`).
- **Connection & diagnostics disclosure (`login-diagnostics`):** Moves detailed Management API and Prediction Gateway `ServiceDiscoveryCard`s and unauthenticated `session-status` out of the primary sign-in flow while keeping blocking errors and retry actions immediately visible.

---

## 8. Default Workspace Decision Table (UX02-T07)

Implemented as a pure policy in [defaultWorkspace.ts](../../frontend/src/app/defaultWorkspace.ts) (`resolveDefaultWorkspaceDestination()`):

- Recognized Studio business capabilities are derived directly from `IMPLEMENTED_ROUTES` (`workspace === "studio"` management capability requirements) — unknown/unrecognized capabilities are never treated as Studio business access.

| Management capability evidence | Prediction capability evidence | Default landing target |
|---|---|---|
| Any recognized Studio business capability verified | Any (including loading/unavailable) | `/studio` |
| Empty / unrecognized / forbidden / unavailable / invalid | `prediction-discovery` verified | `/portal` |
| No recognized Studio business capability (settled) | No `prediction-discovery` (settled) | `/operations` |
| Relevant capability evidence still loading | Incomplete | Bounded `Checking authorized workspace access...` state |

---

## 9. ReturnTo and Explicit-Destination Precedence

- Existing `AuthNavigationController` and `resolvePostLoginDestination()` execute first and remain unmodified.
- Default workspace selection applies **only** when `resolution.target === "/"` and `resolution.restoredRoute === null` (genuine root-entry login or unsafe URL sanitized to `/`).
- Any validated explicit destination (`/portal/endpoints/:id/playground`, `/studio/datasets/:id/versions/:v`, `/diagnostics`, `/spike`, explicit `/studio`, explicit `/portal`) always takes precedence. Unauthorized explicit destinations remain on their route so `evaluateRouteAccess()` renders `ForbiddenState` or `UnavailableState`.

---

## 10. Auth-Action and Session-Epoch Fencing

- Pending default landing intent is tied to `{ epoch, actionSeq, landingFullPath }` in `App.tsx` via a synchronous ref-backed one-time fence (`pendingDefaultLandingRef`) and executed at most once using history replacement (`navigate(target, { replace: true })`).
- Before redirecting, the final boundary synchronously verifies: active authentication (`status === "authenticated"`), matching `session.epoch`, authoritative `authNav.isCurrentAction(actionSeq)`, exact `location.fullPath === "/"` (including query parameters), and live browser URL match.
- It is immediately and permanently cancelled (never revived on returning to `/`) if the user manually navigates away from `/`, performs query-only navigation (e.g., `/?dataset=...`), triggers browser Back/Forward (`popstate`), begins a new login/logout, or changes `session.epoch` / `session.status`.
- React `<StrictMode>` repeated effects, routine `Refresh Session`, capability refetches after landing, and direct visits to `/` by an already-authenticated user never trigger repeated default-entry redirects.
- Explicit logout continues stripping account-scoped resource IDs and query parameters via `resolvePostLogoutDestination()`.

---

## 11. Independent Capability Failure Behavior

- Management capability failures (`403`, `503`, `invalid`) never block prediction-only users from landing in `/portal` or switching to `Services` / `Operations`.
- Prediction Gateway outages never block Studio users from signing in through Management or landing in `/studio`.

---

## 12. Accessibility Requirements

- Verified WCAG 2.2 AA contrast across light-theme tokens, Account Menu, collapsed tooltips (`#FFFFFF` on `#0F172A`, `17.85:1`), and Login layout.
- Preserved skip-to-main link (`#main-content`) and route-transition focus management.
- Verified keyboard Tab order, Escape dismissal + focus restoration on Account Menu, `aria-expanded` on sidebar toggle and Account Menu trigger, `aria-label` + focus tooltips on collapsed sidebar links, and non-clipping `ConfirmDialog` at `1280×720`.

---

## 13. Browser Locator & QA Acceptance Migration

The following existing Playwright acceptance interactions were updated for the new user-facing disclosures while preserving all security, tenant, epoch, and mutation-count assertions:

| Interaction / Locator | Previous flow | UX-PR02 flow | Affected E2E specs |
|---|---|---|---|
| `sign-out-button` | Directly visible in header | Click `account-menu-trigger` → click `sign-out-button` | `application-shell.spec.ts`, `integration-spike.spec.ts`, `model-service-portal.spec.ts`, `full-lifecycle-qualification.spec.ts` |
| Authenticated `session-status` | Directly visible in header | Click `account-menu-trigger` → expand `account-session-details-toggle` → read `session-status` → press `Escape` | `application-shell.spec.ts`, `integration-spike.spec.ts` |
| Unauthenticated `session-status`, `session-logout-outcome`, `identity-management`, `identity-prediction-gateway` | Directly visible on login page | Expand `login-diagnostics-toggle` before asserting diagnostic fields; S07 navigates explicitly to `/spike` and confirms `integration-spike-workspace` after sign-in | `integration-spike.spec.ts` |
| Unsafe URL login landing (`/portal?token=secret` as Studio trainer) | Stayed at `/` | Sanitizes query and lands on `/studio` via default-entry policy (`search === ""`) | `application-shell.spec.ts` |
| `principal-username` | Visible in header pill | Preserved visibly in Account Menu trigger (no migration required for login helpers) | All 9 E2E specs |

Historical Release 1 QA evidence and fixed release candidate tags remain untouched.

---

## 14. Testing and Qualification

- **Unit & mounted integration (`npm test`):** `shellAndLoginUX02.test.tsx` covers `SHELL-01..SHELL-16` and `LOGIN-01..LOGIN-17`; `shellAndLoginReviewFixes.test.tsx` covers `UX02-F01` through `UX02-F04` and `UX02-F07` (Retry vs. Dismiss counts, all 5 sidebar capability states, all 15 default-landing race scenarios, restored-route lifecycle, and Account Menu disclosure accessibility & epoch-fenced session actions); `shellAndComponents.test.tsx` enforces Chromium computed-style verification (`REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1`, enabled in `.github/workflows/frontend-ci.yml`).
- **Architecture boundaries:** `navigationBoundaries.test.ts`, `routeRegistryAndGuard.test.ts`, `returnTo.test.ts`, `authNavigationRace.test.ts`, and `managementResourceValidation.test.ts` (PR #72) remain unmodified and passing.
- **Runtime qualification boundary & local host limitations:** Synthetic mocked-API Playwright screenshots verify visual/layout/keyboard regressions only; formal C1/C3 runtime qualification requires Docker Compose execution on a Docker-enabled host (blocked when Docker daemon is unavailable), and backend Python identity SQL tests / `F07-R1` require Python 3.11+ with `PyJWT` installed.

---

## 15. UX-PR03 Handoff Notes

When implementing **UX-PR03 — Lifecycle Home**:

1. Consume the redesigned `AppShell` and `shellNavigation.ts` without modifying `AppShell` navigation state or duplicating route definitions.
2. Root-entry Studio users now land cleanly at `/studio` (with `Home` active in the sidebar); keep `LifecycleOverviewPage` mounted at both `/` and `/studio`.
3. Reuse `useCapabilities()` and `resolveDefaultWorkspaceDestination` conventions for capability-aware Quick Actions and optional Data Catalog / Approved Sources entry guidance.
4. Keep shell-mounted admission/recovery banners above page content intact so Lifecycle Home cards never obscure unresolved submission recovery.
