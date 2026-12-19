# 現行 Runtime 設定參考

Deployment configuration paths, shared runtime storage and policy updates are documented in [Compose configuration and mounts](deployment/compose-configuration-mounts.md).

以 [MLSettings](../bootstrap/ml_config.py)、[IngestionSettings](../bootstrap/ingestion_wiring.py)
及實際部署宣告為準。表中是 Python 預設值；Compose／K8s 可明確覆寫，production
必須提供核准值。`.env` 不會被所有 Python entrypoint 自動載入；Compose 使用
`--env-file`，直接執行 CLI 則須先配置該程序的環境。

首次安裝可用 [Interactive Setup](deployment/interactive-setup.md) 的 `ml-system init`。
對既有本地 Reference 或 Hybrid PostgreSQL volume 升級時，請先執行唯讀 preflight
（`python -m scripts.verify_local_upgrade`）並依
[Existing local application volume](deployment/postgresql-identity-cutover.md#existing-local-application-volume)
完成角色註冊與 migration，再啟動應用服務。

### Hybrid Enterprise Compose

Use `.env.ml.hybrid`, `compose.ml.external-mlflow.yaml`, optional `compose.ml.catalog.yaml`,
then `compose.ml.hybrid.yaml`. The Wizard records `ML_HYBRID_PROJECT`, `ML_RUNTIME_ROOT`,
`ML_FRONTEND_PORT`, `ML_FRONTEND_CONTRACTS_ROOT` and the approved immutable image.
The Hybrid wizard defaults to `var/hybrid-contracts`, separate from the shared application
runtime at `var/hybrid`. Use a separate contract output root on reinitialization; existing
bundles stay in their original directory.
Hybrid generates independent PostgreSQL bootstrap, migrator, runtime and Identity
credentials plus broker and Redis passwords. Private role JSON carries only the role's
connection strings. Dataset Build uses `ML_DATASET_BUILD_CPUS` and
`ML_DATASET_BUILD_MEMORY`, plus a PostgreSQL active-actor view reader and a read-only
snapshot mount.
Only Web publishes a loopback port. See the [Hybrid Quick Start](deployment/hybrid-enterprise-compose-quickstart.md)
for the complete input inventory and credential consumers.

它產生既有 profile／schema，並明確處理覆寫、備份與 private file permissions。

## Profile 與設定層

[Enterprise build portability](deployment/enterprise-build-portability.md) 記錄 Compose 的建置映像覆寫、proxy 及 BuildKit CA secret。這些輸入在建置階段使用。

| 場景 | 設定來源與執行邊界 |
| --- | --- |
| 本機 demo | `MLSettings` 的 dev 預設；SQLite／local tracker；不是 release 資格 |
| 參考 Compose | [compose.ml.yaml](../compose.ml.yaml)；明確設定 dev、內建 DB／MLflow／broker；[產生器](../scripts/create_ml_env.py) 只產生此 profile 的私有環境檔 |
| 外部服務 VM | 獨立 [production Compose](../compose.ml.external-mlflow.yaml) 與 [.env 範例](../.env.ml.production.example)；[Day-1 手冊](deployment/day1-deployment-runbook.md) 定義 public host paths／ports／資源及 private role JSON |
| K8s | [profile 索引](../deploy/k8s/README.md)、[共用 ConfigMap](../deploy/k8s/base/configmap.yaml) 與各 overlay；[Kubernetes Day-1](deployment/kubernetes-day1-deployment.md) 定義 Production 私有輸入、準備流程及資料來源／EBM policy 的驗證限制；Pod identity 由 Downward API 注入 |

`production` image 的 [entrypoint](../bootstrap/deployment_entrypoint.py) 要求
`ML_RUNTIME_ROLE`、絕對路徑 `ML_RUNTIME_CONFIG_FILE`，並在 exec 前載入每個 role
允許的私有欄位。Role 可為 migrate、management、relay、supervisor、control、gateway、
ingestion-worker、dataset-build-worker、operator、serving；ingestion-worker／dataset-build-worker／operator 的 ML 組裝角色為 management。
它不等同下表的 `ML_DEPLOYMENT_ROLE`。Private JSON 必須是該 UID 擁有的 regular file、
mode `0400` 或 `0600`，最多 64 KiB，路徑不經 symlink、拒絕重複及未允許 keys。
不要用環境變數預先注入同一組受保護連線／認證欄位來繞過 loader。

Production 強制 `prod`、MLflow、`postgresql+psycopg://`（Serving 無 App DB）、完整
40-hex source SHA 與 `sha256:<64 hex>` image manifest digest。MLflow URI 必須 HTTPS，
`ML_TRACKING_URI` 與 `MLFLOW_TRACKING_URI` 完全一致，提供
`MLFLOW_TRACKING_SERVER_CERT_PATH` 的有效 CA 並保持 TLS 驗證。Writer／reader
分別使用完整 Basic pair 或 token，且身份必須不同；角色欄位矩陣見 Day-1 手冊。
K8s Serving 的 private reader 由其專用 role 載入。

`docker compose exec`／`kubectl exec` 不繼承 PID 1 啟動後才載入的私有環境。
需要 secrets 的維護命令必須經過 role entrypoint；VM 使用手冊的 `compose run`，
K8s 使用受限 operator／既有驗收 helper，不能裸跑 CLI 當作等價操作。

## MLSettings 全部環境鍵

| 環境鍵 | Python 預設 | 用途／限制 |
| --- | --- | --- |
| `ML_DEPLOYMENT_ROLE` | `management` | management／relay／supervisor／runner／control／serving／gateway |
| `ML_DATABASE_URL` | `sqlite:///./var/ml.db` | App DB；非 dev 除 Serving 外須 PostgreSQL；production private file |
| `ML_MODEL_ENVIRONMENT` | `dev` | dev／staging／prod；Approval 必須匹配部署環境 |
| `ML_TRACKER_BACKEND` | `local` | local／mlflow；非 dev 必須 mlflow |
| `ML_TRACKING_URI` | `http://localhost:5000` | MLflow endpoint；不會自行替換 Compose 內建服務 |
| `ML_ARTIFACT_ROOT` | `var/artifacts` | Local tracker／materialization 路徑；K8s cache 與 durable artifacts 的用途見 Storage 手冊 |
| `ML_DATASET_ROOT` | `var/datasets` | 不可變註冊資料集，須持久保留 |
| `ML_EXECUTION_ROOT` | `var/executions` | execution／checkpoint／receipt／guardian／local Serving 證據；不可因 lease 過期刪除 |
| `ML_RABBITMQ_URL` | `amqp://guest:guest@localhost:5672/` | 開發值；production private file |
| `ML_QUEUE_NAME` | `ml.training.v1` | Worker 與 Relay 必須使用同一拓撲 |
| `ML_TRAINING_TIMEOUT_SECONDS` | `300` | compute timeout；正整數 |
| `ML_QUEUE_TIMEOUT_SECONDS` | `600` | queue deadline；正整數 |
| `ML_CANCEL_GRACE_SECONDS` | `5` | 停止寬限；正整數，不取代 physical stop proof |
| `ML_HEARTBEAT_SECONDS` | `2` | heartbeat 間隔；正整數 |
| `ML_STALE_AFTER_SECONDS` | `15` | stale threshold；嚴格大於兩個 heartbeat 間隔 |
| `ML_IDEMPOTENCY_RETENTION_SECONDS` | `86400` | Training key 有效期及 Worker Redis ACK snapshot TTL；不是 artifacts／Job 留存期 |
| `ML_MAX_PENDING_JOBS_PER_TENANT` | `100` | 每租戶非終態 Training admission 上限；正整數 |
| `ML_ACK_TIMEOUT_MS` | `1800000` | 嚴格大於 `1000 × (training_timeout + cancel_grace + 120)` |
| `ML_IMAGE_DIGEST` | `unqualified-development` | 非 dev 須真實 sha256 manifest digest；不是 Docker config image ID |
| `ML_CODE_REVISION` | `development` | 非 dev MLSettings 接受 40-hex SHA 或 sha256 digest；production entrypoint／K8s Serving 僅接受 40-hex SHA |
| `ML_EBM_QUALITY_POLICY_JSON` | 空字串 | 核准的 reference workload policy；空值拒絕品質核准，不會阻止成功 fit；格式見 [workload validation](workload-validation.md) |
| `ML_SERVING_BACKEND` | `local` | local／kubernetes；切換時依 Serving 手冊重新核准部署 |
| `ML_SERVING_NAMESPACE` | 空字串 | kubernetes backend 必須明確指定合規 namespace |
| `ML_SERVING_IMAGE_REPOSITORY` | 空字串 | kubernetes backend 必須指定 repository，runtime digest 來自凍結 DeploymentSpec |
| `ML_TRAINING_BACKEND` | `local` | local／pod；兩種 backend 皆由 Worker dispatch、Control stale takeover |
| `ML_TRAINING_NAMESPACE` | 空字串 | pod backend 的 supervisor／control 必填 |
| `ML_TRAINING_POD_NAME` | 空字串 | 同上，由 Downward API 提供 |
| `ML_TRAINING_POD_UID` | 空字串 | 同上，固定 Pod incarnation，不以 Pod name 取代 |
| `ML_TRAINING_CONTAINER` | 空字串 | 同上，supervisor／control |

Queue 與 compute／finalization deadline、broker ACK timeout、Taskiq drain 與 Pod
`terminationGracePeriodSeconds` 各自生效。Admission 凍結總 deadline 為建立時間加
queue 與 training budget；調大 broker ACK 不會延長 fit。更動 budgets 時必須同時
檢查 broker／Taskiq／guardian／Pod 的界線；不可把單一設定當成全域 timeout。
PostgreSQL runtime engine 目前固定使用 pool timeout 5 秒、connect timeout 5 秒、
lock timeout 5 秒及 statement timeout 15 秒（`src/infrastructure/persistence/ml_database.py`）；
這些是程式設定，不是新增環境變數或整體交易／shutdown 的時間保證。SQLite 使用既有交易序列化契約。

## 其他 ML／Serving／Identity 設定

`ML_GATEWAY_IDENTITY_PREFIX` is optional. It advertises three origin-relative
Identity links in Gateway `GET /api/v1/platform/info`. Set it only after configuring
the proxy's exact login, me and logout routes to Management. For example,
`/inference/identity` works with the
[HTTPS proxy example](ml-runbook.md#https-proxy-and-identity).
The Gateway keeps its configured ASGI root path for its own docs and prediction links.

| 鍵／常數 | 現行值／來源 |
| --- | --- |
| `ML_REDIS_URL` | Worker Python 預設 `redis://localhost:6379/0`；production private file；僅 technical ACK snapshot |
| `APP_IDENTITY_DATABASE_URL`、`APP_JWT_SECRET` | ML Gateway／Serving 各自使用受限 PostgreSQL session view 登入；production private file；JWT secret 至少 32 bytes。各角色見 [切換手冊](deployment/postgresql-identity-cutover.md#runtime-credential-inventory) |
| `APP_JWT_ISSUER`、`APP_JWT_AUDIENCE` | 預設 `backend`、`backend-api`；須與 Identity 相符 |
| `APP_MONGO_URI`、`APP_MONGO_DATABASE` | 僅通用 MongoDB 功能使用，須安裝 `mongo` extra；預設資料庫 `backend` |
| `ML_DEPLOYMENT_SPEC_PATH`、`ML_DEPLOYMENT_SPEC_DIGEST` | Controller 提供，Serving 啟動必需；不是 client 可指定的模型位置 |
| `ML_SERVING_EXECUTION_DIRECTORY`、`ML_SERVING_POD_UID` | 分別由 local executor／K8s Downward API 提供實體身份 |
| `ML_WAIT_FOR_SCHEMA` | K8s init 在值為 `true` 時最長等待 240 秒、每 2 秒查 schema；migrate／Serving 不使用此等待來建立資料表 |
| `MLFLOW_TRACKING_USERNAME`／`MLFLOW_TRACKING_PASSWORD`／`MLFLOW_TRACKING_TOKEN` | private writer Basic pair 或 token；Serving entrypoint 將其獨立 reader 映射到 MLflow client 使用的欄位 |
| `ML_SERVING_MLFLOW_USERNAME`／`ML_SERVING_MLFLOW_PASSWORD`／`ML_SERVING_MLFLOW_TOKEN` | private reader Basic pair 或 token；role 最小權限見 Day-1 矩陣 |
| `ML_MLFLOW_WRITER_*`、`ML_MLFLOW_READER_*` | External／Hybrid 動態身分寫入對應的 private role JSON。公開 dotenv 的 `ML_MLFLOW_WRITER_DIR` 與 `ML_MLFLOW_READER_DIR` 只指定掛載來源。Exchange CA 與 tracking CA 分開管理。[動態憑證與權限矩陣](deployment/dynamic-mlflow-authentication.md#external-and-hybrid-compose-enrollment) |
| `ML_PREDICTION_TIMEOUT_SECONDS` | [Serving](../bootstrap/ml_serving.py) 預設 `5` 秒；bounded executor 固定 capacity 2；逾時不代表底層計算已停止 |
| Gateway HTTP timeout／connection pool | [Gateway](../bootstrap/ml_gateway.py) 固定 10 秒／32 connections；不是前一列的設定 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 未設定則不建立 OTLP exporter；[telemetry](../bootstrap/ml_telemetry.py) 明確啟動，需 observability extra |

通用 Backend 的 `APP_*`、Identity、Taskiq 及 HTTP 設定另見
[Developer Guide](developer-guide.md) 與 [bootstrap/config.py](../bootstrap/config.py)。
實際 [Settings](../src/config/settings.py) 使用 `APP_` prefix 並讀取 `.env`；ML
Management 要求 `APP_IDENTITY_ENABLED=true`、`APP_IDENTITY_DATABASE_URL` 及 JWT。ML profiles 設定
`APP_TASK_BACKEND=disabled`，不以通用 Backend 的 memory jobs 代替 durable Training。
VM host 路徑／資源／ports 等 Compose interpolation 鍵見 production `.env` 範例；
image targets／版本見 [Runtime 相容性](ml-runtime-compatibility.md)。這些不是額外的
`MLSettings` 欄位；請核對渲染後 profile，不只核對 host shell。

## IngestionSettings 與 Raw Snapshot

| 環境鍵 | Python 預設 | 驗證／用途 |
| --- | --- | --- |
| `ML_INGESTION_ENABLED` | `false` | Management 是否組裝 Ingestion；接受 true／false／1／0 |
| `ML_DATABRICKS_ENABLED` | `false` | 啟用 Databricks adapter；同上；啟用時必須提供兩個核准設定檔 |
| `ML_DATABASE_URL` | `sqlite:///./var/ml.db` | 與 App DB 相同；schema 由明確 migration 建立 |
| `ML_RAW_SNAPSHOT_ROOT` | `var/raw-snapshots` | Worker 與 DatasetBuilder 共用相同持久 root |
| `ML_INGESTION_FILE_ROOTS_JSON` | `{}` | server-side approved roots；最多 128 entries／64 KiB，拒絕重複 keys |
| `ML_INGESTION_LEASE_SECONDS` | `30` | 秒，`0 < value <= 3600` |
| `ML_INGESTION_RETRY_DELAY` | `1` | 秒，`0 <= value <= 300` |
| `ML_INGESTION_MAX_ATTEMPTS` | `3` | 整數 1–100 |
| `ML_INGESTION_RECONCILE_LIMIT` | `10` | 整數 1–1000 |
| `ML_INGESTION_QUEUE_TIMEOUT` | `600` | 秒，`0 < value <= 86400` |
| `ML_INGESTION_MAX_PENDING` | `100` | 整數 1–100000 |
| `ML_INGESTION_POLL_SECONDS` | `1` | 秒，`0 < value <= 300` |
| `ML_DATABRICKS_CONNECTIONS_FILE` | 未設定 | 絕對路徑 approved connection mapping；開啟 adapter 必填 |
| `ML_DATABRICKS_SOURCES_FILE` | 未設定 | 絕對路徑 approved templates mapping；開啟 adapter 必填 |

Duration 必須有限。Connection／template 不接受 HTTP caller 自選；OAuth secret file
或 allowlisted access-token env、fixed Delta version、SQL／型別與 bytes／records 預算
詳見 [Databricks 手冊](databricks-ingestion-runbook.md)。SourceDefinition 的 row／byte／
timeout 上限與上述 Worker 設定不同；請求只能縮小核准預算。Ingestion durable
idempotency 不套用 Training 的 86400 秒 TTL。

Builder 必須使用相同 tenant／App DB／Raw root／Dataset root 與受信任 operator UID，
以 snapshot ID／manifest digest 解析已發布資料，輸出 immutable DatasetVersion 與 receipt。
它不輪詢來源、不啟動訓練、不核准模型；[builder discovery and submission](ml-runbook.md#dataset-build-jobs)。

## Runtime source management

Databricks initialization supports connection-only setup. Authorized operators
register immutable, policy-governed source versions through the Management API.
Workers resolve exact SQL catalog definitions at execution. Legacy templates
and worker-only credentials retain their existing contracts.
See [runtime source management](runtime-source-management.md) for permissions,
lifecycle behavior and separate external qualification requirements.

## Governed metadata discovery

Opt-in Management discovery uses a dedicated Databricks identity and independent
ml:catalog:read grants. Ingestion clients can browse currently eligible registered
sources through available-sources. See [configuration, APIs and limits](runtime-source-management.md#governed-runtime-metadata-discovery).
External Databricks qualification and production approval remain separate.


## Dataset lineage schema

No new environment variables or secret mounts are required. Existing ML database, dataset root,
execution root and raw snapshot root retain their meanings. Apply additive migration
`0008_dataset_lineage` before starting upgraded Management/Builder roles; it follows 0007.
New receipts are bounded to 64 KiB and stored in the existing App DB. Existing dataset records
remain unchanged and missing SQL provenance stays incomplete. See
[upgrade, rollback and permissions](ml-runbook.md#dataset-discovery-and-lineage).

## Role startup and operation dependencies

The production entrypoint supports `ML_RUNTIME_HOME_ROOT` as an absolute,
owned, nonsymlink root for its `runtime-homes/<role>` directory. The default is
`ML_EXECUTION_ROOT`. The independent Production Kubernetes profile sets it to
`/tmp` and retains the durable execution root. See its [private preparation
and operator inputs](deployment/kubernetes-production-foundation.md#prepare-privately).

Production reads credentials from the role's private JSON. The process checks
its built source revision and creates an owned mode-0700 HOME under the approved
execution root before executing the role command. Existing dataset and execution
records remain subject to their normal ownership and digest checks. Kubernetes
init reads projected inputs and gives the runtime a private copy.

| Role | Reference Compose startup gate | Operation dependencies and private access | Storage and readiness |
| --- | --- | --- | --- |
| Migrate | PostgreSQL healthy | Application SQL migration principal | Writable execution HOME in production. Successful exit gates applicable roles. |
| Management | Migration succeeded, Identity healthy | SQL and Identity. Ingestion or Databricks configuration is required by enabled features. | Dataset metadata and optional source mounts. Ready checks SQL schema and Identity. |
| Relay | Migration succeeded, RabbitMQ healthy | SQL outbox and RabbitMQ confirmed publish. | Writable production HOME. Observe relay progress and publication outcomes. |
| Supervisor | Migration succeeded, RabbitMQ healthy | SQL claim and evidence, RabbitMQ, Redis terminal-ACK snapshot, optional MLflow writer; verified artifact retrieval for evaluation. | Writable execution/cache storage, readable dataset. Worker startup and disposition logs report progress. |
| Control | Migration succeeded | SQL, Identity for spawned Serving, MLflow writer reconciliation and separately scoped Serving reader where used. | Writable execution/cache storage. Inspect each lane's progress and in-flight events. |
| Gateway | Control started for shared network, Identity healthy | SQL route and Identity, direct HTTP to selected Serving. | Ready checks SQL schema and Identity. Per-model readiness applies at request time. |
| Serving | Spawned by Control or an approved Kubernetes Deployment | Identity and verified artifacts. An uncached MLflow bundle uses the scoped reader. | Private runtime HOME/cache. Ready means the deployed model has been loaded and verified. |
| Ingestion Worker | Migration succeeded when enabled | SQL and only the approved source adapters and credentials for that role. | Reads configured input and publishes to the raw snapshot root. Check worker health separately. |
| Dataset Build Worker | Migration succeeded, Identity healthy when enabled | SQL, Identity subjects, approved Raw Snapshots. | Read-only raw inputs, writable dataset and execution storage. Observe job progress. |
| Operator | Explicit invocation | Only the credentials required for the selected maintenance or qualification action, with distinct writer and reader identities. | Isolated operator inputs, private HOME and approved report destination. |

The external Compose profile uses operator-provisioned services. Verify actual
connectivity separately. Kubernetes init waits for the applicable schema, then
workload probes observe their own readiness. Reference Compose acceptance starts
bundled MLflow explicitly and waits for health. Ordinary Management, Gateway,
Supervisor, Relay and Control startup does not wait for a tracking health gate.

The production Supervisor checks the dataset path for read and traversal
access. Dataset Build also requires a writable directory. If a dataset root
has not been published yet, bootstrap checks its nearest existing ancestor
and leaves creation to the publisher. Linked and non-directory paths fail
closed. Gateway and Relay have no dataset or artifact checks. Control resolves
dataset and artifact access when reconciling work so storage faults do not
become process-wide startup prerequisites. Serving checks its artifact root
when materializing a model. A verified cache hit uses read access. A cache
miss requires writable staging before requesting remote artifact bytes.

## External MLflow network contract

MLflow consumers validate their endpoint and local HTTP timeout without contacting
the server. Production requires HTTPS, matching SDK tracking and registry aliases,
and the approved CA file. Non-MLflow roles can initialize without this network configuration. A configured `REQUESTS_CA_BUNDLE` or `SSL_CERT_FILE` must
select the same path. Tracking proxy inputs are the standard upper- or lowercase
HTTP, HTTPS, ALL and NO proxy keys with matching aliases if both are supplied.
Use the external Compose profile's `ML_EXTERNAL_HTTP_PROXY`,
`ML_EXTERNAL_HTTPS_PROXY`, `ML_EXTERNAL_ALL_PROXY` and `ML_EXTERNAL_NO_PROXY`
for explicit proxy selection. This production contract accepts HTTP(S) proxy URLs
without inline credentials. Kubernetes can supply the approved inputs through
the runtime ConfigMap. Use separate qualification for site routing and CA trust.

The MLflow SDK helper and reader qualification receive only approved network
settings, the scoped MLflow identity and the process settings needed to start
Python. Helpers use a private HOME and disable netrc, alternate MLflow auth
providers, cloud credential discovery inputs, SDK retries and HTTP redirects.
Production artifact operations require an implicit-authority
`mlflow-artifacts:/...` URI provided by the approved tracking store. Serving
uses its dedicated reader and receives no tracking writer credentials. Internal
Gateway and Serving probes continue to use direct HTTP.

## Deadline and shutdown reference

| Operation and source | Default / unit | Deadline and expiry |
| --- | --- | --- |
| Queue admission, SQL Training | `ML_QUEUE_TIMEOUT_SECONDS` 600 s | Persisted wall-clock eligibility from submission. Control resolves an unstarted queued job after expiry. |
| Training compute, executor/guardian | `ML_TRAINING_TIMEOUT_SECONDS` 300 s | Fit-specific elapsed/CPU enforcement depending on adapter, also bounded by the original SQL wall-clock deadline. Stop requires physical evidence. |
| Total training and finalization, SQL Training | Queue + training budgets | Original admission wall-clock deadline. Control retains reconciliation responsibility. Remote work can remain ambiguous. |
| Ownership, Supervisor | Heartbeat 2 s, stale threshold 15 s | `ML_HEARTBEAT_SECONDS` and `ML_STALE_AFTER_SECONDS`. The latter exceeds two heartbeats. Takeover remains fenced. |
| Cancellation, execution adapter | `ML_CANCEL_GRACE_SECONDS` 5 s | Physical stop uses adapter-specific verification. Expiry alone provides no stop evidence. |
| Broker ACK and deferral, Worker and Outbox | `ML_ACK_TIMEOUT_MS` 1,800,000 ms; deferral uses stale threshold | ACK timeout governs broker delivery. Durable deferral preserves the original command. Control reconciles ownership independently. |
| Taskiq Worker | Compose and Kubernetes base task wait 330 s; Pod Training overlay task wait 60 s and shutdown bound 90 s | Starts at Worker drain. Container grace can expire first. No transport result follows from a shutdown timeout. |
| MLflow helper | HTTP request 5 s maximum; 12 s metadata and history observation, 30 s artifact and metric/parameter batch writes | A shorter remaining job deadline wins. Local subprocess is reaped on expiry. The server might already have committed. |
| SQL runtime engine | 5 s pool/connect/lock; 15 s statement and TCP user timeout | Limits apply to individual actions. Multi-step readiness and transactions have multiple actions. |
| Gateway HTTP and Local readiness | 10 s HTTPX; 2 s local probe | HTTP client operation timeouts. Route and runtime ownership checks still apply. |
| Catalog Discovery (remote metadata) | Provider 90 s hard deadline; Discovery SQL 80 s socket/statement budget; Nginx 110 s read; Browser 130 s total / 110 s attempt (max 2 attempts, 95 s min remaining for auto-retry); capacity 2 per Management process | Fixed defaults (not caller-supplied). Local `/api/v1/catalog/connections` retains 30 s Nginx / 8 s browser read defaults. Databricks Ingestion retains its 10 s SQL socket timeout cap. Capacity releases only after confirmed child + pipe-reader cleanup. |
| Production Kubernetes Gateway drain | 30 s Uvicorn graceful shutdown; 45 s Pod termination grace | Independent Deployment, singleton by default. The wait applies to in-flight HTTP tasks and is separate from per-operation dependency timeouts. |
| Serving inference | `ML_PREDICTION_TIMEOUT_SECONDS` 5 s | Finite positive timeout checked before model loading. Physical capacity remains owned until the work finishes. |
| Serving rollout | Local startup 60 s; Kubernetes Deployment progress 180 s | Observation or rollout expiry invokes existing fencing. Capacity release requires verified stop. |
| Orchestrator grace | Compose Worker 40 s, Control 45 s; K8s base 360 s; generated Serving 40 s | Grace begins at termination. Forced process exit remains a fallback under PR-D recovery. Preserve outbox, journal and ownership evidence. |
| Kubernetes probe | Management/Gateway readiness 5 s; generated Serving probe default 1 s | Probe failures affect readiness/liveness according to manifest thresholds. Neither expiry nor a failed probe grants capacity. |

Use [lifecycle diagnostics](runtime-observability.md) to distinguish managed
drain from interrupted shutdown. Application deadlines do not extend on restart.

## Native EBM build profile

| Budget | Builder 2.0.0 |
| --- | ---: |
| Aggregate raw input | 16 MiB, 50,000 rows, 32 snapshots |
| Exact native JSONL line including newline | 4,096 bytes |
| FDC trace groups, selected Lots | 280 groups, 10 Lots |
| Observations per trace | 1,024, within the aggregate row budget |
| Native wafer rows | 512 |
| Canonical serialized records and version header | 8 MiB |
| Materialized feature array | 15,998,976 bytes at 512 samples |
| Cooperative build window | 120 seconds |

These fixed budgets apply after ingestion and to the explicit native version.
Builder 1.0.0 retains its canonical-record budget. The worker deployment
continues to use its existing 2 GiB limit. The native worker checks time and
ownership at stage boundaries. Numeric operations can run between checkpoints.
The SQL lease/deadline fence and current authorization still govern catalog
publication. Use bounded source predicates to partition at complete Lot
boundaries.


## Kubernetes Production site inputs

The private Production site schema requires explicit ingress and DNS peers
in `network`, target dependency peers and TCP ports in `egress`,
`admission.images` for approved immutable Serving releases, and a unique
`migration_execution`. The optional `ha` settings allow one or two replicas
for Management and Gateway. See the
[Production foundation procedure](deployment/kubernetes-production-foundation.md)
and [Production Operations](deployment/kubernetes-production-operations.md).
