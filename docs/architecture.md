# ML System architecture

The platform runs governed CPU machine learning from approved data sources to
fixed-version prediction. Developers start here, then use the
[HLD](pytorch-ml-system-hld.md) for design decisions, the
[LLD](pytorch-ml-system-lld.md) for implementation contracts, and the
[capability index](implementation-status.md) for supported profiles and verification.

## Runtime responsibilities

| Role | Entry point | Authority and dependencies |
| --- | --- | --- |
| Management | [`bootstrap.ml_api:create_app`](../bootstrap/ml_api.py) | Identity and authorized lifecycle APIs. Composes SQL-backed ML services. Optional ingestion, source-management and metadata-discovery routers are wired here. Training and physical Serving execute outside the HTTP process. |
| Outbox Relay | [`bootstrap.ml_cli relay`](../bootstrap/ml_cli.py) | Reads the SQL outbox and publishes initial and paced replay commands with confirms and mandatory routing. |
| Training Supervisor | [`bootstrap.ml_worker:broker`](../bootstrap/ml_worker.py) | Taskiq consumer, fenced SQL admission, isolated compute, registration, exact-bundle evaluation, terminal ACK or durable SQL deferral before negative disposition. Redis stores the technical receipt. Local storage or MLflow backs registration. |
| Control | [`bootstrap.ml_cli control`](../bootstrap/ml_cli.py) | Expires queued work, reconciles stale training, reconciles deployments and synchronizes pending MLflow run termination. Independent managed Training, Deployment, Tracking (when MLflow is enabled) and Deadlines lanes share SQL authority, not execution scheduling. |
| Prediction Gateway | [`bootstrap.ml_gateway:create_app`](../bootstrap/ml_gateway.py) | Authenticated endpoint discovery and prediction ingress. Reads the SQL route and verifies Serving identity before forwarding and returning results. |
| Serving | [`bootstrap.ml_serving:create_app`](../bootstrap/ml_serving.py) | Authenticated, bounded inference against one verified deployment and bundle. Model materialization and loading take place at startup. |
| Ingestion Worker | [`bootstrap.ingestion_cli work`](../bootstrap/ingestion_cli.py) | Resolves pinned source definitions and writes verified raw snapshots. External acquisition uses the configured worker identity. |
| Dataset Build Worker | [`bootstrap.dataset_build_worker`](../bootstrap/dataset_build_worker.py) | Optional SQL-claimed work from explicit build requests. Reads approved snapshots, runs an approved builder and publishes immutable data and provenance under a live claim. |

## Lifecycle and data ownership

| Stage | Durable authority | Byte storage and execution |
| --- | --- | --- |
| Source and ingest | SQL source version and configuration digest, ingestion job and published snapshot metadata | Bounded File Batch or Databricks acquisition writes a raw snapshot and manifest. Deployed policy and credentials govern access. Optional metadata discovery has a separate identity. |
| Dataset | SQL dataset version and verified lineage receipt | An explicit build job or authorized operator build produces immutable dataset files. Training consumes a pinned version. |
| Train | SQL job, attempt, scoped idempotency key and outbox | Relay and RabbitMQ deliver the command to a Supervisor. Compute runs in a local subprocess or the existing Supervisor Pod with a guardian and compute child. |
| Register and evaluate | SQL binding, evaluation and approval | A local artifact store or MLflow stores the immutable bundle. Evaluation materializes and verifies that exact bundle. Training success, evaluation result and human approval have separate meanings. |
| Deploy and predict | SQL DeploymentSpec, generation, resource reservation and active route revision | Control prepares and verifies Serving before activation. Gateway forwards to a controller-owned endpoint and rechecks the route before releasing the response. |
| Reconcile | SQL ownership, execution references and MLflow operation records | Control recovers the same attempt or ACTIVE deployment when allowed. Confirmed physical stop permits safe fit admission independently of finalization. SQL schedules original-command replay; RabbitMQ transports commands and Redis records terminal ACK evidence. Neither owns business state or proves physical termination. |

Application PostgreSQL holds ML business state, including pinned references,
and stores ML Identity users, sessions and login limits in the `identity`
schema. Generic template deployments can retain optional MongoDB Identity.
Development verification also
uses SQLite. Raw snapshots, datasets, execution artifacts and local
bundle/cache data reside in the configured filesystem. Bundled Compose MLflow
has its own database and MinIO artifact storage. External MLflow storage
depends on the configured service.

Optional dynamic MLflow authentication is implemented in Infrastructure.
Supervisor and Control own process-local writer credentials for tracking and
recovery. Evaluation, contract publication and local Serving preparation
use independently scoped reader credentials. Local Serving loads the
verified bundle from the prepared cache. See the
[credential and transport contract](deployment/dynamic-mlflow-authentication.md#runtime-configuration-and-role-ownership).

## Dependency and trust boundaries

Domain owns immutable identities and policies. Application owns use cases
and consumer-side Protocols. Transport adapters bind authenticated inputs to
use cases. Infrastructure implements persistence, remote access and execution.
Bootstrap constructs the concrete role graph. Plugins implement trusted
computation selected through explicit registration. The
[static layer matrix](module-spec.md) governs imports. Runtime calls through
injected ports, network links between processes and data movement have their
own views in the [diagram index](#diagram-index).

Tenant, owner and permission checks govern admission and visibility.
The [provider deployment diagram](deployment/multi-source-provider-enrollment.md#prepare-kubernetes-production-manifests)
shows the role-specific file and credential mounts. Databricks, Oracle and S3
Catalog discovery have separate policies and
credentials from ingestion when both are configured. Oracle and S3 use
provider-specific read-only metadata paths. Source Manager resolves enrolled
exact templates through ingestion approval before SQL registration. Model qualification binds source/image identity, manifest,
evaluation and approval. A missing PID, elapsed lease or unreachable runtime
does not establish physical exit. Local process isolation and Pod restrictions
bound trusted workloads. Arbitrary user-supplied code execution is outside
the supported contract.

## Deployment placement

- Local development uses explicit CLI roles and local execution adapters.
- [Bundled Compose](../compose.ml.yaml) separates Management, Relay, Supervisor,
  Control and Gateway into services. Gateway shares Control's network
  namespace. Control launches loopback Serving children. Port 8001 exposes
  Gateway. Ingestion, Databricks, catalog and Dataset Build are opt-in.
- [External-service Compose](../compose.ml.external-mlflow.yaml) uses approved
  release images and role-specific configuration. It already includes an
  ingestion worker and an optional operator profile. See the
  [deployment guide](deployment/day1-deployment-runbook.md).
- The [Kubernetes reference profiles](deployment/kubernetes-architecture.md) place Control and
  Gateway in one Pod. The [Production profile](deployment/kubernetes-day1-deployment.md) gives them
  independent Deployments and uses Native Serving, Pod-aware Training and a separate Dataset Build
  Deployment. It ships the backend only. The Frontend runs locally and in Compose, with a Kubernetes
  integration still proposed. Site credentials, model quality and production readiness require
  independent qualification.

## Diagram index

Arrows describe the relationship named in each diagram. Source references
below identify the implementation seams for review.

| Diagram | Implementation |
| --- | --- |
| [01 System context](diagrams/ml-system-c4/01-c4-l1-system-context.svg) | [Management](../bootstrap/ml_api.py), [Gateway](../bootstrap/ml_gateway.py), [ingress](../bootstrap/ingestion_wiring.py), [catalog](../bootstrap/catalog_wiring.py) |
| [02 Runtime roles](diagrams/ml-system-c4/02-c4-l2-containers.svg) | [Role composition](../bootstrap/ml_wiring.py), [Compose](../compose.ml.yaml), [worker](../bootstrap/ml_worker.py), [Control](../bootstrap/ml_cli.py) |
| [03 Management components](diagrams/ml-system-c4/03-c4-l3-control-plane.svg) | [API](../bootstrap/ml_api.py), [ML services](../bootstrap/ml_wiring.py), [ingress services](../bootstrap/ingestion_wiring.py), [catalog](../bootstrap/catalog_wiring.py) |
| [04 Training components](diagrams/ml-system-c4/04-c4-l3-training-runtime.svg) | [Supervisor](../src/application/training/supervisor.py), [executor wiring](../bootstrap/ml_training_wiring.py), [runner](../bootstrap/ml_training_runner.py), [guardian](../bootstrap/ml_training_guardian.py) |
| [05 Serving components](diagrams/ml-system-c4/05-c4-l3-serving-runtime.svg) | [Serving factory](../bootstrap/ml_serving.py), [materialization](../src/infrastructure/serving/materializer.py), [prediction services](../src/application/prediction/service.py) |
| [06 Code ports](diagrams/ml-system-c4/06-c4-l4-code-ports.svg) | [Training ports](../src/application/training/ports.py), [Serving ports](../src/application/prediction/ports.py), [deployment ports](../src/application/deployments/ports.py) |
| [07 Training lifecycle](diagrams/ml-system-c4/07-c4-dynamic-training.svg) | [Training service](../src/application/training/service.py), [SQL](../src/infrastructure/persistence/ml_training.py), [supervisor](../src/application/training/supervisor.py), [ACK](../src/application/training/delivery.py) |
| [08 Model lifecycle](diagrams/ml-system-c4/08-c4-dynamic-model-lifecycle.svg) | [Registry](../src/application/model_registry/service.py), [deployments](../src/application/deployments/service.py), [contract publication](../bootstrap/prediction_contract_cli.py) |
| [09 Prediction sequence](diagrams/ml-system-c4/09-c4-dynamic-serving.svg) | [Gateway](../bootstrap/ml_gateway.py), [Serving](../bootstrap/ml_serving.py), [endpoint resolvers](../src/infrastructure/deployment/endpoints.py) |
| [10 Kubernetes deployment](diagrams/ml-system-c4/10-c4-deployment-production.svg) | [Base workloads](../deploy/k8s/base/workloads.yaml), [overlays](../deploy/k8s/overlays/), [optional Dataset Build](../deploy/k8s/dataset-build/) |
| [11 Data ownership and lineage](diagrams/ml-system-c4/11-c4-data-ownership-lineage.svg) | [SQL schema](../src/infrastructure/persistence/ml_database.py), [lineage](../src/infrastructure/persistence/dataset_lineage_schema.py), [migrations](../migrations/versions/) |
| [12 Durable job states](diagrams/ml-system-c4/12-sdd-durable-job-state.svg) | [Domain states](../src/domain/training/models.py), [transaction paths](../src/infrastructure/persistence/ml_training.py) |
| [13 Trust boundaries](diagrams/ml-system-c4/13-c4-trust-boundaries.svg) | [Identity SQL](../src/infrastructure/ml_identity_sql.py), [source approval](../src/infrastructure/ingestion/adapters/source_approval.py), [approved workloads](../src/domain/training/workloads.py), [Serving](../bootstrap/ml_serving.py) |
| [14 Compose deployment](diagrams/ml-system-c4/14-c4-deployment-local.svg) | [Bundled topology](../compose.ml.yaml), [optional ingestion](../compose.ml.ingestion.yaml), [optional build](../compose.ml.dataset-build.yaml), [external profile](../compose.ml.external-mlflow.yaml) |
| [15 Rollout, rollback and recovery](diagrams/ml-system-c4/15-c4-dynamic-rollback.svg) | [Controller](../src/application/deployments/service.py), [route transactions](../src/infrastructure/persistence/ml_deployments.py), [lifetime ownership](../src/infrastructure/deployment/local_serving.py) |
| [Backend substrate](diagrams/backend-platform.svg) | [Base factory](../server.py), [module definitions](../bootstrap/components.py), [worker entry](../worker.py), [substrate design](software-design.md) |
