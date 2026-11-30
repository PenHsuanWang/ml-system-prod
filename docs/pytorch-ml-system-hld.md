# PyTorch ML System high-level design

[Architecture](architecture.md) establishes runtime roles and physical placement.
This document explains the platform decisions. The [LLD](pytorch-ml-system-lld.md)
identifies the corresponding executable contracts.

## Platform boundary

Management handles authenticated lifecycle requests and reads. Gateway exposes
endpoint discovery and fixed-version prediction. Explicit background roles
handle ingestion, dataset build, training, deployment and recovery. Compute and deployment-time credentials follow role responsibilities. Network and filesystem enforcement depend on the deployment profile.
The reusable Python backend supplies identity, lifecycle, configuration and
technical adapters. ML uses explicit wiring and registered workloads so its
business contracts do not leak into the generic substrate.

## Integration and consistency

An approved source version fixes how bytes are acquired. An immutable raw
snapshot is the input to a separately submitted build or an authorized
operator build. A dataset version and its verified receipt pin the data used
during training. This separation keeps data acquisition reusable and gives each
stage an independently verifiable output. A caller can use scoped discovery to
navigate approved metadata. Legacy dataset lineage can be incomplete. See
[ADR-022–025](adr/README.md) for source, discovery and build decisions.

Application SQL remains authoritative across processes. Training admission
atomically writes the request identity, job, initial attempt and outbox
intent. Relay publishes at least once. An owner token, execution reference
and SQL fences govern the attempt. Positive ACK follows durable terminal SQL
evidence and a Redis snapshot. The broker carries commands, and MLflow
provides optional tracking, artifact and registry integration. Application
SQL owns bindings, evaluations, approvals and routes even when MLflow is
enabled.

## Qualification and recovery

Training executes a known workload in an isolated CPU process. Obtaining a
bundle, evaluating that exact immutable bundle, approving it and making a
deployment ACTIVE are separate operations. A deployment pins the approved
model and its manifests. Serving verifies its running identity and performs
bounded prediction. Gateway observes readiness and checks response provenance
and the active route before returning a response. An authorized operator can separately publish SQL metadata keyed to a model binding. Endpoint discovery projects that metadata for the routed model.

A stale training attempt may reconcile the existing fit and output.
Unconfirmed process exit retains the relevant safety fence. MLflow journals
uncertain mutations and stores the run-termination obligation atomically with
SQL success. A rollout or rollback creates a generation and activates through
SQL after verification. Recovery of an ACTIVE local runtime preserves the
same route and generation with physical ownership proof. These choices and
remaining failure boundaries are recorded in [ADR-026](adr/026-runtime-recovery.md),
[dependency recovery](dependency-recovery.md) and
[Serving recovery](serving-runtime-recovery.md).

## Deployment and limitations

Local/VM and Compose use the local process adapters. Kubernetes overlays add
native Serving and Pod-aware Training while keeping the same governance and
authoritative SQL model. Runtime dependencies, role-scoped secrets, storage
types and optional roles are defined in the [deployment guide](deployment/day1-deployment-runbook.md)
and [Kubernetes architecture](deployment/kubernetes-architecture.md).

The supported scope is approved CPU workloads and explicit acquisition, build,
training and deployment operations. Generic remote execution, arbitrary models
or user code, streaming and automatic ingestion-to-build triggers are outside
this scope. Production readiness depends on qualification of the actual site,
dependencies, credentials, storage, model quality and recovery scenarios. See
the [capability index](implementation-status.md).
