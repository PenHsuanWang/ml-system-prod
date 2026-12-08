# Frontend Governed Data Discovery Experience (UX-PR04)

This document specifies the implemented **UX-PR04 — Governed Data Discovery Experience** (`/studio/catalog`, route ID `studio-catalog`) built on top of [Design System 2.0](design-system-v2.md) (PR #69), the [Application Shell & Login Experience](application-shell-and-login.md) (PR #73), the [Lifecycle Home Experience](lifecycle-home.md) (PR #74), and the [Frontend Route & Capability Architecture](architecture.md) (PR #68 / PR #72). For backend metadata-only discovery governance, see [ADR-023](../adr/023-governed-metadata-discovery.md).

---

## 1. Purpose and Scope

Governed Data Discovery transforms the Data Catalog page into a compact, two-pane metadata-only Explorer enabling authorized users to:

1. Discover permitted discovery connection references.
2. Browse authorized catalogs.
3. Expand authorized schemas.
4. Locate authorized tables.
5. Inspect backend-supported table and column metadata (including platform ingestion type mapping support).
6. Copy a validated qualified SQL table reference (`<catalog>.<schema>.<table>`).
7. Navigate to independently authorized Approved Data Sources (`/studio/sources`).

The experience preserves the strict metadata-only boundary: **no SQL execution, no row previews, no data statistics/lineage fabrication, no Delta version selection, no source registration, and no ingestion submission**.

---

## 2. Relationship to Design System 2.0 and Application Shell

- Strictly consumes Design System 2.0 light-theme tokens (`--ml-*`), `ShellIcon`, and shared primitives (`Button`, `ResourceTable`, `StatusIndicator`, `LoadingState`, `EmptyState`, `ErrorState`, `ForbiddenState`, `UnavailableState`).
- Renders inside the UX-PR02 `AppShell` without duplicating the Global Header, Workspace Switcher, Account Menu, Sidebar, or shell-mounted recovery banners.
- Preserves UX-PR03 Lifecycle Home Quick Action routing (`Explore data` → `/studio/catalog` when advertised; zero automatic `/catalog/connections` prefetch from Lifecycle Home).

---

## 3. Two-Pane Explorer Architecture

Implemented under [frontend/src/features/data-discovery/](../../frontend/src/features/data-discovery/):

```text
CatalogExplorerPage.tsx (.ml-catalog-page)
├── Compact Page Header (.ml-catalog-header: "Data Catalog", Refresh, authorized "Browse approved sources")
├── Concise Metadata-Only & Delta Version Bar (catalog-version-discovery-notice)
└── Two-Pane Workspace (.ml-catalog-workspace: 300px Explorer | fluid Inspector)
    ├── CatalogHierarchy.tsx (Left Explorer Pane)
    │   ├── Loaded-item local filter ("Filter loaded items · Searches loaded metadata only.")
    │   ├── Accessible nested disclosure lists (Connection -> Catalog -> Schema -> Table)
    │   └── Parent-scoped Load More, empty-with-continuation, ceiling, and branch error states
    └── CatalogTableInspector.tsx (Right Inspector Pane)
        ├── Selected Table Identity (separate Connection ref + validated copyable <catalog>.<schema>.<table>)
        ├── Backend-supported metadata (table_type, data_format, version_discovery="unavailable")
        ├── Column Inspector (ResourceTable + loaded-column filter + Load more columns)
        └── Governance boundary & independently authorized Approved Sources handoff
```

Supporting modules:

- [catalogExplorerDomain.ts](../../frontend/src/features/data-discovery/catalogExplorerDomain.ts): pure validation, pagination accumulation, single-connection auto-selection predicate, structured error classification, and local filtering.
- [useCatalogExplorer.ts](../../frontend/src/features/data-discovery/useCatalogExplorer.ts): active-path lazy query orchestration, generation/scope fencing, duplicate-click fencing, Refresh, and fail-closed `403`/revocation cache cleanup.
- [catalogExplorer.css](../../frontend/src/features/data-discovery/catalogExplorer.css): feature-local Design System 2.0 styles.

`ApprovedSourcesPage.tsx` remains functionally unchanged in UX-PR04.

---

## 4. Active-Path Hierarchy Behavior

- Represents `Discovery Connection -> Catalog -> Schema -> Table` in the left pane; columns are inspected strictly in the right pane.
- Uses an **active-path** model: expanding a sibling connection, catalog, or schema replaces the active descendant path, immediately clears obsolete descendant state and right-pane Inspector content, cancels in-flight descendant queries via `AbortSignal`, and fences late responses by hierarchical scope key and generation.
- Collapsing an already-loaded node hides its children without re-fetching; re-expanding the same node restores its loaded children without extra network requests.
- Every node key includes its full hierarchical parent context (`conn::cat::sch::tbl`) so identically named tables under distinct schemas never collide.

---

## 5. Existing API Contract Inventory

Reuses existing [ManagementApiClient](../../frontend/src/api/management/client.ts) methods and generated OpenAPI types (`frontend/src/api/generated/management.ts`) with zero new backend endpoints:

| Hierarchy Tier | Client Method | Browser-Facing Operation | Parent Context | Bound |
| --- | --- | --- | --- | --- |
| Connections | `listCatalogConnections` | `GET /mgmt/api/v1/catalog/connections` | Session principal | `limit=50`, `offset=0..1,000,000` |
| Catalogs | `listCatalogs` | `GET /mgmt/api/v1/catalog/{connection_ref}/catalogs` | Validated `connection_ref` | `limit=50`, `offset=0..1,000,000` |
| Schemas | `listCatalogSchemas` | `GET /mgmt/api/v1/catalog/{connection_ref}/schemas` | `connection_ref`, `catalog` | `limit=50`, `offset=0..1,000,000` |
| Tables | `listCatalogTables` | `GET /mgmt/api/v1/catalog/{connection_ref}/tables` | `connection_ref`, `catalog`, `schema` | `limit=50`, `offset=0..1,000,000` |
| Columns | `listCatalogColumns` | `GET /mgmt/api/v1/catalog/{connection_ref}/columns` | `connection_ref`, `catalog`, `schema`, `table` | `limit=50`, `offset=0..1,000,000` |

---

## 6. Lazy-Loading Request Policy

- **Multiple connections:** Opening `/studio/catalog` issues exactly **one** logical authorized connections read (`GET /mgmt/api/v1/catalog/connections?limit=50&offset=0`) and **zero** child reads.
- **Verified unique connection:** When single-connection auto-selection criteria are met, opens that connection once and issues **one** logical catalogs read; **zero** schema, table, or column reads occur automatically.
- **Explicit exploration:** Expanding a catalog, expanding a schema, or selecting a table issues one logical initial page read for that tier only.
- **Prohibited:** Zero recursive traversal, zero sibling prefetching, zero background polling, and zero network queries on local filter keystrokes.

---

## 7. Single-Connection Auto-Selection Requirements

Implemented in `evaluateSingleConnectionAutoSelect()` ([catalogExplorerDomain.ts](../../frontend/src/features/data-discovery/catalogExplorerDomain.ts)):

Auto-selection occurs **only** at the Connection level and **only** when ALL conditions hold:

1. Authenticated session is valid and access is not blocked (`403` / capability revoked).
2. Neither automatic selection nor manual connection interaction has occurred yet in the current read generation (preventing React `<StrictMode>` duplicates and preventing reopening after manual collapse).
3. Authoritative connections page was loaded contiguously starting at `offset = 0`, with zero active errors, zero invalid pagination errors, zero malformed connection references, and zero duplicate connection references.
4. `has_more === false` and `next_offset === null`, with neither offset ceiling nor local page cap reached.
5. Exactly one valid connection reference (`assertValidResourceIdentifier`) is present.

Single-item pages with `has_more === true`, empty pages with continuation, multiple connections, malformed/duplicate entries, or ceiling-bounded results never auto-select.

---

## 8. Filtered-Offset Continuation Semantics

- Reuses `interpretFilteredOffsetPage()` ([pagination.ts](../../frontend/src/shared/pagination/pagination.ts)) at every tier.
- Parent-scoped `Load more connections / catalogs / schemas / tables / columns` appends strictly using the backend-authoritative `next_offset` (never computed from `items.length`).
- **Rapid duplicate clicks** are fenced while a tier fetch is active or the requested offset is already pending/applied.
- **Offset-shift duplicates vs. contradictory metadata:** Because live offset-based enumeration is not an immutable snapshot, an identical already-loaded identifier returned on a later page is deduplicated without duplicate rows (and flagged so uniqueness is never inferred). If a duplicate identifier returns **contradictory** metadata fields, appending **fails closed** with an explicit error.
- **Local memory safety bound:** Up to `MAX_ACCUMULATED_PAGES_PER_SCOPE = 50` pages per parent scope (2,500 items at `limit=50`); if reached while `has_more === true`, displays an explicit local-limit message distinct from authoritative backend completion.

---

## 9. Empty Page and Offset Ceiling Handling

- **Policy-filtered empty page with continuation (`items: []`, `has_more: true`, `next_offset: 50`):** Preserves continuation, explains that policy filtering returned zero visible items on the current page, renders an actionable `Load more ...` button, never loops automatically across empty pages, and never claims the hierarchy is globally empty.
- **Invalid pagination (`has_more` / `next_offset` contradiction, non-progressing offset, invalid limit/offset, missing `version_discovery = "unavailable"`):** Fails closed without appending rows or advancing continuation.
- **Offset ceiling (`next_offset > 1,000,000`):** Preserves valid current-page rows while disabling further requests and displaying an explicit bounded-enumeration notice (`Maximum offset ceiling (1,000,000) reached. Results are bounded, not guaranteed complete.`).

---

## 10. Loaded-Item Filtering

- Explorer filter (`Filter loaded items · Searches loaded metadata only.`) and optional Column Inspector filter (`Filter loaded columns...`) execute synchronously in memory with **zero** network requests, **zero** automatic expansion, and **zero** continuation scanning.
- Preserves parent ancestors needed to display matching descendants.
- Retains active table selection when filtered out and displays an explicit status notice (`catalog-selected-outside-filter`).
- When zero loaded items match while unloaded continuation pages remain, explains clearly that additional unloaded pages remain and keeps Load More controls accessible.

---

## 11. Table and Column Metadata Fields

- **Table fields:** `name`, `table_type` (`Unknown` when absent), `data_format` (`Unknown` when absent), and `version_discovery = "unavailable"`. Zero fabricated owners, row counts, sizes, timestamps, health, sample rows, or Delta version selectors.
- **Column fields (`ResourceTable`):**
  - `name` — column identifier
  - `native_type` — warehouse SQL type (`Unknown` when absent)
  - `nullable` — exact `true` / `false` (`false` is never rendered as `Unknown`; `null`/`undefined` renders `Unknown`)
  - `ingestion_type` — platform ingestion type mapping (`Not mapped` when absent)
  - `supported` — non-color-only `StatusIndicator`: `Supported` (`true`), `Unsupported` (`false`), or `Unknown` (`null`/`undefined`)

---

## 12. Validated Copyable Qualified Table Reference

- Validated by `buildValidatedQualifiedTableRef()` reusing `assertValidResourceIdentifier()` (connection) and `assertValidCatalogIdentifier()` (catalog, schema, table) and verifying active-path membership and valid authorization.
- Connection reference is displayed **separately**; the copied value is strictly `<catalog>.<schema>.<table>`.
- Invalid identifiers or revoked authorization disable copy controls (`catalog-invalid-ref`).
- Clipboard operation uses race-safe sequence fencing (`copySeqRef` + `mountedRef` + reset on selection/authorization change): shows `"Copied"` only after `navigator.clipboard.writeText()` resolves, reports truthful failure on rejection/unavailability, and ignores late resolutions after switching tables.
- Explicitly labeled as metadata context only (not an approved source, SQL command, or fixed Delta version).

---

## 13. Optional-Profile Evidence Distinctions

Structured classification in `classifyCatalogFailure()` ([catalogExplorerDomain.ts](../../frontend/src/features/data-discovery/catalogExplorerDomain.ts)):

| Structured Evidence | Classification & UI Presentation |
| --- | --- |
| `capabilityAdvertised={false}` + Management `available` + `ml:catalog:read` grant | Performs single-attempt initial `GET /mgmt/api/v1/catalog/connections` verification |
| Initial `/catalog/connections` HTTP `404` | `Optional Catalog Profile Unavailable` (route not mounted) |
| Descendant metadata HTTP `404` | `Metadata Scope Not Found` (context-specific; not proof of unmounted profile) |
| HTTP `503` + `DEPENDENCY_UNAVAILABLE` | `Catalog Dependency Unavailable` (neutral; explicitly notes it does not distinguish unconfigured Catalog vs temporary Identity/dependency outage) |
| `CATALOG_UNAVAILABLE` | `External Metadata Service Unavailable` |
| HTTP `504` / `CATALOG_TIMEOUT` | `Catalog Metadata Query Timed Out` |
| HTTP `429` / `CAPACITY_EXCEEDED` | `Catalog Discovery Busy` |
| HTTP `403` | `Catalog Discovery Restricted` + Catalog-wide protected cache cleanup |
| `invalid_response` / invalid pagination | Fail-closed `ErrorState` |

---

## 14. Independent Approved Sources Authorization

- `Browse approved sources` (`/studio/sources`) is rendered **only** when `evaluateRouteAccess(studio-sources, capabilities).decision === "allow"` (`ingestion-submit`).
- Catalog-only principals (`ml:catalog:read` without `ml:ingest`) see zero Approved Sources fallback buttons or links — including inside `403` and `404` error states.
- Navigation is strictly navigation-only (zero source registration, automatic source matching, prefill, or mutations).

---

## 15. Parent-Change and Stale-Response Fencing

- Switching connection, catalog, schema, or table synchronously cancels obsolete descendant TanStack queries (`AbortSignal`) and changes the hierarchical scope key.
- Both effect accumulation and synchronous render projections verify `scopeKey` matches the active path and `generation`, preventing late responses from a previous parent or previous Refresh generation from populating the UI.

---

## 16. Session and Protected-Cache Isolation

- All 5 catalog queries use `buildProtectedQueryKeyFromPrincipal(deployment_profile, session.epoch, principal, "management", "catalog-*", [...parentIds, limit, offset, generation])` with zero `localStorage` or `sessionStorage` persistence.
- Confirmed HTTP `403` on any tier or mid-session `catalog` capability revocation synchronously suppresses all protected catalog data at the render boundary and evicts **only** `catalog-*` keys under the current session scope (leaving `overview-datasets`, Training Jobs, Portal Endpoints, and ingestion recovery completely intact).
- Logout, session expiry, and principal changes reset local state and rotate the session epoch cleanly.

---

## 17. Refresh and Retry Semantics

- Explicit **Refresh** cancels active catalog queries, removes prior catalog cache entries for the current session scope, clears selections/accumulators, increments `generation`, and performs a fresh authoritative connections read from `offset = 0` (clickable even during a slow pending read so stuck generations can be superseded).
- Bounded read retries reuse `executeReadWithRetry` (`maxAttempts: 1` when `capabilityAdvertised === false`, bounded default otherwise) with zero automatic empty-page looping and zero mutations.
- Transient failures on `Load More` preserve previously loaded valid rows alongside an inline retryable error banner; confirmed `403` and invalid responses always fail closed.

---

## 18. Responsive Layout and Accessibility

- Desktop (`1440×900`, `1366×768`, `1280×720`, `1920×1080`, expanded and collapsed Sidebar): `300px` Explorer + fluid Inspector, `32px` row density, `0px` horizontal document overflow, and full first column row visible above the fold at `1440×900`.
- Narrow viewports (`<= 960px`): stacks Explorer above Inspector without clipping controls or causing document overflow.
- Uses accessible HTML disclosure buttons (`aria-expanded`, `aria-controls`), nested `<ul>` lists, `aria-current="true"` on the selected table, `aria-live="polite"` clipboard announcements, and non-color-only `StatusIndicator` labels without decorative `role="tree"` traps.

---

## 19. Verification Requirements

- Static & unit/mounted verification: `npm run verify:codegen`, `npm run typecheck`, `REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm test` (including `dataDiscoveryUX04.test.tsx` and preserved `dataDiscoveryAndIngestionUI.test.tsx`), `npm run build`, `scripts/check_boundaries.py`, and `scripts/update_manifest.py --check`.
- Synthetic Chromium visual, first-viewport DOM measurement, keyboard, and request-count verification across all 18 representative UX-PR04 states.

---

## 20. Remaining Runtime Limitations

- Synthetic browser fixtures verify frontend layout, state isolation, error classification, and request budgets against the built bundle, but do **not** establish live Docker Compose runtime integration or live enterprise Databricks warehouse connectivity/policy enforcement.
- Live Compose C1/C3 Playwright qualification (`m1`, `ingestion-mvp`, `full-lifecycle-mvp`) requires a Docker-enabled host; live Databricks qualification requires authorized external `ML_CATALOG_ENABLED=true` infrastructure and credentials.

---

## 21. UX-PR05 Handoff — Data Ingestion Experience

When implementing **UX-PR05 — Data Ingestion Experience**:

1. Preserve the navigation-only `Browse approved sources` (`/studio/sources`) handoff from `CatalogExplorerPage` without coupling Catalog selections to automatic source matching or source-form prefill.
2. Keep `ApprovedSourcesPage`, explicit immutable source-version selection, `Idempotency-Key` preservation, uncertain-admission recovery (`Check Existing Jobs`, `Retry with Same Key`), and durable observation/cancellation strictly scoped to UX-PR05.
3. Do not introduce cross-feature persistence between Catalog metadata and `IngestionRecoveryStore`.
