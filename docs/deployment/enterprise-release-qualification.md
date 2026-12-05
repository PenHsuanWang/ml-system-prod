# Release 1 enterprise qualification

Start from a clean checkout at the candidate revision. Retain the exact source SHA, approved runtime and frontend image manifest digests, OpenAPI bundle, site approval and private reports. Track L1 engineering and reference runtime checks, L2 production-shaped Kubernetes and L3 target-site checks independently. The release owner decides whether to promote.

## Clean checkout and profile selection

```sh
git fetch origin --prune
git status --short
git rev-parse HEAD
python -m pip install -e .
ml-system init --help
```

Run the initializer in an interactive terminal as the runtime user. Review the generated file list and use its preserve, backup or cancel choices for existing settings. Keep credentials, approved inputs and evidence apart from shared writable runtime data. [Initializer defaults, fields and file permissions](interactive-setup.md)

| Profile | Setup and authority | Boundary |
| --- | --- | --- |
| Local reference | `ml-system init --profile compose` for base Compose, File Batch, Databricks OAuth or token. Compose owns its bundled database, broker, cache, identity store, storage and MLflow. | Dataset Build and Web use their documented overlays. C1, C2 and C3 each own a separate disposable project. |
| External Compose | `ml-system init --profile external` prepares `.env.ml.production` and private role files for standalone `compose.ml.external-mlflow.yaml`. Owners supply PostgreSQL, MongoDB, Redis, RabbitMQ, Databricks, MLflow and storage. | A team-managed RabbitMQ running outside this app project can be enrolled through the private broker contract. The external file starts no bundled dependencies and declares neither a Web nor a Dataset Build worker. A combined enterprise browser/build topology requires a reviewed deployment plan. |
| Enterprise Kubernetes | Production Preparation validates the release, role files, resources, retained RWX claim, network policy and immutable images for the enrolled site. | The stock plan lacks validated source and EBM quality-policy enrollment. The frontend image, Service and site routing need a separate approved plan. |

For the hybrid topology, use standalone external Compose with the site-managed broker as a dependency. The base development Compose file pins bundled tracking and local infrastructure settings. The development frontend and dataset overlays have different role, mount and service assumptions. Follow the Day-1 procedure to render privately, inspect the actual pinned image, preflight, run the migration once and start the expected roles. [External Compose Day-1 deployment](day1-deployment-runbook.md)

## Required operator and owner inputs

| Owner | Inputs and verification |
| --- | --- |
| Databricks data and catalog | Approved warehouse host and HTTP path, worker-only OAuth secret file or approved token reference, fixed SQL template/version, pinned source revision, bounded extraction parameters and reviewed discovery policy. Verify allowed and forbidden metadata discovery separately from pinned SourceDefinition registration. |
| MLflow and trust | Approved HTTPS tracking endpoint, certificate-only CA, distinct writer and serving reader credentials, approved experiment/model namespace and artifact proxy. Exercise write and read, denied reader writes, and digest validation with the existing `bootstrap.deployment_cli qualify-mlflow` workflow. |
| RabbitMQ | Role-scoped `ML_RABBITMQ_URL`, approved authority and vhost, scoped relay and supervisor identities, queue and TLS policy, broker ACK and application timeout budgets. Qualify publish confirmation, delivery, manual acknowledgement, redelivery and outbox recovery. |
| SQL and Identity | Role-specific `ML_DATABASE_URL` and a separate migration principal. Private `APP_MONGO_URI`, `APP_MONGO_DATABASE` and required `APP_JWT_SECRET` under the approved Identity authority. Record actual schema and privilege boundaries. |
| Cache and storage | Private `ML_REDIS_URL`, scoped cache ownership, approved retained PVC/CSI or shared runtime filesystem, correct root and role mount permissions, storage class, capacity and retention. Verify actual cross-node publication and remount behavior where applicable. |
| Application and model | Approved environment, source revision, manifest digests, recipe/resource profile, build and training deadlines, approved EBM policy, and stable artifact transport. Record the exact policy decision before approval. |
| Frontend and ingress | Immutable Web image, approved Management and Gateway OpenAPI bundle, separate service routing under the same origin, site TLS and request limits. Verify both prefixes, protected routes and an API 404 distinct from SPA fallback. |

[Configuration reference](../configuration-reference.md) · [Databricks enrollment](../databricks-ingestion-runbook.md) · [MLflow dependency qualification](day1-deployment-runbook.md#5-驗證外部-mlflow-的實際權限與-artifacts)

## L1 engineering and reference acceptance

Execute these offline checks on the host. Build runtime and tools from the reviewed image definitions using `ML_RELEASE_CODE_REVISION`. Build the frontend with the locked dependencies and approved contract-export process. Record the bundle provenance and both SHA-256 digests. Record a registry manifest digest separately from a Docker image config ID. [Frontend build and contract verification](../frontend/integration-contract.md)

```sh
python -m scripts.verify_init_compose
python -m scripts.check_k8s
python -m scripts.check_k8s_acceptance
python scripts/check_boundaries.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
```

Verify available Docker storage, memory and CPU, writable private runtime paths, Chromium and free loopback ports before starting. Run one stack at a time, with new report paths.

```sh
umask 077
PRIVATE_EVIDENCE="$(mktemp -d /tmp/ml-release-acceptance.XXXXXXXX)"
python scripts/run_frontend_compose_e2e.py --port 18080 --report-json "$PRIVATE_EVIDENCE/c1.json"
python -m scripts.run_ebm_public_api_e2e --check-config --report "$PRIVATE_EVIDENCE/c2-config.json"
python -m scripts.run_ebm_public_api_e2e --report "$PRIVATE_EVIDENCE/c2.json" \
  --management-port 18010 --gateway-port 18011 --mlflow-port 18012
python -m scripts.run_ebm_full_browser_e2e --check-config --report "$PRIVATE_EVIDENCE/c3-config.json"
python -m scripts.run_ebm_full_browser_e2e --report "$PRIVATE_EVIDENCE/c3.json" \
  --port 18080 --mlflow-port 18012
```

Retain each exit status and report. C1 verifies browser foundation, C2 uses the public HTTP lifecycle, and C3 performs one browser-driven File Batch lifecycle with independent readbacks. Run C3 again using a fresh project and report to demonstrate repeatability. The repository Minikube governed lifecycle applies to L1 reference Kubernetes. [C1](../frontend/browser-integration-spike.md) · [C2](../ebm-public-api-acceptance.md) · [C3](../frontend/full-browser-lifecycle-acceptance.md) · [Reference Kubernetes](kubernetes-acceptance.md)

The C4b follow-up corrects a one-time MLflow terminal read in the reference Kubernetes fixture.
The historical combined mismatch receipt did not distinguish pending remote terminal
synchronization from a wrong registered-version origin. Use the bounded read-only terminal
check and its separate codes when rerunning the gate. [MLflow terminal synchronization](kubernetes-acceptance.md#mlflow-terminal-synchronization)


## Enroll and qualify L2 or L3

Before connecting to an enrolled site, get approval for the exact Kubernetes context, cluster and disposable namespace UIDs, dedicated claim UID, release, images, principals, dependency scope, test duration and cleanup or retention plan. Record verified observed identities in the private site record. Only the authorized administrator labels the dedicated namespace `ml-system/production-qualification=disposable`. Keep `qualification.json`, the site files and prepared outputs under the documented private `var/` paths.

```sh
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$OFFLINE_PLAN"
python -m scripts.k8s_production --input "$SITE_INPUT" --output "$PREPARED_PLAN" \
  --live-context "$APPROVED_CONTEXT"
python -m scripts.verify_k8s_production_acceptance fingerprint \
  --input "$SITE_INPUT" --plan "$PREPARED_PLAN"
```

Follow the site runbook in order. Verify pinned images, dependencies and enrollment. Reserve capacity and back up or drain where required. Server-dry-run the reviewed objects, apply common resources and create the release-specific migration Job within the approved site scope. Bind its actual UID and Pod image to the independently observed Alembic schema before rolling out workloads. Have the authorized administrator apply admission policy. Verify effective CNI, Pod Security, RBAC and role mounts with the actual target. Establish frontend ingress and independently verify both API authorities. [Site runbook and commands](kubernetes-day1-deployment.md#prepare-and-deploy-the-reviewed-release) · [Migration verification](kubernetes-production-operations.md#execute-and-verify-the-migration)

```sh
python -m scripts.verify_k8s_production_acceptance observe \
  --input "$SITE_INPUT" --plan "$PREPARED_PLAN" --context "$APPROVED_CONTEXT" \
  --output "$NEW_EVIDENCE_DIR" --job-uid "$MIGRATION_JOB_UID" \
  --observed-schema "$OBSERVED_APP_SCHEMA"
```

Observation binds the enrolled identities to the installed release. Exercise D-AC storage, connectivity, lifecycle and operational checks separately. Qualify the actual RWX storage on distinct approved nodes, atomic and concurrent publication, failure recovery, read-only enforcement and persisted digest verification. Use the existing storage tools where the enrolled scope matches their contract. [Production Acceptance and D-AC coverage](kubernetes-production-acceptance.md) · [Storage contracts](kubernetes-storage-contracts.md)

The Production Preparation template enforces `ML_DATABRICKS_ENABLED=false`, an empty `ML_INGESTION_FILE_ROOTS_JSON` and omission of `ML_EBM_QUALITY_POLICY_JSON`. Source egress authorization alone cannot configure an adapter. The validated plan needs a separately reviewed enrollment extension for source policy, worker-only credentials and mounts, approved workload policy and their fingerprints. Keep these fail-closed defaults until the validated enrollment contract exists. [Existing source and workload enrollment limits](kubernetes-day1-deployment.md#source-and-workload-enrollment-limits)

## Demonstrate the enterprise lifecycle

1. **Data Scientist.** Sign in through the enrolled Web origin. Confirm scoped discovery and use the existing operator procedure to register approved pinned sources. Submit ingestion, verify both published manifests and use those exact snapshots in one approved Dataset Build. Read its receipt and immutable dataset version/digest. Submit training with the approved recipe/profile and read admitted spec, attempts and metrics.
2. **Model Reviewer.** Match binding, external MLflow run/version, bundle, dataset lineage and recorded evaluation. Approve only a passing decision for the actual deployment environment. Have the authorized operator publish the technical contract on that binding, then confirm the digest.
3. **Deployment Operator.** Use the exact governance handoff, confirm rollout, read the admitted generation and independently verify active SQL assignment. Qualify replacement and rollback with distinct approved versions and actual retired resource release.
4. **Inference Consumer.** Discover the endpoint through the independent Gateway with prediction-only access. Inspect the contract and use its approved synthetic spectrogram example in the Playground. Match request, model, generation and manifest provenance after each rollout. Verify an independent API consumer through the same Gateway with a scoped identity.

Use the C3 browser assertions as reference for the enrolled site. Preserve separate backend and browser reports and keep the same immutable source-to-prediction chain. An unsuccessful workload or policy decision stops the dependent stage. [Data Science workflow](../frontend/data-discovery-ingestion.md) · [Prediction Portal](../frontend/model-service-portal.md)

## Measure, recover and decide

Before a fault exercise, capture a healthy baseline, the exact resource, explicit approval, bounded duration and undo action. Exercise one fault at a time. Verify restoration, broker ACK and redelivery, job attempts, Control/Serving restarts, assignment and actual prediction, and physical generation release. Record CPU/memory, storage and ephemeral use, build/train/rollout durations, prediction latency, broker backlog, OOM/evictions and restoration time under the actual workload. Recommend sizing or compare SLOs only where those observations support it.

Use exact-project cleanup for each disposable Compose run. For Kubernetes use the enrolled cleanup or retention plan against the same target UIDs. Preserve migration/audit evidence and retained storage. If a fault cannot be restored or ownership is unclear, stop and preserve the scoped evidence for the owner. [Day-2 operations and recovery](kubernetes-production-operations.md)

The release packet records source and image/contract digests, site and plan fingerprints, migration, D-AC results, external service checks, API/browser provenance, recovery measurements and cleanup. Classify every gate PASS, FAIL, BLOCKED or NOT_RUN. Keep credentials, target addresses, logs and private manifests in approved storage. Missing mandatory runtime evidence yields **BLOCKED — INSUFFICIENT EVIDENCE**.

## Hybrid Compose qualification

C4c defines the [Hybrid Enterprise Compose profile](hybrid-enterprise-compose-quickstart.md)
for local application PostgreSQL, RabbitMQ, MongoDB, Redis and runtime storage with approved
external Databricks and MLflow. Its effective service graph excludes bundled tracking and
artifact infrastructure and includes Dataset Build and the prefixed Web contract flow.

Profile rendering, disposable reference acceptance and actual enterprise acceptance are separate
gates. Record the approved image identity, exact source through prediction identity chain,
actual external TLS and access-policy checks, SQL FINISH state and post-restart evidence before
sign-off. Maintain company Databricks, MLflow and Kubernetes site results independently.
