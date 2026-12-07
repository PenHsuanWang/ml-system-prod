# Frontend Resource Workflow Foundation (FE-PR05)

This document specifies the implemented **FE-PR05 Resource Workflow Foundation** built on top of the FE-PR01–FE-PR04 frontend architecture. It provides concrete, self-contained interfaces for **Agent B** (`FE-PR06`–`FE-PR11`) and runtime qualification requirements for **Agent C** without introducing a persisted Project Aggregate, global workflow engine, or new npm dependencies.

For Application Shell routing and presentation primitives, see [architecture.md](architecture.md). For transport, proxy, OpenAPI codegen, and session security contracts, see [integration-contract.md](integration-contract.md).

> **Qualification Status:** `FE_PR05_UNQUALIFIED_IMPLEMENTATION`. Merged into `master` through PR #49 (`7e02534f98377c1e9b9225e05a94eacbd005239e`), alongside PR #46 (FE-PR04 Application Shell), PR #47 (C2 EBM Public API Lifecycle Acceptance), PR #48 (FE-PR06 Model Service Portal), and PR #51 (FE-PR07 Data Discovery & Ingestion). PR merges do **not** constitute runtime qualification: formal M1/M2/M3 real Compose Nginx browser acceptance and synthetic EBM runtime verification (owned by Agent C) remain pending.

## 1. Workflow Architecture & Separation of Concerns

FE-PR05 separates eight independent resource-workflow concerns so feature pages compose only the primitives justified by their backend contract:

```mermaid
flowchart LR
  Discover["1. Authorized Discovery<br/>(queryConventions.ts)"] --> Pick["2. Resource Selection<br/>(ResourcePicker.tsx)"]
  Pick --> Schema["3. Schema & Draft<br/>(configurationSchema.ts + ConfigSchemaEditor.tsx)"]
  Schema --> Confirm["4. Review & Confirm<br/>(ConfirmDialog.tsx)"]
  Confirm --> Mutate["5. Safe Mutation<br/>(mutationSafety.ts + useSafeMutation.ts)"]
  Mutate --> Observe["6. Bounded Observation<br/>(jobObservation.ts + useBoundedJobObservation.ts)"]
  Observe --> Result["7. Published Result Read<br/>(domain policy isResultAvailable)"]
  Result --> Handoff["8. Explicit Handoff<br/>(contextHandoff.ts + RoleHandoffCard.tsx)"]
```

- **Backend authority preserved:** No universal lifecycle state machine is introduced. Local UI states (`submitting`, `observing`, `observation_budget_elapsed`, `ambiguous`) remain strictly distinct from authoritative backend resource states.
- **No automatic cross-stage advancement:** Completing ingestion, dataset build, training, evaluation, approval, or deployment never auto-executes the next stage.
- **Zero persistent sensitive storage:** All query caches, idempotency intents, drafts, and bearer tokens remain volatile in memory and are fenced by `session.epoch`.

## 2. Domain-Specific Bounded Job Observation (FE05-T01)

Implemented in [jobObservation.ts](../../frontend/src/shared/observation/jobObservation.ts) and [useBoundedJobObservation.ts](../../frontend/src/shared/observation/useBoundedJobObservation.ts), with [TrainingJobPollingPanel.tsx](../../frontend/src/features/integration-spike/TrainingJobPollingPanel.tsx) refactored as the first live consumer.

| Domain | Policy Export | Terminal / Settled States | Nonterminal States | Cancel Supported | Result Availability Condition |
| --- | --- | --- | --- | --- | --- |
| Training Jobs | `TRAINING_JOB_OBSERVATION_POLICY` | `SUCCEEDED`, `FAILED`, `CANCELLED` | `ACCEPTED`, `QUEUED`, `RUNNING`, `RETRY_WAIT`, `CANCEL_REQUESTED`, `NEEDS_RECONCILIATION` | Yes (`POST /training/jobs/{id}/cancel`) | `state === "SUCCEEDED" && Boolean(model_binding_id)` |
| Ingestion Jobs | `INGESTION_JOB_OBSERVATION_POLICY` | `PUBLISHED`, `FAILED`, `CANCELLED` | `QUEUED`, `ACQUIRING`, `VALIDATING`, `PUBLISHING`, `RETRY_WAIT`, `NEEDS_RECONCILIATION` | Yes (`POST /ingestion/jobs/{id}/cancel`) | `state === "PUBLISHED"` (`snapshot_id` pre-allocation does not prove publication) |
| Dataset Build Jobs | `DATASET_BUILD_OBSERVATION_POLICY` | `SUCCEEDED`, `FAILED` | `QUEUED`, `RUNNING` | **No** | `state === "SUCCEEDED"` |
| Deployments | `DEPLOYMENT_OBSERVATION_POLICY` | `ACTIVE`, `RETIRED`, `FAILED` | `REQUESTED`, `VALIDATING`, `STARTING`, `WARMING`, `READY`, `ACTIVATING`, `RECONCILING`, `RETIRING` | **No** (rollback is an explicit mutation) | `state === "ACTIVE" && routed` |

### Key Guarantees & Authorization-Loss Fix

- Non-overlapping post-settlement TanStack `QueryObserver` polling (`BoundedJobObservationController` + `useBoundedJobObservation`) using `executeReadWithRetry` as the single retry owner and TanStack Query's `focusManager` (`isFocused()` / `subscribe()`) to pause scheduled polls while backgrounded and resume on foreground focus within the remaining observation budget.
- Optional one-shot initial load (`loadInitial: true` with `autoStart: false`) supports detail pages that load authoritative job status on entry without automatically starting polling, while keeping zero automatic reads for `autoStart: false` consumers that omit `loadInitial`.
- Awaitable one-shot `refresh()` executes an authoritative status read for the current context even when automatic polling is stopped (without restarting polling or resetting the observation budget), explicitly cancels any pre-existing in-flight read on the exact query key (`queryClient.cancelQueries(..., { silent: true })` before `observer.refetch({ cancelRefetch: true })`) so cold-cache initial reads, post-eviction recovery reads, concurrent refreshes, and pre-admission polls are always superseded by a genuinely new read, returns a discriminated `BoundedObservationRefreshResult` (`ok` | `error` | `cancelled` | `context_lost`), never treats stale cached data as a fresh read, and keeps authorization-loss state suppressed until a fresh authorized, identity-matching read succeeds.
- Synchronous context isolation: switching `resourceId` or `session.epoch` immediately cancels prior queries and clears previous timelines, `statusUrl`, `lastObservedIso`, `stopReason`, and latched auth failures before paint (zero stale-render frame).
- Hard observation budget timer aborts in-flight polling reads locally without ever calling backend `/cancel` or marking timeout as backend job failure.
- `Retry-After` is never shortened and never scheduled at or beyond the remaining observation budget.
- Unknown states stop fail-closed (`stopReason: "unknown_state"`).
- **Authorization-loss defect & recovery:** When a status read returns `401`, `403`, or `404` (tenant/owner visibility loss), `BoundedJobObservationController` immediately suppresses `detail`, `summary`, `lastObservedIso`, and `timeline`, latches the sanitized error banner, and evicts the cached entry via `queryClient.removeQueries({ queryKey, exact: true })`. Calling `resume()` or `refresh()` validates an active session and non-null `resourceId` first and keeps protected data suppressed until a fresh, authorized, identity-matching response succeeds.

## 3. Protected Query & Invalidation Conventions (FE05-T02)

Implemented in [queryConventions.ts](../../frontend/src/shared/query/queryConventions.ts) directly over [sessionQueryCache.ts](../../frontend/src/shared/query/sessionQueryCache.ts):

- **Scoped keys:** Every protected query key is constructed with `buildScopedProtectedQueryKey(session, scope)` (`["protected", deploymentProfile, epoch, tenantId, actorId, service, resource, ...qualifiers]`).
- **Standard resource scopes:** `PROTECTED_RESOURCE_SCOPES` defines non-overlapping resource prefixes (`ingestionJobs`, `rawSnapshots`, `datasets`, `datasetVersions`, `datasetBuildJobs`, `trainingJobs`, `modelBindings`, `modelEvaluations`, `modelApprovals`, `deployments`, `portalEndpoints`, etc.).
- **Targeted epoch-fenced invalidation:** `invalidateProtectedScopes({ queryCache, initiatingEpoch, principal, targets })` uses `queryCache.runIfEpochCurrent()` to invalidate only explicitly named scopes under the initiating session epoch—preventing global cache wipes and fencing late callbacks after logout or account switch.
- **Fail-closed view-state classifier:** `resolveProtectedQueryViewState()` separates `unauthenticated`, `loading`, `authorized`, `empty`, `forbidden`, `not_found`, `unavailable`, `invalid`, and `error`. It never collapses `403` or `404` into `empty` and flags `shouldPurgeCache: true` on authorization/visibility loss.

## 4. Schema-driven Configuration Foundation (FE05-T03)

Implemented in [configurationSchema.ts](../../frontend/src/shared/schema/configurationSchema.ts) and [ConfigSchemaEditor.tsx](../../frontend/src/shared/ui/ConfigSchemaEditor.tsx), reusing [predictionSchema.ts](../../frontend/src/shared/schema/predictionSchema.ts) without weakening Prediction Contract security.

### Actual Backend Schema Assessment

| Real Backend Consumer | Advertised Schema Field | Envelope Mode | Structured Form Support | Validated Raw JSON | Security / Pattern Assessment |
| --- | --- | --- | --- | --- | --- |
| Dataset Builder `ebm-dataset-builder` `1.0.0` & `2.0.0` (`src/api/datasets/build_jobs.py`) | `request_schema` | `"direct"` (full `BuildRequest` body) | **Supported** (fixed `builder_id`/`builder_version`, scalar/object config, `inputs` bound via resource picker) | **Supported** (strict Ajv 2020-12) | Uses `Key128`/`DatasetKey` (`^[A-Za-z0-9][A-Za-z0-9_.-]*$`) and `Digest` (`^[a-f0-9]{64}$`); zero new JSON Schema keywords needed |
| MLP Training Recipe `nn_classifier@1.0.0` (architecture `mlp_v1`, `src/api/ml_schemas.py::TrainingIntent`) | `spec_schema` | `"wrapped_spec"` (validates `SubmitRequest.spec`; outer `{ spec, retry_of_job_id }`) | **Supported** (fixed `recipe`/`schema_version`/`resource_profile_id`/`architecture`, scalar hyperparameters, 1D `hidden_units`) | **Supported** (strict Ajv 2020-12) | Zero regex patterns; zero new keywords |
| EBM Training Recipe `ebm_poc_replay_v1@1.0.0` (architecture `ebm_cnn_v1`, `src/api/ml_schemas.py::EBMTrainingIntent`) | `spec_schema` | `"wrapped_spec"` (validates `SubmitRequest.spec`) | **Fallback to Validated Raw JSON** (explicitly flags 2D nested integer arrays `model.config.kernel_sizes` & `strides`) | **Supported** (strict Ajv 2020-12, exact lossless JSON) | Zero regex patterns; zero new keywords; backend Pydantic `@model_validator` cross-field checks (e.g. `len(kernel_sizes) == len(channels)`) remain authoritative |
| Prediction Contracts (`src/api/ml_schemas.py`, `ebm_schemas.py`) | `contract.input_schema` | Existing `predictionSchema.ts` | **Unchanged** (preserved for Agent B `FE-PR06`) | **Unchanged** | Keeps strict single-pattern allowlist (`^[a-z][a-z0-9-]{0,63}$`); rejects Builder patterns |

All existing security limits remain enforced fail-closed (`MAX_SCHEMA_BYTES = 262,144`, `MAX_SCHEMA_NODES = 2,000`, `MAX_SCHEMA_DEPTH = 24`, `MAX_REF_DEPTH = 16`, `MAX_REF_EXPANSIONS = 2,000`, local `#/$defs/...` refs only, cycle detection, unsupported keywords such as `format`/`oneOf`/`anyOf`/`uniqueItems` rejected, finite numbers enforced, UTF-8 byte limit enforced before Ajv).

`ConfigSchemaEditor` preserves exact raw user input without silent coercion (empty numeric inputs are never converted to `0`, empty comma-separated array entries are rejected rather than dropped, and invalid boolean tokens are rejected rather than coerced to `false`); incomplete or invalid structured inputs are recorded in `ConfigurationDraft.incompleteFields`, blocking `evaluateConfigDraft().canSubmit` until repaired. Local raw field overrides are bound to the emitted draft so parent-driven draft replacements under the same `schemaIdentity` immediately resynchronize displayed input values with the active draft.

> **Verification Evidence Note:** Builder (`ebm-dataset-builder` `1.0.0`, `2.0.0`) and Training Recipe (`nn_classifier@1.0.0` [architecture `mlp_v1`], `ebm_poc_replay_v1@1.0.0` [architecture `ebm_cnn_v1`]) schemas and `submit_example` payloads are verified in unit tests directly against repository discovery functions (`src.api.datasets.build_jobs.builders`/`builder`, `src.api.training_discovery.recipes`/`recipe_version`) when `ML_PYTHON_BIN` is configured (explicitly marked `skipped` when absent, or failing when `REQUIRE_PYTHON_SCHEMA_VERIFICATION=1`). These source-contract checks do **not** replace live HTTP runtime discovery observation through Compose Nginx (owned by Agent C).

## 5. Resource Picker & Context Handoff (FE05-T04)

Implemented in [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts) and [ResourcePicker.tsx](../../frontend/src/shared/ui/ResourcePicker.tsx), with [LifecycleOverviewPage.tsx](../../frontend/src/features/overview/LifecycleOverviewPage.tsx) refactored to consume the shared URL context parser.

- **Domain-preserving immutable references (`ResourceRef`):** Explicit discriminated union (`SourceVersionRef`, `RawSnapshotRef`, `DatasetVersionRef`, `BuilderVersionRef`, `RecipeVersionRef`, `ModelBindingRef`, `EvaluationResultRef`, `ApprovalRecordRef`, `PredictionEndpointRef`) retaining exact backend identity/digest fields (including optional `source_id`, `source_version`, and `source_configuration_digest` on `RawSnapshotRef`) and rejecting mutable `"latest"` dataset versions. `toBuilderSnapshotInputReference()` projects a validated published `RawSnapshotRef` down to the minimal Dataset Builder input identity (`{ snapshot_id, manifest_digest }`) without inferring input roles (`"fdc"` / `"wafer"`). Compact display summaries (`formatResourceRefSummary`) are strictly separated from validated, untruncated copyable references (`formatCopyableResourceRef` / `buildCopyableRoleHandoffText`).
- **Controlled `ResourcePicker`:** Reuses `ResourceTable` (preserving pagination footers on zero-row pages), supports single or multi-select, displays domain-supplied `ResourceEligibility` without inferring eligibility from labels, and never auto-selects `"latest"`.
- **Safe handoff URLs & mandatory identity readback:** `buildValidatedHandoffUrl()` enforces `parseInternalLocation()` (from [internalLocation.ts](../../frontend/src/shared/navigation/internalLocation.ts), keeping shared workflow free of `app/` dependencies) + `validateReturnTo()`; `parseUnverifiedContextParams()` always sets `requiresReadbackVerification: true`; `evaluateHandoffReadback()` checks readback errors (`401` -> `unauthorized`, `403` -> `forbidden`, `404` -> `not_found`, `503`/`429` -> `unavailable`, other -> `error`) **before** inspecting cached detail and requires a consumer-supplied `verifyIdentity(detail)` check (with ready-to-use domain verifiers such as `verifyRawSnapshotIdentity`, `verifyDatasetVersionIdentity`, `verifyModelBindingIdentity`, `verifyPredictionEndpointIdentity`).

## 6. Mutation Safety & Idempotency (FE05-T05)

Implemented in [mutationSafety.ts](../../frontend/src/shared/mutation/mutationSafety.ts) and [useSafeMutation.ts](../../frontend/src/shared/mutation/useSafeMutation.ts) (`SafeMutationController` + `useSafeMutation`) directly over [retryPolicy.ts](../../frontend/src/shared/retry/retryPolicy.ts):

- **Synchronous double-submit mutex (`InFlightMutationGuard`):** Blocks duplicate rapid clicks before React state commits, wraps serialization/cloning/intent-preparation inside `try/finally` so errors can never permanently lock the mutex, and prevents stale execution tokens from unlocking newer executions.
- **Immutable submission snapshots (`captureImmutableSubmissionSnapshot`):** Deep-clones and serializes payloads before sending so post-submit draft mutations cannot corrupt the transmitted or replayed request.
- **React StrictMode lifecycle & pure render fencing:** `useSafeMutation` uses repeatable `activate()`/`deactivate()` lifecycle hooks so React StrictMode double-effect setup/cleanup/setup never permanently disables submissions, while actual unmount aborts in-flight requests and fences late responses. Context switches (`session`, `operation`, `contextKey`, `queryCache`) are masked purely during render and committed in `useEffect`.
- **Unresolved ambiguous-outcome recovery guard:** After an ambiguous failure (`timeout`, `network`, `aborted`, `502`/`503`/`504`), ordinary `submit()` and generic `reset()` are blocked (`RECOVERY_REQUIRED` for non-idempotent ops; `AMBIGUOUS_INTENT_UNRESOLVED` for modified idempotent drafts) until the consumer explicitly reconciles via `resolveAmbiguousOutcome(resolution)` (`confirmed_applied` for synchronous mutations, `confirmed_accepted_async` for async-admission operations, `confirmed_not_applied`, or `abandoned_after_review` with non-empty note) or executes a permitted exact `replayLastIntent()`. Readback reconciliation never invents an unobserved HTTP status (`status: null` unless observed) and never classifies an admitted async job as `completed`.
- **Session-bound `IdempotentIntentTracker`:** Applies `Idempotency-Key` strictly to `ingestion.submit`, `dataset_build.submit`, and `training.submit` (`OPERATION_RETRY_POLICIES[op].usesIdempotencyKey === true`), rejects explicit key reuse with different serialized payloads (`IDEMPOTENCY_KEY_REUSE_CONFLICT`), preserves unresolved recovery context across HTTP 409 conflicts, enforces Training's 86,400s default retention, and clears protected payloads on session/tenant/actor change.
- **Non-idempotent operations:** `source.register`, `source.register_version`, `training.cancel`, `ingestion.cancel`, `model.approve`, `deployment.create`, `deployment.rollback`, and `prediction.predict` never receive `Idempotency-Key` and forbid blind replay after ambiguous timeouts.
- **HTTP 202 vs. completion & separated interpretation/post-processing errors:** `classifyMutationSuccess()` separates `accepted_async` (`202` with `jobId`/`statusUrl`) from synchronous `completed` (`200`/`201`/`204`). Consumer `extractAsyncHandle` exceptions are isolated into `responseInterpretationError` without erasing HTTP 202 admission, and cache invalidation failures report `postProcessingError` separately without negating confirmed backend success.

## 7. Sanitized Diagnostics & Role Handoff (FE05-T06)

- [diagnostics.ts](../../frontend/src/shared/diagnostics/diagnostics.ts): `buildSanitizedDiagnosticSummary()` and `buildDiagnosticFromApiFailure()` format strictly allowlisted scalar fields (`service`, `operation`, `status`, `code`, `outcome`, `request_id`, `resource_type`, `resource_id`, `observed_at`, `guidance`), redact bearer tokens, secrets, URLs, IP addresses, ports, and stack traces, and never fabricate missing `request_id` values (`request_id=none`). [DiagnosticReference](../../frontend/src/shared/ui/StateViews.tsx) delegates formatting to this builder.
- [RoleHandoffCard.tsx](../../frontend/src/shared/ui/RoleHandoffCard.tsx): Presents cross-role next steps with pinned `ResourceRef` summaries, validated optional destination links, explicit Operator CLI boundary notices (e.g., Technical Contract publication with no browser API), copyable sanitized references, and explicit disclosure that no notification was sent and no credentials are transferred.

## 8. Agent B Integration Handoff Reference

### 8.1 Exported Interface Matrix

| # | Capability | Source Path | Public Exports | Consumers | Key Notes / Limitations |
| --- | --- | --- | --- | --- | --- |
| 1 | Bounded job observation | `frontend/src/shared/observation/useBoundedJobObservation.ts` | `BoundedJobObservationController`, `useBoundedJobObservation`, `UseBoundedJobObservationOptions`, `BoundedJobObservationState`, `BoundedObservationRefreshResult` | B2, B3, B4, B6 | Built on TanStack `QueryObserver` + `executeReadWithRetry`; post-settlement non-overlapping polling, optional `loadInitial`, awaitable one-shot `refresh()` (superseding in-flight reads without restarting polling or resetting budget), synchronous context reset, purges cache on 401/403/404, latches denial until fresh read succeeds |
| 2 | Domain observation policies | `frontend/src/shared/observation/jobObservation.ts` | `TRAINING_JOB_OBSERVATION_POLICY`, `INGESTION_JOB_OBSERVATION_POLICY`, `DATASET_BUILD_OBSERVATION_POLICY`, `DEPLOYMENT_OBSERVATION_POLICY`, `evaluateBoundedObservationDecision`, `resolveObservationVisibility` | B2, B3, B4, B6 | Verified against backend models; unknown states stop fail-closed |
| 3 | Protected query keys & states | `frontend/src/shared/query/queryConventions.ts` | `PROTECTED_RESOURCE_SCOPES`, `buildScopedProtectedQueryKey`, `buildProtectedResourcePrefix`, `resolveProtectedQueryViewState` | B1–B6 | Scoped by profile, epoch, tenant, actor, service, resource; never turns 403/404 into empty |
| 4 | Targeted invalidation | `frontend/src/shared/query/queryConventions.ts` | `invalidateProtectedScopes`, `purgeProtectedQueryOnAuthLoss` | B2–B6 | Epoch-fenced via `runIfEpochCurrent`; uses `removeQueries` for v5 cache eviction |
| 5 | Schema prep & config validation | `frontend/src/shared/schema/configurationSchema.ts` | `prepareConfigurationSchema`, `createConfigDraftFromExample`, `updateConfigDraftField`, `updateConfigDraftRawText`, `setConfigDraftFieldError`, `evaluateConfigDraft` | B3, B4 | Supports `"direct"` (Builder) & `"wrapped_spec"` (Recipe); tracks `incompleteFields` to block submit on empty/invalid inputs |
| 6 | Structured form editor | `frontend/src/shared/ui/ConfigSchemaEditor.tsx` | `ConfigSchemaEditor`, `parseStrictNumericInput`, `parseStrictBooleanToken`, `parseStrictScalarArrayInput`, `applyStructuredInputChange` | B3, B4 | Fixed `const` fields read-only; zero silent numeric/array/boolean coercion; never auto-submits |
| 7 | Validated JSON fallback | `frontend/src/shared/ui/ConfigSchemaEditor.tsx` | `ConfigSchemaEditor` (`Validated Raw JSON` mode) | B3, B4 | Automatic fallback for EBM 2D arrays (`kernel_sizes`, `strides`); strict Ajv validation remains active |
| 8 | Resource selection | `frontend/src/shared/ui/ResourcePicker.tsx` | `ResourcePicker`, `ResourceEligibility` (also via `shared/ui`) | B2–B6 | Preserves empty-page pagination footer; requires domain-supplied eligibility |
| 9 | Immutable resource refs | `frontend/src/shared/workflow/contextHandoff.ts` | `ResourceRef` union, `isValidImmutableResourceRef`, `formatResourceRefSummary`, `formatCopyableResourceRef`, `buildCopyableRoleHandoffText` | B2–B6 | Compact display summary separated from full untruncated copyable ref (complete 64-char digests); rejects `"latest"` |
| 10 | Context handoff & readback | `frontend/src/shared/workflow/contextHandoff.ts` | `buildValidatedHandoffUrl`, `parseUnverifiedContextParams`, `buildUpdatedJobSelectionUrl`, `evaluateHandoffReadback`, `verifyRawSnapshotIdentity`, `verifyDatasetVersionIdentity`, `verifyModelBindingIdentity`, `verifyPredictionEndpointIdentity`, `verifySourceVersionIdentity`, `verifyEvaluationIdentity`, `verifyApprovalIdentity` | B2–B6 | Checks readback errors before `detail`; requires explicit `verifyIdentity(detail)`; never auto-executes |
| 11 | Mutation execution hook | `frontend/src/shared/mutation/useSafeMutation.ts` | `SafeMutationController`, `useSafeMutation`, `UseSafeMutationOptions`, `SafeMutationHandle`, `SafeMutationSnapshot` | B2–B6 | Blocks ordinary `submit()` & `reset()` while ambiguous recovery is unresolved; exposes `resolveAmbiguousOutcome()`; separates `postProcessingError` |
| 12 | Idempotency intent | `frontend/src/shared/mutation/mutationSafety.ts` | `IdempotentIntentTracker`, `captureImmutableSubmissionSnapshot`, `generateIdempotencyKey`, `isIdempotentSubmissionOperation` | B2, B3, B4 | Strictly limited to `ingestion.submit`, `dataset_build.submit`, `training.submit`; blocks silent discard of unresolved ambiguous intents |
| 13 | Duplicate-submit mutex | `frontend/src/shared/mutation/mutationSafety.ts` | `InFlightMutationGuard` | B2–B6 | Synchronous lock guaranteed to release in `finally` across serialization/intent/request failures |
| 14 | Outcome classification | `frontend/src/shared/mutation/mutationSafety.ts` | `classifyMutationSuccess`, `classifyMutationFailure`, `getMutationPolicy`, `AmbiguousRecoveryResolution` | B2–B6 | Separates `202` (`accepted_async`) from `completed` and `ambiguous` (`requiresRecovery: true`) |
| 15 | Sanitized diagnostics & role handoff | `frontend/src/shared/diagnostics/diagnostics.ts`, `frontend/src/shared/ui/RoleHandoffCard.tsx` | `buildSanitizedDiagnosticSummary`, `buildDiagnosticFromApiFailure`, `RoleHandoffCard`, `DiagnosticReference` | B1–B6 | Strict field allowlist + secret/host redaction; untruncated copyable refs; explicit Operator CLI boundary |

### 8.2 Minimal Usage Pattern (e.g., B4 Training Submission & B5 Governance Recovery)

```ts
// 1. Prepare runtime schema & lossless draft
const prepared = prepareConfigurationSchema({
  schema: recipeDetail.spec_schema,
  schemaIdentity: `recipe:${recipeDetail.recipe.id}@${recipeDetail.recipe.version}`,
  envelopeMode: "wrapped_spec",
});
const [draft, setDraft] = useState(() =>
  createConfigDraftFromExample(recipeDetail.submit_example, prepared.schemaIdentity),
);

// 2. Wire safe mutation with synchronous double-submit protection, immutable snapshot & recovery guard
const mutation = useSafeMutation({
  session,
  queryCache: runtime.queryCache,
  service: "management",
  operation: "training.submit",
  executeRequest: (body, ctx) =>
    submitTrainingJob(body, ctx.idempotencyKey!, ctx.signal, ctx.serializedPayload),
  extractAsyncHandle: (res) => ({ jobId: res.job_id, statusUrl: res.status_url }),
  invalidationTargets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
});
// If mutation.requiresRecovery is true after an ambiguous outcome:
// - Idempotent op: call mutation.replayLastIntent() OR reconcile via mutation.resolveAmbiguousOutcome(...)
// - Non-idempotent op (e.g. model.approve): read authoritative backend state, then call
//   mutation.resolveAmbiguousOutcome({ kind: "confirmed_applied", data }) or
//   mutation.resolveAmbiguousOutcome({ kind: "confirmed_not_applied" }).

// 3. After HTTP 202 accepted_async, observe with domain policy
const obs = useBoundedJobObservation({
  session,
  service: "management",
  resourceKey: "training-job-detail",
  resourceId: mutation.outcome.kind === "accepted_async" ? mutation.outcome.jobId : null,
  policy: TRAINING_JOB_OBSERVATION_POLICY,
  readStatus: ({ resourceId, advertisedStatusUrl, signal, timeoutMs }) =>
    runtime.managementClient.getTrainingJob(resourceId, {
      signal,
      timeoutMs,
      ...(advertisedStatusUrl ? { advertisedUrl: advertisedStatusUrl } : {}),
    }),
});
```

### 8.3 Agent B Consumer Mapping & A3 Compatibility Assessment

- **B1 / Portal (`FE-PR06`, merged via PR #48):** `COMPATIBLE`. Uses `predictionSchema.ts`, `usePredictionEndpoint`, `DiagnosticReference`, `PROTECTED_RESOURCE_SCOPES.portalEndpoints`, and `buildValidatedHandoffUrl` (with `tab` supporting `overview|contract|integration`).
- **B2 / Ingestion (`FE-PR07`, merged via PR #51; consolidated in AH-PR03):** `COMPATIBLE` (routes, `ROUTE_PARAM_VALIDATORS`, `allowReturnTo: true`, `ALLOWED_QUERY_PARAMS` `ReadonlyMap`, `AuthNavigationController`, and F09 consistency checks integrated on `master`):
  - **Ingestion observation (`CONSOLIDATED`):** `IngestionJobDetail.tsx` consumes `useBoundedJobObservation` with `INGESTION_JOB_OBSERVATION_POLICY`, `loadInitial: true`, and one-shot `refresh()` for manual status refresh and post-cancellation authoritative readback; `ingestionDomain.ts` delegates `evaluateIngestionPollDecision` to `evaluateBoundedObservationDecision`. Publication result gating and result cache eviction remain domain-specific in `IngestionJobDetail.tsx`.
  - **Mutation execution & session-scoped recovery (`PARTIALLY CONSOLIDATED` / `KEEP RECOVERY STORE`):** `IngestionSubmitForm.tsx` and `IngestionJobDetail.tsx` cancellation reuse shared `InFlightMutationGuard`, `generateIdempotencyKey("ingestion.submit")`, `createIdempotentSubmissionIntent`, `evaluateIdempotentReplay`, and `invalidateProtectedScopes` (`PROTECTED_RESOURCE_SCOPES.ingestionJobs`). B2's volatile `IngestionRecoveryStore` (WeakMap-keyed by `SessionManager`) and feature-specific submission/cancellation orchestration are intentionally retained rather than replaced with component-scoped `useSafeMutation`, preserving single-outstanding-intent blocking, cross-unmount/source-switch survival, recovery-vs-initial 403/429 rejection preservation, and cancellation readback lock ownership.
  - **Published snapshot handoff (`COMPATIBLE`):** B2's `PublishedSnapshotHandoff` aligns directly with `RawSnapshotRef` (preserving `snapshot_id`, `manifest_digest`, `content_digest`, `source_id`, `source_version`, `source_configuration_digest`) and `toBuilderSnapshotInputReference()` (`{ snapshot_id, manifest_digest }`).
- **B3 / Dataset (`FE-PR08`):** `ResourcePicker` (multi-select snapshots), `RawSnapshotRef` + `verifyRawSnapshotIdentity` + `toBuilderSnapshotInputReference` (explicit user-chosen `"fdc"`/`"wafer"` role), `prepareConfigurationSchema` (`"direct"`), `ConfigSchemaEditor`, `useSafeMutation` (`dataset_build.submit`), `useBoundedJobObservation` (`DATASET_BUILD_OBSERVATION_POLICY`).
- **B4 / Training (`FE-PR09`):** `ResourcePicker` (datasets/recipes), `prepareConfigurationSchema` (`"wrapped_spec"`), `ConfigSchemaEditor` (`nn_classifier@1.0.0` structured + `ebm_poc_replay_v1@1.0.0` Raw JSON fallback), `useSafeMutation` (`training.submit`, `training.cancel`), `useBoundedJobObservation` (`TRAINING_JOB_OBSERVATION_POLICY`).
- **B5 / Governance (`FE-PR10`):** `ModelBindingRef`/`EvaluationResultRef`/`ApprovalRecordRef`, `ConfirmDialog`, `useSafeMutation` (`model.approve`, no blind replay), `RoleHandoffCard` (Operator CLI Technical Contract publication boundary).
- **B6 / Deployment (`FE-PR11`):** `ApprovalRecordRef`/`PredictionEndpointRef`, `useSafeMutation` (`deployment.create`, `deployment.rollback`, no blind replay, `confirmed_accepted_async` readback), `useBoundedJobObservation` (`DEPLOYMENT_OBSERVATION_POLICY`).

### 8.4 Navigation Contract Hardening & Agent B Route Registration Procedure

Navigation validation is fail-closed across cohesive, dependency-safe modules ([routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts), [internalLocation.ts](../../frontend/src/shared/navigation/internalLocation.ts), [router.tsx](../../frontend/src/app/router.tsx), [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts), and [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts)), coordinated with session transitions through [authNavigation.ts](../../frontend/src/shared/auth/authNavigation.ts):

- **Prototype-free query validation:** `ALLOWED_QUERY_PARAMS` in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) uses `ReadonlyMap<string, RegExp>`, ensuring prototype keys (`constructor`, `toString`, `__proto__`, `hasOwnProperty`, `valueOf`, and URL-encoded forms) return `null` without throwing.
- **Explicit route parameter validators:** `matchPathPattern()` in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (re-exported by [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts)) uses `ROUTE_PARAM_VALIDATORS` (`ReadonlyMap`) and fails closed on unregistered, empty, malformed, reserved (`__proto__`, `constructor`, `prototype`, `toString`, `valueOf`, `hasOwnProperty`), or duplicate dynamic parameter names.
- **Session-coupled async navigation safety:** `AuthNavigationController` tracks live route updates across `"authenticating"` and `"signing-out"` states, preserves `explicitLogoutPath` until logout finishes so account switches never carry prior query/resource context, fences delayed auth responses with monotonic action sequence numbers, and resolves post-login destinations against the live URL rather than pre-`await` React closures.
- **Agent B registration checklist when promoting a planned route:**
  1. Move the route entry from `PLANNED_FEATURE_ROUTES` to `IMPLEMENTED_ROUTES` in `frontend/src/shared/navigation/routeContract.ts` and explicitly set `allowReturnTo: true | false` (never auto-authorized).
  2. If the route introduces a new `:param` segment, register its strict validator in `ROUTE_PARAM_VALIDATORS` (`frontend/src/shared/navigation/routeContract.ts`).
  3. ReturnTo path eligibility and static `ALLOWED_UI_ROUTES` membership in `frontend/src/shared/auth/returnTo.ts` are derived automatically from `IMPLEMENTED_ROUTES` (`allowReturnTo: true`); do not maintain a second route allowlist. Only update `ALLOWED_QUERY_PARAMS` in `returnTo.ts` if a new non-sensitive query parameter is explicitly approved.
  4. Wire the route `id` branch in `frontend/src/app/App.tsx` and update the independent route inventory and cross-layer consistency tests in `frontend/tests/routeRegistryAndGuard.test.ts` (alongside `frontend/tests/navigationBoundaries.test.ts`).
  5. **B1 integration status (PR #48):** `portal-endpoint-playground` (`/portal/endpoints/:endpointId/playground`) is integrated in `IMPLEMENTED_ROUTES` with `allowReturnTo: true`, with `ALLOWED_QUERY_PARAMS` (`tab` includes `overview|contract|integration`), and verified continuously by the F09 cross-layer consistency test.

## 9. Agent C Real Runtime Verification Requirements

Formal M2 acceptance requires Agent C to execute real-HTTP Compose Nginx browser qualification using verified OpenAPI contracts and synthetic fixtures covering:

1. **Authorized Source Version & Published Raw Snapshot:** Real ingestion admission (`202` -> `QUEUED` -> `PUBLISHED` -> `result_url`) verifying `snapshot_id` is not treated as published before `PUBLISHED`.
2. **Approved Dataset Builder (`ebm-dataset-builder` `1.0.0` & `2.0.0`):** Real `GET /api/v1/datasets/builders/{id}/versions/{version}` `request_schema` compilation, build submission (`202` + `Idempotency-Key`), and `SUCCEEDED` observation (`result_url`).
3. **Immutable DatasetVersion & Approved Training Recipes (`nn_classifier@1.0.0`, `ebm_poc_replay_v1@1.0.0`):** Real `spec_schema` compilation, EBM Raw JSON fallback validation, `202` admission, nonterminal-to-terminal observation without calling `/cancel`.
4. **Qualified Model Binding, Evaluation, Approval, Technical Contract CLI Publication, and Deployment:** Real readback after non-idempotent approval/deployment and `ACTIVE` + `routed` observation.
5. **Security & Isolation:** Separate tenant principals (`tenant-alpha` vs `tenant-beta`), least-privilege principals (authorized vs unauthorized), live mid-session authorization/visibility loss (`403`/`404`) suppressing cached protected observation state, and verified `var/contracts` OpenAPI artifacts with `provenance_status: "VERIFIED"`.
