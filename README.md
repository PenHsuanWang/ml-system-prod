# ML System

A Python ML system with durable jobs, isolated PyTorch CPU training, immutable inference bundles, exact-bundle evaluation, manual approval, fixed-version serving, and fenced rollout/rollback.

The platform uses role-specific composition roots and approved CPU workloads.
Start with the [documentation index](docs/README.md),
[as-built architecture](docs/architecture.md) and
[current capabilities and qualification](docs/implementation-status.md).

## Choose a deployment path

| Goal | Entry point | What it starts / requires |
| --- | --- | --- |
| Local algorithm development | `bootstrap.ml_cli demo` below | SQLite, a development tracker and synthetic data |
| Reference development stack | `compose.ml.yaml` below | Project-owned infrastructure, MLflow and MinIO; `dev` settings |
| Reference stack with batch ingestion | Add Ingestion / Databricks overlays below | The separate Ingestion Worker plus approved source configuration |
| One-node Kubernetes engineering qualification | [K8s profile index](deploy/k8s/README.md) and [Acceptance runbook](docs/deployment/kubernetes-acceptance.md) | Pinned production image, private role Secrets/CA, native Serving and Pod-aware Training in isolated Minikube |
| Governed Kubernetes enterprise deployment | [Enterprise site quick start](docs/deployment/kubernetes-enterprise-site-quickstart.md) | Approved site, immutable runtime images, optional Databricks/Catalog and EBM policy, reviewed Web plan |
| A release using existing external services | [Day-1 deployment runbook](docs/deployment/day1-deployment-runbook.md) | Pinned release image/source, production settings, existing MLflow and approved infrastructure / secrets |

Start with the Day-1 runbook when MLflow and Databricks are already supplied by another team. It gives the preflight, migration, dependency qualification, complete role startup, operator source registration, smoke tests and Go/No-Go evidence in one order. The reference development command is not the production deployment command.

The reference profile and target deployment require independent qualification; see [implementation status](docs/implementation-status.md).

The ML runtime uses scoped PostgreSQL Identity logins. Generic deployments that
use MongoDB can install `python -m pip install -e '.[mongo]'`. The generic
`Dockerfile` used by `compose.yaml` and `compose.validation.yaml` includes this
extra. For upgrading an existing local Compose PostgreSQL volume, run the
read-only preflight (`python -m scripts.verify_local_upgrade`) and follow the
[cutover guide](docs/deployment/postgresql-identity-cutover.md#existing-local-application-volume)
before starting application services.

Raw acquisition publishes an immutable **Raw Snapshot**. Training consumes a separately approved
**DatasetVersion**. An authorized user can explicitly submit a durable dataset build; ingestion does not trigger it automatically.

Use the [configuration reference](docs/configuration-reference.md) for actual defaults,
role configuration and timeout constraints, and the [ML operations contract](docs/ml-runbook.md#api-與-client-契約)
for permissions, idempotency, cancellation and errors. See the [documentation index](docs/README.md) for maintained guides.

## Real local training

Use Python 3.11 or 3.12 in an isolated environment:

```sh
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install torch==2.6.0 --index-url https://download.pytorch.org/whl/cpu
python -m pip install -e '.[dev,training]'
python -m bootstrap.ml_cli demo
```

The demo explicitly applies migrations to `var/ml.db`, launches a separate training process, fits preprocessing only on the training split, exports a complete bundle, registers it in the **local development tracker**, evaluates that exact bundle on held-out data, and prints durable Job/model identities. It does not approve or deploy the model.

SQLite and the filesystem tracker are explicit development adapters. Non-dev settings require PostgreSQL, MLflow and pinned source/image configuration. The fixture is a deterministic two-feature binary CPU MLP with fixed train/validation/test counts of 384/64/64; its accuracy is not a production quality baseline.

Import a real tenant dataset explicitly after migration:

```sh
python -m bootstrap.ml_cli register-dataset --tenant-id demo \
  --dataset-id sensors --version v1 --source-path /path/to/sensors.json
```

The JSON contains `features` (rows of two finite numbers in `[-100,100]`), `labels` (0 or 1), and `splits` with nonempty `train`, `validation`, `test` index lists. Splits must be disjoint and cover every row; training must contain both classes. The importer validates and stores a content-addressed snapshot, including its split indices. Dataset versions are immutable and tenant-scoped. Submit its ID/version using the normal training API. Other feature shapes/tasks require a new approved recipe and schema.

## Workload extension

Additional approved workload profiles reuse the governed training and serving lifecycle. Discover the exact recipe, builder, schemas, limits and synthetic request through Management. The [workload contract](docs/workload-extension-contract.md) and [validation boundaries](docs/workload-validation.md) describe the extension requirements. Fit success is not quality approval; a missing required policy rejects approval.

## Reference development stack

See [Enterprise build portability](docs/deployment/enterprise-build-portability.md) for approved base images, build proxies, and private CA trust.

首次設定可先安裝 base package，執行互動式引導：

```sh
python -m pip install -e .
ml-system init
```

Wizard 支援本地 Compose、File／Databricks，以及既有外部服務 profile；隱藏輸入憑證，
產生相容設定，並在覆寫前提供備份或取消。詳見[互動式初始化手冊](docs/deployment/interactive-setup.md)。

企業內部單機 Compose 可使用 `ml-system init --profile hybrid`，搭配本地應用依賴與
核准的外部 Databricks／MLflow。從初始化、migration 到 Web 登入請依
[Hybrid Enterprise Compose Quick Start](docs/deployment/hybrid-enterprise-compose-quickstart.md)。
完成後依畫面提供的 env／Compose 組合繼續。以下保留原有的簡單憑證產生方式：

```sh
python scripts/create_ml_env.py
docker compose --env-file .env.ml -f compose.ml.yaml up --build -d
```

For operator-managed configuration, runtime-root selection and policy updates, see [Compose configuration and mounts](docs/deployment/compose-configuration-mounts.md). For the end-to-end Reference/Hybrid initialization, upgrade, C1/C2/C3 qualification sequence, and troubleshooting diagnostic matrix, see [Integration Robustness Qualification & Quick Start](docs/deployment/integration-robustness-qualification.md).

`create_ml_env.py` generates private credentials for this local reference stack and refuses to overwrite an existing file. It is not production secrets provisioning. This Compose file explicitly uses the built-in `http://mlflow:5000` endpoint and `dev` mode; adding an external URI to `.env.ml` alone does not replace those service settings or dependencies.

Management is at `http://127.0.0.1:8000`; prediction ingress is at `http://127.0.0.1:8001`. Roles include management, relay, training supervisor and controller, backed by PostgreSQL, RabbitMQ quorum queues, Redis, PostgreSQL Identity, MLflow and MinIO. MLflow has its own metadata database. An explicit one-shot service applies migrations.

The local/VM controller starts a separate serving process for each generation; the reference ingress shares its network namespace in Compose. The standalone `serving` Docker target also accepts a controller-delivered DeploymentSpec and externally supplied expected digest. Qualify the target release image, source identity and complete Backend path with the applicable acceptance procedure.

To add the implemented Databricks worker to the **complete reference stack**, first copy and fill the approved paths in `.env.ml.ingestion.example`, then use all three files:

```sh
cp .env.ml.ingestion.example .env.ml.ingestion
# Set the approved host paths before continuing.
docker compose --env-file .env.ml --env-file .env.ml.ingestion --profile ingestion \
  -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.databricks.yaml \
  config --quiet
docker compose --env-file .env.ml --env-file .env.ml.ingestion --profile ingestion \
  -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.databricks.yaml \
  up --build -d
```

This starts Management, Relay, Supervisor, Controller, Gateway and Ingestion Worker with reference dependencies. `migrate` is a one-shot service and should exit successfully. `ingestion_cli health` checks local configuration/storage/schema, not Warehouse OAuth or query access. Complete the [source registration and qualification](docs/databricks-ingestion-runbook.md) before accepting data; use the [Day-1 runbook](docs/deployment/day1-deployment-runbook.md) for external MLflow and release deployment.

Provision an operator explicitly; startup never creates accounts:

```sh
export APP_IDENTITY_DATABASE_URL="$(python -c '
from pathlib import Path
from bootstrap.init_files import env_values
from scripts.create_ml_env import operator_identity_url
print(operator_identity_url(env_values(Path(".env.ml").read_text())))
')"
docker compose --env-file .env.ml -f compose.ml.yaml run --rm --no-deps \
  -e APP_IDENTITY_DATABASE_URL management python manage.py create-admin --tenant-id demo --username mladmin \
  --permission ml.train --permission ml.cancel --permission ml.model.read \
  --permission ml.model.approve --permission ml.deploy --permission ml.predict \
  --permission ml.jobs.read_all --permission ml.operate
unset APP_IDENTITY_DATABASE_URL
```

The command prompts for a password. Review the [Identity cutover procedure](docs/deployment/postgresql-identity-cutover.md) before upgrading an existing volume. Template permissions use dots; ML identity adapters map them to the explicit public `ml:...` scopes. Configure separate scientist, reviewer, deployment and prediction accounts as needed. Authenticate at `POST /api/v1/identity/login` and send the bearer token to ML endpoints.

Submit `POST /api/v1/training/jobs` with an `Idempotency-Key` and this body:

```json
{
  "spec": {
    "recipe": {"id": "nn_classifier", "version": "1.0.0"},
    "dataset": {"id": "dataset-demo", "version": "v1"}
  }
}
```

The response contains a persistent `job_id` and `status_url`. Replay the same request/key after a lost response. Local key retention defaults to 24 hours from first acceptance; replay does not extend it. Query long-term history by Job ID. To retry a terminal job, submit a new key with optional top-level `retry_of_job_id`.

## Lifecycle endpoints

Start with `GET /api/v1/platform/info` on Management or Prediction Gateway for
documentation and sign-in links. After login, `GET /api/v1/platform/capabilities`
shows the entry points for your account. Gateway users can list their assigned
endpoints and see the deployed model version and verified inference contract.
Swagger UI and ReDoc load from the API origin. [Role-by-role quickstart](docs/ml-runbook.md#self-service-quickstart)

| Operation | Endpoint |
| --- | --- |
| Submit / query / cancel | `POST /api/v1/training/jobs`, `GET .../jobs/{id}`, `POST .../jobs/{id}/cancel` |
| Attempt history | `GET /api/v1/training/jobs/{id}/attempts` |
| Dataset metadata | `GET /api/v1/datasets/versions/{dataset_id}@{version}` |
| Models / evaluations | `GET /api/v1/model_registry/models`, `GET .../bindings/{id}/evaluations` |
| Manual approval | `POST /api/v1/model_registry/bindings/{id}/approvals` with `evaluation_id`, `environment` |
| Deployment | `POST /api/v1/deployments` with `endpoint_id`, `model_binding_id`, `approval_id` |
| Observe / rollback | `GET /api/v1/deployments/{id}`, `POST .../{id}/rollback` |
| Discover deployed endpoints | `GET /api/v1/prediction/endpoints`, `GET .../endpoints/{endpoint_id}` on prediction ingress |
| Predict | `POST /api/v1/prediction/predict` on prediction ingress |
| Health / metrics | `/health/ready`; management `/metrics` requires `ml.operate` |

Prediction input is `{"endpoint_id":"quality","instances":[{"features":{"sensor_a":1.0,"sensor_b":1.0}}]}`. Outputs carry fixed model/deployment provenance and explicitly uncalibrated softmax scores. Serving does not resolve an alias per request. Failed rollout keeps the healthy route; rollback creates a new deployment/generation.

## Tests and operations

Run the reproducible local acceptance checks with `python scripts/verify_ml_acceptance.py`. The [full-stack acceptance procedure](docs/ml-runbook.md#完整-compose-回歸) uses a disposable Compose project, real services and `--require-stack`; missing endpoints, skipped required cases or runtime mismatch prevent acceptance. The source-qualified CI linked in implementation status executed this job. External Databricks and host-only Compose qualification have independent scopes; they are not silently counted as Backend acceptance.

```sh
python scripts/check_boundaries.py
python -m pytest tests/ml tests/test_boundaries.py -q
python -m bootstrap.ml_cli migrate
python -m bootstrap.ml_cli relay --once
python -m bootstrap.ml_cli control --once
```

Tests use isolated SQLite files by default. Set `ML_TEST_DATABASE_URL` to a dedicated PostgreSQL database to run contracts in isolated, automatically removed schemas. `ML_TEST_AMQP_URL` and `ML_TEST_REDIS_URL` enable the real Taskiq Receiver tests, including a database trigger that blocks terminal persistence and verifies that ACK evidence stays absent until recovery. CI defines both database profiles with broker services.

W3C trace context and request IDs propagate through HTTP, durable Outbox, publisher and worker; prediction ingress forwards the same context to the fixed serving process. Bodies, credentials and baggage are excluded. Install `.[observability]` and set `OTEL_EXPORTER_OTLP_ENDPOINT` to enable bounded OTLP HTTP export; the role images include this extra. Exporter availability is not business truth. The reference serving pool has two runtime slots and retains reservations until physical retirement is confirmed.

See [runtime logging and diagnostics](docs/runtime-observability.md) for structured events, correlation and bounded idle summaries.

Use the [Day-1 runbook](docs/deployment/day1-deployment-runbook.md) for installation and Go/No-Go, then the [runtime runbook](docs/ml-runbook.md) for recovery and backup/restore. Inherited template locks describe the upstream baseline; production dependency locks, image digests/SBOM, capacity/SLOs and restore objectives still require approved environment evidence.

## Design and provenance

See the [documentation index](docs/README.md) for architecture, operations,
extension contracts and accepted decisions.

## Kubernetes profiles

The [Kubernetes architecture](docs/deployment/kubernetes-architecture.md)
describes Pod placement, storage and trust boundaries. Use the
[profile index](deploy/k8s/README.md) for the Foundation, Storage, Serving,
Pod Training and governed acceptance procedures. Kubernetes and Compose
qualification apply independently to the tested source and profile.

## Runtime source management

Databricks initialization supports connection-only setup. Authorized operators
register immutable, policy-governed source versions through the Management API.
Workers resolve exact SQL catalog definitions at execution. Legacy templates
and worker-only credentials retain their existing contracts.
See [runtime source management](docs/runtime-source-management.md) for permissions,
lifecycle behavior and separate external qualification requirements.

## Governed metadata discovery

Opt-in Management discovery uses a dedicated Databricks identity and independent
ml:catalog:read grants. Ingestion clients can browse currently eligible registered
sources through available-sources. See [configuration, APIs and limits](docs/runtime-source-management.md#governed-runtime-metadata-discovery).
External Databricks qualification and production approval remain separate.


## Dataset discovery and lineage

Management (8000) provides authorized ingestion job/snapshot and dataset family/version lists.
Dataset detail exposes safe schema, shape and split metadata; lineage traces verified builder
receipts to approved source versions when inputs are visible. Existing legacy lineage can be
incomplete, and dataset creation remains the operator CLI. See the
[API and operator walkthrough](docs/ml-runbook.md#dataset-discovery-and-lineage).
