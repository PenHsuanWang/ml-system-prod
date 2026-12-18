# IDE v2 independent discovery site checklist

This checklist applies to an approved DEV or Staging target. Keep the existing
[Q0–Q6 and MQR mapping](multi-source-integrated-qualification.md#qualification-levels-and-mqr-gate-mapping)
and the existing release authority. Record a separate result for each host,
provider, cluster, image and candidate. Historical receipts remain useful for
comparison.

## Approval and private enrollment

- Obtain written approval for the candidate, registry repositories, context,
  namespace, DNS/TLS/Ingress origin, provider endpoints, identity grants, test
  windows and owned synthetic resources. Confirm who may deploy, inspect pod
  and registry metadata, observe provider-side audit, perform network probes,
  replace policy and roll back.
- Preflight at least the documented 16 GiB free on the Docker data-root
  filesystem for the integrated build. Check inodes, CPU and memory, isolated
  loopback ports and host binding to the disposable Docker bridge gateway.
  Confirm an approved Kubernetes context, namespace quotas, RBAC, image-pull
  access and approved StorageClass/PVCs. Confirm PostgreSQL, RabbitMQ, Redis,
  and MLflow dependencies for the enrolled workload.
- Keep the approved private configuration outside Git with owner-only
  permissions. Inventory candidate image digests, service roles, scope and
  policy hashes, TLS trust files, immutable Secret references, and short-lived
  credentials. Enroll separate discovery, acquisition, and fixture
  provisioning identities. Use only the Catalog grant and metadata policy
  for the discovery test actor.
- Capture the clean checkout SHA and Git tree, approved image manifests and
  requested platform. Create a fresh private evidence directory for each run.
  Treat a baseline mismatch, unsigned enrollment, missing grant or unsafe
  target selection as grounds to stop and escalate.

## Run disposable qualification

Use the [exact Backend Stack procedure](multi-source-integrated-qualification.md#2-full-docker-backend-stack-q2).
Run the [four browser profiles](independent-data-exploration-qualification.md#run-qualification).
Keep the unchanged zero-failure, zero-error, zero-skipped Backend gate and
EBM live E2E. For the real Nginx proxy, preload the runner's default approved
unprivileged image and record the immutable identity resolved for the run.

```sh
umask 077
test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA"
git rev-parse HEAD HEAD^{tree}
python -m scripts.qualify_catalog_runtime --output "$EVIDENCE_DIR/catalog-runtime.json"

docker build -f Dockerfile.ml --target production \
  --build-arg "ML_RELEASE_CODE_REVISION=$CANDIDATE_SHA" -t "$PROVIDER_IMAGE" .
docker pull "$MINIO_IMAGE"
docker pull "$MC_IMAGE"
python -m scripts.qualify_provider_compose_runtime \
  --image "$PROVIDER_IMAGE" --with-disposable-minio \
  --minio-image "$MINIO_IMAGE" --mc-image "$MC_IMAGE" \
  --expected-candidate "$CANDIDATE_SHA" --strict-provenance \
  --output "$EVIDENCE_DIR/provider-compose-runtime.json"
```

Use digest references for `MINIO_IMAGE` and `MC_IMAGE`. For a
registry-pinned Backend run, supply its immutable reference and set
`--require-immutable-image`. Compare actual observed image IDs and source
revision. Accept the disposable MinIO gate only with real server/version,
TLS trust, verified wire convention before enrollment, distinct identities,
literal Browse/Exact Lookup/Search identity, marker/prefix distinction,
pagination, denied sibling, and cleanup proof. The verifier includes
controlled assertions for cursor replay and checks actual server IAM at
runtime. Record remaining limitations for provider-specific behavior.

## Exercise approved live providers

Use the [private fixture commands](multi-source-integrated-qualification.md#external-live-provider-operator-handoff-q4).
For each provider verify read-only grants and separate principals with
approved provider-side audit. Record sanitized result/status, timing, SDK
pins, server/version, trust chain and observed metadata scopes. Retain audit
references in the private evidence directory. For Databricks and Oracle,
use an enrolled literal-prefix fixture with an underscore and confirm scopes,
column metadata, exact lookups and sibling denials. Use provider evidence to
qualify collation, Warehouse execution and Oracle TCPS/version. Observe
remote Oracle cancellation separately from local child cleanup. For each
enterprise MinIO and AWS S3 target in scope, record its verified wire
encoding and verify literal identities and cursors with its own dedicated
discovery IAM principal.

## Generate, roll out and verify the approved site

Follow the [enterprise rollout and migration procedure](kubernetes-enterprise-site-quickstart.md#3-prepare-review-migrate-and-start-the-backend).
Do the offline generation and review first. Apply only through the approved
procedure and named context and namespace. Keep the source, role-specific
Backend/Serving digests, effective workload config and rollout UIDs bound to
the observation.

```sh
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$BACKEND_PLAN"
python -m scripts.verify_k8s_production_acceptance fingerprint \
  --input "$SITE_INPUT" --plan "$BACKEND_PLAN"

# After the approved deployment, example for a site with Oracle and S3 discovery.
python -m scripts.verify_k8s_provider_runtime \
  --context "$APPROVED_CONTEXT" --namespace "$APPROVED_NAMESPACE" \
  --expected-candidate "$CANDIDATE_SHA" \
  --expected-image "$IMMUTABLE_BACKEND_IMAGE_REF" \
  --expected-serving-image "$IMMUTABLE_SERVING_IMAGE_REF" \
  --strict-provenance --capability oracle-discovery --capability s3-discovery \
  --expected-egress-json "$APPROVED_EGRESS_JSON" \
  --output "$EVIDENCE_DIR/k8s-provider-runtime.json"
```

Use capability flags matching the actual enrollment. Inspect each replica,
private immutable Secret projections, non-root runtime copies, and absence of
provider mounts in unrelated roles. Record observed workload egress rules,
broader-egress evidence and authorized actual CNI probe outcomes as distinct
fields. The provider verifier currently enumerates Oracle and S3 capabilities.
Record the Databricks read and identity evidence through its approved
procedure. Include separately enrolled acquisition roles only when approved.

Exercise the public path through approved DNS/TLS and Ingress to
`/studio/catalog` and its same-origin Management API. Confirm authentication,
capability, positive and denied reads, appropriate timeout and cancellation
behavior, and no acquisition side effects. For multiple Management replicas,
confirm the deployed routing behavior when a cursor request reaches another
instance or a process is replaced. A rejected opaque cursor should prompt a
first-page restart. Keep the process-local cursor contract and open a separate
routing decision if the site cannot tolerate that behavior.

## Recover, clean up and decide

On an owned fixture, save the reviewed policy revision, verify revocation
before and after a pending read, and check no unauthorized rows become
visible. Use the existing atomic Compose policy file replacement or
immutable Kubernetes Secret rollout. For a failed provider, disable only the
affected discovery capability through the approved plan, recreate or roll out
Management, check readiness and capability reporting, then restore one
approved read and restart cursor pagination. Preserve approved sources and
downstream ML state. If cleanup cannot prove child exit, retain capacity and
follow the [runtime drain procedure](independent-data-exploration-qualification.md#recover-native-discovery-capacity).

Clean up only the owned disposable project or explicitly approved workload.
Recheck that its containers, networks, temporary identities and private
fixture resources are gone. Retain shared databases, artifacts and PVCs under
the platform retention policy. Report partial cleanup and stop additional
runs on unknown workload ownership, failed authorization, TLS, image
provenance, schema, or isolation. Escalate to the site operator and release
owner with sanitized correlation IDs and the exact failed gate.

Capture start/completion timestamps, exact commands and exits, original JSON
and JUnit, candidate/image identities and evidence digests. Provide approved
read access to the sanitized evidence and withhold private enrollment files.
Use [protected SITE aggregation](release-1-final-qualification-playbook.md#enroll-protected-site-evidence)
only after the exact candidate has a successful authorized FULL ledger and
external site evidence. Owner release approval follows that existing process.
