# ADR-017: Kubernetes Foundation and Runtime Boundaries

## Decision

Use reviewed Kustomize declarations for the common role and storage contract.
Use disposable overlays to qualify specific storage and native runtime capabilities.

The reusable application base requires operator-provided private role JSON, CA
and immutable release images. A separate **local-only** Minikube overlay adds
PostgreSQL, RabbitMQ, Redis, MongoDB, MLflow and source-built MinIO. The deployment
helper always selects context `minikube` and namespace `ml-k8s-foundation`.
It refuses to initialize an existing namespace. It never deletes a namespace,
PVC, old execution or publication, and is not an upgrade/rollback controller.

### Runtime topology

Management, relay, supervisor and ingestion each have one Pod in reference
profiles. In these profiles Control and Gateway share one Pod/network and `/app/var`, preserving loopback serving.
They do not share a PID namespace. Training remains a child of the separate
supervisor; Pod-aware recovery in the Training overlay observes the guardian and durable runtime identity.
Singleton Deployments use `Recreate`, with no HPA. These settings do not prove
that an unreachable old process is dead or provide exactly-once physical work.
The two global serving reservations remain unchanged; an active model must leave
capacity for its rollout. CPU-only, no accepted real training/deployments and no
external ingress are the foundation smoke-test envelope.

### Configuration and trust

Application containers run as UID/GID 10001, drop all capabilities, use
RuntimeDefault seccomp, forbid privilege escalation and have read-only root
filesystems. Writable paths are explicit volumes. Each role has a separate
Secret and memory-backed private directory. A non-root init container reads the
projected Secret/CA and writes regular owned `0400` files; only the init container
mounts the projected role Secret. It runs the existing production configuration
validation. The production entrypoint and its no-symlink, ownership, role
allowlist, HTTPS and release checks remain unchanged.

Base ServiceAccounts disable token automount. Native Serving and Pod Training overlays grant narrow resource access and project API credentials only where used. Control and Gateway in one Pod mount separate role configuration.
The reference namespace policy allows namespace-local traffic and cluster DNS;
its enforcement requires a supporting CNI and is not certified by Minikube kindnet.
All Services are ClusterIP. Access for smoke checks uses explicit port-forward
or exec; JWT identity is retained and no user/admin account is seeded.

The local tool generates random credentials and a 30-day test CA below ignored
`var/`; neither secrets nor rendered private manifests enter Git. Images are
locked to repository **manifest** digests, not Docker config IDs. Local MLflow
uses verified HTTPS via a TLS sidecar and its existing basic-auth application.
Its foundation writer is a local bootstrap administrator; this is not a
production least-privilege identity. A separate reader is provisioned for smoke
checks. Formal writer/reader/artifact qualification and enterprise identities
remain release gates. MLflow may be inside the cluster: HTTPS and authorization,
not physical location, define its trust boundary.

Init copies do not hot-reload projected Secrets or CA bundles. Rotation requires
coordinated upstream credentials and recreation of affected Pods, including
serving children; changing an initialization password does not update a database
on an existing PVC. The fresh-install helper deliberately refuses that operation.

### Initialization and storage

Apply common resources and local infrastructure, wait for actual infrastructure
readiness and successful MinIO initialization, run the existing Alembic migration
as a non-retrying Job, wait for Job completion, then start applications. Application
init containers also check the required SQL tables. No application startup runs
migrations. A migration failure preserves evidence and blocks application apply.
Do not replay migrations or downgrade schemas to force rollout success.

Application Pods share one RWO runtime PVC at the existing absolute `/app/var`
path; local infrastructure has individual PVCs. This topology targets one-node
Minikube, not a multi-node storage design. Do not treat successful hostpath tests
as CSI/RWX qualification. RawSnapshot rename-no-replace, DatasetBuilder hard
links, file/directory fsync and interruption tests belong to Storage Contracts.
Verified MLflow artifact caches use disposable volumes in the relevant profiles. PostgreSQL application and MLflow metadata use different databases,
avoiding migration-version-table collisions. Stateful single-replica development
Deployments are not an HA or backup design.

The independent [Production foundation](../deployment/kubernetes-production-foundation.md)
reuses both native runtime components with site-owned services and a bound
CSI RWX claim. It places Control and Gateway in separate singleton Deployments
with dedicated ServiceAccounts. The existing Gateway Service selects Gateway.
Gateway resolves generated Native Serving Service DNS from the SQL route and
has no shared claim or projected API credentials. Its preflight is read-only and generates a private phased
plan. The Minikube helper remains scoped to its disposable contexts and
namespaces.

## Qualification boundary

Preserve application-owned SQL, outbox, artifact identity, approval and route
fences across adapters. Native Kubernetes resources do not create implicit new
model generations. Site qualification requires the actual CSI, node and
network failure envelope, credentials, MLflow TLS, backup/restore and capacity.
See [deployment profiles](../../deploy/k8s/README.md).

## References

- [Kustomize](https://kubernetes.io/docs/tasks/manage-kubernetes-objects/kustomization/)
- [Secret projection and updates](https://kubernetes.io/docs/concepts/configuration/secret/)
- [Process namespaces](https://kubernetes.io/docs/tasks/configure-pod-container/share-process-namespace/)
- [Force deletion and physical execution uncertainty](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/)
- [Deployment runbook](../deployment/kubernetes-staging-runbook.md)


Prepared Production uses site-approved role NetworkPolicies and separate
administrator admission. Management and Gateway default to one replica and
can enroll a qualified second replica. See
[Production Operations](../deployment/kubernetes-production-operations.md).
