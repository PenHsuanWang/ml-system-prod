# Model Service Portal (FE-PR06)

This document describes the implemented **FE-PR06 Model Service Portal** within the Release 1 single-SPA frontend. For Application Shell navigation and capability guard contracts, see [architecture.md](architecture.md). For transport, same-origin proxy boundaries, OpenAPI generation, and volatile session guarantees, see [integration-contract.md](integration-contract.md). For backend technical contract semantics, see [prediction-contract.md](../prediction-contract.md).

> **Qualification Status Note:** FE-PR06 is implemented on feature branch `feature/frontend-model-service-portal` integrated with hardened `master` (`652327b74339b840d0466e6cf3c108f174800e24`, including merged PR #46 / FE-PR04 hardened shell `2ab36f96d514e4f0f6046a1c675385f882bd192e`) as **`FE_PR06_UNQUALIFIED_IMPLEMENTATION`** while M1 real Compose browser acceptance, verified target OpenAPI bundle qualification, and Agent C EBM runtime fixtures remain pending.

## 1. Implemented Routes & Portal Navigation

| Route Pattern | Route ID | Required Gateway Capabilities | View |
| --- | --- | --- | --- |
| `/portal` | `portal-catalog` | `prediction`: `prediction-discovery` | [PortalCatalogPage](../../frontend/src/features/portal/PortalPages.tsx) |
| `/portal/endpoints/:endpointId` | `portal-endpoint-detail` | `prediction`: `prediction-discovery` (`:endpointId` matches `^[a-z][a-z0-9-]{0,63}$`) | [PortalEndpointDetailPage](../../frontend/src/features/portal/PortalPages.tsx) with tabs: Overview (`?tab=overview`), Technical Contract (`?tab=contract`), Playground link, Integration Guide (`?tab=integration`) |
| `/portal/endpoints/:endpointId/playground` | `portal-endpoint-playground` | `prediction`: `prediction-discovery` and `prediction` | [PortalEndpointPlaygroundPage](../../frontend/src/features/portal/PortalPages.tsx) |

Deep-link post-login restoration in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts) allowlists `/portal`, `/portal/endpoints/:endpointId` (with optional `tab=overview|contract|integration`), and `/portal/endpoints/:endpointId/playground`, while preserving unconditional post-login validation (`resolvePostLoginDestination`) and post-logout resource path sanitization (`resolvePostLogoutDestination`). Route dispatch in [App.tsx](../../frontend/src/app/App.tsx) validates extracted `endpointId` parameters at runtime without unsafe non-null assertions.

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
- **Empty page continuation:** Pagination controls (`First Page`, `Next Page`) pass into `ResourceTable`'s footer slot (which preserves footers on zero-row pages) and remain rendered when loaded-page filtering yields zero rows.
- **Expired/invalid cursors (HTTP 422):** Presented distinctly with an explicit `Restart from First Page` recovery action.
- **Loaded-page search:** Client-side filtering is explicitly labeled as current-page-only and never claims to search the complete backend catalog or fabricate global totals.
- **Capability gating & cache protection:** `PortalCatalogPage` gates queries on `prediction-discovery` capability and keeps `Empty`, `Forbidden (403)`, `Unavailable (502/503/504/network)`, and `Invalid` states distinct. When capability is lost or a refetch returns `403`, previously cached protected endpoint records are immediately suppressed.

## 4. Endpoint Detail & Technical Contract Inspection (FE06-T02 / FE06-T03)

- **Separate status semantics:** `route_state` (`active`), `contract_status` (`complete` / `incomplete`), and `readiness` (`unknown`) are displayed separately. Discovery reads SQL routing metadata only and never probes live Serving health; `readiness=unknown` is never rendered as green/healthy and never blocks valid predictions.
- **Tenant visibility:** HTTP `404` on endpoint detail displays a backend-consistent not-found notice without revealing whether the endpoint exists in another tenant.
- **Complete contracts ([TechnicalContractInspector.tsx](../../frontend/src/features/portal/TechnicalContractInspector.tsx)):** Displays contract version/digest, manifest digest, registry backend, input/output schema versions, payload/batch limits, `input_units` (keeping unknown units explicitly `null`), `output_semantics`, `preprocessing`, reviewed `usage`, derived read-only tensor summary, top-level `EndpointDetail.request_example`, and collapsible raw `input_schema` and `output_schema` viewers.
- **Incomplete legacy contracts:** Preserve endpoint discovery, explain that Technical Contract publication is an operator-controlled backend CLI operation (`bootstrap/prediction_contract_cli.py`), disable schema-driven prediction with no Raw JSON bypass, and never synthesize schemas or examples.

## 5. Prediction Eligibility, Schema Validation & EBM Support (FE06-T04 / FE06-T05)

- **Single shared prediction engine:** Both the Model Service Portal and the preserved M1 Integration Spike (`PredictionSpikePanel`) share [predictionController.ts](../../frontend/src/shared/prediction/predictionController.ts), [provenance.ts](../../frontend/src/shared/prediction/provenance.ts), and [predictionSchema.ts](../../frontend/src/shared/schema/predictionSchema.ts). The controller uses a React `<StrictMode>`-safe `activate()` / `deactivate()` lifecycle that preserves `useSyncExternalStore` subscriptions across dev-mode effect replay while aborting in-flight requests on cleanup and final unmount.
- **Eligibility gate:** Submission requires an authenticated session, `prediction` capability (`predictionCapabilityGate === "available"`), valid authoritative endpoint detail, complete technical contract with non-null schema and top-level `request_example`, trusted `predict_url`, supported compiled runtime validator, valid JSON + schema + matching `endpoint_id`/`schema_version`, exact serialized UTF-8 byte count `<= max_body_bytes` (capped at 8 MiB), matching draft contract key, `staleState === "fresh"`, and no in-flight submission.
- **Structured Form vs. Raw JSON:** Simple scalar schemas (such as MLP `PredictionRequest`) render schema-driven fields with inline validation errors; complex schemas (such as EBM's 4D spectrogram tensor) fall back automatically to the lossless Raw JSON editor backed by the same fail-closed Ajv Draft 2020-12 validator and strict keyword/pattern allowlist.
- **Fixed vs. variable tensor summaries ([contractAnalysis.ts](../../frontend/src/features/portal/contractAnalysis.ts)):** Fixed per-sample dimensions (such as EBM `[7, 4, 9, 31]`, `7,812` finite values per sample) are reported only when the runtime schema establishes `minItems === maxItems` on every axis. Variable or unbounded axes are displayed as explicit ranges/bounds or `unknown`, and first-sample inspection flags irregular/ragged nested arrays (`uniform: false`) while preserving the runtime JSON Schema validator as the authoritative gate. No browser-side STFT, FDC waveform transformation, model inference, or proprietary fixtures exist in the frontend.

## 6. Prediction Execution, Output, Provenance & Stale Contracts (FE06-T06 / FE06-T07)

- **Explicit execution & safety:** Only explicit clicks on **Run Prediction** dispatch `POST /gateway/api/v1/prediction/predict`. A synchronous in-flight lock prevents duplicate concurrent requests on double-clicks. Predictions are never automatically retried.
- **Contract-grounded workload output ([PredictionOutputView.tsx](../../frontend/src/features/portal/PredictionOutputView.tsx)):** EBM (`mu`, `sigma` as latent-feature standard deviation, `raw_nn_score`, expandable `latent` array) and MLP (`class_id`, `label`, `score`) interpretations are selected only when authoritative contract metadata (`output_schema_version`, `input_schema_version`, or documented `output_semantics`) identifies the workload. Unrelated workloads always use the generic key/value table and raw JSON inspector. Missing `score_kind` values are never synthesized and render explicitly as `not reported`. Uncalibrated scores are never presented as calibrated probabilities or confidence intervals.
- **Authorization & visibility loss isolation:** Confirmed authorization denial (`403`), endpoint invisibility (`404`), or loss of `prediction-discovery` capability immediately aborts in-flight predictions, fences late responses, and clears protected draft and execution state so revoked results never reappear on subsequent recovery. Temporary service unavailability (`502`/`503`/`504`/network) hides unavailable detail and blocks submission without erasing authorized prior execution provenance.
- **Stale-contract refresh & recovery:** When response provenance differs from pre-submit discovery identity, the prior result stays labeled with its actual executed provenance, submission is blocked, and authoritative endpoint detail is refreshed without replaying prediction. If refresh fails transiently, an accessible recovery banner and outer page refresh route through a single stale-refresh recovery action that transitions directly from `refresh_failed` to `awaiting_review` on success and requires explicit user acknowledgment (`Acknowledge Refreshed Contract`) before submitting again.

## 7. Integration Guide & Scope Boundary (FE06-T08)

[IntegrationGuidePanel.tsx](../../frontend/src/features/portal/IntegrationGuidePanel.tsx) generates copyable, POSIX shell-escaped (`--data-raw '...'` with `'\''` escaping, or `--data-binary @request.json` for large/multiline payloads such as EBM) `curl` and `fetch` examples strictly from published complete contracts and `EndpointDetail.request_example`. Incomplete legacy contracts disable runnable snippets entirely and document the operator-controlled CLI publication boundary (`bootstrap/prediction_contract_cli.py`). Snippets use explicit `<PLATFORM_ORIGIN>` and `<ACCESS_TOKEN>` placeholders only and never embed active bearer tokens, corporate hostnames, or internal Serving URLs. Formal production machine-to-machine qualification, API key management, and persistent prediction history remain outside Release 1 scope.

## 8. Cross-Agent Integration & Qualification Dependencies

- **Agent A (Frontend Foundation):** Hardened FE-PR04 (`2ab36f96d514e4f0f6046a1c675385f882bd192e`, merged in PR #46 at `652327b74339b840d0466e6cf3c108f174800e24`) is integrated into this branch with all seven A1 review corrections preserved. Remaining shared dependency is optional FE-PR05 alignment if Agent A later standardizes shared hooks (`shared/prediction/predictionController.ts`).
- **Agent C (Runtime Qualification):** Formal FE-PR06 acceptance requires M1 Compose + Nginx qualification, a `VERIFIED` Management + Prediction Gateway OpenAPI contract bundle, real deployed MLP and EBM endpoints (`PORTAL_EBM_ENDPOINT_ID` with `PORTAL_REQUIRE_EBM=1`) with complete contracts, a discoverable incomplete legacy endpoint, prediction-only / management-only / cross-tenant test accounts, and execution of [model-service-portal.spec.ts](../../frontend/e2e/model-service-portal.spec.ts) (`B1-E2E-MLP` and `B1-E2E-EBM` reported separately) alongside preserved [integration-spike.spec.ts](../../frontend/e2e/integration-spike.spec.ts) and [application-shell.spec.ts](../../frontend/e2e/application-shell.spec.ts).
