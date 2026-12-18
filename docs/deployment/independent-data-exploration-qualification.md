# Qualify independent data exploration

Use the existing Management and Identity setup. Keep required SQL and platform
dependencies, disable acquisition with `ML_INGESTION_ENABLED=false`, and
enable the approved discovery capabilities independently. The generated
configuration and policies belong to the deployment operator.

| Capability | Flag | Enrollment inputs |
|---|---|---|
| Databricks | `ML_CATALOG_ENABLED` | `ML_CATALOG_CONNECTIONS_FILE`, `ML_CATALOG_POLICY_FILE` and the reserved discovery OAuth or PAT reference |
| Oracle | `ML_CATALOG_ORACLE_ENABLED` | `ML_CATALOG_ORACLE_CONNECTIONS_FILE`, `ML_CATALOG_ORACLE_POLICY_FILE` and the dedicated TCPS identity |
| S3 compatible | `ML_CATALOG_S3_ENABLED` | `ML_CATALOG_S3_CONNECTIONS_FILE`, `ML_CATALOG_S3_POLICY_FILE` and dedicated HTTPS access-key, secret-key and optional session-token files |

Use the [existing enrollment procedure](multi-source-provider-enrollment.md)
and [native policy examples](../multi-source-catalog-discovery.md#manual-enrollment).
Compose binds only the necessary provider directories. Kubernetes uses the
existing role-specific immutable Secret projection and private runtime copy.
If the configuration still contains acquisition enrollment, the existing
wiring can compare configured discovery and acquisition identities.

## Verify a Catalog-only session

Grant `ml.catalog.read` through the existing Identity procedure. Add explicit
tenant, actor, connection and resource grants to the provider policy. Compare
the requested paths against a second tenant, another actor and principals
with only source, ingest, train or predict authority.

1. Sign in at `/studio/catalog`. Use an account that has only Catalog read
   authority. Browse a known authorized area without entering Source Manager.
2. Read `GET /api/v1/platform/capabilities` as that account. Databricks uses
   `/api/v1/catalog/connections` as the Catalog capability entry point.
   Native-only uses `/api/v1/catalog/native/providers`. All-off omits both
   Catalog route groups and the capability.
3. Where mounted, `GET /api/v1/catalog/native/providers` reports configured
   providers. Check each active provider's scoped connection list, then execute
   an authorized metadata read. An enabled provider with no matching grants
   has no visible connections. It cannot disclose resource metadata.
4. Check that no registration or ingestion route is mounted when acquisition
   is off. Verify no business writes or queue commands and no artifacts,
   snapshots, datasets, training jobs or deployments are created by browsing.
5. Try out-of-scope identifiers and invalid bounds before any provider calls.
   Revoke a grant during a controlled delayed request and verify the response
   discloses no metadata. Inspect private evidence for sanitized error codes
   and unexpected writable paths.
6. Switch providers, change sessions and log out. Discard obsolete metadata.
   Check distinct disabled, empty, denied, unavailable and timeout states.
   A canceled browser request is evidence of UI cancellation only.

## Run qualification

Use the project's Python version, pinned provider locks and generated frontend
contracts. Test addresses, accounts and metadata must be disposable. Do not
stop another user's services to clear a port.

```sh
python -m pytest tests/ml/catalog tests/test_boundaries.py -q -rs
python -m pytest tests/ml/ingestion/test_multi_source_approval.py \
  tests/ml/ingestion/test_source_management.py \
  tests/ml/integration/test_multi_source_operations.py \
  tests/ml/integration/test_multi_source_lifecycle.py -q
npm --prefix frontend run verify:codegen
npm --prefix frontend run typecheck
REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm --prefix frontend test
npm --prefix frontend run build
```

Start the existing synthetic fixture in a disposable directory and pass its
generated reader ID to the existing Playwright profile.

```sh
python -m tests.ml.catalog.native_browser_fixture \
  --work "$PRIVATE_FIXTURE" --assets frontend/dist --port "$OWNED_PORT"
# In a separate shell with the same fixture settings:
export DIE_BROWSER_READER_ID="$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["reader_id"])' "$PRIVATE_FIXTURE/actors.json")"
export PLAYWRIGHT_BASE_URL="http://127.0.0.1:$OWNED_PORT"
PLAYWRIGHT_E2E_PROFILE=native-discovery npm --prefix frontend run test:e2e
```

Run Browser-Q01 and Browser-Q02 on separate fixtures and unused loopback
ports. With the pinned native SDKs installed, start the following fixture with
`PROVIDER=oracle` or `PROVIDER=s3` in a fresh private directory.

```sh
python -m tests.ml.catalog.native_browser_fixture \
  --work "$PRIVATE_FIXTURE" --assets frontend/dist --port "$OWNED_PORT" \
  --discovery-only "$PROVIDER"
# In a separate shell, use the same provider and port:
PLAYWRIGHT_BASE_URL="http://127.0.0.1:$OWNED_PORT" \
  PLAYWRIGHT_E2E_PROFILE=native-discovery \
  DIE_BROWSER_DISCOVERY_ONLY="$PROVIDER" \
  npm --prefix frontend run test:e2e -- --grep "actual discovery-only fixture: $PROVIDER"
```

These profiles use Management's actual provider flags and private synthetic
connection and policy files. The browser signs in as a Catalog-only reader.
The fixtures control remote metadata reads, and the production factory
mounts no acquisition routes. The browser asserts the disabled selections
send no metadata GETs and the enabled hierarchy sends only its four expected
GETs after returning to the chosen provider. The default mixed fixture also
exercises Source Manager and ingestion. IDE-PR05 adds real Management browser
Find, Verify, Inspect and Copy checks in the Oracle-only and S3-only fixtures.
Use the same launcher with `PROVIDER=databricks` for the Databricks-only
fixture. To run the new cases, select the matching `unified explorer:`
scenario in the Playwright profile. The `--discovery-only off` fixture
supports provider-disabled OpenAPI export and code generation.

Retain the actual disposable TLS MinIO obligation from IDE-PR04 AC47 /
FIX-AC34. The Explorer's Chromium fixtures use controlled provider edges.
IDE-PR06 owns the site-specific warehouse, Oracle, S3, Compose, Kubernetes,
proxy and ingress qualification.

Stop the owned fixture on completion. Use the existing
`scripts.qualify_catalog_runtime` runner for real proxy and bounded process
qualifications. Review the [integrated qualification guide](multi-source-integrated-qualification.md)
for Compose and Kubernetes runner prerequisites and exact-case provenance.
Rendered Compose models and offline Kustomize do not establish live isolation.
A synthetic SDK fixture establishes its controlled protocol and application
assertions. Disposable TLS MinIO evidence is separate from enterprise S3.

## Verify native runtime through Nginx

On an eligible disposable host, preload the approved default Nginx image
and run `python -m scripts.qualify_catalog_runtime --output "$EVIDENCE_DIR/catalog-runtime.json"`.
The same runner verifies both Oracle and S3 against one production
NativeRuntime and the actual Management routes. Only the external
metadata edges use controlled fixture workers. The worker markers and
observed child PIDs establish local worker start, peer isolation, physical
exit and capacity recovery. They do not establish termination of a
remote Oracle or Databricks operation.

Require the [full scenario manifest](ide-site-qualification-checklist.md#inspect-the-ide-pr06-fix01-runtime-witnesses).
The production 30-second native budget, two slots and 256 KiB response
bound remain in effect. The timeout scenarios explicitly select a
separate five-second test runtime with the same two slots.

## Qualify Databricks exact lookup and search

Use a Catalog-only reader and a discovery-only Databricks identity.
Use the [Databricks API contract](../multi-source-catalog-discovery.md#databricks-exact-lookup-and-prefix-search)
to verify an enrolled exact target and a literal prefix in one authorized
schema. Include an unauthorized sibling target and a prefix containing an
underscore. Use the controlled HTTP regression for the offset ceiling.
Capture status, bounded timings and the candidate revision in private evidence. Run actual warehouse checks only against the approved
site fixture.

NativeRuntime's recovery test uses a short budget for timeout injection
and a separate bounded budget for the successful probe on the same
runtime. Host repetitions qualify the test correction locally. The existing
[Backend Stack](../../.github/workflows/ml-ci.yml) gate remains required to
close the PR #94 CI exception.

## Qualify Oracle exact lookup and search

In an approved Oracle discovery-only profile, use a Catalog-only reader and
the enrolled metadata credential. Verify the exact enrolled owner/table
and a literal prefix within that owner. Include an unauthorized sibling and
an underscore prefix against approved test metadata. Capture the database
version, effective character comparison, statuses and candidate revision in
private evidence. The controlled SDK and SQL tests cover value binding,
literal matching, owner validation and cancellation. A new live result is
required for the enrolled database version and collation.
[Oracle API contract](../multi-source-catalog-discovery.md#oracle-exact-lookup-and-prefix-search)

## Qualify S3 exact lookup and search

Use an approved S3-only discovery profile and a Catalog reader. Provision
synthetic fixtures with a separate authorized identity. Enroll a discovery
identity that can list the approved bucket and prefixes with TLS verification.
Verify exact, missing and same-prefix neighboring keys, literal `%2F`, plus,
whitespace, non-ASCII keys and both real folder markers and virtual prefixes.
Use Browse, Exact Lookup and Scoped Search to verify distinct space and plus
keys, including a root containing both characters. Check a filtered empty
continuation and rejected cross-operation or changed-query cursors.

The existing provider Compose runner's `--with-disposable-minio` mode
provisions a TLS fixture with a separate setup identity and a list-only
discovery identity. It checks actual wire encoding before enrolling
`form_urlencoded`, then directly exercises all three Management Discovery
operations. Its evidence includes the MinIO image identity, server version,
trust, encoding mode, pagination, prefix isolation and owned-resource cleanup.
Use a candidate-bound provider image and the documented Docker storage
preflight. The acquisition publication result and controlled SDK tests each
have their own evidence.
[Existing TLS MinIO procedure](multi-source-integrated-qualification.md#3-provider-enabled-docker-compose-runtime-q2) ·
[S3 API contract](../multi-source-catalog-discovery.md#s3-exact-object-lookup-and-prefix-search)

## Recover native discovery capacity

Oracle and S3 share two worker slots per Management process by default. After
normal completion, timeout or cancellation, the waiter checks physical exit
before returning the slot. Cleanup allows an initial 50 ms join and up to
two forced-stop attempts with joins bounded to 500 ms each. If exit remains
unconfirmed, Management logs `catalog.native.cleanup_incomplete` without
SDK details and retains the slot for the lifetime of that process. Each
unconfirmed cleanup reduces the shared capacity by one. When both slots
are held, new native discovery reads return the existing capacity error.

First allow ordinary in-flight reads to finish and check the Management
logs for the retained-capacity event. If the event persists and the slot
cannot be restored, use the deployment's approved Management replacement
procedure. Drain traffic from the affected instance where supported.
Confirm the old container or Pod and its child processes have terminated
before putting replacement capacity into service. Verify readiness, the
advertised provider flags, and one authorized metadata read for each
configured native provider. S3 readers restart from an authorized prefix
after replacement because pagination cursors are process-local. If the
runtime cannot establish physical stop, keep the affected workload out of
service and escalate to the runtime operator.

## Site and rollback

Run approved opt-in Databricks, Oracle and S3 cases through their dedicated
discovery enrollment. See the [live fixture inventory](multi-source-integrated-qualification.md#external-live-provider-operator-handoff-q4)
and [enterprise operator checklist](ide-site-qualification-checklist.md). Compare credential identities
through approved database/IAM audit, TLS trust and workload placement. Retain
candidate, image, policy revision, bounded timings, failures and cleanup
evidence without private credentials or remote records. An approved Kubernetes
context, namespace and explicit site authorization are required before deploying.

Disable the affected discovery capability and recreate its Management
workload to remove the route or provider availability. For policy-only
changes, use the documented atomic replacement in Compose or the verified
immutable Secret rollout in Kubernetes. Keep the existing acquisition
approval and downstream ML contracts intact throughout. Resume from an
authorized S3 prefix when a cursor expires or the Management process changes.

### IDE-PR06 qualification to carry forward

| Obligation | Foundation closure evidence | IDE-PR06 action |
|---|---|---|
| Databricks-only browser | Mounted UI and controlled backend coverage | Execute a genuine Databricks-only, acquisition-off browser fixture |
| Nginx proxy harness | Blocked in the managed Docker network at the bridge gateway bind with `EADDRNOTAVAIL` | Rerun the existing harness where the host can bind its Docker bridge gateway |
| Provider-enabled Compose and disposable TLS MinIO | Blocked by available host storage | Qualify newly built candidate images with isolated projects and sufficient storage |
| Live Kubernetes | No approved context or namespace enrolled | Run the existing governed qualification and verify private projections and actual lifecycle isolation |
| Enterprise Databricks, Oracle and S3/MinIO | No private site fixture enrolled | Run approved provider-specific live cases and confirm discovery and acquisition identities independently |

[IDE architecture and later work](../architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md)
