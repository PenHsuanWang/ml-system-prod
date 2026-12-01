# PyTorch ML System low-level design

Use the [architecture entry point](architecture.md) to locate the role wiring.
The contracts below identify the source to inspect when making behavior changes.
HTTP schemas and operation permissions are documented in the running factories'
OpenAPI surfaces and the [operator guide](ml-runbook.md).

## Source, ingestion and dataset contracts

[`SourceManagementService`](../src/application/ingestion/source_management.py)
registers and controls immutable versioned sources through the SQL catalog.
[`IngestionService`](../src/application/ingestion/service.py) resolves pinned
source/version and governed extraction limits. The
[`ApprovedSourceAdapterRegistry`](../src/application/ingestion/registry.py)
selects a trusted adapter implementing
[`BatchSourceAdapter`](../src/application/ingestion/ports.py). The
[`IngestionSupervisor`](../src/application/ingestion/supervisor.py) fences worker
publication by live claim, verifies staged output and publishes an immutable raw
snapshot. Configuration contracts for File Batch, Databricks and discovery live
in [source management](runtime-source-management.md) and
[ingress implementation](data-ingress-implementation.md).

[`DatasetBuildService` and `DatasetBuildWorker`](../src/application/datasets/build_jobs.py)
separate HTTP admission from compute. SQL stores the request, lease and result.
Worker execution rechecks the original actor and referenced input snapshots.
The [native transformer](../src/plugins/features/ebm_canonical_transform_v1.py)
runs only for builder 2.0.0 after verified reads. It sends derived canonical
records to the same feature and split code as 1.0.0. Its v2 receipt preserves the
original source references and separately binds derived content and counts.
The builder publishes immutable files with a receipt. The [SQL catalog](../src/infrastructure/persistence/ml_datasets.py)
verifies registration and binds dataset version, lineage and successful job
publication through the live lease. Removed permissions, lease loss and deadlines
cannot authorize publication. [DatasetService](../src/application/datasets/service.py)
applies bounded discovery and input-visibility checks. Legacy incomplete and
restricted lineage are distinct. See [ADR-024](adr/024-dataset-discovery-lineage.md)
and [ADR-025](adr/025-self-service-and-dataset-build.md).

## Training admission and idempotency

[`TrainingService.submit`](../src/application/training/service.py) checks
`ml:train` and looks up the scoped idempotency key using the request fingerprint
before resolving mutable admission inputs again. The fingerprint covers the
canonical request, independently from the digest of the resolved training spec.
The resolved spec fixes the approved recipe, dataset version and content digest,
model/configuration, resource and quality contracts, and qualified code/image.

[`SQLTrainingRepository.submit`](../src/infrastructure/persistence/ml_training.py)
serializes admission and writes the job, initial attempt, idempotency key and
outbox in one transaction. The key is scoped by tenant, actor, operation and
retention; matching replay returns the original job and altered input conflicts.
The explicit retry request is a new admission linked to a previous job.
Outbox publication and command settlement do not rewrite the original intent.

## Training execution and state

[`OutboxRelay`](../src/application/training/outbox.py) leases initial publications and due replay obligations;
[`RabbitMQCommandPublisher`](../src/infrastructure/messaging/ml_rabbitmq.py)
publishes a stable command with mandatory routing and publisher confirms.
Publication success can advance ACCEPTED to QUEUED. A valid delivery can also
claim an accepted job directly. The Supervisor binds the original command to
the current job, attempt and spec digest, then obtains a SQL owner token.

The [`TrainingExecutor` port](../src/application/training/ports.py) provides
`prepare`, `launch`, `inspect`, `stop` and `result`. The
[`TrainingSupervisor`](../src/application/training/supervisor.py) persists the
execution reference before dispatch. The selected
[`LocalProcessExecutor`](../src/infrastructure/execution/local_process.py) or
[`PodProcessExecutor`](../src/infrastructure/execution/pod_process.py) supplies
process or guardian evidence. The [runner](../bootstrap/ml_training_runner.py)
dispatches the exact approved workload. Only Control takes stale ownership for
both backends; it observes existing execution and reuses completed output.
The launch intent and reference commit before fenced spawn. Local SQL admission
serializes the physical slot; Pod retains its guardian slot. Confirmed physical
stop is persisted before result retrieval/finalization, permitting another fit
only when capacity is safe. Unknown termination retains capacity. Stop evidence
and current ownership fence terminal updates.

The [Domain transition map](../src/domain/training/models.py) is the complete
policy map. It is distinct from the concrete database paths, which operate
under transaction and ownership checks.

| From | Permitted targets in `JOB_TRANSITIONS` |
| --- | --- |
| ACCEPTED | QUEUED, RUNNING, FAILED, CANCEL_REQUESTED |
| QUEUED | RUNNING, FAILED, CANCEL_REQUESTED |
| RUNNING | SUCCEEDED, FAILED, RETRY_WAIT, CANCEL_REQUESTED, NEEDS_RECONCILIATION |
| RETRY_WAIT | QUEUED, RUNNING, FAILED, CANCEL_REQUESTED |
| CANCEL_REQUESTED | CANCELLED, NEEDS_RECONCILIATION |
| NEEDS_RECONCILIATION | RUNNING, CANCEL_REQUESTED, RETRY_WAIT, SUCCEEDED, FAILED, CANCELLED |
| SUCCEEDED, FAILED, CANCELLED | Terminal, no outgoing map entries |

The SQL cancel path atomically cancels an unstarted PENDING attempt and its job.
Started work records cancellation intent and resolves physical stop before
terminal cancellation. Queue deadline expiry can fail unstarted work without
broker delivery. A stale owner cannot finalize. At five recovery acquisitions the existing escalation reason is recorded;
re-observation remains eligible under capped exponential pacing (up to 300 s).
Missing or corrupt identity is not physical stop proof; only a fenced,
conclusively never-launched attempt can close without stop evidence. RETRY_WAIT in the policy map does not imply
a general automatic re-fit scheduler. Attempt state, job state and phases such
as FIT, REGISTER and EVALUATE are separate fields.

## Bundle, evaluation, tracking and delivery settlement

The Supervisor checkpoints completed fit output before remote registration work.
The registration path saves an immutable model binding after origin and manifest
verification. The [workload evaluators](../src/infrastructure/serving/evaluation.py)
materialize and verify that bound bundle and evaluate the approved data.
[`SQLRegistryRepository`](../src/infrastructure/persistence/ml_registry.py)
binds approvals to matching evaluation and bundle evidence. SQL job success
does not imply a passing evaluation or an approval.

With MLflow enabled, [`TrackingJournal` and `SQLTrackingSync`](../src/infrastructure/persistence/tracking_operations.py)
record scoped run/version mutations and recoverable FINISH. The Supervisor
uses [`MLflowFinalization`](../src/infrastructure/mlflow/finalization.py), and
the bounded [transport](../src/infrastructure/mlflow/transport.py) preserves
ambiguity when a remote action may have been sent. The
[post-fit experiment projection](../src/application/training/experiment.py)
uses the resolved spec and immutable output to derive authorized parameters
and complete metric history. The verified run retains the original mutation
identity when the tracker reconciles new metadata and history before upload.
SQL success and its pending
FINISH obligation commit together. Control's independent Tracking lane later verifies and synchronizes
the remote run, separately from Training, Deployment and queue deadlines. The [recovery guide](dependency-recovery.md) covers
authorization and historical qualification. The local tracker uses local
artifact storage and does not use this remote ledger.

[`acknowledge_terminal`](../src/application/training/delivery.py) validates
the exact command against SQL and requires a terminal state. Redis persists
the matching technical snapshot before Taskiq issues the manual RabbitMQ
ACK, then records SQL delivery settlement. The [Worker](../bootstrap/ml_worker.py)
commits paced SQL deferral for unresolved deliveries before negative disposition;
relay replays the same command, and uncertain channel outcomes drain the consumer.
A Redis snapshot alone cannot prove broker acknowledgement. See the
[delivery runbook](ml-runbook.md#broker-and-tracking-failures) for historical recovery.

## Deployment and prediction

[`DeploymentService` and `DeploymentController`](../src/application/deployments/service.py)
separate authorized desired-state creation from physical orchestration.
[`SQLDeploymentRepository`](../src/infrastructure/persistence/ml_deployments.py)
reserves capacity and enforces model qualification, expected route revision
and generation. Control prepares a candidate, verifies readiness, then
activates and retires superseded resources through SQL fences. Rollback creates
a new generation using compatible prior approval. Recovery of an authorized
ACTIVE instance preserves the existing generation and route. Unconfirmed stop
retains reservations. See [Serving recovery](serving-runtime-recovery.md).

[`bootstrap.ml_serving:create_app`](../bootstrap/ml_serving.py) verifies the
immutable DeploymentSpec, code/image qualification and
[`BundleMaterializer`](../src/infrastructure/serving/materializer.py) output.
The service receives a bounded executor implementing the matching prediction
port. An approved runtime verifies and loads the model at startup.
[`bootstrap.ml_gateway:create_app`](../bootstrap/ml_gateway.py) authenticates
and checks `ml:predict`, reads the tenant route and fixed deployment, and uses
a controller-owned resolver. It checks readiness and identity, forwards the
authorized request, validates the successful response/provenance, then
re-reads SQL and rechecks the local instance when applicable. Invalid or
changed routes fail closed. Optional [prediction contract publication](prediction-contract.md)
is independent of deployment activation and inference.

## Persistence reference

Use the [ML SQL schema](../src/infrastructure/persistence/ml_database.py),
[ingestion persistence](../src/infrastructure/ingestion/),
[dataset lineage schema](../src/infrastructure/persistence/dataset_lineage_schema.py)
and [Alembic migrations](../migrations/versions/) for physical constraints.
The [lineage diagram](diagrams/ml-system-c4/11-c4-data-ownership-lineage.svg)
shows logical references, including relationships verified by application
identity and digests rather than a foreign key.
