# Model Registry & Governance (FE-PR10)

Use the [Model Delivery walkthrough](model-delivery-experience.md#review-a-registered-model) for the compact registry, evidence sections and approval task.

FE-PR10 provides governed discovery, immutable model binding inspection, published inference contract and reviewed usage inspection, authorization-sensitive lineage tracing, persisted evaluation evidence review, explicit environment-specific human approval, safe non-idempotent approval recovery, and immutable Deployment Workspace handoff. The Management API remains authoritative for model registration, artifact integrity, evaluation policy decisions, approval authorization, and approval persistence.

> **Qualification Status:** `FE_PR10_UNQUALIFIED_IMPLEMENTATION` — source implementation, domain/API unit tests, mounted React 19 `<StrictMode>` regression tests, and Playwright profile discovery are verified locally; formal real-runtime Compose/Nginx browser qualification (`PLAYWRIGHT_E2E_PROFILE=model-governance-mvp`) and integrated B2–B5 acceptance remain separate Agent C runtime qualification activities.

## 1. Routes, Capabilities, and Permission Boundaries

| Route | Route ID | Capability / Permission Gate | Component |
| --- | --- | --- | --- |
| `/studio/models` | `studio-models` | Management capability `model-registry` (`ml:model:read`) | [ModelRegistryPage.tsx](../../frontend/src/features/model-registry/ModelRegistryPage.tsx) |
| `/studio/models/:bindingId` | `studio-model-binding` | Management capability `model-registry` (`ml:model:read`); `:bindingId` validated by `assertValidDatasetKey` | [ModelBindingDetail.tsx](../../frontend/src/features/model-registry/ModelBindingDetail.tsx) |

- **Capability vs. approval permission boundary:** The Management `model-registry` capability advertised by `GET /mgmt/api/v1/platform/capabilities` maps exclusively to `ml:model:read` (no `model-approve` capability exists). Approval submission availability additionally inspects the current principal's `permissions` from `GET /mgmt/api/v1/identity/me` for `ml.model.approve` (or colon-scoped `ml:model:approve`).
- **UI readback gates vs. backend API preconditions:** On the backend (`POST /api/v1/model_registry/bindings/{binding_id}/approvals`), authorization checks `ml:model:approve` directly without requiring `ml:model:read` on the POST handler itself. For this reviewed UI workflow, FE-PR10 requires both authorized evidence readback (`ml:model:read`, exact binding detail, verified `binding_digest`, and verified `APPROVED_BY_POLICY` evaluation) and `ml:model:approve` before enabling submission.
- **Route guards and deep links:** Both routes are registered in [routeRegistry.ts](../../frontend/src/app/routeRegistry.ts) with `allowReturnTo: true` and mirrored in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts). All deep-link references perform fresh authoritative readback (`refetchOnMount: "always"`). When a principal holds `ml.model.read` / `ml:model:read` but Management does not advertise `model-registry`, the UI renders `UnavailableState` rather than `ForbiddenState`; prediction-only principals without `ml:model:read` render `ForbiddenState`.

## 2. Management API Inventory

All operations target the existing same-origin `/mgmt` proxy prefix (`/mgmt/api/v1/...`) via [client.ts](../../frontend/src/api/management/client.ts):

| Method & Operation Path | Governance Role |
| --- | --- |
| `GET /api/v1/model_registry/bindings` | Bounded paginated binding discovery (`limit` 1..100 default `25`, `offset` 0..1,000,000, exact `registered_name` and `model_version` filters). Returns `BindingSummary` including `binding_digest`. |
| `GET /api/v1/model_registry/models/{name}` | Exact authoritative model family version count (`registered_name`, `version_count`). |
| `GET /api/v1/model_registry/bindings/{binding_id}` | Exact immutable binding detail (`binding_id`, `registered_name`, `model_version`, `manifest_digest` — omits `binding_digest`). |
| `GET /api/v1/model_registry/bindings/{binding_id}/contract` | Published technical contract (`PublicTechnicalContract`), `contract_digest`, reviewed `usage`, `usage_revision`, and `status` (`complete` \| `incomplete`). |
| `GET /api/v1/model_registry/bindings/{binding_id}/lineage` | Authorization-sensitive model lineage (`run_id`, `status` `complete` \| `incomplete`, nullable `training`, nullable `dataset`). |
| `GET /api/v1/model_registry/bindings/{binding_id}/evaluation-results` | Paginated persisted evaluation evidence (newest recorded SQL evidence first, allowlisted metric projection). |
| `GET /api/v1/model_registry/bindings/{binding_id}/approvals` | Paginated immutable environment-specific approval history (newest first; intentionally omits `approver_id` and `tenant_id`). |
| `POST /api/v1/model_registry/bindings/{binding_id}/approvals` | Explicit non-idempotent approval creation (`{ evaluation_id, environment }`, HTTP `201 Created`, **no** `Idempotency-Key` header). |

Legacy unbounded `/models`, `/models/{name}/versions`, and `/evaluations` endpoints and the name/version approval alias are intentionally not used.

## 3. Binding Summary vs. Detail, Digest Resolution, and B4 Handoff

- **Exact binding digest resolution:** `GET /api/v1/model_registry/bindings/{binding_id}` returns only 4 public fields and omits `binding_digest`. [ModelBindingDetail.tsx](../../frontend/src/features/model-registry/ModelBindingDetail.tsx) never fabricates a `binding_digest`, never hashes the 4 detail fields, and never substitutes `manifest_digest`. Instead, it queries `GET /api/v1/model_registry/bindings` with exact `registered_name` and `model_version` filters under bounded pagination, locates the exact `binding_id`, and verifies `registered_name`, `model_version`, and `manifest_digest` match before establishing `binding_digest`. If unavailable or inconsistent, actions requiring a verified `binding_digest` (approval and B6 handoff) remain blocked.
- **No implicit latest model:** Collection ordering is lexical (`registered_name`, `model_version`, `binding_id`). Semantic version order and global counts are never inferred.
- **B4 Model Registry handoff:** [ModelRegistryPage.tsx](../../frontend/src/features/model-registry/ModelRegistryPage.tsx) accepts pasted copyable `kind=model_binding` references from B4 (`TrainingEvidence.tsx`), treats them as unverified, performs fresh authorized readback of `GET /bindings/{binding_id}` (and filtered `GET /bindings` when `binding_digest` is supplied), verifies every supplied field, and blocks selection on any identity or digest mismatch. [TrainingEvidence.tsx](../../frontend/src/features/training/TrainingEvidence.tsx) also links verified bindings to `/studio/models/:bindingId`.

## 4. Published Technical Contract & Reviewed Usage Semantics

[ModelContractPanel.tsx](../../frontend/src/features/model-registry/ModelContractPanel.tsx) reuses B1's `TechnicalContractBody` and `deriveTensorContractSummary` ([TechnicalContractInspector.tsx](../../frontend/src/features/portal/TechnicalContractInspector.tsx), [contractAnalysis.ts](../../frontend/src/features/portal/contractAnalysis.ts)) to render both MLP and EBM contracts without introducing a second schema renderer:

- Preserves partial contract semantics from `GovernanceDiscoveryService.contract()`: when a digest-verified technical contract (`contract` + `contract_digest`) exists without verified reviewed usage (`usage=null`, `usage_revision=null`), overall `status` remains `incomplete` while verified technical metadata is preserved and displayed truthfully without fabricating usage or units.
- Distinguishes an absent technical contract (`contract=null`) from an incomplete usage review.
- Enforces **"Registry is not serving"**: `request_example` is read-only and never executable against any serving URL. No artifact paths, storage credentials, or MLflow URLs are exposed.

## 5. Authorization-Sensitive Model Lineage

[ModelLineagePanel.tsx](../../frontend/src/features/model-registry/ModelLineagePanel.tsx) uses B5's own `"complete" | "incomplete"` lineage contract:

- Displays `run_id` strictly as an authorized returned identifier without manufacturing MLflow URLs.
- Truthfully renders legitimate partial projections (e.g., training origin present when job owner / `ml:jobs:read_all` holds, dataset origin `null` when `ml:train`/`ml:dataset:read` is absent) without falsely claiming a data integrity defect.
- On complete-to-incomplete transitions (e.g., revoked upstream visibility), immediately removes previously rendered training/dataset details and upstream links without reconstructing missing lineage from older B3/B4 local state.
- Provides non-mutating `<AppLink>` navigation to B4 Training Job Detail (`/studio/training/jobs/:jobId`) and B3 Dataset Version Detail (`/studio/datasets/:datasetId/versions/:datasetVersion`), where each destination independently authorizes its resource.

## 6. Persisted Evaluation Evidence & Explicit Selection

[ModelEvaluationsPanel.tsx](../../frontend/src/features/model-registry/ModelEvaluationsPanel.tsx) enforces:

- Exact validation of `model_binding_id`, `manifest_digest`, `dataset_digest`, `report_digest`, finite/boolean/null metric values, and unique `evaluation_id` per page.
- Explicit metric projection disclaimer: `metrics` is an allowlisted projection and is never hashed against `report_digest`; missing `null` metrics render as `null (missing)` and are never converted to `0`; no browser-side evaluation or policy recomputation is performed.
- Explicit human selection: newest passing results are never auto-selected, and historical rejected results remain visible. Only `APPROVED_BY_POLICY` is approval-eligible; unknown or rejected decisions are preserved verbatim.
- The Studio compares the evaluation dataset digest with the authorized dataset lineage. A confirmed mismatch blocks approval and handoff. An authorized incomplete lineage response can support review without establishing a dataset digest match.
- Authorized pagination can retain evaluation evidence from earlier pages. While a read is pending, the Studio withholds actions that depend on that evidence. A failed, invalid, forbidden or invisible response clears accumulated evaluation evidence and its selection for that binding. Restoring the reference requires fresh authorized readback.

## 7. Explicit Human Approval, Non-Idempotent Safety & Recovery

[ModelApprovalsPanel.tsx](../../frontend/src/features/model-registry/ModelApprovalsPanel.tsx) and shell-mounted [approvalMutation.tsx](../../frontend/src/features/model-registry/approvalMutation.tsx) enforce:

- **Explicit environment and confirmation.** Choose `dev`, `staging` or `prod`. Opening and submitting confirmation use the same preconditions. Review pins the binding name, version, ID and digests, the evaluation ID, report and dataset digests, policy and decision, the target environment and session authority. Changed evidence, lost authority or a pending or failed required refresh closes the confirmation. Approval records deployment authorization for the reviewed environment.
- **HTTP 201 acknowledgement.** Verify the returned creation identity and approver. Mark history readback verified only when approval ID, binding ID, evaluation ID, report digest, binding digest and environment all match the 201 response. A contradictory row is reported as inconsistent. The creation acknowledgement remains available when the record is outside the loaded history page. Cache invalidation targets approval collections.
- **Non-idempotent mutation safety (`model.approve`):** Uses `useSafeMutation()` with `allowAutoRetry=false` and `usesIdempotencyKey=false`. Never sends an `Idempotency-Key` header and never auto-replays. Synchronous double-submit guard prevents duplicate POSTs.
- **Shell-mounted recovery & attribution boundaries:** Transport timeouts, network interruptions, `5xx`, invalid JSON, and HTTP `201` responses with mismatched identity retain an unresolved approval intent across ordinary SPA route transitions and block competing approvals. Recovery reads bounded `GET /bindings/{binding_id}/approvals` history, explicitly labeling matching records as unattributed candidate evidence (because `ApprovalRecord` omits `approver_id` and concurrent users may create equivalent approvals) and noting that absence on a page does not prove non-creation. Authorization loss (`403` or missing `model-registry`) suppresses protected recovery evidence and blocks closure until fresh authorized readback succeeds. Reviewed closure is tied to the exact unresolved intent, session authority and authorized history response. Refresh, pagination, a changed response or a failed read invalidates the open dialog. Review and explicitly confirm closure again after fresh readback. Closure sends no POST. Logout or principal/epoch change clears in-memory state immediately (no browser storage persistence); operators should inspect durable approval history after an interrupted session.

## 8. Approval History & Deployment Workspace Handoff (FE10-T08)

- Approval history displays each environment separately (`dev`, `staging`, `prod`) without collapsing into one global `Approved` badge, and provides no edit, delete, revoke, or automatic stage-promotion controls.
- Selecting an approval verifies `model_binding_id`, `binding_digest`, `evaluation_id`, `report_digest`, and the matching `APPROVED_BY_POLICY` evaluation. Handoff requires a current authorized lineage response. An authorized incomplete response can support handoff when there is no confirmed dataset digest mismatch. A pending, forbidden, invalid or failed lineage read withholds handoff until fresh authorized lineage is available.
- Loss of evaluation or approval-history visibility clears the affected selection. A history row with contradictory immutable evidence also clears the selection, even when later pages omit the row. Fresh matching evidence and an explicit selection can restore handoff.
- Verified approvals emit an immutable 3-reference [RoleHandoffCard](../../frontend/src/shared/ui/RoleHandoffCard.tsx) bundle (`ModelBindingRef`, `EvaluationResultRef`, `ApprovalRecordRef`) with full untruncated identifiers and digests for the [Deployment Workspace](deployment-requalification.md). Operators with deployment permission can open the rollout review and paste that bundle. The destination reads the evidence again before any explicit submission.

## 9. Runtime Qualification Prerequisites (Agent C Handoff)

The isolated `model-governance-mvp` Playwright profile ([model-governance-qualification.spec.ts](../../frontend/e2e/model-governance-qualification.spec.ts)) preserves `m1`, `ebm-mvp`, `all`, `ingestion-mvp`, `dataset-build-mvp`, and `training-mvp` unchanged and fails closed when mandatory fixtures are absent.

Reusing C2 assets ([ebm-public-api-acceptance.md](../ebm-public-api-acceptance.md), [ebm-public-api.compose.yaml](../../scripts/fixtures/ebm-public-api.compose.yaml), [ebm_public_api.py](../../scripts/fixtures/ebm_public_api.py), [run_ebm_public_api_e2e.py](../../scripts/run_ebm_public_api_e2e.py)):

1. Disposable actual Management API behind the [frontend Nginx overlay](../../compose.ml.frontend.yaml), Identity, SQL, and verified Management + Gateway OpenAPI artifacts.
2. Enrolled acceptance principals covering model reader (`ml:model:read`), model approver (`ml:model:read` + `ml:model:approve`), restricted-lineage reader, and prediction-only principal.
3. Actual registered synthetic EBM model binding (produced by B4 or C2) with persisted `APPROVED_BY_POLICY` evaluation evidence, exact `manifest_digest`, `binding_digest`, and `report_digest`.
4. Disposable target approval environment (`staging` or `dev`; never production).

Required environment variables (fail-closed):

- `PLAYWRIGHT_BASE_URL`
- `GOVERNANCE_TENANT`, `GOVERNANCE_USER`, `GOVERNANCE_PASSWORD`
- `GOVERNANCE_BINDING_ID`, `GOVERNANCE_REGISTERED_NAME`, `GOVERNANCE_MODEL_VERSION`
- `GOVERNANCE_MANIFEST_DIGEST`, `GOVERNANCE_BINDING_DIGEST`
- `GOVERNANCE_EVALUATION_ID`, `GOVERNANCE_REPORT_DIGEST`
- Optional: `GOVERNANCE_APPROVAL_ENVIRONMENT` (defaults to `staging`; must be `dev` or `staging`)

```bash
cd frontend
PLAYWRIGHT_E2E_PROFILE=model-governance-mvp npx playwright test --list
PLAYWRIGHT_E2E_PROFILE=model-governance-mvp npx playwright test
```

## 10. Deferred Scope

Out of scope for FE-PR10 (deferred to B6 / FE-PR11 or operator-controlled backend workflows): deployment creation/rollback, logical endpoint registration, route activation, serving health probes, model serving, contract/usage CLI publication, model upload/registration, MLflow API proxy, approval revocation/deletion/editing, and browser-side evaluation execution.
