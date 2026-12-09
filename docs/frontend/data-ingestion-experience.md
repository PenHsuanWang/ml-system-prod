# Governed Data Ingestion Experience (UX-PR05)

## 1. Product Objective and Scope

UX-PR05 transforms the Approved Data Sources, Ingestion Submission, Ingestion Jobs, and Job Detail workflows into a bright, compact, task-oriented experience built on Design System 2.0 ([design-system-v2.md](design-system-v2.md)) and the Modern Application Shell ([application-shell-and-login.md](application-shell-and-login.md)).

Authorized users can:

1. Discover approved immutable source versions on `/studio/sources`.
2. Inspect exact immutable source metadata and approved extraction budgets.
3. Configure optional tighter extraction limits via a three-step task wizard.
4. Review the exact canonical request before dispatch.
5. Explicitly submit a durable ingestion job (`POST /mgmt/api/v1/ingestion/jobs`) with zero automatic retries.
6. Distinguish confirmed HTTP 202 admission from uncertain admission outcomes.
7. Recover uncertain admission using the exact original `Idempotency-Key` and canonical payload, inspect existing jobs, or explicitly abandon recovery.
8. Browse owner/tenant-visible durable jobs on `/studio/ingestion/jobs` using exact backend filters.
9. Observe job lifecycle transitions on `/studio/ingestion/jobs/:jobId` with bounded live updates and separated cancellation controls.
10. Open a genuinely published raw snapshot (`PUBLISHED` + verified `/result`) and copy its immutable Dataset Workspace handoff reference.

All existing backend APIs, authorization rules, `InFlightMutationGuard`, volatile session-scoped `IngestionRecoveryStore`, `useBoundedJobObservation`, and publication gates are preserved verbatim. Source registration, credentials, approval policy, arbitrary SQL, data preview, automatic Catalog-to-source matching, and Dataset Workspace redesign remain explicitly out of scope.

---

## 2. Approved Sources Resource List (`/studio/sources`)

- Route `/studio/sources` (`studio-sources`, requiring Management capability `ingestion-submit`) uses the Design System 2.0 Resource List archetype (`ApprovedSourcesPage.tsx`).
- Each row represents a distinct immutable `(source_id, version)` pair showing Source ID, Immutable Version, Adapter, Raw Schema, Format, and row-tail `Configure ingestion` action. Distinct versions are never collapsed into an inferred latest version.
- Pagination reuses `interpretFilteredOffsetPage()` (default window 50; options 25/50/100). Policy-filtered empty pages with `has_more === true` retain `Next Page` continuation rather than presenting a misleading empty account state.
- Current-page filtering (`sources-page-filter-input`) executes strictly client-side on the loaded page with zero network requests and is explicitly labeled `Current page only`.
- No source-registration action is exposed; a concise boundary notice directs operators to governed administration workflows.

---

## 3. Immutable Source Selection & Task View

- Clicking `Configure ingestion` opens a dedicated task view within `/studio/sources` (no new deep-link URL route) with explicit `Back to approved sources` navigation (`source-clear-selection`).
- Displays `source_id`, `version`, `adapter_type`, `data_format`, `schema_version`, and approved limits (`max_bytes`, `max_records`, `max_line_bytes`, `timeout_seconds`), plus an expandable provenance explanation distinguishing approved source version, upstream `source_revision`, `job_id`, preallocated `snapshot_id`, published snapshot, and `manifest_digest`.
- Source selection issues zero mutations. Fresh admission authority requires a successful, valid page containing the exact source ID and version. A temporary discovery error, invalid pagination, or a valid page omitting that version leaves any retained selection labeled admission-unverified. On confirmed HTTP 403 or capability revocation, protected source metadata and wizard controls are hidden and scoped cache entries are cleared.

---

## 4. Three-Step Task Wizard (`Configure → Review → Submit & Observe`)

`IngestionSubmitForm.tsx` remains the single stable owner of submission state, `InFlightMutationGuard`, `IngestionRecoveryStore`, validation, and `Idempotency-Key` across all three wizard steps (`wizardStep: 1 | 2 | 3`):

- Moving between steps never remounts the form, never recreates the mutation guard, never regenerates the `Idempotency-Key`, and never issues backend requests.
- The `<ol data-testid="ingestion-wizard-step">` stepper indicates progress with step numbers, text states (`Current` / `Done`), and `aria-current="step"` rather than color alone.
- Pressing `Enter` or firing form submission on Step 1 or Step 2 calls `event.preventDefault()` and never dispatches a mutation.
- Returning to a source with an active matching ambiguous recovery record lands directly on Step 3 so recovery controls are immediately accessible.

---

## 5. Step 1: Approved Defaults & Tighter Extraction Limits

- Offers two explicit modes:
  - `Use approved source limits` (default): clears optional override inputs so `max_bytes`, `max_records`, and `timeout_seconds` are omitted from the JSON request body.
  - `Specify tighter limits`: reveals optional narrowing inputs validated exclusively by `validateIngestionSubmitDraft()` against both the selected source's approved budget and backend hard ceilings (`max_bytes` integer `1..134,217,728` / 128 MiB; `max_records` integer `1..1,000,000`; `timeout_seconds` finite positive decimal `> 0..300`).
- `max_line_bytes` is displayed read-only and never sent as an override. Extraction `max_bytes` is explicitly distinguished from the 64 KiB HTTP request-body limit. Missing approved limits render as `unknown` without fabricating ceilings. Invalid inputs display field-specific errors without clamping and block advancing to Step 2.

---

## 6. Step 2: Exact Request Review (`IngestionRequestReview.tsx`)

- Displays a compact human-readable review of source identity, immutable version, adapter/format, schema version, approved defaults vs requested overrides, and an admission-is-not-completion notice.
- Secondary `<details data-testid="ingestion-technical-details">` exposes the exact `Idempotency-Key` and canonical JSON payload built by `validateIngestionSubmitDraft()` (zero second payload builder).
- Advancing from Step 2 to Step 3 records a `reviewedConfirmation` fingerprint (`sourceKey`, `canonicalPayload`, `limitsSignature`, `sessionScopeKey`). If newly refreshed source limits, draft edits, or session context invalidate that fingerprint, Step 3 displays `ingestion-review-invalidated` and disables dispatch until Step 2 is reviewed again.

---

## 7. Step 3: Explicit Admission & Confirmed vs Uncertain Outcomes

- Primary action `Submit ingestion` (`ingestion-submit-button`) dispatches one `POST /mgmt/api/v1/ingestion/jobs` with `Idempotency-Key` and zero automatic retries, guarded synchronously by `InFlightMutationGuard` and `IngestionRecoveryStore.beginSubmission()` (single-outstanding-intent). The form handler checks the current step, session authority, review, source-page membership and idempotency state. A confirmed admission or key conflict blocks repeat form events. A conflicting key requires explicit resolution.
- Admission status badges communicate exact evidence: `Ready to submit`, `Submitting`, `Job admitted`, `Admission not confirmed`, `Request rejected`, and `Conflict requiring explicit resolution`.
- Confirmed HTTP 202 displays the durable `job_id`, exact returned `state` (never assumed to be `QUEUED`), source identity, primary `Inspect job` link (`/studio/ingestion/jobs/:jobId`), secondary `New distinct submission`, and expandable technical diagnostics (`request_id`, preallocated unpublished `snapshot_id`, `Idempotency-Key`).
- Local post-admission cache invalidation (`invalidateProtectedScopes`) and callback errors are isolated so confirmed HTTP 202 admissions are never misclassified as failed.

---

## 8. Uncertain Admission Recovery (`IngestionAdmissionRecovery.tsx`)

When submission returns a timeout, 5xx, network failure, post-admission response validation failure on 2xx, or is interrupted by same-session navigation/source switch, `IngestionRecoveryStore` preserves the exact original `Idempotency-Key`, canonical payload, draft, and source metadata under a prominent `Admission not confirmed` panel with three explicit actions:

1. **Check existing jobs (`ingestion-check-existing-jobs`):** Navigation-only link to `/studio/ingestion/jobs` with guidance to filter by exact `source_id` and `source_version`. There is no backend idempotency-key lookup endpoint; viewing jobs never submits, retries, cancels, clears recovery, or auto-reconciles similar jobs.
2. **Retry with same key (`ingestion-retry-same-key-button`):** Replays the exact original `Idempotency-Key` and canonical payload after verifying `evaluateIdempotentReplay()`. Draft drift blocks replay until the user clicks `Restore preserved request` (`ingestion-restore-preserved-draft`) or explicitly abandons recovery. Rejected same-key replays (`403`, `429`, etc.) preserve the unresolved original intent until authoritative 202 recovery, confirmed abandonment, or session end.
3. **Abandon recovery (`ingestion-abandon-recovery-button`):** Opens a destructive `ConfirmDialog` stating that a backend job may already exist, abandoning does not cancel it, the preserved key will be discarded, and a subsequent submission may create a separate job. Cancelling confirmation leaves the preserved intent intact.

---

## 9. Session-Scoped Recovery Lifetime, Authorization & Cache Isolation

- `IngestionRecoveryStore` remains memory-only and WeakMap-bound per `SessionManager` (zero `localStorage`/`sessionStorage`, zero cross-account sharing).
- Recovery survives wizard step transitions, `Back to approved sources`, source switching, pagination, `/studio/sources ↔ /studio/catalog`, `/studio/sources ↔ /studio/ingestion/jobs`, and route unmount/remount within the same authenticated session.
- Logout, 401 expiry, session epoch rotation, tenant change, or principal change clear recovery synchronously.
- Confirmed HTTP 403 hides protected source and recovery UI until a fresh authorized `GET /available-sources` passes pagination validation. A valid empty policy-filtered page can restore access to exact same-key recovery and its continuation. A distinct submission still requires fresh membership for that version. Scoped cache cleanup leaves unrelated feature queries untouched.
- An off-page recovery task retains its wizard while the exact request is sent and displays its HTTP 202 receipt and **Inspect job** link after confirmation. Its historical source evidence cannot enable **New distinct submission** until a fresh page contains that version.

---

## 10. Ingestion Jobs Explorer (`/studio/ingestion/jobs`)

- `IngestionJobsPage.tsx` presents a compact Resource List with exact backend filters (`source_id`, `source_version`, `state`), expandable `Advanced Filters` for UTC creation windows (`created_after`, `created_before` validated via `parseUtcTimeWindow()`), visible active-filter chips, manual `Refresh` (zero collection-wide background polling), `interpretMetadataPage()` pagination, and row-tail validated `Inspect` links.
- `New ingestion` action is rendered only when `ingestion-submit` capability is granted; read-only `snapshot-read` principals never receive submission controls.

---

## 11. Job Detail, Bounded Observation, Cancellation & Publication Gate (`/studio/ingestion/jobs/:jobId`)

- `IngestionJobDetail.tsx` preserves `useBoundedJobObservation()` with `INGESTION_JOB_OBSERVATION_POLICY`, supporting all authoritative states (`QUEUED`, `ACQUIRING`, `VALIDATING`, `PUBLISHING`, `RETRY_WAIT`, `NEEDS_RECONCILIATION`, `PUBLISHED`, `FAILED`, `CANCELLED`) without fabricated progress bars or ETA claims.
- Live observation controls (`Start live updates` / `Pause live updates` / `Resume live updates` / `Refresh status`) are visually separated from cancellation. Pausing live updates never calls `/cancel`. Manual refresh performs a one-shot authoritative readback without restarting polling or resetting the observation budget. Unknown states fail closed.
- Authorized cancellation (`canRequestIngestionCancel(session)`) sits in its own `Cancellation Control` section (`Request job cancellation`), requires `ConfirmDialog` confirmation, rechecks permission and non-terminal state at confirmation time, acquires `InFlightMutationGuard`, performs mandatory post-202 status readback via `observation.refresh()`, never claims `CANCELLED` until authoritative status confirms it, and enforces the `cancelNeedsReread` gate on readback failure, HTTP 409, or ambiguous errors.
- Publication Gate (`observation.resultAvailable`) fetches `GET /result` only after authoritative `PUBLISHED`, validates returned snapshot ID, job ID, source ID/version, and SHA-256 digests (`manifest_digest`, `content_digest`, `source_configuration_digest`), suppresses handoffs on access loss or mismatch, and exposes `Open published raw snapshot` plus race-safe `Copy snapshot reference` (`{ "snapshot_id": "...", "manifest_digest": "..." }`) with accessible `aria-live="polite"` feedback. Pending clipboard feedback and its timer are invalidated on job, session, principal or publication authority changes, on a different snapshot or manifest digest, and when a newer copy supersedes the request.

---

## 12. Accessibility, Verification & UX-PR06 Handoff

- **Accessibility:** Explicit labels, `FieldPrimitive` error association (`role="alert"`), keyboard-safe step progression (Enter blocked on Steps 1–2), `ConfirmDialog` focus management, non-color stepper and status indicators, and accessible clipboard status announcements.
- **Verification & Runtime Boundaries:** Run deterministic OpenAPI generation (`verify:codegen`), TypeScript, full Vitest with mandatory Chromium computed-style checks, a production Vite build and architecture checks. The UX05, ingestion recovery and UX04 suites cover the wizard, authorization failures and scoped clipboard feedback with synthetic responses. Formal multi-source `ingestion-mvp`, C1, C2 and C3 require an actual disposable runtime and candidate-specific evidence. Live external Databricks qualification remains separate. Use the [Release 1 final qualification playbook](../deployment/release-1-final-qualification-playbook.md) for the integrated campaign.
- **UX-PR06 Handoff:** Published raw snapshots open on `/studio/snapshots/:snapshotId` with the validated `{ snapshot_id, manifest_digest }` handoff JSON preserved untouched for UX-PR06 Dataset Builders & Dataset Workspace redesign.
