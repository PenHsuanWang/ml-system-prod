# Kubernetes architecture

This guide describes declared architecture, not a live cluster snapshot. Use the checked-in manifests and current role wiring to establish deployed topology; verify actual source/image, storage and readiness in the approved environment.

## 版本與宣告入口

- [Base](../../deploy/k8s/base/): roles, migration, Services, PVC and NetworkPolicy.
- [Minikube infrastructure](../../deploy/k8s/infrastructure/minikube/): isolated engineering dependencies.
- [Serving](../../deploy/k8s/overlays/minikube-serving/), [Training](../../deploy/k8s/overlays/minikube-training/), [Acceptance](../../deploy/k8s/overlays/minikube-acceptance/) overlays are separate profiles, not an in-place upgrade sequence.
- Native Serving uses [KubernetesServingExecutor](../../src/infrastructure/deployment/kubernetes_serving.py) to construct fixed-version resources from approved SQL specs. See [deployment index](../../deploy/k8s/README.md), [configuration](../configuration-reference.md), and [foundation](kubernetes-staging-runbook.md).

## C4 Container 視圖：角色與資料流

下圖採 C4 的 Person、System boundary、Container／ContainerDb 與具名關係。
C4 Container 表示可執行角色或資料服務，不直接等於 Kubernetes Pod；實體分組見下一圖。
藍色為本系統角色，灰色為資料服務，紫色為 Kubernetes 平台。

```mermaid
flowchart TB
  user["Operator / Scientist / Reviewer / Client<br/>Person"]
  subgraph system["ML System"]
      management["Management<br/>Container: FastAPI<br/>Identity / Job / Approval API"]
      relay["Relay<br/>Container: Python<br/>Durable Outbox publisher"]
      worker["Worker / Supervisor<br/>Container: Taskiq + guardian / fit child<br/>Training / finalization"]
      control["Control<br/>Container: Python<br/>Recovery / deployment reconciliation"]
      gateway["Gateway<br/>Container: FastAPI<br/>SQL route + identity validation"]
      serving["Fixed-version Serving<br/>Container: PyTorch CPU / FastAPI<br/>Verified bundle + immutable spec"]
      ingestion["Ingestion Worker<br/>Container: Python<br/>Approved source to RawSnapshot"]
    sql[("PostgreSQL<br/>ContainerDb<br/>App DB / separate MLflow DB")]
    mongo[("MongoDB<br/>ContainerDb<br/>Current Identity users / sessions")]
    mq["RabbitMQ<br/>Container<br/>Quorum queue / manual ACK"]
    redis[("Redis<br/>ContainerDb<br/>Technical ACK snapshots")]
    mlflow["MLflow + TLS proxy<br/>Container service<br/>Tracking / Registry / artifact proxy"]
    minio[("MinIO<br/>ContainerDb<br/>Immutable artifact bytes")]
  end
  api["Kubernetes API<br/>Platform service"]
  user -->|"HTTP: submit / inspect / approve / deploy"| management
  user -->|"HTTP: predict"| gateway
  management -->|"Job / Outbox / governance"| sql
  management -->|"Authenticate"| mongo
  relay -->|"Read Outbox"| sql
  relay -->|"AMQP publish"| mq
  mq -->|"Delivery; ACK after durable evidence"| worker
  worker -->|"Claim / result / evaluation"| sql
  worker -->|"ACK snapshot"| redis
  worker -->|"Track / register / evaluate"| mlflow
  ingestion -->|"Source / extraction / publication metadata"| sql
  control -->|"Lease / generation / route CAS"| sql
  control -->|"Observe Pod; manage Serving resources"| api
  worker -->|"Observe own Pod identity"| api
  gateway -->|"Read authoritative route"| sql
  gateway -->|"Authenticate"| mongo
  gateway -->|"HTTP: readiness identity then predict"| serving
  serving -->|"Authenticate"| mongo
  serving -->|"HTTPS: load bundle at startup"| mlflow
  mlflow -->|"Metadata"| sql
  mlflow -->|"S3 artifact bytes"| minio
  classDef person fill:#08427b,color:#fff,stroke:#052e56
  classDef app fill:#1168bd,color:#fff,stroke:#0b4884
  classDef data fill:#666,color:#fff,stroke:#444
  classDef platform fill:#6b4f9b,color:#fff,stroke:#463267
  class user person
  class management,relay,worker,control,gateway,serving,ingestion app
  class sql,mongo,mq,redis,mlflow,minio data
  class api platform
  style system fill:#f4f7fb,stroke:#537395,stroke-width:2px
```

Management 不執行 fit。Worker 擁有新訓練 dispatch；Control 接管 stale SQL ownership，
根據同一 execution 的 guardian／Pod／stop receipts 對帳，不能另起一個 fit。
Pod Training 使用 Supervisor 容器內的 compute child，**不是每個 Training Job 建一個
Kubernetes Job**。跨 Pod 觀察／停止證據契約見 [Training Runtime](kubernetes-training-runtime.md)。

SQL 是業務結果、人工核准及路由權威。Redis／RabbitMQ 不取代 SQL。Ingestion 的
RawSnapshot 必須經明確 operator DatasetBuilder 才成為 DatasetVersion；圖中沒有
自動 ingestion→training 邊。Serving 啟動時驗證固定 bundle，預測不逐次下載模型。

## C4 Deployment 視圖：目前 Acceptance 實體分組

```mermaid
flowchart TB
  client["User workstation<br/>kubectl port-forward / HTTP client"]
  subgraph host["Local Docker host"]
    subgraph node["minikube node"]
      subgraph ns["ml-k8s-acceptance"]
        managementSvc["Service ml-management :8000"]
        gatewaySvc["Service ml-gateway :8001"]
        managementPod["Pod ml-management-*<br/>Container: management"]
        relayPod["Pod ml-relay-*<br/>Container: relay"]
        workerPod["Pod ml-supervisor-*<br/>Container: supervisor<br/>guardian + compute child processes"]
        subgraph controlPod["Pod: ml-control"]
          controlContainer["Container: control"]
          gatewayContainer["Container: gateway :8001"]
        end
        ingestionPod["Pod ml-ingestion-worker-*<br/>Container: ingestion-worker"]
        subgraph servingPods["Serving Deployments (2)"]
          servingA["Service + Pod / approved generation A"]
          servingB["Service + Pod / approved generation B"]
        end
        deps["Infrastructure Pods / ClusterIP Services<br/>postgres / mongodb / rabbitmq / redis<br/>mlflow + nginx TLS / minio"]
        runtime[("PVC ml-runtime — 8Gi RWO<br/>datasets / raw-snapshots / executions")]
        storage[("Six dependency PVCs — 2Gi each<br/>postgres / mongodb / rabbitmq / redis / mlflow / minio")]
        ephemeral["Per-Pod emptyDir<br/>cache / tmp / private config<br/>Serving runtime materialization"]
        jobs["One-shot Pods<br/>ml-migrate / minio-init<br/>bounded qualification operators"]
      end
      retained["Other retained qualification namespaces<br/>foundation / storage-contracts<br/>serving-runtime / training-runtime"]
      platform["kube-system<br/>CoreDNS / kindnet / kube-proxy / provisioner"]
    end
  end
  client -->|"Loopback forwarding"| managementSvc
  client -->|"Loopback forwarding"| gatewaySvc
  managementSvc --> managementPod
  gatewaySvc --> gatewayContainer
  gatewayContainer -->|"Service DNS / identity-checked HTTP"| servingA
  gatewayContainer -->|"Service DNS / identity-checked HTTP"| servingB
  controlContainer -.->|"Kubernetes API reconciliation"| servingPods
  managementPod --> runtime
  relayPod --> runtime
  workerPod --> runtime
  controlContainer --> runtime
  ingestionPod --> runtime
  deps --> storage
  servingPods --> ephemeral
  managementPod --> deps
  workerPod --> deps
  classDef app fill:#1168bd,color:#fff,stroke:#0b4884
  classDef service fill:#438dd5,color:#fff,stroke:#28679f
  classDef data fill:#666,color:#fff,stroke:#444
  class managementPod,relayPod,workerPod,controlContainer,gatewayContainer,ingestionPod,servingA,servingB app
  class managementSvc,gatewaySvc service
  class deps,runtime,storage,ephemeral,jobs,retained,platform data
  style host fill:#f4f7fb,stroke:#537395,stroke-width:2px
  style node fill:#f8fafc,stroke:#537395,stroke-dasharray:5 4
  style ns fill:#edf4fc,stroke:#537395
  style controlPod fill:#fff,stroke:#537395
  style servingPods fill:#fff,stroke:#537395
```

圖中依賴及掛載關係為閱讀用摘要；每個角色的完整 volumes／resources 由 manifests
決定。Gateway 與 Control 是兩個 container、同一 Pod；Gateway 沒有獨立 Deployment。
`mlflow` Pod 同時有 MLflow server 與 nginx TLS container。六個依賴 PVC 與 runtime
PVC 均屬同一 namespace；Serving 不掛載 durable runtime PVC。

## Pods 與啟動方式

Management serves control-plane HTTP; Relay publishes durable outbox commands; Supervisor consumes training and owns bounded physical execution; Control reconciles deployments and stale execution. Control and Gateway share a Pod but distinct containers. Ingestion and dataset build have separate worker roles where explicitly configured; check actual manifests rather than assuming every profile deploys optional roles. Native Serving is independently created from immutable approved deployment specs. Migration is an explicit one-shot operation, never a startup side effect.

## Services、DNS 與網路

Internal ClusterIP Services expose Management (8000), Gateway (8001) and approved native Serving endpoints. Dependencies use internal DNS, scoped credentials, TLS where required and NetworkPolicy. Serving is reached through identity-checked Gateway routing; no direct public runtime access is implied. The reference single-node profile does not qualify enterprise networking or distributed storage.

## Volumes、資料持久性與設定

Acceptance 的 7 個 PVC 均 Bound，StorageClass 為 `standard`，provisioner 為
`k8s.io/minikube-hostpath`，access mode 為 ReadWriteOnce，reclaim policy 為 Delete。

| PVC | 容量請求 | 掛載／資料 |
| --- | ---: | --- |
| `ml-runtime` | 8Gi | 固定 application roles 的 `/app/var`；datasets、raw-snapshots、executions／checkpoint／stop receipts |
| `postgres` | 2Gi | `/var/lib/postgresql/data`；App DB 與 MLflow metadata DB |
| `mongodb` | 2Gi | `/data/db`；Identity state |
| `rabbitmq` | 2Gi | `/var/lib/rabbitmq`；broker 持久狀態 |
| `redis` | 2Gi | `/data`；Redis persistence，仍非 Job authority |
| `mlflow` | 2Gi | `/auth-data`；MLflow auth 狀態，metadata 另在 PostgreSQL |
| `minio` | 2Gi | `/data`；模型 artifact bytes |

PVC 的容量請求不代表 Minikube hostpath 已做實際容量／fsync／跨節點資格驗證。
刪除 PVC 可能連動刪除資料；保留 namespace 的清理須先核對資料與 receipts。

| Volume 類型 | 位置／上限 | 行為 |
| --- | --- | --- |
| Application artifact cache | `/app/var/artifacts`，每 Pod `emptyDir` 1Gi | 覆蓋 durable runtime mount 的此子路徑；模型權威 bytes 在 MLflow／MinIO |
| Application temporary files | `/tmp`，每 Pod `emptyDir` 256Mi | Pod 消失可丟棄 |
| Role private copies | `/run/private`，memory `emptyDir`，每 role 2Mi | init 複製 Secret／CA，main container 唯讀；Control／Gateway 分開 copies |
| Serving runtime materialization | `/app/var` 2Gi、`/tmp` 256Mi、private memory 1Mi，全部 `emptyDir` | Serving 不依賴 `ml-runtime` PVC；重建時重新驗證下載模型 |
| Serving spec | `/run/model/spec.json`，immutable ConfigMap 唯讀掛載 | 與 SQL DeploymentSpec／digest 匹配 |
| Kubernetes API identity | `/run/kubernetes`，明確 projected token／CA | 僅 Control／Supervisor mount；不是一般自動 ServiceAccount token |

Public 設定來自 `ml-runtime` ConfigMap；init helper 來自 `ml-foundation-files`，信任
CA 來自 `mlflow-ca`。每個 application role 使用 `ml-runtime-<role>` Secret reference，
由 init 建立 UID-owned regular private JSON，再經 production entrypoint 載入。
此頁不保存 Secret values、tokens、私有 rendered YAML 或真實資料。

既有 Pod 使用私有副本，**更新 Secret 不會自動改變該 Pod 的 credentials**。
CA／Secret rotation 需要協調 replacement 與重新驗證。Storage 詳細契約見
[Storage Contracts](kubernetes-storage-contracts.md)，角色欄位與載入規則見[設定參考](../configuration-reference.md)。

## 權限、資源與停止行為

Application／Serving Pods 使用非 root UID／GID／fsGroup 10001、RuntimeDefault
seccomp；main containers 使用 read-only root filesystem、drop ALL capabilities、
禁止 privilege escalation。依賴映像有自己的 UID／掛載規則，見 infrastructure manifests。

| Role／ServiceAccount | Kubernetes 權限 |
| --- | --- |
| `ml-control` | namespace Role `ml-serving-controller`：get/create/delete deployments、configmaps、services；get replicasets；get/list pods；另有 Training observer 的 get pods |
| `ml-supervisor` | namespace Role `ml-training-observer`：get pods；無 Pod exec/delete 或 Secret read |
| `ml-management`、`ml-relay`、`ml-ingestion-worker`、`ml-migrate` | 不授予上述 runtime API Roles；關閉自動 token mount |
| `ml-serving`／qualification operators | 關閉自動 token mount；operators 不取得 Control 的 API token |
| Gateway container | 共用 Control 的 ServiceAccount 身份，但未掛載 projected API token；使用自己的 role private config |

快照未發現直接授予 Acceptance ServiceAccounts 的 ClusterRoleBinding。
Namespace Roles 不構成對同 Pod 內可信程式碼的 tenant sandbox。

下表為 steady-state application container requests／limits；不是整個 Pod 的總數，
init resources 及依賴服務另計。Control／Gateway 共享 Pod，兩列須合計。

| Container | CPU request／limit | Memory request／limit |
| --- | --- | --- |
| management／relay／ingestion-worker，各自 | 50m／1 | 128Mi／512Mi |
| supervisor | 100m／1 | 384Mi／1536Mi |
| control | 100m／1 | 384Mi／1536Mi |
| gateway | 50m／1 | 128Mi／512Mi |
| 每個 serving | 50m／1 | 256Mi／1536Mi |

固定 application Pod grace 為 360 秒；Taskiq 使用 1 worker、1 async task、manual ACK，
wait-tasks=60 秒、shutdown=90 秒。Serving 是 Recreate／單副本、progress deadline
180 秒、Pod grace 40 秒。只有確認實體停止才釋放 reservation／完成取消；未知 execution
仍待 reconciliation。Management／Gateway 的 HTTP health probes 與 Serving 的
identity readiness 各有範圍，詳見[維運手冊](../ml-runbook.md#observability)。

## 本地現況與最終版本的差異

A running or Ready Pod does not establish authorized route, qualified image or complete lifecycle acceptance. Inspect actual SQL route/revision, immutable deployment and runtime identity, storage mounts, broker delivery/ACK policy, dependency configuration and resource limits. Use [acceptance](kubernetes-acceptance.md) with pinned source/image and fresh isolated resources.

### Node 資源限制待校正

Verify scheduler allocatable against actual container/host limits and measured resource use. A one-node development result is not a production capacity guarantee. Do not carry engineering fault budgets into production without separate approval.

## 現況查詢

以下查詢固定 `--context=minikube`；不必下載 Secret 或完整 ConfigMap 內容：

```sh
kubectl --context=minikube get nodes -o wide
kubectl --context=minikube get pods --all-namespaces -o wide
kubectl --context=minikube -n ml-k8s-acceptance get deployments,pods,services,endpointslices,pvc
kubectl --context=minikube -n ml-k8s-acceptance get networkpolicies,serviceaccounts,roles,rolebindings
kubectl --context=minikube get storageclass
kubectl --context=minikube -n ml-k8s-acceptance get configmap ml-runtime -o 'jsonpath={.data.ML_CODE_REVISION}{"\n"}{.data.ML_IMAGE_DIGEST}{"\n"}{.data.ML_SERVING_BACKEND}{"\n"}{.data.ML_TRAINING_BACKEND}{"\n"}'
kubectl --context=minikube -n ml-k8s-acceptance get deployments -o 'custom-columns=NAME:.metadata.name,WANT:.spec.replicas,READY:.status.readyReplicas,IMAGE:.spec.template.spec.containers[*].image'
```

本地連線後可 GET Management／Gateway `/health/ready`。API 業務狀態與權限見
[ML 操作契約](../ml-runbook.md#api-與-client-契約)。需要 secrets 的 CLI 不能假設
`kubectl exec` 繼承 PID 1 載入的 private environment，應使用手冊的 role entrypoint。

更新本頁快照時，記錄查詢時間、context、source／image 與差異；不要覆寫原始驗收
receipts，也不要提交 private overlays／tokens／source rows。完整重跑依
[Acceptance 手冊](kubernetes-acceptance.md)，舊環境的資料保留與清理須另行安排。
公司 CSI／跨節點 fencing、CNI enforcement、企業服務、Secrets rotation、告警／SLO／
容量及 backup／restore 仍是第六包 Production Operations，`production_accepted=false`。
