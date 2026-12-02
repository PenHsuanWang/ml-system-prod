# ML runtime operations

For first installation, external MLflow configuration, private role files, migration and release Go/No-Go, start with the [Day-1 deployment runbook](deployment/day1-deployment-runbook.md). This document covers Day-2 ownership, recovery and coordinated backup/restore. The reference `compose.ml.yaml` is a development stack; it is not the external production profile.

Run from the repository root. Apply `python -m bootstrap.ml_cli migrate` before upgraded roles start. Startup never creates tables.

In the production profile, execute approved maintenance through its secret-loading role entrypoint (`docker compose ... run --rm --no-deps ...`); a bare `exec` does not reload private role configuration. Preserve the Controller's host/process identity and shared execution/network assumptions when deciding whether a maintenance command may reconcile a live generation.

Actual defaults, environment keys and profile overrides are in the
[configuration reference](configuration-reference.md). Lifecycle JSON examples start in
the [README](../README.md); Workload contracts and Ingestion have their own linked guides.

## API 與 client 契約

參考 Compose 的預測入口為 `http://127.0.0.1:8001/docs`。在 Management 登入後，
於 Swagger 選 **Authorize** 並貼上 access token。使用 `GET /api/v1/prediction/endpoints` 列出可用端點，
開啟明細取得輸入契約與 `request_example`，在預測操作中使用該已核准契約。成功回應的 `provenance` 提供這次實際使用的名稱、版本與部署世代。
端點 API 與契約發布步驟見[探索 API 文件](prediction-contract.md)。

Management／Gateway／Serving 使用目前 Identity session 的 Bearer token。帳號不會在
啟動時自動建立；`manage.py create-admin` 的 dot permissions 對映為以下 colon scopes。
權限不授予跨 tenant 存取；API 不接受 caller 自選 actor／tenant／import path。

| 操作 | 實際授權／結果 |
| --- | --- |
| Training submit | `ml:train`；202；必填 `Idempotency-Key`，1–128 visible ASCII characters |
| Job／attempt 查詢 | 同 tenant 的 owner，或 `ml:jobs:read_all`；不符合時 404 |
| Training cancel | 上述可見性加 `ml:cancel`；202；已終態為 409 |
| Dataset discovery / metadata | `ml:train` 或 `ml:dataset:read`；保留 `dataset_id@version` lookup |
| Dataset full lineage | 上述權限，加所有 Raw Snapshot 的 ingestion read 與 owner／operate 可見性 |
| Model／versions／evaluation 查詢 | `ml:model:read` |
| 以 binding ID 人工 Approval | `ml:model:approve`；201；必須有同 binding／manifest 的 `APPROVED_BY_POLICY` evaluation |
| 以 name/version 人工 Approval | 上述 approve 加 `ml:model:read`（會先列出版本） |
| Deployment create／rollback | `ml:deploy`；回傳 202，須輪詢 observed state |
| Deployment read | `ml:deployment:read` 或既有 `ml:deploy`，限目前 tenant |
| Gateway／Serving prediction | `ml:predict`；model input schema、endpoint 與 route identity 都須相符 |
| Management metrics | `ml:operate`；200 text exposition |

Training 冪等 scope 為 tenant + actor + `training.submit.v1` + key。有效期內相同
normalized intent 返回同一 Job，不同 intent 為 `IDEMPOTENCY_CONFLICT`。預設有效期
86400 秒；過期後相同 key 可以建立新 Job。Ingestion 使用獨立 durable replay 契約，
詳見 [Ingestion API](data-ingress-implementation.md#5-http-使用與授權)。
明確重試使用新 key 與 top-level `retry_of_job_id`，只接受可見的終態原 Job；
不能把 broker redelivery 當作重試 API。

公開 Job states 為 ACCEPTED、QUEUED、RUNNING、RETRY_WAIT、CANCEL_REQUESTED、
NEEDS_RECONCILIATION、SUCCEEDED、FAILED、CANCELLED，僅最後三者為終態。
`phase`、`revision`、`attempt_id`、`error_code` 是對帳線索。未 dispatch 的取消可直接
CANCELLED；已啟動者必須先確認實體停止，202 不代表已停止。HTTP Deployment 的
`desired_state=ACTIVE` 是意圖欄位，不能取代 observed ACTIVE、SQL route 與 runtime
identity 檢查；K8s Pod Ready 也不代表獲准切流。

ML domain errors 使用 flat `code`、`message`、`request_id`、`retryable`；422 schema
拒絕不回顯輸入。401／403／404 分別處理身份、權限與不可見資源，409 表示 intent／
狀態衝突，429 `CAPACITY_EXCEEDED`，503 `DEPENDENCY_UNAVAILABLE`，Serving timeout
為 504 `PREDICTION_DEADLINE`。Transport authentication／body-limit 回應可能不同：
Identity／HTTP 拒絕可能使用巢狀 `error`；413 `PAYLOAD_TOO_LARGE` 將 request ID
放在 HTTP header。請依 response status 與各 operation 的契約處理。
422 的 JSON `request_id` 與 `X-Request-ID` header 可用同一個值查詢。

## Self-service quickstart

Start on the API origin supplied by your deployment owner. The reference
development ports are 8000 for Management and 8001 for Prediction Gateway.
Production clients use the approved HTTPS hostname and proxy prefix. On either
service, `GET /api/v1/platform/info` returns links to Swagger UI, ReDoc,
OpenAPI, capabilities and Identity when available on that origin. URLs are
origin-relative and carry the configured prefix. Swagger and ReDoc serve JavaScript
and CSS from the application image. The browser requires neither a CDN nor Google Fonts.

1. Send `tenant_id`, `username` and `password` to the **trusted** Identity login URL.
   If the Gateway response has `identity: null`, use the Management Identity URL
   from the deployment owner. Enter the returned `access_token` using **Authorize**
   in Swagger, or send it as `Authorization: Bearer <access_token>`.
2. Call the returned `capabilities_url`. When logged in, the list contains entry
   points enabled on this service and allowed by the account's current permission
   scopes. Each action rechecks relevant ownership, tenant, resource and approval
   constraints. An empty list means no matching entry point. A listed entry point
   can have zero resources, and the list provides no worker or serving readiness signal.
3. Follow the role workflow below. Keep version and digest identifiers from API
   responses when passing work to another role. Sign out using the Identity
   `logout_url` after interactive use.

| Role and grants | Workflow |
| --- | --- |
| Data operator with `ml:ingest` and approved source access | Find `ingestion-submit`, select an approved `source_id` and `source_version`, then submit `POST /api/v1/ingestion/jobs`. Poll the job and collect the published snapshot ID, source revision and manifest digest. `catalog` separately requires `ml:catalog:read` and an enabled catalog. `source-management` requires `ml:source:manage` and the source access policy. |
| Dataset builder with `ml:dataset:manage` and visibility to the input snapshots | Find `dataset-build` and select the approved builder version. Use published snapshot IDs and manifest digests for its required input roles. Submit a build job and collect the exact dataset version from its result URL. A user with dataset read grants can follow the dataset link and inspect lineage. The deployment needs the opt-in worker to process the job. |
| Trainer with `ml:train` | Find `dataset-read` and `training`. Match the dataset version and feature schema to a recipe version, submit the documented spec with an idempotency key, and poll status. Hand off the resulting model binding ID and manifest digest. |
| Reviewer with `ml:model:read` and `ml:model:approve` | Find `model-registry`, verify model lineage, evaluation and policy, and approve the binding for the intended environment. Public technical contract and usage publication use the existing verified operator CLI. |
| Deployer with `ml:deploy` | Follow `deployment-submit` using the binding and approval IDs for the intended environment. Inspect `deployment-read` for the rollout state, generation and route revision. A read-only observer can use `ml:deployment:read`. |
| Prediction client with `ml:predict` | On the Gateway, follow `prediction-discovery`, open the endpoint's `detail_url`, select the verified input contract and run its example using `predict_url`. Replace synthetic values for actual use. Record the response provenance and request ID to identify the exact version and generation used. |
| Support operator with `ml:operate` | On Management, use `audit` with the exact subject ID and explicit UTC window. The existing `metrics` endpoint returns aggregate operational gauges. See [Observability](#observability). |

Example Gateway capability response for a prediction-only account behind
`/inference` (synthetic):

```json
{
  "items": [
    {
      "id": "prediction-discovery",
      "method": "GET",
      "url": "/inference/api/v1/prediction/endpoints",
      "description": "Find assigned endpoints and their inference contracts."
    },
    {
      "id": "prediction",
      "method": "POST",
      "url": "/inference/api/v1/prediction/predict",
      "description": "Run inference with an active endpoint."
    }
  ]
}
```

Use the endpoint detail's `request_example` for the first synthetic prediction.
An incomplete legacy contract may require an operator to publish a verified
contract. The endpoint's registered name and version identify its deployed
binding and the corresponding MLflow model version when MLflow is configured.
Runtime readiness is checked when prediction runs.

### Support and audit

Send the response's `X-Request-ID`, operation, UTC time and available job,
snapshot, binding or deployment ID to support. Use the header for HTTP responses
such as 413 that carry it outside the body. Share identifiers and safe error codes.
Keep tokens and input data out of support requests.

Management `GET /api/v1/platform/audit-events` requires `ml:operate`.
For example, query
`?subject_id=synthetic-job&created_after=1770000000&created_before=1770003600&limit=25`.
The query is restricted to the authenticated tenant, one subject, and an exclusive
UTC Unix time window of at most seven days. Page size defaults to 25 and caps at
100. Continue with `next_offset` until it is null. Order is newest first, then event
ID descending. Concurrent writes may shift pages. The response contains only
recorded action, event/actor/subject IDs and timestamps. The audit does not act as
a history of individual predictions, inferred controller transitions or missing
historical events. A subject with no visible matching events returns an empty page.

On 401, sign in again. On 403, have the owner confirm the relevant grant.
On 404, confirm the ID and resource visibility. For 413 or 422, correct the request.
On retryable 429, 503 or 504, use bounded backoff. After an ambiguous job submission,
replay the same intent with the original idempotency key and check its durable status.

### HTTPS proxy and Identity

Run the Gateway with the proxy-owned ASGI prefix, for example
`--root-path /inference`, and strip that prefix before forwarding to the upstream.
Use a trusted TLS certificate and restrict Uvicorn's forwarded-header trust to the
proxy's address. Overwrite inbound forwarding headers at the proxy. Gateway and
Management generate origin-relative links using the server's ASGI root path.

For same-origin sign-in, an operator can add exact proxy routes for the three
existing Identity operations. Set `ML_GATEWAY_IDENTITY_PREFIX=/inference/identity`
on the Gateway only after these routes are available. The value is an origin-relative
path supplied by deployment configuration. It may be unset for separate origins.
This example belongs inside the trusted HTTPS virtual host for a loopback Compose
deployment. Use an ingress-specific equivalent when the services have private cluster
addresses.

```nginx
proxy_set_header Host $server_name;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Prefix "";

location = /inference/identity/login {
    limit_except POST { deny all; }
    proxy_pass http://127.0.0.1:8000/api/v1/identity/login;
}
location = /inference/identity/me {
    limit_except GET { deny all; }
    proxy_pass http://127.0.0.1:8000/api/v1/identity/me;
}
location = /inference/identity/logout {
    limit_except POST { deny all; }
    proxy_pass http://127.0.0.1:8000/api/v1/identity/logout;
}
location /inference/ {
    proxy_pass http://127.0.0.1:8001/;
}
```

Keep the Management upstream private. Permit and rate-limit login according to site
policy. Preserve `Cache-Control: no-store` on authentication and authorized discovery
responses. Apply the existing account, session and resource policies throughout.
Qualify the proxy and full lifecycle on disposable Compose and target Kubernetes
using the deployment runbooks. Use [implementation status](implementation-status.md) and current qualification evidence.

Management body 上限 64 KiB，Gateway／Serving 8 MiB；每一模型的 batch、shape 與順序以已發布的 prediction contract 為準。Serving 實體計算容量為 2，timeout 後計算仍占 slot 直到結束。429／503／504
不保證立即重送成功；先查狀態，Training 以原 key 在有效期內對帳，避免重複意圖。

## Ownership and recovery

Management readiness checks App DB and Mongo Identity. Serving requires a trusted DeploymentSpec, runtime/code match, complete artifact verification and golden inference. A loaded model does not query MLflow per prediction; current authorization still applies.

Inspect durable Job/attempt state before acting. Control owns stale recovery for
both Local and Pod Training. Local admission checks the database's physical
training slot. A completed fit has a fenced physical-stop checkpoint before
external finalization, so another fit can enter while that result remains
unresolved. An unknown fit continues to reserve capacity. Pod Training retains
its native guardian slot and UID/container-bound stop receipt.

The stable launch intent is committed before spawn, and the spawn is fenced
against ownership transfer. A new attempt explicitly recorded as never reaching
launch intent can be closed when its original owner is fenced. Legacy or
contradictory metadata stays unresolved. Local foreign PID namespace or boot
identity leaves stop unconfirmed. Keep execution evidence and obtain verified
physical identity through the approved platform procedure before intervention.

Control runs independent Training, Deployment, Tracking (when using MLflow)
and SQL queue-deadline iterations. `python -m bootstrap.ml_cli control --once`
joins one iteration of each enabled lane. At five recovery acquisitions,
`RECONCILIATION_BUDGET_EXHAUSTED` marks escalation. Re-observation remains
eligible with capped exponential pacing at up to 300 seconds. Job identity,
output, capacity ownership and immutable deadlines still apply.

## Broker and tracking failures

The relay leases initial publications and retains the existing DEAD state after
20 initial attempts. Before attempting publication, it also records a
slow fallback for confirmation loss and broker delivery exhaustion. For unresolved work, the Worker commits a paced
schedule for the same command ID, then negatively disposes the original
delivery. An active fit or finalization is observed from SQL by Control. The
relay sends another copy when its schedule is due and the job is eligible for
admission or terminal replay. Default QoS and Worker concurrency remain one.

Positive ACK requires exact terminal SQL evidence followed by a Redis snapshot.
ACK uncertainty drains the affected consumer so the broker can close the
channel. SQL scheduling allows replay after quorum delivery exhaustion. Use
`training.recovery.handoff_committed`, `training.delivery.deferred`,
`training.delivery.disposition_failed` and `training.message.acked` to distinguish
the SQL commit, negative disposition, uncertain transport and positive ACK.
The configured dead-letter routing targets the existing broker dead-letter queue; a reject return is not destination storage proof. Monitor its
retention and backlog according to site policy. The relay's source is SQL.

After a fit succeeds, restore the required tracking or artifact dependency and
let Control finalize the original attempt. A running MLflow FINISH obligation
keeps its independent retry lease. Restore Redis to allow terminal replay.
Repair initial DEAD publication according to existing reviewed replay
procedures. Avoid altering reply evidence or manually releasing capacity.
Quality rejection remains durable and prevents approval. Queue, compute, cancellation and total finalization deadlines remain distinct. Never alter SQL to manufacture success or cancellation.

## Deployment failures

Keep the old healthy generation until the candidate passes verification and warm-up. Fence unknown activation by advancing the authoritative routing revision before failure cleanup; observing the old route alone is insufficient. Rollback creates a fresh generation referencing existing immutable approval/model evidence. Retiring runtimes drain; absent stop proof they stay RETIRING.

The local/VM adapter requires a controlled shared execution filesystem/network namespace. The implemented opt-in K8s adapters add native Serving and Pod-aware Training; their operational rules are in the [K8s runbooks](README.md#部署回歸與維運). Multi-node CSI, partition fencing and production operations still require site qualification.

The reference pool reserves two serving slots, including ACTIVE, pending and unconfirmed retirement processes. FAILED candidates with unreleased resources remain in the controller's cleanup scan. A restart can resume every pre-activation phase. Do not release a slot manually while its process state is unknown.

## Observability

See [runtime logging and execution diagnostics](runtime-observability.md) for application events, log settings, CLI/subprocess output, idle summaries and safe troubleshooting.

Use `X-Request-ID` and W3C `traceparent` for correlation. The SQL Outbox persists only allowlisted trace headers and the validated request ID. Trace spans cover HTTP, publication, worker execution, prediction and rollout reconciliation; payloads, credentials, baggage and exception text are excluded. Configure an OTLP HTTP collector with `OTEL_EXPORTER_OTLP_ENDPOINT` and the observability extra. Collector delivery, trace sampling and alert thresholds need target-environment validation.

Management `/metrics` requires a Bearer actor with `ml:operate`; it returns aggregate
SQL gauges across tenants, with no tenant/job/source labels. Restrict the scraper's
account and access accordingly. These are current-state counts, not event counters:

| Metric | Meaning |
| --- | --- |
| `ml_training_jobs{state}` | Number of stored Training jobs per present state; zero states may be absent |
| `ml_outbox_pending` | All Outbox rows whose state is not PUBLISHED, including DEAD |
| `ml_ingestion_jobs{state}`, `ml_ingestion_attempts{state}` | Ingestion state counts, only when Management enables Ingestion |
| `ml_ingestion_reconciliation_exhausted` | NEEDS_RECONCILIATION jobs with exhausted automatic budget |
| `ml_ingestion_oldest_pending_age_seconds` | Age since creation of the oldest nonterminal Ingestion job; zero if none |

Management readiness checks SQL schema and Mongo; Gateway readiness checks SQL and
Mongo, not every model. Serving readiness confirms its loaded immutable identity,
but does not re-probe Mongo/MLflow on each readiness request. Ingestion CLI health
checks local configuration/storage/schema, not remote Warehouse credentials.
There is no exported Training duration, Outbox-age or prediction latency histogram
in the current ML SQL reader. Alert rules, expiry checks, dashboards and SLO
measurement remain Production Operations work; do not infer them from design tables.

## Backup and restore

Back up App DB, MLflow metadata DB, versioned artifact bytes, registered dataset snapshots, identity state and pinned source/images as a coordinated recovery set. Database backups do not recreate missing artifacts. Do not garbage-collect active, rollback or approval-referenced bundles.

## Dataset discovery and lineage

These authenticated metadata APIs belong to **Management (8000)**. Gateway (8001) remains the
prediction entry point. Use Management `/docs` or `/openapi.json` for typed parameters and responses.
Existing source browsing, approved-source registration and ingestion execution are unchanged.

| GET path under `/api/v1` | Purpose and permissions |
| --- | --- |
| `/ingestion/jobs` | Visible jobs; `ml:ingest`, `ml:ingestion:read` or `ml:ingestion:operate`; owner scope unless operate, always same tenant |
| `/ingestion/snapshots` | Only snapshots of durably PUBLISHED, visible jobs; same permissions |
| `/datasets` | Dataset families; `ml:train` or `ml:dataset:read` |
| `/datasets/{id}/versions` | Immutable versions and safe schema/feature/split metadata; same dataset permission |
| `/datasets/{id}/versions/{version}` | Exact version metadata; same permission |
| `/datasets/{id}/versions/{version}/lineage` | Receipt, builder configuration and source revisions/digests when every input is visible |

All collections use `limit` (default 25, maximum 100), `offset` (0–1,000,000), optional
`created_after` and `created_before` (finite, nonnegative UTC Unix seconds, strict bounds;
after must precede before). Unknown parameters are rejected. Pages contain `items`, `limit`,
`offset`, and `next_offset`. Continuation is null when the results are exhausted or the next
offset would exceed 1,000,000. Jobs/snapshots accept exact `source_id` and
`source_version`; jobs also accept `state`. Families accept exact `dataset_id`. Job/snapshot
ordering is creation time descending then ID descending; family ID and version ordering are
lexically ascending. Family counts reflect matching time bounds. Offset pages can shift during
concurrent writes; enumerate again for a fresh view. Successful new metadata responses use
`Cache-Control: private, no-store`; clients should also discard error responses on sign-out.

Dataset visibility preserves tenant versions plus existing public fixtures. A private version
shadows the same public ID/version. Missing/invisible collections are empty; missing/invisible
exact versions return 404. The existing `/datasets/versions/{dataset_id}@{version}` response
is unchanged. There is no inferred latest version and no raw-data download endpoint.

### Operator and reader walkthrough

The following uses synthetic names; choose sources approved by the deployment operator.
Set `MANAGEMENT_URL` to the trusted Management origin and `ACCESS_TOKEN` to an authenticated
session token. Discover resources rather than requesting filesystem paths or private IDs:

```sh
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/ingestion/available-sources"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/ingestion/jobs?source_id=example-source&state=PUBLISHED&limit=25"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/ingestion/snapshots?source_id=example-source&source_version=v1"
```

To acquire new data, use existing `POST /ingestion/jobs` with `source_id`, `source_version`
and `Idempotency-Key`, then follow the returned status/result URLs. Discovery neither ingests
data nor proves that a table is currently reachable. Select snapshots for all approved input roles and retain
their exact manifest digests. Submit an explicit [dataset build job](#dataset-build-jobs)
or use the authorized operator CLI after checking current builder inputs.
The native builder (2.0.0) registers the dataset and verified receipt together in SQL.
The synchronous CLI can replay an identical native receipt. If an existing dataset
version has no verified lineage, select a new version for the native build, even
when the feature bytes match. A receipt file alone does not establish catalog lineage.

After a synthetic `built`, `v1` dataset has been published, a reader can discover and inspect it:

```sh
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/datasets?dataset_id=built&limit=25"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/datasets/built/versions"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/datasets/built/versions/v1"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/datasets/built/versions/v1/lineage"
```

A family page has the following shape (publication time is illustrative):

```json
{"items":[{"dataset_id":"built","version_count":1,"last_published_at":1795737600.0}],"limit":25,"offset":0,"next_offset":null}
```

Version metadata exposes the content digest, schema versions, feature shape/order/config and
split counts when known. Unknown historical fields are null. `lineage_status=recorded` means
a receipt is stored; the lineage detail separately verifies its integrity and input access:

- `complete`: exact dataset identity, canonical receipt digest and current SQL-published input
  metadata agree. Includes builder/version, configuration, snapshot IDs, source versions/revisions,
  configuration/content/manifest digests, counts and byte sizes. The receipt includes the reader's
  own tenant identity so its canonical SHA-256 remains independently reproducible.
- `restricted`: dataset metadata is readable, but ingestion read permission or visibility of any
  input is missing. Receipt and its digest are withheld; no source IDs are disclosed.
- `incomplete`: no SQL receipt (`legacy_metadata_missing`) or failed verification
  (`receipt_integrity_failed`). No fabricated history or live qualification is implied.

Dataset content identity and provenance identity are distinct. Once recorded, a source/config
change needs a new dataset version even if feature bytes are identical. An equivalent build is
idempotent; different established provenance conflicts. Rebuilding an existing legacy version
without a SQL receipt leaves it incomplete; no automatic backfill assigns a new origin.
Lineage reads check persisted metadata, not current raw-file bytes or live external connectivity.

### Errors, upgrade and rollback

New GETs have no write/idempotency side effects. Authentication failures are 401; permission
failures 403; invalid/unknown fields or bounds 422; unavailable SQL/composition 503 (retryable
with backoff). Stored raw snapshot identity failures return the existing 400 ingestion error.
Exact dataset lookups can return 404. Existing error envelopes and request IDs are preserved;
401 may use the existing `detail` body. Correct 4xx requests/permissions before retrying.

Apply additive `0008_dataset_lineage` with `python -m bootstrap.ml_cli migrate` through the
approved maintenance role before upgraded roles start. It follows `0007_prediction_contracts`.
No existing source/dataset digests or historical rows are rewritten. Keep the table when rolling
back application code. An explicit downgrade to 0007 removes only new receipt evidence, retains
dataset versions/content and makes lineage incomplete; back up evidence first. Migration tests
exercise this only on disposable SQLite/PostgreSQL databases. Production migrations require
deployment authorization. `production_accepted=false`; target Compose/K8s and enterprise
Databricks qualification are separate gates.

Restore to an isolated environment with relay/consumer/controller stopped. Verify migrations, image/source compatibility, model/evaluation/approval digests and required artifacts. Reconcile actual executions/routes before replay. Exercise golden inference and rollback before traffic. Actual retained versions determine recoverable RPO; measured restore determines RTO.

Local unit tests do not qualify backup/restore or production SLOs. These remain the policy/environment gates listed in the design.

## 完整 Compose 回歸

使用受支援的 Python 3.12／Torch 2.6 CPU 映像。從此次測試版本的全新拋棄式 checkout
執行，確認本機 loopback 8000、8001 可用，並使用專屬 Compose project、資料目錄與合成測試
憑證。`.env.ml` 產生器拒絕覆寫既有檔案。保留既有工作區的設定與資源。

```bash
set -euo pipefail
umask 077
python scripts/create_ml_env.py
PROJECT="ml-acceptance-$(python -c 'import secrets; print(secrets.token_hex(8))')"
export ML_ACCEPTANCE_VAR_DIR="$PWD/var/$PROJECT"
export ML_E2E_SOURCE_COMMIT="$(git rev-parse HEAD)"
mkdir "$ML_ACCEPTANCE_VAR_DIR"
compose=(docker compose --env-file .env.ml -f compose.ml.yaml -f compose.ml.acceptance.yaml -p "$PROJECT")
"${compose[@]}" --profile acceptance build \
  migrate management relay supervisor control gateway acceptance mlflow minio minio-init
python scripts/prepare_backend_acceptance.py --project "$PROJECT"
"${compose[@]}" run --rm --no-deps -T acceptance \
  python -c 'import os; from pathlib import Path; print(f"Acceptance uid: {os.geteuid()}"); assert os.geteuid() != 0; Path("/app/.github/workflows/k8s-acceptance.yml").read_bytes()'
"${compose[@]}" run --rm --no-deps -T -e PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 acceptance \
  python -m pytest --noconftest -p no:cacheprovider \
    tests/ml/k8s/test_acceptance.py::test_workflow_uploads_failure_receipt_and_excludes_private_capture -q
"${compose[@]}" run --rm --no-deps -T acceptance
```

Readiness helper 透過原本的 Compose graph 啟動 MLflow 和應用角色。它要求兩個 PostgreSQL、
RabbitMQ、MongoDB 與 MLflow 為 healthy，MinIO、Redis 與各應用角色為 running，
`minio-init` 與 `migrate` 已退出且 exit code 為零。一次性的 Acceptance 容器會從同一個網路
測試 MLflow `/health`、Management `/health/ready`、以及 Control 網路命名空間上的 Gateway
`/health/ready`。啟動或探測失敗時先看 `$ML_ACCEPTANCE_VAR_DIR/acceptance/startup.json`，
停止驗收並保留證據。正式驗收容器使用 `--no-deps`，因此上述檢查必須先通過。

`verify_ml_acceptance.py --require-stack` 缺少端點、runtime 不符、必要案例跳過或任一檢查失敗均
回傳非零；主套件以 `-v --durations=30 --tb=short` 輸出每筆 node ID 與耗時至 `pytest.log`，若逾時
未產生 `junit.xml` 仍會 fail closed 並在 `result.json` 保留有界且不含憑證的 `incomplete_pytest`
進度摘要。核對 `result.json` 的 `FUNCTIONAL_BACKEND_ACCEPTED`、兩份 JUnit 的實際執行數與
零失敗／錯誤／跳過，以及 EBM E2E 報告。`production_accepted` 仍為 `false`。Protected
Databricks 與 Docker host-only 檢查保留獨立範圍。[Backend Stack CI](../.github/workflows/ml-ci.yml)
在成功後以執行中 Management／Gateway 映像 ID 與原始 build 記錄驗證來源，從實際 HTTP 端點匯出並
驗證 OpenAPI，再上傳 `frontend-api-contracts-compose-acceptance`。

在同一個 shell 核對 project 名稱，只清除這次建立的 disposable project。資料與診斷留在專屬目錄，
分享前確認沒有合成憑證、連線字串或私有環境檔。

```bash
"${compose[@]}" down --volumes --remove-orphans
```

K8s 完整回歸使用 [Acceptance 手冊](deployment/kubernetes-acceptance.md)，兩套結果
互不替代。最新已執行結果集中於 [實作狀態](implementation-status.md)。

## Runtime source management

Databricks initialization supports connection-only setup. Authorized operators
register immutable, policy-governed source versions through the Management API.
Workers resolve exact SQL catalog definitions at execution. Legacy templates
and worker-only credentials retain their existing contracts.
See [runtime source management](runtime-source-management.md) for permissions,
lifecycle behavior and separate external qualification requirements.

## Training recipe and job discovery

Use the Management API on port 8000 and sign in through the existing Identity workflow. Open
Management `/docs`, choose **Authorize** and use the current Bearer access token. All paths below
are relative to `/api/v1`. The recipe catalog reflects the approved workloads in the running
release. A recipe version describes a particular dataset and request contract rather than the
model version created by a later training job.

| GET | Access and behavior |
| --- | --- |
| `/training/recipes` | `ml:train`. Built-in recipe IDs and versions in ascending order, with the resource profile, input schema, architecture and expected artifact profile. |
| `/training/recipes/{recipe_id}/versions/{version}` | `ml:train`. Dataset requirements and per-sample feature shape, evaluation policy version, output schema version, and the same model/training constraints as admission. `submit_example` is a validated synthetic POST body with defaults. |
| `/training/resource-profiles` | `ml:train`. Built-in CPU profile IDs and the approved recipe versions that use them, ordered by profile ID. Actual CPU/memory and time budgets depend on the deployed Training role. |
| `/training/jobs` | Authenticated job owner or same-tenant `ml:jobs:read_all`. Returns job state/phase, current attempt ID, revision, timestamps, spec digest and resulting model binding when present. |
| `/training/jobs/{job_id}/spec` | Same visibility as job status. Returns the dataset ID/version and content digest, recipe, resolved model/training settings, evaluation policy and immutable execution spec digest. |
| `/training/jobs/{job_id}/metrics` | Same visibility as job status. Returns persisted fit metric snapshots for the observed current attempt, ordered by zero-based epoch index. Before a result is checkpointed the status is `unknown` with an empty `samples` array. |

1. List recipes and read the exact recipe version. Compare its dataset schema and feature shape
   with an accessible version from [Dataset discovery](#dataset-discovery-and-lineage).
   The synthetic request example requires a separately registered compatible dataset. Training admission checks the selected version again.
2. Copy the recipe detail's `submit_example` and replace the dataset reference as needed.
   Submit to the existing `POST /training/jobs` with an `Idempotency-Key`. A 202 response means
   the job was accepted. See the existing [client contract](#api-與-client-契約) for replay,
   cancellation and terminal-state behavior.
3. List jobs or poll the existing status URL. Follow the job's spec and metrics endpoints to
   read its resolved inputs and recorded training metrics. A completed job with a
   `model_binding_id` can be inspected through the existing registry with `ml:model:read`.
   A workload evaluation can reject a successfully trained model when an operator policy is absent.
   Deployment still requires the existing environment approval.

Job lists use the shared limit (default 25, maximum 100) and offset (0 through 1,000,000).
They sort by creation time and then job ID, both descending. Use the returned `next_offset`
until it is null. Concurrent job changes can shift offset pages. Filter by exact `state` or
exclusive `created_after` / `created_before` bounds in UTC Unix seconds. The recipe and
resource-profile collections are bounded by the built-in registry. Discovery GETs do not
have idempotency keys or mutate job state. The new job reads use private, no-store caching.

The spec digest identifies the complete stored execution spec. The response is a safe view of
that spec and omits internal paths, runtime settings and operator policy configuration.
Metrics come from the current attempt's persisted output instead of a live progress file or
MLflow. The endpoint serves up to 1,000 epoch snapshots with only known finite fit metrics.
MLP `validation_accuracy` is a fraction. Loss fields are the recorded training objective
values, and units for those values are unspecified. Final evaluation metrics remain in the
existing model registry. A metrics response can contain recorded fit output even when a later
evaluation or registration failed. Check the job state separately.

The Supervisor publishes approved MLflow parameters and epoch history after the
fit output is checkpointed. Live local progress can advance before any remote
run or metric is available. For missing or conflicting remote history, inspect
the exact attempt and original result using the [post-fit tracking contract](dependency-recovery.md#post-fit-experiment-tracking).

Authentication failure is 401. Recipe/profile reads return 403 without `ml:train`. Unknown
recipes or invisible job details return 404. Invalid query fields, state or bounds return 422.
Unavailable or invalid stored evidence returns 503 with the existing retryable error envelope.
Use the response's `X-Request-ID` when reporting a problem.

## Model registry and deployment discovery

On Management port 8000, sign in through Identity and use the Bearer token in `/docs`.
Paths below are relative to `/api/v1`. Grant `ml.model.read` in Identity to inspect models and
`ml.deployment.read` to inspect deployments. These map to `ml:model:read` and
`ml:deployment:read`. Existing `ml.deploy` grants retain read access, with no grant migration.
Assign the read-only grants independently of `ml.model.approve` and `ml.deploy`.

| GET path | Information and scope |
| --- | --- |
| `/model_registry/bindings` | `ml:model:read`. Paged SQL bindings. Filter by exact `registered_name` and/or `model_version`. Order is registered name, version string, then binding ID. There is no implicit latest version. |
| `/model_registry/models/{name}` | `ml:model:read`. Name and count of registered versions visible in the current tenant. Use the bindings list with `registered_name` to browse versions. |
| `/model_registry/bindings/{id}/contract` | `ml:model:read`. Digest-verified public inference contract and latest verified usage review, tied to the binding manifest. Missing or invalid evidence is `incomplete`. |
| `/model_registry/bindings/{id}/lineage` | `ml:model:read`. Binding, run ID and manifest. The recorded job attempt, recipe and spec digest also require job ownership or same-tenant `ml:jobs:read_all`. The pinned dataset additionally requires `ml:train` or `ml:dataset:read`. Missing or inaccessible fields remain null with `status=incomplete`. |
| `/model_registry/bindings/{id}/evaluation-results` | `ml:model:read`. Persisted evaluation metadata for the exact binding/manifest and allowlisted public metrics. Newest recorded time first, then ID descending. Undefined metrics can be null. |
| `/model_registry/bindings/{id}/approvals` | `ml:model:read`. Recorded approvals matching the binding and evaluation evidence, including the approved environment. Newest recorded time first, then ID descending. |
| `/deployments` | `ml:deployment:read` or `ml:deploy`. Model binding/version, state, generation, approval, environment and route revision. Optional exact `endpoint_id`, `state`, and `environment`. Order is endpoint ID ascending, then generation descending. |
| `/deployments/endpoints` and `/deployments/endpoints/{id}` | Same read grants. Current tenant SQL route assignments in endpoint ID order. An endpoint can be `active`, `unassigned`, or `inconsistent`. Readiness is always `unknown` in these observations. |
| `/deployments/endpoints/{id}/history` | Same read grants. Recorded generations newest first and their current observed state. `expected_route_revision` is the generation's stored precondition. `route_revision` is the current SQL observation. |
| `/deployments/{id}/events` | Same read grants. Only persisted deployment audit records, in ascending event time and ID order. Currently these are `deployment.create` records. |

For example, a governance reader can browse a synthetic deployment named `quality`, then
use its returned `model_binding_id` to inspect that model's exact evaluation and approval.
Replace the example names with values from the visible lists:

```sh
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/deployments/endpoints/quality"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/deployments/endpoints/quality/history?limit=25"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/model_registry/bindings/$BINDING_ID/evaluation-results"
curl -sS -H "Authorization: Bearer $ACCESS_TOKEN" \
  "$MANAGEMENT_URL/api/v1/model_registry/bindings/$BINDING_ID/approvals"
```

Binding identity, evaluation decisions, approvals, deployment generations and active
assignments are separate records. The Controller still owns SQL route changes. A rollback
creates a new generation and initially leaves the current assignment in place. The audit
records do not distinguish rollback creation from ordinary creation, or preserve a timeline
of controller transitions. Use Prediction Gateway endpoint discovery for inference
contracts as a prediction-only user.

The evaluation list returns a projection of stored metrics and the original report's
persisted `report_digest`. The API does not independently verify those metrics against
the report. For the reference classifier the digest covers the complete evaluator report, including unfiltered
metrics, decision and binding, dataset, policy and evaluator identities. A successful retrospective workload
evaluation report also includes the frozen policy configuration digest and retrospective
replay semantics. Supervisor errors use a reduced error-report contract, and legacy rows can
lack the original report inputs. The list cannot verify a complete report. Use the
existing approval evidence for deployment decisions.

An endpoint assignment is active only after the immutable deployment specification and
associated binding identity agree. An invalid assignment is `inconsistent`, with assignment
fields set to null and readiness still `unknown`. Generation lists and history retain the
persisted lifecycle state and mark an invalid assignment as `routed=false`.

Collections return `items`, `limit`, `offset`, and `next_offset` (null at the end or at the
offset bound). The default limit is 25, maximum 100, and offsets range from 0 to 1,000,000.
Concurrent changes can shift pages. Identity derives the tenant, and unexpected query fields
are rejected. New reads use private, no-store caching. Authentication failure is 401,
missing permission is 403, inaccessible or missing detail is 404, invalid input is 422,
and unavailable persisted evidence is 503 with the existing error envelope and request ID.

The existing `GET /model_registry/models` binding array, versions, evaluations and approval
contracts remain in place. Deployment detail retains its existing response and accepts the
new read grant. Creation and rollback still require `ml:deploy`.

## Dataset build jobs

Management (port 8000) serves the following authenticated paths under `/api/v1/datasets`.
Sign in through Identity and authorize the Bearer token in Management `/docs`.

| Operation | Access and contract |
| --- | --- |
| `GET /builders` and `GET /builders/{builder_id}/versions/{version}` | `ml:dataset:manage`. Discover the exact approved builder version, input roles, shape, limits, configuration schema and a synthetic request. |
| `POST /build-jobs` | `ml:dataset:manage` and ingestion read access to all input snapshots under owner/operate rules. Returns 202 with a durable job identity, status URL and result URL. |
| `GET /build-jobs` and `GET /build-jobs/{job_id}` | Within the tenant, the authenticated owner or `ml:jobs:read_all`. List supports state, exclusive creation-time bounds in UTC Unix seconds, limit and offset. |
| `GET /build-jobs/{job_id}/result` | Same job visibility. A successful result returns dataset ID/version, content and receipt digests and a link to DatasetVersion metadata. Before success returns 409. |

The list orders by creation UTC time and job ID descending. Default page size is 25,
maximum 100, with offsets 0 through 1,000,000. Follow `next_offset` until null. Concurrent
writes can shift pages. Successful responses use private, no-store caching. The API
uses the existing 401/403/404/422 error handling. An input manifest mismatch returns 409
and an aggregate build limit violation returns 400. A full tenant queue returns 429.
For a dependency outage or ambiguous submission, retry using the original key.

1. List published snapshots using `GET /api/v1/ingestion/snapshots`. Select unique inputs matching the builder's published input roles, aggregate limits, schemas and output shape. The builder validates the inner records and publishes an immutable dataset.

   Builder `1.0.0` is the default for canonical records. Select `2.0.0`
   explicitly for [native scalar rows](databricks-ingestion-runbook.md#native-ebm-dataset-builds).
   Both versions publish the same EBM feature schema. The native receipt separately
   reports original input counts and selected canonical observations and targets.
2. Read builder detail and copy its `submit_example`. Replace each snapshot ID and manifest
   digest with the selected values, select a new dataset ID/version, and set the requested
   builder-specific configuration. Submit with a visible ASCII `Idempotency-Key` of 1–128 characters.
   Keys are scoped to actor and tenant for as long as the job is retained. Reordering inputs
   or spelling out the same defaults gives the same intent. A different intent under the
   same key returns 409. Each tenant can hold up to 100 pending builds.
3. Follow `status_url`. When it reports `SUCCEEDED`, fetch `result_url`, then follow
   `dataset_url` and its `/lineage` route using their existing dataset and input grants.
   Request/response bodies contain no raw records, local paths or saved credentials.

### Worker, recovery and rollout

The reference Compose worker takes `ML_DATASET_BUILD_MONGO_URI` from the
deployment's private configuration. Use a dedicated Mongo account with the
`find` action on the configured Identity database's `identity_users` collection.
For the reference `backend` database, an authorized Mongo operator can create
the role and user from an authenticated `mongosh` shell:

```javascript
const identity = db.getSiblingDB("backend")
identity.createRole({
  role: "datasetBuildLookup",
  roles: [],
  privileges: [{resource: {db: "backend", collection: "identity_users"}, actions: ["find"]}]
})
identity.createUser({
  user: "dataset-build", pwd: passwordPrompt(),
  roles: [{role: "datasetBuildLookup", db: "backend"}]
})
```

Use that account with `authSource=backend`. The worker looks up current account
grants directly and needs neither session access nor signing material.
For Kubernetes, apply the opt-in
[Dataset Build Worker declaration](../deploy/k8s/README.md#dataset-build-worker)
after migration 0009 with the endpoint and approved worker-role Secret.

Apply migration `0009_dataset_build_jobs` through the approved maintenance role before starting
upgraded roles. Run `python -m bootstrap.dataset_build_worker` separately from HTTP, with access
to the same App SQL database and dataset/execution roots and read-only access to the shared
RawSnapshot root. Configure `APP_MONGO_URI` and `APP_MONGO_DATABASE` for current Identity
account lookup. Use an account that can read active identity users. No JWT signing secret,
source connector credentials, or broker access is required by the worker. For the dev/reference
Compose stack, create the expected `var/raw-snapshots`, `var/datasets`, and `var/executions`
directories with the configured runtime UID/GID, then add the opt-in worker to existing profiles:

```sh
docker compose --env-file "$STACK_ENV" -f compose.ml.yaml -f compose.ml.ingestion.yaml \
  -f compose.ml.dataset-build.yaml --profile ingestion --profile dataset-build \
  up -d --build management ingestion-worker dataset-build-worker
```

The worker processes one job at a time. A job has a 30-minute deadline and up to three
attempts under five-minute leases. The worker renews its current lease every minute
during processing, up to the job deadline. SQL claims are exclusive. An expired or
superseded lease cannot be renewed, and another worker can reclaim an expired attempt
while the job is within its deadline and attempt budget. Lease loss or deadline expiry
fences publication. An already running transformation can continue computing until it
returns or the process stops.

Recognized transient SQL connection and contention errors, MongoDB connection errors,
and temporary shared-filesystem errors can requeue an attempt after five seconds within
the same limits. A brief heartbeat outage leaves the last committed lease in effect.
If publication loses its SQL commit acknowledgement, the persisted job state determines
the outcome. A completed publication stays successful, and an uncommitted publication
can retry. An inactive account, lost grants, invalid input, digest mismatch or immutable
publication conflict produces a terminal failure. The worker reads current account
grants at claim and again before publication, and publication rechecks snapshot
visibility in SQL. The admitted job belongs to the account and does not retain an access
token or depend on the original login session.

The lease and intent are checked in the transaction that registers the verified receipt,
publishes the dataset and records success. A stale attempt cannot publish a catalog entry.
As with the operator CLI, temporary or unreferenced immutable files can remain after failed
publication. Existing dataset versions without a verified SQL receipt cannot be assigned
retroactive provenance by a build job. Equivalent registered builds reuse their verified
version, while different content or provenance requires a new version.

`FAILED` and `SUCCEEDED` are terminal. A replay fetches the same job. To rerun a failed intent
after resolving its cause, submit it under a new key. Cancellation and manual retry of a
running job are deferred. Stop the worker to pause processing. On rollback, retain the queue
table to preserve pending jobs and job evidence. Downgrading 0009 drops that queue but keeps
already published datasets and lineage. The explicit operator CLI remains available.

## Runtime recovery contracts

For local serving lifetime, unknown owner handling and original rollout deadline, see [local serving recovery](serving-runtime-recovery.md). For MLflow dispatch evidence, bounded transport, durable run finalization and approved operator enrollment, see [dependency recovery](dependency-recovery.md). Both preserve SQL authority and fail closed on uncertain external state.

### Unresolved delivery settlement after upgrading from 0010

Historical terminal job status and a Redis snapshot cannot by themselves prove
that RabbitMQ accepted a positive ACK. Migration 0011 leaves historic terminal
`PUBLISHED` and historic `DEAD` rows unscheduled with unknown settlement.
`delivery_settled=true` is a receipt from the current Worker after the positive
ACK call returns.

For an individual unresolved case, use authorized operator access to verify
the original queue, command ID, job ID, current attempt ID and specification
digest against the SQL outbox and training records. Use correlated delivery
failure evidence, such as the original command in a verified dead-letter
record or the loss of an unsettled broker copy. Leave already acknowledged
commands alone. Missing or expired Redis snapshots and an empty source queue
alone do not distinguish a lost copy from a successful historical ACK.

After verifying an unresolved terminal delivery, enroll its exact identity once.

```sh
python -m bootstrap.ml_delivery_recovery --command-id "$command_id" \
  --job-id "$job_id" --attempt-id "$attempt_id" --spec-digest "$spec_digest"
```

The command accepts only an unscheduled, unleased, unsettled row with matching
terminal job and attempt states. It commits a schedule. The normal relay and
Worker publish the original command, persist its Redis snapshot and positively
ACK after rechecking SQL. Confirm `delivery_settled=true` and the exact
snapshot. An already scheduled or settled row is refused. If the original
command was `DEAD`, its initial publication state remains `DEAD`. A historical
non-terminal DEAD row, inconsistent identities or a command with insufficient
unresolved-delivery evidence requires separate operator investigation.

The shipped quorum source queue routes rejected copies to the durable
`taskiq.dead_letter` quorum queue. The bundled declaration adds no TTL or
length cap. It can accumulate malformed messages and valid deferred copies.
The negative-disposition event reports that the Worker issued the broker
rejection. It does not confirm durable storage at the destination. Retention
depends on the broker and its policy. For example, default quorum dead-letter
forwarding can lose a transfer if the destination cannot accept it. The relay
uses SQL delivery obligations, independent of those copies. Treat retained
payloads as restricted, and confirm their identity before any operator action.
