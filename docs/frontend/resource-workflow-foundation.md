# Frontend Resource Workflow Foundation (FE-PR05)

This document specifies the implemented **FE-PR05 Resource Workflow Foundation** built on top of the FE-PR01–FE-PR04 frontend architecture. It provides concrete, self-contained interfaces for **Agent B** (`FE-PR06`–`FE-PR11`) and runtime qualification requirements for **Agent C** without introducing a persisted Project Aggregate, global workflow engine, or new npm dependencies.

For Application Shell routing and presentation primitives, see [architecture.md](architecture.md). For transport, proxy, OpenAPI codegen, and session security contracts, see [integration-contract.md](integration-contract.md).

> **Qualification Status:** `FE_PR05_UNQUALIFIED_IMPLEMENTATION`. Implemented on local branch `feature/frontend-resource-workflow-foundation` (based on `master` `652327b74339b840d0466e6cf3c108f174800e24`). Formal M1/M2 real Compose Nginx browser acceptance and synthetic EBM runtime verification (owned by Agent C) remain pending.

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

- Non-overlapping TanStack Query polling using `executeReadWithRetry` as the single retry owner.
- Hard observation budget timer aborts in-flight status reads locally without ever calling backend `/cancel` or marking timeout as backend job failure.
- `Retry-After` is never shortened and never scheduled at or beyond the remaining observation budget.
- Unknown states stop fail-closed (`stopReason: "unknown_state"`).
- **Authorization-loss defect fixed:** When a subsequent status poll returns `401`, `403`, or `404` (tenant/owner visibility loss), `useBoundedJobObservation` immediately suppresses `detail`, `summary`, `lastObservedIso`, and `timeline`, latches the sanitized error banner, and purges the cached query entry via `queryClient.removeQueries({ queryKey, exact: true })`.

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
| MLP Training Recipe `mlp_v1` (`src/api/ml_schemas.py::TrainingIntent`) | `spec_schema` | `"wrapped_spec"` (validates `SubmitRequest.spec`; outer `{ spec, retry_of_job_id }`) | **Supported** (fixed `recipe`/`schema_version`/`resource_profile_id`/`architecture`, scalar hyperparameters, 1D `hidden_units`) | **Supported** (strict Ajv 2020-12) | Zero regex patterns; zero new keywords |
| EBM Training Recipe `ebm_poc_replay_v1` (`src/api/ml_schemas.py::EBMTrainingIntent`) | `spec_schema` | `"wrapped_spec"` (validates `SubmitRequest.spec`) | **Fallback to Validated Raw JSON** (explicitly flags 2D nested integer arrays `model.config.kernel_sizes` & `strides`) | **Supported** (strict Ajv 2020-12, exact lossless JSON) | Zero regex patterns; zero new keywords; backend Pydantic `@model_validator` cross-field checks (e.g. `len(kernel_sizes) == len(channels)`) remain authoritative |
| Prediction Contracts (`src/api/ml_schemas.py`, `ebm_schemas.py`) | `contract.input_schema` | Existing `predictionSchema.ts` | **Unchanged** (preserved for Agent B `FE-PR06`) | **Unchanged** | Keeps strict single-pattern allowlist (`^[a-z][a-z0-9-]{0,63}$`); rejects Builder patterns |

All existing security limits remain enforced fail-closed (`MAX_SCHEMA_BYTES = 262,144`, `MAX_SCHEMA_NODES = 2,000`, `MAX_SCHEMA_DEPTH = 24`, `MAX_REF_DEPTH = 16`, `MAX_REF_EXPANSIONS = 2,000`, local `#/$defs/...` refs only, cycle detection, unsupported keywords such as `format`/`oneOf`/`anyOf`/`uniqueItems` rejected, finite numbers enforced, UTF-8 byte limit enforced before Ajv).

## 5. Resource Picker & Context Handoff (FE05-T04)

Implemented in [contextHandoff.ts](../../frontend/src/shared/workflow/contextHandoff.ts) and [ResourcePicker.tsx](../../frontend/src/shared/ui/ResourcePicker.tsx), with [LifecycleOverviewPage.tsx](../../frontend/src/features/overview/LifecycleOverviewPage.tsx) refactored to consume the shared URL context parser.

- **Domain-preserving immutable references (`ResourceRef`):** Explicit discriminated union (`SourceVersionRef`, `RawSnapshotRef`, `DatasetVersionRef`, `BuilderVersionRef`, `RecipeVersionRef`, `ModelBindingRef`, `EvaluationResultRef`, `ApprovalRecordRef`, `PredictionEndpointRef`) retaining exact backend identity/digest fields and rejecting mutable `"latest"` dataset versions.
- **Controlled `ResourcePicker`:** Reuses `ResourceTable` (preserving pagination footers on zero-row pages), supports single or multi-select, displays domain-supplied `ResourceEligibility` without inferring eligibility from labels, and never auto-selects `"latest"`.
- **Safe handoff URLs & readback:** `buildValidatedHandoffUrl()` enforces `parseInternalLocation()` + `validateReturnTo()`; `parseUnverifiedContextParams()` always sets `requiresReadbackVerification: true`; `evaluateHandoffReadback()` detects missing/stale (`404`/`403`) or incompatible resources fail-closed.

## 6. Mutation Safety & Idempotency (FE05-T05)

Implemented in [mutationSafety.ts](../../frontend/src/shared/mutation/mutationSafety.ts) and [useSafeMutation.ts](../../frontend/src/shared/mutation/useSafeMutation.ts) directly over [retryPolicy.ts](../../frontend/src/shared/retry/retryPolicy.ts):

- **Synchronous double-submit mutex (`InFlightMutationGuard`):** Blocks duplicate rapid clicks before React state commits and prevents stale execution tokens from unlocking a newer execution.
- **Session-bound `IdempotentIntentTracker`:** Applies `Idempotency-Key` strictly to `ingestion.submit`, `dataset_build.submit`, and `training.submit` (`OPERATION_RETRY_POLICIES[op].usesIdempotencyKey === true`). Preserves the exact original key and canonical payload for permitted replay, issues a fresh key whenever the payload changes, enforces Training's 86,400s default retention without assuming universal TTLs or infinite retention, and clears protected payloads on session/tenant/actor change.
- **Non-idempotent operations:** `source.register`, `source.register_version`, `training.cancel`, `ingestion.cancel`, `model.approve`, `deployment.create`, `deployment.rollback`, and `prediction.predict` never receive `Idempotency-Key` and forbid blind replay after ambiguous timeouts.
- **HTTP 202 vs. completion:** `classifyMutationSuccess()` separates `accepted_async` (`202` with `jobId`/`statusUrl`) from synchronous `completed` (`200`/`201`/`204`).
- **Ambiguous outcome recovery:** Timeouts, network errors, aborts, and `502`/`503`/`504` classify as `"ambiguous"` with operation-specific `recoveryGuidance` rather than falsely claiming failure or success.

## 7. Sanitized Diagnostics & Role Handoff (FE05-T06)

- [diagnostics.ts](../../frontend/src/shared/diagnostics/diagnostics.ts): `buildSanitizedDiagnosticSummary()` and `buildDiagnosticFromApiFailure()` format strictly allowlisted scalar fields (`service`, `operation`, `status`, `code`, `outcome`, `request_id`, `resource_type`, `resource_id`, `observed_at`, `guidance`), redact bearer tokens, secrets, URLs, IP addresses, ports, and stack traces, and never fabricate missing `request_id` values (`request_id=none`). [DiagnosticReference](../../frontend/src/shared/ui/StateViews.tsx) delegates formatting to this builder.
- [RoleHandoffCard.tsx](../../frontend/src/shared/ui/RoleHandoffCard.tsx): Presents cross-role next steps with pinned `ResourceRef` summaries, validated optional destination links, explicit Operator CLI boundary notices (e.g., Technical Contract publication with no browser API), copyable sanitized references, and explicit disclosure that no notification was sent and no credentials are transferred.

## 8. Agent B Integration Handoff Reference

### 8.1 Exported Interface Matrix

| # | Capability | Source Path | Public Exports | Consumers | Key Notes / Limitations |
| --- | --- | --- | --- | --- | --- |
| 1 | Bounded job observation | `frontend/src/shared/observation/useBoundedJobObservation.ts` | `useBoundedJobObservation`, `UseBoundedJobObservationOptions`, `BoundedJobObservationState` | B2, B3, B4, B6 | Built on TanStack Query + `executeReadWithRetry`; purges cache and timeline on 401/403/404 |
| 2 | Domain observation policies | `frontend/src/shared/observation/jobObservation.ts` | `TRAINING_JOB_OBSERVATION_POLICY`, `INGESTION_JOB_OBSERVATION_POLICY`, `DATASET_BUILD_OBSERVATION_POLICY`, `DEPLOYMENT_OBSERVATION_POLICY`, `evaluateBoundedObservationDecision`, `resolveObservationVisibility` | B2, B3, B4, B6 | Verified against backend models; unknown states stop fail-closed |
| 3 | Protected query keys & states | `frontend/src/shared/query/queryConventions.ts` | `PROTECTED_RESOURCE_SCOPES`, `buildScopedProtectedQueryKey`, `buildProtectedResourcePrefix`, `resolveProtectedQueryViewState` | B1–B6 | Scoped by profile, epoch, tenant, actor, service, resource; never turns 403/404 into empty |
| 4 | Targeted invalidation | `frontend/src/shared/query/queryConventions.ts` | `invalidateProtectedScopes`, `purgeProtectedQueryOnAuthLoss` | B2–B6 | Epoch-fenced via `runIfEpochCurrent`; never runs global invalidation |
| 5 | Schema prep & config validation | `frontend/src/shared/schema/configurationSchema.ts` | `prepareConfigurationSchema`, `createConfigDraftFromExample`, `updateConfigDraftField`, `updateConfigDraftRawText`, `evaluateConfigDraft` | B3, B4 | Supports `"direct"` (Builder) & `"wrapped_spec"` (Recipe); cross-field Pydantic validators remain backend-enforced |
| 6 | Structured form editor | `frontend/src/shared/ui/ConfigSchemaEditor.tsx` | `ConfigSchemaEditor` (also via `shared/ui`) | B3, B4 | Fixed `const` fields are read-only; never auto-submits |
| 7 | Validated JSON fallback | `frontend/src/shared/ui/ConfigSchemaEditor.tsx` | `ConfigSchemaEditor` (`Validated Raw JSON` mode) | B3, B4 | Automatic fallback for EBM 2D arrays (`kernel_sizes`, `strides`); strict Ajv validation remains active |
| 8 | Resource selection | `frontend/src/shared/ui/ResourcePicker.tsx` | `ResourcePicker`, `ResourceEligibility` (also via `shared/ui`) | B2–B6 | Preserves empty-page pagination footer; requires domain-supplied eligibility |
| 9 | Immutable resource refs | `frontend/src/shared/workflow/contextHandoff.ts` | `ResourceRef` union, `isValidImmutableResourceRef`, `formatResourceRefSummary` | B2–B6 | Preserves domain-specific digests/versions; rejects `"latest"` dataset versions |
| 10 | Context handoff | `frontend/src/shared/workflow/contextHandoff.ts` | `buildValidatedHandoffUrl`, `parseUnverifiedContextParams`, `buildUpdatedJobSelectionUrl`, `evaluateHandoffReadback` | B2–B6 | Always requires readback verification; never auto-executes next stage |
| 11 | Mutation execution hook | `frontend/src/shared/mutation/useSafeMutation.ts` | `useSafeMutation`, `UseSafeMutationOptions`, `SafeMutationHandle` | B2–B6 | Epoch-fenced, aborts on unmount/session change, supports explicit `invalidationTargets` |
| 12 | Idempotency intent | `frontend/src/shared/mutation/mutationSafety.ts` | `IdempotentIntentTracker`, `generateIdempotencyKey`, `isIdempotentSubmissionOperation` | B2, B3, B4 | Strictly limited to `ingestion.submit`, `dataset_build.submit`, `training.submit` |
| 13 | Duplicate-submit mutex | `frontend/src/shared/mutation/mutationSafety.ts` | `InFlightMutationGuard` | B2–B6 | Synchronous lock independent of React state batching |
| 14 | Outcome classification | `frontend/src/shared/mutation/mutationSafety.ts` | `classifyMutationSuccess`, `classifyMutationFailure`, `getMutationPolicy` | B2–B6 | Separates `202` (`accepted_async`) from `completed` and `ambiguous` |
| 15 | Sanitized diagnostics & role handoff | `frontend/src/shared/diagnostics/diagnostics.ts`, `frontend/src/shared/ui/RoleHandoffCard.tsx` | `buildSanitizedDiagnosticSummary`, `buildDiagnosticFromApiFailure`, `RoleHandoffCard`, `DiagnosticReference` | B1–B6 | Strict field allowlist + secret/host redaction; explicit Operator CLI boundary |

### 8.2 Minimal Usage Pattern (e.g., B3 Dataset Build / B4 Training Submission)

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

// 2. Wire safe mutation with synchronous double-submit protection & targeted invalidation
const mutation = useSafeMutation({
  session,
  queryCache: runtime.queryCache,
  service: "management",
  operation: "training.submit",
  executeRequest: (body, ctx) => submitTrainingJob(body, ctx.idempotencyKey!, ctx.signal),
  extractAsyncHandle: (res) => ({ jobId: res.job_id, statusUrl: res.status_url }),
  invalidationTargets: [PROTECTED_RESOURCE_SCOPES.trainingJobs],
});

// 3. After HTTP 202 accepted_async, observe with domain policy
const obs = useBoundedJobObservation({
  session,
  service: "management",
  resourceKey: "training-job-detail",
  resourceId: mutation.outcome.kind === "accepted_async" ? mutation.outcome.jobId : null,
  policy: TRAINING_JOB_OBSERVATION_POLICY,
  readStatus: ({ resourceId, advertisedStatusUrl, signal, timeoutMs }) =>
    runtime.managementClient.getTrainingJob(resourceId, { signal, timeoutMs, advertisedUrl: advertisedStatusUrl }),
});
```

### 8.3 Agent B Consumer Mapping

- **B1 / Portal (`FE-PR06`):** Preserved `predictionSchema.ts` exports & single-pattern allowlist, `buildSanitizedDiagnosticSummary()`, `DiagnosticReference`, `PROTECTED_RESOURCE_SCOPES.portalEndpoints`.
- **B2 / Ingestion (`FE-PR07`):** `ResourcePicker` (sources), `SourceVersionRef`/`RawSnapshotRef`, `useSafeMutation` (`ingestion.submit`, `source.register`, `ingestion.cancel`), `useBoundedJobObservation` (`INGESTION_JOB_OBSERVATION_POLICY`).
- **B3 / Dataset (`FE-PR08`):** `ResourcePicker` (multi-select snapshots), `prepareConfigurationSchema` (`"direct"`), `ConfigSchemaEditor`, `useSafeMutation` (`dataset_build.submit`), `useBoundedJobObservation` (`DATASET_BUILD_OBSERVATION_POLICY`).
- **B4 / Training (`FE-PR09`):** `ResourcePicker` (datasets/recipes), `prepareConfigurationSchema` (`"wrapped_spec"`), `ConfigSchemaEditor` (MLP structured + EBM Raw JSON fallback), `useSafeMutation` (`training.submit`, `training.cancel`), `useBoundedJobObservation` (`TRAINING_JOB_OBSERVATION_POLICY`).
- **B5 / Governance (`FE-PR10`):** `ModelBindingRef`/`EvaluationResultRef`/`ApprovalRecordRef`, `ConfirmDialog`, `useSafeMutation` (`model.approve`, no blind replay), `RoleHandoffCard` (Operator CLI Technical Contract publication boundary).
- **B6 / Deployment (`FE-PR11`):** `ApprovalRecordRef`/`PredictionEndpointRef`, `useSafeMutation` (`deployment.create`, `deployment.rollback`, no blind replay), `useBoundedJobObservation` (`DEPLOYMENT_OBSERVATION_POLICY`).

## 9. Agent C Real Runtime Verification Requirements

Formal M2 acceptance requires Agent C to execute real-HTTP Compose Nginx browser qualification using verified OpenAPI contracts and synthetic fixtures covering:

1. **Authorized Source Version & Published Raw Snapshot:** Real ingestion admission (`202` -> `QUEUED` -> `PUBLISHED` -> `result_url`) verifying `snapshot_id` is not treated as published before `PUBLISHED`.
2. **Approved Dataset Builder (`ebm-dataset-builder` `1.0.0` & `2.0.0`):** Real `GET /api/v1/datasets/builders/{id}/versions/{version}` `request_schema` compilation, build submission (`202` + `Idempotency-Key`), and `SUCCEEDED` observation (`result_url`).
3. **Immutable DatasetVersion & Approved Training Recipes (`mlp_v1`, `ebm_poc_replay_v1`):** Real `spec_schema` compilation, EBM Raw JSON fallback validation, `202` admission, nonterminal-to-terminal observation without calling `/cancel`.
4. **Qualified Model Binding, Evaluation, Approval, Technical Contract CLI Publication, and Deployment:** Real readback after non-idempotent approval/deployment and `ACTIVE` + `routed` observation.
5. **Security & Isolation:** Separate tenant principals (`tenant-alpha` vs `tenant-beta`), least-privilege principals (authorized vs unauthorized), live mid-session authorization/visibility loss (`403`/`404`) suppressing cached protected observation state, and verified `var/contracts` OpenAPI artifacts with `provenance_status: "VERIFIED"`.
