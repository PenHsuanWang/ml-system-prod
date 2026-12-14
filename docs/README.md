# ML System documentation

Start with the [engineering guidance](../AGENTS.md), [architecture](architecture.md) and [implementation status](implementation-status.md). The code and executable tests describe actual behavior; accepted decisions constrain changes. HLD, LLD and diagrams describe the current implementation. Resolve conflicts against source and executable tests.

## 日常入口

| Purpose | Authoritative guide |
| --- | --- |
| Platform design | [Architecture](architecture.md), [HLD](pytorch-ml-system-hld.md), [LLD](pytorch-ml-system-lld.md), [ADRs](adr/README.md) |
| Current capabilities and limitations | [Implementation status](implementation-status.md) |
| API and discovery | [API standard](standards/api-design-standard.md), [frontend integration](frontend-integration.md), [frontend foundation contract](frontend/integration-contract.md), [frontend shell architecture](frontend/architecture.md), [frontend resource workflow foundation](frontend/resource-workflow-foundation.md), [model service portal](frontend/model-service-portal.md), [data discovery and ingestion](frontend/data-discovery-ingestion.md), [prediction contract](prediction-contract.md), [runtime operations](ml-runbook.md) |
- [Dataset Workspace](frontend/dataset-workspace.md) covers immutable dataset discovery, authorization, and lineage handoff. [Dataset Workspace experience](frontend/dataset-workspace-experience.md) covers the builder cards and build wizard.
- [Governed Training & Experiment Experience](frontend/training-experiment-experience.md) walks through exact inputs, configuration, review, recovery and Registry handoff. [Training & Experiment Studio](frontend/training-experiment-studio.md) documents the routes, contracts and runtime fixture.
- [Governed Model Delivery Experience](frontend/model-delivery-experience.md) guides reviewers, operators and consumers through approval, rollout and prediction.
- [Integrated UX qualification](frontend/integrated-ux-qualification.md) defines candidate enrollment, browser checks and disposable C1/C2/C3 execution.
- [Model Registry & Governance](frontend/model-registry-governance.md) covers immutable model binding discovery, published inference contracts, authorization-sensitive lineage, persisted evaluations, explicit environment-specific approval, non-idempotent recovery, and Deployment Workspace handoff.
- [Deployment & Requalification](frontend/deployment-requalification.md) covers fixed generations, reviewed rollout and rollback, SQL and Gateway route verification, and Prediction Portal handoff.
- [Integrated Browser Lifecycle Acceptance](frontend/full-browser-lifecycle-acceptance.md) covers C3 disposable Compose setup, one browser-generated EBM resource chain, replacement and rollback, and sanitized evidence.
- [Hybrid Enterprise Compose Quick Start](deployment/hybrid-enterprise-compose-quickstart.md) for a fresh single-host installation with local application services and approved external Databricks and MLflow.
- [Enterprise release qualification](deployment/enterprise-release-qualification.md) covers C4 operator setup, supported topology, site enrollment, external dependencies and release evidence.
- [Isolated Oracle SQL batch source adapter](oracle-ingestion-adapter.md) covers the governed query and test-only enrollment.
- [Isolated S3-compatible batch source adapter](s3-ingestion-adapter.md) covers approved object versions, credentials and test-only enrollment.
| Data ingress and source governance | [Ingress](data-ingress-implementation.md), [Databricks](databricks-ingestion-runbook.md), [source management](runtime-source-management.md), [multi-source Catalog Discovery](multi-source-catalog-discovery.md) |
| Workload extension | [Extension contract](workload-extension-contract.md), [validation boundaries](workload-validation.md) |
| Runtime and configuration | [Compatibility](ml-runtime-compatibility.md), [configuration](configuration-reference.md) |

## 部署、回歸與維運

- [Multi-source provider enrollment](deployment/multi-source-provider-enrollment.md) covers initializer imports, role isolation, Kubernetes egress, rotation and separate live qualification.
- [Multi-source integrated qualification](deployment/multi-source-integrated-qualification.md) covers `Q0`–`Q6` evidence mapping, provider Compose/Kubernetes runtime qualification, cross-provider EBM Data-to-ML lifecycle, and live external provider handoff.
- [Independent data exploration qualification](deployment/independent-data-exploration-qualification.md) covers Catalog-only access, provider enablement and separate runtime evidence.
- [Dynamic MLflow credential provider](deployment/dynamic-mlflow-authentication.md) covers the standalone acquisition contract and runtime integration handoff.
- [Compose configuration and mounts](deployment/compose-configuration-mounts.md) covers configuration directories, shared runtime, migration and policy reload.
- [Enterprise build portability](deployment/enterprise-build-portability.md) covers default and restricted-network builds, approved mirrors and prebuilt releases.

- [Day-1](deployment/day1-deployment-runbook.md), [interactive setup](deployment/interactive-setup.md), [runtime operations](ml-runbook.md), [observability](runtime-observability.md).
- [PostgreSQL Identity cutover](deployment/postgresql-identity-cutover.md) for runtime credentials, upgrades and account migration.
- [PostgreSQL Identity persistence foundation](deployment/postgresql-identity-foundation.md) for the additive schema, database grants and verification.
- [Local serving recovery](serving-runtime-recovery.md), [dependency recovery](dependency-recovery.md).
- [Kubernetes architecture](deployment/kubernetes-architecture.md), [deployment profiles](../deploy/k8s/README.md), [foundation](deployment/kubernetes-staging-runbook.md), [storage](deployment/kubernetes-storage-contracts.md), [serving](deployment/kubernetes-serving-runtime.md), [training](deployment/kubernetes-training-runtime.md), [acceptance](deployment/kubernetes-acceptance.md).
- [Independent Kubernetes Production foundation](deployment/kubernetes-production-foundation.md) for site preparation, storage and dependency enrollment.
- [Kubernetes Production Day-1 deployment](deployment/kubernetes-day1-deployment.md) for prerequisites, private inputs, staged deployment and IT/DevOps handover.
- [Governed Kubernetes enterprise site quick start](deployment/kubernetes-enterprise-site-quickstart.md) for Databricks, Catalog, EBM policy and the staged frontend release.
- [Integration Robustness Qualification & Quick Start](deployment/integration-robustness-qualification.md) for integrated Reference/Hybrid initialization, upgrade, IRH regression gates, C1/C2/C3 sequence, troubleshooting and MQR handoff.
- [Release 1 final qualification playbook](deployment/release-1-final-qualification-playbook.md) for staging execution, scoped recovery and the release decision.
- [Integrated Production qualification](deployment/kubernetes-production-acceptance.md) for enrolled, read-only release observation and reviewed live evidence.
- [Backend verification](docker-validation.md), [EBM public HTTP acceptance](ebm-public-api-acceptance.md). Engineering verification is not production qualification.

## 設計與開發參考

- [Engineering constitution](../specs/constitution.md), [software design](software-design.md), [module boundaries](module-spec.md), [developer guide](developer-guide.md), [PR template](../.github/pull_request_template.md), [interface contracts](microservice-contracts.md), [glossary](glossary.md).
- [C4 diagrams](diagrams/ml-system-c4/): the architecture index links each diagram to source.
- [Documentation standard](standards/documentation-standard.md). Synchronize affected documents and diagrams in the same PR as behavior changes.

## 維護檢查

```sh
python scripts/check_docs.py
python scripts/update_manifest.py
python scripts/update_manifest.py --check
```

Stage additions/deletions before updating the tracked manifest. Run applicable executable tests and current workflow gates; do not infer acceptance from historical reports. Keep transient evidence in approved storage.
