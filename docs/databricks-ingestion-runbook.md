# Databricks Batch Ingestion 操作手冊

Deployment configuration paths, shared runtime storage and policy updates are documented in [Compose configuration and mounts](deployment/compose-configuration-mounts.md).

Live SQL Warehouse qualification requires an approved isolated environment.
設計決策見 [ADR-016](adr/016-databricks-batch-ingestion.md)，目前工程驗收見
[實作狀態](implementation-status.md)。

若目標是使用已存在的外部 MLflow 與 Databricks 部署完整 ML System，先依
[Day-1 部署手冊](deployment/day1-deployment-runbook.md) 執行；其中使用獨立 production
profile、private role 設定及 operator container。本文保留來源契約與 Ingestion
專用操作細節。

## 執行邊界

`databricks-sql@1` 使用官方 SQL Connector 4.2.6 ，支援 SDK OAuth M2M 及 access token。
它只讀取核准 Unity Catalog Delta table 的固定版本，產出 private staging／
immutable JSONL Raw Snapshot；不建立 ML DatasetVersion、不呼叫 Trainer、
不進行 feature transformation／normalization／split／MLflow 操作。

API 只提交 durable Job；另一個 SQL polling worker 取得資料。Application 的
`BatchSourceAdapter.acquire()`、Registry 與 Supervisor 保持來源無關，沒有
Databricks 類型分支。SDK／credentials／cursor 僅存在 Infrastructure。

## 核准設定與憑證

使用僅具 Warehouse 使用權與核准 table SELECT 權限的 Service Principal。
由 operator 管理兩份 JSON；HTTP 不接受 endpoint、SQL、token 或 import path。
檔案必須為核准的 absolute regular files，不使用 symlink。保留每個版本的
設定及其 digest，供歷史 lineage／Dataset Builder 使用；不要覆寫後丟失舊版本。

Connections JSON：

```json
{
  "production-warehouse": {
    "server_hostname": "dbc-approved.cloud.databricks.com",
    "http_path": "/sql/1.0/warehouses/0123456789abcdef",
    "client_id": "approved-service-principal-id",
    "client_secret_file": "/run/secrets/databricks_client_secret"
  }
}
```

### Access token（.env）

Connections JSON 可改用環境變數參照；同一連線不能同時指定 OAuth 欄位。
Token 值不放進 JSON、Source Definition 或 API request：

```json
{
  "production-warehouse": {
    "server_hostname": "dbc-approved.cloud.databricks.com",
    "http_path": "/sql/1.0/warehouses/0123456789abcdef",
    "access_token_env": "DATABRICKS_TOKEN"
  }
}
```

在忽略於 Git 的 `.env.ml.ingestion` 加入 `DATABRICKS_TOKEN=<access-token>`，
並設定上述 connections 與 sources 的 host paths。限制 `.env` 權限為 0600。
使用 token overlay **取代** OAuth overlay（不需要 OAuth secret file）：

```sh
docker compose --env-file .env.ml --env-file .env.ml.ingestion --profile ingestion \
  -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.databricks-token.yaml \
  up --build -d management ingestion-worker
```

Token 只注入 ingestion worker，Management 載入設定時不讀憑證。
原生 Python 執行時須先將 `.env` 的變數匯入 process environment；程式不會自動讀 `.env`。
自訂 `access_token_env` 名稱可用於原生部署；此 Compose overlay 固定傳入 `DATABRICKS_TOKEN`。
缺少、空白、控制字元、非 ASCII 或超過 4096 字元的 token 會拒絕連線，不會退回 OAuth。

完整 external-MLflow production profile 同樣支援 `.env.ml.production` 的
`DATABRICKS_TOKEN`。改用上述 token connections JSON，並將
`ML_DATABRICKS_CLIENT_SECRET_FILE=/dev/null`，滿足既有 production Compose 的
secret mount；token 模式不會讀取該檔案。其餘步驟依 Day-1 部署手冊。

Token 模式的 digest 保留 endpoint、warehouse 與 `client_id: null`；
token 值及環境變數名稱不參與 digest，因此輪替 token 不變更 source version。
從 OAuth 切換到 token 會變更 digest，必須重新核准 Source Definition。
Token 所屬帳號仍須具有 Warehouse 使用權與核准 table SELECT 權限。

Sources JSON：

```json
{
  "approved-events-v1": {
    "connection_ref": "production-warehouse",
    "table": ["main", "approved", "events"],
    "delta_version": 42,
    "projection": [
      {"name": "event_id", "type": "integer"},
      {"name": "observed_at", "type": "timestamp"},
      {"name": "value", "type": "decimal"}
    ],
    "predicates": [{"column": "event_id", "operator": "ge", "value": 1}]
  }
}
```

Identifier 僅接受受控 ASCII SQL identifier；table 必須是 catalog／schema／table
三段。每個 template 最多 128 個唯一 projection、32 個 predicates。運算子為
`eq/ge/gt/le/lt/is_null`；predicate column 必須位於 projection。值使用 native
bound parameters。查詢固定使用 `VERSION AS OF`、完整 projection 排序與
`LIMIT max_records + 1`；多出的那一筆用於拒絕超限，不會靜默截斷。

OAuth secret 存在 worker 可讀、其他使用者不可讀的 regular file，最多 4096 bytes，
例如 owner-only 0400／0600。Container 的 `ML_UID/ML_GID` 必須與檔案 owner
及 shared runtime volume 權限相容。secret 只掛載 worker，Management 不需要
讀取它。Connections、Sources、secret 與 approved input 都放在 shared `./var`
之外，避免 readonly mount 同時透過其他 writable alias 被改寫。

Public endpoint／client ID／query schema 參與 template digest，secret 內容與
secret-file 路徑不參與。輪替 secret 不變更 source version；變更 table、Delta
版本、projection、predicate 或 public connection identity，必須重新核准。
既有 Source Definition 的 digest 不匹配時會 fail closed，不會改讀新版資料。

## 啟用、註冊與執行

```sh
export ML_INGESTION_ENABLED=true
export ML_DATABRICKS_ENABLED=true
export ML_DATABRICKS_CONNECTIONS_FILE=/absolute/approved/connections.json
export ML_DATABRICKS_SOURCES_FILE=/absolute/approved/sources.json
export ML_RAW_SNAPSHOT_ROOT=/absolute/raw-snapshots
# ML_DATABASE_URL 使用核准的資料庫設定；不要將真實密碼提交到版本控制。
python -m bootstrap.ml_cli migrate
python -m bootstrap.ingestion_cli health
python -m bootstrap.ingestion_cli templates
```

`templates` 只輸出核准 reference／digest。將輸出 digest 填入完整 SourceDefinition：

```json
{
  "source_id": "approved-events",
  "version": "v1",
  "tenant_id": "tenant-a",
  "adapter_type": "databricks-sql",
  "adapter_version": "1",
  "configuration_json": "{\"template_ref\":\"approved-events-v1\",\"template_digest\":\"<digest-from-templates-command>\",\"serialization_version\":\"dbx-jsonl-v1\"}",
  "limits": {"max_bytes": 16777216, "max_records": 100000, "max_line_bytes": 1048576, "timeout_seconds": 30},
  "data_format": "jsonl",
  "schema_version": "raw-json-object-v1",
  "allowed_actor_ids": ["approved-actor"]
}
```

```sh
python -m bootstrap.ingestion_cli register-source --definition-path /absolute/approved/source.json --tenant-id tenant-a
python -m bootstrap.ingestion_cli work
```

上面的直接 Python 指令適用於已載入核准設定的 trusted 管理環境。Production
profile 使用 `operator` service 的 `run --rm --no-deps` 載入 private role 設定，
SourceDefinition 由 host `ML_OPERATOR_DEFINITIONS_DIR` 唯讀掛載為
`/run/ml/operator-definitions`，不放在 runtime storage。完整註冊與結果核對範例見
[Day-1 Source 操作](deployment/day1-deployment-runbook.md#8-首筆真實-databricks-ingestion-與-digest-驗證)。
不要用 `docker compose exec` 代替 production operator entrypoint。

沿既有 Bearer／`ml:ingest` 權限提交 `POST /api/v1/ingestion/jobs`，帶
Idempotency-Key 與 `{"source_id":"approved-events","source_version":"v1"}`。
202 代表已接受工作；只有 result endpoint 返回已提交的 `PUBLISHED` metadata
才代表成功。Raw payload 的 downstream reader 仍需驗證 manifest／content digest。

在可唯讀存取已發布 RawSnapshot 的核准 operator 環境，可獨立驗證 SQL 中的
發布紀錄，以及實際 manifest／JSONL 的 SHA-256、筆數與位元組數。CLI
使用部署端授權的 operator 身分和明確 tenant 範圍，應由受信任的 operator
執行並使用核准的 database 與 RawSnapshot root。使用 result endpoint
回傳的 `snapshot_id` 和 `manifest_digest`：

```sh
python -m bootstrap.ingestion_cli verify-snapshot \
  --tenant-id tenant-a --snapshot-id '<published-snapshot-id>' \
  --manifest-digest '<published-manifest-sha256>'
```

驗證要求 SQL job 已發布，並核對 SQL 資料列與 snapshot JSON 的三個身分
（snapshot、tenant、job）、manifest／content digests 及 source ID、version、
configuration digest。成功時輸出含 `verified`、source revision 和 digests 的
JSON。失敗時以非零狀態結束，stderr 維持 `INGESTION_COMMAND_FAILED`。輸出
僅含安全的 metadata，且此指令不需要 Databricks token 或發出 Warehouse 查詢。

## 格式與有界資源

`dbx-jsonl-v1` 每筆為一個 object，projection 順序固定，保留 Null；boolean／
integer 嚴格分型，float 必須有限，Decimal 以有界的精確 fixed-point 字串保存，
date 為 ISO date，timestamp 為 UTC microseconds `Z`（naive timestamp 明定視為 UTC），
binary 為 base64。未知型別不使用 `default=str`。即使值全為 Null，SQL metadata
型別與核准 schema 不一致也拒絕。跨型別／格式演進需新的 serialization version。
空查詢結果沿用既有 Raw Store 的非空政策，會拒絕而不發布空 Snapshot。

SDK 使用 `fetchmany()`、最多 128 rows／batch、受控 result buffer、停用 cloud
fetch 與 telemetry。records／bytes／line size／timeout 超限使整次擷取失敗。
SDK 在獨立 spawned process；parent 以 bounded byte messages 與單格 queue
接收，partial IPC frame 不阻斷 deadline／cancel／lease checks。逾時、取消或失去
ownership 時會回收子程序；原始 SDK 錯誤、stdout／stderr 不寫入公開回應或 logs。

Driver socket timeout、SQL `STATEMENT_TIMEOUT` 與 parent deadline 各自有作用。
強制終止 client 不代表已收到 remote query cancellation acknowledgement；查詢
是唯讀且固定版本，未知結果不發布，重試可能重讀同一版本，不宣稱 query exactly-once。

## 失敗、對帳與維運

- `INGESTION_RECORD_LIMIT_EXCEEDED` 與 `INGESTION_BYTE_LIMIT_EXCEEDED` 表示
  Databricks 擷取超出核准上限，worker 會拒絕發布並結束此次工作。用核准的篩選條件縮小範圍。
- Worker JSON logs 可用 `job_id` 對應 API 結果。Ingestion 記錄 attempt、擷取時間、
  筆數、位元組數與發布快照。Dataset Build 記錄發布 digests，或記錄缺少共同區間等固定
  拒絕原因。Job 的最終狀態以 SQL／API 為準。
- Ingestion 失敗日誌包含當次有效的核准限額。Databricks 超限紀錄的
  `parent_received_records` 和 `parent_received_bytes` 是父程序已取出的
  row frames 及其 JSONL 位元組數，包含由父程序判定超限的那一筆。若由子程序
  先判定超限，父程序可能只收到限額內的部分。未取得的計數顯示為 `None`。
  子程序的處理量及 Warehouse 掃描量需另從核准的來源取得。
- Dataset Build admission 在建立 job 前檢查累計容量。若超限，可在
  Management JSON logs 以 `request_id` 對應請求，查到超限的單位、累計值與上限。
  此拒絕維持原有 HTTP 回應，且沒有 durable build job。
- Acquisition failure 使用有界重試；認證／來源／schema 錯誤安全拒絕。
- Worker 擷取前重驗 Source eligibility、tenant／actor grant、configuration digest；
  deployment template drift 也會拒絕。停用用 `disable-source`，恢復用 `enable-source`。
- Supervisor 在 blocking I/O 期間續租，在 publication／finish 邊界重新驗證 owner。
  Pre-intent conflict 不會進入 reconciliation；stale worker 不覆寫新的 owner 或終態。
- Intent 保存後取消回 409；若 filesystem 成功但 SQL finish 失敗，保留原 snapshot
  identity／manifest／staging，下一個 worker 對帳既有成果，不重新擷取來源。
- 自動 reconciliation budget 耗盡後，先檢查存放區與已存在的 snapshot，再用
  `python -m bootstrap.ingestion_cli reconcile --tenant-id tenant-a --job-id <id>`
  重啟同一候選的對帳。不可刪除 uncertain evidence 來強迫換一份資料。
- `cleanup --minimum-age-seconds 86400` 保留所有 nonterminal jobs，清理舊 private
  staging／publication copies。每個 namespace 每次掃描 5000 entries，cursor 以
 原子 checkpoint 與 lock 持久保存；多次程序啟動會繼續前進，final snapshots 不刪除。
- Raw store 的 publication／cleanup 需要 Linux `renameat2`／glibc `getdents64`。
  不將本機／container 測試外推到 NFS、跨主機 clock skew 或 power-loss durability。
- DB heartbeat 呼叫仍受資料庫／driver timeout 設定與 container supervisor 管理；
  正式上線需配置並驗證 connect／statement／lock timeout 與網路隔離故障行為。

`health` 驗證設定／storage 初始化／SQL schema，**不查詢 Warehouse、不驗證遠端
憑證**。`/metrics` 需 `ml:operate`，新增 `ml_ingestion_jobs{state}`、
`ml_ingestion_attempts{state}`、`ml_ingestion_reconciliation_exhausted` 與
`ml_ingestion_oldest_pending_age_seconds`；沒有 tenant、source、job 或 query labels。
監控 FAILED／長時間 pending／reconciliation exhausted，搭配受權限保護的 Job error code。

## Container 與驗收

複製 `.env.ml.ingestion.example` 為本機未追蹤設定，再沿既有 `.env.ml` 啟動：

```sh
docker compose --env-file .env.ml --env-file .env.ml.ingestion --profile ingestion -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.databricks.yaml up --build -d management ingestion-worker
python scripts/check_boundaries.py
python scripts/check_ingestion.py
python -m pytest tests/ml/ingestion -q
```

這組具名 `management ingestion-worker` 指令只用於 Ingestion 參考驗證，不表示
Relay、Training Supervisor、Controller、Gateway 都已啟動。完整的**開發參考 stack**
使用相同三個 Compose files 與 `--profile ingestion`，但不限制 service 清單：

```sh
docker compose --env-file .env.ml --env-file .env.ml.ingestion --profile ingestion \
  -f compose.ml.yaml -f compose.ml.ingestion.yaml -f compose.ml.databricks.yaml \
  up --build -d
```

此路徑會建立內建 MLflow／MinIO，仍是 `dev`。正式外部 MLflow 部署改用
[Day-1 的獨立 profile](deployment/day1-deployment-runbook.md#3-建立固定的操作入口與離線-preflight)，
並核對所有 runtime roles、依賴 qualification 與首筆受控 Job。

真實 qualification 使用專用 PostgreSQL 測試 DB（fixture 只建立／刪除自己的 UUID
schema）、核准且非空的小型 Delta fixture。設定 `ML_TEST_DATABASE_URL`、上方兩個
config files、`ML_TEST_DATABRICKS_TEMPLATE_REF`、`ML_TEST_DATABRICKS_EXPECTED_RECORDS`
及獨立核准的 `ML_TEST_DATABRICKS_EXPECTED_SHA256`，再執行：

```sh
python -m pytest tests/ml/ingestion/test_databricks_live.py -q --junitxml=databricks-live.xml
```

CI 有獨立的 ingestion-container PostgreSQL gate；live gate 透過手動 dispatch、
`databricks-qualification` protected environment 與完整 fixture／secret 設定執行，
要求零 skipped。缺少環境時維持 Draft，不能用 SDK 替身或 skipped test 宣稱驗收成功。
Backend stack 驗收明確分開這個外部 Warehouse gate；其成功不代表 Databricks
已完成 qualification。Backend report 會列出獨立驗收範圍與原因。
Kafka、incremental extraction、Parquet publisher、remote Spark Jobs、Dataset Builder
及 Raw-to-Feature／Training orchestration 均不在目前 SQL Warehouse Batch Adapter 的支援範圍。

## Runtime source management

Databricks initialization supports connection-only setup. Authorized operators
register immutable, policy-governed source versions through the Management API.
Workers resolve exact SQL catalog definitions at execution. Legacy templates
and worker-only credentials retain their existing contracts.
See [runtime source management](runtime-source-management.md) for permissions,
lifecycle behavior, the aligned Catalog Discovery deadline contract (90 s provider /
80 s discovery SQL budget, isolated from Databricks Batch Ingestion's 10 s socket
timeout cap and approved `ExtractionLimits`), and separate external qualification
requirements.

## Native EBM dataset builds

Publish the scalar JSONL through a governed source whose pinned Delta version
exposes the fixed logical fields below. Approve the logical projection and
bounded predicates using the existing source workflow. A view must support the
existing pinned-version extraction contract before it qualifies. Use a governed
versioned table when the approved view cannot support that contract.

| Role | Required native fields | Validation and canonical mapping |
| --- | --- | --- |
| `fdc` | `lot_id`, `recipe_id`, `segment_id`, `signal`, `pad`, `observed_at`, `value` | Each row is one observation. Group by Lot, recipe, segment, approved signal and Pad. Convert `observed_at` to UTC and order by time. Each normalized timestamp must be unique within its trace. |
| `wafer` | `sample_id`, `lot_id`, `recipe_id`, `segment_id`, `wafer_id`, `event_time`, `available_at`, `cdf_target` | Preserve identity and normalize the timestamps. Availability can be null and otherwise must be at or after the event. CDF must already carry the approved target meaning and be in [0,1]. |

Identifiers and segments follow the canonical EBM rules. Native timestamps use
ISO dates with `T`, seconds, up to six fractional digits, and `Z` or an explicit
numeric offset. Values, targets, and Pad counts accept finite JSON numbers or
the codec's bounded fixed-point Decimal strings. The transformer checks the
source numeric range before binary conversion. FDC values and Pad counts must
fit finite float32. Feature computation uses binary floating point.

The optional wafer fields `pad_count_1`, `pad_count_2`, `pad_count_3`,
and `pad_count_4` form one ordered group. An omitted group or four nulls
represent an unavailable optional value. Four finite nonnegative values map to
canonical `pad_counts`. Partial field sets and mixed null groups are rejected.
The approved training recipe can still require counts when its rank loss is
enabled.

Submit through the existing Dataset Build Job API. This request uses synthetic
published references and explicitly selects the native builder.

```json
{
  "builder_id": "ebm-dataset-builder",
  "builder_version": "2.0.0",
  "dataset_id": "synthetic-ebm",
  "version": "example-v1",
  "inputs": [
    {"role": "fdc", "snapshot_id": "example-fdc", "manifest_digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
    {"role": "wafer", "snapshot_id": "example-wafer", "manifest_digest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
  ],
  "configuration": {"recipe_id": "example-recipe", "segment_id": 1, "split_seed": 43, "log1p": true}
}
```

The worker validates source identity and the original bytes, then transforms
`ebm-native-row-v1` to canonical `ebm-raw-input-v1` in memory. It reuses the
canonical builder's trace grid, common UTC interval, STFT, target timing and
Lot split checks. For build 2.0.0, the SQL lineage receipt binds original source
counts and digests, executed transformation version, derived canonical digest,
selected trace, observation, Lot and wafer counts, and published dataset
digest. The canonical digest hashes a versioned header and ordered,
newline-framed canonical JSON records using SHA-256. Original snapshot evidence
and the canonical digest describe distinct content.

See the [worker limits](configuration-reference.md#native-ebm-build-profile).
These checks govern retrospective data construction. Qualify the approved
source projection, Delta version and warehouse separately in the target
environment.
