# Kubernetes architecture

The [Kubernetes deployment diagram](../diagrams/ml-system-c4/10-c4-deployment-production.svg)
describes declarative placement. The [profile index](../../deploy/k8s/README.md)
identifies scope and setup. Render the exact overlay and inspect the target
cluster before drawing operational conclusions.

## Pods and Services

| Workload | Physical placement |
| --- | --- |
| Management | Deployment with a role config init and Management container. The Management Service routes to these Pods. Production supports an opt-in second replica. |
| Relay | Independent Deployment, role config init and confirmed Outbox Relay process. |
| Supervisor | Independent Deployment with role init and Taskiq consumer. Pod-aware training adds guardian and compute children inside the existing Supervisor Pod. |
| Control and Gateway | Production uses independent Deployments with dedicated ServiceAccounts. The Gateway Service selects Gateway Pods. Control remains a singleton. Production supports an opt-in second Gateway replica. Reference profiles keep both roles in one Pod and retain the Control Pod selector and loopback access. |
| Ingestion | Separate base Deployment with role init and SQL polling worker. Source admission and credentials depend on the profile. |
| Migration | One-shot Job with role config init. Production records a unique release-specific execution and verifies the job UID, image and schema before starting compatible roles. |
| Native Serving | Opt-in Control adapter provisions Deployment and Service per generation; verifies resource ownership and Pod identity before activation and routing. |
| Dataset Build | Optional independent Deployment and ServiceAccount. Reads Raw Snapshot mounts without write access, writes dataset and execution artifacts, and claims explicit jobs in SQL. |

Source declarations are in [base](../../deploy/k8s/base/), [overlays](../../deploy/k8s/overlays/)
and [Dataset Build](../../deploy/k8s/dataset-build/). Identity, RabbitMQ,
Redis, application SQL and tracking services use configured endpoints.
Disposable Minikube provides reference dependencies; application and
MLflow use distinct logical databases.

The independent [Production foundation](kubernetes-production-foundation.md)
uses the same base and shared Native Serving/Pod Training components. It
includes Dataset Build, separates Control from Gateway, and references
site-managed dependencies and an enrolled CSI RWX claim. Minikube resources
and synthetic acceptance limits are absent from that configuration.

## Storage and trust

The runtime PVC holds qualified shared data and execution paths. Role init
renders private runtime configuration from its own Secret into an
`emptyDir`. Serving artifact caches and other scratch data use bounded
ephemeral volumes in the applicable roles. Qualify the actual CSI and
modes before relying on durability, locking, atomic publication or
retirement across node and container failures. See
[storage contracts](kubernetes-storage-contracts.md).
The Production profile mounts shared paths by role, uses isolated ephemeral
homes, and leaves Namespace/StorageClass/PV/PVC ownership at the site boundary.

Reference profiles use the base namespace-scoped NetworkPolicy. Prepared
Production uses deny-by-default ingress and egress with role-specific policies.
The native Serving controller has resource-specific create and delete
authority and read-only observation. Production adds an administrator-owned
admission envelope for the generated resources. Pod Training uses scoped Pod
observation with permissions and projected API credentials in participating
roles. The Production Gateway has no projected token or shared claim and
resolves fixed-generation Serving Services using Kubernetes DNS and SQL
route identity. Its readiness requires SQL and Identity connectivity.
ServiceAccount, Secrets and role mounts are defined in the manifests. Trusted
approved workloads run with non-root and restricted runtime settings. These
controls do not constitute a sandbox for arbitrary code.
Production uses approved ingress and DNS peers, site-approved dependency
peers and ports, and role-scoped east-west traffic to Native Serving.
Verify target CNI and admission enforcement separately. See
[Production Operations](kubernetes-production-operations.md).

Start site deployment with the [Kubernetes Day-1 runbook](kubernetes-day1-deployment.md).
The local/Compose Frontend integration adds no workload to the current Kubernetes profile.
The Management and Gateway Services are the backend integration points for a future
site Ingress and Frontend. [Frontend boundary](kubernetes-day1-deployment.md#frontend-boundary)

## Qualification

Use the [Foundation](kubernetes-staging-runbook.md),
[Serving](kubernetes-serving-runtime.md), [Training](kubernetes-training-runtime.md)
and [governed acceptance](kubernetes-acceptance.md) procedures with pinned
source and image digests. One-node engineering tests do not qualify
production CSI, CNI enforcement, node partitions, capacity or external services.
