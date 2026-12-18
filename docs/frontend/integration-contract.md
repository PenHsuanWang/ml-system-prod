# Frontend Integration Foundation, Session & Spike Contract (FE-PR01 / FE-PR02 / FE-PR03)

This contract documents the implemented FE-PR01 web runtime, dual-service same-origin transport, OpenAPI type generation pipeline, opt-in Docker Compose integration profile, the FE-PR02 shared volatile authentication session and contract adapters, and the FE-PR03 real HTTP/browser integration spike (endpoint detail & contract validation, shared request draft, inference provenance, training job polling, and Playwright E2E runner). For authoritative backend HTTP workflow semantics, see [frontend-integration.md](../frontend-integration.md) and the [API design standard](../standards/api-design-standard.md). For the FE-PR03 Spike evidence report, see [browser-integration-spike.md](browser-integration-spike.md).

## 1. Supported Development Environments & Toolchain

- **Node.js:** Pinned to Node.js 22 LTS in [frontend/.nvmrc](../../frontend/.nvmrc) (`engines.node >= 22.12.0` in [frontend/package.json](../../frontend/package.json)); install reproducibly with `npm ci` against [frontend/package-lock.json](../../frontend/package-lock.json).
- **Python:** Python 3.12 for running backend services and [scripts/export_openapi.py](../../scripts/export_openapi.py).
- **Direct frontend dependencies:**

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `react` / `react-dom` | `19.3.1` | MIT | Minimal SPA diagnostic & spike rendering |
| `@tanstack/react-query` | `5.108.4` | MIT | Session-scoped volatile server-state query cache (`retry: false`, `gcTime: 0`) |
| `ajv` | `8.20.0` | MIT | Runtime JSON Schema Draft 2020-12 prediction input validation (see CSP note in Section 18) |
| `typescript` | `5.9.3` | Apache-2.0 | Strict static type checking (compatible with `openapi-typescript` `^5.x` peer requirement) |
| `vite` | `8.4.0` | MIT | Production bundling and local same-origin reverse proxy |
| `@vitejs/plugin-react` | `6.3.0` | MIT | React JSX/HMR integration for Vite |
| `openapi-typescript` | `7.13.0` | MIT | Deterministic OpenAPI 3.1 to TypeScript generation |
| `vitest` | `5.1.2` | MIT | Unit and local HTTP integration tests |
| `@playwright/test` | `1.65.2` | Apache-2.0 | Chromium real-browser E2E integration spike runner |
| `@types/react`, `@types/react-dom`, `@types/node` | `19.3.3`, `19.3.0`, `22.20.7` | MIT | TypeScript ambient definitions |

The existing [frontend/auth-client.ts](../../frontend/auth-client.ts) compatibility facade is reconciled with the shared [SessionManager](../../frontend/src/shared/auth/sessionManager.ts) (see Section 10) while preserving its exported class, types, constructor signature, unprefixed legacy default (`""`), and streaming `authorizedFetch()`.

## 2. Public URL and Service Routing Matrix

For approved base-image mirrors, package proxies, and private build CA trust, see [Enterprise build portability](../deployment/enterprise-build-portability.md). The Web build uses the verified OpenAPI bundle as a named BuildKit context.

The browser talks only to its own origin using two explicit service prefixes configured in [frontend/src/api/config.ts](../../frontend/src/api/config.ts):

| Public Path | Target Service | Expected `service` Role | Prefix Handling |
| --- | --- | --- | --- |
| `/` (and valid SPA routes) | Static SPA (`index.html`) | N/A | Served by Web server |
| `/assets/*` | Static built assets | N/A | Missing assets return `404` (never SPA HTML) |
| `/mgmt/api/v1/*` | Management API | `management` | Strip `/mgmt` before forwarding |
| `/mgmt/health/live`, `/mgmt/health/ready` | Management API | `management` | Strip `/mgmt` before forwarding |
| `/mgmt/docs`, `/mgmt/docs/*`, `/mgmt/redoc`, `/mgmt/openapi.json` | Management API (dev profile) | `management` | Strip `/mgmt` before forwarding |
| `/gateway/api/v1/*` | Prediction Gateway | `prediction-gateway` | Strip `/gateway` before forwarding |
| `/gateway/health/live`, `/gateway/health/ready` | Prediction Gateway | `prediction-gateway` | Strip `/gateway` before forwarding |
| `/gateway/docs`, `/gateway/docs/*`, `/gateway/redoc`, `/gateway/openapi.json` | Prediction Gateway (dev profile) | `prediction-gateway` | Strip `/gateway` before forwarding |
| Unlisted `/mgmt/*`, `/gateway/*`, `/api/*` | Rejected at proxy | N/A | JSON `404` (`source: "proxy"`), never SPA HTML |

## 3. Upstream Configuration

Server-side upstreams live exclusively in Web server / proxy configuration ([frontend/vite.config.ts](../../frontend/vite.config.ts), [frontend/nginx/default.conf.template](../../frontend/nginx/default.conf.template), [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml)) and are never embedded in the browser bundle:

| Environment | Status | Management Upstream | Prediction Upstream |
| --- | --- | --- | --- |
| Local development (`vite` / `vite preview`) | Implemented | `ML_MANAGEMENT_UPSTREAM` (default `http://127.0.0.1:8000`) | `ML_PREDICTION_UPSTREAM` (default `http://127.0.0.1:8001`) |
| Opt-in Docker Compose (`compose.ml.frontend.yaml`) | Implemented | `management:8000` | `control:8001` (Compose Gateway uses `network_mode: service:control`) |
| Kubernetes Production | Proposed future deployment | Existing Management Service | Existing independent Gateway Service (PR #38) |

## 4. ASGI `root_path` and Gateway Identity Prefix

- Default unprefixed API startup in [compose.ml.yaml](../../compose.ml.yaml), [bootstrap/ml_api.py](../../bootstrap/ml_api.py), and [bootstrap/ml_gateway.py](../../bootstrap/ml_gateway.py) is unchanged.
- In the opt-in frontend profile ([compose.ml.frontend.yaml](../../compose.ml.frontend.yaml)), Uvicorn receives `--root-path /mgmt` for Management and `--root-path /gateway` for Prediction Gateway, and Gateway receives `ML_GATEWAY_IDENTITY_PREFIX=/mgmt/api/v1/identity`.
- Existing backend helpers (`ml_url_path()` in [src/api/ml_docs.py](../../src/api/ml_docs.py) and `_proxy_identity_links()` in [bootstrap/ml_gateway.py](../../bootstrap/ml_gateway.py)) automatically advertise:
  - Management: `/mgmt/openapi.json`, `/mgmt/docs`, `/mgmt/redoc`, `/mgmt/api/v1/platform/capabilities`, `/mgmt/api/v1/identity/{login,me,logout}`.
  - Prediction Gateway: `/gateway/openapi.json`, `/gateway/docs`, `/gateway/redoc`, `/gateway/api/v1/platform/capabilities`, and cross-service identity links `/mgmt/api/v1/identity/{login,me,logout}`.
- **Important runtime behavior:** Uvicorn `--root-path` expects the reverse proxy to strip the external prefix before forwarding. Direct unproxied requests to `/health/live` and `/health/ready` continue to work on the backend ports, while direct unproxied requests to `/mgmt/openapi.json` return `404`.
- **Schema digest difference:** FastAPI adds `"servers": [{"url": "/mgmt"}]` and `"servers": [{"url": "/gateway"}]` when `--root-path` is configured, so prefixed and unprefixed OpenAPI JSON files have distinct SHA-256 digests even when their `paths` and `components` match. Always verify against the target profile's manifest.

## 5. Trusted URL Resolution and Transport Rules

Implemented in [frontend/src/api/transport/urlResolver.ts](../../frontend/src/api/transport/urlResolver.ts) and [frontend/src/api/transport/httpClient.ts](../../frontend/src/api/transport/httpClient.ts):

- **`resolveOperationUrl(service, operationPath)`** resolves generated OpenAPI paths (such as `/api/v1/platform/info`) under the service's configured prefix (`/mgmt/...` or `/gateway/...`).
- **`resolveAdvertisedUrl(service, advertisedUrl, ...)`** validates backend-advertised URLs (such as `/gateway/openapi.json`) without prepending the prefix a second time.
- Raw input is validated before URL normalization (rejecting cross-origin URLs, unexpected absolute URLs, protocol-relative URLs, unsupported schemes, embedded credentials, prefix lookalikes such as `/gateway-other`, duplicated prefixes, dot-segment and single-decoded `%2e%2e` traversal, backslashes, `%2f`/`%5c` encoded separators, and fragments).
- **Trusted Identity exception:** Only `prediction` discovery with `{ allowTrustedIdentity: true }` may resolve the exact query-free Management paths `/mgmt/api/v1/identity/login`, `/mgmt/api/v1/identity/me`, and `/mgmt/api/v1/identity/logout`. Arbitrary `/mgmt/*` paths remain blocked.
- **Native Fetch transport:** Enforces `credentials: "omit"`, `redirect: "error"`, bounded request deadlines distinguishing caller `AbortSignal` from timeout, `Content-Type` validation prior to JSON parsing, `X-Request-ID` preservation, fail-closed service-role checks, and zero automatic retries. Public discovery calls never attach `Authorization` headers.
- **Management API facade and pure resource validation boundary:** [ManagementApiClient](../../frontend/src/api/management/client.ts) remains the single consumer-facing Management API facade, DTO re-export surface, and sole owner of authorized Management transport (`authorizedGet` / `authorizedRequest` via `SessionManager`, `combineAbortSignals`, and `SESSION_SUPERSEDED` response fencing). Pure, stateless multi-caller post-response runtime trust validators (`validateCatalogMetadataPage`, `validateIngestionJobResponse`, `validateRawSnapshotResponse`, `validateDatasetBuildJob`, `validateTrainingJob`) live in [resourceValidation.ts](../../frontend/src/api/management/resourceValidation.ts) with zero dependency on `ManagementApiClient`, `SessionManager`, React, or UI modules, preserving all runtime identity, SHA-256 digest, state, trusted operation URL, and error-code contracts.

## 6. Body Limits and Timeouts

Proxy limits in [frontend/vite.config.ts](../../frontend/vite.config.ts) and [frontend/nginx/default.conf.template](../../frontend/nginx/default.conf.template) align with backend `BodyLimitMiddleware` ([src/api/ml_body_limit.py](../../src/api/ml_body_limit.py)):

| Service | Body Limit | Connect Timeout | Upstream Read/Send Timeout |
| --- | --- | --- | --- |
| Management (`/mgmt/api/v1/*`, including `= /mgmt/api/v1/catalog/connections`) | `65,536` bytes (`64k`) | `5s` | `30s` read / `30s` send |
| Management remote Catalog metadata (`^~ /mgmt/api/v1/catalog/`, excluding `connections`) | `65,536` bytes (`64k`) | `5s` | `110s` read / `30s` send |
| Prediction Gateway (`/gateway/api/v1/*`) | `8,388,608` bytes (`8m`) | `5s` | `60s` read / `60s` send |

Proxy-enforced `413` responses (`PROXY_PAYLOAD_TOO_LARGE`, `source: "proxy"` in Vite or Nginx `413`) are distinct from application-generated `PAYLOAD_TOO_LARGE` envelopes. Nginx sets `proxy_next_upstream off` and logs only method, URI path (without query strings), status, bytes, and elapsed time — never `Authorization` headers or cookies.

## 7. OpenAPI Export, Type Generation, and Clean-Checkout Build Order

1. **Export and verify contracts** using [scripts/export_openapi.py](../../scripts/export_openapi.py) (never hand-author or combine schemas):
   - Against the local Vite proxy profile:
     ```sh
     python scripts/export_openapi.py \
       --management-url http://127.0.0.1:5173/mgmt \
       --prediction-url http://127.0.0.1:5173/gateway \
       --output-dir var/contracts \
       --profile local-dev \
       --replace
     python scripts/export_openapi.py --verify-only --output-dir var/contracts
     ```
   - Formal release pipelines MUST run `python scripts/export_openapi.py --verify-only --output-dir var/contracts --require-verified-provenance` as the authoritative verification gate before building; local development bundles remain `UNVERIFIED` with `source_revision: null`.
2. **Generated artifact policy:** Generated modules (`frontend/src/api/generated/management.ts`, `prediction.ts`, `contract-metadata.json`) are gitignored and generated fresh by [frontend/scripts/generate-api.mjs](../../frontend/scripts/generate-api.mjs) (`npm run generate:api` / `npm run verify:codegen`). The generator performs lightweight SHA-256 digest, role-anchor, manifest consistency, and local-`$ref`-only checks before invoking `openapi-typescript`, and delegates `--require-verified-provenance` directly to [scripts/export_openapi.py](../../scripts/export_openapi.py) (failing closed if unavailable).
3. **Non-circular clean-checkout build order:**
   1. Start real backend services (`management` and `gateway`).
   2. Export and verify `var/contracts/` via `scripts/export_openapi.py` (or the Compose `contract-export` service below).
   3. Run `cd frontend && npm ci && npm run verify:codegen && npm run typecheck && npm test && npm run build`.
   4. Build the independent Web image via BuildKit named context (never copying ignored `var/` implicitly; run authoritative `export_openapi.py --verify-only` beforehand):
      ```sh
      docker build --build-context contracts=var/contracts -f frontend/Dockerfile -t ml-frontend:local frontend
      ```
   5. Start the Web server with read-only rootfs (`--read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 --cap-drop ALL --security-opt no-new-privileges:true`) and verify prefixed routes and browser connectivity.

## 8. Opt-in Docker Compose Integration Procedure

Use [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml) with a unique Compose project name (`-p`), a dedicated disposable env file (never reusing or overwriting `.env.ml` in the repository root), isolated runtime directory (`ML_RUNTIME_ROOT`), and a dedicated writable parent directory (`ML_FRONTEND_CONTRACTS_ROOT`). The `contract-export` one-shot service mounts `ML_FRONTEND_CONTRACTS_ROOT` at `/app/contracts-out`, runs `python -m scripts.export_prefixed_compose_contracts` as non-root `${ML_UID}:${ML_GID}`, and atomically publishes and verifies the replaceable child bundle `/app/contracts-out/bundle` (so staging, atomic rename, and `--replace` backup all remain inside the same writable filesystem rather than targeting a mount root). The `frontend` service consumes `${ML_FRONTEND_CONTRACTS_ROOT}/bundle` via its BuildKit named context `contracts`. Catalog-disabled runtime bundles omit Catalog routes and their schemas. Code generation keeps the target contract intact. The Catalog client uses a compile-time rendering shape when the optional generated schemas are absent. Runtime availability continues to depend on the Management capability response and server authorization.

```sh
# 1. Prepare isolated disposable directory and credentials (never touches repo .env.ml)
export REPO_ROOT="$(pwd)"
export ML_FE_PROJECT="ml-fe-dev-$(date +%s)"
export ML_FE_WORK="${REPO_ROOT}/var/frontend-isolated-${ML_FE_PROJECT}"
export ML_RUNTIME_ROOT="${ML_FE_WORK}/runtime"
export ML_FRONTEND_CONTRACTS_ROOT="${ML_FE_WORK}/contracts-out"
export ML_FRONTEND_PORT=18080
mkdir -p "$ML_RUNTIME_ROOT" "$ML_FRONTEND_CONTRACTS_ROOT"
(cd "$ML_FE_WORK" && python "${REPO_ROOT}/scripts/create_ml_env.py")
export ML_FE_ENV="${ML_FE_WORK}/.env.ml"

# 2. Start isolated backend roles first (management + gateway/control + dependencies)
docker compose --env-file "$ML_FE_ENV" -f compose.ml.yaml -f compose.ml.frontend.yaml \
  -p "$ML_FE_PROJECT" up --build -d management gateway

# 3. Export and verify real prefixed OpenAPI contracts into $ML_FRONTEND_CONTRACTS_ROOT/bundle
docker compose --env-file "$ML_FE_ENV" -f compose.ml.yaml -f compose.ml.frontend.yaml \
  -p "$ML_FE_PROJECT" --profile contract-export run --build --rm --no-deps contract-export

# 4. Build and start the independent read-only frontend Web container
docker compose --env-file "$ML_FE_ENV" -f compose.ml.yaml -f compose.ml.frontend.yaml \
  -p "$ML_FE_PROJECT" --profile frontend up --build -d frontend

# 5. Verify prefixed public HTTP contracts through the Nginx Web runtime
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/mgmt/api/v1/platform/info"
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/gateway/api/v1/platform/info"
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/mgmt/openapi.json" >/dev/null
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/gateway/openapi.json" >/dev/null
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/mgmt/health/live"
curl -fsS "http://127.0.0.1:${ML_FRONTEND_PORT}/gateway/health/live"

# 6. Tear down only this disposable project and its isolated working directory
docker compose --env-file "$ML_FE_ENV" -f compose.ml.yaml -f compose.ml.frontend.yaml \
  -p "$ML_FE_PROJECT" --profile frontend --profile contract-export down --volumes --remove-orphans
rm -rf "$ML_FE_WORK"
```

## 9. Kubernetes Production Compatibility Constraints

- **KFE-01 (NetworkPolicy):** The [enrolled Kubernetes site](../deployment/kubernetes-enterprise-site-quickstart.md) can serve one approved HTTPS origin through a site-managed ingress. A scoped Web Pod routes the two prefixes to namespace-local, independently authorized Management and Gateway Services. Only approved peers may reach the Web Service or enrolled direct API paths.
- **KFE-02 (Deployment packaging):** The frontend uses the independent [Web image](../../frontend/Dockerfile) without a Kubernetes API token, application PVC or runtime credentials. Production Preparation emits a separate approved Web plan after the backend and its verified runtime contracts are available.
- **KFE-03 (Qualification boundary):** Passing local or Compose checks does not qualify Kubernetes Production Ingress, CNI policies, TLS, admission, or HA.
- **KFE-04 (Stateless replica independence):** The frontend never relies on sticky sessions or in-process backend state; every authenticated request attaches its in-memory Bearer token and trusts backend-authoritative validation across multi-replica Management and Gateway Pods.
- **KFE-05 (Signing-key rotation compatibility):** When backend JWT signing keys rotate and an active session begins receiving HTTP `401` responses from Management or Prediction Gateway, `SessionManager` immediately triggers single-flight invalidation, cancels in-flight session work, rotates the TanStack Query cache, and transitions cleanly to re-authentication with zero automatic retry loops.

## 10. Shared Volatile Session Architecture and `AuthClient` Reconciliation (FE-PR02)

Implemented in [frontend/src/shared/auth/sessionManager.ts](../../frontend/src/shared/auth/sessionManager.ts), [frontend/src/shared/auth/cancellation.ts](../../frontend/src/shared/auth/cancellation.ts), [frontend/src/app/sessionRuntime.ts](../../frontend/src/app/sessionRuntime.ts), and [frontend/auth-client.ts](../../frontend/auth-client.ts):

- **Single shared session authority:** `SessionManager` is the sole in-memory holder of the authenticated access token (stored in a private `#accessToken` field, never exposed in snapshots, React state, query keys, logs, or error objects). Both `ManagementClient` and `PredictionClient` acquire credentials through `SessionManager.authorizeRequest()`.
- **`AuthClient` reconciliation strategy:** [frontend/auth-client.ts](../../frontend/auth-client.ts) preserves its public exports (`AuthClient`, `ApiError`, `Principal`, `ManagedUser`, `LoginInput`, `RegisterInput`, `UserUpdate`, `AuthClientOptions`), constructor signature, unprefixed legacy default (`"/api/v1"`), and streaming `authorizedFetch()`. When constructed with `{ sessionManager }`, `AuthClient` delegates all token lifecycle, login, logout, principal lookup, and 401 invalidation directly to the shared `SessionManager` without keeping a duplicate token copy. `SessionManager.authorizedRawFetch()` composes session and caller `AbortSignal`s via `composeStreamAbortSignal()` (using native `AbortSignal.any()` on supported runtimes with explicit `dispose()` ownership on fallback), returns the original native Fetch `Response` without reconstructing or buffering streams, preserves post-header stream cancellation, and rejects obsolete-session responses before returning. Path validation rejects dot-segment traversal, backslashes, and encoded path separators (`%2f`, `%5c`, `%2e%2e`). `readApiError()` safely handles `null`, arrays, malformed bodies, and unexpected field types using controlled error metadata and authoritative `X-Request-ID` precedence without leaking arbitrary backend or intermediary exception text.
- **Volatile memory-only token policy:** Tokens are never written to `localStorage`, `sessionStorage`, `IndexedDB`, cookies, `BroadcastChannel`, or Service Worker caches. A full browser page reload intentionally clears the in-memory session and requires re-authentication.
- **Trusted Identity discovery and exact URL exceptions:** `validateIdentityDiscovery()` validates Identity links from Management `GET /mgmt/api/v1/platform/info` (and cross-checks Prediction Gateway `identity` links when present) using `resolveTrustedIdentityActionUrl()`, accepting only exact, query-free Management paths `/mgmt/api/v1/identity/login`, `/mgmt/api/v1/identity/me`, and `/mgmt/api/v1/identity/logout`. The application runtime (`createFrontendRuntime()` / `App.tsx`) enforces `requireDiscoveredIdentity: true` so credentials cannot be submitted through fallback URLs when discovery is absent, failed, disabled (`identity: null`), or conflicting. If discovery becomes invalid or conflicting while a discovery-required login is in flight, `SessionManager` aborts the pending login, revalidates discovery before publication, prevents session publication, and performs best-effort revocation on any abandoned token (without disturbing an already-established valid session or blocking Management-hosted auth on optional Gateway `503`/network unavailability).
- **Session epoch model and single-flight `401` invalidation:** Each authenticated session receives a monotonically increasing numeric `epoch`. On any authenticated Management or Prediction HTTP `401`, `httpClient` captures `X-Request-ID` and `Content-Type` headers before invoking `onStatusObserved` (prior to body consumption), so stalled or malformed `401` responses still invalidate immediately while preserving authoritative HTTP `401` status and `X-Request-ID` metadata (never converted into a generic `aborted` error). `SessionManager.invalidateOnUnauthorized(epoch)` clears the token, aborts all session-owned requests via the epoch's `AbortController`, increments `epoch`, and triggers cache rotation once per epoch (single-flight). Concurrent `401` responses from the same epoch are deduplicated; HTTP `403` never invalidates the session.
- **Login, logout, principal refresh, and account-switch race handling:**
  - `login()` assigns a monotonic attempt sequence number, aborts superseded login attempts, and calls best-effort `POST /logout` on any token acquired by an abandoned attempt before discarding it.
  - `login()` requires both `POST /api/v1/identity/login` and `GET /api/v1/identity/me` (with verified matching `tenant_id`) before publishing the new session epoch; switching accounts tears down the prior epoch first.
  - `refreshPrincipal()` verifies both `tenant_id` and `user_id` against the initiating principal (permitting legitimate `permissions` updates), tears down the session safely on identity mismatch (`identity_mismatch`), and rejects stale refreshes from ended/superseded epochs (`SESSION_SUPERSEDED`) without publishing or returning obsolete principal data.
  - `logout()` sends `POST /api/v1/identity/logout` via `fetchNoContent()` (handling HTTP `204 No Content` with zero JSON parsing), clears the local session immediately regardless of whether backend revocation succeeds or fails, and reports an explicit outcome (`revoked`, `already_invalid`, or `local_only_unconfirmed`).
  - **Backend scope boundary (WP D):** Frontend session invalidation and cache clearing protect client memory only; server-side account reactivation and session revival semantics remain governed by backend Identity work (WP D).

## 11. Safe `returnTo` Route Validation

Implemented in [frontend/src/shared/auth/returnTo.ts](../../frontend/src/shared/auth/returnTo.ts), deriving implemented ReturnTo path eligibility from the single authoritative route contract in [frontend/src/shared/navigation/routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts):

- Unauthenticated navigation to an allowlisted internal SPA route captures `returnTo` and restores it via `window.history.replaceState` after sign-in.
- Only implemented UI routes explicitly marked `allowReturnTo: true` in [routeContract.ts](../../frontend/src/shared/navigation/routeContract.ts) (plus allowlisted non-sensitive query parameters validated in [returnTo.ts](../../frontend/src/shared/auth/returnTo.ts)) are accepted. Restored deep links trigger read-only authorized GET fetches and never auto-submit predictions or mutations.
- Any absolute URL, cross-origin URL, protocol-relative URL (`//...`), unsupported scheme (`javascript:`, `data:`, `file:`), embedded credentials, API prefix (`/mgmt`, `/gateway`, `/api`), path traversal (`..`, `%2e%2e`), backslash, encoded separator (`%2f`, `%5c`), double-encoded payload, or fragment (`#...`) is rejected and safely falls back to `/`.

## 12. Session-Scoped TanStack Query Cache & Request Cancellation

Implemented in [frontend/src/shared/query/sessionQueryCache.ts](../../frontend/src/shared/query/sessionQueryCache.ts) and [frontend/src/shared/auth/cancellation.ts](../../frontend/src/shared/auth/cancellation.ts):

- **Epoch-isolated `QueryClient` rotation and mounted consumer boundary:** `SessionQueryCacheManager` creates a fresh volatile `QueryClient` (`retry: false`, `refetchOnWindowFocus: false`, `refetchOnReconnect: false`, `staleTime: 0`, `gcTime: 0`) on every session epoch transition and exposes an atomic `{ client, epoch }` snapshot. Authenticated query consumers mount inside an explicit epoch-keyed `<QueryClientProvider key={queryState.epoch} client={queryState.client}>` boundary so React unmounts old observers and binds new consumers strictly to the current session-owned `QueryClient`.
- **Protected query keys:** `buildProtectedQueryKey()` scopes protected server state to `[ "protected", deploymentProfile, sessionEpoch, tenantId, actorId, service, resource, ...qualifiers ]` and never includes tokens or credentials.
- **Late-callback fencing & cancellation:** `runIfEpochCurrent()` guards async callbacks (including principal refresh invalidation and UI effects) so obsolete sessions cannot mutate or invalidate a newer session's cache or UI state. `combineAbortSignals()` and `composeStreamAbortSignal()` combine component/caller `AbortSignal` with the session epoch `AbortSignal` and clean up listeners deterministically.

## 13. Independent Capability Discovery

Implemented in [frontend/src/shared/capabilities/capabilities.ts](../../frontend/src/shared/capabilities/capabilities.ts), [frontend/src/api/management/client.ts](../../frontend/src/api/management/client.ts), and [frontend/src/api/prediction/client.ts](../../frontend/src/api/prediction/client.ts):

- Management (`GET /mgmt/api/v1/platform/capabilities`) and Prediction Gateway (`GET /gateway/api/v1/platform/capabilities`) are queried independently under the shared session.
- A prediction-only account (`ml.predict`) receiving an empty Management capability list (`status: "empty"`) continues to load Prediction Gateway capabilities (`status: "available"`) without error.
- Capability states distinguish `idle`, `loading`, `available`, `empty`, `forbidden`, `unavailable`, `unsupported`, and `invalid`.
- Every advertised capability `url` is validated through `resolveAdvertisedUrl(service, url)`. `/mgmt/metrics` is explicitly marked `exposedInProxy: false`. Capability entries with `method: "POST"` (such as `prediction`) are never auto-executed during discovery.
- The frontend never derives backend `ml:*` authorization scopes by naively replacing `.` with `:` on Identity `permissions`; server-returned capabilities and endpoint responses remain authoritative.

## 14. Shared Error Normalization & Correlation-ID Precedence

Implemented in [frontend/src/shared/errors/apiFailure.ts](../../frontend/src/shared/errors/apiFailure.ts):

- `normalizeApiFailure()` normalizes all backend and transport error shapes into a single `ApiFailure` model (`kind`, `status`, `code`, `message`, `retryable`, `retryAfterSeconds`, `requestId`, `outcome`, `service`, `detailItems`):
  - `CollectionError` (`{ code, message, retryable, request_id }`)
  - `PlatformErrorEnvelope` (`{ error: { code, message, request_id } }`)
  - FastAPI string `detail` and Pydantic `422` validation arrays (field paths + messages without leaking raw response bodies)
  - Proxy/HTML (`413`, `502`, `503`, `504`), network, timeout, abort, and invalid-response errors
- **Correlation-ID precedence:** The HTTP `X-Request-ID` response header is always authoritative over any body `request_id` (critical for HTTP `422` where the shared validation handler may generate an independent body ID, and HTTP `413` where `BodyLimitMiddleware` omits `request_id` from the JSON body).
- **Operation-aware outcome classification:** Distinguishes `"rejected"` (definitive `4xx`), `"unavailable"` (service/network failure on reads), and `"unknown"` (ambiguous `5xx`, network error, timeout, or post-dispatch abort on mutations/predictions where the server may have applied the operation). Controlled safe messages prevent raw HTML or upstream error bodies from leaking into UI state.

## 15. Pagination Adapters

Implemented in [frontend/src/shared/pagination/pagination.ts](../../frontend/src/shared/pagination/pagination.ts):

| Contract | Endpoints | Rules Enforced |
| --- | --- | --- |
| `MetadataPage` | Datasets, Training Jobs, Model Bindings, Ingestion Jobs, Dataset Build Jobs | Exact `next_offset` continuation, bounded by `MAX_COLLECTION_OFFSET = 1,000,000` (`src/domain/pagination.py`) |
| Filtered offset pages | Catalog connection-reference listing (`GET /api/v1/catalog/connections`, `ConnectionsResponse` — distinct from unpaginated `GET /api/v1/ingestion/connections`), post-query filtered Catalog metadata (`catalogs`, `schemas`, `tables`, `columns` with `version_discovery: "unavailable"`), and `GET /api/v1/ingestion/available-sources` | Uses `interpretFilteredOffsetPage()`: rejects contradictory/malformed/non-progressing offsets, allows empty `items` when `has_more: true` after policy filtering, resets offset on filter/scope changes, and preserves valid current page items while terminating continuation (`{ kind: "none", ceilingReached: true }`) when `next_offset` exceeds the legal query offset ceiling (`1,000,000`) |
| Legacy `SourcePage` | `GET /api/v1/ingestion/sources` | `next_offset` is always an integer (`offset + limit`, never `null`). `interpretLegacySourcePage()` validates strict progression, represents continuation as `{ kind: "unknown", nextOffset }` (an empty page does not prove termination because SQL paging precedes policy filtering), and terminates (`{ kind: "none" }`) when `next_offset` exceeds the `10,000` ceiling (`src/api/ingestion/source_schemas.py`) |
| Prediction Gateway opaque cursor | `GET /gateway/api/v1/prediction/endpoints` | Opaque `next_cursor` (never constructed client-side), tracks `900s` expiry hint (`src/application/prediction/catalog.py`), resets cursor when `limit`/tenant/actor scope changes, and detects HTTP `422` `SCHEMA_MISMATCH` expired/invalid cursor responses for clean page-1 restart |
| Bounded legacy Identity Users list | `GET /mgmt/api/v1/identity/users?limit=1..100` | Treats array response as bounded without fabricating offset/cursor pagination; validates that `limit` is an integer in `[1, 100]` and rejects out-of-range values with an error (does not clamp) |

## 16. Operation-Specific Retry & Mutation Recovery Policy

Implemented in [frontend/src/shared/retry/retryPolicy.ts](../../frontend/src/shared/retry/retryPolicy.ts):

- **Single read-only retry owner:** `executeReadWithRetry()` is the sole automatic retry mechanism (TanStack Query automatic retries are disabled). Only read-only `GET` queries retry on transient `429`/`503`/`504`/network/timeout errors unless `retryable === false`. It enforces a real total deadline (`maxTotalElapsedMs`) across all HTTP attempts and backoff waits, passes the remaining budget (`remainingMs`) and deadline-composed `AbortSignal` into every attempt, never retries earlier than an applicable `Retry-After` header (stopping automatic retry if `Retry-After` exceeds the permitted waiting budget), and stops immediately on caller/session cancellation or `401`/`403`/`404`/`422`.
- **Zero automatic replay for mutations and predictions:** `OPERATION_RETRY_POLICIES` sets `allowAutoRetry: false` for login, logout, state transitions, governance mutations, immutable source registration, and `POST /gateway/api/v1/prediction/predict`.
- **Explicit `Idempotency-Key` submission intent recovery:** `createIdempotentSubmissionIntent()` and `evaluateIdempotentReplay()` bind each submission intent to `(operation, service, sessionEpoch, tenantId, actorId, idempotencyKey, canonicalPayload, createdAtMs)` using exact `canonicalPayload` string comparison and enforce the backend retention contract:
  - Training (`POST /api/v1/training/jobs`): enforces the default **86,400-second (24 h)** retention boundary (`evaluateIdempotentReplay()` returns `{ allowed: false, reason }` once 24 h have elapsed so callers inspect durable jobs rather than blindly reusing an expired key).
  - Ingestion (`POST /api/v1/ingestion/jobs`) and Dataset Build (`POST /api/v1/datasets/build-jobs`): persistent keys without a short-term TTL expiry; exact key + payload required (`409` on payload mismatch).
  - Immutable source registration (`POST /api/v1/ingestion/sources`, `.../versions`) and state-transition mutations: instruct callers to re-read durable server state before deciding to act again.

## 17. Verification Scope, Commands, Limitations, and Deferred Work

- **Standard local & CI frontend verification commands:**
  ```sh
  cd frontend
  npm ci --no-audit --no-fund
  npm run verify:codegen
  npm run typecheck
  npm test
  npm run build
  ```
- **Verified locally (macOS):**
  - Clean `npm ci`, deterministic codegen (`npm run verify:codegen`), strict `tsc --noEmit`, 134 Vitest unit and local HTTP integration tests covering FE-PR01, FE-PR02, and FE-PR03 (including MLP/EBM runtime schema validation, UTF-8 byte limits, provenance comparison, training polling policy, and operation URL guards), production `vite build`, and bundle leak audit (`frontend/dist/`).
  - **Real local full-stack Playwright Chromium E2E:** Verified against real local `mongod` + real `ml_api` (`/mgmt`) + real `ml_gateway` (`/gateway`) + real `ml_serving` PyTorch MLP runtime + `vite preview` proxy (`4 passed, exit 0`, see [browser-integration-spike.md](browser-integration-spike.md)).
- **CI test-double-backed Web container smoke test:** [frontend-ci.yml](../../.github/workflows/frontend-ci.yml) builds `frontend/Dockerfile` and runs the hardened read-only Nginx container against loopback test-double-backed prefixed Management/Gateway apps alongside `npm run verify:codegen`, `npm run typecheck`, `npm test`, and `npm run build`.
- **Blocked locally (requires Docker / Linux CI):** Building and running the hardened [frontend/Dockerfile](../../frontend/Dockerfile) Nginx container and [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml) live stack (`scripts/run_frontend_compose_e2e.py`) could not execute on the local macOS host because the Docker daemon was stopped.
- **Deferred scope:**
  - **FE-PR04 / FE-PR05 / FE-PR06:** Production product UI, navigation shell, generalized workflow infrastructure, production Prediction Portal, and Identity Admin.
  - **WP D (Backend):** Server-side account reactivation and session-revival hardening.
  - **M4:** Production Kubernetes frontend manifests, Ingress/NetworkPolicy enrollment, CSP review for runtime JSON Schema compilation (`ajv` uses runtime `Function` codegen; do not add `unsafe-eval` in production without explicit security review), and site qualification.

## 18. FE-PR03 Integration Spike Operations, Runtime Schema & Playwright E2E

- **Typed Spike operations:**
  - `PredictionApiClient.getEndpointDetail()` (`GET /gateway/api/v1/prediction/endpoints/{endpoint_id}`) and `predict()` (`POST /gateway/api/v1/prediction/predict`) validate advertised `detail_url` and `predict_url` via `resolveTrustedEndpointDetailUrl()` and `resolveTrustedPredictUrl()` ([urlResolver.ts](../../frontend/src/api/transport/urlResolver.ts)), verify `endpoint_id` identity, send the exact pre-validated UTF-8 measured JSON string with zero automatic retries, and compare returned `PredictionProvenance` against captured submission identity ([provenance.ts](../../frontend/src/shared/prediction/provenance.ts)).
  - `ManagementApiClient.getTrainingJob()` (`GET /mgmt/api/v1/training/jobs/{job_id}`) validates advertised `status_url` via `resolveTrustedTrainingJobStatusUrl()` and drives bounded, non-overlapping TanStack Query polling ([jobPolling.ts](../../frontend/src/shared/training/jobPolling.ts)) that stops cleanly on terminal states (`SUCCEEDED`, `FAILED`, `CANCELLED`), observation budget exhaustion, auth/access errors, or user stop without ever calling `/cancel`.
- **Runtime schema validation & CSP note:** [predictionSchema.ts](../../frontend/src/shared/schema/predictionSchema.ts) compiles validated Draft 2020-12 input schemas with `ajv@8.20.0` (`coerceTypes: false`, `useDefaults: false`, `removeAdditional: false`) after rejecting external `$ref`, `$dynamicRef`, remote `$id`, unsupported dialects, cycles, and oversized/deep schemas. Because Ajv relies on runtime `Function` compilation, future production CSP hardening (M4) must evaluate precompiled validators or a zero-eval validator rather than weakening production CSP with `unsafe-eval`.
- **Reproducible Compose Playwright E2E entry point:** [run_frontend_compose_e2e.py](../../scripts/run_frontend_compose_e2e.py) runs the isolated Compose stack (`compose.ml.yaml` + `compose.ml.frontend.yaml`), exports/verifies OpenAPI contracts, builds/starts the hardened read-only Nginx Web container, runs [integration-spike.spec.ts](../../frontend/e2e/integration-spike.spec.ts) (`npm run test:e2e`), and tears down only that project. Playwright disables raw trace, video, and screenshot recording by default so synthetic credentials and Bearer tokens are never written to disk artifacts. See [browser-integration-spike.md](browser-integration-spike.md) for full execution evidence and current blockers.


## Unified Data Explorer

The Management client integrates these read operations on the existing
same-origin Management boundary.

| Operation ID | Method and Management path | Query |
|---|---|---|
| `verify_catalog_table` | GET `/api/v1/catalog/{connection}/table` | `catalog`, `schema`, `table` |
| `search_catalog_tables` | GET `/api/v1/catalog/{connection}/tables/search` | `catalog`, `schema`, literal `prefix`, `limit`, `offset` |
| `verify_oracle_catalog_table` | GET `/api/v1/catalog/native/oracle/{connection}/table` | `owner`, `table` |
| `search_oracle_catalog_tables` | GET `/api/v1/catalog/native/oracle/{connection}/tables/search` | `owner`, literal `prefix`, `limit`, `offset` |
| `verify_s3_catalog_object` | GET `/api/v1/catalog/native/s3/{connection}/object` | `bucket`, exact `key` |
| `search_s3_catalog_objects` | GET `/api/v1/catalog/native/s3/{connection}/objects/search` | `bucket`, directory `prefix`, literal `name_prefix`, `limit`, optional opaque `cursor` |

The client uses generated types and compile-time fallback shapes for optional
profiles. Availability comes from the Management capability and provider
evidence. Identifiers are submitted through `URLSearchParams`. The browser
compares and copies Management's already-decoded object identity verbatim.
Lookups validate parent identity, status and payload agreement. Searches
validate the literal prefix, page progress, distinct resources and S3
immediate-child scope. Protected read keys include the authenticated principal,
session epoch, operation, submitted parameters and page. Databricks retains
its bounded remote retry policy. Native providers use a single 35-second
frontend attempt.

Browse and submitted operations own separate observers. Switching modes
aborts obsolete Browse descendants and invalidates a sequential Databricks
refresh, while retaining validated parent scope in the same session. The
Find Inspector looks up the selected identity in the current result page.
Both loading and denied responses withhold copy authority. A 403 or 404
drops cached discovery metadata while retaining the denial for the mounted
observer. Controller-initiated cancellation stops waiting in the browser.
Provider-side cleanup follows the existing backend execution bounds.
