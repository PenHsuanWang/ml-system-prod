# Kubernetes Production Day-1 deployment

This sequence is for an authorized IT/DevOps operator deploying the existing Production backend. Use
the [Compose Day-1 runbook](day1-deployment-runbook.md) for Compose. For upgrades, drain and compatibility
review come before this sequence. [Production Operations](kubernetes-production-operations.md#fresh-installation-and-existing-releases)

## Site worksheet and approvals

The cluster owner supplies Kubernetes with the GA `admissionregistration.k8s.io/v1` ValidatingAdmissionPolicy and binding APIs, the
controllers for Deployment, Job and EndpointSlice, and the Pod fields in the prepared plan. When opting into HA, verify `policy/v1`
PDB and the actual topology spread fields. Use a site-approved Kubernetes and kubectl version pair with supported skew. The
[reference workflow](../../.github/workflows/k8s-acceptance.yml) pins its own tool and cluster versions. Those reference versions
and the isolated API serialization exercise are engineering evidence. Determine site support through server dry-run and live qualification.

| Owner | Enroll and record before preparing a release |
| --- | --- |
| Cluster | Explicit kubeconfig context, cluster and namespace UIDs, a dedicated namespace, eligible nodes, per-role quotas and Pod security. Approve a container runtime that pulls the pinned platform-specific manifest and exposes a comparable `imageID`. Verify nonroot execution, read-only filesystems, capabilities, projected tokens and control-plane support. |
| Registry/release | Exact source commit, tested image manifest digest and platform, build attestation, tools image digest and retained Serving image digests from the same repository. Approve node-level registry credentials and registry TLS trust. The runtime verifies its embedded revision. |
| Network/security | CNI enforcing ingress and egress policies, DNS endpoints and port 53 TCP/UDP, site ingress/TLS certificates and the actual proxy peer identities. Security administrator installs and qualifies the cluster-scoped Serving admission policies/bindings and effective RBAC. |
| Storage | Existing bound `ml-runtime` CSI claim, filesystem `ReadWriteMany`, explicit StorageClass, driver, capacity, binding mode and PV `Retain`. Namespace, claim, backing PV, mount group, backups and cross-node qualification belong to the site. |
| Service owners | Private TLS, authentication, reachability, privileges, capacity and a separately recoverable dependency instance or scoped tenant for qualification. Record the approved external recovery procedures and the responsible contacts. |

### Dependencies and paths

Use the actual URI and client's effective port to prepare peer rules. The defaults below apply only when that client leaves the port
unset. Derive the final paths from the [Production role policy generator](../../scripts/k8s_production.py) and qualify them from actual
role Pods. Standard NetworkPolicy peer selection uses Pod/namespace selectors and IP CIDRs. Account for Service translation and NAT.

| Dependency | Role, endpoint and purpose | Private authentication and minimum privileges | Durability and evidence owner |
| --- | --- | --- | --- |
| PostgreSQL, required | All static roles and migration, `postgresql+psycopg` TCP, default 5432. Authoritative jobs, lineage, approvals and routes. | Private role URL, one approved endpoint/database, runtime DML/sequence access and separate Alembic owner with schema DDL. Site validates TLS and trust options. | DBA proves schema/readiness, locks/fencing, pooled capacity, coordinated snapshots and tested restore. |
| RabbitMQ, required | Relay and Supervisor, `amqp` default 5672 or `amqps` default 5671, same endpoint and vhost. | Scoped vhost principals for the role's topology, publish and consume operations. Verify broker TLS/CA and authorization through actual clients. | Broker owner proves quorum/message durability, confirmed sends, interruption and replay behavior. |
| Redis, required | Supervisor ACK snapshots, `redis` or `rediss`, default TCP 6379 for either scheme. | Private URL, scoped snapshot commands and keys. Record the explicit TLS listener port if different and verify server trust. | Cache owner tests persistence and snapshot failure/recovery, including no premature ACK. |
| MongoDB, required | Management, Gateway, Control, Dataset Build and Native Serving. Direct seed default TCP 27017. SRV needs the actual resolved seeds, ports and DNS. | Private URI, scoped Identity reads/writes as needed, lookup-only for Dataset Build. Identity users share the approved JWT signing material where the role contract requires it. Verify MongoDB TLS and CA. | Identity owner proves access restrictions, session/account lookup and consistent recovery. |
| MLflow, required | Supervisor and Control writer, Control and Native Serving reader. Tracking HTTPS with URI port or 443. | Distinct reader/writer identities, approved CA; qualify experiment/registry writes and artifact proxy reads as each role. | Tracking owner proves durable DB, registry and artifact consistency, TLS and restoration. |
| Artifact storage, required via MLflow | MLflow accesses its approved object store over its enrolled protocol/port. Runtime clients access the MLflow artifact proxy. | Site TLS and least-privilege bucket/object credentials stay with MLflow. | Storage and Tracking owners recover object versions at the matching metadata recovery point and verify bundle digests. |
| Kubernetes API / DNS, required | Control and Supervisor to the API on the site endpoint port, all roles to approved DNS on TCP/UDP 53. | Explicit projected API tokens and trusted API CA for Control/Supervisor. Confirm scoped namespaced RBAC and API reachability. | Cluster owner proves effective RBAC, CNI, admission, DNS and scheduler behavior. |
| CSI, required | PVC mounts as below via approved CSI driver; driver/control-plane network rules belong to the site. | UID/GID 10001, PVC/PV association and scoped access. Site tests CSI mount-group semantics and read-only boundaries. | Storage owner proves RWX and cross-node publication, locking, remount and recoverability. [Storage qualification](kubernetes-storage-contracts.md) |
| Approved data sources, workload-dependent | Management and Ingestion only for optional source egress, using approved source/identity endpoints and their effective ports. File input uses enrolled read-only roots. | Operator-owned versioned source definitions, read-only data and policy, worker-only OAuth secret, trusted endpoint. The stock Production plan leaves source enrollment disabled. | Data owner supplies pinned source/digests, authorization, extraction/receipt and retention evidence after the enrollment gap below closes. |

Approved ingress peers reach `ml-management:8000` and `ml-gateway:8001`. Control reaches Native Serving readiness and identity on
TCP 8001. Gateway reaches the generation-specific Native Serving Service on TCP 8001. Native Serving admits these two roles.
Site operators review unexpected additive NetworkPolicies and exercise actual allowed and denied paths. [Network policy and admission](kubernetes-production-operations.md#network-and-admission-enrollment)

### Storage and capacity

| Absolute path | Approved consumers and access |
| --- | --- |
| `/app/var/raw-snapshots` | Management and Ingestion RW, Dataset Build RO. |
| `/app/var/datasets` | Dataset Build RW, Control and Supervisor RO. |
| `/app/var/executions` | Control and Supervisor RW for execution ownership, checkpoints and result evidence. Dataset Build RW only to `executions/dataset-builder`. |
| `/app/var/artifacts`, `/tmp`, `/run/private` | Bounded disposable cache/scratch and memory-backed private settings. Control and Supervisor have separate 1 GiB caches. Gateway uses only Pod-local volumes. Native Serving has bounded Pod-local `/app/var` and a read-only model spec. |

Preserve immutable directories and original absolute paths on the site-owned retained RWX volume. In particular keep each staging
and final publication path on the same filesystem. Confirm encryption, backup retention, restore ownership and mount permissions.
[Foundation mount matrix](kubernetes-production-foundation.md#role-filesystem-access)

Budget seven static Deployments at one Pod each, plus one execution of the release migration Job. Management and Gateway may each run
two replicas with one surge Pod per enabled role during concurrent rolling updates. For each dimension (CPU, memory, ephemeral
storage) use rendered request/limit budgets and Kubernetes init-container accounting, including both application and init peak,
Pod overhead and quota/placement headroom. Charge fit compute to Supervisor and recovery/serialization to Control. Budget one
dynamic Native Serving Pod per retained concurrent generation, including rollout overlap, its fixed container/init envelope, model
materialization/cache, pull cost and node storage. Count concurrent access to shared CSI and migration, runtime and HA replica SQL
connections. Record per-node requested and peak measured use, CSI bytes/IOPS, database connection limits and measured headroom.
Site SLOs and capacity require approved workloads and actual measurements. [Selective availability](kubernetes-production-operations.md#selective-availability)

## Assemble private inputs

Work from a checkout at the approved release revision with matching migration files. Put private files beneath ignored `var/` in an
operator-owned directory mode `0700`, with regular nonsymlink files mode `0400` or `0600`. Keep kubeconfig and the prepared bundles
private. Use the [synthetic site example](../../deploy/k8s/examples/production-site.example.json) for the full shape and substitute
approved values at the site. Its illustrative unresolved settings require replacement before preparation can succeed.

| File | Origin and contract |
| --- | --- |
| `site.json` | Operator-approved namespace/context, `revision`, `image`, `tracking_uri`, `mongo_database`, `storage`, `resources`, `egress`, `network`, `admission`, unique 8–24 lowercase alphanumeric `migration_execution`, optional `ha`. File limit 64 KiB. |
| `<role>.json` | One per migration (`migrate`), management, relay, supervisor, control, gateway, ingestion-worker, dataset-build-worker and serving. Use exactly the per-role private keys from the [role contract](../../bootstrap/deployment_entrypoint.py). See the dependency table for which roles consume each connection. Supervisor and Control require MLflow writer; Control and Serving require MLflow reader. Each uses either a full username/password pair or token. Max 64 KiB per JSON and 16 KiB per string. |
| `mlflow-ca.crt` | Site trust owner supplies approved certificate-only PEM, max 64 KiB. The application verifies the server with this trust material. |
| Source and EBM policy files | Owner-controlled runtime inputs. The Databricks JSON reader caps each approved mapping at 1 MiB, and the file-root map is bounded to 64 KiB and 128 entries. There is no validated path to include these or the EBM policy in the current Production preparation format. See the enrollment limits below. |
| `qualification.json` | Needed for the observer in an explicitly approved disposable target. Store exact target UIDs, approval and dependency references, level, release/image/plan fingerprints and a fresh private evidence destination. See [fields and example values](kubernetes-production-acceptance.md#enroll-and-observe-a-release). Max 64 KiB. |

Structurally valid synthetic migration role JSON is `{"ML_DATABASE_URL":"postgresql+psycopg://schema-owner:synthetic@sql.example.test:5432/ml"}`.
For the other role shapes, use the [executable synthetic input fixture](../../tests/k8s/test_production_foundation.py) as a reference.
It generates all role JSON and uses synthetic credentials. Create real credentials through the responsible service owners.

### Source and workload enrollment limits

The application runtime supports the following owner-controlled setup. The repository supports these procedures in the linked local/Compose
profiles. A Production Kubernetes release using one of these optional capabilities must stop until the corresponding enrollment path
can prepare, validate and emit the **final** workload plan. Fingerprinting identifies the approved bytes. It cannot validate a private
edit to a generated ConfigMap, role Secret or mount.

| Optional capability | Known runtime procedure and pre-deployment evidence | Kubernetes preparation gap |
| --- | --- | --- |
| Databricks SQL | Use [approved connection and immutable source templates](../databricks-ingestion-runbook.md#核准設定與憑證) (`ML_DATABRICKS_CONNECTIONS_FILE`, `ML_DATABRICKS_SOURCES_FILE`). Prefer a scoped OAuth M2M principal with the required warehouse access and table SELECT and only an approved pinned Delta version, projection and predicates. Mount metadata RO to Management/Ingestion. Supply the credential only to Ingestion via the approved secret-file pattern. Add approved `ML_DATABRICKS_POLICY_FILE` grants when using runtime source management. Validate the source version/digests, policy and exact Identity privileges before submission. Qualify the actual SQL Warehouse and OAuth endpoint TLS and egress. [Source management](../runtime-source-management.md) | `prepare` requires `ML_DATABRICKS_ENABLED=false`; site schema and role projections have no Databricks input/credential slots. `egress.source` can enroll the permitted peers and ports for Management/Ingestion, with no adapter enablement. |
| File ingestion | Enroll only approved read-only roots via `ML_INGESTION_FILE_ROOTS_JSON`, validate the `file@1` source's `root_key`, safe relative path and pinned digest, and register a versioned source before submitting. Mount only the approved source bytes separately from raw publication. [File source flow](../data-ingress-implementation.md) | Production enforces an empty root map and has no approved input volume/mount enrollment. |
| EBM quality | Have the model owner approve a versioned threshold policy in private storage. Validate exactly `policy_version`, `max_anchor_loss`, `minimum_lot_correlation` and `minimum_lots` with [the evaluator policy parser](../../src/plugins/evaluation/ebm_v1.py). Record the policy digest and actual evaluation against the exact bundle. The reference synthetic thresholds apply only to their reference test profile. Absence in the real profile prevents policy-based EBM approval. [Workload validation](../workload-validation.md) | The preparer excludes `ML_EBM_QUALITY_POLICY_JSON` and accepts no owner-approved policy file in the site input. |

A focused follow-up should add typed opt-in inputs and explicit role projection for source metadata, worker credentials, RO file
roots and owner-approved policy. Validate actual safe volume/credential references, parsers, site egress and policy identity as a
single final-plan check before generating the private bundle. Keep source adapters, approved mounts and EBM policy disabled by default.

## Prepare and deploy the reviewed release

Run these commands in Bash. The operator owns all cluster changes. For the commands below set `APPROVED_CONTEXT`, `APPROVED_NAMESPACE`,
`SITE_INPUT`, `PREPARED_PLAN` and `OFFLINE_PLAN` from the approved change record. Both output directories must be new.

```bash
set -euo pipefail
umask 077
: "${APPROVED_CONTEXT:?}" "${APPROVED_NAMESPACE:?}" "${SITE_INPUT:?}" "${PREPARED_PLAN:?}" "${OFFLINE_PLAN:?}"
k() { kubectl --context "$APPROVED_CONTEXT" --namespace "$APPROVED_NAMESPACE" "$@"; }
k get namespace kube-system "$APPROVED_NAMESPACE" \
  -o 'custom-columns=NAME:.metadata.name,UID:.metadata.uid,STATUS:.status.phase'
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$OFFLINE_PLAN"
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$PREPARED_PLAN" \
  --live-context "$APPROVED_CONTEXT"
```

Verify the two UID values against the enrollment and compare both `namespace` and `context` in private `preflight.json` against
the shell variables before using `k`. Inspect exact manifests, migration and image identities, budgets, mounts, ingress/egress and
admission against the approved release. Keep `common.yaml` private because it contains role Secrets. Compare the independently
qualified dependency endpoints and identities. In a disposable scope run the qualification [fingerprint command](kubernetes-production-acceptance.md#enroll-and-observe-a-release)
after final plan validation and preserve the output in the private enrollment.

| Step and owner | Expected evidence and stop/restoration rule |
| --- | --- |
| 1–3, cluster/security, dependency and CSI owners | Context/namespace UIDs and active state, signed source/image identity, scoped TLS/connectivity/privileges, bound RWX/PV evidence and both preflights pass. Stop on mismatch. Correct inputs or site enrollment and prepare into new directories. Leave retained storage in place. |
| 4, admission administrator | Review and install approved `admission.yaml` through the site's authorized procedure. Confirm expected policies and Deny bindings exist and prove actual allow/deny using the [qualification process](kubernetes-production-operations.md#qualify-the-installed-boundaries). Stop on type checking or enforcement errors. Restore site-owned policies only through administrator review. |
| 5, release operator | Apply the reviewed common resources after server dry-run. Record resource identities privately. Stop on conflicting policies or ownership. For updates preserve the last approved plan; use the Operations cutover and rollback decision rather than overwriting held state. |
| 6–8, release operator/DBA | Create one unique migration Job and record its UID. Require the Job/Pod attestation and separate observed Alembic head. On failure retain Job evidence and hold workloads. DBA decides recovery or approved restore. |
| 9–10, release operator | Apply compatible workload declarations after verified migration. Confirm rollouts, live/ready probes, distinct Control/Gateway, the expected Service selectors and ready EndpointSlices. Stop on mismatches or dependency failures. Follow drain, reconciliation and compatibility gates before rollback. |
| 11–13, ingress/security and acceptance owners | Configure site-approved ingress/TLS and prove identity, unauthorized denial and authenticated smoke through the intended peer. A verified active synthetic deployment is needed for prediction provenance. Record request IDs, release/Pod identity and timings. Run applicable qualification and stop on missing mandatory evidence, unexpected failure or incomplete restoration. |

For the release commands below, use only the inspected bundle and the same context/namespace. Obtain `OBSERVED_APP_SCHEMA`
through the DBA's approved read-only `SELECT version_num FROM alembic_version` **after** Job completion. Require exactly one row
from the enrolled database, then set the variable and resume the sequence.

```bash
k get -f "$PREPARED_PLAN/admission.yaml" -o name
k apply --dry-run=server -f "$PREPARED_PLAN/common.yaml"
k apply -f "$PREPARED_PLAN/common.yaml"
MIGRATION_JOB=$(python -c 'import json,sys; print(json.load(open(sys.argv[1]))["migration"]["job"])' \
  "$PREPARED_PLAN/preflight.json")
MIGRATION_JOB_UID=$(k create -f "$PREPARED_PLAN/migration.yaml" -o jsonpath='{.metadata.uid}')
test -n "$MIGRATION_JOB_UID"
k wait --for=condition=complete "job/$MIGRATION_JOB" --timeout=360s
```

```bash
: "${OBSERVED_APP_SCHEMA:?Record the independently observed SQL schema}"
python -m scripts.k8s_production --input "$PREPARED_PLAN" --verify-migration \
  --live-context "$APPROVED_CONTEXT" --job-uid "$MIGRATION_JOB_UID" --observed-schema "$OBSERVED_APP_SCHEMA"
k apply --dry-run=server -f "$PREPARED_PLAN/workloads.yaml"
k apply -f "$PREPARED_PLAN/workloads.yaml"
for role in management relay supervisor control gateway ingestion-worker dataset-build-worker; do
  k rollout status "deployment/ml-$role" --timeout=600s
done
k get svc ml-management ml-gateway
k get endpointslices -l 'kubernetes.io/service-name in (ml-management,ml-gateway)'
```

Configure ingress at the site boundary. From an approved client use the declared origins, approved CA and scoped credentials.
For example with `MGMT_ORIGIN` and `GATEWAY_ORIGIN` set to the approved backend URLs (including configured prefix if any),
and `AUTH_CONFIG` set to an owned mode-0600 curl config containing only the approved Bearer authorization header:

```bash
curl -fsS --max-time 20 "$MGMT_ORIGIN/health/ready"
curl -fsS --max-time 20 "$GATEWAY_ORIGIN/health/ready"
curl -fsS --max-time 20 --config "$AUTH_CONFIG" "$MGMT_ORIGIN/api/v1/identity/me" -o /dev/null
curl -fsS --max-time 20 --config "$AUTH_CONFIG" "$GATEWAY_ORIGIN/api/v1/prediction/endpoints" -o /dev/null
```

Use the [authenticated API contract](../ml-runbook.md) to obtain the scoped session and publish or discover the approved synthetic
endpoint. Submit its exact input to `POST /api/v1/prediction/predict` and check SQL route generation, response provenance and Serving Pod
identity. Keep identifiers/replies private as required. Readiness provides dependency health evidence; end-to-end model verification
requires the actual prediction and [Production qualification](kubernetes-production-acceptance.md). For Day-2, use
[operational ownership and recovery](kubernetes-production-operations.md#day-2-ownership-and-recovery),
[Training](kubernetes-training-runtime.md) and [Native Serving](kubernetes-serving-runtime.md).

## Frontend boundary

The shipped Kubernetes plan deploys independent Management/Gateway backend Services and dynamically managed Native Serving. The
current Frontend and Nginx integration runs in the local and Compose profiles. A future Kubernetes Frontend Web Service and site
Ingress/TLS would serve the UI and proxies from one origin, strip `/mgmt` and `/gateway` before forwarding to the respective Services,
and set the backend ASGI `root_path` to `/mgmt` or `/gateway` for generated links. The Gateway trusts the configured Identity prefix
`ML_GATEWAY_IDENTITY_PREFIX=/mgmt/api/v1/identity` for the specific advertised Management Identity routes. Site security must enroll
the actual proxy peers in NetworkPolicy, verify prefix rewriting and same-origin behavior, and qualify TLS and CNI. The current
Kubernetes deployment does not generate these Frontend components. [Frontend integration contract](../frontend/integration-contract.md#16-kubernetes-production-compatibility-constraints)
