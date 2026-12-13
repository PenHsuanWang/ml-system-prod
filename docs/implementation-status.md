# Current capabilities and verification

| Capability | Current contract |
| --- | --- |
| Identity and discovery | Session-backed identity, tenant and owner-scoped access, permission checks and scoped self-service discovery. [API standard](standards/api-design-standard.md) |
| Sources and acquisition | Immutable source versions, File Batch and Databricks SQL Warehouse, operator-enrolled Oracle and S3 exact-template approval, governed Databricks, Oracle and S3 metadata discovery, template selection and Source Manager, durable ingestion and immutable raw snapshots. [Source management](runtime-source-management.md) |
| Datasets | Version discovery, verified build receipts and lineage; explicit durable build and separate worker or authorized operator CLI. [Ingress and builds](data-ingress-implementation.md) |
| Training | Scoped idempotency, pinned specs, SQL jobs/attempts/outbox, isolated approved CPU workloads, durable delivery deferral and paced execution reconciliation. [Training contracts](pytorch-ml-system-lld.md#training-admission-and-idempotency) |
| Experiment tracking | Deterministic MLflow run names for new runs, resolved parameters, scoped dataset lineage and bounded reconciliation of complete fit history. [Post-fit contract](dependency-recovery.md#post-fit-experiment-tracking) |
| Model governance | Fixed model version, exact-bundle evaluation, explicit approval and fixed-generation rollout, rollback or ACTIVE runtime repair. [Architecture](architecture.md) |
| Prediction | Authorized endpoint discovery and forwarding, bounded inference, response provenance and final SQL route check. [Prediction contract](prediction-contract.md) |
| Dependency recovery | Journaled MLflow mutations and durable FINISH intent, safe local Serving replacement, structured correlation. [Dependency recovery](dependency-recovery.md), [Serving recovery](serving-runtime-recovery.md) |
| Deployment | Local/VM subprocesses, bundled and external-service Compose, Kubernetes overlays for native Serving and Pod-aware Training, and a site-configured Production profile with separate Control and Gateway Deployments. [Runtime placement](architecture.md#deployment-placement) · [Production qualification boundary](deployment/kubernetes-production-foundation.md) |

## Limits and qualification

- Acquisition and dataset builds are explicit. Streaming and ingestion-triggered dataset builds are unsupported.
- Approved workloads use trusted CPU code. Arbitrary submitted code, GPU execution, distributed training, autoscaling and general remote execution are unsupported.
- Recovery depends on durable ownership and physical or remote evidence. Stale-training acquisition escalation retains paced recovery eligibility; ambiguous physical identity continues to reserve capacity and can require operator review. Ambiguous MLflow or Serving ownership stays blocked.
- Site-specific quality, storage semantics, availability, capacity, backup/restore, identity, TLS and external integrations require qualification for the actual source, image and deployment. Synthetic engineering runs establish only the scenario executed.

## 驗證入口

See the [ML workflow](../.github/workflows/ml-ci.yml) and [Kubernetes workflows](../.github/workflows/).
Run in disposable environments with dependencies configured for the gate.

```sh
python scripts/check_boundaries.py
python scripts/check_docs.py
python -m pytest tests/ml tests/test_boundaries.py -q
python scripts/check_ingestion.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_training_runtime.py
python scripts/check_k8s_acceptance.py
python scripts/verify_ml_acceptance.py --output-dir var/acceptance/local
```

Follow the [Compose regression](ml-runbook.md#完整-compose-回歸) and
[Kubernetes acceptance](deployment/kubernetes-acceptance.md) runbooks for their
respective dependencies and entry points.


Production preparation supports role-scoped networking, a separately enrolled
Native Serving admission contract, release-specific migrations, and optional
two-replica Management and Gateway deployments. See
[Production Operations](deployment/kubernetes-production-operations.md) for
target admission, CNI, credential, rollout and placement qualification.
Use [Production Acceptance](deployment/kubernetes-production-acceptance.md) for the enrolled
release observer and integrated qualification procedures.
Use [Kubernetes Day-1](deployment/kubernetes-day1-deployment.md) for the operator sequence,
capacity worksheet and current source/EBM policy enrollment limits. The Frontend integration is
available locally and in Compose. The Kubernetes profile provides Management, Gateway and Native
Serving backend boundaries. [Frontend integration contract](frontend/integration-contract.md)
