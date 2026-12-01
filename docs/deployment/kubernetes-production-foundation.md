# Kubernetes Production Foundation

The [Production overlay](../../deploy/k8s/overlays/production/) composes the
[application base](../../deploy/k8s/base/), [Dataset Build worker](../../deploy/k8s/dataset-build/),
and the shared [Native Serving](../../deploy/k8s/components/native-serving/) and
[Pod Training](../../deploy/k8s/components/pod-training/) components. The
prepared profile defaults to one replica of each application role and requires
an explicit release-specific migration. Control and Gateway run as independent
Deployments. Management and Gateway can each opt into two replicas after
site qualification. Serving
is an independently created runtime per approved deployment generation.
Management and Gateway retain ClusterIP Services on ports 8000 and 8001.
The site manages all infrastructure and the runtime claim.

This is a deployment foundation. It requires approval and qualification of the
target cluster, CSI, services, CNI, workload placement, capacity and release
before application resources can be installed.

## Prepare privately

1. Enroll a dedicated namespace and approved context. Coordinate site
   namespace access, ingress peers and registry pulls. Use worker/node
   registry credentials approved for all role ServiceAccounts, including the
   dynamically created Serving workloads.
2. Review the image's registry manifest digest and source commit against the
   approved release build attestation. Use the same runtime repository for
   Serving. The frozen DeploymentSpec supplies the Serving image digest and
   source identity. Bootstrap verifies the immutable revision record in the
   actual image. Offline preparation checks the reference syntax and the
   commit exists in the checkout. A registry tag, Docker config ID or
   successful template render cannot establish release provenance.
3. Under ignored `var/`, create an owned input directory with mode `0700`.
   Copy the [site template](../../deploy/k8s/examples/production-site.example.json)
   to `site.json` and resolve every required input. Use file mode `0600` or
   `0400`. Supply a bounded PEM certificate-only `mlflow-ca.crt` and a
   private `<role>.json` (see the dependency table). The template values are
   synthetic and its unresolved release/target/storage fields fail preflight.
4. Specify CPU, memory and ephemeral-storage requests and limits for each
   application role and the shared init budget. Use integral CPU or millicores
   (`m`) and integral `Mi`, `Gi` or `Ti` quantities for memory and storage.
   Treat sample budgets as illustrative. Approve the adapter's existing fixed
   Serving container and init budget explicitly. It must match the sample
   Serving budget until an independently qualified adapter change adjusts it.
   Size Control and Gateway as separate workloads.
5. Enroll explicit `network.dns` and `network.ingress` peers, and supply
   site-approved TCP ports and destination peers for PostgreSQL, RabbitMQ,
   Redis, MongoDB, MLflow and the Kubernetes API. Optional approved
   source egress targets Management and Ingestion only. The shipped runtime
   keeps Databricks and file roots disabled. The [Day-1 enrollment limits](kubernetes-day1-deployment.md#source-and-workload-enrollment-limits)
   identify the inputs and validation still needed for these adapters and EBM quality. No broad namespace allow
   policy is inherited.
6. Set `admission.images` to the exact current image and any reviewed
   retained Serving image digests from the same registry repository.
   An administrator reviews the generated policies separately from the
   runtime plan. Set a unique `migration_execution` of 8–24 lowercase
   alphanumeric characters for the new Job. During preparation the checked
   out migrations must match the target commit.
7. Leave `ha` absent or specify one or two replicas per eligible role.
   Only Management and Gateway accept this setting. Review Pod placement,
   surge capacity, shared storage and actual concurrent traffic before
   opting into two replicas.

Run the offline and read-only checks separately. Both output paths must be new.

```sh
kubectl kustomize deploy/k8s/overlays/production
python -m scripts.k8s_production --input var/site-input --output var/site-offline
python -m scripts.k8s_production --input var/site-input --output var/site-reviewed \
  --live-context "$APPROVED_CONTEXT"
```

Offline preflight validates the final role allowlists and runtime settings,
release and resource inputs, storage contract, required configuration
references, separated Control/Gateway boundary and non-development resource inventory.
Live preflight requires the
explicit context to equal the site configuration. It reads the active
Namespace, StorageClass, bound PVC and its CSI PV. The PV claim UID, provisioner,
filesystem mode, RWX capability, requested/bound capacity, binding mode and
Retain policy must agree. A clean result establishes the observed contract
metadata. The command does not contact enterprise SQL, MLflow or other service
endpoints, exercise filesystem operations, apply resources or certify Pod
admission. Keep the kubeconfig, role Secret bundle, egress addresses and CA
provisioning material private. The sanitized report contains only status.

### Existing storage enrollment

The site pre-provisions `ml-runtime` using an explicit approved CSI StorageClass
and a bound `ReadWriteMany` filesystem volume. Use a separate, qualified claim
for the Production namespace. Configure PV Retain and review storage policy
and CSI topology for every eligible worker node. Both Immediate and
WaitForFirstConsumer are supported. If binding requires a first consumer,
prepare that claim through the storage operator's approved enrollment procedure
before live preflight. The application bundle never manages the Namespace,
StorageClass, PV or PVC. Never change a bound RWO claim in place to turn it
into this profile.

Provision `raw-snapshots`, `datasets`, `executions/dataset-builder` and their
parents on the same filesystem. Check ownership and access for UID/GID 10001,
including retained directory entries and applicable CSI mount-group behavior.
PVC consumers request `OnRootMismatch`; qualified ownership and mount
permissions must already be in place. Retained reference paths stay absolute.
Storage migration, mount-group changes affecting retained data, and recovery
of existing installations require a separately authorized procedure.

### Role filesystem access

| Role | Init storage | Durable paths at runtime | Disposable storage and source |
| --- | --- | --- | --- |
| Management | Role Secret, CA and scratch | `raw-snapshots` RW | Existing ingestion factory initializes raw staging and publication directories. Dataset metadata uses SQL. |
| Relay | Role Secret, CA and scratch | None | Bounded scratch/home. Publishes confirmed SQL Outbox messages. |
| Control | Role Secret, CA and scratch | `datasets` RO, `executions` RW | Checks stored training evidence and evaluates exact artifacts. Has a 1 GiB cache and projected API credentials. |
| Gateway | `ml-runtime-gateway`, CA and Pod-local scratch | None | Uses the dedicated `ml-gateway` ServiceAccount, bounded scratch and memory-backed private config. |
| Supervisor | Role Secret, CA and scratch | `datasets` RO, `executions` RW | Runs training children and evaluator. Has a 1 GiB cache and projected API credentials. |
| Ingestion | Role Secret, CA and scratch | `raw-snapshots` RW | Publishes raw staging and final folders through the same mount. Existing approved source setup is separate. |
| Dataset Build | Role Secret, CA and scratch | `raw-snapshots` RO, `datasets` RW, `executions/dataset-builder` RW | Publishes dataset artifacts and receipts under existing absolute paths. |
| Migration | Role Secret, CA and scratch | None | Only migrates PostgreSQL. |
| Native Serving | Role Secret, CA and scratch | None | Existing bounded per-Pod `/app/var` for runtime data and cache, with a read-only model spec. |

`ML_RUNTIME_HOME_ROOT=/tmp` puts production homes on bounded Pod scratch.
`ML_EXECUTION_ROOT=/app/var/executions` retains its durable ownership role. Each
init creates an owned `0700` config directory and `0400` copies. Runtime
containers mount private memory volumes read-only. Mounted datasets are
read-only for training and recovery. Dataset staging and final publication
remain on one filesystem.

The `ml-control` ServiceAccount keeps the Serving controller and Training
observer grants. `ml-gateway` has auto-mount disabled, no projected API token,
and no repository-granted workload permissions. It receives only its own SQL,
Identity and JWT configuration. The API-specific egress policy selects Control
and Supervisor. NetworkPolicies are additive, so target RBAC and actual API
network access require separate verification.

The `ml-gateway` ClusterIP Service selects the dedicated Gateway at port 8001.
Gateway reads the authoritative SQL route and resolves the assigned native
Serving Service at `http://<generation-specific-resource>.<namespace>.svc:8001`.
It verifies Serving health, identity, response provenance and Pod UID, then
rechecks the SQL route. Gateway readiness checks SQL and Identity. The resolver
can serve an existing healthy generation while Control is stopped, provided
SQL, Identity, DNS, networking and Serving remain healthy. Rollouts and repair
still require Control.

Gateway uses a 30-second Uvicorn graceful shutdown timeout and 45-second Pod
termination grace. Existing upstream readiness and prediction requests use
separate 10-second HTTPX per-phase timeouts, alongside SQL and Identity work.
The 30-second window bounds Uvicorn's wait for in-flight tasks. The remaining
Pod grace leaves time for shutdown and resource cleanup. Neither timeout is a
prediction latency guarantee. Control retains 360 seconds and its existing
four reconciliation lanes and drain ordering.

## External dependencies and owners

Supply only the fields allowed by
[bootstrap/deployment_entrypoint.py](../../bootstrap/deployment_entrypoint.py).
Files are named `migrate.json`, `management.json`, `relay.json`,
`supervisor.json`, `control.json`, `gateway.json`, `ingestion-worker.json`,
`dataset-build-worker.json` and `serving.json`.

| Dependency | Private inputs and role scope | Site qualification and owner |
| --- | --- | --- |
| Application PostgreSQL | `ML_DATABASE_URL` using `postgresql+psycopg` in all roles except Serving. Migration and runtime usernames must differ. | DBA owns transport/CA, backup and tested restore. Verify schema migration, PostgreSQL locking, connectivity and pooled client privileges. |
| RabbitMQ | `ML_RABBITMQ_URL` in Relay and Supervisor. Enroll the application vhost and grant scoped queue/topology declaration, publish and consume permissions as used by each client. | Broker owner qualifies TLS, quorum availability, durable confirmed messages and vhost recovery. Training Delivery Replay does not replace broker qualification. |
| Redis | `ML_REDIS_URL` in Supervisor for ACK snapshots. Scope authentication and access to that runtime's keys and operations. | Cache owner qualifies connectivity, TLS, persistence and the ACK failure envelope. |
| MongoDB Identity and tokens | `APP_MONGO_URI` in Management, Control, Gateway, Dataset Build and Serving. Only the public database name belongs in the runtime ConfigMap. Management, Control, Gateway and Serving receive consistent private `APP_JWT_SECRET`. Dataset Build needs current-user lookup only. | Identity owner enforces minimum collections, session/account authorization, agreed MongoDB TLS/CA and restore. Provide the narrow grant to Dataset Build. |
| MLflow | Shared HTTPS tracking endpoint, verified CA and one complete approved auth mechanism per identity. Supervisor/Control receive writer; Control/Serving receive reader. Distinct credentials. | MLflow owner qualifies experiment/registry mutation, reader authorization, TLS, artifact proxy, metadata and artifact durability. Object-store credentials stay with MLflow. |
| Kubernetes API | Namespaced RBAC and projected API credentials only for Control and Supervisor. | Cluster owner qualifies connectivity, permissions, CNI, admission and Pod-removal behavior using a disposable namespace. |
| Approved source dependencies | Existing runtime source admission, permissions and private connection configuration. Production preparation leaves Databricks and file roots disabled and has no validated enrollment input for them. | Data-source owner qualifies projection, credentials, policy and networking after the preparation gap closes. |

For PostgreSQL, an Alembic principal needs ownership of its application
schema/objects, including DDL and version table changes. Application runtime
principals need CONNECT, schema USAGE, and the applicable SELECT, INSERT,
UPDATE and DELETE grants on application tables (including transactional
audit/outbox and recovery ledgers) plus sequence USAGE where applicable.
Verify default privileges for newly migrated relations. Exclude grants for
database/role creation, schema DDL and unrelated schemas from runtime.
MLflow's backend and optional auth databases use separately managed identities
and logical databases. Their owners qualify the migrations and steady-state
privileges for the installed release. Sharing a physical PostgreSQL server
requires site approval on fault isolation and capacity. The preflight does not
provision roles or execute grants.

Use one approved PostgreSQL TCP hostname, effective port and database name
across migration and runtime roles. An omitted PostgreSQL port means 5432.
Client options such as `sslmode`, `connect_timeout` and `application_name`
remain available. Preflight rejects DSN destination and user overrides,
service indirection, and multi-host addresses. Sites that need distinct DNS
aliases or multiple endpoints must establish shared SQL authority separately.
The offline check neither resolves aliases nor verifies the provisioned
database schema or privileges.

Relay and Supervisor must share the same RabbitMQ endpoint, TLS scheme and
vhost, with separate role credentials where appropriate. Both `redis://`
and `rediss://` use TCP 6379 when no explicit client port is configured.
For a TLS listener on 6380 or another site port, configure that port in the
Redis URL and the corresponding egress rule.

Before use, verify the actual TLS/CA and routing policy for each service
with its client, approved private settings and source-specific authentication.
Document the service owners' availability and backup/restore approvals.

## Startup sequence and stop gates

The private output separates `admission.yaml`, `common.yaml`,
`migration.yaml`, `workloads.yaml` and `preflight.json`.
A cluster administrator reviews and enrolls the admission policy and
Deny bindings before a runtime release. Apply approved common resources,
explicitly create and verify the unique migration execution, then start
compatible workloads. Use the
[Production Operations runbook](kubernetes-production-operations.md)
for enrollment, transition from older policies, migration verification,
drain, rollback and rotation. The tool performs offline preparation and
optional read-only verification. It never applies resources.

### Existing-installation topology cutover

Use a reviewed change window, pinned images and the existing compatible
site configuration. Save the prior combined Deployment and Gateway Service
definitions privately. Use the active governed model for the before/after
prediction checks, recording route revision, generation, model binding and
Serving Pod UID. Check the separated topology in an approved disposable
environment first. The preparation command only generates private manifests.

1. Keep the combined Control/Gateway Deployment and current Service selector
   in place. Apply only the new Gateway ServiceAccount and independent
   Deployment from the prepared bundle. Keep the approved role Secret,
   configuration, release identity and network dependencies available.
2. Wait for the new Pod to be ready. Through an approved isolated access path
   such as deployment port-forward, confirm a bounded authenticated prediction
   with the expected provenance.
3. Apply the Service selector change only after step 2. Verify
   `EndpointSlice` ready targets belong to `ml-gateway`, then verify authenticated
   predictions through the unchanged Service on port 8001. Stop here if the
   evidence is wrong and restore the prior selector while the old target is ready.
4. Apply the Control-only Deployment. Wait for normal singleton replacement
   and confirm Control is reconciling, the Gateway Pod stayed up, and the
   Serving identity and SQL route stayed unchanged.

To reverse after Control has been separated, keep the independent Gateway
serving while restoring the saved combined Control Deployment with its normal
graceful replacement. Wait for the old topology's Gateway readiness and verify
its predictions through an isolated access path. Restore the old Service
selector, verify ready `EndpointSlice` targets and traffic, and only then retire
the independent Gateway according to the approved rollback. Do not change SQL
routes, model approvals or storage to perform either direction. Both directions
can interrupt traffic during selector convergence or singleton restarts.

### Separated runtime qualification

Use the actual Production-shaped private bundle in an explicitly approved
disposable namespace with CSI storage, real dependencies and pinned images.
Capture Control and Gateway Pod UIDs and ServiceAccounts, ready Service targets,
and redacted authenticated results for an approved, active native generation.

- With no concurrent route changes, gracefully scale only Control to zero.
  Confirm actual Pod removal and stop evidence before counting predictions.
  During that absence, verify multiple bounded authenticated predictions, the
  same Gateway and Serving Pod UIDs, and unchanged SQL route revision,
  generation and binding. Restore the singleton and verify reconciliation
  and predictions again.
- Restart only Gateway normally. Verify its new UID and readiness, stable
  Control and Serving UIDs, continuing Control reconciliation, stable route
  revision and generation, and a successful authenticated prediction. Measure
  any interruption from the Gateway singleton restart.
- Exercise existing unhealthy Serving, wrong identity/Pod UID, route-change,
  rollout and rollback cases. Inspect actual Pod mounts and effective named
  ServiceAccount RBAC where authorized. Retain failures and sanitized evidence.

The separated topology is covered by Kustomize, preflight and application
regression tests. Live lifecycle, effective RBAC, CNI and CSI qualification
require approved infrastructure. The combined-Pod reference acceptance
suite cannot establish independent runtime behavior.

Before site release, run the [synthetic CSI qualification](kubernetes-storage-contracts.md#target-csi-qualification)
with different writer/reader nodes, verify role mounts and readiness in an
isolated deployment, then execute the applicable existing
[governed lifecycle](kubernetes-acceptance.md). Verify the selected topology,
real dependency access and failure envelope. Preserve SQL ownership,
DeploymentSpec, retained PVCs and application identity. Selective HA,
production lifecycle and security qualification have separate gates.
