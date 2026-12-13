# Enterprise ML Platform — Full-stack Engineering Development Plan

**Version:** v1.1.1 · 2026-12-02 — Kubernetes Production Compatibility Reconciliation (specification-only revision)  
**Project:** [PenHsuanWang/ml-system-prod](https://github.com/PenHsuanWang/ml-system-prod)  
**Document type:** 工程設計、開發工作包與驗收規格（非 Runtime Acceptance Report）  
**Audience:** Frontend / Backend / DevOps engineers、Product Owner、QA、AI Development Agents  
**Product baseline:** Enterprise ML Platform — Use Case & Web UI Design Specification v1.1  
**Backend reference revision:** [`1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f`](https://github.com/PenHsuanWang/ml-system-prod/commit/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f)（本次仍為 master；每個工作包開始前重新確認）  
**Pending Kubernetes reference:** [PR #40](https://github.com/PenHsuanWang/ml-system-prod/pull/40), [`b218632d7e4ca0da06be6720f8c39e9effd5947c`](https://github.com/PenHsuanWang/ml-system-prod/commit/b218632d7e4ca0da06be6720f8c39e9effd5947c)（OPEN，未合併；以下 Production 約束為相容性設計，不是 master 已具備功能）

---

## 0. Executive Summary

本工程的目標是在既有 Management API 與 Prediction Gateway 之上，建立可持續擴充、安全且可驗收的單一 Web Application。先驗證實際 HTTP、Browser、身份與契約整合，再定案 Web UI Layout；依 Resource-oriented Workspace + Guided Workflow 交付完整功能，而不是逐一將 API endpoint 轉為頁面。

已知 PR #32、#34、#39 完成 API Contract Hardening，並已整合 #35 MLflow tracking、#36 Dataset Builder v2、#37/#38 Kubernetes runtime boundary。這代表 source implementation 已整合，不代表 backend-stack、verified artifact 或企業 Production Qualification 已通過。正式驗收以目標 revision/profile 的實際測試及可信 artifact 為準；本文件不追蹤個別 CI 事件或修復進度。

**立即啟動：** WP-0（Backend Runtime Acceptance Closure）與 FE-PR01（Web Runtime & Dual-service Transport），可以並行準備；正式 FE-PR01 branch 建議在 PR #40 完成審查及合併後以最新 master 建立（不限制隔離本地 Spike）。FE-PR02/03 依序完成最小 Browser Integration Spike（M1）；M1 通過後確認 IA、Layout、Design System，再進入 M2。正式 Feature Release 使用可信且符合目標 profile/revision 的 verified contract；本地 UNVERIFIED export 可用於工程探索及真實 HTTP 驗證，但不可作正式發布證據。

### 0.1 文件閱讀方式

- §1–5：架構原則、技術契約、開發規範；所有工作包共用。
- §6–7：M1、M2 共五個 Frontend PR 的逐項實作與驗收。
- §8：M3 八個 Feature PR 的實作邊界、Use Case 與測試。
- §9：Backend WP-0 / D / E1 / E2 / E3 / F / G 的完整工程規劃。
- §10–12：M4、Use Case Traceability、測試與 CI/CD。
- §13–15：文件、執行規則、交付清單與開始工作順序。

### 0.2 狀態與需求語意

| 標記 | 定義 |
|---|---|
| EXISTING | 前次 source review 或 v1.1 記載已有實作；需重新核對實際 revision |
| PROPOSED | 本計畫建議實作；非既有 API |
| DECISION REQUIRED | 產品、安全或 IT 政策未定，不能擅自實作為正式規則 |
| DEFERRED | 不納入當前 release scope，保留需求 |
| PASS / FAIL | 具有可重現的實際測試結果 |
| BLOCKED | 必要環境、權限、依賴或 gate 尚未滿足 |
| NOT RUN | 尚未執行；不得算 PASS |

本文件的 P0/P1/P2 工程優先級與原產品優先級分開管理。Production P0 不等於一般 UI MVP P0；不修改 v1.1 的 UC 優先級。所有新 API 名稱、branch、路徑、模組位置及數值策略標為建議者均可在工作包內核對後調整，需記錄理由。

## 1. Scope、產品基準與架構決策

### 1.1 產品與系統責任

| Area | Actor / Client | Responsibility | Boundary |
|---|---|---|---|
| ML Management Studio | Data Scientist、Data/ML Engineer、Reviewer | Data、Dataset、Training、Evaluation、Approval、Deploy | Management API :8000 |
| Model Service Portal | Fab / Integration Engineer | Discovery、Model Contract、Playground、Integration Guide | Prediction Gateway :8001；Identity 使用受信任入口 |
| Platform Operations | Authorized Operator、Identity Admin | Audit、Health、Incident、User Administration | Management 特權功能；核准外部 observability |
| Factory Application | MES/CIM/APC/FDC 等外部系統 | 業務事件、前處理、決策、prediction history、ground truth、fallback | Gateway + 企業 M2M；非本 UI 完整交付範圍 |

使用者可從任何已授權的 Resource 開始，不必依序跑完 UC-01～26。Catalog Metadata ≠ Approved Source；已擷取 Snapshot ≠ DatasetVersion；Training SUCCEEDED ≠ Approval；Deployment ACTIVE ≠ live readiness；推論成功 ≠ 業務決策安全。

### 1.2 Architecture Decision Register

| ID | Decision | Baseline / rationale | Validation |
|---|---|---|---|
| AD-01 | Single SPA / multiple workspaces | 一套程式與 Web Image；Management、Portal、特權 Operations 邏輯分離 | M1/M2 |
| AD-02 | Dual typed API clients | Management/Gateway 使用獨立 schema、base path、capability；共享 transport 與可信 Session | M1 |
| AD-03 | Same-origin reverse proxy | `/mgmt`、`/gateway` 前綴為首選；ASGI root_path 與公開 URLs 一致 | FE-PR01 |
| AD-04 | Resource-oriented + guided actions | 不增加 Project Aggregate 或跨角色 workflow engine | M2 |
| AD-05 | Server-owned state | Query cache 只保存 observation；各 Domain state machine 不壓縮 | M1/M2 |
| AD-06 | Dynamic schema + JSON fallback | 不硬編碼 EBM；generic controls + domain widgets | FE-PR03/05 |
| AD-07 | Memory-only Bearer | 沿用既有 Identity；不假設 refresh、SSO、cookie；安全 session fencing | FE-PR02 |
| AD-08 | Local vs qualified contracts | UNVERIFIED 開發可用；正式交付 verified + trusted origin + profile | WP-0/M4 |
| AD-09 | Monorepo / separate web build | 不把 Node toolchain 放入 Python runtime；opt-in overlay | FE-PR01 |
| AD-10 | No BFF by default | Proxy 負責傳輸，不承擔 business orchestration、身份替換 | M1 |
| AD-11 | Bounded operational scope | 不重造 IAM、MLflow UI、observability platform；外部接入需 qualification | WP D/F/G |
| AD-12 | Evidence-based release | runtime / security / provenance / UX gate 各自獨立 | M4 |

### 1.3 D01–D06 Product Decisions（MVP baseline，M2 人工確認）

| ID | Decision | 實作要求 |
|---|---|---|
| D01 | Resource entry point | Sources、Snapshots、Datasets、Training Jobs、Models、Endpoints 分別可進入；不建立假 Project |
| D02 | Resource context | URL resource IDs + Context-aware CTA，進入目標時重新讀取及授權；只預填，不自動提交 |
| D03 | Workspace navigation | Single shell；依實際 capability / permission 顯示，prediction-only 不需 Management 業務權限 |
| D04 | Job monitoring | 各 Domain 專屬清單及詳情；共享 polling；可有輕量 Overview，但不虛構總數或統一 API |
| D05 | Role handoff | 深層連結 + 結構化 reference / CLI 範本；外部溝通管道，非自動 ticket/approval |
| D06 | Release gate | 既有 evaluation/approval、runtime checks 強制；契約 completeness 警示只用於環境政策允許的情境；Production B06 需決策 |

### 1.4 Explicit non-goals

不新增 BFF、Project ACL、Unified Job Aggregate、Generic Workflow Engine、自製 IAM/Monitoring Platform、任意 SQL/程式碼執行、通用 Low-code、瀏覽器直連內部資料庫或 runtime。UC-25 drift、automatic retraining、Dataset Build cancellation、人工 force-reconcile API 不納入 MVP。不要為未定案 UI 預建大量空目錄、元件或 service abstractions。原始 v1.1、27 flow diagrams、14 wireframes 保留，M2 確認實際影響後定點更新。

### 1.5 Kubernetes compatibility baseline（v1.1 增補）

2026-12-02（Asia/Taipei）架構參考基準：master 為本文 header 所列 revision；#37/#38/#39 已合併；#40 head 同 header，base 為該 master，於相容性審查時尚未合併。每個工作包開始前須重新確認實際基準。K8s PR D（整合 lifecycle/fault/capacity/backup-restore qualification）尚無對應 open PR（前次相容性審查）。不得將 K8s PR C/D 與本文 Backend WP D 或 E 混淆。

| Reference | Scope / status | Evidence disposition |
|---|---|---|
| #37 | Production foundation、site-managed dependencies、RWX CSI、role mounts；merged | 不改前端 API；site qualification 仍需證據 |
| #38 | Production Control/Gateway 分離；merged | Compose 仍共用 netns；Production Gateway Service 獨立 |
| #39 | OpenAPI exporter；merged | 保留雙服務 OpenAPI、manifest、provenance 與正式契約驗收 |
| #40 | Production default-deny、admission、migration、rotation、opt-in HA；open | 以下約束依 reviewed head；合併後須重新核對 |

本規格書僅定義架構相容性與驗收要求；個別 CI 執行結果、事件與修復進度由既有 PR/CI 工程追蹤，不列入本開發規格。WP-0 保留 Backend runtime acceptance / verified contract 的一般驗收責任；Kubernetes qualification 仍以目標 profile 的獨立證據判定，不降低任何 mandatory gate。

## 2. Target Architecture & Deployment Boundary

### 2.1 C4 Container-level logical view（建議設計）

```mermaid
flowchart TB
  U[Producer / Consumer / Operator] --> SPA[Single React SPA]
  subgraph FE[Browser application]
    SPA --> F[Resource features + guided actions]
    F --> S[Shared session / query / polling / schema / errors / pagination]
    S --> MC[Management typed client]
    S --> GC[Prediction typed client]
  end
  MC -->|/mgmt/*| P[Same-origin routing: Compose proxy or site Ingress]
  GC -->|/gateway/*| P
  P -->|strip /mgmt| M[Management API :8000]
  P -->|strip /gateway| G[Prediction Gateway :8001]
  M --> W[Existing workers / control / persistence]
  G --> R[Fixed deployment Serving runtime]
  X[External Factory Application] -->|qualified public route / M2M| G
  O[Approved observability backend] -. authorized evidence .-> F
```

此圖為目標邏輯架構，不代表新增了 runtime service 或已完成部署。Factory 的公開 Gateway 路由可依企業網路政策獨立於 browser proxy；不得開放內部 Serving port。

### 2.2 Profile matrix

| Profile | Management upstream | Prediction upstream | Frontend treatment |
|---|---|---|---|
| Local development | 依本地服務設定 | 依本地服務設定 | Vite dev proxy 或同等路由；同一外部 URL 契約 |
| Compose acceptance | `http://management:8000` | `http://control:8001`（Gateway shares Control netns） | opt-in overlay；測試真實 web server；不改原預設 stack |
| Kubernetes reference | 依現有 Service / profile | 依現有 Service / profile | 使用部署設定，驗證實際路由 |
| Kubernetes Production | Management Service :8000 | 獨立 Gateway Service :8001（#38） | 優先 site Ingress 直接分流；TLS、approved ingress peers、DNS、identity、capacity 另行資格驗證 |

Browser 僅知道 public prefixes；不硬編碼內部 DNS、企業 host、secret 或 token。Compose 與 K8s 可維持相同外部契約，但不強求內部 topology 相同。Production K8s 使用獨立 Web workload/Ingress 的具體 manifests 放至後續部署驗收工作，M1 不改 production topology。

**Production routing decision（KFE-01/02，PROPOSED；site IT 確認）：** Compose 由獨立 Web Image 內的 proxy 轉發 `/mgmt` 至 `management:8000`、`/gateway` 至 `control:8001`；Production 優先由企業核准 Site Ingress 直接將 `/` 導向 Frontend Web Service、`/mgmt/*` 導向 Management、`/gateway/*` 導向 Gateway。公開 URL 契約相同，內部實作不同；Factory M2M 的公開路徑依核准政策另行配置。

```mermaid
flowchart LR
  B[Browser] --> I[Approved Site Ingress / TLS]
  I -->|UI routes| F[Frontend static Web Service]
  I -->|/mgmt| M[Management Service :8000]
  I -->|/gateway| G[Gateway Service :8001]
  M --> DB[Existing ML state / dependencies]
  G --> S[Native Serving]
  C[Control singleton] --> S
```

若 site 選擇由 Frontend Web Pod 轉發 API（方案 B），必須明確 enroll 該 Pod 的 ingress/egress 與 DNS，不能沿用「同 namespace 自動可達」的假設。方案 A 靜態 Web Pod 無需 API egress；兩案皆須驗證入站 peer、Service translation/NAT、CNI 真實 allow/deny。Frontend 不接觸 Runtime PVC、MLflow/DB/JWT signing secrets 或 Kubernetes API；不共用 Python Runtime Role Configuration。

**Packaging boundary：** #40 的 `scripts/k8s_production.py` 有固定 ROLES/WORKLOADS、resource budget 與統一 ML runtime image 替換流程。不得直接將 frontend Deployment 加入現有 production overlay，導致未知 role/錯誤 image/資源驗證失敗。M4 以獨立 Web image、Deployment/Service、最小 NetworkPolicy 與經核准的 ingress integration（候選 `deploy/k8s/frontend/`）交付；不預建完整 release generator、不拆 repo。Production default-deny 若作用於 Web Pod，須補專屬入站規則，不能放寬原 ML roles。

### 2.3 Frontend component dependency

```mermaid
flowchart TD
  APP[Application shell / router / providers] --> FEATURE[Feature modules]
  FEATURE --> SHARED[Shared application utilities]
  FEATURE --> API[Service API adapters]
  SHARED --> TRANSPORT[Trusted transport + session boundary]
  API --> TRANSPORT
  API --> GEN[Generated service-specific OpenAPI types]
```

禁止 generated code 依賴 feature、共用元件依賴特定 feature、頁面直接組裝任意 absolute fetch URL。避免雙向 import；不要因 Python Clean Architecture 而把所有 TypeScript 函式包裝成空 interface。Session / transport 循環依賴以最小 callback 或明確組裝點解決。

### 2.4 技術基準與導入時機

| Tool | Responsibility | Stage |
|---|---|---|
| TypeScript strict + React + Vite | SPA / build | M1 |
| openapi-typescript | 兩組 OpenAPI types | M1 |
| Native Fetch | transport、AbortSignal | M1 |
| TanStack Query | server state、invalidation、polling | M1 |
| React Router | safe deep link / route guard | M1 |
| Ajv（適合實際 dialect 的版本） | runtime schema validation | M1 |
| Vitest / Playwright | unit / browser E2E | M1 |
| npm + lockfile | reproducible install | M1 |
| Nginx 或企業核准 Web Server | static assets / reverse proxy | M1 |
| React Hook Form | 視實際表單需求導入 | M2 |
| UI component library / ECharts | 依 UX 與需求評估，不提前安裝 | M2/M3 |

版本、Node LTS、OpenAPI 3.1 / JSON Schema dialect 相容性、license 與企業 image policy 由 FE-PR01 核對並鎖定；本文件不宣稱已完成版本相容性測試。採單一 lockfile、`npm ci`、避免無理由新增 Redux 或 SDK framework。

### 2.5 目標目錄（僅建立實際需要的部分）

```text
frontend/
  auth-client.ts                 # 既有入口；相容遷移或保留 wrapper
  src/
    app/                         # bootstrap, router, providers
    api/
      generated/                 # management.ts / prediction.ts
      management/                # typed operation adapters
      prediction/
      transport/                 # URL resolution, fetch, auth attachment
    shared/
      auth/ capabilities/ errors/ pagination/
      query/ polling/ schema/ resources/ ui/
    features/
      model-services/ data-catalog/ sources/ ingestion/
      datasets/ training/ experiments/ registry/
      deployments/ operations/ identity/
  tests/                         # unit, integration, e2e
  scripts/                       # contract codegen
  package.json
  package-lock.json
  tsconfig.json
  vite.config.ts
  Dockerfile
  # web server config (actual filename chosen by FE-PR01)
docs/frontend/
  integration-contract.md        # M1 draft, updated with actual evidence
  architecture.md                # M2 consolidated final design
# proposed opt-in compose.ml.frontend.yaml
```

生成檔是否 commit 由 FE-PR01 明確決定：若 commit，需固定 contract manifest reference、可重現產生與 drift check；若不 commit，CI 及 local build 需有明確可取得、可驗證的輸入與 offline/clean checkout 策略。不可一部分手寫 generated DTO、一部分無來源地更新。

## 3. Cross-cutting Integration Contracts（FE-01～12）

### 3.1 FE-01 — Feature Architecture

- 各 Feature 管理自己 query adapters、domain-specific policies、畫面與測試；shared 僅存有多個實際 consumer 的共用能力。
- Router 裝配 Workspace，判斷有效 session / capability；直接 URL 進入仍須重新授權，不依賴 Sidebar 隱藏。
- Generated types 是 build-time DTO；feature view model 僅對資料投影，不創造 backend state。
- 驗收：import 方向檢查、typecheck、clean build；無空架構 scaffolding。

### 3.2 FE-02 — Contract Acquisition & Typed Clients

既有 `scripts/export_openapi.py` 產出 `management.openapi.json`、`prediction.openapi.json`、`manifest.json`。使用實際 HTTP `platform/info` 辨識 service 與 advertised OpenAPI URL。開發與正式發布分流：

```bash
# 先確保實際服務與 profile 已啟動；此處為本地示例。
python scripts/export_openapi.py \
  --management-url http://localhost:8000 \
  --prediction-url http://localhost:8001 \
  --output-dir var/contracts --profile local-dev
python scripts/export_openapi.py --verify-only --output-dir var/contracts
# 正式交付另需從可信 CI 取得對應 bundle
python scripts/export_openapi.py --verify-only --output-dir var/contracts \
  --require-verified-provenance
```

實作：兩份 type generation、operation-specific typed adapters、穩定 error mapping、codegen script / version / schema hashes / profile / source evidence；以實際 CLI help 為準。輸入由可信開發環境或 CI 提供，不能從任意網址 codegen。Local UNVERIFIED 不虛構 `source_revision`；另記實際測試 revision、啟動方式及 profile，但不提升 provenance 等級。Verified 代表受控 CI build/runtime association 與一致性，並非數位簽章或 publisher authentication。CI synthetic merge SHA 與 feature HEAD 可不同，須使用實際 checkout evidence。

平台 OpenAPI（build-time）與 Recipe / Builder / Model Contract（runtime）分離；前者型別生成不取代後者 runtime validation。保留 legacy clients 相容性，所有新操作需由 verified target schema 支持。

### 3.3 FE-03 — Authentication & Session Lifecycle

沿用 `frontend/auth-client.ts` 的 memory-only Bearer、logout 和 same-origin 原則；延伸為共享 Session Manager，而非兩套互不相干的登入。

```mermaid
sequenceDiagram
  participant B as Browser
  participant I as Trusted Identity /mgmt
  participant M as Management
  participant G as Gateway
  B->>M: Public platform/info
  B->>G: Public platform/info
  B->>I: Login
  I-->>B: Bearer session
  B->>I: me
  I-->>B: Principal
  B->>G: capabilities (Bearer)
  G-->>B: Authorized entry points
  B->>M: capabilities if applicable
  M-->>B: Authorized entry points or denied
  B->>G: Authorized discovery / prediction
  G-->>B: Response + correlation
  B->>I: Logout (current session)
  I-->>B: Result
  Note over B: Cancel requests, clear caches, invalidate session epoch
```

| Rule ID | Scenario | Required implementation |
|---|---|---|
| AUTH-01 | Token storage | 僅記憶體；不寫 localStorage/sessionStorage、URL、logs、analytics；無虛構 refresh API |
| AUTH-02 | Bootstrap | 先核對 service role、可信 identity links；登入後 me、各自 capabilities；prediction-only 不要求 Management business capability |
| AUTH-03 | Page reload/deep link | 只保留安全相對 UI route 的 returnTo；正規化後 allowlist；拒絕外部、protocol-relative、backslash、encoded traversal、登入循環、API route |
| AUTH-04 | 401 concurrent | 同一 session epoch 僅觸發一次 invalidation；停止 polling / abort requests / clear caches / login redirect；舊 epoch 的 401 不清新 session |
| AUTH-05 | Expiry / switch | 立即阻止舊 session requests；query key scope 依 session/tenant/actor/service；禁止舊結果更新新畫面 |
| AUTH-06 | Logout | 嘗試使用捕捉的舊 token 撤銷正確 session；不讓新 login 被舊 logout 影響；本地必清除；遠端失敗不宣稱 revoked |
| AUTH-07 | 403 / permission changes | 保留 Session；顯示拒絕；重新取得 principal/capabilities；清除不再有權限的 cache，不自動授權 |
| AUTH-08 | Session request lifetime | AbortSignal 只取消 HTTP 等待，不取消 durable backend job；mutation response 不明交由 recovery |

Session epoch 是前端的隔離 token，不是後端 B11 的 session epoch。必須在 late response、mutation callback、query cache write 與 navigation 前比對；不只依賴 `queryClient.clear()`。測試相同帳號重新登入與不同 tenant/actor 切換兩種情況。

**KFE-04/05：** Client 不依賴 Pod IP、sticky session 或 process-local state。#40 opt-in HA 與 JWT 單一 signing key 協調輪替為未合併候選環境；401 使用既有 epoch invalidation 並要求重新登入，503/504 或 maintenance response 不應誤觸全域 logout。安全 returnTo 僅保留 UI resource context；不自動 replay 未確認 mutation。M1 以 session invalidation / temporary unavailable 的真實 HTTP 或可重現故障情境驗證前端行為，完整跨 replica/實際 key rotation 於 M4 site qualification 驗證（§10.4）。

### 3.4 FE-04 — Authorization / Capabilities

使用現有 `GET /api/v1/platform/info`、`GET /api/v1/platform/capabilities`、`GET /api/v1/identity/me`。功能是否可用需分辨 route mounted、configured、actor authorized、dependency operational、externally qualified。Capability 為 discovery hint，不替代 request-time backend authorization。未掛載/拒絕/不可用/空結果各自呈現。禁止將 Personas 寫成固定角色授權表；`ml:operate` 不自動等於全平台統計權限（WP F）。

### 3.5 FE-05 — Proxy, URL Resolution & Browser Security

| Public route | Upstream | Routing rule |
|---|---|---|
| `/` + UI routes | Static web server | SPA fallback 僅對 UI navigation |
| `/mgmt/api/v1/*` | Management :8000 | strip `/mgmt`；ASGI root_path `/mgmt` |
| `/gateway/api/v1/*` | Prediction :8001 | strip `/gateway`；ASGI root_path `/gateway` |
| prefixed health/docs/openapi | 各自服務 | 依部署 policy allowlist；不可落入 SPA fallback |

上表為候選 routing contract，需實測才定案。不可假設 `X-Forwarded-Prefix` 自動被 ASGI 解析；明確配置 root_path（或實測證明等價方案），只信任核准代理與 forwarded headers。確認 Gateway 的 Identity prefix 配置（前次文件記載 `ML_GATEWAY_IDENTITY_PREFIX`）設定為完整同源 prefix `/mgmt/api/v1/identity`（Gateway `_proxy_identity_links()` 會追加 `/login`、`/me`、`/logout`），而不是只設定 `/mgmt` 或 Gateway 自己的 Identity 路徑。此為候選公開路徑；須依實際部署設定驗證。不得無條件重寫 JSON response。

URL resolver 規則：Generated operation 使用所屬 base path；backend-advertised origin-relative URL 已含正確 prefix 時直接遵循，不重複 prepend。對 URL 正規化、origin、path segment boundary、合法 operation、encoded dot segments / backslash、redirect 做拒絕；same-origin 仍需 prefix allowlist。Gateway 允許指向 Management Identity 的例外僅限核准 Identity paths；不得因此授權任意跨服務 API。非預期 URL 明確報 contract/routing error，不能帶 token 猜測重試。

| Test | Expected |
|---|---|
| 雙 `platform/info`、capabilities、health | service role 各自正確，不 collision |
| `openapi_url`, `swagger_url`, `redoc_url` | prefix 正確，依 policy 可達，schema role 正確 |
| `login_url`, `me_url`, `logout_url` | 可信 Identity，無錯誤 prefix |
| `status_url`, `detail_url`, `predict_url` | 依真實 API 回傳 follow，無重複/遺失 prefix |
| 未知 API path、401/404/413/503 | 保留 HTTP 意義，不回 SPA HTML 200 |
| malicious URL / redirect | 拒絕，不發送 credentials |
| UI deep link F5 | 靜態 fallback、登入後安全還原 |

Management 64 KiB（65,536 bytes）、Gateway 8 MiB（8,388,608 bytes）依既有 app limits；proxy 不可意外更小或更寬且無控。若 proxy 先拒絕，可能沒有 app error envelope / request ID，error adapter 必須容錯。設定有界 upstream timeout（依實際服務、負載與企業政策），不讓 async acceptance timeout 變成長時間等待訓練。保持 Authorization / correlation response headers；禁止記錄 credentials、敏感 query/body。Production TLS/CSP、frame protection、MIME、asset cache、no-store sensitive APIs、trusted proxy IP、network policy 另依企業政策驗證；dev 不為了方便放寬跨來源安全規則。

**KFE-01/03：Profile-aware routing regression。** FE-PR01 先實測 Compose；保持原預設 unprefixed API 與 probes，不因 root_path 配置破壞內部 `/health/live`、`/health/ready` 或 exporter。#40 Production Gateway args 未直接配置 `/gateway` root_path，不代表 forwarded header 自動生效；採核准 profile-specific startup 配置或經實測等價方案，不全域硬編碼前綴。Exporter 使用與實際公開 root_path 相容的 base URL，核對角色/advertised schema URL，不假設直接內部 URL 一定能跟隨 prefixed links。

Production #40 的 `network.ingress.management`、`network.ingress.gateway` 必須各自 enroll 實際來源 Pod（named namespace + explicit labels）或核准 CIDR；Management TCP 8000、Gateway TCP 8001，DNS 使用核准 peers TCP/UDP 53。核對 CNI/NAT/Service translation 及 additive policies，舊 allow 規則依 operator runbook 安全退場。禁止全 namespace 放行、瀏覽器直連 Control/Serving 或擴大 Gateway Kubernetes API 權限。M1 無需實作 live K8s policy；M4 才完成 target CNI 驗收。

### 3.6 FE-06 — Async Job Infrastructure

```mermaid
flowchart LR
  A[Explicit submit] --> B[Accepted ID / status URL]
  B --> C[Poll observed domain state]
  C --> D{Actual state}
  D -->|nonterminal| E[Bounded backoff / reconciliation]
  E --> C
  D -->|success| F[Read result / verify resource identity]
  D -->|terminal failure| G[Diagnostics / eligible recovery]
  D -->|page exit or session invalid| H[Stop browser polling only]
```

各資源提供 domain-specific terminal predicate、query interval、retry/error policy 及 result link；不要發明 universal lifecycle。Ingestion publication、Dataset Build result/receipt、Training job/phase/attempt/binding、Deployment SQL route/readiness 分別處理。`NEEDS_RECONCILIATION`、`RETRY_WAIT`、`CANCEL_REQUESTED`、`RETIRING` 不視為 done；ACTIVE 不等於 live readiness。只對已觀測 metrics 顯示數據；無百分比就不捏造進度。

Poll 在 view unmount、session invalid、頁籤不可見或 policy 允許的 suspend condition 停止/降頻；恢復後重新 GET；限制併發與退避、禁止 duplicate poll loops；正常終態停止 routine polling，但資源可手動 refresh。錯誤時保留最後觀測值與時間並標 stale，不轉成成功或失敗。Job ID 深層連結可重新進入；關閉頁面不取消 job。M1 只證明至少一個真實 job，M2/M3 隨各 domain 實作實際 predicates。

### 3.7 FE-07 — Resource Context & Handoff

| Resource | 必須保留的 identity | Action（僅預填） |
|---|---|---|
| SourceVersion | source ID/version、核准 identity/policy（可見部分） | Acquire Snapshot |
| Raw Snapshot | snapshot_id、manifest_digest、schema | Build Dataset |
| DatasetVersion | dataset_id/version、content_digest、receipt identity | Use for Training |
| Training Job | job_id、immutable resolved spec/attempt | Reproduce / eligible retry |
| Model Binding | binding_id、version、manifest_digest | Review / Approval |
| Evaluation / Approval | evaluation_id、approval_id、environment、digest evidence | Deploy |
| Endpoint / Deployment | endpoint_id、deployment_id、generation、route_revision | Inspect / Upgrade / Rollback |

前端 route 例 `/training/new?dataset_id=...&version=...` 為 UI route，不是 API。URL 不包含 Token、payload、secret、任意 CLI command；載入後 re-read、re-authorize、核對 version/digest/schema。多 snapshot input roles 使用選擇器，不假定一對一；重新確認後才提交。Deep link handoff 提供最小 reference + user-intended action，接收者權限獨立；不新增 request/approval queue。Reload 後可重建已持久化資源 context；未提交敏感 draft 不持久化。

### 3.8 FE-08 — Runtime Schema Forms & Payload

使用 Builder detail 的 `request_schema`、`submit_example`、`input_roles`、limits；Recipe detail 的 `spec_schema`、`submit_example`、resource profile；Endpoint detail 的 technical contract、top-level `request_example`。不要硬編碼 `fdc`/`wafer` 或假定新 Recipe 不需專用 widget。

| Design | Implementation |
|---|---|
| Canonical request draft | structured form 與 raw JSON 共用同一合法 JSON value；invalid text 保留但禁止 submit；切換不丟欄位或重置值 |
| Validation | 確認實際 dialect；支援 properties/required、enum/const、range、nested arrays、local `$defs`/`$ref`、`anyOf`/實際 union、additionalProperties；不任意 coercion/default injection |
| Security | 限制 schema/payload bytes、深度、reference/validation complexity；禁止 external `$ref` network fetch；安全處理不可信 metadata/text |
| Escape hatch | renderer 不支援但 validator 支援時使用 Raw JSON；validator 不支援則顯示 blocker，不能靜默通過 |
| Domain widgets | EBM tensor 使用 JSON / 專用 viewer，不逐值建立大量 inputs；不自行 waveform → spectrogram 或 arbitrary preprocessing |
| Submit | 明確預覽、驗證、使用實際 UTF-8 serialized body；backend 為權威 |

```ts
// Example only — serialize once, then use the same bytes/body for submission.
const body = JSON.stringify(payload);
const size = new TextEncoder().encode(body).byteLength;
```

使用管理與推論各自 body limit；檔案若支援本機讀入 JSON，只讀核准大小，不新增 upload API、不記錄敏感內容、不使用真實公司資料。Prediction 自動 Playground 啟用條件：`contract_status === "complete" && contract !== null && request_example !== null`，並核對 `ml:predict`、endpoint identity 及可驗證 schema。Legacy incomplete endpoint 可讀契約資訊，但不自造範例或開放自動 Playground。

### 3.9 FE-09 — Errors, Correlation & Mutation Safety

| Existing envelope | Handling |
|---|---|
| ML flat `{code,message,request_id,retryable}` | 解析安全欄位 |
| Platform/Identity nested `{error:{code,message},request_id}` | 解析安全欄位 |
| HTTPException `{detail}` / validation detail | 支援 string/structured validation，欄位映射 |
| Proxy / invalid JSON / network | 安全 generic error，保留 status（若有），不顯示任意 HTML |

`X-Request-ID` 優先；無 header 時依可信 body fallback；413 body 無 ID，422 以 header 為權威。Unknown fields/IDs 保留 null；禁止回顯 stack trace 或秘密。`retryable` 是提示，仍須依操作安全性判斷。HTTP 401 交 Session Manager；403 不自動 logout；404 不洩漏不可見資源；409 refresh context；413/422 修正資料；429/503/504 只在適用契約 bounded retry。

| Operation | Timeout / lost response policy |
|---|---|
| Read-only query | 有界 retry/backoff（尊重 retryable、Retry-After 若存在）；不無限重試 |
| Training submit | 同 key + 同 payload，仍在 retention 條件內（前次 default 24h）；過期不盲目重送 |
| Ingestion / Dataset Build | 同 key + 同 payload，依 durable replay contract；無短期 TTL 不代表永久可重送 |
| Approval / deploy / rollback / cancel / source enable-disable / identity mutation | 不自動 replay；先查相關 resource/history，結果仍不明時人工復核 |
| Prediction | 非 idempotent replay；每次可能命中新 generation；不自動重送，顯示實際 provenance |

單次使用者 intent 建 key（不每次 retry 重生）；payload 變更建立新 intent、新 key。阻止 double submit，但 UI disable 不等於 backend 冪等。不要在 persistent browser storage 儲存敏感 payload；若 session/reload 後無原 payload/key，依資源查證而非重建假 replay。WP E 完成前只保留 GET 已存在 generation/revision，不傳送虛構 headers/fields。FE-PR11 加入明確的 ambiguous operation state。

### 3.10 FE-10 — Pagination & Cache

| Contract | Continuation / rule |
|---|---|
| MetadataPage | `next_offset` nullable；按實際值終止 |
| AvailableSourcePage / Catalog | `has_more` + `next_offset`；filtered empty page 並不一定結束 |
| Legacy SourcePage | `next_offset = offset + limit`；無可靠 end marker；有界 Load More，呈現未知是否有後續；核對 offset 上限 |
| Gateway | opaque `next_cursor`、綁 tenant/actor/limit，前次 source 為 900 秒 TTL；過期/invalid 或 limit/session 改變重開第一頁 |
| Identity legacy list | capped list（前次最多 100），不可偽裝 pagination；WP D 後另接正式 page adapter |

避免虛構 `total_count`、global search 或 page number；局部 search 明確標記。Cursor 不自行解碼/生成、不跨 session 共用。Offset/filter/cursor 前進需有界、檢測重複 token/non-progress，API errors 不當成列表終點。Cache key 至少包含 session boundary、service、resource、filters、version/identity；不持久化 protected cache。Mutation 後 invalidate 受影響資源（例如 deploy/rollback → endpoint detail/history、registry/deployment 與 service catalog），不 optimistic 宣告 active/ready。Polling 預設值由實測及 profile 設定，避免每頁自訂無上限 loop。

### 3.11 FE-11 — Observability / Diagnostics

顯示安全 error code、HTTP status、request ID、資源 ID、last observed time、實際 provenance；Copy Diagnostic Reference 不含 token、raw input、internal URI、stack trace。UC-22 從 caller 保存的 prediction provenance 查 deployment/model/training/dataset；現有 events 只保證已記錄的 creation，未有完整 timeline 不渲染假事件。Health != readiness of each endpoint；readiness unknown 保留。Metrics 依 WP F 確認授權 scope 後才展示；歷史 latency/SLO/drift 需核准 observability data source。禁止 browser 直接讀 log files、SQL、MLflow 或 K8s API。

### 3.12 FE-12 — Build, Deployment & E2E

Frontend 多階段 build 只把必要 static assets + web runtime 放入獨立 image；build secrets 不進 bundle。設定透過部署核准的 runtime config 或 deterministic build config 提供，無硬編碼環境 host。Compose opt-in overlay 不改現有預設 topology；清除測試 stack、volumes、暫存 artifacts，僅限專屬 project name。K8s deployment/security/Ingress 需依 §2.2 獨立部署邊界與既有 production policy 定點增加，不動既有 Control/Gateway workload 邊界；Production Web image 與 backend image 分別 pin digest、記錄 revision、contract compatibility，聯合發布遵守 migration/drain gate（§10.4、§12.4）。CI 層次詳 §12。

## 4. Milestones、依賴與 Stop Gates

```mermaid
flowchart LR
  W0[WP-0 real backend acceptance] -. verified evidence .-> Q[Qualified contract baseline]
  P1[FE-PR01 transport] --> P2[FE-PR02 session/adapters] --> P3[FE-PR03 browser spike]
  P3 --> M2[M2 architecture & human-led IA/layout]
  M2 --> M3[M3 vertical features]
  Q --> M3
  M3 --> M4[M4 staging qualification]
  D[WP D identity] --> ID[Identity feature acceptance]
  E[WP E/F/G as release requires] --> M4
```

| Milestone | Scope | Exit gate |
|---|---|---|
| M1 | Minimal integration contract + real browser spike（FE-PR01–03） | 真實雙服務 HTTP、session、schema、prediction、job polling、browser evidence |
| M2 | Architecture/IA/UX foundation（FE-PR04–05） | 人工確認 D01–06、layout、共用層；正式 contract policy；不把 prototype 當產品 |
| M3 | Vertical feature delivery（FE-PR06–13） | 各 feature scope 真實驗收；依賴的 backend closure 完成 |
| M4 | Integrated acceptance（FE-PR14） | G-01–10 applicable evidence、verified target contract、security、staging |

Gate 0A（API source integrated）前次已確認；0B（backend runtime）、0C（verified artifact）、0D（full-stack browser acceptance）各自判定。M1 允許 integrity-checked local UNVERIFIED schema 及 real HTTP，用於驗證；未達 0B/0C 不宣告正式契約 baseline / feature release。M2 可並行進行設計；正式 Feature Release 必須以已確認 verified target contract 為基準，不等到 M4 才第一次檢查。CI 合併 prototype PR 不等於 release acceptance；不可取消既有 mandatory CI gates。

## 5. Common Development Protocol

每個工作包依序：

1. Preflight：讀 AGENTS.md、repo standards、最新 master SHA、open PRs、CI、依賴與 v1.1；確認本地 clean tree，辨識正在進行的其他工作；若有新實作則縮減重複 scope。
2. Establish baseline：列出現有檔案/契約、最小 change plan、explicit non-goals；建立核准 feature branch（本文分支僅建議）。
3. Implement：先測試確認具體缺口，再做最小修正；維持 compatible wire contract、Clean Architecture boundaries、secret hygiene。
4. Verify：實際執行適用 lint/typecheck/unit/contract/runtime tests；記錄 exact command、revision/profile、退出碼、結果及 sanitized evidence；未跑 NOT RUN、環境缺 BLOCKED。
5. Docs & manifest：只改受影響 guide/reference/ADR、必要 SVG；若 repository tracked inventory 要求，先 stage new files，再用既有 `scripts/update_manifest.py`（先核對實際使用方式），執行 docs/boundary checks；不得手工覆蓋其他 PR 的 manifest changes。
6. Stop Gate：提交 scoped diff、commit、測試證據及限制；不進下一 WP，不擅自開立/merge PR、force-push、變更 production 或取用企業憑證。

通用 PR acceptance：無未核准 breaking change、無假 API/DTO、無無關 refactor、無 secrets 或真實 FDC/企業資料、無 skipped mandatory test 冒充 PASS。新 dependencies lockfile 與理由；測試與變更同 PR。所有 suggested file names 在實際 codebase 上調整，不為符合本文件建立空檔。

---

## 6. M1 — Minimal Integration Contract & Real Browser Spike

### 6.1 FE-PR01 — Web Runtime & Dual-service Transport

**Branch:** `feature/frontend-integration-foundation`  
**Dependencies:** 最新 master；建議 #40 審查合併後開正式 branch（若先做隔離本地 Spike，須在 merge 後 rebase/reconcile）；既有 exporter 可用；WP-0 可並行。  
**Goal:** 最小可執行 Web App，真實雙服務 proxy/URL resolution、typed transport 與可重現 build；不做正式功能 UI。

| Task | 實作步驟 | Acceptance / evidence |
|---|---|---|
| FE01-T01 | 建立最小 React/Vite/TS strict project、entry page（僅 diagnostics）；核對既有 auth-client.ts 不被破壞 | clean checkout install、typecheck、build 成功 |
| FE01-T02 | 確認 Node/npm、React、Vite、codegen、test runner 相容版本；最小依賴及 lockfile | `npm ci` 可重現；license/版本記錄 |
| FE01-T03 | 定義 Management/Gateway base prefix、expected role、trusted identity routing config | 無企業 hostname/secret；invalid config fail closed |
| FE01-T04 | Web server + dev proxy 雙前綴、API errors 不走 SPA fallback；分別設 body limit/timeouts | 兩個同名 info/health routes 實際命中正確 service |
| FE01-T05 | 核對 ASGI `root_path` 啟動配置與 `ML_GATEWAY_IDENTITY_PREFIX=/mgmt/api/v1/identity`，先以現有 config 解決 | upstream strip 與 advertised URLs 一致；內部 unprefixed probes、legacy direct clients、exporter regression；無不必要 backend refactor |
| FE01-T06 | 實作 service-aware URL resolver；檢查 origin/prefix/encoded traversal、redirect；驗證現有 links | table-driven negative tests；真實 public info/OpenAPI links；auth-required links 在 FE02/03 補證據 |
| FE01-T07 | 實際 local export、offline integrity verify、兩份 types codegen；記錄 manifest/profile/version | clean reproducible codegen；UNVERIFIED 明確標示，無手寫替代 DTO |
| FE01-T08 | native fetch thin transport，AbortSignal、bounded timeout、typed operation adapters（初期 info） | 正確 HTTP status/header；不吞 errors；與 future shared auth 組裝點清楚 |
| FE01-T09 | 建立獨立 multi-stage web image、static serving、runtime config | image 可啟動；Node build tool 不在 Python backend；無 secret build artifact |
| FE01-T10 | opt-in Compose frontend overlay，沿用現有 stack 及隔離 project；撰寫 minimal `docs/frontend/integration-contract.md`，記錄 Production ingress/packaging 差異 | 真實 Browser/HTTP probe、`management:8000` / `control:8001`、原 compose 不變、teardown、啟動指令可重現 |

**預期檔案：** `frontend/package*.json`、TS/Vite config、最小 `src/app`、`src/api/transport`、generated types/codegen scripts、web server config、Dockerfile、opt-in Compose overlay、單元與 proxy 測試、integration-contract.md。實際 filename 依 source 及 repo convention。

**Tests / Stop Gate FE-PR01：** 安裝/build/typecheck；service prefix role mismatch negative test；URL resolver encoded traversal、cross-origin、same-origin wrong prefix、double prefix、redirect；actual proxy two platform/info、health、OpenAPI URL；unknown API path 不回 SPA 200；實際 export integrity + deterministic generation。需 authenticated resource 的 status/detail/predict links 列 pending FE02/03，不以 mock 代替。若 backend root_path 問題確實存在，僅做最小修正、保留直連 compatibility、補 regression 並記錄範圍；若需跨架構大改，停止並回報。

**KFE-01–03 驗收補充：** 記錄 Local/Compose/Production upstream matrix；Compose 真實 proxy 依服務分流與 follow links，內部健康檢查及實際 exporter 維持可用。Production site Ingress、peer enrollment、獨立 image 與部署資產只做契約設計，不在此 PR 修改 K8s generator 或建立 production manifests。

**Non-goals：** 無完整 login UI、無完整 query/pagination/form engine、無 business workflows、無 K8s production rework、無新 BFF。

### 6.2 FE-PR02 — Session & Contract Adapters

**Branch:** `feature/frontend-session-and-contract-adapters`  
**Dependencies:** FE-PR01 已整合；既有 Identity/Gateway 可實測；WP D 不阻擋一般登入。  
**Goal:** 共享身份狀態、service-specific capabilities、errors、pagination、cache isolation 與 mutation policies。

| Task | 實作步驟 | Acceptance / evidence |
|---|---|---|
| FE02-T01 | 檢查既有 auth-client.ts API 與測試；相容遷移/保留 wrapper | 不重複兩套 auth implementation；既有 consumer regression |
| FE02-T02 | Shared Session Manager（token、principal、expiry、epoch、trusted transport） | 兩 client 使用同一有效 session；不向未核准路徑附 token |
| FE02-T03 | 透過既有 login/me/logout 與實際 Identity discovery | login 成功；logout 204/失敗語意正確；無 refresh 臆造 |
| FE02-T04 | safe returnTo 與 route guard；登入後 re-read resource | deep link/F5；open redirect、API route、encoded traversal 拒絕 |
| FE02-T05 | 同 epoch 401 single-flight；舊 request 不清新 session；輪替導致的失效依相同規則 | 併發 401 只一次 invalidation；late 401 / logout / login race；503/maintenance 不清有效 session |
| FE02-T06 | AbortSignal、cancel queries/polling，標 unknown mutation outcome | abort 不冒充 backend cancel；不新增 duplicate request loop |
| FE02-T07 | query keys session-scoped，clear cache + fence late writes/callbacks | 切換 tenant/actor 或同帳號重登時無資料閃現/污染 |
| FE02-T08 | role check、platform info/capabilities、me 組合 | prediction-only 成功使用 Gateway；Management business deny 不阻斷合法 Consumer |
| FE02-T09 | 解析三種 error shapes + proxy/network；X-Request-ID precedence | 413、422、401、403、404、409、429、503/504 等適用契約測試 |
| FE02-T10 | 四種 pagination adapter + bounded legacy identity list | empty filtered page、cursor expiry、changed limit、offset ceiling、non-progress 測試；無虛構 total |
| FE02-T11 | operation-specific retry/unknown outcome policy；idempotent intent handling | 同 key/payload 保持；非冪等 mutation 不 auto-retry；無通用 POST retry |

**Tests / Stop Gate FE-PR02：** unit race tests 可用 controlled promises/mock transport；actual login/me/logout/401/403、雙 capability read、prediction-only、跨 tenant negative test 需真實 HTTP；cache isolation 與 safe returnTo browser acceptance 在 FE03 完整重跑。WP D pagination/detail/Backend revocation 尚未完成時，明確保留 legacy limitation；不假裝 B11 已修。更新 contract draft、實際 auth/URL exceptions 與 policy。KFE-04/05：Client 使用 service identity 而非 replica identity，不新增 sticky-session 依賴；測 temporary unavailable 與 session invalidation，實際雙 replica 與 signing key rotation 留 M4。

**Non-goals：** 不修改 Identity domain policy、SSO/M2M、token lifetime、User Administration APIs（屬 WP D/G）；不寫完整產品畫面。

### 6.3 FE-PR03 — Real HTTP Integration Spike

**Branch:** `feature/frontend-browser-integration-spike`  
**Dependencies:** FE-PR01/02；具隔離實際 stack、可用測試 tenant/actor、實際 synthetic model+deployment；可用 UNVERIFIED local bundle。  
**Goal:** 以最小未美化畫面驗證真實 Browser → Proxy → Identity/Management/Gateway → Worker/Serving。不是完整產品 MVP。

| Task | Implementation | Acceptance |
|---|---|---|
| FE03-T01 | 最小 login form、returnTo、logout | browser 真實登入/登出 |
| FE03-T02 | 兩服務 info/capability viewer | 服務角色、permission、profile 可分辨 |
| FE03-T03 | 至少一種 Management list 及 Gateway endpoint list；選擇實際 API | 讀真實資料、empty/error/restricted；有界 page |
| FE03-T04 | follow detail_url，contract/usage/limits/version/readiness viewer | complete/incomplete 行為、generation identity |
| FE03-T05 | 用一種實際 workload schema render minimal basic form | 不硬編碼所有模型；不支援 schema 顯示 fallback |
| FE03-T06 | Raw JSON editor + runtime validator、UTF-8 bytes、shared draft | local ref/union/nested arrays、invalid input 禁 submit、roundtrip 不丟欄位 |
| FE03-T07 | 核准合成 payload 真實 predict | 200 與可核對輸出、413/422 negative evidence；不重放 timeout |
| FE03-T08 | display response provenance/request ID；與 detail generation 比對 | 不符時 refresh、警示，不將舊版本解讀為新版本 |
| FE03-T09 | 最少一種真實 async job 的 polling（建議 Training 或 Ingestion，依 fixture 可用性） | actual nonterminal/terminal + result link、unmount/abort 不取消 job |
| FE03-T10 | Playwright against opt-in Compose web image / proxy；隔離 user/test data | 無 mock happy path；可重現 commands、reports、teardown |
| FE03-T11 | Evidence report、更新 integration contract，記錄後續 blocker | revision/profile/image/contract hashes/expected-actual/HTTP ids/limitations |

**Spike playbook（S01–08）：**

| Step | Procedure | Expected evidence |
|---|---|---|
| S01 | 啟動專屬 Compose stack + web overlay；核對 dependencies、健康、測試 actor、fixture provenance | stack health；清楚區分 CLI/fixture/direct service 與 HTTP preparation |
| S02 | 從實際 browser origin 讀兩組 info，跟 OpenAPI/Identity URL；並從內部 probe/exporter 路徑驗證 | role、root_path、public links；API path 不落 SPA；原 unprefixed probes / exporter 可用 |
| S03 | Login、me；具 Management actor 與 prediction-only actor 分別測 | session、401/403、不跨 tenant |
| S04 | capabilities；optional profile missing/unavailable 不冒充 empty | 實際授權差異 |
| S05 | Endpoint list/detail，follow advertised URL；測 incomplete contract | actual endpoint、cursor、generation、usage/contract status |
| S06 | 用 approved synthetic request 經 schema validator 提交 predict | actual HTTP response、provenance、request ID；payload limit/error |
| S07 | 開啟已準備或經明確 submission 建立的 job，觀測實際 state transition/terminal result | job_id、polling trace、最後 observed state；既有終態 job 不能單獨證明 transition |
| S08 | Logout、確認舊 session 後續請求失敗；重新登入不同 tenant/account，測 deep link、cache isolation | revoke evidence、late response protection；logout failure separate scenario |

**Fixture policy：** 使用既有 backend acceptance 的合成模型/資料；實際 Gateway/Serving 執行，不用 stub 回傳成功 prediction。若 fixture 透過直接 service calls/CLI 準備資源，記錄其界線，不稱完整 public HTTP ML lifecycle。若真實 runtime 無法啟動，報 BLOCKED 並保留可驗證的 unit/proxy evidence，不降低 M1 gate。

**M1 Stop Gate（待實際執行）：**

- [ ] 雙 prefix 及 role routing 正確；advertised identity/info/schema/detail/status/predict URLs 可用；惡意 URL 不送 token。
- [ ] 實際 export + integrity verify + dual type generation；標記 provenance 與 profile。
- [ ] 真實登入、capabilities、prediction-only access、403、cross-tenant isolation。
- [ ] Concurrent 401、expired/late response、logout/relogin、cache isolation、returnTo 安全。
- [ ] 四種 pagination 語意的 adapter tests（可使用構造回應）；實際掛載的 representative APIs 做 HTTP 驗證，未掛載的 profile 標明限制。
- [ ] 實際 workload schema、raw JSON roundtrip、UTF-8 limit 及 413/422。
- [ ] Real synthetic prediction + response provenance；至少一種真實 async polling lifecycle。
- [ ] Browser E2E 經 Compose web proxy 完成；保留測試 report，清理 stack。
- [ ] Minimal integration contract 更新為實測結論；任何未完成 mandatory case 為 FAIL/BLOCKED/NOT RUN，不宣告 M1 PASS。
- [ ] KFE-03：雙前綴與完整 Identity prefix、內部 health、legacy direct API、實際 exporter regression 皆有適用證據；不以 mock 代替。
- [ ] KFE-04/05：失效 Session、暫時 503/maintenance、重新登入與 late responses 不污染 cache；記錄實際 HA/rotation 未於單 replica Compose 驗證的限制。

M1 可先取得 0D 的 spike 範圍證據，但不代替 0B 完整 backend-stack 或 0C verified release artifact。M1 通過後開始正式 Layout 定案；M1 prototype 可保留為 test harness 或逐步演進，不強迫全部重寫。

## 7. M2 — Architecture, IA & Production Frontend Foundation

**Before implementation:** M1 evidence review；產品 owner 與工程團隊確認 D01–06；沿用 v1.1 的 14 wireframes，重新討論使用者工作流程、頁面 inventory、interaction states、desktop-first visual style（白底、低飽和 Morandi，需人工確認）；將結論與實測 findings 整合 `docs/frontend/architecture.md`。設計工作可在 M1 並行探索，但不提前鎖死 UI 或 feature contracts。

### 7.1 FE-PR04 — Application Shell

**Branch:** `feature/frontend-application-shell`  
**Dependencies:** M1、核准 IA/layout；沿用 session/transport，不重做。  
**Scope:** 正式 shell、navigation、route guard、最小 design tokens/UI components。

| Task | Implementation | Acceptance |
|---|---|---|
| FE04-T01 | 核准 workspace / route inventory；每個 resource 可直接進入 | D01–03 記錄；無 fake Project |
| FE04-T02 | App shell：header、nav、workspace switching、tenant/principal label | 同一 session；切換不重新登入或洩漏 data |
| FE04-T03 | capability/permission-aware navigation、direct route guard | prediction-only、scientist、reviewer、operator 差異；backend 仍強制 |
| FE04-T04 | design tokens、最小 reusable button/table/form/status/error/empty/loading | 不建大型 UI framework；可用性、keyboard/focus、對比度測試 |
| FE04-T05 | routes、safe deep links、not found/forbidden/optional unavailable pages | F5、back/forward、invalid returnTo、stale links |
| FE04-T06 | 只用有證據的 resource summaries；可有輕量 overview links | 無虛構 counts、health、trend；未開發 feature 不偽裝可用 |
| FE04-T07 | browser/component tests、更新架構與 IA 變更 | 多角色 smoke、render error states、M1 regression |

**Stop Gate：** human-reviewed IA/design baseline；shell 透過真實 session/capabilities 顯示合理功能；禁止無權 deep link；沒有正式假產品頁面。未通過的 runtime gate 不因 shell 完成而關閉。

### 7.2 FE-PR05 — Resource Workflow Foundation

**Branch:** `feature/frontend-resource-workflow-foundation`  
**Dependencies:** FE-PR04/M1 contracts；實際 domain schema 可讀。  
**Scope:** 共用 polling、query/cache、schema draft、handoff、mutation safety。不要提前做四套未使用完整 state adapters；由實際 features 驗證其差異。

| Task | Implementation | Acceptance |
|---|---|---|
| FE05-T01 | 共用 polling scheduler/hooks，domain policy 由 feature 提供 | unmount/visibility/expiry、bounded backoff、terminal predicate 測試 |
| FE05-T02 | query key/invalidation conventions、session fence、stale state | 不污染其他 tenant/profile/service；route 更新後 refresh |
| FE05-T03 | generic form controls + Raw JSON editor + validator；只覆蓋已觀測 schema | `$defs`/local `$ref`/union/tensor fallback；不支援明確拒絕 |
| FE05-T04 | resource context parser、prefill/re-read/version validation | snapshot→dataset、dataset→training、job→clone 的純 navigation 測試 |
| FE05-T05 | intent/double-submit、retry/ambiguous outcome helpers | 同 key/payload replay 與 non-idempotent lookup；不提交虛構 fields |
| FE05-T06 | diagnostics copy / role handoff utilities | sanitize，無 token/原始 payload，接收者重新授權 |
| FE05-T07 | unit/integration tests、doc examples、frontend CI fast checks | M1 regression；至少兩個實際 consumer 再抽象；避免空 generic engine |

**M2 Exit：** architecture.md 定案、IA/layout 人工確認、shared contracts 可測，M1 regression 不退化。正式 feature 開發前取得 verified target contract baseline 或標為未 qualified 的工程分支；不把未驗證 prototype 合併等同正式發布。

---

## 8. M3 — Vertical Feature Delivery

Feature PR 順序以 Model Service Portal 先行，再 Data → Dataset → Training → Governance → Deployment → Operations → Identity。允許獨立功能並行；不強制每一個 PR 包含完全相同數量的程式碼。各 PR 的 API path 應以 v1.1 §3、commit-pinned source 及實際 target OpenAPI 核對為準；下述 path 為前次已確認的介面或 API family，不是新增需求的假 endpoint。每個 PR 都須完成 Main/Alternative/Exception flows、Loading/Empty/Restricted/Unavailable/Stale 狀態、對應 runtime evidence 與 §5 通用 gate。

### 8.1 FE-PR06 — Model Service Portal

**Branch:** `feature/frontend-model-service-portal`  
**UC:** 15, 16, 17, 18（human self-service 與開發整合說明）；UC-19 正式 M2M 不在此 PR。  
**Dependencies:** M2；Gateway profile、真實 deployment 與 contract；WP E1 若尚未合併，使用現有 generation compare 行為。

| Task | Implementation | Acceptance |
|---|---|---|
| FE06-T01 | Gateway catalog：`GET /api/v1/prediction/endpoints`，opaque cursor、已載入範圍 search | prediction-only actor、tenant scope、cursor invalid/expiry、empty vs unavailable |
| FE06-T02 | Service detail：follow `detail_url` 或 verified detail operation；顯示 model/version/generation、observed_at、route_state、readiness | `readiness=unknown` 不顯示綠燈；無 internal runtime URI |
| FE06-T03 | Contract inspector：technical schema、units、preprocessing、limits、usage、digest/revision | null/unknown 如實；incomplete 不自行生成範例 |
| FE06-T04 | 自動 Playground gate：complete + nonnull contract + top-level request_example + authorization | incomplete、missing schema/validator support 禁自動操作 |
| FE06-T05 | schema-driven form/JSON editor、synthetic example、serialized bytes limit | 複雜 tensor 可驗證輸入，不存敏感 payload，不自動 FDC preprocessing |
| FE06-T06 | POST predict 至可信 `predict_url`；顯示 workload-specific output、actual provenance、request ID | real synthetic inference；MLP uncalibrated score 不視為 probability；EBM outputs 按 contract 呈現 |
| FE06-T07 | generation changed 時 refresh detail/警示，保留本次結果真實 identity；guard 若已提供則依新版 contract 接入 | upgrade race、不 blind retry、無虛構 header |
| FE06-T08 | sanitized request examples / integration guide、error/retry、caller-owned history | 不包含 token、企業地址、永久 credentials；清楚標示 M2M 尚待 qualification |

**API / evidence:** Gateway `/api/v1/platform/info`、capabilities、`/api/v1/prediction/endpoints[/{endpoint_id}]`、`POST /api/v1/prediction/predict`；可信 Identity endpoint 可在 Management origin/prefix。G-01/03/07/08 applicable tests；G-03 不要求 Management business permission，仍允許可信 Identity API。

**Stop Gate:** prediction-only user 透過實際 browser 完成 discovery → contract → approved synthetic prediction → provenance；denied/legacy/unknown/route race 表現正確。WP G 未完成時不宣告正式 M2M。

### 8.2 FE-PR07 — Data Discovery & Ingestion

**Branch:** `feature/frontend-data-discovery-ingestion`  
**UC:** 01–03。**Dependencies:** M2；實際 optional Catalog/Ingestion profile；核准的 data source / synthetic fixture；live Databricks qualification separate。

| Task | Implementation | Acceptance |
|---|---|---|
| FE07-T01 | Catalog connection → catalog → schema → table → columns 樹/表；實際 query aliases | metadata-only，filtered empty pages，無 raw row preview/任意 SQL/Delta version discovery |
| FE07-T02 | Approved Source list，與 Catalog candidate 分開；呈現 source/version/schema 與可擷取範圍 | `ml:ingest` 與 catalog access 分別授權；發現 table 不等於可擷取 |
| FE07-T03 | Source registration/version config：projection、predicate、budget、actor grants 等實際核准欄位 | `ml:source:manage`、tenant/policy、immutable version；未授權者僅 handoff |
| FE07-T04 | source disable/enable 依實際 contract 顯示；變更確認與 re-read | 不假設 disable 撤銷已 acquired work；不 blind replay |
| FE07-T05 | Ingestion config：精確 source version、extraction inputs/budget；review/submit | same idempotency key + payload 恢復、different payload conflict |
| FE07-T06 | Ingestion list/detail + domain state/polling/error/recovery，依實際 API 有界分頁 | 202 != PUBLISHED；retry eligibility、cancel 僅實際支援才開放 |
| FE07-T07 | published Snapshot list/detail，manifest_digest/schema，Build Dataset CTA | re-read immutable identity；只導向 draft、不 auto build |
| FE07-T08 | catalog/source/job pagination edge cases、profile disabled / dependency unavailable、role handoff | 實際 HTTP negative tests；不把 503 當 empty |

**API / evidence:** `/api/v1/catalog/connections`、`/api/v1/catalog/{connection_ref}/{catalogs|schemas|tables|columns}`（按各 endpoint 實際參數）、`/api/v1/ingestion/available-sources`、source/version management、ingestion job/snapshot endpoints。依 v1.1 UC-01～03 核對 route 與 grant。G-01/02/04/05/07/08。禁止 UI 直接連 Databricks/MES/Oracle 或輸入任意 upstream credentials。

**Stop Gate:** 至少在核准 test profile 經真實 HTTP 驗證 source authorization、ingestion 與 published snapshot，清楚標示現場外部連線未 qualification 的項目；無自動 registration/build。

### 8.3 FE-PR08 — Dataset Workspace

**Branch:** `feature/frontend-dataset-workspace`  
**UC:** 04–05。**Dependencies:** FE-PR07 或已發布相容 Snapshots；Builder v1/v2、dataset metadata/lineage contract。

| Task | Implementation | Acceptance |
|---|---|---|
| FE08-T01 | Builder discovery、version selector、detail schema | v1 預設與 v2 explicit；依 API 實際 supported version |
| FE08-T02 | dynamic `input_roles` mapping、compatible published snapshots、manifest digest | 不硬編碼 fdc/wafer；可接受多 inputs；unauthorized/invalid digest blocked |
| FE08-T03 | version-specific request_schema、submit_example、aggregate/native limits；dataset ID/version | v1 canonical `ebm-raw-input-v1`、v2 native `ebm-native-row-v1`（依實際 registry） |
| FE08-T04 | 明確 review + idempotent submit Build Job | same key/payload replay；version conflict；提交前提示目前無公開 Cancel Build API |
| FE08-T05 | build jobs list/detail、poll status_url、read result | 202 != success；失敗不建立虛假 Dataset；無 browser-driven transformation |
| FE08-T06 | DatasetVersion list/detail、metadata、schema、content/receipt digest | immutable version；legacy/incomplete/restricted 不混成 success |
| FE08-T07 | Lineage/receipt renderer，依 receipt_version 分流 v1/v2 | v2 transformation evidence、input/canonical contracts、quality policy、canonical digest、counts；不造 profiling |
| FE08-T08 | Use for Training CTA + compatible recipe context | URL 僅 resource identity，re-read/auth，不 auto train |

**API / evidence:** `GET /api/v1/datasets/builders`、`GET /api/v1/datasets/builders/{builder_id}/versions/{version}`、POST/GET `/api/v1/datasets/build-jobs`、job detail/result、dataset/version metadata、`GET /api/v1/datasets/{dataset_id}/versions/{version}/lineage`。兩版都需實際 result 與 receipt；v2 transformation 為 backend 內部執行。G-02/04/05/07/08。

**Stop Gate:** v1/v2 各驗證 published inputs → explicit build → immutable DatasetVersion → receipt/lineage；unsupported schema 或超限不得成功；restricted evidence 正確；沒有新 transformation service 或取消 API。

### 8.4 FE-PR09 — Training & Experiment Studio

**Branch:** `feature/frontend-training-experiment-studio`  
**UC:** 06–10。**Dependencies:** FE-PR08 或有效 DatasetVersion；核准 Recipe/Resource Profile；實際 training stack 與 evaluation policy。

| Task | Implementation | Acceptance |
|---|---|---|
| FE09-T01 | Recipe/version、resource profile、immutable compatible dataset discovery | 依 recipe/dataset contract 相容性，不以 Builder 版本代替 |
| FE09-T02 | spec_schema/submit_example 配置 model/hyperparameters/seed；review | schema-driven，不任意 Python/GPU/超出已核准 workloads |
| FE09-T03 | Training submission + idempotency intent；保存 job_id/status_url | 202 != successful fit；same key/payload within retention；key conflict |
| FE09-T04 | Job Monitor：state、phase、attempt、revision、heartbeat、model_binding_id、actual persisted metrics | 無 progress 猜測；heartbeat != physical health；fit != model publication |
| FE09-T05 | job detail、spec、attempts、result/binding navigation；只顯示實際可見 evidence | owner/tenant permissions、partial lineage、poll recovery |
| FE09-T06 | Compare Experiments：有界多 Job、相同/可比較 metric semantics 與 units | missing 值不當 0；不直接讀 MLflow、不虛構 cross-experiment search 或 streaming |
| FE09-T07 | Reproduce / Clone Spec：讀固定 resolved spec、核對 dataset/code/env evidence，建立新 intent | UC-09 新 Job、新 key；非承諾 bitwise reproducibility；保留原 job identity |
| FE09-T08 | Retry Failed Job：依 backend terminal eligibility 與 retry_of_job_id 契約 | UC-10 與 Clone 分開；非終態不 blind retry；新 key |
| FE09-T09 | cancel（實際 contract 允許時）、NEEDS_RECONCILIATION、diagnostics/runbook handoff | CANCEL_REQUESTED != stopped；不提供 force-success/fail；保留 request/job/attempt IDs |

**API / evidence:** `/api/v1/training/recipes`、`/recipes/{recipe_id}/versions/{version}`、`/resource-profiles`、POST/GET `/api/v1/training/jobs`、job detail/spec/attempts、實際 cancel/retry submission contract、registry evaluation read。確切 method/path/DTO 由 target schema 核對。G-02/04/05/07；MLflow tracking evidence 如未公開則不顯示。

**Stop Gate:** actual job lifecycle、idempotency、failure/recovery、clone vs retry 語意通過；完成 training 後只在真實 binding 可見時引導 review，無自動 approve/deploy。

### 8.5 FE-PR10 — Model Registry & Governance

**Branch:** `feature/frontend-model-registry-governance`  
**UC:** 11–13。**Dependencies:** FE-PR09 或已有 candidate binding；authorized reviewer；受控 contract publication CLI。

| Task | Implementation | Acceptance |
|---|---|---|
| FE10-T01 | Model family / immutable binding list/detail；以 binding_id 而非模糊 latest alias | tenant、fixed version、manifest identity |
| FE10-T02 | Evaluation summary、policy decision、report/dataset/binding digests、recorded vs verified evidence | allowlisted metrics；無虛構 sample report；policy pass != human approval |
| FE10-T03 | Model lineage：training/dataset references，restricted/incomplete 狀態 | 不洩漏 withheld IDs；無 bypass |
| FE10-T04 | Approval form：精確 binding/evaluation/environment，review confirmation | `ml:model:approve`；policy/digest/environment backend enforce；非冪等先查證 |
| FE10-T05 | Approval records read、authorized deploy CTA | pinned approval identity；不混用環境；不創造 reject/comment/assignment workflow |
| FE10-T06 | Read published technical contract / reviewed usage；UC-13 CLI handoff：核准範本與 sanitized resource refs | 不新增 Web mutation、任意 command execution；讀回確認 actual publication |
| FE10-T07 | deployment 前 contract preparation + deployment 後 Gateway verification handoff | completeness warning 依環境 policy；不宣稱 B06 hard gate 已存在 |

**API / evidence:** `/api/v1/model_registry/bindings`、model family、binding `contract`、`lineage`、`evaluation-results`、`approvals`；approval mutation 採實際 binding/fixed model-version route；CLI publication 依現有 operator docs。G-01/02/07；詳細 evaluation payload 若未公開保留 gap。

**Stop Gate:** reviewer 依 actual policy evidence 核准固定模型與環境，backend 拒絕不符條件；CLI handoff 與 HTTP 流程明確區分；不偽造 contract publish API。

### 8.6 FE-PR11 — Deployment & Manual Retraining

**Branch:** `feature/frontend-deployment-requalification`  
**UC:** 14,20,21,26（手動）。**Dependencies:** FE-PR10/09；Gateway model portal；WP E1/E2/E3 依所需 Production controls；B06 policy 待決。

| Task | Implementation | Acceptance |
|---|---|---|
| FE11-T01 | deployment list/detail、endpoint assignment/history、observed SQL state/route_revision/generation | ACTIVE != ready；不顯示未觀測 health |
| FE11-T02 | deploy approved binding form、environment、approval/evaluation/contract checks、explicit confirm | POST 202 != active；capacity/pending rollout conflict；無 auto submit |
| FE11-T03 | poll deployment lifecycle；read endpoint current route；必要時 authorized Gateway smoke prediction | 比對 actual generation/provenance；readiness 保留 unknown；非 predict actor 透過 handoff |
| FE11-T04 | Upgrade：比較 current/new binding/contract，保留 compatibility warning；提交前 reread | 無現有 hard gate 時不假裝強制；WP E1 precondition 若合併才接入 |
| FE11-T05 | Rollback：選明確歷史 deployment ID，顯示原 binding/approval、當前 route，明確告知會建立新 generation | 不修改歷史；失敗保留原 active route；若 eligibility 未強化不稱已驗證舊版 |
| FE11-T06 | ambiguous mutation recovery：先查 history/state；WP E2 合併後依 idempotency/origin contract | timeout 不 blind retry；不虛構新 request fields；concurrent mutation conflict |
| FE11-T07 | 若 WP E3 已實作且 release scope 需要，接入 authorized deactivation、reason、pending rollout/retirement 狀態 | 未實作則無可點停用按鈕，明確 runbook；不得 stop pod 代替停用 |
| FE11-T08 | 手動 retrain/requalify：從既有 model/job spec clone 或選新 dataset → 新 training → review → approval → contract → deploy | 不跳過 human review；每個新 resource identity 可追溯；無自動 retrain API |
| FE11-T09 | route change / failed rollout / rollback new generation 實際 regression；cache invalidation | 舊 route 不被錯誤標記；actual inference provenance；受控資源釋放 |

**API / evidence:** POST/GET `/api/v1/deployments`、`/{deployment_id}`、`/{deployment_id}/rollback`、`/endpoints`、`/endpoints/{endpoint_id}`、`/endpoints/{endpoint_id}/history`、`/{deployment_id}/events`；registry/approval/contract 與 training/dataset reads。B01/B03/B04/B05/B06/B13 的候選 API 需實際合併與重新 export 才可用。G-02/04/05/06/07。

**Stop Gate:** 受控測試環境成功 rollout、候選失敗保留既有 route、rollback 建立新 generation、核對 actual inference。Production deactivation / compatibility / M2M 等未通過則 production scope BLOCKED，不影響已驗收的一般 staging 功能。

### 8.7 FE-PR12 — Operations & Incident Investigation

**Branch:** `feature/frontend-platform-operations`  
**UC:** 22–23。**Dependencies:** FE-PR10/11/09/08 查詢能力；WP F 的 global metrics authorization 必須先確認才可展示相應 metrics。

| Task | Implementation | Acceptance |
|---|---|---|
| FE12-T01 | 根據 caller-owned request ID/provenance 建立 incident reference（不儲存原始 payload） | 無自造 prediction history 查詢；手動輸入合法 reference |
| FE12-T02 | deployment→binding/evaluation/approval→training→dataset lineage 導覽 | 每階段 reauthorize；missing/restricted/null 如實 |
| FE12-T03 | bounded subject audit (`/api/v1/platform/audit-events`)，實際 time bounds 與 pagination | tenant/permission；只顯示 persisted events；空頁 != 所有事件不存在 |
| FE12-T04 | deployment events 依實際 contract；若 WP F 未完成，僅 creation evidence | 不拼裝 fake transition timestamps；WP F 合併後 render durable events |
| FE12-T05 | management/gateway health 與目前可查 job/deploy statuses | per-service health 不等於 endpoint readiness；last observed time |
| FE12-T06 | `/metrics` 只在授權 scope 確認時顯示；核准外部 observability deep link | 不將 global metrics 當 tenant；無未接通 latency/SLO/queue/drift |
| FE12-T07 | operator runbook、diagnostic copy、reconciliation handoff | 不提供 force recovery / raw queue or log access；無敏感資料 |

**Stop Gate:** 至少一個 actual prediction provenance 的追溯案例、partial/restricted lineage、audit read、failure diagnostics；metrics 授權未確認就 gate 掉。G-01/05/07/10 applicable；G-09 外部 incident traceability 需企業測試。

### 8.8 FE-PR13 — Identity Administration

**Branch:** `feature/frontend-identity-administration`  
**UC:** 24。**Dependencies:** WP D（B09/B10 API + B11 session lifecycle；B12 依決策）、FE-PR02/04；實際新 OpenAPI artifact。

| Task | Implementation | Acceptance |
|---|---|---|
| FE13-T01 | authorized Users list 使用正式 paginated contract | >100 users 可遍歷；tenant/filter/page semantics 真實；legacy list 保留兼容 |
| FE13-T02 | User Detail GET、safe refresh、direct route guard | cross-tenant 404/deny；timeout PATCH 後可 reread |
| FE13-T03 | Register form：依實際 username/password/permissions contract | no plaintext persistence/log；不可授予無權 permission；不盲目 retry |
| FE13-T04 | edit active / replacement permissions：read current、review diff、explicit confirm | 不修改自己；backend enforced permissions；revision 若 WP D 支援才送 |
| FE13-T05 | deactivation/reactivation 依後端已核准安全語意，清楚顯示重新登入 | old session 不復活（WP D test）；不聲稱所有已在途操作被撤銷 |
| FE13-T06 | ambiguous PATCH recovery、last-admin/operator recovery guidance | reread current user；不覆蓋 intervening update；不得假造 recovery endpoint |
| FE13-T07 | 多 actor/tenant、permission refresh、session lifecycle browser tests | 管理權限與 model producer/consumer 分離；不顯示 password hashes/secrets |

**API:** 既有 `/api/v1/identity/login`、`/me`、`/logout`、`/register`、`/users`、PATCH `/users/{user_id}`；新 paginated endpoint 與 GET detail 由 WP D 依相容性決策定案。G-01/04；保留既有 auth-client compatibility。

**Stop Gate:** B09/B10/B11 實際合併及 runtime tests 完成；完整 tenant users 可查、更新後可重讀；停用/重啟不復活舊 session。若 WP D 未完成，最多開發清楚標示的 limited UI，不宣告 UC-24 完整驗收。

---

## 9. Backend Closure Work Packages（與 M1～M3 並行）

### 9.1 WP-0 — Integrated Runtime Acceptance & Verified OpenAPI

**Priority:** P0 formal contract baseline。**Proposed branch:** `fix/frontend-contract-runtime-acceptance`（只有確認缺陷才開）。  
**Existing baseline:** PR #39 exporter/workflow 已整合；正式驗收須取得與目標 revision/profile 相符的 runtime evidence 及 verified artifact。個別 CI 修復不列入本工作包的新增開發範圍；若已由其他工程完成，重用其實際驗收證據，避免重複修復。

| Task | Procedure | Acceptance |
|---|---|---|
| W0-T01 | 查最新 master、CI runs/checks、artifact metadata，核對 checkout SHA / tested merge revision | 真實 source/run/profile；不以舊 green check 代替 |
| W0-T02 | inspect `.github/workflows/ml-ci.yml`、`compose.ml.yaml`、acceptance overlay、dependency graph，核對目標 profile 的啟動與驗收契約 | 確認必要 dependencies、build/start、health readiness 與 TLS/CA 設定；重用既有工程證據，不重複處理獨立 CI 修復任務 |
| W0-T03 | 在 disposable stack 重現 startup，記錄 migration、SQL、RabbitMQ、MongoDB、Redis、MLflow/MinIO/init/tracking DB 等適用 dependencies | ready/healthy 或明確 one-shot 完成；實際 logs sanitized |
| W0-T04 | 僅修已證實 blocker；如漏 build/start，最小補足且保留 independent pre-start image IDs | 無重造 CI、無刪除 mandatory tests、保留原 artifact/cleanup |
| W0-T05 | 執行既有 acceptance runner（前次 `scripts/verify_ml_acceptance.py --require-stack`），核對實際 flags/env/profile | required tests 無 skip、全 lifecycle actual evidence、external qualification separate |
| W0-T06 | 依現有 PR #39 流程 build image → 記錄 expected IDs → start no-build → inspect running IDs → export actual HTTP | source revision 與兩 service image association 一致；不把 local Docker ID 當 registry digest |
| W0-T07 | strict offline verify、upload `frontend-api-contracts-compose-acceptance`；查實際 artifact 包含兩 schema+manifest | trusted CI run、hashes、profile、verified consistency；實際 artifact 可取得 |
| W0-T08 | coverage matrix：現有 actual HTTP、ASGI、fixture/CLI、未覆蓋與 external profile 分離 | 不以 mock/OpenAPI 代替真實 business acceptance；最小補測必要缺口 |

**Expected output:** verified bundle、CI run URL、actual checkout SHA、image identities、test report、coverage matrix；若已全通過不新增修正 PR。參考 `scripts/export_openapi.py`、`tests/ml/test_openapi_export.py`、`docs/frontend-integration.md`、existing acceptance workflow。Formal target profile 如不同於 Compose，需額外適用驗收；不可宣告 Kubernetes Production 已因 Compose 綠燈而完成。

**Stop Gate:** 0B/0C 真實證據完整；FAIL/BLOCKED 保留具體原因。M1 local development 不等待此 gate，正式契約與 release 不可繞過。不把 Compose acceptance 的成功用於替代 K8s mandatory check；正式合併/發布依 repository review policy 及目標 revision 的實際驗收證據。

### 9.2 WP D — Identity Administration & Session Safety

**Priority:** B09/B10 為 UC-24 完整功能前 P0；B11 企業上線前安全 P0。拆為兩個候選 PR；保留現有 Identity domain/ports/adapters 和所有舊 clients。

#### D1 — User Discovery Closure

**Branch:** `feature/identity-user-discovery`；**Findings:** B09、B10。

| Task | Design / action | Acceptance |
|---|---|---|
| D1-T01 | 核對 `src/api/identity/routers.py`、schemas、service、repository ports、Mongo adapter、`frontend/auth-client.ts` | 確認 legacy limit-only list 與 get_user existing persistence |
| D1-T02 | 選擇相容 pagination：保留舊 GET `/users` array response；另建明確 paginated collection（path 待設計，不在此定義為既有） | legacy contract 無 breaking；stable sort/tie-breaker；有界 limit、continuation semantics |
| D1-T03 | 以 tenant-scoped query 實作 page；必要 index 隨 migration/既有 index provisioning 設計 | >100 users 可遍歷；無 cross-tenant leakage；空頁/invalid token/limit；併發資料變更語意明確 |
| D1-T04 | 新增 `GET /api/v1/identity/users/{user_id}`（PROPOSED），重用 repository get_user，`identity.users.read` | safe UserResponse；cross-tenant/not found/permission；不回 password hash |
| D1-T05 | typed response/error/OpenAPI operation IDs、legacy auth client regression、docs/UC-24 gap 更新 | 新 contract 可實際 export；前端不手寫猜測 API |
| D1-T06 | real Mongo/HTTP tests：create、page、read、PATCH 後 reread、ambiguous timeout recovery | multi tenant/actor、cap、sort、401/403/404；不以 fake repository 代替正式驗收 |

**Stop Gate:** 兩個缺口實際關閉，無舊 response shape 改動，target profile verified contract 可供 FE-PR13。

#### D2 — Session Invalidation & Account Mutation Safety

**Branch:** `fix/identity-session-invalidation`；**Finding:** B11，B12 依安全政策評估。

前次 source 推導：停用 `active=false` 可拒絕後續 authentication，但舊 session record 未必撤銷；重新啟用且 session 未過期時可能復活。先以真實測試重現，再依核准政策處理，不把「session record 還存在」單獨視為 exploit 已重現。

| Task | Design / action | Acceptance |
|---|---|---|
| D2-T01 | 確認正式停用政策：禁止舊 session 復活；定義 in-flight request boundary | security decision 記錄；不宣稱能撤回已完成操作 |
| D2-T02 | inspect login/session issuance、authenticate、Mongo user/session updates、`src/infrastructure/ml_identity.py`、Management/Gateway/Serving resolvers | 列出所有 authentication paths 與 race windows |
| D2-T03 | 評估 account session epoch / credential version 或現有 Mongo 支援的等價原子策略；版本與停用同步寫入，session bind/check current value | 不只非原子 update_many；舊 session 無法在 reactivation 復活；處理 concurrent login/deactivate/reactivate |
| D2-T04 | legacy sessions/users migration 與 fail-closed policy，處理 mixed-version rollout/rollback | 不以缺省欄位默默接受舊 token；可控重新登入；deployment compatibility 記錄 |
| D2-T05 | 所有服務一致檢查 session validity/active/permission；logout revocation 保留；符合 #40 coordinated JWT rotation 與 mixed-version policy | Management/Gateway/Serving real regression；token replay 被拒絕；opt-in HA 每個 replica 驗證，切換/輪替不復活舊 session |
| D2-T06 | B12 conditional update：評估 User revision/compare-and-set 與既有 whole-permission replacement；確認 last-admin recovery policy | 未核准則保留 read-before-retry limitation；若實作須 atomic compare、stale reject、legacy compatibility |
| D2-T07 | security tests：deactivate→reactivate→old token、concurrent login、permission change、logout、cross-tenant、last admin policy（如適用） | unit + actual Mongo/HTTP；fail closed；無 secrets/logging 洩漏 |

**Stop Gate:** B11 依核准語意被重現並修復，所有驗證 path 一致；B12 採納或 deferred 有明確理由。若既有安全政策不同，提出決策而非擅自更改 account behavior。禁止新 IAM/SSO framework。

### 9.3 WP E1 — Prediction & Deployment Consistency Guards

**Branch:** `feature/prediction-deployment-preconditions`；**Findings:** B01、B03；P1，固定版本/高風險產線場景可提升 P0。

| Task | Implementation design | Acceptance |
|---|---|---|
| E1-T01 | 核對 Gateway active route lookup、readiness、response provenance、route recheck；deployment internal expected_route_revision fencing | 分清 client intent 與 controller fencing；不移除原保護 |
| E1-T02 | 定義 optional prediction precondition（候選 `X-Expected-Generation`）；error semantics / header type / validation / backward compatibility | 無 header 行為保持；malformed 不執行；錯 generation 在 inference 前拒絕 |
| E1-T03 | guard 應與 authoritative route observation 一致；保留 invocation 後 route recheck | race：detail gen12、route gen13、predict expected12 → reject；in-flight route changes 不回錯 identity |
| E1-T04 | 設計 optional deployment `expected_route_revision`，create/rollback 同等保護；在既有 locked transaction 對 current route compare | stale intent reject，無新 generation/副作用；不只 UI GET-before-POST |
| E1-T05 | OpenAPI/docs/errors、legacy client、concurrency tests、實際 PostgreSQL/runtime validation | 同 revision 競爭、route missing/new endpoint、generation change；舊客戶端兼容 |

**Boundary:** generation guard 不固定 mutable reviewed usage revision；如產品需要 contract digest/usage revision pin，另行決策。API 最終欄位與 status code 由設計與現有 error contract 定案。FE 先保留已存在 metadata，合併後才 codegen 新 guard。

**Stop Gate:** 實際 stale/valid/legacy paths 驗證，無新 inference 或 deployment side effects on rejected preconditions；現有 fencing/provenance regression 不退化。

### 9.4 WP E2 — Deployment Idempotency & Rollback Semantics

**Branch:** `feature/deployment-mutation-safety`；**Findings:** B04、B05。**Priority:** P1，多人 production deployment 前。

| Task | Implementation design | Acceptance |
|---|---|---|
| E2-T01 | 分析現有 Training/Ingestion/Build idempotency ports/SQL、deployment create/rollback transaction | 重用合適模式，不加不一致 Redis-only cache |
| E2-T02 | 定義 optional Idempotency-Key（PROPOSED）、tenant/actor/operation scope、canonical request fingerprint、retention/replay/re-auth rules | 同 key/同 intent → 原 accepted ID/generation；不同 payload conflict；重放仍需授權 |
| E2-T03 | 將 idempotency record 與 deployment admission/audit 在同一 durable transaction 提交；race/commit ambiguity 測試 | concurrent duplicate、response lost after commit、process restart 不建第二 generation；失敗 transaction 不留假成功 |
| E2-T04 | Rollback policy 決策：現有是 redeploy previous binding/approval；是否限制曾 ACTIVE 的已驗證歷史 deployment | 無政策前不擅自禁止；若限制需持久可信曾 active evidence，不以現 state=RETIRED 猜測 |
| E2-T05 | 持久化 rollback origin identity、必要 reason、audit（若核准）；沿用 create/admission/controller | 新 generation、不可變歷史、approval/environment 檢查、明確 rollback trace |
| E2-T06 | tests：duplicate create/rollback、key conflict、stale guard 組合、capacity/failure、rollback target policy、legacy | replay 應依已定義順序回原結果而非被自身新 revision 錯誤拒絕；不破壞 fencing |

**B06 decision:** 新舊 model contract compatibility 與 complete reviewed usage 是否為 Production hard gate；先由 Product/Fab/Security 定義 breaking change、適用 environment、legacy/rollback policy，必要時另立最小 PR。UI soft warning 不取代強制規則。未決不可假造 enforcement 或擅自 block 所有 staging deployments。

**Stop Gate:** 明確 durable idempotency / rollback semantics 及 actual concurrent tests；未採納 eligibility/reason/hard gate 的項目清楚保留，不建立獨立 Rollback Engine。

### 9.5 WP E3 — Endpoint Deactivation & Safe Retirement

**Branch:** `feature/endpoint-deactivation`；**Finding:** B13（新增）；Production P0，非一般 MVP blocker。設計需獨立 review，不能只刪 Serving Pod。

```mermaid
flowchart TD
  A[Authorized deactivation intent] --> B[Validate actor / tenant / endpoint / expected revision]
  B --> C[Atomic route fencing + durable inactive intent]
  C --> D[New predictions rejected]
  C --> E[Prevent pending rollout / recovery from reactivating]
  E --> F[Retire runtime safely]
  F --> G[Confirm stop then release capacity]
  G --> H[Audited inactive state]
  H --> I[Explicit authorized redeployment to reactivate]
```

| Task | Implementation design | Acceptance |
|---|---|---|
| E3-T01 | 確認 deactivation 語意：tenant, endpoint, permission, reason, target route/revision, repeat behavior, reactivation policy | 明確操作 contract；不與 rollback/cancel 混淆 |
| E3-T02 | inspect SQL routes/deployments、controller recovery/activate/fence/retire、Gateway recheck、K8s executor | 識別 active + pending + reconcile + in-flight race，不引入新的 scheduler |
| E3-T03 | 設計 authoritative SQL 原子 unassign/revision fence + durable inactive intent（實際 schema 依現有 domain） | 新推論不得路由；pending rollout/late activation 不能復活 endpoint；transaction race tests |
| E3-T04 | 安全處理 in-flight prediction：定義 cutoff/response behavior，維持 Gateway recheck，對已發出的結果不承諾撤回 | cutoff 後拒絕新 request；進行中 request 依定義處理，無未授權結果 |
| E3-T05 | Controller 按現有 lifecycle retire，確認 physical stop 再 release；crash/restart/recovery 保持 inactive | no premature capacity release；無自動 recreate/activate；實際 runtime tests |
| E3-T06 | authorized public mutation、status/audit projection；保存 actor/reason/endpoint/generation；依現有 API 標準與 compatibility | tenant isolation、stale conflict、idempotent/repeated intent policy；no blind replay |
| E3-T07 | explicit approved redeployment/reactivation；與 upgrade/rollback/idempotency 整合 | 只有新的核准 intent 可恢復；不從健康 probe 自動啟用 |
| E3-T08 | actual Compose/必要 K8s qualified profile scenario、operator runbook、UI contract；遵循 #40 管理員 owned admission、existing Native Serving executor | active/pending/crash/concurrent activate/in-flight/retirement 全面證據；真實 admission allow/deny、UID-fenced retirement、Control restart/no recreate |

**Stop Gate:** real route unassignment、recovery fencing、new prediction denial、safe runtime cleanup、explicit reactivation、audit evidence 全部驗收；尚無此能力不得用「Stop Pod」或「刪容器」代替產品停用。下游 Fab fallback/停止使用已輸出的 prediction 是外部系統責任。KFE-07：K8s Production 必須維持既有 Control 身分及管理員 admission boundary，不能為了停用而加廣 RBAC、停用 Deny binding、刪除錯誤 UID 資源或讓 Frontend 直接操作 K8s。

### 9.6 WP F — Operational Evidence & Authorization

**Priority:** B08 security scope 先決；B07 P1。建議分開兩 PR。

#### F1 — Metrics Authorization (B08)

**Branch:** `fix/operational-metrics-authorization`。

| Task | Implementation design | Acceptance |
|---|---|---|
| F1-T01 | 核對 `/metrics` `ml:operate`、SQLMetricsReader/Ingestion reader aggregate、grant policy 與 deployment exposure | 前次 source 為全域 aggregate；確定是否允許 tenant actor 看跨租戶數量 |
| F1-T02 | 與 Security 定義 platform-global vs tenant operator 權限（DECISION REQUIRED） | 若 global intentional，明確受限；若不允許，tenant filter 或獨立 global permission 依核准設計 |
| F1-T03 | 最小修正 reader/router/permission、config/docs、metrics compatibility；不額外暴露 tenant ID 或 high-cardinality labels | multi-tenant aggregate negative tests；unauthorized deny；監控 collector 正常 |
| F1-T04 | frontend capability/exposure policy、actual HTTP integration | UI 不把 global count 當 tenant count；未知/未配置不顯示 |

**Stop Gate:** 授權語意明確且具真實多 tenant 驗證，未解決則 global metrics UI 禁用。不是自製 observability 平台。

#### F2 — Durable Deployment Lifecycle Evidence (B07)

**Branch:** `feature/deployment-lifecycle-evidence`。

| Task | Implementation design | Acceptance |
|---|---|---|
| F2-T01 | inspect existing audit storage、deployment events DTO、controller transitions、system actor | 前次 events 僅 creation；定義必要 durable business events |
| F2-T02 | 在關鍵狀態 transaction 保存事件（例如 create/activation/failure/retirement/rollback request；最終 enum 依契約） | state/event atomicity、idempotent event IDs、controller system actor、no duplicate on retry |
| F2-T03 | 擴充公開事件查詢與 authorization；評估 literal enum 擴充對舊 generated clients 影響，必要時 versioned projection | tenant/subject/bounded pagination，legacy event 可讀；不洩漏內部 runtime handles |
| F2-T04 | actual activation/failed/retired/restart tests、logs vs durable event distinction | timestamp 與實際 commit 可追溯；不從 log 推測遺漏事件；不記每次 probe |

**Stop Gate:** 持久化事件與 state changes 一致；舊歷史缺少事件應標 incomplete，不回填虛構 timestamps。前端依新 verified schema 呈現 timeline。

### 9.7 WP G — Enterprise Machine-to-Machine Identity

**Priority:** Production P0 for UC-18/19；需要 IT/Security/Fab owner，非一般 UI blocker。Branch 待 identity 策略批准才建立。

| Task | Design / qualification | Acceptance |
|---|---|---|
| G-T01 | 確認企業核准 machine identity：IdP/token issuance、service principal lifecycle、rotation/revocation、TLS/network | 正式 policy / owner / threat model；不自創 permanent API key |
| G-T02 | 設計與既有 Actor/tenant/permissions 一致的 adapter、audience/issuer/expiry、least privilege `ml:predict` | 不繞過 Management/Gateway/Serving auth；無共用人類帳密或永不過期 JWT |
| G-T03 | machine credential issuance/renewal/revocation、audit、deployment config、secret handling | approved environment；credential 不進 repository/browser/logs |
| G-T04 | 實際 caller integration：contract acquisition、payload/timeouts、expected generation policy、retry/fallback | 失敗時安全停止/降級由廠務 caller 決策；保留實際 provenance/request ID |
| G-T05 | cross-tenant、least-privilege、token rotation/expiry/revoke、TLS、network/availability qualification | 企業 staging/production-like evidence；G-09 可核對 |

**Stop Gate:** 核准機器身分、網路、TLS、容量、fallback 與 traceability 全部滿足所選 release scope。無外部政策或環境即 BLOCKED；不因人類 session 測試通過就宣告 M2M 已可上線。

### 9.8 保留後續需求（非本輪 Backend WP）

| Item | MVP behavior | Future trigger |
|---|---|---|
| Dataset Build cancellation | 提交前說明無公開 cancel；可離開/回查 Job | 定義 immutable publication/cancellation/cleanup 邊界後獨立工程 |
| NEEDS_RECONCILIATION manual adjudication | operator runbook、diagnostic reference；不盲目 retry | 明確 recovery policy 與證據後評估受控 API |
| Contract publication mutation | 既有受控 CLI + read-back | 產品確認 Web governance需求 |
| Detailed sample evaluation/profiling | 現有 summary/receipt only | 受治理證據與 workload 定義 |
| UC-25 drift / production quality | deferred；caller-owned prediction history | prediction-ground-truth matching、retention、baseline、sample sufficiency、policy |
| Automated retraining | UC-26 手動 clone/retrain/requalify | UC-25 成熟及人工 approval 不被繞過 |
| Dataset object storage / Feature Store | 維持 immutable dataset contract；不把 MLflow MinIO 當 dataset store | 獨立 data platform roadmap，確認實際 source 最新狀態 |

---

## 10. M4 — Integrated Product Qualification

### 10.1 FE-PR14 — Integrated Acceptance

**Branch:** `feature/frontend-integrated-acceptance`。  
**Dependencies:** M3 所選 release features；WP-0 verified target contract；WP D/E/F/G 依實際 release scope。此 PR 主要驗收、修正整合缺陷及 runbook，不新增大型功能。

| Task | Implementation / execution | Acceptance evidence |
|---|---|---|
| FE14-T01 | Pin exact backend/frontend source、image IDs/digests、profile、trusted CI artifact manifest | two contract hashes + provenance + actual target runtime identity |
| FE14-T02 | 建立核准 staging test tenant/actors、synthetic test data、依賴與測試 profile matrix | 可重現 preconditions，隔離環境，不用真實機密資料 |
| FE14-T03 | 多角色全生命週期與 Consumer self-service 真實 Browser/HTTP | G-01/02/03 evidence，區分 CLI/fixture/direct service |
| FE14-T04 | idempotency、network ambiguity、reconciliation、upgrade/rollback、deactivation（若 scope） | G-04/05/06 + WP E actual failure recovery |
| FE14-T05 | metadata/receipt/lineage/contract/pagination、安全與 profile matrix | G-07/08，無破壞 legacy clients |
| FE14-T06 | 企業 M2M/TLS/network/capacity/fallback 及 observability（若 scope） | G-09/10 site evidence；未接入 BLOCKED/DEFERRED 依政策 |
| FE14-T07 | frontend web image、Compose + target K8s deployment、獨立 manifests、approved Ingress/NetworkPolicy、release/rotation/HA runbook（§10.4） | immutable artifacts、正確 upstream、實際 CNI/Ingress/health/rollback smoke、無 production topology 無關修改；適用 HA evidence |
| FE14-T08 | release report、coverage matrix、known limitations、product/security/QA sign-off | 每個 gate PASS/FAIL/BLOCKED/NOT RUN/核准 N/A；release decision |

### 10.2 Product Acceptance Gates（沿用 v1.1；新增工程證據，不更改原優先級）

| Gate | Required scenarios | Evidence owner / scope |
|---|---|---|
| G-01 Authorization & capabilities | 各 Persona、至少兩 tenant、prediction-only、optional profile、401/403/404、negative IDs | FE02/04/06/13 + security QA |
| G-02 Data-to-model | source→published snapshot→Builder v1 canonical/v2 native→dataset/receipt→training→evaluation→approval→CLI contract→deploy；兩版 evidence | FE07–11 + backend QA，實際 public HTTP steps 與 CLI/fixtures 分離 |
| G-03 Consumer self-service | trusted Identity login→Gateway discovery→contract→actual prediction；無 Management business permissions/mutations | FE06；Identity endpoint 可依部署位於 Management prefix |
| G-04 Idempotency / lost response | training/ingestion/build same key/same payload、different payload conflict；non-idempotent reread；E2 如實作加 deployment replay | FE02/07–11/13 + WP E2 |
| G-05 Failure & reconciliation | 非終態不盲目 retry、capacity/physical job semantics、eligible terminal retry new key、operator runbook | FE09/11/12 + existing runtime tests |
| G-06 Rollout & rollback | failed candidate preserves route、success generation swap、rollback new generation、actual provenance；E3 scope 加 safe deactivation | FE11 + WP E actual runtime |
| G-07 Metadata evidence | receipts v1/v2、native transform evidence、restricted/legacy/incomplete、unknown readiness、null units、unrecorded metrics | FE06/08/09/10/12 |
| G-08 Profile-aware API | both OpenAPI + verified manifest + trusted origin + actual revision/build/running identity、optional routes、legacy compatibility、prefix links | WP-0、FE01/03/14；Compose 與 K8s 分別 qualification |
| G-09 Fab integration | actual machine identity、TLS、network、payload、timeouts、fallback、business history/provenance | WP G + Fab IT；未具條件不可宣告 production qualified |
| G-10 Enterprise monitoring | authorized metrics/logs/traces source、scope/retention/telemetry; 未接通僅 present existing evidence | WP F/FE12 + observability owner；不捏造 latency/SLO/drift |

### 10.3 Release decision policy

- **Engineering prototype:** 允許 local UNVERIFIED + synthetic data，必須標明用途；不是正式 release。
- **Qualified staging/MVP release:** 在所選 profile 完成 verified contract、integrated runtime、mandatory UC/G gates 及 security isolation；缺少對應 mandatory evidence 即 BLOCKED。
- **Production Fab release:** 在上述之上，完成 enterprise M2M、TLS/network、capacity、安全退出/rollback、contract compatibility policy、caller fallback、incident/monitoring 等適用 qualification；未完成不得宣告可正式產線使用。
- DEFERRED / N/A 須 product owner 批准且真的不在 release scope；不可藉此迴避必須通過的 security 或 runtime gate。M4 不宣稱全 26 UC 已開發；UC-25、auto retraining 等原本 future scope 明確保留。

### 10.4 Kubernetes Production frontend deployment qualification（KFE-01–07）

FE-PR14 仍為原有工作包；若實際 diff 過大，可將 T07 的 deployment assets 與 integrated qualification 分開 review（候選 FE-PR14A/B，不新增固定 PR 編號或前置工程）。僅在 target release 需要 K8s Production 時執行 live site gate，Local/Compose 可在獨立 scope 完成驗收。以 #40 合併後實際 revision 與 site owner 核准配置為基準。

| Evidence group | Execution & acceptance |
|---|---|
| KFE-01 Site networking | 核准 site Ingress 直接分流優先；實際 browser 兩 prefix/identity/smoke；核對 Management/Gateway ingress peer 及 DNS；確認 Web Pod 入站與必要最小 egress；實際 CNI allow/deny（含未核准 Pod、Control/Serving/K8s API 直連拒絕）；確認舊 allow policy 退場與 additive rules |
| KFE-02 Web packaging | 獨立 pin Web image digest/source；獨立 Deployment/Service/NetworkPolicy；non-root、read-only filesystem 或有界必要 scratch、資源與 probe；不掛載 ML PVC/Secrets、無 API token/role grants；原 production preparation 的 runtime inventory/image/role contract 不變 |
| KFE-03 Routing | 驗證 /mgmt、/gateway、root_path、完整 identity prefix、advertised URLs、internal probes、direct client compatibility、exporter；實際 profile-specific bundle，非 Compose bundle 自動移植 |
| KFE-04 HA | 如 site 啟用 management/gateway 兩 replicas，驗證 login A→me B、discovery/cursor A→B、submit A→poll B、logout A→拒絕 B、permission update、replica restart/rolling update；跨 Pod 證據使用實際 UID/placement，非多次隨機 Service calls；確認共享 SQL/Identity、Cursor signing configuration 一致及容量足以容納 rollout surge |
| KFE-05 Rotation | 協調 JWT/Mongo/CA 等適用 rotation；舊 token 不得在新配置復活；401 single-flight、503 不誤登出、重新登入/returnTo；記錄切換期失敗與恢復；不假定無中斷或多 key 支援 |
| KFE-06 Release | 遵循 §12.4 migration/drain/compatible release ordering；有界維護窗口、實際 ingress gate、runtime smoke、frontend/backend schema compatibility；先記錄回退與 DBA/release owner decision |
| KFE-07 Safe exit | 如 Production release 包含 E3，實測 authoritative route fence、pending rollout、Gateway refusal、Control restart、admission-compliant UID-fenced retire、capacity release；下游 caller fallback 另驗收 |

#40 selective HA 預設 singleton Recreate；選用兩 replicas 才有 RollingUpdate（maxUnavailable=0、maxSurge=1、minReadySeconds=10、progressDeadlineSeconds=600）、PDB minAvailable=1、hostname topology spread。驗證資源/SQL/Mongo pool/CSI，允許 rollout 期間三個 Pod；PDB 不等同不間斷可用性。若不啟用 HA，HA-specific cases 可經核准標為 N/A；不得宣告 HA 已驗證。Control、Workers 與每個 Native Serving generation 維持原 singleton ownership。

**Production stop gate：** 現有 mandatory K8s/runtime checks、live security/admission、site ingress 與適用 HA/rotation/release gates 必須通過。缺失記 BLOCKED/FAIL/NOT RUN，不以 manifest render、單節點 reference 或 Compose success 替代。


## 11. Use Case → Work Package Traceability

下列矩陣保留 v1.1 產品優先級，增加實作與驗收責任，不替代原 Use Case 的 Main/Alternative/Exception flows。FE-PR 編號為候選工程邊界，不是 GitHub 實際 PR number。

| UC | Original priority | Feature PR / owner | Required behavior / key limitation | Gates |
|---|---|---|---|---|
| UC-01 | P0 | FE07 | metadata tree + approved source separation；no arbitrary SQL | G01/02/08 |
| UC-02 | P0 | FE07 | governed source/version，role handoff，admission | G01/02 |
| UC-03 | P0 | FE07 | async ingestion、published snapshot、key/replay | G02/04/05 |
| UC-04 | P0 | FE08 | Builder v1/v2、input_roles、limits、no cancellation | G02/04/07 |
| UC-05 | P0 | FE08 | immutable Dataset、receipt v1/v2、restricted lineage | G02/07 |
| UC-06 | P0 | FE09 | recipe-driven config、immutable dataset、key | G02/04 |
| UC-07 | P0 | FE09 | job/phase/attempt/publication、persisted metrics | G02/05 |
| UC-08 | P1 | FE09 | bounded experiment comparison；no global experiment search | G07 |
| UC-09 | P1 | FE09 | clone immutable spec；new intent/key | G02/04/07 |
| UC-10 | P0 | FE09/12 | eligible retry、nonterminal reconciliation handoff | G04/05 |
| UC-11 | P0 | FE10 | candidate binding、evaluation、limited evidence | G02/07 |
| UC-12 | P0 | FE10 | environment-pinned approval；policy enforcement | G01/02/04 |
| UC-13 | P1 | FE10/11 | CLI-only publication；read-back/post-deploy contract check | G02/07 |
| UC-14 | P0 | FE11 | deploy + observed route + authorized smoke test | G02/06 |
| UC-15 | P0 | FE06 | authorized active endpoints、opaque cursor | G01/03 |
| UC-16 | P0 | FE06 | technical/usage contract、completeness, digest | G03/07 |
| UC-17 | P0 | FE06 | schema form/JSON、actual prediction/provenance | G03/07 |
| UC-18 | P0 before formal M2M | FE06 + WP G/Fab | human integration guide；actual M2M separate | G03/09 |
| UC-19 | P0 before production | Factory owner + WP G/E | qualified caller、fallback/history；非一般 UI page | G09 |
| UC-20 | P0 | FE11 + WP E | upgrade、contract comparison、route safety | G06 |
| UC-21 | P0 | FE11 + WP E | new rollback generation；eligibility policy decision | G06 |
| UC-22 | P1 | FE12 + WP F | caller provenance trace、limited durable events | G07/09 |
| UC-23 | P1 | FE12 + WP F | health/audit/authorized metrics、runbook | G05/10 |
| UC-24 | P0 | FE13 + WP D | real pagination/detail/session safety | G01/04 |
| UC-25 | P2 | deferred / future evidence pipeline | drift、ground truth、retention、policy 尚未完整 | G10 as applicable |
| UC-26 | P1 manual / P2 auto | FE09/10/11 | manual clone/retrain/requalify；no auto orchestration | G02/06/07 |

## 12. Verification Strategy & CI/CD

### 12.1 分層測試及觸發原則

| Layer | Test scope | Trigger / evidence |
|---|---|---|
| Static | TypeScript strict、lint、dependency/import boundary、generated diff、docs/manifest | frontend affected PR / contract changes |
| Unit | URL、auth races、error envelopes、pagination、schema validation、retry/polling predicates | 每個相關 PR；mock 可用，但清楚標示 |
| Component | forms、dialog confirmation、loading/error/empty/restricted、accessibility | affected feature PR |
| HTTP contract | real Management/Gateway calls、prefix links、typed adapter shapes、legacy compatibility | integration/API changes，實際 schema/profile |
| Browser E2E | Playwright 經實際 web server/Compose API、authorized flows | M1、feature affected scenarios、release |
| Backend runtime | existing backend-stack acceptance、worker/serving/dependencies | 依既有 mandatory workflow；不得為 frontend CI 刪減 |
| Site qualification | K8s production、enterprise services、M2M/TLS/network/security/observability | target release；需核准外部環境 |

Path-based CI 可減少純 UI 變更成本，但必須保留 protected mandatory check 的正確語意。不可透過 skip 改造 required status 讓未跑的測試變 PASS。只在需要時啟動 full backend stack，正式 acceptance 需要實際完整 evidence。CI permissions 最小化，不將企業憑證暴露於 untrusted PR；logs/screenshots/traces 做 redaction。

### 12.2 最小回歸測試目錄（測試 ID 可沿用）

| ID | Scenario | Expected |
|---|---|---|
| R-01 | two services share `/api/v1/platform/info` | correct role/prefix, no wrong routing |
| R-02 | advertised URL already prefixed | no double prefix; actual follow works |
| R-03 | malicious URL/returnTo/redirect | no credential egress/open redirect |
| R-04 | 401 storm + new login / late 401 | single-flight per session; new session survives |
| R-05 | logout failure/account switch/late response | local clear; remote revoke unknown; no cache leakage |
| R-06 | permission loss/403 and cross-tenant ID | no access/data leakage; 403 not blanket logout |
| R-07 | filtered empty page + has_more; legacy SourcePage | continue appropriately with bounded navigation, no fake total |
| R-08 | expired/invalid cursor, changed tenant/limit | restart, no cursor reuse |
| R-09 | flat/nested/detail errors + 413/422/proxy HTML | safe adapter, header correlation priority |
| R-10 | Unicode body limits, unsupported schema, JSON roundtrip | UTF-8 bytes, no data loss or bypass |
| R-11 | prediction contract incomplete/generation changes | no auto Playground; actual provenance/refresh |
| R-12 | async nonterminal/stale/leave page | no fake done; only client polling stops |
| R-13 | duplicate intent/timeout | same eligible key, non-idempotent recovery no blind replay |
| R-14 | v1/v2 Dataset receipt and restricted lineage | correct variant, missing unknown preserved |
| R-15 | training clone vs retry | separate intent; eligibility and new key |
| R-16 | rollout failed / rollback / guard (if implemented) | authoritative route safe; new gen / stale reject |
| R-17 | identity >100 / detail / deactivation | real page, tenant scope, old session denied after reactivation |
| R-18 | metrics tenant scope / durable events | explicit policy; no invented history |
| R-19 | endpoint deactivation pending rollout/recovery | route fenced, no new prediction, safe retirement (E3) |
| R-20 | verified bundle drift / wrong profile / tampered manifest | qualified build rejects; local development clearly unverified |

### 12.3 Contract and build workflow

```mermaid
flowchart LR
  A[Backend checkout / build IDs] --> B[Existing real backend acceptance]
  B --> C[Actual HTTP OpenAPI export]
  C --> D[Strict verified bundle + trusted artifact]
  D --> E[Pin profile / SHA / hashes]
  E --> F[Deterministic TypeScript codegen]
  F --> G[Typecheck / tests / web image]
  G --> H[Browser and target profile acceptance]
```

Development flow 可由 local export → integrity check → codegen → Spike，清楚標 UNVERIFIED，不注入假 CI env 提升 provenance。正式 pipeline 取得可信 CI artifact、核對實際 tested revision/profile、驗證 hashes/status，才生成/確認正式 types。若 backend contract 更新，執行 compatible diff、regenerate、受影響 feature regression；新增欄位不自動等於兼容（literal enums/unions、required fields、status semantics 要檢查）。保留既有 artifact、manifest、docs、CI runtime gates。

### 12.4 Coordinated frontend/backend release procedure（KFE-06）

適用於有 backend migration、breaking contract 或需協調維護窗口的聯合發布；純 frontend 更新不需重新執行 SQL migration。

```mermaid
flowchart TD
  A[Pin frontend/backend images and target contract] --> B[Compatibility and release-owner review]
  B --> C[Quiesce and drain when required]
  C --> D[Unique migration Job and verified evidence if required]
  D --> E[Deploy compatible backend workloads]
  E --> F[Verify target service roles, schemas and runtime]
  F --> G[Promote compatible frontend image]
  G --> H[Real authenticated smoke and release decision]
  H --> I[Reopen approved traffic]
```

| Step | Required operator evidence |
|---|---|
| Prepare | 獨立 frontend/backend revision、immutable image digests、verified contract hashes、target profile、保留既有 client/Serving compatibility；核對舊 browser assets 與 API 版本混用 |
| Quiesce/drain | Ingress/backend 真正阻止受影響的新提交；停止相關外部 producer，核對 durable/physical work、未知結果/lease/reconciliation；UI 只呈現維護提示，不是安全 gate |
| Migration | 依 #40 runbook（合併後現行契約）使用 release-specific migration execution，記錄 Job UID/Pod/image/schema observed evidence；不可跳過失敗 gate 或自動 apply |
| Backend promotion | 核准 compatible workloads，驗證 health/EndpointSlices、Control/Serving identity、實際 authenticated Management/Gateway HTTP；必要 HA/rotation regression |
| Frontend promotion | 驗證 target role/contract、approved routing 及獨立 Web image；release smoke login/discovery/prediction、cache/asset compatibility；僅經 operator sign-off 恢復流量 |
| Failure/rollback | 保留 Job/Pod/DB/contract evidence；不相容 SQL migration 不可直接回退 image 假裝恢復，由 DBA/release owner 決定 recover-forward 或核准 restore；不得篡改 route、approval 或測試結果來製造成功 |

不為此新增 Maintenance API、發布 orchestrator 或額外 BFF。CI 增量測試沿用 R-01～20：R-01/02 加內部 probes、identity prefix、exporter；R-04/05 加 rotation/503；R-08 加 cross-replica cursor；R-13/16/19 加 HA/route/admission 適用案例；R-20 加 target profile/rollout compatibility。真實 CNI、admission、migration、HA、rotation、backup/restore 與 governed-lifecycle 屬 site/K8s qualification，非每次純 CSS PR 都跑；保留現有 mandatory gates，不把 skipped 當 PASS。


## 13. Documentation Deliverables & Ownership

避免文件瀑布流。此 Development Plan 為工作包總基準，不要求再寫五份重複的大型前置文件。

| Artifact | When / owner | Content |
|---|---|---|
| 本計畫 `FULLSTACK_ENGINEERING_DEVELOPMENT_PLAN_v1.0.md` | current | 全工作包、依賴、決策、驗收 |
| `docs/frontend/integration-contract.md`（候選路徑） | FE01 起，FE02/03 更新 | proxy/root_path、URL resolver、codegen、auth、error/pagination、polling/schema、實測 findings |
| `docs/frontend/architecture.md`（候選路徑） | M2 | 實測後定案的 component boundaries、IA、D01–06、architecture decisions、deployment |
| Spike evidence report | FE03 | exact commands/revision/profile、actual HTTP/browser evidence、FAIL/BLOCKED |
| Feature change notes / ADR | respective PR | 僅受影響 contract、security decisions、runbook、traceability；避免 duplicate docs |
| Updated v1.1 product assets | M2/feature changes as needed | 原 26 UC/27 flow/14 wireframe 保留；只定點修訂已核准的 interaction/contract changes，同步 Markdown/HTML/SVG/README |
| Integrated acceptance report | FE14 + WP0/Fab/QA | G-01–10 evidence、verified bundle、release scope/limitations/sign-off |

`docs/frontend-integration.md` 為既有 Backend integration guide，優先引用而非複製；新文件放 frontend-specific design。所有原始碼引用使用 exact verified commit links；private enterprise hostname、token、payload、log 原文不要進 git。v1.1 §7 的 Backend Gap Register 隨實際 merge/qualification 更新，而非依本計畫建議提前標 IMPLEMENTED/VERIFIED。

## 14. Engineering Execution Checklist & AI Agent Handoff

### 14.1 PR preparation template

```text
Goal / Work package ID:
Repository / exact base SHA / branch:
Approved scope / task IDs:
Existing behavior and source references:
Proposed changes and compatibility analysis:
Explicit non-goals / dependencies:
Expected files (verify actual paths):
Required tests and real runtime evidence:
Security / sensitive-data constraints:
Docs / manifest impact:
Stop Gate:
No automatic merge / no scope expansion.
```

Agent 先針對指定 task ID 取得最新 source，再撰寫 code；不可因 document 列出候選分支或接口就假定可使用。對不確定的產品/安全決策，保留 DECISION REQUIRED，提出小型 design note；可獨立實作的既定部分先完成，不擅自開發下一 WP。Agent output 應包含 commit SHA、Changed Files、Actual Test Results、Runtime/Provenance Evidence、Remaining Limitations、Deferred Scope、Stop Gate。

### 14.2 Evidence record template

| Field | Required |
|---|---|
| Test ID / UC / Gate / WP | exact mapping |
| Date / tester / revision / image / profile | reproducible identity |
| Preconditions / actor / tenant | synthetic or approved references; no secrets |
| Command or browser action | actual reproducible steps |
| Expected result | contract-linked |
| Actual result / HTTP code / request ID | observed only; no invented response |
| Output resource IDs / digest / generation | where relevant and safe |
| Evidence path / CI run / artifact hash | verified source location |
| PASS / FAIL / BLOCKED / NOT RUN / approved N/A | reason mandatory for non-PASS |
| Remediation / owner | next specific action |

### 14.3 Working rules for scope and security

- 每 PR 只處理約定責任；大範圍重構、schema breaking change、dependency replacement 需先提出理由。
- 不以 Mock Server、generated OpenAPI、截圖、unit test 代替 actual runtime acceptance；不宣稱未跑的測試已過。
- 不直接使用 production data、真實 FDC 欄位/企業資源識別、token、DB credentials；synthetic fixtures 明確標示；敏感 logs 不提交。
- 不更改 existing default Docker Compose / K8s behavior 除非有實際 blocker 與核准；使用獨立 test project name、可重現 cleanup。
- 每個 PR 前後確認 repository 狀態、兼容其他分支、manifest regeneration；不得擅自 merge 或 force-push。
- 未達必要 gate，提交真實部分成果與 blocker；不得透過降低驗收條件或偽造 artifacts 通過。

## 15. Final Work Breakdown & Start Order

### 15.1 Frontend PR register（14 個候選邊界）

| ID | Milestone | Branch | Dependency / exit |
|---|---|---|---|
| FE-PR01 | M1 | `feature/frontend-integration-foundation` | actual dual proxy + codegen/build |
| FE-PR02 | M1 | `feature/frontend-session-and-contract-adapters` | PR01；auth, error, paging, mutation safety |
| FE-PR03 | M1 | `feature/frontend-browser-integration-spike` | PR02；real browser prediction/job evidence |
| FE-PR04 | M2 | `feature/frontend-application-shell` | M1 + human-approved IA/layout |
| FE-PR05 | M2 | `feature/frontend-resource-workflow-foundation` | PR04；shared workflow infra |
| FE-PR06 | M3 | `feature/frontend-model-service-portal` | M2；UC15–18 human portal |
| FE-PR07 | M3 | `feature/frontend-data-discovery-ingestion` | M2 + actual Data profile |
| FE-PR08 | M3 | `feature/frontend-dataset-workspace` | PR07 or published inputs；v1/v2 |
| FE-PR09 | M3 | `feature/frontend-training-experiment-studio` | compatible dataset + recipes |
| FE-PR10 | M3 | `feature/frontend-model-registry-governance` | candidate binding + reviewer |
| FE-PR11 | M3 | `feature/frontend-deployment-requalification` | PR10/09 + release-specific E |
| FE-PR12 | M3 | `feature/frontend-platform-operations` | resource reads + F scope |
| FE-PR13 | M3 | `feature/frontend-identity-administration` | WP D + actual contract |
| FE-PR14 | M4 | `feature/frontend-integrated-acceptance` | selected features + formal qualification |

### 15.2 Backend register（以實際缺口與政策決定是否開 PR）

| WP | Finding | Candidate branch | Release dependency |
|---|---|---|---|
| WP-0 | runtime + verified artifact | `fix/frontend-contract-runtime-acceptance` | formal contracts；if no defect, no PR |
| WP D1 | B09/B10 | `feature/identity-user-discovery` | complete UC24 |
| WP D2 | B11/B12 decision | `fix/identity-session-invalidation` | Identity/security production gate |
| WP E1 | B01/B03 | `feature/prediction-deployment-preconditions` | fixed generation / concurrent intent |
| WP E2 | B04/B05, B06 decision | `feature/deployment-mutation-safety` | production multi-operator changes |
| WP E3 | B13 | `feature/endpoint-deactivation` | safe production stop |
| WP F1 | B08 | `fix/operational-metrics-authorization` | qualified metrics exposure |
| WP F2 | B07 | `feature/deployment-lifecycle-evidence` | durable operational timeline |
| WP G | B02 | policy pending | formal Fab M2M |

### 15.3 Execution order — first engineering cycle

1. **WP-0:** 重新查最新 master、適用驗收證據與 artifact，確認正式契約基準；重用既有工程的修復及驗收結果，不重複開發。此工作與 FE-PR01 準備平行，不等待完整 UI。
2. **FE-PR01:** 建議於 #40 完成審查合併後以最新 master 建立正式 branch；只開發 web runtime、dual routing、URL resolution、local OpenAPI codegen、minimal typed transport、opt-in Compose。用 actual HTTP 先處理最容易踩雷的 prefix/root_path 問題。
3. **FE-PR02:** 建立 session lifecycle、capability、error/pagination adapters、cache/intent safety；WP D 可另外平行，但避免變動同一 auth-client 檔案造成 conflict。
4. **FE-PR03:** 完成最小未美化 browser spike；真正執行 prediction 與 async polling，保留所有 evidence。M1 Stop Gate 不能由 mock 取代。
5. **Human design review:** M1 後確認 D01–06、正式 IA、web UI layout 與 design system；將實測發現寫回架構文件，才開始 M2/正式 Feature implementation。

### 15.4 Definition of Done for the planning document

本計畫已定義所有候選工作包、實作與驗收責任，但未執行這些工程。14 個 Frontend PR 與 Backend 分支是規劃，不是已存在的 GitHub PR；允許依實際 diff 與依賴重新切分。不得把本文件當成已完成的 runtime evidence。原產品優先級、現有 API wire contract、既有 service boundary 與 external qualification 分離保持不變。

**Next authorized engineering deliverable:** FE-PR01 詳細 task prompt + WP-0 acceptance investigation（兩者可並行）。後續工作包依實際合併順序重新核對 source，按各自 Stop Gate 收斂。M1 結束前不投入完整 Web UI Layout 或大型 Design System 實作。

## Appendix A — Source / Decision References

- Product: `ML_PLATFORM_USE_CASE_SPECIFICATION(2).md`（v1.1，2026-12-02；UC-01–26、§5 cross-cutting rules、§6 G-01–10、§7 gap register、§8 roadmap）；同版 `ML_PLATFORM_USE_CASE_HANDBOOK(2).html` 與 `RECONCILIATION_REPORT(1).md` 是相關設計資產。本計畫本次直接核對 Markdown 中的索引、契約與驗收條件，沒有重新驗證所有 SVG/HTML 渲染。
- Backend reference: [master baseline commit](https://github.com/PenHsuanWang/ml-system-prod/commit/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f)；[PR #32](https://github.com/PenHsuanWang/ml-system-prod/pull/32)、[#34](https://github.com/PenHsuanWang/ml-system-prod/pull/34)、[#35](https://github.com/PenHsuanWang/ml-system-prod/pull/35)、[#36](https://github.com/PenHsuanWang/ml-system-prod/pull/36)、[#37](https://github.com/PenHsuanWang/ml-system-prod/pull/37)、[#38](https://github.com/PenHsuanWang/ml-system-prod/pull/38)、[#39](https://github.com/PenHsuanWang/ml-system-prod/pull/39)。
- Source references from prior review: [Frontend integration guide](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/docs/frontend-integration.md)、[auth-client](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/frontend/auth-client.ts)、[platform discovery](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/src/api/ml_platform.py)、[prediction cursor](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/src/application/prediction/catalog.py)、[Gateway](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/bootstrap/ml_gateway.py)、[deployment persistence](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/src/infrastructure/persistence/ml_deployments.py)、[Identity router](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/src/api/identity/routers.py)、[CI](https://github.com/PenHsuanWang/ml-system-prod/blob/1d5d05fd44b99c85a4c4a6e4054bdd64b2d93b3f/.github/workflows/ml-ci.yml)。
- Design decisions: 本對話的 FE-01～12 全端設計、B01～B13 backend findings、D01～D06 product decisions、兩輪外部工程師 Review 與最終 M1～M4 工程方案。此文件新增 task IDs、具體驗收、candidate branch names 與 implementation safeguards 屬於工程細化建議，不代表已取得使用者/企業政策核准或 source 已實作。

**Verification limitation:** v1.1.1 延續 v1.1 的 K8s 相容性 source review，將個別 CI 事件及修復追蹤排除於規格書之外；未獨立執行 Node/Compose/Playwright/K8s render、live CNI/admission/HA 或 migration qualification，未獨立驗證正式 verified artifact，未修改 GitHub repository 或原始產品規格書。實作前以最新實際 source、verified contracts 與核准環境為權威。

## Appendix B — Kubernetes Compatibility Reconciliation（v1.1）

| Finding | Source / design constraint | Implementation owner & existing tasks | Verification / gate |
|---|---|---|---|
| KFE-01 | #40 default-deny + approved ingress peers | FE01-T03/T04/T10（design）、FE14-T06/T07（site） | M1 public routing；M4 actual CNI/peer allow/deny |
| KFE-02 | #40 fixed runtime inventory/image preparation | FE01-T09/T10、FE14-T07 | 獨立 Web image/manifests；原 generator 不變 |
| KFE-03 | #38 separate Gateway；Compose shared netns；Gateway identity prefix | FE01-T03–07/T10、FE03-T02/T04/T07/T10、FE14-T05/T07 | actual public links、internal probes、exporter、legacy API；M1/M4 |
| KFE-04 | #40 opt-in Management/Gateway HA | FE02-T02/T07/T10、D2-T05、FE14-T04/T07 | replica-independent client；M4 適用 cross-replica auth/cursor/job/prediction |
| KFE-05 | #40 coordinated credentials/CA/JWT rotation | FE02-T05–07、FE03-T10、D2-T04/T05、FE14-T07 | M1 recovery；M4 actual rotation / re-auth / no old-session revival |
| KFE-06 | #40 migration/drain/release evidence | W0-T01/T02、FE14-T01/T07/T08 | joint release order、migration evidence、real ingress gate、release owner sign-off |
| KFE-07 | #40 administrator-owned Native Serving admission | E3-T02/T05/T08、FE14-T04；FE11-T07 既有條件不變 | actual admission、UID-fenced retire、route fencing、recovery、safe capacity release |

**Pinned references (pending PR #40 head):** [Production preparation / network policy](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/scripts/k8s_production.py)、[Production operations](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/docs/deployment/kubernetes-production-operations.md)、[Gateway manifest](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/deploy/k8s/overlays/production/gateway.yaml)、[Gateway identity links](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/bootstrap/ml_gateway.py#L44-L54)、[Serving admission](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/scripts/k8s_serving_admission.py)、[Compose](https://github.com/PenHsuanWang/ml-system-prod/blob/b218632d7e4ca0da06be6720f8c39e9effd5947c/compose.ml.yaml)。架構參考基準見 §1.5。

**Revision history:** v1.0 原始 14 Frontend PR、170 implementation task IDs、UC-01–26 與 G-01–10 保留；v1.1 僅補 Kubernetes compatibility、release/qualification constraints 與必要版本/起始順序同步。KFE-01–07 是 cross-cutting acceptance requirements，不新增七個工程 PR。Site Ingress A 優先與獨立 Web deployment assets 為推薦方案，尚待 IT/DevOps 確認。v1.1.1 移除個別 CI 事件及修復追蹤，保留全部架構、開發工作包與正式驗收門檻。
