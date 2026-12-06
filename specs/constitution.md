# Project Constitution — PyTorch ML System

> Engineering guidance. Read with current code, tests and accepted ADRs; this is not production qualification.

## Principle I. Architecture boundaries are mandatory

- 系統採用 Domain、Application、API、Infrastructure、Plugins、Bootstrap 分層。
- Domain 不依賴 FastAPI、PyTorch、MLflow、資料庫、Taskiq 等 Framework／SDK。
- Application 定義它實際消費的窄 Port，不因新增產品能力而修改通用平台的 Domain／API。
- Bootstrap 是 composition root；API 和 Worker 不以全域 Service Locator 動態搜尋任意類別。
- 新的能力應保留通用 Template 預設功能中性，避免將 ML 相依硬寫進基本 FastAPI 啟動。

## Principle II. Separation of control and computation

- Management API 不在 HTTP Request 或事件迴圈內執行神經網路訓練。
- PyTorch Training 使用受控獨立 Process／Container；Serving 使用獨立 Runtime 與部署角色。
- 訓練和推論分開配置容量；所有高成本運算都必須受資源預算、timeout 和 shutdown policy 限制。

## Principle III. Durable business state and at-least-once handling

- TrainingJob、TrainingAttempt、Idempotency、Outbox、Approval、Deployment 由持久應用儲存負責。
- Message Broker 的重送是正常情境；Consumer 必須冪等、Claim 必須原子化，終態不可被過期 owner 覆寫。
- 不聲稱 RabbitMQ／Taskiq 提供 exactly-once execution；當外部副作用不確定時進入對帳流程。
- Redis 技術性快照、Lease 與快取不等於業務最終權威紀錄。

## Principle IV. Reproducible and governed ML

- 訓練必須固定 Dataset Version、Recipe Version、Model Architecture、Code/Image Digest 與 Resource Profile。
- MLflow 追蹤 Experiment、Run 與 Model Registry；不得代替應用的 Job State 或 Approval State。
- 訓練完成、評估通過、核准、部署 ACTIVE 是不同決策。
- Serving 僅載入被核准、相容且具有來源驗證的固定模型版本，不能每次請求動態選最新模型。

## Principle V. Safe extensibility

- 外部請求不得提供任意 Python import path、模型反序列化檔案路徑、Shell 命令、宿主機 GPU ID 或未核准的架構名稱。
- Extension 必須由已核准的 Plugin Registry 選擇，使用版本化 schema 和契約測試。
- 不可信模型 Artifact 不可直接進入 PyTorch 反序列化與 Serving。

## Principle VI. Security, tenancy and observability

- 新增的所有 ML API、背景命令與模型查詢都必須執行 Tenant／Owner／Permission 檢查；只在 HTTP 層檢查不足。
- Secret 不記錄於 Run Tag、日誌、Artifact、Trace 或 Feature Spec 範例。
- Job、Attempt、Run、ModelVersion、Deployment 必須有可追溯的關聯識別。
- 每一執行角色具有角色適用的 liveness／readiness；Serving readiness 在模型驗證及 warm-up 前不得為 True。

## Principle VII. Test before release

- 每個 Feature 必須具備可測試的 requirements、正常／例外／並行情境，及對應的驗收結果。
- PR 必須通過 format/lint、strict typing、unit、integration、合約、安全掃描與受影響的 E2E gate。
- 改動 Python/PyTorch／MLflow、作業系統、CPU/GPU Runtime 或模型格式時，必須重新進行相容性驗證。
- Production 可靠性與 SLO 只有在實測、簽核且能重現證據後才可宣稱合格。

## Principle VIII. Simplicity, Cohesion and Reuse

- 需求驅動：每項實作須對應已核准需求、已確認缺陷、已驗證的維運需要或必要架構邊界；不得僅因「未來可能用到」而引入推測性功能或抽象（YAGNI）。
- 先檢視重用再新建：新增 component、service、adapter、controller、policy、utility 或 workflow 機制前，須先檢視既有實作，優先重用或做相容的小幅擴充；若確需另建，須說明不適合重用的理由。重用不得引入不當耦合或抹除有意義的領域差異。
- 務實運用 SOLID、KISS、DRY、YAGNI：設計原則用於降低複雜度，不得作為引入非必要抽象基底類別、介面／Protocol、Factory 階層、通用 Manager、包裝層、DI Framework、通用 Workflow Engine、設定系統或 Package 重整的理由。抽象須服務實際架構邊界、已證實的共用需求、必要替換點或有意義的既有重複；維護既有依賴邊界的介面不須強求多個實作。
- 高內聚責任劃分：模組、類別與函式依清晰且高內聚的責任組織，不設任意檔案行數、類別大小、方法數或目錄深度上限；大型模組僅是審查訊號，不得僅為縮短行數而拆檔。
- 組合優先於非必要繼承：優先採用組合、小函式與高內聚模組，僅在具真正可替換關係時使用繼承並維持可替換性；不得將物件導向階層強加於純函式、React Function Component 或單純的程序性工具。
- 守住依賴方向：維持既定 Clean Architecture 邊界——Domain 不依賴具體 Application、Infrastructure、Transport 或 Framework；Application 不依賴具體 Infrastructure Adapter；Bootstrap 維持 composition root；前端共用 primitive 不依賴 application 組裝或 feature 實作細節；新 Adapter 不得依賴遺留 Adapter 內部。審查須區分合法框架／組裝依賴與真正邊界違規。
- 單一權威來源：每項公開契約、業務不變條件、生命週期狀態、設定規則與資源識別須有明確單一權威，避免彼此漂移的重複實作；但不得錯誤合併獨立安全邊界或刻意保留的縱深防禦檢查。
- 區分共用機制與領域政策：適度重用共通執行機制（retry、job observation、mutation execution、transport coordination、resource validation、session isolation、error normalization），同時保留各領域專屬的發布規則、狀態轉換、授權語意、失敗處理與復原行為；不得僅為消除表面相似性而建立通用狀態機。
- 最小變更範圍：單一 PR 嚴守已核准工程目標，不得夾帶無關的 package 搬移、符號更名、架構重整、依賴升級、格式化雜訊或機會主義式功能開發；無關改善須拆為獨立工作包。
- 維持行為不變的重構：每次重構須說明具體問題、預期工程效益、受影響責任與依賴、必須不變的行為與契約及驗收回歸證據；不得為縮減程式碼而削弱授權、冪等、血緣、持久化、復原、fencing 或維運保證。
- 例外與完成停止：例外須提出明確理由並獲審查同意；與已核准架構決策衝突須循既有 ADR 與核准流程。達成已核准需求與驗收條件後即停止實作。

## Governance

此 Constitution 是全域工程指引，不覆蓋已核准 ADR 或 HLD／LLD 的角色邊界。當 Feature Spec 與已核准架構原則衝突，須記錄 ADR、影響範圍、相容性測試與核准，不能由 Coding Agent 自行靜默修改原則。行為變更依文件標準，在同一 PR 更新相關契約與圖表。
