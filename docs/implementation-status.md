# 實作與驗收狀態

Current code baseline: master after PR #29, 2026-11-30, source `86bda97`. This page is a capability index, not a release certificate. A later source or image must be independently verified. Implemented means code exists; engineering evidence applies only to the executed revision, profile and scope. External and production qualification remain separate.

## Implemented capabilities

| Capability | Current code/contract |
| --- | --- |
| Training | Durable admission, idempotency, SQL job/attempt/outbox, isolated CPU execution, checkpoint and bounded recovery; approved static workloads. [Architecture](architecture.md) |
| Data ingress | File and Databricks SQL Warehouse batch; governed connections, immutable sources and raw snapshots, opt-in metadata discovery. [Source management](runtime-source-management.md) |
| Dataset | Catalog/version discovery, verified immutable build receipts and lineage; explicit durable build submission and separate worker. No automatic ingestion trigger. [ADR-024](adr/024-dataset-discovery-lineage.md), [ADR-025](adr/025-self-service-and-dataset-build.md) |
| Training discovery | Approved recipe/resource metadata, scoped jobs, resolved spec and persisted metrics. [Operations](ml-runbook.md) |
| Registry and deployment | Exact-bundle evaluation, explicit approval, fixed version and generation, SQL route fencing; scoped governance discovery. [Architecture](architecture.md) |
| Prediction | Active route discovery, independently reviewed usage and immutable technical contract; explicit publication and legacy incomplete metadata. [Contract](prediction-contract.md) |
| Platform usability | Scoped capabilities, subject audit and local API documentation assets. [API standard](standards/api-design-standard.md) |
| Deployment | Local/Compose/VM roles; opt-in Kubernetes native serving and pod-aware training. [Deployment](deployment/kubernetes-architecture.md) |
| Reliability | Structured logging, safe local runtime recovery, bounded lazy MLflow dependency operations and durable finalization ledger. [ADR-026](adr/026-runtime-recovery.md) |

## Engineering verification and qualification

Earlier isolated CPU, Compose, PostgreSQL and Minikube engineering suites exercised the governed lifecycle and selected fault scenarios. Later work added focused discovery, builder, observability, serving recovery and MLflow recovery regressions. These results are revision-specific; consult the actual [workflow runs](../.github/workflows/) and current executable tests, not a prior pass count. Do not infer that all latest profiles or live external services passed.

## 尚未完成或需獨立核准

- Approved real data, representative quality policy and model parity; enterprise Databricks/MLflow credentials, authorization, TLS, artifact access and actual target infrastructure.
- Automatic ingestion-to-build triggering, remote executor and streaming integrations are not delivered by explicit build submission or batch ingestion.
- Workload-specific calibration/temporal/reporting extensions are deferred; see [validation boundaries](workload-validation.md).
- Production Operations: multi-node/partition and storage qualification, backup/restore, RPO/RTO, capacity, SLOs, alerts and authorized sign-off. GPU/DDP/HPO are not part of current CPU qualification. No production approval is implied.

## 驗證入口

Use the pinned Python/CPU runtime and disposable fixtures. The [ML workflow](../.github/workflows/ml-ci.yml) and [Kubernetes workflows](../.github/workflows/) define actual gates and required dependencies.

```sh
python scripts/check_boundaries.py
python scripts/check_ingestion.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_training_runtime.py
python scripts/check_k8s_acceptance.py
python scripts/verify_ml_acceptance.py --output-dir var/acceptance/local
```

See [Compose regression](ml-runbook.md#完整-compose-回歸), [Kubernetes acceptance](deployment/kubernetes-acceptance.md), and [dependency recovery](dependency-recovery.md). Missing required runtime fixtures are blocked or failed, never passed. Do not use production resources for synthetic qualification.
