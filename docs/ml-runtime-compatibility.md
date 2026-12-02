# ML Runtime 與相容性邊界

目前目標為 Linux CPU／Python 3.12／Torch 2.6.0 CPU。實際支援判斷使用固定
source／image／artifact、對應測試及明確 Approval。

| 範圍 | 來源／事實 |
| --- | --- |
| Production role image | [Dockerfile.ml](../Dockerfile.ml) 的 `production` target；Torch 2.6.0 CPU、MLflow skinny 3.6.0，須提供完整 source SHA |
| Dev／acceptance tooling | 同檔案的 `acceptance`／`k8s-acceptance` targets；額外工具依各 target 安裝，不推定與 production 的所有套件版本一致 |
| MLflow server | [Dockerfile.mlflow](../Dockerfile.mlflow) 的 3.6.0／SQLAlchemy／PostgreSQL driver 組合（Compose 參考堆疊的 MLflow backend store 使用 `postgresql+psycopg2://` 以相容 Registry `get_model_version`，應用角色維持 `postgresql+psycopg://`）；外部服務另行驗證 |
| Approved workloads | [Workload Contract v1](workload-extension-contract.md)；未知 Recipe／handler／schema fail closed |
| 真實受驗 source／manifest | [implementation status](implementation-status.md) and current executed profile evidence |

Manifest digest 不是 Docker config image ID。Model Bundle／資料／Normalizer／Golden
I/O 與 Evaluation／Approval 必須指向同一組不可變內容。更換 code、framework、
serializer、OS／arch 或任一 image，需依對應 profile 重新 build/load/predict、錯誤拒絕、
停止／cleanup、rollout／rollback 驗證；不可只比較版本 major number。

各項相容性以實際執行的 [驗證入口](implementation-status.md#驗證入口) 為準。
任意模型格式、GPU、多節點 CSI 與企業 MLflow 權限仍在此相容性契約之外。
正式環境須獨立核對套件與映像、資源／SLO、備份還原、權限和安全要求。
