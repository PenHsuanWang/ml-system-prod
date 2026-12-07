# Frontend Design System 2.0 — Modern Data & AI Workspace (UX-PR01)

This document is the authoritative visual, presentation, and accessibility standard for the Enterprise ML Platform frontend redesign milestone (`UX-PR01` and subsequent `UX-PR02`–`UX-PR09` work packages).

For application shell routing, workspace boundaries, and capability guards, see [architecture.md](architecture.md). For the UX-PR02 Application Shell, Account Menu, collapsible Sidebar, Login Page, and default post-login workspace policy, see [application-shell-and-login.md](application-shell-and-login.md). For shared workflow primitives, bounded job observation, configuration schemas, and mutation safety, see [resource-workflow-foundation.md](resource-workflow-foundation.md). For transport, same-origin proxy boundaries, OpenAPI generation, and session security, see [integration-contract.md](integration-contract.md).

---

## 1. Purpose and Scope

Design System 2.0 establishes a bright, crisp, accessible, and cohesive presentation foundation for an enterprise machine learning platform serving six personas (Data Scientist, Data/Analysis Engineer, Model Reviewer, Deployment Operator, Model Service Consumer, and Platform Operator) across three logical workspaces:

1. **Management Studio**
2. **Model Service Portal**
3. **Platform Operations**

**Authoritative CSS sources:**

- [tokens.css](../../frontend/src/shared/styles/tokens.css) — Single source of truth for CSS custom properties (surfaces, borders, ink, typography scale, action colors, semantic status colors, spacing, geometry, elevation, focus rings, icon dimensions).
- [shell.css](../../frontend/src/shared/styles/shell.css) — Shared shell, layout, typography, table, form, status, state-view, detail, handoff, and dialog classes.

**Non-goals and guardrails:**

- Zero external CSS or UI component frameworks (no Tailwind CSS, Material UI, Ant Design, Bootstrap, or CSS-in-JS runtimes).
- Zero new global state managers, routing engines, workflow engines, or competing legacy/modern themes.
- Design System 2.0 refines visual presentation and accessibility without altering backend contracts, route matching, authorization guards, session lifecycle, mutation safety, or job observation semantics.

---

## 2. Light-Theme Design Direction

The platform uses a **bright, neutral-cool light theme** designed for high-density data inspection and governed operational workflows:

- Crisp off-white canvas (`#F8FAFC`) paired with pure white primary surfaces (`#FFFFFF`) for cards, tables, sidebar, and header so surface hierarchy is immediately distinguishable.
- Cool slate subtle fills (`#F1F5F9`) and crisp structural dividers (`#E2E8F0` / `#CBD5E1`) replace the previous warm-gray/beige Morandi baseline.
- `color-scheme: light` is enforced on `:root` and `html` so browser native form controls and scrollbars remain light-themed regardless of operating-system dark-mode preferences.
- **Dark Mode is explicitly out of scope** for this milestone.

---

## 3. Complete Color-Token Inventory

### 3.1 Foundation Surfaces and Borders

| CSS Token | Value | Purpose |
| --- | --- | --- |
| `--ml-bg-canvas` | `#f8fafc` | Application page canvas background |
| `--ml-bg-surface` | `#ffffff` | Primary card, table, dialog, and input surface |
| `--ml-bg-sidebar` | `#ffffff` | Sidebar navigation surface |
| `--ml-bg-header` | `#ffffff` | Top application header surface |
| `--ml-bg-subtle` | `#f1f5f9` | Secondary surface (table headers, metadata blocks, code blocks, disabled inputs) |
| `--ml-bg-hover` | `#f8fafc` | Restrained hover tint on white table rows |
| `--ml-border-subtle` | `#e2e8f0` | Structural and decorative borders (cards, dividers, table rows) |
| `--ml-border-strong` | `#cbd5e1` | Strong decorative boundaries (empty-state outlines, disabled control borders) |
| `--ml-border-control` | `#7b8a9e` | Interactive control border achieving >= 3.0:1 non-text contrast against light surfaces (WCAG 2.2 1.4.11) |

### 3.2 Typography Ink

| CSS Token | Value | Purpose |
| --- | --- | --- |
| `--ml-ink-primary` | `#0f172a` | Primary headings, body copy, table cell values, primary control labels |
| `--ml-ink-secondary` | `#475569` | Subtitles, section descriptions, table headers, definition labels, ghost button text |
| `--ml-ink-muted` | `#556377` | Captions, hints, disclaimers, eyebrow labels (darkened from `#64748B` candidate so contrast remains >= 4.5:1 even on `#F1F5F9`) |

### 3.3 Action, Link, Selection, and Focus Tokens

| CSS Token | Value | Purpose |
| --- | --- | --- |
| `--ml-action-primary` | `#2563eb` | Primary action button fill and skip-link background |
| `--ml-action-primary-hover` | `#1d4ed8` | Primary action hover fill |
| `--ml-action-primary-active` | `#1e40af` | Primary action pressed fill |
| `--ml-action-primary-soft` | `#eff6ff` | Soft accent background (active sidebar link, active portal tab) |
| `--ml-action-selected-bg` | `#dbeafe` | Selected workspace tab / highlighted selection background |
| `--ml-action-selected-fg` | `#1d4ed8` | Foreground text on `#EFF6FF` and `#DBEAFE` selected surfaces (darkened from `#2563EB` so `#DBEAFE` passes >= 4.5:1) |
| `--ml-action-selected-border` | `#93c5fd` | Selected workspace tab border |
| `--ml-link-fg` | `#2563eb` | Hyperlink foreground |
| `--ml-link-hover-fg` | `#1d4ed8` | Hyperlink hover foreground |
| `--ml-action-danger` | `#dc2626` | Destructive button border and invalid control border |
| `--ml-action-danger-hover` | `#b91c1c` | Destructive button hover border |
| `--ml-action-danger-active` | `#991b1b` | Destructive button pressed text/border |
| `--ml-action-danger-soft-hover` | `#fee2e2` | Destructive button hover background |
| `--ml-action-danger-soft-active` | `#fecaca` | Destructive button pressed background |
| `--ml-focus-ring-color` | `#2563eb` | Keyboard `:focus-visible` outline color |
| `--ml-focus-ring` | `2px solid var(--ml-focus-ring-color)` | Standard focus outline |
| `--ml-focus-ring-shadow` | `0 0 0 3px rgba(37, 99, 235, 0.22)` | Input focus halo |
| `--ml-focus-offset` | `2px` | Standard focus outline offset |

### 3.4 Legacy Morandi Token Compatibility Aliases

All internal shared styles (`shell.css`) and feature CSS (`portal.css`) have been migrated to purpose-oriented tokens. The following aliases remain in `tokens.css` strictly for backward compatibility with any unmigrated consumer and must not be used in new code:

- `--ml-accent-sage` -> `var(--ml-action-primary)`
- `--ml-accent-sage-hover` -> `var(--ml-action-primary-hover)`
- `--ml-accent-sage-soft` -> `var(--ml-action-primary-soft)`
- `--ml-accent-slate` -> `var(--ml-link-fg)`
- `--ml-accent-slate-soft` -> `var(--ml-status-info-bg)`

---

## 4. Semantic Color Mapping and Verified Contrast Pairs

**Strict semantic separation:**

- **Blue (`#2563EB` / `#1D4ED8`)** identifies actionable controls, links, selected navigation, and informational/in-progress status.
- **Green (`#15803D`)** identifies verified successful outcomes only — never primary actions or selected tabs.
- **Amber (`#A16207`)** identifies warnings, restricted-access notices, and conditions requiring operator attention.
- **Red (`#B91C1C` / `#DC2626`)** identifies failures, invalid inputs, and destructive actions.
- **Neutral Slate (`#475569`)** identifies supporting metadata and unknown/unobserved states.

### 4.1 Semantic Status Tokens

| Tone | Foreground Token | Background Token | Border Token |
| --- | --- | --- | --- |
| `ok` (Success) | `--ml-status-ok-fg: #15803d` | `--ml-status-ok-bg: #f0fdf4` | `--ml-status-ok-border: #bbf7d0` |
| `info` (Info / Running) | `--ml-status-info-fg: #2563eb` | `--ml-status-info-bg: #eff6ff` | `--ml-status-info-border: #bfdbfe` |
| `warn` (Warning) | `--ml-status-warn-fg: #a16207` | `--ml-status-warn-bg: #fefce8` | `--ml-status-warn-border: #fde68a` |
| `danger` (Danger / Failure) | `--ml-status-danger-fg: #b91c1c` | `--ml-status-danger-bg: #fef2f2` | `--ml-status-danger-border: #fecaca` |
| `neutral` (Neutral / Unknown) | `--ml-status-neutral-fg: #475569` | `--ml-status-neutral-bg: #f1f5f9` | `--ml-status-neutral-border: #cbd5e1` |

### 4.2 Verified WCAG 2.2 AA Contrast Pairs and Accessibility Deviations

| Pairing | Foreground | Background | Measured Ratio | Criterion | Status |
| --- | --- | --- | --- | --- | --- |
| Primary text on surface | `#0F172A` | `#FFFFFF` | `17.85:1` | >= 4.5:1 (AA text) | PASS |
| Primary text on canvas | `#0F172A` | `#F8FAFC` | `17.06:1` | >= 4.5:1 (AA text) | PASS |
| Secondary text on surface | `#475569` | `#FFFFFF` | `7.58:1` | >= 4.5:1 (AA text) | PASS |
| Secondary text on subtle | `#475569` | `#F1F5F9` | `6.92:1` | >= 4.5:1 (AA text) | PASS |
| Muted text on surface / canvas / subtle | `#556377` | `#FFFFFF` / `#F8FAFC` / `#F1F5F9` | `6.11:1` / `5.84:1` / `5.58:1` | >= 4.5:1 (AA text) | PASS |
| Primary button label | `#FFFFFF` | `#2563EB` | `5.17:1` | >= 4.5:1 (AA text) | PASS |
| Primary button hover / pressed | `#FFFFFF` | `#1D4ED8` / `#1E40AF` | `6.70:1` / `8.72:1` | >= 4.5:1 (AA text) | PASS |
| Hyperlink on surface / canvas | `#2563EB` | `#FFFFFF` / `#F8FAFC` | `5.17:1` / `4.94:1` | >= 4.5:1 (AA text) | PASS |
| Selected tab text on selected bg | `#1D4ED8` | `#DBEAFE` | `5.49:1` | >= 4.5:1 (AA text) | PASS |
| Success status text on ok bg | `#15803D` | `#F0FDF4` | `4.79:1` | >= 4.5:1 (AA text) | PASS |
| Info status text on info bg | `#2563EB` | `#EFF6FF` | `4.75:1` | >= 4.5:1 (AA text) | PASS |
| Warning status text on warn bg | `#A16207` | `#FEFCE8` | `4.76:1` | >= 4.5:1 (AA text) | PASS |
| Danger status & button text on danger bg | `#B91C1C` | `#FEF2F2` | `5.91:1` | >= 4.5:1 (AA text) | PASS |
| Neutral status text on neutral bg | `#475569` | `#F1F5F9` | `6.92:1` | >= 4.5:1 (AA text) | PASS |
| Interactive control border on surface / canvas | `#7B8A9E` | `#FFFFFF` / `#F8FAFC` | `3.52:1` / `3.36:1` | >= 3.0:1 (AA non-text) | PASS |
| Danger button border on surface | `#DC2626` | `#FFFFFF` | `4.83:1` | >= 3.0:1 (AA non-text) | PASS |
| Focus ring on surface / canvas | `#2563EB` | `#FFFFFF` / `#F8FAFC` | `5.17:1` / `4.94:1` | >= 3.0:1 (AA non-text) | PASS |

**Documented accessibility-driven deviations from initial palette candidates:**

1. `--ml-status-danger-fg`: Candidate `#DC2626` on `#FEF2F2` measured `4.41:1` (below `4.5:1`); darkened to `#B91C1C` (`5.91:1`).
2. `--ml-status-neutral-fg`: Candidate `#64748B` on `#F1F5F9` measured `4.34:1` (below `4.5:1`); darkened to `#475569` (`6.92:1`).
3. `--ml-ink-muted`: Candidate `#64748B` passed on `#FFFFFF` (`4.76:1`) and `#F8FAFC` (`4.55:1`) but measured `4.34:1` on `#F1F5F9`; darkened to `#556377` (`5.58:1` on `#F1F5F9`, `6.11:1` on `#FFFFFF`).
4. `--ml-action-selected-fg`: Candidate `#2563EB` on `#DBEAFE` measured `4.24:1`; darkened to `#1D4ED8` (`5.49:1`).
5. `--ml-border-control`: Decorative borders (`#E2E8F0` `1.23:1`, `#CBD5E1` `1.48:1`) are insufficient for identifying interactive control boundaries under WCAG 2.2 1.4.11; added `#7B8A9E` (`3.52:1` on `#FFFFFF`).

---

## 5. Typography Scale

Font families remain local/system-first with zero remote CDN downloads:

- **Sans (`--ml-font-sans`):** `"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`
- **Monospace (`--ml-font-mono`):** `ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace`

| Role | Token | Size | Weight | Line Height | Usage |
| --- | --- | --- | --- | --- | --- |
| Page title | `--ml-text-page-title` | `28px` (`1.75rem`) | `600` | `1.25` | `PageHeader` `<h1>` |
| Major section title | `--ml-text-section-title` | `18px` (`1.125rem`) | `600` | `1.35` | Major sections, `ConfirmDialog` titles |
| Card title | `--ml-text-card-title` | `16px` (`1rem`) | `600` | `1.40` | Card headings, detail headers, empty-state titles |
| Body text | `--ml-text-body` | `14px` (`0.875rem`) | `400` | `1.50` | Default body, form inputs, primary controls |
| Form label & table cell | `--ml-text-label` / `--ml-text-secondary` | `13px` (`0.8125rem`) | `500` (labels) / `400` (cells) | `1.40–1.50` | Labels, navigation links, compact tables |
| Caption / technical metadata | `--ml-text-caption` | `12px` (`0.75rem`) | `400–600` | `1.45` | Hints, status pills, table headers, diagnostics |

Identifiers, SHA-256 digests, JSON payloads, and technical references render in `--ml-font-mono` with `overflow-wrap: anywhere` so long strings never trigger unintended horizontal page overflow.

---

## 6. Spacing and Component Geometry

All spacing follows a 4px / 8px scale (`--ml-space-1: 4px`, `--ml-space-2: 8px`, `--ml-space-3: 12px`, `--ml-space-4: 16px`, `--ml-space-5: 20px`, `--ml-space-6: 24px`, `--ml-space-8: 32px`).

| Geometry Role | Token / Target | Value |
| --- | --- | --- |
| Small control radius | `--ml-radius-sm` | `6px` |
| Standard control & table frame radius | `--ml-radius-md` | `8px` |
| Card & modal dialog radius | `--ml-radius-lg` | `12px` |
| Standard button / input height | `min-height` | `36px` (never fixed height that clips text) |
| Compact button height (`.ml-btn-sm`) | `min-height` | `32px` |
| Standard table row height | Padding `10px 12px` | ~`40–44px` |

Avoid turning every minor block into a separate nested card; preserve high desktop information density.

---

## 7. Button Variants

Implemented in [Button.tsx](../../frontend/src/shared/ui/Button.tsx) and `.ml-btn*` in [shell.css](../../frontend/src/shared/styles/shell.css). Both `<Button>` and link-styled buttons (`<AppLink className="ml-btn ...">`) share identical styling.

| Variant | Class | Appearance | Permitted Usage |
| --- | --- | --- | --- |
| `primary` | `.ml-btn-primary` | Solid blue `#2563EB`, white text, `#1D4ED8` hover, `#1E40AF` pressed | At most one clear primary authorized action per view or dialog |
| `secondary` | `.ml-btn` (default) | White surface, `#7B8A9E` control border, dark slate ink | Standard secondary actions, toolbar controls, navigation links |
| `danger` | `.ml-btn-danger` | Soft red `#FEF2F2` surface, `#DC2626` border, `#B91C1C` text | Destructive actions (cancellation requests, abandonment, sign out) |
| `ghost` | `.ml-btn-ghost` | Transparent fill/border, `#475569` ink, `#F1F5F9` hover | Lightweight contextual utilities (copy reference, clear selection) |

- Default `type="button"` prevents accidental form submissions.
- Disabled buttons (`disabled` or `aria-disabled="true"`) lower opacity to `0.55` with `cursor: not-allowed`.
- Loading/busy controls preserve disabled state and double-submit protection.

---

## 8. Iconography Rules

- Use restrained inline SVG line icons (`viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `strokeWidth="1.75"`, round caps and joins) or explicit status symbols (`●`, `◆`, `▲`, `✕`, `○`) with zero external icon-library dependencies.
- Standard sizes: `--ml-icon-sm` (`16px`), `--ml-icon-md` (`20px`), `--ml-icon-lg` (`24px`).
- All decorative icons set `aria-hidden="true"` and `focusable="false"`.
- Any future icon-only control must carry an explicit `aria-label` or visually hidden text label.
- Status indicators and state views never rely on icons or color alone; an explicit text label is always mandatory.
- Sidebar navigation icons are deferred to `UX-PR02`.

---

## 9. Table Presentation and Density

Implemented in [ResourceTable.tsx](../../frontend/src/shared/ui/ResourceTable.tsx):

- White primary surface framed with a subtle `1px solid var(--ml-border-subtle)` border and `8px` radius inside a horizontally scrollable `.ml-table-wrap`.
- Table headers use `#F1F5F9` fill, `12px` semibold `#475569` text, and `scope="col"`.
- Screen-reader-accessible `<caption>` uses `.ml-sr-only`.
- Rows separate cleanly with `1px solid var(--ml-border-subtle)` and subtle `#F8FAFC` hover.
- Long identifiers and digests wrap safely (`overflow-wrap: anywhere`) or scroll horizontally inside `.ml-table-wrap` without overflowing the page.
- **Contract-aware pagination preserved:** Empty bounded pages (`rows.length === 0`) still render supplied `footer` pagination controls (e.g., filtered offset or legacy `SourcePage` where `has_more` or `next_offset` may still yield further pages). Never fabricate total counts, unsupported global sorting, or automatic full-dataset fetching.

---

## 10. Form Presentation and Accessibility

Implemented in [FieldPrimitive.tsx](../../frontend/src/shared/ui/FieldPrimitive.tsx) and `.ml-field*` / `.ml-input` in [shell.css](../../frontend/src/shared/styles/shell.css):

- Every control binds explicitly via `<label htmlFor={id}>`.
- Required fields render a visual asterisk (`.ml-field-required`, `aria-hidden="true"`) alongside native/ARIA validation attributes.
- Invalid fields add `.ml-field-invalid`, highlight the input border in `--ml-action-danger` (`#DC2626`), and render `role="alert"` error text in `--ml-status-danger-fg` (`#B91C1C`).
- Disabled and read-only inputs adopt `--ml-bg-subtle` fill and `cursor: not-allowed` while keeping readable contrast (`#475569` on `#F1F5F9`, `6.92:1`).
- Schema-driven editors (`ConfigSchemaEditor`) inherit these tokens without altering AJV validation, lossless raw input preservation, or request construction.

---

## 11. Shared State Patterns

Implemented in [StateViews.tsx](../../frontend/src/shared/ui/StateViews.tsx). Every backend outcome must remain visually and semantically distinct:

| Component | Role / Semantics | Visual Pattern | Rules |
| --- | --- | --- | --- |
| `LoadingState` | `role="status" aria-live="polite"` | Soft info notice + spinner icon | Never implies completion or empty dataset |
| `EmptyState` | `role="status"` | Framed dashed canvas box + tray icon + title/description | Never merges `403`, `503`, or error into empty; renders action only when explicitly passed |
| `ErrorState` | `role="alert"` | Soft danger notice + alert icon + `DiagnosticReference` | Renders Retry only when caller supplies safe `onRetry` |
| `ForbiddenState` | `role="alert"` | Soft warn notice + lock icon + session-active note + `DiagnosticReference` | Preserves active session; never hides authorization boundary |
| `UnavailableState` | `role="alert"` | Soft warn notice + warning triangle + `DiagnosticReference` | Distinct from `EmptyState` and `ForbiddenState` (optional profiles, `502`/`503`/`504`) |
| `NotFoundState` | Standard card | Card + search icon + explicit path + safe workspace links | Never silently redirects without informing user |
| `PlannedFeatureNotice` | Standard card | Card + clock icon + route pattern & target work package | Honest placeholder for reserved routes; never renders fake interactive UI |
| `DiagnosticReference` | Technical evidence strip | Monospace sanitized summary + optional Copy button | Uses strict allowlist redaction; handles clipboard failure gracefully |

---

## 12. Confirmation-Dialog Standards

Implemented in [ConfirmDialog.tsx](../../frontend/src/shared/ui/ConfirmDialog.tsx):

- Crisp white `12px`-radius surface with cool slate backdrop (`rgba(15, 23, 42, 0.48)`), `max-width: 480px`, and `max-height: calc(100vh - 32px)` with internal vertical scrolling so long governance explanations never clip on `1280×720` or zoomed viewports.
- Clear title hierarchy (`18px` semibold), readable body copy (`14px`, line-height `1.55`), and footer divider separating actions.
- Uses `variant="danger"` when `destructive={true}` and `variant="primary"` otherwise; Cancel receives initial focus.
- **Preserved accessibility & safety guarantees:** `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `aria-describedby`, Tab/Shift+Tab focus containment, Escape dismissal (blocked while `busy`), dynamic `busy`/`onCancel` refs preventing focus resets, and focus restoration to the opener on close.

---

## 13. Resource-Detail and Role Handoff Presentation

- **ResourceDetailLayout** ([ResourceDetailLayout.tsx](../../frontend/src/shared/ui/ResourceDetailLayout.tsx)): Clear card header with bottom divider, wrapping action group, optional status/summary banner, two-column responsive `<dl>` metadata grid (`minmax(150px, 210px) minmax(0, 1fr)` collapsing to 1 column below `820px`), and `overflow-wrap: anywhere` for full immutable identifiers and SHA-256 digests.
- **RoleHandoffCard** ([RoleHandoffCard.tsx](../../frontend/src/shared/ui/RoleHandoffCard.tsx)): Visually separated header with role/CLI `StatusIndicator`, framed monospace resource reference list, explicit `No browser API available for this step` notice when `operatorCliOnly={true}` (never exposing a fake browser button), validated `AppLink` through `validateReturnTo`, untruncated copyable reference via `buildCopyableRoleHandoffText` with local clipboard-error feedback, and non-removable credential/notification disclaimer.

---

## 14. Desktop Layout Requirements

- **Supported desktop CSS viewport targets:** `1280×720` (minimum), `1366×768` (enterprise laptop), `1440×900` (primary design reference), `1920×1080` (external monitor), and `2560×1440` (wide desktop).
- `.ml-main` constrains content to `max-width: 1360px` (refined from `1160px` to reduce cramped wrapping in dense enterprise resource tables on `1440px`–`1920px` displays while maintaining comfortable measure on `2560px` screens).
- Zero unintended horizontal document overflow across supported desktop viewports; wide tables and `<pre>` blocks scroll strictly inside their own containers.
- Page headers, action groups, and dialogs wrap cleanly on narrow desktop viewports and zoomed displays without hiding business information.

---

## 15. Five Approved Page Archetypes (Design Standards)

The following five archetypes define the target page structure for subsequent UX work packages. **They are design standards, not new UI frameworks to build in `UX-PR01`.**

| Archetype | Name | Core Structure | Implementation Owner(s) |
| --- | --- | --- | --- |
| **A** | **Landing Page** | Compact welcome section; single collapsible lifecycle guide; compact quick actions; recent activity visible on the initial desktop viewport. | `UX-PR03` |
| **B** | **Resource List** | Clear title and authorized primary action; compact filtering toolbar; dense, readable resource table; contract-aware pagination; contextual empty states. | `UX-PR04`–`UX-PR08` |
| **C** | **Resource Explorer** | Two-pane layout; lazy-loaded hierarchy tree; resource inspector; contextual actions; bounded pagination and loaded-item filtering. | `UX-PR04` |
| **D** | **Task Wizard** | Select resources -> Configure -> Review and explicitly submit; preserve existing recovery, idempotency, and admission behavior. | `UX-PR05`, `UX-PR06`, `UX-PR07`, `UX-PR08` |
| **E** | **Resource Detail** | Authoritative resource identity; status summary; relevant data or metrics; lineage and evidence; contextual next action; technical details available on demand. | `UX-PR04`–`UX-PR08` |

---

## 16. Progressive Disclosure Principles

Organize page information across three explicit tiers:

- **Level 1 (Task-Essential):** Information required immediately to perform or verify the current user task (resource identity, authoritative status, primary data/metrics, authorized actions).
- **Level 2 (Decision Context):** Contextual restrictions, eligibility reasons, lineage summaries, pagination notes, and handoff guidance needed to make safe decisions.
- **Level 3 (Technical Evidence on Demand):** Full SHA-256 digests, raw JSON specs/contracts, schema definitions, correlation IDs (`X-Request-ID`), and diagnostic metadata presented cleanly in expandable blocks or secondary evidence panels.

**Non-collapsible safety rule:** Never hide safety-critical warnings, authorization restrictions (`403`), unresolved ambiguous submission outcomes, idempotency conflict notices, or destructive-operation consequences behind collapsed disclosures.

---

## 17. UI Copywriting Principles

- Prefer clear, task-oriented operational language over raw internal engineering jargon where it does not alter authoritative backend terminology.
- Keep page subtitles concise (one to two lines, capped around `78ch`).
- Preserve exact backend resource states (`QUEUED`, `RUNNING`, `PUBLISHED`, `SUCCEEDED`, `ACTIVE`, `REQUESTED`, `APPROVED_BY_POLICY`, `unknown`) wherever status accuracy matters for auditability and governance.
- Action labels must state the exact operation (`Review & Approve Binding`, `Request Cancellation`, `Pause Live Updates`) and never blur local UI controls with backend mutations.

---

## 18. Data-Honesty Requirements

All UI components built on Design System 2.0 must uphold strict data honesty:

- **Zero reinterpretation of backend states:** `ACTIVE` is not silently relabeled `Ready`; `REQUESTED` is not `Running`; `unknown` readiness is never green/healthy; HTTP `202` acknowledgement is never displayed as job completion.
- **Zero fabricated metrics:** Never display invented global resource totals, synthetic progress percentages, unverified approval badges, or assumed serving readiness.
- **Explicit unverified intent:** URL query references remain labeled as unverified navigation intent until authoritative backend readback confirms resource identity.

---

## 19. Security and Authorization Boundaries

- **Backend authority:** Capability discovery and UI visibility are presentation aids; backend authorization remains authoritative on every request.
- **Session & tenant isolation:** Single volatile in-memory `SessionManager` with epoch-keyed `QueryClient` rotation; zero token persistence in storage or DOM attributes.
- **Protected navigation contracts:** Authoritative route contracts live in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) and [internalLocation.ts](../../frontend/src/shared/navigation/internalLocation.ts), with ReturnTo validation in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) and handoff validation in [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts). Presentation components consume these modules without duplicating allowlists or adding React dependencies to pure navigation modules.
- **Mutation safety:** Zero automatic retries on mutations or predictions, mandatory explicit confirmation for governed writes, strict operation-specific `Idempotency-Key` handling, and explicit recovery for ambiguous outcomes.

---

## 20. Parallel Development, Future Decisions, and Extension Rules

### 20.1 Parallel Development Responsibilities

- `AH-PR02` (`refactor/frontend-route-boundaries`, merged in PR #68) owns pure navigation contracts (`frontend/src/shared/navigation/*`), compatibility re-exports (`routeRegistry.ts`), ReturnTo validation, and architecture boundary tests (`navigationBoundaries.test.ts`).
- `UX-PR01` owns design tokens (`tokens.css`), shared presentation CSS (`shell.css`), shared UI primitives (`frontend/src/shared/ui/*`), and this standard.
- Release 1 MVP qualification remains strictly isolated from UX redesign branches until explicitly integrated through the release gate.

### 20.2 Agreed Future Design Decisions and Authoritative UX Roadmap (Deferred to Later UX PRs)

Authoritative work-package ownership across the Frontend Experience Redesign milestone:

- **`UX-PR01`:** Design System 2.0 & shared presentation foundation.
- **`UX-PR02`:** Application Shell, Login experience, and Sidebar navigation order.
- **`UX-PR03`:** Lifecycle Home.
- **`UX-PR04`:** Data Catalog and two-pane Catalog Explorer.
- **`UX-PR05`:** Approved Sources, Data Ingestion, and Ingestion Wizard.
- **`UX-PR06`:** Dataset Builders, Dataset Workspace, and Dataset Build Jobs.
- **`UX-PR07`:** Training & Experiment Experience.
- **`UX-PR08`:** Model Registry, Governance, Deployment, and Model Service Portal.
- **`UX-PR09`:** Integrated UX Qualification.

The following approved design directions are documented here for alignment and **must not** be prematurely implemented outside their assigned work packages:

- Role-aware navigation driven by authoritative capabilities, never inferred user identity (`UX-PR02`).
- Dataset Builders -> Build Jobs -> Datasets Sidebar navigation reordering (`UX-PR02`).
- Operator CLI contract-publication handoff preserved as an explicit non-browser boundary (`UX-PR08`).
- Optional Catalog fallback governed strictly by observed backend capability/profile evidence (`UX-PR04`).
- Single authorized connection auto-selection only when the complete backend result proves uniqueness (`has_more === false` and exactly one item) (`UX-PR04`).
- Two-pane Catalog Explorer (`UX-PR04`).
- Compact Approved Sources table and Ingestion Wizard (`UX-PR05`).
- Dataset Builder cards for low-cardinality resources (`UX-PR06`).
- Deferred Model Governance evaluation metric-cell layout refinement (`UX-PR08`).
- Preservation of operation-specific idempotency and non-idempotent recovery policies across Task Wizards (`UX-PR05`–`UX-PR08`).
- Explicit distinction between `Pause Live Updates` (local observation stop) and `Cancel Job` (backend mutation) (`UX-PR05`–`UX-PR08`).
- Preservation of existing Route URLs where possible.
- Independent Release 1 qualification and UX Redesign milestone qualification (`UX-PR09`).

### 20.3 Extension Rules and Handoff Notes for UX-PR02

When implementing **UX-PR02 (Application Shell & Login Experience)** and later UX work packages:

1. **Consume existing tokens first:** Use `--ml-bg-*`, `--ml-border-*`, `--ml-ink-*`, `--ml-action-*`, `--ml-status-*`, `--ml-space-*`, `--ml-radius-*`, and `--ml-text-*` from `tokens.css`. Never introduce hardcoded hex colors or Morandi `--ml-accent-*` references in new styles.
2. **Verify contrast before adding tokens:** Any new foreground/background pairing must pass WCAG 2.2 AA (`>= 4.5:1` normal text, `>= 3.0:1` large text and required control boundaries).
3. **Preserve semantic separation:** Keep `--ml-action-primary` / `--ml-action-selected-*` (blue) strictly separate from `--ml-status-ok-*` (green) in the new Header, Workspace Switcher, collapsible Sidebar, and active-route indicators.
4. **Preserve protected contracts:** Route through `routeContract.ts`, `routeGuard.ts`, `returnTo.ts`, and `CapabilitiesContext.tsx`; never hardcode workspace capability assumptions or duplicate URL validators.
5. **Respect shell test IDs and accessibility landmarks:** Maintain skip-to-main link, main focus restoration on route transitions, keyboard navigation, and accessible names across header menus and collapsible sidebar controls.
