# Dynamic MLflow credential provider

DMA-PR01 adds an explicitly constructed Infrastructure provider. The existing
MLflow writer and reader clients continue to use their configured authentication.
This provider has no runtime enrollment, environment configuration keys or
deployment command. [Provider source](../../src/infrastructure/mlflow/auth.py)

## Authentication exchange

![Provider and short-lived helper exchange the OAuth access token for a JWT and return the JWT over an anonymous pipe.](../diagrams/dynamic-mlflow-credential-exchange.svg)

1. The caller requests a lease. On a cache miss or refresh, one helper opens
   the configured secret file.
2. The helper posts form fields `grant_type=client_credentials`, `client_id`
   and `client_secret` to the configured OAuth endpoint. It requires a
   successful JSON object with a nonempty bearer-safe `access_token`.
3. The helper sends a GET to the configured JWT endpoint with the fixed query
   `get_jwt_key=true` and the OAuth token as the Authorization bearer. This
   request carries neither the client secret nor OAuth response cookies.
4. The helper requires a successful JSON object with a bearer-safe `jwt` and a
   positive finite number `expires_in_mins`. Boolean and string lifetimes,
   malformed JSON, duplicate fields, unexpected compression, and bodies over
   64 KiB fail closed. The returned lifetime is provisional service evidence.
   Service-side authorization remains authoritative.

The helper makes one attempt per exchange. It returns the JWT and lifetime over
an anonymous pipe after both stages complete. The OAuth access token stays in
the helper. The provider acquires credentials on demand without a background
refresh thread, a shared cache or token files.

## Construction and lease contract

| `AuthConfig` keyword | Contract |
| --- | --- |
| `oauth_endpoint`, `jwt_endpoint` | Explicit HTTPS URLs such as `https://oauth.example.invalid/v1/oauth` and `https://oauth.example.invalid/v1/mlflow`. Embedded userinfo, queries, fragments and invalid schemes are rejected. |
| `client_id` | Explicit application identifier supplied by the operator. |
| `secret_file` | Absolute path to a regular UTF-8 file up to 16 KiB. The helper strips final CR/LF line terminators, rejects blank text and other control characters, and accepts deployment-managed symlinks whose targets are regular files. |
| `ca_file` | Optional absolute path to an approved CA bundle. The default trust store is used when absent. An invalid or unreadable explicit bundle fails closed. |
| `proxy` | Optional explicit HTTP or HTTPS proxy without URL credentials, query or fragment. Its destination is trusted operator configuration. The helper uses the configured CA trust for HTTPS, including an HTTPS proxy. |
| `refresh_margin_seconds` | Finite nonnegative number with default 600. |
| `acquisition_timeout_seconds` | Finite positive upper budget with default 10. The caller's earlier deadline takes precedence. |

Construct `MLflowCredentialProvider(config)` and call
`get_credentials(deadline=..., minimum_validity_seconds=...)`. The optional
`clock` callable has the same monotonic timebase as the caller's deadline and
defaults to `time.monotonic`. The default minimum validity is zero, with a
strict requirement that the token remain unexpired.

A `CredentialLease` exposes `token` explicitly, `expires_at` in the provider
clock's timebase, and an opaque `generation`. Each returned lease is a
snapshot. Ordinary representation and serialization provide no token or
configuration values. Keep the lease in memory and pass only its generation to
`invalidate(generation)`. Invalidation discards a matching current cached
credential. A generation from an older lease or another provider instance
cannot invalidate a newer lease. It performs no remote operation.

## Lifetime, concurrency and deadline

The instance holds one cached JWT. Expiration is measured from the start of
the exchange, charging the whole acquisition duration against the reported
lifetime. At publication the refresh threshold is expiration minus the smaller
of the configured margin or half of the then-remaining lifetime. This leaves
a positive reuse window for short-lived tokens. A cache hit requires current
time strictly before the refresh threshold and expiry, and at least the
caller's minimum remaining validity. A caller with a larger minimum may
trigger a refresh earlier.

A short state lock selects one leader. Concurrent callers share its in-flight
result, wait only within their own deadlines, and recheck the current
generation, deadline and validity at the lease decision. Cache hits use the
same clock snapshot for deadline and validity checks. The leader's minimum
validity governs publication. If publication succeeds, each waiter separately
checks its own minimum. A waiter whose requirement is unmet receives a failure
without starting another exchange. A failed publication is shared by waiters
with time remaining, even when a waiter specified a lower minimum.

Publication uses only the remaining acquisition budget for the state lock.
If the lock is unavailable by that deadline, the leader resolves the existing
Future with a timeout outside the state lock. A later explicit caller replaces
that completed flight under the lock. Starting
a refresh discards the previous cached JWT because the exchange could revoke
it even if its response is lost. The provider does not retry the HTTP request
or fall back to the previous JWT, a static token, passwords or anonymous
access.

The earlier of the caller's absolute monotonic deadline and the configured
budget covers waiting, secret reading, TLS, both requests, validation and
publication. Each HTTP request receives only the remaining budget. The parent
bounds the entire helper with `communicate(timeout=...)`, kills and reaps it
on timeout, and rejects any late result. This bounds trickling bodies and DNS,
connect or TLS stalls even when per-read timeouts would keep resetting.
OS scheduling, process creation and mandatory reaping can add a small return
overhead after the deadline. A local kill cannot establish whether the remote
exchange issued a token.

## Trust and errors

Configuration is supplied by an authorized operator and is outside the public
API trust boundary. Keep the secret file and any deployment-managed target
private to the authorized runtime identity, ideally via a read-only secret
mount. The helper verifies the opened descriptor before a bounded read and
does not change its permissions. It uses an isolated Python invocation, an
empty environment and closed unrelated descriptors. Ambient proxies, netrc,
CA overrides and MLflow credentials have no effect. Both exchanges verify TLS
and reject every redirect, including same-origin redirects. Sensitive values
are neither logged nor included in returned errors. Python does not promise
zeroization of strings in memory.

`AuthFailure.diagnostics()` returns only `error_code`, `failure_stage`,
`http_status` and `retryable`.

| Error code | Typical cause | Retryable |
| --- | --- | --- |
| `MLFLOW_AUTH_CONFIG_INVALID` | Explicit input rejected or secret source invalid | No |
| `AUTHENTICATION_FAILURE` / `AUTHORIZATION_FAILURE` | HTTP 401 / 403 | No |
| `REQUEST_REJECTED` | Redirect or other request rejection | No |
| `RATE_LIMITED` / `DEPENDENCY_UNAVAILABLE` | HTTP 429 / 5xx, except 504 | Yes |
| `DEPENDENCY_TIMEOUT` / `CONNECTION_FAILURE` | Budget, HTTP 408/504, or transport failure | Yes |
| `MLFLOW_AUTH_TLS_FAILED` | TLS or supplied CA validation failure | No |
| `MLFLOW_TOKEN_RESPONSE_INVALID` | Invalid token fields, insufficient validity or obsolete result | No |
| `UNEXPECTED_ERROR` | Unexpected local helper or result failure | No |

Stages locate configuration, secret read, lock wait, the OAuth or JWT
exchange, response validation, deadline or helper. Classifications describe
observed client-side behavior. They do not establish enterprise gateway
semantics. [Synthetic and real loopback TLS tests](../../tests/ml/test_mlflow_auth.py)

## Runtime integration handoff

DMA-PR02 can adapt the existing MLflow Transport and process-environment
seams. It must translate the remaining epoch-clock operation budget to an
absolute monotonic deadline at the provider boundary, preserving the existing
general 12-second budget, 30-second artifact and metrics budget and earlier
caller deadline. Projection would use the JWT only as the approved child
process tracking bearer. Provider failures may be grouped as
`MLFLOW_TOKEN_FETCH_FAILED` when mapped to the existing pre-dispatch error
contract. Acquisition alone establishes no MLflow SDK dispatch. Operation
recovery, Writer/Reader enforcement and existing static/basic authentication
remain under their current contracts. [Current transport](../../src/infrastructure/mlflow/transport.py)

## Deployment compatibility and security requirements

### Q01 — Independent credential lifecycles

Use process-local credential providers as the runtime integration design.
Consumers with the same identity within a process may reuse a provider;
separate processes maintain independent caches. This design requires a
compatible token issuer to support overlapping validity of independently
issued credentials for the same identity. Token issuance and revocation
semantics are provider-specific; JWT format alone does not guarantee
coexistence. Verify this prerequisite before enabling dynamic authentication
in a target deployment.

Do not introduce a shared token store, distributed refresh lock or broker
for compatible deployments. Preserve strict refresh-failure behavior,
generation-aware invalidation, minimum validity checks and operation
deadlines. Do not assume that an unexpired token cannot be revoked. A
deployment that cannot satisfy the coexistence requirement is not qualified
for this runtime design.

### Q02 — Least-privilege identity separation

Use distinct writer and reader service identities. Authentication establishes
identity; authorization must be enforced by the destination service and any
applicable artifact storage boundary. Do not infer privileges from a token,
a client identifier or separate credential configuration alone.

Grant the writer only the permissions required for governed tracking,
registration and recovery. Grant the reader only the permissions required
for approved model and artifact retrieval. Verify resource-scoped access
and denial of unauthorized writes and access to unshared resources.
Preserve role-scoped credential projection; do not expose writer credentials
or unnecessary client secrets to serving processes.

### Qualification requirements

- Verify overlapping token validity and independent refresh without restart
  or fallback, and exercise expiration, revocation, rate limits and bounded
  dependency failure.
- Verify distinct identities, resource-scoped permissions, positive writer
  operations, authorized reader retrieval and negative authorization cases.
- Verify model registry, model-version and artifact storage permissions on the
  actual deployment path, including exact-bundle materialization.
- Verify secret rotation, TLS trust, gateway error classification, credential
  isolation and the existing lifecycle, recovery and fencing contracts.
- Keep deployment-specific configuration and operational evidence in approved
  private locations. Use synthetic fixtures and examples in the repository.

Q01 and Q02 are closed as architecture-design questions for DMA-PR02.
The compatibility requirements remain mandatory deployment prerequisites;
this decision does not claim any particular external service has passed them.
The provider is not yet integrated into runtime composition. Existing
SITE qualification and release gates remain unchanged.
