# Frontend Integration Foundation & Session Contract (FE-PR01 / FE-PR02)

This contract documents the implemented FE-PR01 web runtime, dual-service same-origin transport, OpenAPI type generation pipeline, opt-in Docker Compose integration profile, and the FE-PR02 shared volatile authentication session, capability discovery, session-scoped query cache, error normalization, pagination adapters, and operation-specific retry/mutation recovery policies. For authoritative backend HTTP workflow semantics, see [frontend-integration.md](../frontend-integration.md) and the [API design standard](../standards/api-design-standard.md).

## 1. Supported Development Environments & Toolchain

- **Node.js:** Pinned to Node.js 22 LTS in [frontend/.nvmrc](../../frontend/.nvmrc) (`engines.node >= 22.12.0` in [frontend/package.json](../../frontend/package.json)); install reproducibly with `npm ci` against [frontend/package-lock.json](../../frontend/package-lock.json).
- **Python:** Python 3.12 for running backend services and [scripts/export_openapi.py](../../scripts/export_openapi.py).
- **Direct frontend dependencies:**

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `react` / `react-dom` | `19.3.1` | MIT | Minimal SPA diagnostic rendering |
| `@tanstack/react-query` | `5.108.4` | MIT | Session-scoped volatile server-state query cache (`retry: false`, `gcTime: 0`) |
| `typescript` | `5.9.3` | Apache-2.0 | Strict static type checking (compatible with `openapi-typescript` `^5.x` peer requirement) |
| `vite` | `8.4.0` | MIT | Production bundling and local same-origin reverse proxy |
| `@vitejs/plugin-react` | `6.3.0` | MIT | React JSX/HMR integration for Vite |
| `openapi-typescript` | `7.13.0` | MIT | Deterministic OpenAPI 3.1 to TypeScript generation |
| `vitest` | `5.1.2` | MIT | Unit tests for URL security, transport, session, capabilities, errors, pagination, retry, and codegen guards |
| `@types/react`, `@types/react-dom`, `@types/node` | `19.3.3`, `19.3.0`, `22.20.7` | MIT | TypeScript ambient definitions |

The existing [frontend/auth-client.ts](../../frontend/auth-client.ts) compatibility facade is reconciled with the shared [SessionManager](../../frontend/src/shared/auth/sessionManager.ts) (see Section 8) while preserving its exported class, types, constructor signature, unprefixed legacy default (`""`), and streaming `authorizedFetch()`.

## 2. Public URL and Service Routing Matrix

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

## 6. Body Limits and Timeouts

Proxy limits in [frontend/vite.config.ts](../../frontend/vite.config.ts) and [frontend/nginx/default.conf.template](../../frontend/nginx/default.conf.template) align with backend `BodyLimitMiddleware` ([src/api/ml_body_limit.py](../../src/api/ml_body_limit.py)):

| Service | Body Limit | Connect Timeout | Upstream Read/Send Timeout |
| --- | --- | --- | --- |
| Management (`/mgmt/api/v1/*`) | `65,536` bytes (`64k`) | `5s` | `30s` |
| Prediction Gateway (`/gateway/api/v1/*`) | `8,388,608` bytes (`8m`) | `5s` | `60s` |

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

## 8. Shared Volatile Session Architecture and `AuthClient` Reconciliation (FE-PR02)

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

## 9. Safe `returnTo` Route Validation

Implemented in [frontend/src/shared/auth/returnTo.ts](../../frontend/src/shared/auth/returnTo.ts):

- Unauthenticated navigation to an allowlisted internal SPA route captures `returnTo` and restores it via `window.history.replaceState` after sign-in.
- Only explicitly allowlisted UI routes (`/` and `/diagnostics`, with allowlisted query parameters `section` and `tab`) are accepted.
- Any absolute URL, cross-origin URL, protocol-relative URL (`//...`), unsupported scheme (`javascript:`, `data:`, `file:`), embedded credentials, API prefix (`/mgmt`, `/gateway`, `/api`), path traversal (`..`, `%2e%2e`), backslash, encoded separator (`%2f`, `%5c`), double-encoded payload, or fragment (`#...`) is rejected and safely falls back to `/`.

## 10. Session-Scoped TanStack Query Cache & Request Cancellation

Implemented in [frontend/src/shared/query/sessionQueryCache.ts](../../frontend/src/shared/query/sessionQueryCache.ts) and [frontend/src/shared/auth/cancellation.ts](../../frontend/src/shared/auth/cancellation.ts):

- **Epoch-isolated `QueryClient` rotation and mounted consumer boundary:** `SessionQueryCacheManager` creates a fresh volatile `QueryClient` (`retry: false`, `refetchOnWindowFocus: false`, `refetchOnReconnect: false`, `staleTime: 0`, `gcTime: 0`) on every session epoch transition and exposes an atomic `{ client, epoch }` snapshot. Authenticated query consumers mount inside an explicit epoch-keyed `<QueryClientProvider key={queryState.epoch} client={queryState.client}>` boundary so React unmounts old observers and binds new consumers strictly to the current session-owned `QueryClient`.
- **Protected query keys:** `buildProtectedQueryKey()` scopes protected server state to `[ "protected", deploymentProfile, sessionEpoch, tenantId, actorId, service, resource, ...qualifiers ]` and never includes tokens or credentials.
- **Late-callback fencing & cancellation:** `runIfEpochCurrent()` guards async callbacks (including principal refresh invalidation and UI effects) so obsolete sessions cannot mutate or invalidate a newer session's cache or UI state. `combineAbortSignals()` and `composeStreamAbortSignal()` combine component/caller `AbortSignal` with the session epoch `AbortSignal` and clean up listeners deterministically.

## 11. Independent Capability Discovery

Implemented in [frontend/src/shared/capabilities/capabilities.ts](../../frontend/src/shared/capabilities/capabilities.ts), [frontend/src/api/management/client.ts](../../frontend/src/api/management/client.ts), and [frontend/src/api/prediction/client.ts](../../frontend/src/api/prediction/client.ts):

- Management (`GET /mgmt/api/v1/platform/capabilities`) and Prediction Gateway (`GET /gateway/api/v1/platform/capabilities`) are queried independently under the shared session.
- A prediction-only account (`ml.predict`) receiving an empty Management capability list (`status: "empty"`) continues to load Prediction Gateway capabilities (`status: "available"`) without error.
- Capability states distinguish `idle`, `loading`, `available`, `empty`, `forbidden`, `unavailable`, `unsupported`, and `invalid`.
- Every advertised capability `url` is validated through `resolveAdvertisedUrl(service, url)`. `/mgmt/metrics` is explicitly marked `exposedInProxy: false`. Capability entries with `method: "POST"` (such as `prediction`) are never auto-executed during discovery.
- The frontend never derives backend `ml:*` authorization scopes by naively replacing `.` with `:` on Identity `permissions`; server-returned capabilities and endpoint responses remain authoritative.

## 12. Shared Error Normalization & Correlation-ID Precedence

Implemented in [frontend/src/shared/errors/apiFailure.ts](../../frontend/src/shared/errors/apiFailure.ts):

- `normalizeApiFailure()` normalizes all backend and transport error shapes into a single `ApiFailure` model (`kind`, `status`, `code`, `message`, `retryable`, `retryAfterSeconds`, `requestId`, `outcome`, `service`, `detailItems`):
  - `CollectionError` (`{ code, message, retryable, request_id }`)
  - `PlatformErrorEnvelope` (`{ error: { code, message, request_id } }`)
  - FastAPI string `detail` and Pydantic `422` validation arrays (field paths + messages without leaking raw response bodies)
  - Proxy/HTML (`413`, `502`, `503`, `504`), network, timeout, abort, and invalid-response errors
- **Correlation-ID precedence:** The HTTP `X-Request-ID` response header is always authoritative over any body `request_id` (critical for HTTP `422` where the shared validation handler may generate an independent body ID, and HTTP `413` where `BodyLimitMiddleware` omits `request_id` from the JSON body).
- **Operation-aware outcome classification:** Distinguishes `"rejected"` (definitive `4xx`), `"unavailable"` (service/network failure on reads), and `"unknown"` (ambiguous `5xx`, network error, timeout, or post-dispatch abort on mutations/predictions where the server may have applied the operation). Controlled safe messages prevent raw HTML or upstream error bodies from leaking into UI state.

## 13. Pagination Adapters

Implemented in [frontend/src/shared/pagination/pagination.ts](../../frontend/src/shared/pagination/pagination.ts):

| Contract | Endpoints | Rules Enforced |
| --- | --- | --- |
| `MetadataPage` | Datasets, Training Jobs, Model Bindings, Ingestion Jobs, Dataset Build Jobs | Exact `next_offset` continuation, bounded by `MAX_COLLECTION_OFFSET = 1,000,000` (`src/domain/pagination.py`) |
| Filtered offset pages | Catalog connection-reference listing (`GET /api/v1/catalog/connections`, `ConnectionsResponse` — distinct from unpaginated `GET /api/v1/ingestion/connections`), post-query filtered Catalog metadata (`catalogs`, `schemas`, `tables`, `columns` with `version_discovery: "unavailable"`), and `GET /api/v1/ingestion/available-sources` | Uses `interpretFilteredOffsetPage()`: rejects contradictory/malformed/non-progressing offsets, allows empty `items` when `has_more: true` after policy filtering, resets offset on filter/scope changes, and preserves valid current page items while terminating continuation (`{ kind: "none", ceilingReached: true }`) when `next_offset` exceeds the legal query offset ceiling (`1,000,000`) |
| Legacy `SourcePage` | `GET /api/v1/ingestion/sources` | `next_offset` is always an integer (`offset + limit`, never `null`). `interpretLegacySourcePage()` validates strict progression, represents continuation as `{ kind: "unknown", nextOffset }` (an empty page does not prove termination because SQL paging precedes policy filtering), and terminates (`{ kind: "none" }`) when `next_offset` exceeds the `10,000` ceiling (`src/api/ingestion/source_schemas.py`) |
| Prediction Gateway opaque cursor | `GET /gateway/api/v1/prediction/endpoints` | Opaque `next_cursor` (never constructed client-side), tracks `900s` expiry hint (`src/application/prediction/catalog.py`), resets cursor when `limit`/tenant/actor scope changes, and detects HTTP `422` `SCHEMA_MISMATCH` expired/invalid cursor responses for clean page-1 restart |
| Bounded legacy Identity Users list | `GET /mgmt/api/v1/identity/users?limit=1..100` | Treats array response as bounded without fabricating offset/cursor pagination; validates that `limit` is an integer in `[1, 100]` and rejects out-of-range values with an error (does not clamp) |

## 14. Operation-Specific Retry & Mutation Recovery Policy

Implemented in [frontend/src/shared/retry/retryPolicy.ts](../../frontend/src/shared/retry/retryPolicy.ts):

- **Single read-only retry owner:** `executeReadWithRetry()` is the sole automatic retry mechanism (TanStack Query automatic retries are disabled). Only read-only `GET` queries retry on transient `429`/`503`/`504`/network/timeout errors unless `retryable === false`. It enforces a real total deadline (`maxTotalElapsedMs`) across all HTTP attempts and backoff waits, passes the remaining budget (`remainingMs`) and deadline-composed `AbortSignal` into every attempt, never retries earlier than an applicable `Retry-After` header (stopping automatic retry if `Retry-After` exceeds the permitted waiting budget), and stops immediately on caller/session cancellation or `401`/`403`/`404`/`422`.
- **Zero automatic replay for mutations and predictions:** `OPERATION_RETRY_POLICIES` sets `allowAutoRetry: false` for login, logout, state transitions, governance mutations, immutable source registration, and `POST /gateway/api/v1/prediction/predict`.
- **Explicit `Idempotency-Key` submission intent recovery:** `createIdempotentSubmissionIntent()` and `evaluateIdempotentReplay()` bind each submission intent to `(operation, service, sessionEpoch, tenantId, actorId, idempotencyKey, canonicalPayload, createdAtMs)` using exact `canonicalPayload` string comparison and enforce the backend retention contract:
  - Training (`POST /api/v1/training/jobs`): enforces the default **86,400-second (24 h)** retention boundary (`evaluateIdempotentReplay()` returns `{ allowed: false, reason }` once 24 h have elapsed so callers inspect durable jobs rather than blindly reusing an expired key).
  - Ingestion (`POST /api/v1/ingestion/jobs`) and Dataset Build (`POST /api/v1/datasets/build-jobs`): persistent keys without a short-term TTL expiry; exact key + payload required (`409` on payload mismatch).
  - Immutable source registration (`POST /api/v1/ingestion/sources`, `.../versions`) and state-transition mutations: instruct callers to re-read durable server state before deciding to act again.

## 15. Opt-in Docker Compose Integration Procedure

Use [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml) with a unique Compose project name (`-p`), a dedicated disposable env file (never reusing or overwriting `.env.ml` in the repository root), isolated runtime directory (`ML_FRONTEND_VAR_DIR`), and a dedicated writable parent directory (`ML_FRONTEND_CONTRACTS_ROOT`). The `contract-export` one-shot service mounts `ML_FRONTEND_CONTRACTS_ROOT` at `/app/contracts-out`, runs `python -m scripts.export_prefixed_compose_contracts` as non-root `${ML_UID}:${ML_GID}`, and atomically publishes and verifies the replaceable child bundle `/app/contracts-out/bundle` (so staging, atomic rename, and `--replace` backup all remain inside the same writable filesystem rather than targeting a mount root). The `frontend` service consumes `${ML_FRONTEND_CONTRACTS_ROOT}/bundle` via its BuildKit named context `contracts`.

```sh
# 1. Prepare isolated disposable directory and credentials (never touches repo .env.ml)
export REPO_ROOT="$(pwd)"
export ML_FE_PROJECT="ml-fe-dev-$(date +%s)"
export ML_FE_WORK="${REPO_ROOT}/var/frontend-isolated-${ML_FE_PROJECT}"
export ML_FRONTEND_VAR_DIR="${ML_FE_WORK}/runtime"
export ML_FRONTEND_CONTRACTS_ROOT="${ML_FE_WORK}/contracts-out"
export ML_FRONTEND_PORT=18080
mkdir -p "$ML_FRONTEND_VAR_DIR" "$ML_FRONTEND_CONTRACTS_ROOT"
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

## 16. Kubernetes Production Compatibility Constraints

- **KFE-01 (NetworkPolicy):** Proposed future production topology routes `/` to an independent Frontend Web Service, `/mgmt/*` to Management Service, and `/gateway/*` to the independent Gateway Service (PR #38) via approved Site Ingress/TLS. Only approved ingress peers may reach Management and Gateway Services; default-deny NetworkPolicies in [kubernetes-production-operations.md](../deployment/kubernetes-production-operations.md) must not be weakened. If a site places a reverse-proxy Pod in front of APIs, explicit ingress/egress NetworkPolicy peers are required.
- **KFE-02 (Deployment packaging):** The frontend uses its own independent multi-stage Web image ([frontend/Dockerfile](../../frontend/Dockerfile)), never adds Node.js to [Dockerfile.ml](../../Dockerfile.ml), requires no ML runtime PVC, no backend private runtime configuration, and no Kubernetes API privileges, and is intentionally excluded from [scripts/k8s_production.py](../../scripts/k8s_production.py) workload generation.
- **KFE-03 (Qualification boundary):** Passing local or Compose checks does not qualify Kubernetes Production Ingress, CNI policies, TLS, admission, or HA.
- **KFE-04 (Stateless replica independence):** The frontend never relies on sticky sessions or in-process backend state; every authenticated request attaches its in-memory Bearer token and trusts backend-authoritative validation across multi-replica Management and Gateway Pods.
- **KFE-05 (Signing-key rotation compatibility):** When backend JWT signing keys rotate and an active session begins receiving HTTP `401` responses from Management or Prediction Gateway, `SessionManager` immediately triggers single-flight invalidation, cancels in-flight session work, rotates the TanStack Query cache, and transitions cleanly to re-authentication with zero automatic retry loops.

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
  - Clean `npm ci`, deterministic codegen (`npm run verify:codegen`), strict `tsc --noEmit`, 125 Vitest unit and local HTTP integration tests covering FE-PR01 (`urlResolver`, `transport`, `generateApi`) and FE-PR02 (`session`, `returnTo`, `capabilitiesAndErrors`, `paginationAndRetry`, including `F01-A` in-flight discovery invalidation, `F02-A` real HTTP native Fetch streaming cancellation, and `F03`–`F07` regressions), production `vite build`, and bundle leak audit (`frontend/dist/`).
  - **Real MongoDB-backed authenticated HTTP verification:** Local `mongod` + real `bootstrap.ml_api:create_app()` (`root_path=/mgmt`) + real `bootstrap.ml_gateway:create_app()` (`root_path=/gateway`, `ML_GATEWAY_IDENTITY_PREFIX=/mgmt/api/v1/identity`) + real `manage.py create-admin` user provisioning (`alpha_predictor`, `alpha_trainer`, `beta_trainer`) behind Vite same-origin reverse proxy — verified login (`200`), `/me` (`200`), independent Management/Gateway capabilities, `403` preserving session, `POST /logout` (`204 No Content`) revoking tokens with `401` across both services, real SQL cross-tenant isolation (`200` for Tenant A vs `404` for Tenant B), live pagination endpoints (`MetadataPage`, Gateway cursor page, bounded Identity Users list), and direct unprefixed `/api/v1/identity/me` (`AuthClient` legacy compatibility).
  - **Real headless Google Chrome browser verification (CDP):** Verified against the built SPA served via `vite preview` + real MongoDB-backed backends (and a dedicated local HTTP harness for controlled discovery-failure and delayed-response scenarios) — discovery-gated Sign-In button disabled when Management discovery fails and enabled when optional Gateway returns `503`, deep-link `/diagnostics?section=capabilities` capture and post-login restoration, prediction-only sign-in showing empty Management capabilities and available Prediction capabilities, zero `localStorage`/`sessionStorage`/`document.cookie` usage, HTTP `204` sign-out clearing UI/cache, mounted React Query consumer isolation across Alice→Bob account switches with a delayed Account A response settling after Account B is active, full page reload clearing volatile memory and requiring re-authentication, same-origin enforcement across all requests, and zero console errors or page exceptions.
- **CI test-double-backed Web container smoke test:** [frontend-ci.yml](../../.github/workflows/frontend-ci.yml) builds `frontend/Dockerfile` and runs the hardened read-only Nginx container against loopback test-double-backed prefixed Management/Gateway apps alongside `npm run verify:codegen`, `npm run typecheck`, `npm test`, and `npm run build`. This validates Web runtime behavior, unit suites, and OpenAPI contracts; it does not replace full Compose/Kubernetes backend stack qualification.
- **Blocked locally (requires Docker / Linux CI):** Rebuilding and running the [frontend/Dockerfile](../../frontend/Dockerfile) Nginx container and [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml) live containers could not execute on the local macOS host because the Docker daemon was stopped (neither container file changed in FE-PR02; CI validates the Nginx container path).
- **Deferred scope:**
  - **FE-PR03:** Dynamic Prediction playground, schema-driven input validation, asynchronous job polling, and authenticated feature workflows.
  - **FE-PR04 / FE-PR05:** Production product UI, navigation shell, design system, and Identity Admin / governance workflows.
  - **WP D (Backend):** Server-side account reactivation and session-revival hardening.
  - **M4:** Production Kubernetes frontend manifests, Ingress/NetworkPolicy enrollment, and site qualification.
