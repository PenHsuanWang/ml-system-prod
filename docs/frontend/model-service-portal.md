# Model Service Portal (FE-PR06)

This document describes the implemented **FE-PR06 Model Service Portal** within the Release 1 single-SPA frontend. For Application Shell navigation and capability guard contracts, see [architecture.md](architecture.md). For transport, same-origin proxy boundaries, OpenAPI generation, and volatile session guarantees, see [integration-contract.md](integration-contract.md). For backend technical contract semantics, see [prediction-contract.md](../prediction-contract.md).

> **Qualification Status Note:** FE-PR06 is implemented on stacked feature branch `feature/frontend-model-service-portal` (stacked on Agent A checkpoint `a744f7e63cbbdaa493c79a447c8af67ee70151fa`) as **`FE_PR06_UNQUALIFIED_IMPLEMENTATION`** while FE-PR04 review corrections, M1 real Compose browser acceptance, verified target OpenAPI bundle qualification, and Agent C EBM runtime fixtures remain pending.

## 1. Implemented Routes & Portal Navigation

| Route Pattern | Route ID | Required Gateway Capabilities | View |
| --- | --- | --- | --- |
| `/portal` | `portal-catalog` | `prediction`: `prediction-discovery` | [PortalCatalogPage](../../frontend/src/features/portal/PortalPages.tsx) |
| `/portal/endpoints/:endpointId` | `portal-endpoint-detail` | `prediction`: `prediction-discovery` (`:endpointId` matches `^[a-z][a-z0-9-]{0,63}$`) | [PortalEndpointDetailPage](../../frontend/src/features/portal/PortalPages.tsx) with tabs: Overview (`?tab=overview`), Technical Contract (`?tab=contract`), Playground link, Integration Guide (`?tab=integration`) |
| `/portal/endpoints/:endpointId/playground` | `portal-endpoint-playground` | `prediction`: `prediction-discovery` and `prediction` | [PortalEndpointPlaygroundPage](../../frontend/src/features/portal/PortalPages.tsx) |

Deep-link post-login restoration in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) allowlists `/portal`, `/portal/endpoints/:endpointId` (with optional `tab=overview|contract|integration`), and `/portal/endpoints/:endpointId/playground`, while rejecting API prefixes, traversal, fragments, and sensitive query parameters.

## 2. Public API Operations & Capabilities

All Portal operations execute through the existing same-origin Prediction Gateway proxy (`/gateway`) via [PredictionApiClient](../../frontend/src/api/prediction/client.ts) under the shared volatile memory-only `SessionManager`:

| Browser-Facing Operation | Backend Operation ID | Capability | Retry Policy |
| --- | --- | --- | --- |
| `GET /gateway/api/v1/platform/info` | `platform_info` | Public | Safe GET |
| `GET /gateway/api/v1/platform/capabilities` | `platform_capabilities` | Authenticated | Bounded read retry |
| `GET /gateway/api/v1/prediction/endpoints` | `list_prediction_endpoints` | `prediction-discovery` (`ml:predict`) | Bounded read retry |
| `GET /gateway/api/v1/prediction/endpoints/{endpoint_id}` | `get_prediction_endpoint` | `prediction-discovery` (`ml:predict`) | Bounded read retry |
| `POST /gateway/api/v1/prediction/predict` | `predict` | `prediction` (`ml:predict`) | **Zero automatic retries** |

Prediction-only users with zero Management business capabilities (`management.status === "empty"`) retain full access to the Service Catalog, Endpoint Detail, Technical Contract Inspector, Prediction Playground, and Integration Guide.

## 3. Service Catalog & Opaque Cursor Pagination (FE06-T01)

- **Pagination contract:** Default `limit=25`, bounded selector up to `limit=100`, using opaque HMAC-authenticated cursors (`next_cursor`, 15-minute TTL, scoped to session epoch, tenant, actor, and page limit via [pagination.ts](../../frontend/src/shared/pagination/pagination.ts)). Cursors are never decoded or modified by the client.
- **Empty page continuation:** Pagination recovery controls (`First Page`, `Next Page`) render outside `ResourceTable` so an empty cursor page never hides valid continuation or reset controls.
- **Expired/invalid cursors (HTTP 422):** Presented distinctly with an explicit `Restart from First Page` recovery action.
- **Loaded-page search:** Client-side filtering is explicitly labeled as current-page-only and never claims to search the complete backend catalog or fabricate global totals.
- **Distinct failure & cache protection:** `Empty`, `Forbidden (403)`, `Unavailable (502/503/504/network)`, and `Invalid` states remain distinct. When a refetch returns an error (including `403` after a cached read), previously cached protected endpoint records are immediately hidden.

## 4. Endpoint Detail & Technical Contract Inspection (FE06-T02 / FE06-T03)

- **Separate status semantics:** `route_state` (`active`), `contract_status` (`complete` / `incomplete`), and `readiness` (`unknown`) are displayed separately. Discovery reads SQL routing metadata only and never probes live Serving health; `readiness=unknown` is never rendered as green/healthy and never blocks valid predictions.
- **Tenant visibility:** HTTP `404` on endpoint detail displays a backend-consistent not-found notice without revealing whether the endpoint exists in another tenant.
- **Complete contracts ([TechnicalContractInspector.tsx](../../frontend/src/features/portal/TechnicalContractInspector.tsx)):** Displays contract version/digest, manifest digest, registry backend, input/output schema versions, payload/batch limits, `input_units` (keeping unknown units explicitly `null`), `output_semantics`, `preprocessing`, reviewed `usage`, derived read-only tensor summary, top-level `EndpointDetail.request_example`, and collapsible raw `input_schema` and `output_schema` viewers.
- **Incomplete legacy contracts:** Preserve endpoint discovery, explain that Technical Contract publication is an operator-controlled backend CLI operation (`bootstrap/prediction_contract_cli.py`), disable schema-driven prediction with no Raw JSON bypass, and never synthesize schemas or examples.

## 5. Prediction Eligibility, Schema Validation & EBM Support (FE06-T04 / FE06-T05)

- **Single shared prediction engine:** Both the Model Service Portal and the preserved M1 Integration Spike (`PredictionSpikePanel`) share [predictionController.ts](../../frontend/src/shared/prediction/predictionController.ts), [provenance.ts](../../frontend/src/shared/prediction/provenance.ts), and [predictionSchema.ts](../../frontend/src/shared/schema/predictionSchema.ts).
- **Eligibility gate:** Submission requires an authenticated session, `prediction` capability (`predictionCapabilityGate === "available"`), valid authoritative endpoint detail, complete technical contract with non-null schema and top-level `request_example`, trusted `predict_url`, supported compiled runtime validator, valid JSON + schema + matching `endpoint_id`/`schema_version`, exact serialized UTF-8 byte count `<= max_body_bytes` (capped at 8 MiB), matching draft contract key, `staleState === "fresh"`, and no in-flight submission.
- **Structured Form vs. Raw JSON:** Simple scalar schemas (such as MLP `PredictionRequest`) render schema-driven fields with inline validation errors; complex schemas (such as EBM's 4D spectrogram tensor) fall back automatically to the lossless Raw JSON editor backed by the same fail-closed Ajv Draft 2020-12 validator and strict keyword/pattern allowlist.
- **EBM support & boundaries:** For `ebm-spectrogram-input-v1`, [contractAnalysis.ts](../../frontend/src/features/portal/contractAnalysis.ts) derives a read-only tensor summary directly from `input_schema` and the draft (shape `[7, 4, 9, 31]`, `7,812` finite values per sample, required 7-signal and 4-pad orders, batch limit `1–16`). No browser-side STFT, FDC waveform transformation, model inference, or proprietary fixtures exist in the frontend.

## 6. Prediction Execution, Output, Provenance & Stale Contracts (FE06-T06 / FE06-T07)

- **Explicit execution & safety:** Only explicit clicks on **Run Prediction** dispatch `POST /gateway/api/v1/prediction/predict`. A synchronous in-flight lock prevents duplicate concurrent requests on double-clicks. Predictions are never automatically retried.
- **Workload-aware & generic output ([PredictionOutputView.tsx](../../frontend/src/features/portal/PredictionOutputView.tsx)):** Inspects actual returned output shapes: EBM neural outputs (`mu`, `sigma` as latent-feature standard deviation, `raw_nn_score`, `score_kind`, expandable `latent` array), MLP classification outputs (`class_id`, `label`, `score`, `score_kind="uncalibrated_softmax"`), and a generic key/value fallback plus raw JSON inspection. Uncalibrated scores are never presented as calibrated probabilities or confidence intervals.
- **Provenance & generation changes:** Actual returned `provenance` fields (`endpoint_id`, `deployment_id`, `generation`, `registered_model`, `model_version`, `input_schema_version`, `spec_digest`, `manifest_digest`, `pod_uid`) are compared against the pre-submit discovery identity. If a deployment generation or model identity changes during execution, the prior result remains labeled with its actual executed provenance, submission is blocked, authoritative endpoint detail is refreshed without replaying prediction, failed refreshes stay blocked with retry, and successful refreshes require explicit user review (`Acknowledge Refreshed Contract`) before submitting again.
- **Race fencing:** Rapid endpoint switching, logout, account switching, and component unmount abort in-flight predictions and discard late responses via sequence numbers and session epoch fencing.

## 7. Integration Guide & Scope Boundary (FE06-T08)

[IntegrationGuidePanel.tsx](../../frontend/src/features/portal/IntegrationGuidePanel.tsx) provides copyable, sanitized `curl` and `fetch` snippets grounded in the active `EndpointDetail.predict_url` and synthetic `request_example` (using `@request.json` for large payloads such as EBM). Snippets use explicit `<PLATFORM_ORIGIN>` and `<ACCESS_TOKEN>` placeholders only and never embed active bearer tokens, corporate hostnames, or internal Serving URLs. Formal production machine-to-machine qualification, API key management, and persistent prediction history remain explicitly outside Release 1 scope.

## 8. Cross-Agent Integration & Qualification Dependencies

- **Agent A (Frontend Foundation):** Minimal B1 wiring touched `routeRegistry.ts`, `returnTo.ts`, and `App.tsx`, plus extracted `shared/prediction/predictionController.ts` reused by `PredictionSpikePanel.tsx`. Final integration must reconcile Agent A's FE-PR04 review corrections (router canonicalization, shared `ResourceTable` empty-footer fix, login `returnTo`, capability-aware query conventions) before merging to `master`.
- **Agent C (Runtime Qualification):** Formal FE-PR06 acceptance requires M1 Compose + Nginx qualification, a `VERIFIED` Management + Prediction Gateway OpenAPI contract bundle, real deployed MLP and EBM endpoints with complete contracts, a discoverable incomplete legacy endpoint, prediction-only / management-only / cross-tenant test accounts, and execution of [model-service-portal.spec.ts](../../frontend/e2e/model-service-portal.spec.ts) alongside preserved [integration-spike.spec.ts](../../frontend/e2e/integration-spike.spec.ts) and [application-shell.spec.ts](../../frontend/e2e/application-shell.spec.ts).
