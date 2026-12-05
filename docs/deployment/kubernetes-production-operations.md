# Kubernetes Production Security and Operations

Use the private [Production foundation plan](kubernetes-production-foundation.md)
for deployment. The commands below assume an explicitly approved context and
dedicated namespace. Perform fault injection only in an isolated, disposable
environment. Site qualification is recorded separately from offline rendering.

## Network and admission enrollment

The prepared plan includes deny-by-default ingress and egress, and policies
that open the paths below. Web-enrolled sites add a namespace-local frontend peer
for Management and Gateway. Explicitly enrolled direct API peers can retain access. DNS uses explicit site-approved peers on
TCP and UDP 53.

| Role | Dependency egress in addition to DNS | In-namespace Serving path |
| --- | --- | --- |
| Migration | PostgreSQL | |
| Management | PostgreSQL (ML and Identity), optional approved Catalog discovery | |
| Relay | PostgreSQL, RabbitMQ | |
| Supervisor | PostgreSQL, RabbitMQ, Redis, MLflow writer, Kubernetes API | |
| Control | PostgreSQL (ML only), MLflow reader and writer, Kubernetes API | Serving health and identity, TCP 8001 |
| Gateway | PostgreSQL (ML and Identity session view) | Authenticated Serving traffic and health, TCP 8001 |
| Ingestion | PostgreSQL, optional approved Databricks extraction | |
| Frontend, when enrolled | Management on TCP 8000 and independent Gateway on TCP 8001 | Accepts TCP 8080 only from approved ingress peers |
| Dataset Build | PostgreSQL (ML and Identity actor view) | |
| Native Serving | PostgreSQL (Identity session view) and MLflow reader/artifact proxy | Accepts TCP 8001 from Control and Gateway |

Dynamic Serving policies target the actual `ml-system/stage=serving` and
`app.kubernetes.io/part-of=ml-system` Pod labels. Pod policies use ingress peers
for actual source Pods or approved CIDRs after the site's NAT behavior. Pod
peers select both a named namespace and specific Pod labels. Use those peers
for in-cluster dependencies where the CNI supports Service translation, or
approved CIDRs for site-managed endpoints. Use the DNS peers required by the
enrolled cluster, including NodeLocal DNS addresses if applicable. Review
dependency destinations and ports, and approve a bounded proxy or site CNI mechanism
when destination addresses are dynamic. Standard NetworkPolicy filters IPs and
ports. Confirm port and protocol paths with real probes in a disposable namespace.
See the [Enterprise site quick start](kubernetes-enterprise-site-quickstart.md) for the optional source and Web policies.
Existing backend-only plans retain their legacy optional source-egress contract.

For a fresh installation, install and verify the administrator-managed admission
boundary and role policies before starting workloads. For an existing PR A/B
installation, inventory live policies and their owners first. Deploy the new
role policies while the approved paths remain available, and verify dependency,
DNS, ingress and Serving connectivity. Then explicitly retire the obsolete
application-owned `namespace-boundary` and `production-dependency-egress`
policies if present. `production-kubernetes-api` is replaced in place and still
selects Control and Supervisor only. Review every other matching policy: allows
are additive. Confirm required traffic and representative blocked traffic from
the relevant Pod identities, including Gateway to the Kubernetes API, Relay to MLflow,
and unrelated Pods to Native Serving. If required connectivity fails, stop
promotion and correct the scoped peer or port. Restore previously verified
scoped rules only after incident review.

A designated cluster administrator owns `admission.yaml`. It contains
cluster-scoped ValidatingAdmissionPolicies and Deny bindings for the enrolled
Control ServiceAccount, with fail-closed expression evaluation. It gates
Deployment, Service and ConfigMap creation against the generated Serving
identity and prevents updates by Control. The adapter creates the Deployment
without owner references, then uses the Deployment UID returned by Kubernetes
to create its same-name ConfigMap and Service. Each child must have exactly
one `apps/v1` Deployment owner reference with that name, a nonzero UUID,
`controller: true` and `blockOwnerDeletion: false`. CEL validates only the
submitted reference. The adapter obtains the live Deployment UID and verifies
the stored child references against it. Delete checks the stored resource
identity. Keep the reserved `ml-serve-<32 hex digits>` family dedicated to
controller-managed resources and audit other cluster principals able to modify
it. Only the cluster administrator and release security operator should manage
the policies and bindings. Validate current and approved retained image digests,
the actual generated payloads and representative denials on the target
Kubernetes version. A site policy can substitute if it enforces the same
envelope. Validate the site's mutations on ReplicaSets and Pods as well,
including registry-pull credentials and any injection. Gate those through
the existing admission infrastructure. SQL approval remains authoritative.
Verify installed effective RBAC, including lack of Gateway workload rights,
and treat actual network denial as a separate CNI check.

Use the application clients to qualify dependency transport. MLflow requires
HTTPS, an approved CA and distinct effective reader/writer credentials, with
artifact transfer through the approved tracking proxy contract. Validate correct
and incorrect CA and credential cases, artifact reads/writes and redirect/proxy
behavior. Site owners qualify PostgreSQL, RabbitMQ, Redis and object
storage transport and recovery under their configured client and server
settings. The endpoint spelling alone cannot prove transport protection.

## Fresh installation and existing releases

Fresh installation uses the enrolled namespace, storage, dependencies and
admission boundary, then common manifests, the explicit migration, and only
then workloads. The release owner signs off on the immutable runtime image
and source, approved retained Serving digests, storage, credentials, capacity
and site security. Keep release plans and manifests private.

For an existing installation, read the current schema and record the running
immutable images, active Serving generation, model binding, route revision and
Serving Pod UID. Compare the target migration history and record whether old
and new runtime builds can safely coexist with the planned schema and with
the shared ConfigMaps and role Secrets. A current Alembic table revision and
a healthy Pod alone cannot prove compatibility. Require a maintenance window
when compatibility is uncertain. Check backup/restore readiness with the DBA
before running the migration.

### Quiesce and drain

Stop new affected submissions at the approved ingress and pause relevant
external producers and deployment changes. Account for the SQL jobs and the
retained deliveries, attempts and build claims. Keep Relay, Supervisor and
Control available while existing work is completing or following its authorized
cancellation/recovery path. Inspect SQL job and attempt status, pending outbox
and replay, terminal settlement and build state. Use the existing
[worker recovery procedure](../ml-runbook.md#worker-recovery-and-rollout) and
[Pod Training contract](kubernetes-training-runtime.md) for physical-stop
evidence. If a deadline or migration window expires with work still active,
stop the release. An unknown physical execution, expired lease or missing
delivery is insufficient evidence to proceed.

After reaching a safe drain, terminate affected roles using the existing
graceful procedures. Preserve Control's reconciliation shutdown and existing
training and dataset fencing. Verify old Pod/process termination and preserve
ownership records and queued work. Inventory all current and retained Native
Serving generations and verify any that remain active can safely use the
target configuration and schema. If the maintenance window needs to interrupt
predictions, gate new ingress and record that decision. Never alter approvals
or SQL routes to manufacture a drained state.

### Execute and verify the migration

Each new private plan includes a fresh release-specific Job name. The operator
selects a unique `migration_execution` for the run and captures the actual UID
returned by `create`. Use the migration artifact only after common resources,
site checks and any required drain are complete. A name collision is a stop
condition. Preserve earlier Jobs and their evidence.

```sh
JOB_RECORD="$(kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  create -f var/site-reviewed/migration.yaml \
  -o jsonpath='{.metadata.name}{" "}{.metadata.uid}')"
read -r JOB_NAME MIGRATION_JOB_UID <<< "$JOB_RECORD"
test -n "$JOB_NAME" && test -n "$MIGRATION_JOB_UID"
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  wait --for=condition=complete "job/$JOB_NAME" --timeout=360s
python -m scripts.k8s_production --input var/site-reviewed --verify-migration \
  --live-context "$APPROVED_CONTEXT" --job-uid "$MIGRATION_JOB_UID" \
  --observed-schema "$OBSERVED_APP_SCHEMA"
```

Run in Bash and stop on any unsuccessful command. Obtain
`OBSERVED_APP_SCHEMA` from an independently authorized read-only
`SELECT version_num FROM alembic_version` against the same approved
application database, after the new Job completes. Confirm a single row. The
verifier reads the exact Job and its one successful owned Pod. It compares
the release annotation, UID, expected Alembic head, images and observed
runtime image digest. Use a registry manifest digest that can be matched
directly to the runtime's `imageID`. For systems that report only a config
digest or resolve an OCI index to a different platform digest, stop and
enroll a directly comparable per-platform release or use a separately
reviewed registry/runtime attestation. Retain the Job and Pod until the
evidence is recorded. The verifier performs read-only requests and cannot
start a rollout.

If migration or verification fails, hold workload promotion and preserve the
Job, Pod and database evidence. The DBA and release owner decide whether to
recover forward, restore a verified backup, or approve another unique migration
execution. An application image or configuration rollback requires evidence
that the prior release works with the current schema, data and retained Serving
generations. Topology cutover reversal follows the foundation procedure.
Model rollback follows the platform's authorized workflow. Database restore
or downgrade is a separate DBA-approved recovery action.

### Roll out and review

After verified migration, deploy compatible roles from the pinned plan.
Start in dependency order and keep submission gated until readiness and
existing job recovery are confirmed. Observe queue and outbox progress,
Control reconciliation, active Serving identity, and authenticated Management
and Gateway requests. Check EndpointSlices, route identity, a governed prediction
and the corresponding provenance. The application readiness guard remains
in force throughout. Record actual image digests, schema, evidence, elapsed
times and any interruption. The Production plan performs no automatic apply,
drain, credential rotation or rollback.

## Credential and trust rotation

A source Secret or CA update does not refresh the private in-memory copy in a
running container. Recreate affected Pods through the approved lifecycle and
verify the new copy works before revoking an old credential. Keep existing
role allowlists, owned files and bounded directories.

| Credential | Consumers and sequencing concern |
| --- | --- |
| PostgreSQL | All static roles including the separate migration identity. Native Serving uses no application SQL credential. Preserve a single SQL authority and validate schema access. |
| RabbitMQ | Relay and Supervisor. Verify confirmed publication and terminal-only acknowledgement through drain/restart. |
| Redis | Supervisor. Verify durable terminal settlement and replay under the approved credentials. |
| PostgreSQL Identity | Management, Gateway, Native Serving, Dataset Build and Operator each use a scoped login. Review the [credential inventory](postgresql-identity-cutover.md#runtime-credential-inventory). |
| MLflow writer | Supervisor and Control. Confirm tracking recovery and finalization before revocation. |
| MLflow reader | Control and every affected Native Serving generation. Validate artifact loading and prediction. |
| MLflow CA | All clients that contact tracking or the artifact proxy. The projection is shared and bootstrap copies it; qualify an overlapping trust bundle if supported. |
| JWT | Management, Gateway and Native Serving use a shared signing key. Plan coordinated cutover and token reissuance with an explicit maintenance window. The current runtime resolves a single key. |
| Runtime image pull | All scheduled role Pods and Native Serving on all eligible nodes. Verify the approved registry and immutable digest on restart. |
| Projected Kubernetes API token | Control and Supervisor use bounded kubelet tokens. The client rereads the token on each call. Runtime roles do not need a static substitute. |

Inventory affected consumers and establish overlap where supported. Validate
new credentials before rotation, update their private source, and use a bounded
recreation. For dynamic Serving, inventory active and retained generations.
Use verified graceful Pod replacement under the existing Deployment and SQL
route, with the same spec, image, model binding and generation. Confirm the
new Pod UID and authenticated prediction. If a retained generation cannot
restart with the new configuration, stop and resolve that compatibility issue
before revocation. Dynamic generation retirement follows the existing
physical-stop checks.

Verify every affected dependency and that the old credential is rejected after
revocation. When overlap is unsupported, plan downtime and an approved
fallback. Keep only sanitized results, never credential material or complete
configuration.

## Selective availability

The optional site setting `"ha": {"management": 2, "gateway": 2}` can enable
either or both roles. Omitted settings or a value of 1 retain the singleton
Recreate deployment. At two replicas, the plan adds RollingUpdate with
`maxUnavailable: 0`, `maxSurge: 1`, ten seconds of readiness stabilization
and a 600-second progress deadline. Each enabled role gets its own
`minAvailable: 1` PDB for voluntary evictions. Hostname topology spread
requires two eligible domains with skew at most one. Site reviewers must
account for three Pods of the role during rollout, initializer and Pod
scratch requirements, SQL pool capacity and shared CSI access for
Management. The PDB cannot prevent involuntary failures or replace the
Deployment's rollout controls. To revert to one replica, drain the released
replica under a reviewed availability window, apply the original singleton
strategy and check readiness. Retire only that role's now-obsolete
application-owned PDB after approval. Omitting it from the prepared plan
does not remove a live object.

Management relies on SQL-backed operations and shared immutable snapshot
publication. Each instance initializes its own process resources. Before
opting in, qualify concurrent independent instances against the same SQL
authority and enrolled CSI. Verify duplicate and conflicting requests,
authorization and concurrent immutable publication. Gateway has per-process
clients and checks the same SQL route and Native Serving identity per request.
Qualify predictions to each actual Pod, prove route and provenance behavior,
and record endpoint and node placement during replacement and disruption. Use
consistent Identity configuration on both replicas. Neither mode increases
replicas of other workloads or of Native Serving per generation.

## Qualify the installed boundaries

Keep disposable test manifests and credentials private. Test active admission
with real adapter payloads using
`ML_TEST_ADMISSION_KUBECONFIG` and `ML_TEST_ADMISSION_CONTEXT` against an
explicitly approved disposable API server with the admission policy status
and garbage collector controllers running.

```sh
python -m pytest tests/k8s/test_production_admission.py -q
```

The test creates two fresh synthetic namespaces and controller-specific
policies with unique names. Dispose of the test server or clean up only those
test-owned resources through the approved procedure. The test submits real
adapter prepare and retire requests under the enrolled identity. It checks
CEL type diagnostics, server dry-run denials and normal foreground cleanup.
Pod scheduling, model readiness and CNI isolation require separate tests.
Run separate site scenarios for CNI reachability and denial, effective RBAC,
storage, MLflow CA and credentials, migration success/failure, credential
revocation, node placement, request concurrency and rolling replacement.
Integrated production acceptance and capacity qualification remain separate.

## Day-2 ownership and recovery

The platform/IT team owns central log and metric collection, alert routes, retention, access control and approved TLS to
the collector. Base dashboards on event fields and measured site objectives. Define per-role alert thresholds and owners
before release. Keep credential material, raw configuration, request bodies, raw data and unbounded stack dumps out of
shared telemetry. Record revision, role, timestamps, site-private Pod identity and the safe correlation IDs. Follow
[Runtime Observability](../runtime-observability.md) for the canonical event and correlation schema.

| Signal and owner | Check and escalation |
| --- | --- |
| Management/Gateway probes, platform on-call | Compare `/health/live`, `/health/ready`, Pod restarts, Service endpoints and Gateway provenance. Correlate HTTP `X-Request-ID` to readiness and upstream diagnostics. Ready HTTP processes alone do not establish an active Serving generation. |
| Control lanes, platform and dependency owners | Compare the per-lane health summaries, `control.lane.dependency_unavailable` and `control.lane.in_flight` across multiple intervals. Distinguish isolated dependency errors from stalled lane progress. |
| Training/Supervisor and Relay, ML runtime and broker owners | Use `job_id`, attempt and message/settlement identity. Check reconciliation/capacity, deadline and physically observed stops before recovery. Inspect outbox/replay and Redis snapshot persistence before diagnosing unacknowledged delivery. Preserve SQL authority and the original execution identity. [Dependency recovery](../dependency-recovery.md) |
| Tracking, MLflow owner | Compare stored operation journal, exact run/binding and artifact identity with bounded remote operation failures. Restore credential/connectivity and reconcile the original intent. [Dependency recovery](../dependency-recovery.md) |
| Serving, Control/Gateway on-call | Correlate SQL deployment ID, generation/route revision and actual runtime Pod UID. Triage readiness and route fencing independently. [Serving recovery](../serving-runtime-recovery.md) |
| Dataset/CSI, data and storage owners | Correlate build/ingestion job and source/dataset/receipt digest with publication errors. Inspect mount permissions, space, inodes and I/O. Preserve immutable content and private recovery evidence. |
| Scheduler and resources, cluster on-call | Check Pending/eviction/OOM events, quota, eligible nodes, CPU/memory/ephemeral storage and CSI latency. Distinguish resource saturation from permission, pull or mount failures. |
| Migration, DBA and release lead | Record exact Job/Pod UID, status, image and read-only SQL schema evidence. Hold workload rollout on failure or schema ambiguity. |
| Security denials, cluster/security on-call | Correlate request IDs and scoped API denial/status with CNI, RBAC and admission audit without logging tokens. Investigate the actual policy plane and preserve the intended boundary during recovery. |

### Backup and restore handover

The release lead and dependency owners must agree on an isolated restore target, retention, approved recovery-point procedure
and a Go/No-Go evidence list. Qualify with synthetic data. Record measured recovery times and eligible recovery points against
site-owned criteria. This runbook assumes no measured RPO or RTO.

1. Inventory one recovery set: SQL application data/schema and migration identity, Identity users/sessions, MLflow metadata,
   model versions and corresponding artifact object versions, RWX raw/dataset/build/execution paths and their digests, broker
   topology/durable queue responsibilities, Redis ACK snapshot contract, release images and approved configuration references.
   Credentials are recovered separately through their owner. Record who owns backups, retention and verification for each stream.
2. Quiesce or coordinate an approved consistency window using the existing drain procedure. Record each store's actual recovery
   point and what cross-store references it covers. Unmatched artifact and dataset versions, uncertain ownership, or pending
   delivery/MLflow obligations require an explicit recovery decision. A successful backup of one service is insufficient.
3. Acquire a fresh isolated namespace, storage and dependencies with no routes, credentials or consumers pointing at the source.
   Restore the chosen SQL/Identity stores and exact schema, then matching MLflow databases and artifact versions, RWX data,
   and site-approved broker/snapshot state or the documented durable replay path. Keep application consumers and ingress gated
   until backup consistency and compatibility are verified. Use owner-specific restore tooling under a separate change approval.
4. Verify schema, immutable source/dataset/receipt/model digests and exact SQL lineage before starting compatible roles. Reconcile
   imported job ownership and outbox/delivery from authoritative SQL, physical-stop evidence and existing recovery contracts.
   Never treat copied lease files as proof of a stopped process. Check that the isolated roles cannot send traffic to the source.
5. Start dependencies and then approved workloads in release order. Record the authenticated gateway prediction with expected
   generation/model/bundle provenance, a new governed workload, any recovery discrepancies, measured timing and owner sign-off.
   Stay at No-Go if consistency, authorization, restore isolation or required behavior is uncertain. Preserve failed evidence and
   stop for the service owners' reviewed recovery decision.
