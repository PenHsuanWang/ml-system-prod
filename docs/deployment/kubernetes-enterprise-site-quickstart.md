# Governed Kubernetes enterprise site quick start

For Oracle or S3, include the [provider site enrollment and egress settings](multi-source-provider-enrollment.md#prepare-kubernetes-production-manifests)
before preparing the plan. Acquisition and discovery are independently enrolled.


Use this procedure with an approved release and a dedicated namespace. The site owns the
cluster, ingress controller, TLS, identity enrollment, storage and external dependencies.
Production Preparation owns the immutable application plan. Migration, Pod Training, the
independent Management and Prediction Gateway workloads, Dataset Build and Native Serving
use the existing Production contracts.

~~~mermaid
flowchart LR
    Browser --> Edge["Site HTTPS ingress"]
    Edge --> Web["ml-frontend:8080"]
    Web --> Management["ml-management:8000 · /mgmt"]
    Web --> Gateway["ml-gateway:8001 · /gateway"]
    Management --> Discovery["Optional Databricks discovery"]
    Ingestion["Ingestion Worker"] --> Extraction["Approved Databricks extraction"]
    Ingestion --> Storage["Retained RWX storage"]
    Storage --> Training["Dataset Build and Pod Training"]
    Training --> Tracking["External MLflow"]
    Gateway --> Serving["Native Serving"]
    CI["Approved contract exporter"] --> Management
    CI --> Gateway
~~~

## 1. Enroll the site and release

Start at the approved release revision in a checkout with repository Python tooling and
checksum-verified kubectl. Use the [Day 1 runbook](kubernetes-day1-deployment.md) for storage,
limits, credentials, migration, admission and direct API access. Obtain the following
through site owners.

- Explicit context, cluster UID, namespace name and UID, and the retained, bound RWX
  `ml-runtime` PVC UID. Check an active site scope and its cleanup or retention procedure
  before any live operation. Reserve capacity for Training, Dataset Build and retained
  Serving generations.
- Approved PostgreSQL migration, runtime and per-role Identity logins, RabbitMQ, Redis, MLflow
  HTTPS, CA, writer and independent reader credentials. Verify private registry pull,
  artifact transport and the SQL, storage and admission contracts.
- Immutable per-platform runtime and contract-export registry image references and their
  source revision evidence. The exporter uses the existing `Dockerfile.ml`
  `contract-export` target. Its approved image can be built and published before backend
  deployment. The running image ID must expose a directly comparable registry manifest
  digest. Resolve an OCI index or a runtime-only config digest separately before proceeding.
- Approved Databricks warehouse(s), tenant and principal IDs, fixed Delta versions, table
  and projection permissions, query bounds, network destinations, and the approved EBM
  quality policy from its owner. For Web access, obtain the approved HTTPS origin, ingress
  controller peer selectors or CIDRs and the reviewed destination `ml-frontend:8080`.

In Bash at the repository root, restrict shell-created files and set the approved operator
variables below. Use the Kubernetes context and namespace shown in the approved change.
Keep kubeconfig, input, output and release evidence private.

~~~sh
umask 077
export SITE_INPUT="$PWD/var/site-input"
export BACKEND_PLAN="$PWD/var/site-backend-reviewed"
export FINAL_PLAN="$PWD/var/site-frontend-reviewed"
export CONTRACTS="$PWD/var/site-contracts"
install -d -m 700 "$SITE_INPUT"
~~~

Existing site files and role credentials follow the [Production input
inventory](kubernetes-day1-deployment.md#assemble-private-inputs). Every referenced enrollment
file lives directly in `$SITE_INPUT`, under a distinct basename, with owner-only mode
`0400` or `0600`. References cannot be symlinks or hard links. Keep contract output in a
different private directory than the shared application storage. Keep release plans in new,
unused directories.

## 2. Configure optional enrollments

Add the desired sections to the existing private `site.json`. The following example shows
the shape of all four sections. The host, review IDs and image digest are synthetic.

~~~json
{
  "enrollment": {
    "source": {
      "approval": "source-review-23",
      "connections": "source-connections.json",
      "policy": "source-policy.json",
      "credential": "extraction.secret"
    },
    "catalog": {
      "approval": "catalog-review-24",
      "connections": "catalog-connections.json",
      "policy": "catalog-policy.json",
      "credential": "discovery.secret"
    },
    "ebm": {
      "approval": "quality-review-25",
      "policy": "quality.json"
    },
    "frontend": {
      "approval": "site-web-review-26",
      "origin": "https://ml.example.test",
      "ingress": {"pods":[{"namespace":"site-ingress","labels":{"app":"ingress-controller"}}]},
      "exporter_image": "registry.example.test/ml/contract-export@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "resources": {
        "requests":{"cpu":"50m","memory":"64Mi","ephemeral-storage":"64Mi"},
        "limits":{"cpu":"500m","memory":"256Mi","ephemeral-storage":"128Mi"}
      }
    }
  }
}
~~~

Omitting `enrollment` retains backend-only preparation and disabled Databricks, discovery
and File Batch defaults. Every section requires its opaque approval reference. Kubernetes
source enrollment accepts only the governed runtime SourceDefinition contract with a pinned
Delta version. It checks current grants at both job submission and worker execution. Empty
grants deny access. Older template-based source versions remain available as historical
metadata. To use the same source, register a separately approved new governed version via
the [source-management procedure](hybrid-enterprise-compose-quickstart.md#7-enroll-accounts-and-governed-sources).
Preparation enables `ML_DATABRICKS_REQUIRE_RUNTIME_CONTRACT` on Management and Ingestion,
rejects legacy template input and performs no registration or migration.

| Section | Files and validation | Runtime consumer |
| --- | --- | --- |
| Source | One approved alias mapped to existing Databricks SQL connection fields. Require `databricks-access-v1` with explicitly granted tenant, `manager_ids`, `actor_ids`, limits and a table/projection template. Use fixed `delta_version` and the existing structured predicate schema. Empty grants deny access. JSON up to 64 KiB per file. | Management receives connection metadata and policy. Ingestion also receives the extraction credential. |
| Catalog | One separate alias and identity. Require `databricks-discovery-v1` with explicit tenant, actor IDs, exact catalog/schema/table and approved columns. An empty grant list denies access. JSON up to 64 KiB per file. | Management alone receives discovery metadata, policy and its dedicated credential. Discovery does not register an executable source. |
| EBM | Owner-approved JSON up to 8 KiB. Supply `policy_version`, `max_anchor_loss` (finite, nonnegative), `minimum_lot_correlation` (finite, −1 through 1) and `minimum_lots` (integer at least 2). The reserved `ebm-unqualified-v1` is rejected. | Management pins the effective policy in the admitted training spec. Existing evaluation consumers use that spec. |
| Web | HTTPS DNS origin without credentials, port override or path, explicit approved ingress peers, immutable exporter image and CPU, memory and ephemeral-storage requests and limits. The ephemeral-storage limit must cover the 64 MiB writable scratch. | Network preparation and later Web release. No Web image is needed for stage one. |

For OAuth, set `server_hostname`, `http_path`, `client_id`, and `client_secret_file` in the
connection mapping. The only file path for extraction is
`/run/private/config/source/oauth-secret`, and for discovery it is
`/run/private/config/catalog/oauth-secret`. Supply the corresponding secret bytes in
the named private input file. For a site-approved token, replace the OAuth fields
with `access_token_env: "DATABRICKS_TOKEN"` for source or
`access_token_env: "ML_DISCOVERY_DATABRICKS_TOKEN"` for Catalog. Each credential file
contains one visible ASCII secret up to 4 KiB. The token is exposed via a fixed
`secretKeyRef` to just its consumer. Init copies approved files to the owned private
directory. The application mounts the private directory read-only. Connection documents
and policies are private. The EBM policy is deployment configuration and contains no
credentials.

Enrolled extraction requires `egress.source`, and enrolled discovery requires
`egress.discovery`. Each has explicit bounded `cidrs` or namespace/Pod-label `pods`
and `"ports": [443]`. Maintain the existing dependency scopes. Management gets the
discovery rule only when enrolled. Ingestion gets the extraction rule. Verify there
is no overlapping cross-role permission in the effective CNI policy. Standard
NetworkPolicy enforces peer IP and port. For dynamic providers use a site-approved path
whose network and application-level restrictions have been verified. Host names in
connection files do not establish an egress boundary.

For a Web-enrolled site, `network.ingress: {}` enables Web-only access to the application
APIs from the approved Nginx Pod. Retain a `management` or `gateway` entry only with an
approved direct API peer. Sites without Web enrollment retain the existing required
Management and Gateway ingress keys.

## 3. Prepare, review, migrate and start the backend

From the repo root, run offline preparation. This writes five owner-only files and makes
no Kubernetes changes.

~~~sh
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$BACKEND_PLAN"
python -m scripts.verify_k8s_production_acceptance fingerprint \
  --input "$SITE_INPUT" --plan "$BACKEND_PLAN"
~~~

For a live enrollment check, use `--live-context "$APPROVED_CONTEXT"` with the same input
and a fresh output path and review that exact output as the backend plan. Check the
approved namespace, the StorageClass and bound PVC/PV metadata. A failed preflight stops
release preparation. Review every resource, role, image, Secret reference and network
path in the selected private plan. Both stages use the same approved release and
`migration_execution`. Keep the backend plan directory intact.

Use only that selected plan, with the separately authorized cluster/site identities. The
site applies reviewed `admission.yaml` and confirms enforcement through the
[Production admission procedure](kubernetes-production-operations.md#network-and-admission-enrollment).
Use the [migration procedure](kubernetes-production-operations.md#execute-and-verify-the-migration)
to apply the common resources, create the new release-specific Job, retain its returned
UID, wait for completion and independently verify the Alembic schema. Use the approved
rollout order and keep admission gated until dependency and schema checks pass.

For rollout and initial read-only checks from the repository root, use the approved
context and namespace on every command.

~~~sh
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  apply --server-side --field-manager=ml-site -f "$BACKEND_PLAN/common.yaml"
# Complete and independently verify the release-specific migration here.
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  apply --server-side --field-manager=ml-site -f "$BACKEND_PLAN/workloads.yaml"
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  rollout status deployment/ml-management --timeout=360s
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  rollout status deployment/ml-gateway --timeout=360s
~~~

Verify readiness of the remaining expected workloads, actual runtime digest and
EndpointSlices before export. On migration failure, schema ambiguity or any unknown
resource, pause and preserve the evidence. Do not retry rollout or migration blindly.

## 4. Export the ready runtime contracts

Use a trusted, specifically approved release CI execution and its owned Linux runner.
Grant read access to the exact target and approved Management/Gateway Pods and permission
for their `pods/portforward` subresource. Use no cluster-wide administrator grant for
export. First match both ready Pod UIDs, owning Deployment and EndpointSlice membership,
running image references, OCI revision and image `/etc/ml-system-source-revision`.
Use only the approved target and compare images and revisions to the reviewed backend
plan. Do not switch Pods during export. Recheck the captured UIDs and image IDs afterward.

On the authorized CI runner, enroll an export-only observation of the selected first-stage
backend plan. Use the private [qualification input and fingerprint procedure](kubernetes-production-acceptance.md#enroll-and-observe-a-release)
with the exact target UIDs and **`operations: ["export-observation"]`** in
`$SITE_INPUT/qualification.json`. Use a new approved private evidence directory under
`var/` as `$EXPORT_OBSERVATION_DIR`. Do not reuse the evidence enrollment for runtime or
fault qualification. On an approved site this read-only observation needs no disposable
label. Obtain the exact migration UID and independently observed schema as before.

~~~sh
python -m scripts.verify_k8s_production_acceptance observe \
  --input "$SITE_INPUT" --plan "$BACKEND_PLAN" --context "$APPROVED_CONTEXT" \
  --output "$EXPORT_OBSERVATION_DIR" --job-uid "$MIGRATION_JOB_UID" \
  --observed-schema "$OBSERVED_APP_SCHEMA" --for-contract-export
~~~

Expect `observation.json` with purpose `k8s-contract-export`, the verified backend plan
fingerprint, CI run ID, release, exporter image, and observed Deployment and ready Service Pod UIDs.
The observer checks the selected release and endpoint inventory, configuration, migration
and target identities before issuing the receipt. Preserve it under the CI run's private
evidence. Select one ready Pod from the recorded EndpointSlice membership for each
service. Use its exact name below and independently read its UID in the approved context.

Start these two loopback-only forwards from the repository root in separate managed
shells on the runner. Select exact ready Pods by their recorded names. Reserve the
example ports locally for this execution. Stop both owned forwards afterward.

~~~sh
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  port-forward --address 127.0.0.1 "pod/$MANAGEMENT_POD" 18000:8000
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  port-forward --address 127.0.0.1 "pod/$GATEWAY_POD" 18001:8001
~~~

Verify both direct `/health/ready` responses on the forwarded ports. From the same runner,
write the private provenance input `$SITE_INPUT/export-provenance.json` with the existing
[export provenance format](../../scripts/export_openapi.py). Use evidence type
`release-image-inspect`, the trusted execution's actual `ci_run_id` and checked-out revision,
and the following fields for each service. Populate them from observations, not from an
unverified declaration. Never manufacture the trusted CI environment variables.

| Field | Required value |
| --- | --- |
| `services.management.endpoint`, `services.prediction.endpoint` | `http://127.0.0.1:18080/mgmt`, `http://127.0.0.1:18080/gateway` for the bridge port below |
| `services.*.source_revision`, `oci_revision_label`, `etc_source_revision` | Actual matching release revision |
| `services.*.image_identity`, `built_image_identity`, `image_identity_type` | Matching observed and expected qualified registry references; type `registry_image_digest` |
| `services.*.pod_uid` | UID of the selected ready Pod used for port-forward and present in the observation |
| `services.*.evidence_source`, `provenance_version` | `oci-label-and-etc-revision`; top-level version `1` |

From the same runner, create a mode-0700 output parent outside the PVC. Export using the
pinned `EXPORTER_IMAGE` from enrollment. Approve host networking only on this dedicated runner.
The exporter uses the configured loopback upstreams and writes the contract bundle. Pass
through the actual trusted GitHub Actions environment markers for this execution.

~~~sh
install -d -m 700 "$CONTRACTS"
docker run --rm --network host --cap-drop ALL --security-opt no-new-privileges:true \
  --user "$(id -u):$(id -g)" --env GITHUB_ACTIONS --env GITHUB_RUN_ID \
  --mount "type=bind,src=$SITE_INPUT/export-provenance.json,dst=/app/provenance.json,readonly" \
  --mount "type=bind,src=$EXPORT_OBSERVATION_DIR/observation.json,dst=/app/observation.json,readonly" \
  --mount "type=bind,src=$CONTRACTS,dst=/app/contracts" "$EXPORTER_IMAGE" \
  python -m scripts.export_prefixed_compose_contracts \
  --management-upstream http://127.0.0.1:18000 --prediction-upstream http://127.0.0.1:18001 \
  --bridge-port 18080 --profile k8s-production --output-dir /app/contracts/bundle \
  --provenance-file /app/provenance.json --kubernetes-observation /app/observation.json \
  --require-verified-provenance
python scripts/export_openapi.py --verify-only --output-dir "$CONTRACTS/bundle" \
  --require-verified-provenance
~~~

Use a trusted runner with an approved identity and record the exporter manifest digest
alongside the contract manifest. An operator-only unverified export can help diagnose
routing. Kubernetes production export publishes a mode-0700 bundle with three mode-0600 files\nowned by the exporting operator. Use the named BuildKit context with those permissions.\nThe trusted exporter cross-checks each selected UID, release revision and image digest
against the observer receipt from the same CI run. It records the observed backend plan fingerprint, exporter
image and receipt digest in the manifest. Production Preparation requires the same plan
fingerprint in the verified bundle, the stage-one plan and the Web approval. It also checks
the exact `/mgmt` and `/gateway` prefixes and backend image identity. A different enrollment
requires a new observation and export, even when the backend image and commit are unchanged.
This is operator-attested evidence from a trusted CI run. It carries no cryptographic
publisher signature.

## 5. Review the Web image and expose the approved origin

On the authorized release builder, from the same checkout, build with the verified
bundle. Supply only the frontend path and the contract build context. Record the exact
manifest SHA-256, approved backend plan fingerprint, source revision, exporter reference
and build/registry evidence for the resulting Web image.

~~~sh
docker build --build-context "contracts=$CONTRACTS/bundle" -f frontend/Dockerfile \
  -t "$WEB_RELEASE_TAG" frontend
docker push "$WEB_RELEASE_TAG"
~~~

Obtain the published platform manifest digest from the approved registry. Save it as a
qualified repository reference in private `$SITE_INPUT/frontend-release.json`. Include
`approval` (Web release approval reference), `image` (the Web image), `exporter_image`
(the enrolled exporter reference), `backend_plan_digest` (from `fingerprint`), and
`contract_manifest_digest` (`sha256:` followed by the SHA-256 of the actual
`$CONTRACTS/bundle/manifest.json` bytes). Review the binding to the image your approved CI
built. The offline checks verify bytes and internal identity consistency. They do not
provide a cryptographic signature of the builder.

~~~sh
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$FINAL_PLAN" \
  --backend-plan "$BACKEND_PLAN" --contracts "$CONTRACTS/bundle"
python -m scripts.verify_k8s_production_acceptance fingerprint \
  --input "$SITE_INPUT" --plan "$FINAL_PLAN"
~~~

This produces a new complete plan. It verifies the five original files and adds only
the Web Deployment, Service, and ServiceAccount to the application resource declarations.
Keep both plan fingerprints with the approval. For a reviewed target apply `common.yaml`
and `workloads.yaml` from `$FINAL_PLAN` with the same context, namespace and field manager.
Do not create another migration Job for the same release. Expect a ready `ml-frontend`
Deployment and a ClusterIP Service on port 8080. Confirm the running Web image digest.

The site ingress owner now routes the single approved TLS origin to that Service, with
no prefix rewrite before Nginx, and strips caller-injected forwarded headers. TLS,
hostname, ingress peers and controller health remain site responsibilities. The Web
proxy sends API requests to `ml-management:8000` and the independent `ml-gateway:8001`.
The prepared APIs ignore incoming proxy headers. Preserve same-origin Bearer authorization, existing proxy timeouts and request limits. External Service
types and application-owned Ingress resources are unnecessary for this path.

From an approved client, access the trusted HTTPS origin. Verify `/mgmt/health/ready`
and `/gateway/health/ready`, each platform info response with its own service role and
prefix, a SPA deep link, and unknown API path JSON 404. Confirm configured oversized
requests are rejected in the enrolled environment. Check positive and negative CNI and
ingress paths independently. Rendered policy and readiness alone cannot prove either.

## 6. Enroll people and operate the EBM lifecycle

Use the [Hybrid account and source enrollment
procedure](hybrid-enterprise-compose-quickstart.md#7-enroll-accounts-and-governed-sources)
for the exact Identity registration and source-manager contracts. Bootstrap only the
enrollment administrator with the existing `manage.py create-admin` command. The approved
Identity operator may use an interactive, explicitly authorized exec on the ready
Management workload, from the host checkout, applying its existing role environment.

~~~sh
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  exec -it deployment/ml-management -c management -- \
  python -m bootstrap.deployment_entrypoint python manage.py create-admin \
  --tenant-id "$ENROLLED_TENANT" --username "$ENROLLMENT_ADMIN" \
  --permission ml.source.manage --permission ml.ingest \
  --permission ml.dataset.manage --permission ml.dataset.read --permission ml.train \
  --permission ml.model.read --permission ml.model.approve \
  --permission ml.deploy --permission ml.deployment.read --permission ml.predict
~~~

Pass only the approved delegation set. Add `ml.catalog.read` only where enrolled. The
password prompt is interactive. Use authenticated Identity registration with explicit
permission arrays for ordinary principals. Give the Predictor just `ml.predict`; do not
use `create-admin` for it. Verify each principal with its own `/identity/me` response.
If policies need user IDs from first-time enrollment, start with empty grants and
apply a separately reviewed refresh after collecting actual IDs. Do not use a reserved
CLI actor as a human Source Manager.

1. As Source Manager, use the actual registered Identity ID in the approved manager
   grant. Register the reviewed fixed Delta source via Management, using the approved
   actor IDs, table scope, projection, predicates and limits. Verify the readback.
2. As the authorized Data Scientist, discover the exact version, submit ingestion, and
   follow publication to the immutable snapshot. Build Dataset from its exact input
   references, verify build receipt and dataset digest, and submit the approved EBM
   recipe using that immutable version.
3. Verify the exact training attempt and model binding, EBM policy identity, evaluation
   result, and remote MLflow run and registry version. Confirm remote `FINISHED` and
   the durable FINISH obligation for the same run/version. Record eventual SQL `DONE`
   separately where observed. Stop on `BLOCKED`, lineage mismatch or failed evaluation.
4. As Reviewer, approve only the actual passing binding in the approved environment.
   Publish the technical Prediction Contract as a distinct authorized operator step with
   the existing `python -m bootstrap.prediction_contract_cli --binding-id "$BINDING_ID"
   --review-file "$REVIEW_FILE" --token-file "$TOKEN_FILE"` in the approved runtime
   environment. Supply a private token file for the authorized actor, approved review
   JSON and the correct role/runtime configuration for SQL, Identity, and artifact
   readback. Remove only the owned temporary inputs after use. An approval does not
   itself publish a contract.
5. As Deployment Operator, submit explicit reviewed admission, wait for actual ACTIVE,
   and independently compare the endpoint's SQL route with Gateway discovery. HTTP 202
   records admission. Verify the Deployment ID, generation, binding, version, manifest,
   approval and route revision.
6. As Predictor, verify the published Gateway contract and run the explicit example from
   the Prediction Playground. Compare returned output and provenance with the exact
   current model and generation. Check the Predictor cannot perform Management mutations.
   A successful prediction establishes that request's result.

## 7. Refresh, recover and qualify

Review configuration replacements against a new private plan. Wait for a safe drain of
affected ingestion and Training work. Changing source grants can revoke queued execution.
The preparer creates immutable scope-specific Secret
names based on configuration content. Recreate the affected Pods from the reviewed plan
and verify the effective copies and egress. Applying new grants or thresholds does not
rewrite existing snapshots, evaluations, approvals or routes. For a new release or a
change that affects the backend/contract binding, prepare a new backend plan and review
the final Web plan against it. Migration, rollback and retained Serving compatibility
follow [Production Operations](kubernetes-production-operations.md).

Use the [Production Acceptance observer](kubernetes-production-acceptance.md#enroll-and-observe-a-release)
with freshly enrolled fingerprints, target UIDs and exact migration evidence. Keep
D-AC01–D-AC36 and collect independent evidence for CNI enforcement, TLS and ingress,
source authorization, OpenAPI and image provenance, workload recovery and prediction.
Record approved resource limits and observed peaks, run duration, abnormal exits, storage
pressure and restart outcomes. Preserve only sanitized statuses and correlation IDs in
shared evidence. Limit teardown to an explicitly approved owned deployment or disposable
target. Keep retained PVs, database and immutable artifacts in place.

Site-specific qualification requires actual target authorization, dependencies, images,
capacity and runtime results. Check the [enterprise qualification guide](enterprise-release-qualification.md)
for C1–C4 evidence boundaries and C4e follow-up.
