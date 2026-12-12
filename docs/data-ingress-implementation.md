# Data Ingress 實作與操作指南

Deployment configuration paths, shared runtime storage and policy updates are documented in [Compose configuration and mounts](deployment/compose-configuration-mounts.md).

File Batch and Databricks SQL Warehouse acquisition share the same bounded
batch and snapshot contracts. See the [Databricks runbook](databricks-ingestion-runbook.md)
for credentials and environment-specific qualification.

## 1. 範圍與邊界

批次資料流程：核准的 Source Definition → 有界 JSONL 擷取 → 私有 Staging → 不可變 Raw Snapshot → SQL metadata／可恢復的 Ingestion Job。HTTP 接受工作後回覆 202，實體檔案讀取由另一個 SQL polling worker 程序執行。

Raw Snapshot 是來源資料的取得證據，**不是** 已核准的 Training DatasetVersion 或模型訓練成果。成功發布不會建立 Dataset Catalog version，也不會啟動 Trainer。後續 Raw-to-Feature 必須由獨立、版本化且經核准的 Dataset Builder 處理。

原有 `DatasetCatalog`、`FileDatasetSource`與既有 workload-specific 匯入契約保持既有職責。`ModuleExports.datasets`／`ExportSource` 是 Data Egress，不作為 Ingress 註冊介面。新增來源也不修改 `TrainingService`、`TrainingSupervisor`、Trainer、Serving 或 MLflow 治理流程。

The adapter registry resolves approved implementations and versions. The Worker
uses that adapter and private staging before publishing the Raw Snapshot.
[The lineage diagram](diagrams/ml-system-c4/11-c4-data-ownership-lineage.svg)
shows publication and the explicit downstream build path.

## 2. 程式位置與 Port ownership

| 位置 | 已實作責任 |
| --- | --- |
| `src/domain/ingestion/{models,errors,states}.py` | Immutable DTO、Source／Job／Snapshot identity、有界資源、不變量、安全錯誤與合法狀態轉移 |
| `src/application/ingestion/ports.py` | 使用案例消費的 `BatchSourceAdapter`、`BatchStager`、`SourceResolver`、`SourceAdapterResolver`、`RawSnapshotPublisher`、`IngestionJobRepository` Protocol |
| `src/application/ingestion/registry.py` | `ApprovedSourceAdapterRegistry`；重複、未知版本或未支援能力一律拒絕，初始化後為唯讀 Mapping |
| `src/application/ingestion/service.py` | 授權、Source resolution、凍結有效預算、Idempotency、查詢／取消／結果 metadata |
| `src/application/ingestion/supervisor.py` | Worker orchestration、合作式期限／取消檢查、Publication Intent、重試與對帳 |
| `src/infrastructure/ingestion/adapters/file_batch.py` | `FileBatchAdapter`；approved root／relative file 的 FD 擷取、變動檢查及來源 digest |
| `src/infrastructure/ingestion/storage/{jsonl,raw_snapshot_writer}.py` | JSONL 驗證、串流 Staging、Digest、Linux 原子 no-replace 發布、Reader／metadata 驗證與保守 cleanup |
| `src/infrastructure/ingestion/persistence/` | Source Definitions、獨立 Ingestion SQL queue／Attempts／Idempotency／Raw Snapshot catalog |
| `src/api/ingestion/{schemas,routers}.py` | 嚴格 HTTP envelope、安全 metadata 回應；不執行擷取 |
| `bootstrap/ingestion_wiring.py` | 建構 approved roots、File Adapter／Validator、Registry、儲存與使用案例；接受顯式額外 registrations |
| `bootstrap/ingestion_cli.py` | 明確的 Source 管理、SQL worker 與 cleanup 操作入口 |
| `migrations/versions/0006_ingestion.py` | 獨立 Ingestion tables；由 migration 明確套用，不在 API startup 自動建表 |

Application 擁有其消費的 Port。Infrastructure 以 structural typing 滿足 Protocol，不 import Application workflow implementation；跨層傳遞純 DTO，不回傳 DataFrame、cursor、SDK client 或其他 vendor object。

核心 Batch 方法為 `acquire(extraction, control) -> StagedBatch`。`BatchExtraction` 包含 server-approved `SourceDefinition`、固定 execution identity 與有效 `ExtractionLimits`。Adapter 可以將有界 `Iterable[bytes]` 傳給 `BatchStager.stage()`，不必將整個來源載入記憶體。

## 3. 啟用與初始設定

以下範例使用既有開發環境；正式 DB／Filesystem／程序權限須另行資格驗證。

```sh
export ML_INGESTION_ENABLED=true
export ML_DATABASE_URL=sqlite:///./var/ml.db
export ML_INGESTION_FILE_ROOTS_JSON='{"inbox":"/srv/approved-ingress"}'
export ML_RAW_SNAPSHOT_ROOT=/srv/raw-snapshots

python -m bootstrap.ml_cli migrate
```

`ML_INGESTION_ENABLED` 控制 Management API 是否選入 Ingestion capability。預設不啟用；通用 `server.py` 的預設能力不會因此改變。明確執行 `bootstrap.ingestion_cli` 不會啟動 HTTP server。

| 設定 | 預設 | 用途 |
| --- | --- | --- |
| `ML_DATABASE_URL` | `sqlite:///./var/ml.db` | 既有 Database convention；開發 SQLite／目標 PostgreSQL |
| `ML_RAW_SNAPSHOT_ROOT` | `var/raw-snapshots` | 核准的私有 staging／published store |
| `ML_INGESTION_FILE_ROOTS_JSON` | `{}` | server-side `root_key -> approved directory` Mapping |
| `ML_INGESTION_LEASE_SECONDS` | `30` | SQL attempt ownership lease |
| `ML_INGESTION_RETRY_DELAY` | `1` | 有界次數重試的 exponential backoff 基數，秒 |
| `ML_INGESTION_MAX_ATTEMPTS` | `3` | 總 acquisition attempts 上限，包含第一次 |
| `ML_INGESTION_RECONCILE_LIMIT` | `10` | 自動 publication reconciliation takeover 上限 |
| `ML_INGESTION_QUEUE_TIMEOUT` | `600` | Queue deadline 預算，秒 |
| `ML_INGESTION_MAX_PENDING` | `100` | 每租戶非終態 backlog 上限 |
| `ML_INGESTION_POLL_SECONDS` | `1` | Worker polling interval |

Worker 與管理程序必須使用同一 SQL DB、相容 Registry、同一 `root_key` 定義及同一 Raw Snapshot store。變更 `root_key` 的實體目錄是部署治理變更，不能用於偷偷改變既有 Source version 的語意。重現性要求較高的 File Source 應釘選 `expected_sha256`，並保留可讀的來源版本。

## 4. Source Definition 的生命週期

Adapter type（例如 `file@1`）、Source Definition（例如 `tenant-a/events@v1`）與 execution attempt 是不同 identity。HTTP 只選已核准的 Source ID／Version，不提供檔案路徑或連線資訊。

準備完整的 operator-owned JSON，例如：

```json
{
  "source_id": "events",
  "version": "v1",
  "tenant_id": "tenant-a",
  "adapter_type": "file",
  "adapter_version": "1",
  "configuration_json": "{\"root_key\":\"inbox\",\"relative_path\":\"events.jsonl\"}",
  "limits": {
    "max_bytes": 16777216,
    "max_records": 100000,
    "max_line_bytes": 1048576,
    "timeout_seconds": 30
  },
  "data_format": "jsonl",
  "schema_version": "raw-json-object-v1",
  "allowed_actor_ids": ["scientist"]
}
```

`configuration_json` 是包含 JSON object 的字串；File v1 只允許 `root_key`、`relative_path` 與可選的 `expected_sha256`（64 位 lowercase hex）。實體根目錄來自 Bootstrap Mapping，不寫進 HTTP 請求或結果 Manifest。`allowed_actor_ids` 為空 tuple／list 時允許該租戶具備操作權限的 actor；有值時逐一核對 actor ID。

```sh
python -m bootstrap.ingestion_cli register-source \
  --definition-path /path/to/approved-source.json --tenant-id tenant-a

python -m bootstrap.ingestion_cli disable-source \
  --tenant-id tenant-a --source-id events --source-version v1

python -m bootstrap.ingestion_cli enable-source \
  --tenant-id tenant-a --source-id events --source-version v1
```

這是受信任的部署／operator 操作，不是公開 Source creation API。註冊要求 `ml:source:manage`；同 tenant／ID／version 的內容不可替換，identical re-registration 才可冪等返回。來源設定、limits 與 actor grants 的變更須用新 version；`enabled` 可明確停用／恢復，但重複註冊不會自動重新啟用。

Worker 在實際 acquisition 前重新驗證 tenant、enabled、current immutable configuration digest 與 actor grant。停用會阻止尚未取得資料的工作；已保存 Publication Intent 的工作只對帳既有取得證據，不會重新存取來源，也不以後來的來源變更取代已凍結候選。

## 5. HTTP 使用與授權

使用既有登入／Bearer Token 流程取得 actor，並在提交時提供 `Idempotency-Key`：

```http
POST /api/v1/ingestion/jobs
Authorization: Bearer <token>
Idempotency-Key: events-extraction-001
Content-Type: application/json

{"source_id":"events","source_version":"v1","max_bytes":1048576,"max_records":1000}
```

請求可縮小 `max_bytes`、`max_records`、`timeout_seconds`，不能放大核准預算；`max_line_bytes` 只由 Source Definition 決定。額外的 URI、path、SQL、adapter type、Python import、credentials、schema 欄位會被拒絕。

| 操作 | Endpoint | 授權／結果 |
| --- | --- | --- |
| 提交 | `POST /api/v1/ingestion/jobs` | `ml:ingest`；202、固定 Job ID／status URL／result URL |
| 工作 metadata | `GET /api/v1/ingestion/jobs/{job_id}` | `ml:ingest`、`ml:ingestion:read` 或 `ml:ingestion:operate`；同 tenant，owner 或 operator |
| 取消 | `POST /api/v1/ingestion/jobs/{job_id}/cancel` | `ml:ingestion:cancel` 或 `ml:ingestion:operate`；同 tenant，owner 或 operator |
| 工作結果 | `GET /api/v1/ingestion/jobs/{job_id}/result` | 只有 SQL 已提交 `PUBLISHED` 才返回 metadata；未完成為 409 |
| Snapshot metadata | `GET /api/v1/ingestion/snapshots/{snapshot_id}` | 同樣的 read／tenant／owner 規則 |

`ml:ingestion:operate` 不授權跨租戶操作。Source 管理權限也不隱含讀取別人 Job 的權限。公開結果不包含 `snapshot_ref`、私有 filesystem paths、`configuration_json`、owner tokens、credentials 或原始 rows；Dataset Builder 在應用邊界透過內部 Catalog／Snapshot Reader 取得並驗證內容。

Idempotency scope 為 tenant + actor + ingestion operation + key。相同 key、相同 normalized request 返回原 Job；不同 request 為 409。紀錄沒有短期自動過期機制：API 會先查 durable replay，再解析來源，因此已接受的相同請求不會因 Source 後來停用而建立另一個工作。不同 key 對同 Source/version 是不同 extraction，具有不同 Job／Snapshot identity。

## 6. Worker、狀態與完成條件

```sh
# 一次 claim／處理一個到期工作
python -m bootstrap.ingestion_cli work --once

# 處理指定工作；若尚未到 retry 時間或已有 owner，會返回 idle
python -m bootstrap.ingestion_cli work --once --job-id <job_id>

# 持續 polling；正式部署使用獨立受監督程序
python -m bootstrap.ingestion_cli work
```

SQL Job 本身就是本輪的 durable queue。提交交易保存 Job 與 Idempotency evidence；worker 以 row lock／CAS claim，SQLite 使用既有 `BEGIN IMMEDIATE`，PostgreSQL 路徑使用 row locking。沒有新增 RabbitMQ ingestion consumer、outbox relay 或 broker ACK；原有 Training 的 manual-ACK 流程保持不變。若後續接 AMQP，必須另定義 durable handoff／ACK 契約，不能從本輪測試推論已支援。

| 狀態 | 語意 |
| --- | --- |
| `QUEUED` | Durable acceptance，尚未開始 acquisition |
| `ACQUIRING` | 私有、可合作式取消的 Adapter 擷取及 staging |
| `VALIDATING` | 已保存 staged evidence，檢查及準備確切 Manifest |
| `PUBLISHING` | SQL 已持久保存不可替換的 Publication Intent |
| `PUBLISHED` | 已驗證 Raw Snapshot metadata、Job 終態及 Audit 在同一 SQL 交易完成 |
| `RETRY_WAIT` | 可重試 acquisition failure，等待 backoff |
| `NEEDS_RECONCILIATION` | 保留原 intent／staging／snapshot identity，尚待確定發布結果 |
| `FAILED`／`CANCELLED` | 發布前已確定的終態 |

只有 `PUBLISHED`、`FAILED`、`CANCELLED` 是 terminal。實作沒有額外 `REQUESTED`／`STAGING` Job state：前者併入接受交易，後者是 `ACQUIRING` 的私有取得階段。

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> ACQUIRING
  ACQUIRING --> VALIDATING
  VALIDATING --> PUBLISHING
  ACQUIRING --> RETRY_WAIT
  VALIDATING --> RETRY_WAIT
  RETRY_WAIT --> ACQUIRING
  PUBLISHING --> PUBLISHED
  PUBLISHING --> NEEDS_RECONCILIATION
  NEEDS_RECONCILIATION --> PUBLISHING
  QUEUED --> CANCELLED
  ACQUIRING --> CANCELLED
  VALIDATING --> CANCELLED
  RETRY_WAIT --> CANCELLED
  QUEUED --> FAILED
  ACQUIRING --> FAILED
  VALIDATING --> FAILED
  RETRY_WAIT --> FAILED
```

一旦 publication intent 的 SQL 交易成功，取消 API 回覆 409；它不刪除已發布資料，也不將不確定結果改成 `CANCELLED`。在這之前，queued/retry 工作可直接取消，active acquisition 由 control checks 觀察取消旗標並停止。取消與 intent commit 的競爭由 SQL row ownership／transaction 決定。

## 7. Publication、對帳與清理

穩定的 Snapshot ID 與 Job timestamp 在接受時建立。每次 claim 使用新 Attempt ID／owner token，所有後續 state writes 需核對目前 owner／attempt／lease。失效 owner 不能覆寫新 owner 的 state、intent 或結果。

發布順序：

1. Adapter 只寫私有 attempt staging，封存原始 bytes、SHA-256、size、record count 與 source revision。
2. Publisher 重新驗證 staging 並產生 exact canonical Manifest。
3. Repository 在 owner fence 下先保存完整 `PublicationIntent`，再允許 filesystem 發布。
4. Publisher 將完整候選寫入同 filesystem 的 private publication directory，fsync files／directory，使用 Linux `renameat2(RENAME_NOREPLACE)` 發布。
5. Reader 重新驗證 Manifest 與 data digest。Repository 在單一 SQL 交易提交 Raw Snapshot catalog row、`PUBLISHED` 和 Audit。
6. Durable terminal commit 成功後才清除 acquisition staging。

同一 identity 的 identical republication 返回已驗證的 Snapshot；不同內容或不同 Manifest 不能覆寫現有版本，即使目標是空目錄也不會 replace。SQL 與 filesystem 不是同一原子交易，也沒有跨系統 exactly-once 宣告。

**關鍵故障情境：檔案已發布，但 SQL finish 失敗。** Job 保留 exact intent，後續 owner 先 `lookup(tenant, snapshot_id, manifest_digest)`。既有資料通過驗證時補寫同一份 metadata／terminal state；若尚未發布則重用原 staged candidate。它不重新讀取 Source，不建立衝突的 Snapshot，也不依賴當前 Source 已啟用。即使 acquisition deadline 已過，publication reconciliation 仍需完成或升級人工處理。

Acquisition 預設最多三次 attempts，只有分類為 retryable 的安全錯誤才重試；來源變動、schema／digest 不合法等錯誤不假裝成功。自動 reconciliation 預設最多十次 takeovers；耗盡後保持 `NEEDS_RECONCILIATION` 與 evidence，不能因為停止自動重試就改成已確認 `FAILED`。此時需要 operator 檢查儲存健康度與既有 Snapshot；目前沒有公開 API 可重設這個 budget。

```sh
python -m bootstrap.ingestion_cli cleanup --minimum-age-seconds 86400
```

Cleanup 取得所有租戶的非終態 Job IDs（包含 lease 過期與 reconciliation budget 耗盡者），只清理超過保留時間、未被這些 IDs 保護的 private staging 與 `.publish-*` copies，不刪除 final snapshots、不跟隨 symlink。每個 namespace 每次最多處理 5,000 entries；以 Linux directory cookies、原子 cursor checkpoint 與 maintenance lock 保證多次程序啟動會持續前進。來源配置與 uncertain publication evidence 仍須保留，不能以刪除候選取代對帳。

## 8. Raw 格式、Manifest 與安全限制

File v1 與本機 Raw Store 支援 UTF-8 JSONL，每筆是 JSON object。檔案及記錄不可為空；拒絕空白行、non-object、duplicate keys、invalid UTF-8、NaN／Infinity／overflow、超出檔案／單行／筆數上限的資料。最後一筆不強制 newline。驗證後保留輸入原始 bytes，不做數值正規化、補值、欄位抽取、train/test split、Spectrogram 或 CDF 計算。

Raw Snapshot 採用 `manifest_version: raw-snapshot-v1`。欄位包含 snapshot／tenant、source ID／version／configuration digest、adapter type／version、source revision、data format／schema、content digest、size／count、Job timestamp／ID，以及 `part: {path: data.jsonl, sha256, size_bytes}`。Attempt identity 與 owner fencing 另存 SQL history／staging evidence；Job ID 是 Manifest 的穩定 producer／execution identity。Manifest 不包含 Source 配置或 secrets。

內部儲存布局為 `.staging/<tenant-digest>/<job-id>/<attempt-id>-<random>` 與 `published/<tenant-digest>/<snapshot-id>/`。路徑以 directory file descriptors 逐層開啟，拒絕 `..`、absolute/ambiguous relative paths、symlink components、FIFO 及其他 non-regular files。File Adapter 以開啟的 FD 比較讀取前後 device／inode／size／mtime／ctime，並可核對釘選 SHA-256；來源被截斷、增長或改寫會失敗，檔案 handles 可靠關閉。

本機 Publisher 的 no-overwrite 契約目前依賴 Linux `renameat2` 與同一 filesystem 的 rename／fsync 語意。不支援這個 primitive 時 fail closed；Object Storage、跨 filesystem 搬移、NFS／共享檔案系統 durability、power-loss 行為及 capacity/SLO 尚須獨立資格驗證。

期限與取消是逐 chunk／control check 的合作式機制，不能強制打斷已阻塞在 kernel／filesystem 的單一 read。需要嚴格 wall-clock kill、慢速遠端 mount 或 SDK 呼叫時，下一個 Adapter 必須使用可停止的獨立執行器或具明確 timeout 的 SDK，不能宣稱現有 File worker 已完成這類資格驗證。

## 9. 新增 Batch Adapter，不修改核心使用案例

1. 在 `src/infrastructure/ingestion/adapters/` 實作其 source-specific acquisition 與純 Source validator；不繼承 File Adapter，不加入 model-specific transformation。
2. 接收 Bootstrap 配置的連線／secret references／stager，實作 `BatchSourceAdapter.acquire()`，回傳具正確 tenant／execution／format／digest 的 `StagedBatch`。
3. 在 Bootstrap 用 `AdapterRegistration = (AdapterDescriptor, adapter, validator)` 明確註冊。`build_ingestion(..., additional_registrations=...)` 是已提供的 composition 接點，不接受 HTTP import strings。
4. 只有確實實作的 capability 才列入 descriptor；Registry 會拒絕未知 key、duplicate key、未知版本與未支援的 `incremental_extract`／`stream_consume`，不 fallback 到 File。
5. 加入同一個 Adapter Contract Suite，再跑模型無關的 Service／Recovery／API 與既有 ML regression。不要改 `IngestionService` 或 Job state machine 以辨識新 source type。

現有 `tests/ml/ingestion/test_ocp.py` 使用 File、獨立 Memory、獨立 Generated 三種來源，透過 test-side registration 跑相同的 staging、取消及完整 Job workflow。Memory／Generated 只存在測試，不是假裝已實作的外部整合。

## 10. Databricks and dataset builds

`DatabricksSQLBatchAdapter` uses the shared Batch Port, Registry and verified
JSONL publication. The worker resolves an approved connection with deployed
credentials and uses a pinned source revision and bounded extraction. Client
payloads cannot provide arbitrary SQL or endpoints. See the
[Databricks runbook](databricks-ingestion-runbook.md) for supported source and
authentication modes.

Dataset builds consume approved published snapshots and their manifest digests.
An authorized user submits an explicit durable job for the separate Dataset
Build Worker or invokes the authorized operator CLI. The output is an immutable
DatasetVersion and verified build receipt. See [build jobs](ml-runbook.md#dataset-build-jobs).
Streaming and automatic ingestion-to-build triggers are unsupported.

## 11. 驗證與操作交付

```sh
python scripts/check_boundaries.py
python scripts/check_ingestion.py
python -m pytest tests/ml/ingestion -q
python -m pytest tests/ml tests/test_boundaries.py -q
```

新增測試涵蓋 registry／DTO／permissions、real File FD／JSONL、原子發布與 collision、SQL ownership、失敗後恢復、獨立 worker subprocess／HTTP、三種 Adapter 的 OCP Contract。實際命令、版本與結果集中於 [實作狀態](implementation-status.md)，不在本指南複製逐次測試數。

PostgreSQL、Databricks、真實 credentials、目標 image／filesystem 若不可用，須標示 NOT VERIFIED。Ingestion SQL polling 不依賴 RabbitMQ；既有 Training broker 路徑的資格不因此自動提升。正式使用前仍需 retention／GC、resource profile、吞吐／延遲、migration／backup-restore、multi-host clock／lease 及故障注入的部署級驗證。

## Runtime source management

Databricks initialization supports connection-only setup. Manually enrolled
Oracle and S3 share the same immutable Source Catalog. Authorized operators
register provider-scoped source versions through the Management API. An explicit
dispatcher selects the approved policy for the adapter, and Workers recheck it
when resolving the exact SQL definition before acquisition. Legacy Databricks
templates, File Batch enrollment and worker-only credentials retain their
existing contracts.
See [runtime source management](runtime-source-management.md) for permissions,
lifecycle behavior and separate external qualification requirements.


## Provider-native Catalog Discovery

Catalog authorization is independent of Source Management and Ingestion.
Databricks continues to use the existing Catalog → Schema → Table → Columns
routes. Manual Oracle enrollment exposes Owner → Table → Columns, and S3
enrollment exposes Bucket → Approved Prefix → Objects through
`/api/v1/catalog/native`. Both native providers re-read policy after bounded
remote execution and filter provider results against the approved scope.
The SQL Source Catalog remains authoritative for registered versions.

See [multi-source discovery](multi-source-catalog-discovery.md) for API paths,
enrollment, credentials, cursor behavior and runtime qualification.

## Bounded job and raw snapshot discovery

Authenticated `GET /api/v1/ingestion/jobs` and `/snapshots` reuse existing read permissions,
SQL tenant/owner filtering and operator visibility. Snapshots require a durably PUBLISHED job.
Default 25/max 100 pages accept exact source/version and strict creation-time filters; jobs
also accept state. Metadata includes immutable source/configuration/content/manifest identity,
counts and sizes, without payload bytes or internal paths. Existing submit/status/result/cancel
and snapshot-detail contracts are unchanged. Dataset readers can discover versions and inspect
verified builder lineage, subject to additional raw-input access. See the
[complete metadata workflow](ml-runbook.md#dataset-discovery-and-lineage).
