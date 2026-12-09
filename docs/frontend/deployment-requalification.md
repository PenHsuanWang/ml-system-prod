# Deployment & Requalification (FE-PR11)

The Deployment Workspace lets an operator review an approved immutable model, request a rollout or historical rollback, and verify the resulting SQL route. Management admits requests and Control prepares Serving and activates routes. The existing Prediction Portal performs the independent Gateway read and any explicitly submitted prediction.

## Routes and authority

| SPA route | Purpose |
| --- | --- |
| `/studio/deployments` | Browse fixed generations with endpoint, state, and approval-environment filters |
| `/studio/deployments/endpoints` | Browse logical endpoints and current assignments |
| `/studio/deployments/endpoints/:endpointId` | Inspect one route, bounded generation history, and unresolved mutation recovery |
| `/studio/deployments/:deploymentId` | Inspect and observe a generation, read audit evidence, and select a rollback target |
| `/studio/deployments/new` | Review a B5 governance bundle and an exact endpoint before submitting a rollout |

The Management read routes accept the advertised `deployment-read` or `deployment-submit` capabilities, backed by `ml:deployment:read` or `ml:deploy`. Both mutations require `ml:deploy`. The reviewed rollout also requires `ml:model:read` for current governance evidence. Deployment inspection and historical rollback work with appropriate deployment permissions independently of registry access. Gateway discovery and inference are governed by the separate `prediction-discovery` and `prediction` capabilities, backed by `ml:predict`.

## HTTP contracts

| Same-origin service | Operation | Evidence or action |
| --- | --- | --- |
| `/mgmt/api/v1` | `GET /deployments`, `GET /deployments/{deployment_id}` | Page of fixed versions and exact persisted detail |
| `/mgmt/api/v1` | `GET /deployments/endpoints`, `GET /deployments/endpoints/{endpoint_id}`, `GET /deployments/endpoints/{endpoint_id}/history` | SQL assignments and descending generation history |
| `/mgmt/api/v1` | `GET /deployments/{deployment_id}/events` | Bounded, increasing audit order for persisted `deployment.create` evidence |
| `/mgmt/api/v1` | `GET /model_registry/bindings`, `GET /model_registry/bindings/{binding_id}`, plus `/lineage`, `/evaluation-results`, and `/approvals` on exact binding | Fresh registry qualification |
| `/mgmt/api/v1` | `POST /deployments` | Request a generation using only `endpoint_id`, `model_binding_id`, and `approval_id` |
| `/mgmt/api/v1` | `POST /deployments/{deployment_id}/rollback` | Request a new generation from a selected historical generation, with an empty request body |
| `/gateway/api/v1` | `GET /prediction/endpoints`, `GET /prediction/endpoints/{endpoint_id}`, `POST /prediction/predict` | Authorized endpoint discovery and explicitly submitted B1 prediction |

Lists use explicit offset pagination, with 25 rows per default page and a backend limit of 100. The workspace shows the loaded page. Route assignment uses `active`, `unassigned`, or `inconsistent`. Management may withhold the assignment identity on an inconsistent route. A generation's resource-release flag records SQL evidence.

## Review and admission

The rollout wizard presents **Verify governance**, **Inspect endpoint** and **Review & submit**. Use **Continue to endpoint** after exact governance verification and **Continue to review** after inspecting consistent route/history evidence. [Model Delivery walkthrough](model-delivery-experience.md#review-and-observe-a-rollout)

1. Copy the multiline binding, evaluation, and approval references from [Model Registry & Governance](model-registry-governance.md). Paste the entire bundle and read the evidence. The UI verifies exact binding metadata and the digest from filtered binding discovery, passing evaluation and report, approval and environment, and current authorized lineage. Authorized incomplete lineage is supported when no dataset conflict has been confirmed. After a confirmed mismatch, review stays blocked until current authorized lineage and the exact approval evidence agree. Pending, failed, forbidden, or omitted evidence cannot resolve a conflict.
2. Explicitly enter the existing or new logical endpoint. When both endpoint and history reads return 404, Management has exposed no visible assignment. Admission remains authoritative for that endpoint. The Management contract enforces its configured environment and does not expose it in the discovery or deployment request.
3. Review the current assignment and bounded history. The confirmation is bound to the current session, endpoint, route and revision, loaded history, and governance evidence. Refresh or contradictory evidence invalidates the review.
4. HTTP 202 acknowledges allocation of a `REQUESTED` generation. The workspace reads its exact detail and compares the returned deployment ID, generation, endpoint, binding, and approval. Activation and readiness are separate observations.

To roll back, select an explicit historical generation. The workspace distinguishes replacement of a different active generation from historical redeployment to an authoritatively unassigned endpoint. An inconsistent assignment blocks review. If the target is outside the first history page, use bounded pagination to find its exact generation, fixed model version, and manifest. Management rechecks qualification, approval, capacity, and lifecycle constraints and allocates a new identity. The workspace does not require the historical target to be `RETIRED`. Backend admission controls any pending retirement. A historical generation keeps its own identity when a successor is allocated.

## Recovery and observation

Create and rollback use the existing non-idempotent mutation policies, with one in-memory authenticated-session owner. Navigation keeps the unresolved intent and both actions stay blocked. An ambiguous response is distinct from a valid 202 whose exact-detail read failed. Either can be reviewed using current authorized endpoint history. A known acknowledgement also permits an independent exact-ID read. Matching history candidates can be concurrent submissions by other operators. Absence on one page leaves the outcome unknown.

Recovery review is tied to the current authorized page and intent. A refresh, page change, failed or forbidden read, or session change invalidates the confirmation. Reviewed local closure sends no POST and resolves only the UI's recovery. Management may still accept or process the original request. If a new endpoint still has no readable history, wait for authorized readback. Reissuing an action requires a separate review. Ending a session clears local recovery data.

Use Start, Stop, and Resume to observe an exact generation within the shared bounded budget. SQL can report `REQUESTED`, `VALIDATING`, `STARTING`, `WARMING`, `READY`, `ACTIVATING`, `RECONCILING`, or `RETIRING` during progression. `ACTIVE`, `RETIRED`, and `FAILED` settle the observation. Resume can pick up a later retirement after an earlier `ACTIVE`. The route revision identifies changes to assignments. Lifecycle transitions may share a route revision. Stopping observation leaves backend rollout processing intact. Observation reports route authorization, visibility, rate-limit, transport, and validation failures separately from deployment state and withholds stale route evidence. Automatic reads respect Retry-After and the observation budget. The audit panel shows only persisted creation events.

## SQL route, Gateway and prediction evidence

An `ACTIVE` detail alone leaves the route unverified. The workspace separately reads the exact current Management endpoint and compares deployment, generation, binding and approval, plus available fixed model metadata from history or the reviewed governance bundle. A confirmed fixed-identity conflict requires fresh agreeing route and exact history evidence before requalification. A history page that omits the generation and a matching Gateway response cannot resolve the conflict. Route revision changes and supersession are evaluated using current reads. Management and Gateway discovery report runtime readiness as `unknown`.

With Gateway discovery permission, the workspace verifies its exact endpoint identity, route revision, generation, binding, fixed model version, and manifest. A verified match provides a non-mutating link into the [Prediction Portal](model-service-portal.md). The Portal reauthorizes and reads its current endpoint. The link carries an advisory deployment ID and generation for comparison with fresh Gateway discovery and actual prediction provenance. Inference uses the current authorized contract and must be submitted explicitly. A successful prediction describes the observed request, model, and generation.

## Disposable runtime qualification

Agent C can use the [C2 public HTTP lifecycle](../ebm-public-api-acceptance.md), [Compose fixture](../../scripts/fixtures/ebm-public-api.compose.yaml), and [runner](../../scripts/run_ebm_public_api_e2e.py) to prepare an approved synthetic fixture. Provision Management, the Prediction Gateway and same-origin Nginx, Identity, SQL deployment persistence, Control reconciliation, actual Serving and enrolled artifacts, and rollout capacity. Use verified Management and Prediction OpenAPI artifacts. Enroll a fresh disposable logical endpoint and two distinguishable versions of the same synthetic EBM model. Each requires a real persisted passing evaluation, environment-specific approval, and a valid published synthetic prediction example. Use the environment configured on the target Management instance. The principal requires Management deployment and registry reads, deployment submission, and Gateway discovery and prediction.

Run from `frontend` after provisioning and verifying the prerequisites. Set `PLAYWRIGHT_BASE_URL` to the disposable proxy. Set `DEPLOYMENT_MVP_TENANT`, `DEPLOYMENT_MVP_USER`, and `DEPLOYMENT_MVP_PASSWORD` from the private fixture enrollment. Set `DEPLOYMENT_MVP_ENDPOINT` and the complete B5 multiline bundles in `DEPLOYMENT_MVP_PRIMARY_HANDOFF` and `DEPLOYMENT_MVP_SECONDARY_HANDOFF`.

```bash
PLAYWRIGHT_E2E_PROFILE=deployment-mvp npm run test:e2e
```

The dedicated profile exercises first allocation, replacement with a distinct model version, retirement and recorded release of the historical generation, new rollback allocation, independent route and Gateway reads, and explicit B1 predictions with actual provenance. It fails when any fixture is missing. Default M1, `all`, and other release profiles keep their existing selection. Local unit and mounted tests exercise controlled responses. Real browser deployment and prediction remain unqualified until the disposable scenario runs. An independently enrolled model fixture establishes isolated B6 behavior; integrated B2–B6 acceptance requires lifecycle evidence for its inputs.

The public workspace exposes no cancellation, deletion, direct route changes, manual runtime restart, continuous monitoring, or separate requalification mutation.
