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

Stop the owned fixture on completion. Use the existing
`scripts.qualify_catalog_runtime` runner for real proxy and bounded process
qualifications. Review the [integrated qualification guide](multi-source-integrated-qualification.md)
for Compose and Kubernetes runner prerequisites and exact-case provenance.
Rendered Compose models and offline Kustomize do not establish live isolation.
A synthetic SDK fixture establishes its controlled protocol and application
assertions. Disposable TLS MinIO evidence is separate from enterprise S3.

## Site and rollback

Run live Databricks qualification from the existing approved Warehouse
procedure. Only when the site has enrolled private fixtures, run the existing
`DIE_LIVE_ORACLE_DISCOVERY` and `DIE_LIVE_S3_DISCOVERY` cases from
`tests/ml/catalog/test_native_discovery_sdk.py`. Compare credential identities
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

[IDE architecture and later work](../architecture/IDE_DEVELOPMENT_BLUEPRINT_v2.0.md)
