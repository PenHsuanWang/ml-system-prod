# Frontend Integration Foundation Contract (FE-PR01)

This contract documents the implemented FE-PR01 web runtime, dual-service same-origin transport, OpenAPI type generation pipeline, and opt-in Docker Compose integration profile. For authoritative backend HTTP workflow semantics, see [frontend-integration.md](../frontend-integration.md) and the [API design standard](../standards/api-design-standard.md).

## 1. Supported Development Environments & Toolchain

- **Node.js:** Pinned to Node.js 22 LTS in [frontend/.nvmrc](../../frontend/.nvmrc) (`engines.node >= 22.12.0` in [frontend/package.json](../../frontend/package.json)); install reproducibly with `npm ci` against [frontend/package-lock.json](../../frontend/package-lock.json).
- **Python:** Python 3.12 for running backend services and [scripts/export_openapi.py](../../scripts/export_openapi.py).
- **Direct frontend dependencies:**

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `react` / `react-dom` | `19.3.1` | MIT | Minimal SPA diagnostic rendering |
| `typescript` | `5.9.3` | Apache-2.0 | Strict static type checking (compatible with `openapi-typescript` `^5.x` peer requirement) |
| `vite` | `8.4.0` | MIT | Production bundling and local same-origin reverse proxy |
| `@vitejs/plugin-react` | `6.3.0` | MIT | React JSX/HMR integration for Vite |
| `openapi-typescript` | `7.13.0` | MIT | Deterministic OpenAPI 3.1 to TypeScript generation |
| `vitest` | `5.1.2` | MIT | Unit tests for URL security, transport, and codegen guards |
| `@types/react`, `@types/react-dom`, `@types/node` | `19.3.3`, `19.3.0`, `22.20.7` | MIT | TypeScript ambient definitions |

The existing [frontend/auth-client.ts](../../frontend/auth-client.ts) is preserved unchanged and verified under TypeScript strict mode.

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

## 8. Opt-in Docker Compose Integration Procedure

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

## 9. Kubernetes Production Compatibility Constraints

- **KFE-01 (NetworkPolicy):** Proposed future production topology routes `/` to an independent Frontend Web Service, `/mgmt/*` to Management Service, and `/gateway/*` to the independent Gateway Service (PR #38) via approved Site Ingress/TLS. Only approved ingress peers may reach Management and Gateway Services; default-deny NetworkPolicies in [kubernetes-production-operations.md](../deployment/kubernetes-production-operations.md) must not be weakened. If a site places a reverse-proxy Pod in front of APIs, explicit ingress/egress NetworkPolicy peers are required.
- **KFE-02 (Deployment packaging):** The frontend uses its own independent multi-stage Web image ([frontend/Dockerfile](../../frontend/Dockerfile)), never adds Node.js to [Dockerfile.ml](../../Dockerfile.ml), requires no ML runtime PVC, no backend private runtime configuration, and no Kubernetes API privileges, and is intentionally excluded from [scripts/k8s_production.py](../../scripts/k8s_production.py) workload generation.
- **KFE-03 (Qualification boundary):** Passing local or Compose checks does not qualify Kubernetes Production Ingress, CNI policies, TLS, admission, or HA.

## 10. Verification Scope, Limitations, and Deferred Work

- **Verified locally (macOS):** Clean `npm ci`, deterministic codegen (`npm run verify:codegen`), strict `tsc --noEmit`, Vitest unit tests (URL security, full-lifecycle transport deadlines/aborts, safe error metadata, codegen fail-closed provenance and external-`$ref` guards), production `vite build`, live prefixed & unprefixed Uvicorn + Vite proxy HTTP checks (including 64 KiB vs 8 MiB body limits, docs/assets, health probes, and unknown API/asset 404s), real OpenAPI export via `scripts/export_prefixed_compose_contracts.py` and `scripts/export_openapi.py --verify-only`, and real headless Google Chrome browser verification against the built SPA served via `vite preview`.
- **CI test-double-backed Web container smoke test:** [frontend-ci.yml](../../.github/workflows/frontend-ci.yml) builds `frontend/Dockerfile` and runs the hardened read-only Nginx container against loopback test-double-backed prefixed Management/Gateway apps to verify Nginx location precedence, read-only `/tmp` tmpfs startup, docs/OpenAPI/health routes, prefix-lookalike rejection, and 64 KiB vs 8 MiB body limits. This smoke test validates Web runtime behavior and OpenAPI contracts; it does not replace full Compose/Kubernetes backend stack qualification.
- **Blocked locally (requires Docker / Linux CI):** Building and running [frontend/Dockerfile](../../frontend/Dockerfile) (`FE01-V23`) and running live containers for [compose.ml.frontend.yaml](../../compose.ml.frontend.yaml) could not execute on the local macOS host because the Docker daemon was not running; Compose resolution (`docker compose config`) was verified offline.
- **Deferred scope:**
  - **FE-PR02:** Shared Session Manager, login/logout UI, capability-driven discovery, complete Error/Pagination adapters, authenticated resource-link verification (`status_url`, `detail_url`, `predict_url`).
  - **FE-PR03:** Authenticated browser E2E integration, dynamic Prediction input/schema validation, asynchronous job polling.
  - **M4:** Production Kubernetes frontend manifests, Ingress/NetworkPolicy enrollment, and site qualification.
