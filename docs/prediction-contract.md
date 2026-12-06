# Prediction discovery and publication contract

## Delivered contract and operator walkthrough

### Public endpoints

`GET /api/v1/prediction/endpoints?limit=25&cursor=...` returns `observed_at` as UTC Unix
seconds, `items` and nullable `next_cursor`. The maximum limit is 100. Sorting is ascending
endpoint ID. Cursors are HMAC-authenticated, expire after 15 minutes and are bound to tenant,
account and page limit. Each request re-resolves current Identity permissions. Invalid, expired
or mismatched cursors return sanitized 422. Concurrent updates can change later pages.

Each summary includes endpoint ID, reviewed display name/purpose, registered model/version,
generation, route revision, active route state, `readiness=unknown`, contract completeness,
input schema version and `detail_url`. No live health timestamp is invented.

`GET /api/v1/prediction/endpoints/{endpoint_id}` adds `observed_at`, deployment and binding
IDs, manifest/contract digest, reviewed usage/revision, `contract`, `request_example` and
`predict_url`. The nested contract contains input/output JSON Schema, limits, preprocessing,
output semantics, nullable units, registry backend and a synthetic request template. Use the
**top-level request_example** to invoke the deployed endpoint. Its endpoint ID is rendered
for that route, while the stored nested contract is preserved for digest verification.

The digest is the existing ml-json-v1 `digest([contract_version, binding_id, manifest_digest,
contract_document])`. The version discriminator is `prediction-contract-v1`.
Technical content is immutable per binding. Identical publication is idempotent; different
technical content conflicts. Business descriptions have a separate append-only revision,
reviewer and audit record. Repeating the current review is idempotent; changed descriptions
create a revision without changing model/technical digests.

Both operations require only `ml:predict` and current tenant access. The collection returns
200/empty items when appropriate; an unknown, inactive or invisible individual endpoint is 404.
Missing/invalid session is 401, absent permission is 403, validation is 422 and unavailable
Identity/storage or inconsistent deployment identity is 503. Successful and handled-error
discovery responses use `Cache-Control: private, no-store`.
SQL joins routes, active unreleased deployments, tenant bindings and contract metadata in one
bounded statement. Retrieval does not invoke MLflow, artifact storage or Serving.
Current prediction-time readiness, route fencing and fixed-version provenance checks remain active.

### Deployment and publication

1. Apply migration 0007 through the existing explicitly approved deployment migration step.
   It creates two empty additive tables and preserves existing model/source/history records.
   No startup code runs migrations. Test migration is qualified only against disposable resources.
2. Train/evaluate and inspect the resulting binding through existing Management APIs.
3. A reviewer with `ml:model:read` and `ml:model:approve` writes a plain-text reviewed JSON
   document containing exactly the five fields shown below. Obtain a current Identity token
   and keep its file private (0600) outside the repository.
4. Run the CLI under the existing approved operator role/secret-loading entrypoint:

```sh
python -m bootstrap.prediction_contract_cli \
  --binding-id "$BINDING_ID" \
  --review-file "$APPROVED_REVIEW_FILE" \
  --token-file "$PRIVATE_REVIEWER_TOKEN_FILE"
```

```json
{
  "display_name": "Synthetic quality model",
  "purpose": "Classify synthetic engineering samples.",
  "applicable_conditions": "Use the qualified sensor/preprocessing contract.",
  "usage_notes": "Scores are uncalibrated; units may be unspecified.",
  "support_info": "Contact the model owner through the approved support channel."
}
```

The CLI resolves the token through the scoped PostgreSQL Identity session view. It derives tenant/actor from
that session, verifies the exact model bundle/member hashes and approved runtime/golden contract,
then stores allowlisted technical metadata and the reviewed description atomically. Reviewer
text is bounded plain text and must be appropriate for public prediction clients. Technical
extraction uses the actual request/response DTOs, preserves unknown physical units as null,
and publishes no artifact URI, normalization state or internal runtime address.
The same CLI backfills **same-code-revision** bindings and adds reviewed descriptions.
Unsupported contracts, bad digests, unauthorized reviewers and conflicting technical records fail closed.

5. Perform existing environment approval and deployment. Controller owns activation.
   Metadata publication alone does not make a version appear in discovery.
6. A prediction-only account opens 8001/docs, authorizes, lists endpoints, opens detail and sends
   its top-level request_example to predict_url. Keep returned provenance/request ID.
7. Updating/rolling back the active generation immediately changes discovery through SQL.
   Loaded inference and discovery continue without list-time artifact/MLflow access.

### Legacy, rollback and remaining qualification

#### Backfill compatibility across code upgrades

Publication uses the qualified operator release's `ML_CODE_REVISION` as an independent trust
input. The registered reference workload runtime loaders compare it with the immutable manifest's
`model.trusted_code_digest`, and keep their existing artifact, architecture, preprocessing,
golden-inference and runtime checks. The extractor requires an explicit, nonempty trusted revision;
it never infers this value from the bundle. The CLI has no historical-revision override.

**In-place cross-revision backfill is not supported.** A model trained under qualified revision H
cannot be published by a current operator release at C when H differs from C, even if the architecture
and schema version strings match. This restriction applies to registered model profiles and usage
updates that reverify the old bundle. A same-revision legacy binding can be backfilled after the
schema is installed, using the CLI above, provided all runtime verification succeeds.

For a historical bundle rejected after an upgrade:

1. Keep its immutable binding, bundle, manifest, evaluations and approvals unchanged. Metadata
   stays incomplete. Existing inference depends on retaining its original qualified, pinned
   Serving runtime; Publication does not qualify loading H bundles into a C runtime.
2. Do not rewrite manifest digests, relabel images, set `ML_CODE_REVISION=H` on C code, remove
   trusted-revision checks, or treat contract publication as runtime compatibility evidence.
3. To obtain a complete contract on release C, use the approved C training/runtime environment
   to train a new model version/binding from an approved immutable dataset. Run its normal quality
   evaluation; review results and obtain fresh environment approval. Retraining is a new candidate,
   not a guarantee of equivalent behavior or permission to reuse H's approval.
4. Publish the new binding with the authenticated C CLI, then use the existing authorized
   deployment/controller process and verify actual inference/provenance. Keep H until normal
   rollback/retirement policy permits its release. No existing resource is automatically migrated.

Future cross-revision reuse requires separate runtime compatibility qualification and review;
no compatibility platform or automatic Supervisor publication is introduced here.

#### Reverse proxy paths

`detail_url` and `predict_url` remain origin-relative strings, now rendered by Gateway routes
from the ASGI request. With configured `root_path=/inference`, they begin with
`/inference/api/v1/prediction/`; with an empty root path their existing `/api/v1/...` values
are unchanged. Follow these URLs directly; do not prepend the prefix a second time. Configure
the ASGI server's root path to match the trusted proxy prefix. Arbitrary `X-Forwarded-Prefix`
headers are not used as configuration. Serving's private upstream paths remain unchanged.

Legacy active endpoints stay discoverable with `contract_status=incomplete` and null contract/
example fields until compatible verified publication. Continued inference requires their
original qualified runtime to remain available. Corrupt technical metadata is also incomplete.
There is no automatic backfill, automatic Supervisor extraction or mandatory metadata enforcement
on deployment in this release. The operator publication step is explicit and reviewable.
Original model bindings, digests, serving specifications and existing POST requests are retained.

Rollback the application image first if reverting this feature. Then, only through an approved
maintenance operation, migration downgrade removes the two new metadata tables. Historical
model/approval/deployment/source tables remain. Export reviewed metadata before downgrade if
it must be retained. New Gateway readiness requires the additive schema.

Technical schema generation changes that alter stored content require compatibility review
instead of rewriting historical records. Production K8s, enterprise MLflow, TLS, policy distribution,
single-origin Identity routing, operational SLO qualification remain
separate work. Production acceptance remains pending.
