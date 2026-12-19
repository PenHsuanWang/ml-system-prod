# Dynamic MLflow credential provider

The governed runtime optionally uses the Infrastructure credential provider
for MLflow tracking, registry writes, recovery and exact-bundle reads.
Existing static token, Basic and unauthenticated configurations are supported.
[Provider source](../../src/infrastructure/mlflow/auth.py)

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
`invalidate(generation)`. Invalidation marks the matching cached snapshot
unusable without waiting for the state lock. A newer snapshot or another
provider's cache remains usable according to its own generation and
validity. Invalidation performs no remote operation.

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

## Runtime configuration and role ownership

`MLSettings` accepts independent `AuthConfig` objects. Its current runtime
loader reads the following inputs for either `ML_MLFLOW_WRITER_` or
`ML_MLFLOW_READER_`. The absence of all fields for an identity keeps that
identity on its existing profile. External and Hybrid Compose support enrollment
through the initializer. Native Kubernetes continues to use static enrollment.

| Suffix | Input |
| --- | --- |
| `OAUTH_ENDPOINT` | Required explicit HTTPS OAuth endpoint. |
| `JWT_ENDPOINT` | Required explicit HTTPS JWT endpoint. |
| `CLIENT_ID` | Required service client identifier. |
| `SECRET_FILE` | Required absolute path to the provider's private credential file. |
| `CA_FILE` | Optional absolute path to the trust bundle for the credential exchange. |
| `PROXY` | Optional explicitly configured proxy for the credential exchange. |

Use an explicit HTTPS `ML_TRACKING_URI` for dynamic mode. The exchange
trust bundle and proxy are specific to the exchange. The MLflow SDK helper
continues to use `MLFLOW_TRACKING_SERVER_CERT_PATH` and the approved tracking
network settings. Dynamic artifact operations require an authority-free
`mlflow-artifacts:/` reference served through the configured tracking
authority. They operate on the repository selected from the verified run
metadata.

Writer transports are reused by the Supervisor and Control composition
within each runtime. Historical synchronization enrollment uses the writer
and preserves the configured store ID and origin checks. The reader
materializer is reused for evaluation and local deployment preparation.
Prediction contract publication uses the same scoped reader composition
for its dedicated Compose service. When a dynamic writer is configured, these
artifact consumers require a distinct dynamic reader or a complete scoped
static Basic or bearer reader. Unscoped credentials cannot satisfy this
requirement. Local Control obtains and verifies the exact bundle in either
mixed or fully dynamic profiles. The Serving child receives the prepared
cache context, verifies the exact bundle and performs predictions. If the required prepared cache entry
is absent, startup fails without a remote read. Future starts with a cold
cache use the parent's configured reader transport.

The configuration rejects incomplete settings, a shared configured client
identifier or secret path between two dynamic identities, and simultaneous
static and dynamic credentials for one identity. Blank credentials,
incomplete Basic credentials and a bearer value containing whitespace
are rejected before SDK dispatch. The historical writer
SDK keys are `MLFLOW_TRACKING_USERNAME`, `MLFLOW_TRACKING_PASSWORD` and
`MLFLOW_TRACKING_TOKEN`. Reader static inputs are the corresponding
`ML_SERVING_MLFLOW_USERNAME`, `ML_SERVING_MLFLOW_PASSWORD` and
`ML_SERVING_MLFLOW_TOKEN`. The standalone static Serving startup path
continues to use the scoped reader variables. If neither scoped reader nor
dynamic writer or reader is configured, evaluation and contract publication
preserve their historical ambient SDK profile. A configured dynamic writer
is never acquired for a reader call. Check real identity separation and
permissions at the deployment boundary.

## Transport deadlines and dispatch evidence

The Transport starts one monotonic deadline for the operation, using the
earlier of its 12-second general budget or 30-second artifact/metrics budget
and the caller's epoch deadline. It requests sufficient lease validity for
the remaining operation, then charges local setup, dispatch fencing, the
helper's execution, result decoding and cleanup to the same budget. Local
process creation, filesystem calls and mandatory child reaping may add
shutdown overhead. Only the leased JWT is added to the isolated SDK helper's
environment. OAuth endpoints, client credentials and secret paths stay in
the provider and its exchange helper.

Acquisition failures report sanitized `NotDispatched` evidence. OAuth/JWT
HTTP status is distinct from SDK HTTP status. A verified SDK HTTP 401
invalidates only the used generation. A lookup or metadata read can retry
once, within the original deadline. A 403 is authorization denial. An
SDK-only code lacking HTTP status cannot authorize an authentication retry.
Writes and artifact downloads are never replayed by the Transport. Each
later materialization starts with fresh staging. The tracking journal
continues to govern uncertain mutation outcomes and verified adoption.
[Transport](../../src/infrastructure/mlflow/transport.py) ·
[Tracking adapter](../../src/infrastructure/mlflow/tracking.py)

## External and Hybrid Compose enrollment

```mermaid
flowchart LR
    Init["Initializer and private transaction"] --> Roles["Private role JSON"]
    Init --> Writer["Writer credential directory"]
    Init --> Reader["Reader credential directory"]
    Roles --> Entry["Validated deployment entrypoint"]
    Writer --> Workers["Supervisor, Control, Operator"]
    Reader --> Workers
    Reader --> Publisher["Contract Publisher"]
    Entry --> Workers
    Entry --> Publisher
    Workers --> Exchange["Scoped OAuth and JWT exchange"]
    Publisher --> Exchange
    Exchange --> SDK["Bounded MLflow SDK helper"]
    Workers --> Bundle["Verified prepared bundle"]
    Bundle --> Serving["Local Serving"]
```

1. Run `ml-system init --profile external` or `ml-system init --profile hybrid` as
   the configured non-root runtime user. For an upgrade, retain the private root,
   project name, runtime root, named volumes and database and Identity logins.
2. Select `dynamic` separately for each approved identity. Enter the verified
   HTTPS OAuth and JWT exchange endpoints and client ID in the hidden prompts.
   Import the client secret from an owner-only file. If the exchange requires its
   own CA or proxy, supply the approved private trust file or explicit proxy.
   A synthetic exchange URL is `https://identity.example/token`, and SDK traffic
   can use `https://tracking.example/mlflow`.
3. Select `basic` or `token` for a mixed profile. A dynamic writer requires an
   explicit reader. Select `keep` during subsequent initialization to retain the
   stored profile. An explicit change replaces that scope's role fields.
   Review the planned files, select private backup where appropriate and confirm
   the transaction. Cancellation before the write leaves existing files intact.
4. Use the Compose file list printed by setup. It adds only the selected
   `compose.ml.mlflow-writer.yaml` and `compose.ml.mlflow-reader.yaml` overlays.
   The dotenv carries host directory paths. Role JSON carries the exchange
   configuration and fixed container-side references. Keep full rendered
   Compose output private because other deployment settings may be sensitive.
5. Keep each scope's `client-secret` and optional `exchange-ca.pem` inside its
   own directory mounted under `/run/mlflow-auth`. Use directories of mode
   `0700` and owner-only regular files with mode `0400` or `0600`. Keep
   links, backups, unrelated files and writable runtime storage outside these
   mounts. The SDK tracking trust configuration remains separate.

| Role | Writer | Reader |
| --- | --- | --- |
| Supervisor, Control, Operator | Approved writer | Approved reader for the applicable profile |
| Contract Publisher | None | Scoped reader |
| Management, Gateway, Relay, Ingestion Worker, Dataset Build Worker, Migration | None | None |
| Prepared-bundle local Serving | No authentication projected | No authentication projected |
| Native Kubernetes Serving | None | Existing static reader |

Use the named `contract-publisher` service under the `publish` profile. Overriding the Operator's runtime
role leaves its original mounts attached. The prepared-bundle Serving child
receives no projected OAuth or MLflow token configuration. A child inside
Control shares that container's runtime UID and filesystem boundary.

### Client-secret rotation and rollback

1. Arrange issuance and revocation with the identity operator. Schedule a
   maintenance window and quiesce affected clients. For an existing ACTIVE
   route, privately record its deployment ID, generation, approval, spec and
   artifact digests, route revision and an authorized prediction result.
   Preserve the database, artifact store, runtime directory and Serving lock
   inode. Check the original runtime's ownership evidence before replacement.
   [Serving recovery procedure](../serving-runtime-recovery.md#operator-procedure)
2. Use the same Compose project, generated overlay list and immutable release
   image throughout. In Hybrid, stop the running frontend before stopping
   Gateway. Gateway uses `network_mode: service:control`. Stop Gateway before
   replacing Control so the dependent service can join the new namespace.
3. Import the new approved secret with the initializer. Keep the saved exchange
   proxy and CA by leaving those fields blank. To clear either intentionally,
   enter `direct` for the proxy or `system` for the CA. Retain the prior role
   JSON, dotenv and secret files in a separate private backup outside deployed
   mounts and runtime storage. Before starting the affected services, review
   the rendered mounts, image identity and source revision, then run the
   applicable configuration checks on the new inputs.
4. Recreate Supervisor and Control, wait for Control to start, then recreate
   Gateway. The examples use the existing project wrapper for each deployment
   model. Run only the commands for the deployed model, and use the frontend
   commands only when it is part of the deployment.

   External:

   ```sh
   ml_release_compose stop gateway
   # Import and validate the replacement inputs before starting the roles.
   ml_release_compose up -d --no-deps --force-recreate supervisor control
   ml_release_compose ps supervisor control
   ml_release_compose up -d --no-deps --force-recreate gateway
   ```

   Hybrid:

   ```sh
   hybrid --profile frontend stop frontend
   hybrid stop gateway
   # Import and validate the replacement inputs before starting the roles.
   hybrid up -d --no-deps --force-recreate supervisor control
   hybrid ps supervisor control
   hybrid up -d --no-deps --force-recreate gateway
   # Verify Management and the new Gateway are ready before starting Web.
   hybrid --profile frontend up -d --no-deps --wait --wait-timeout 180 frontend
   ```

5. Check that Gateway's `HostConfig.NetworkMode` is `container:<Control ID>`
   using the full ID of the **new** Control container. With the selected
   Compose wrapper, obtain each container ID with `ps -q SERVICE`, then read
   the full Control ID with `docker inspect --format '{{.Id}}'` and the
   Gateway network mode with `docker inspect --format '{{.HostConfig.NetworkMode}}'`.
   Confirm service readiness and authorized prediction on the existing ACTIVE
   assignment. Compare the deployment ID, generation, approval and artifact
   digest, and check the route revision and owner transition against the
   Serving recovery contract. In Hybrid, confirm readiness through Web at
   `/mgmt/health/ready` and `/gateway/health/ready` and verify an authenticated
   prediction through Web's Gateway path. Before starting Web, check
   `hybrid ps management gateway` for healthy services. For External, probe
   `/health/ready` on the configured Management and Prediction host ports.
   Starting Web after the new Gateway is ready lets its proxy resolve the
   current Control upstream.
6. Verify scoped exchanges and the required SDK operations through the
   recreated consumers. Start Operator and Contract Publisher as fresh
   one-shot containers when applicable. An atomic file replacement can leave
   a file bind attached to the previous inode. A replaced directory mount
   also requires recreation. Recreate the affected roles even for a file
   inside a stable directory. The mounted replacement and authenticated
   operation provide rotation evidence. JWT refresh verifies token renewal.
7. If a check fails, keep ingress quiesced and retain sanitized evidence.
   Stop frontend when deployed, then stop Gateway. Restore the approved,
   still-valid files and their corresponding role JSON and dotenv. Render
   and validate the restored configuration, repeat the same recreation order
   and verify the new namespace, readiness and authorized prediction before
   resuming traffic. If the former credential is no longer valid, obtain a
   replacement through the identity operator. Keep backups private for their
   approved retention period.

#### Pending DMA-PR04 container witness

Run rotation and rollback against the exact immutable candidate in actual
External Docker Compose and in Hybrid with Web enrolled where applicable.
Record the old and new container IDs, observed runtime UID and read-only
mounts, and confirm the mounted replacement using synthetic inputs. Record
Gateway's attachment to the replacement Control namespace. Compare
`/proc/self/ns/net` from inside both new containers to confirm they share the
namespace, and compare it with the recorded pre-rotation namespace. Retain
readiness checks, authenticated prediction provenance on the existing ACTIVE
assignment and Hybrid proxy recovery. Exercise rollback with a controlled invalid replacement
and a still-valid previous secret. Verify restoration and owned-resource
cleanup. Report sanitized outcomes and keep private configuration outside Git.
Rendered topology provides configuration evidence. Container startup, the
mounted replacement, network reattachment and route recovery require
independent runtime evidence.

### Bounded dependency qualification

Render the model with both `--profile ops` and `--profile publish`. Capture the
model and approved image inspection as private JSON. Run `python -m bootstrap.deployment_cli preflight --compose-config "$MODEL" --image-inspect "$IMAGE_INSPECT" --output "$PREFLIGHT_RECEIPT"`
on the enrollment host as the non-root account that owns the private inputs.
For an enrolled dynamic deployment, preflight requires readable role JSON for
every selected service and applies the runtime checks for required fields,
allowed fields and authentication profiles. It verifies each declared dynamic
credential directory and referenced file. Preflight inventories every declared
bind, secret and config on selected roles. It allows the designated private role
JSON and tracking CA, and the existing role-specific provider mounts. It rejects
additional named secrets and configs, inherited mounts, mounts that shadow
approved file targets, and other mounted paths that alias a declared private
role JSON or contain it. Preflight checks visible path aliases and hard links on
the enrollment host. A successful dynamic receipt reports
`private_configuration_verified: true`. The legacy Compose and image metadata
check reports `private_configuration_verified: false`. An absent or unreadable
input in a model with dynamic enrollment causes preflight to fail.

The initializer and dynamic preflight require the declared Compose UID and GID
to match the enrollment account's effective UID and GID. The role JSON and
credential files must be regular owner-only files with mode `0400` or `0600`.
The dynamic directories must belong to that UID and remain private. A matching
numeric UID is usable only where the container sees the same owner for the
bind-mounted input. Rootless Docker, user namespace remapping, remote daemons
and network filesystems can change what the container sees. Prove effective
ownership and read access in the actual container on the selected Docker host.
Keep the files owner-only and use an approved identity mapping if they differ.

Preflight establishes offline private role and model checks. The actual
container mount and rotation witnesses remain part of deployment qualification.
Use the existing Operator Compose command for
`bootstrap.deployment_cli qualify-mlflow` with an approved experiment and model
prefix. This operation retains a qualification run and registered model version.

The qualifying writer exercises metrics, tracking-proxied artifacts with a
verified digest and registration. A separate reader subprocess proves retrieval
of the same artifact and explicit tracking and registry write denial. Dynamic
operations use the existing provider and bounded SDK execution. Reconcile the
recorded run ID before taking corrective action after an uncertain mutation.
Store actual operational evidence in approved private storage. A successful
controlled dependency probe leaves external SITE qualification and release
approval pending.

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
Runtime integration is implemented. External deployment qualification
and existing release gates remain independent.
