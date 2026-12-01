# Kubernetes Foundation — Minikube Runbook

The Foundation profile verifies fresh isolated startup of idle application
roles on one-node Minikube. Read [ADR-017](../adr/017-kubernetes-runtime-boundaries.md)
and select the intended [deployment profile](../../deploy/k8s/README.md). Use
the applicable overlays to qualify native Serving and Pod-aware Training.

## 1. Prerequisites and review

Use Linux/WSL2, Docker, a running `minikube` profile, kubectl with Kustomize,
OpenSSL, and Python 3.11+ with PyYAML (`python -m pip install 'PyYAML>=6,<7'`).
Reserve disk space for images and PVCs. Infrastructure is single replica with local hostpath storage.
The application helper intentionally has no production-context option.

```sh
git status --short --branch
minikube -p minikube status
kubectl --context=minikube get nodes
kubectl --context=minikube get storageclass
python scripts/check_k8s.py
python -m pytest tests/ml/k8s --noconftest -q
```

Use a disposable namespace with reviewed source and keep its credentials and
private overlay outside Git.

## 2. Build and load the reviewed images

Run from the repository root. The runtime source must be a reviewed commit;
record its SHA alongside the loaded image. The example tags are local transport
names; the generated deployment uses the actual containerd manifest digest.

```sh
k8s_revision=$(git rev-parse HEAD)
docker build --target production --build-arg "ML_RELEASE_CODE_REVISION=$k8s_revision" \
  -f Dockerfile.ml -t ml-k8s-foundation:local .
docker build -f Dockerfile.mlflow -t ml-k8s-mlflow:local .
docker build --target server -f Dockerfile.minio -t ml-k8s-minio:local .
docker build --target client -f Dockerfile.minio -t ml-k8s-mc:local .

minikube -p minikube image load ml-k8s-foundation:local
minikube -p minikube image load ml-k8s-mlflow:local
minikube -p minikube image load ml-k8s-minio:local
minikube -p minikube image load ml-k8s-mc:local
minikube -p minikube image pull postgres:17
minikube -p minikube image pull rabbitmq:4.4-management
minikube -p minikube image pull redis:7
minikube -p minikube image pull mongo:7
minikube -p minikube image pull nginx:1.28-alpine

python scripts/k8s_foundation.py lock-images \
  --runtime-image ml-k8s-foundation:local --mlflow-image ml-k8s-mlflow:local \
  --minio-image ml-k8s-minio:local --mc-image ml-k8s-mc:local
python scripts/k8s_foundation.py prepare \
  --image-lock var/k8s-image-lock.json --revision "$k8s_revision"
```

The lock command reads containerd descriptors and registers digest aliases for
locally imported images. It does not use Docker `.Id` as a manifest digest.
Retain `var/k8s-image-lock.json`; do not hand-edit it to make a failed image match.
For remote registries use their verified manifest references and availability.
This local lock is not a signature/provenance or vulnerability qualification.

`prepare` creates private `var/k8s-foundation/` once, with random credentials,
role JSON, an MLflow auth configuration, a 30-day test CA/certificate and the
private Kustomize overlay. It refuses overwrites. All role private values come
from files, not `secretKeyRef` environment injections. Real Secrets, CA private
keys and rendered private manifests must remain outside Git and shared logs.
The public JSON examples are deliberately invalid placeholders.

Init copies projected Secret/CA files into a UID-owned private volume because the
production loader rejects symlinks. Running Pods retain their private copies;
changing a Secret does not rotate those credentials in place. Production rotation,
expiry alerts and coordinated Pod replacement require the site operations plan.
See the [configuration layers](../configuration-reference.md#profile-與設定層).

## 3. Start the fresh namespace

```sh
python scripts/k8s_foundation.py deploy
```

Order: common declarations and dependencies → ready infrastructure → completed
MinIO initialization → completed application migration → application roles.
Migration uses `backoffLimit: 0`. Its Job failure stops the helper before applying
runtime Deployments; every role's init also verifies SQL table readiness.
The production entrypoint validates each role again before exec.

The helper refuses an existing namespace and is not a release-upgrade tool.
On failure keep private output, Job/pod status and logs. Correct the reviewed
declarations, inspect the existing schema and reconcile deliberately with the
same private inputs. Do not regenerate passwords against existing PVCs, delete
uncertain execution directories, force Job completion, or run schema downgrade.
Private rendered stage files contain credentials: do not attach them to PRs.

## 4. Verify the foundation boundary

Each init container compares the declared source revision with its image's
read-only build record and validates the private copy. The image lock and Pod
status provide separate digest evidence. An init failure prevents application
startup. See the [role startup and operation dependencies](../configuration-reference.md#role-startup-and-operation-dependencies).

```sh
kubectl --context=minikube -n ml-k8s-foundation get jobs,pods,pvc
kubectl --context=minikube -n ml-k8s-foundation logs job/ml-migrate
kubectl --context=minikube -n ml-k8s-foundation get events --sort-by=.lastTimestamp
```

All six dependency Deployments should be ready; `minio-init` and `ml-migrate`
must complete with exit 0. The five application Deployments contain seven
long-running/one-shot role definitions in total: management, relay, supervisor,
control, gateway, ingestion-worker, plus migration. Six roles run continuously.
Each `prepare-ROLE` init must finish with its safe bootstrap validation marker.

HTTP probes on Management and Gateway test service/DB/identity availability.
They are **not** proof that a model is loaded. Non-HTTP worker readiness here is
container startup, not heartbeat/progress or failure recovery acceptance.
No accepted jobs, identities or model deployments are created automatically.

For a local Management readiness check, use a separate terminal:

```sh
kubectl --context=minikube -n ml-k8s-foundation port-forward service/ml-management 18000:8000
```

Then request `http://127.0.0.1:18000/health/ready`. Gateway is available through
`service/ml-gateway`, port 8001. Do not expose either endpoint with NodePort or
Ingress as a shortcut. Business APIs retain JWT authorization.

Run the bounded MLflow HTTPS/auth smoke inside the trusted control container:

```sh
python scripts/k8s_foundation.py verify
```

This provisions the separately generated reader using the MLflow admin API,
then tests writer access, reader access, unauthenticated rejection, untrusted-CA
rejection and reader write denial against a retained local experiment. It also
checks Management/Gateway readiness and records `var/k8s-foundation/smoke.json`.
The helper refuses to overwrite this receipt; preserve each attempt. Never
print the role JSON or pass credentials as command-line arguments. The existing
`bootstrap.deployment_cli qualify-mlflow` remains the formal artifact/permission
qualification entry point; health/TLS smoke does not replace its evidence.

## 5. Operational limits and handoff

The reference RabbitMQ Deployment mounts broker state on its own PVC and
uses the default node identity derived from the Pod hostname. Pod recreation
can select a different broker database directory despite retaining the PVC.
Avoid assuming durable queue/message recovery across recreation. Existing
PVCs require a separately approved broker identity and data migration plan.
Qualify stable naming on a fresh disposable claim and verify vhosts, grants,
queues and confirmed messages after a normal restart before adopting any
identity change.

- Fixed two global serving reservations, with rollout headroom required.
- In this reference profile Control/Gateway share a Pod, networking and files, with separate PID namespaces. The [Production profile](kubernetes-production-foundation.md) uses independent Deployments.
- The idle-role smoke does not exercise native Serving or cross-Pod Training recovery. Use the corresponding runtime procedures.
- Secret/CA init copies are snapshots. Rotation needs coordinated upstream
  changes and affected Pod recreation; no hot reload is promised. MLflow auth
  bootstrap passwords do not rotate an existing auth database.
- The local writer is a bootstrap admin; infrastructure connection identities
  are development identities, not enterprise least-privilege qualification.
- Namespace NetworkPolicy needs an enforcing CNI. Verify positive and negative network paths against the actual target CNI.
- `Recreate`/one replica and RWO hostpath do not prove physical execution death,
  exactly-once work, HA, cross-node storage correctness or backup recoverability.
- Databricks is disabled in the disposable Foundation overlay.

Retain the namespace/PVCs after verification for review. Cleanup requires an
explicit decision about local data; this helper provides no automatic deletion.


## Reference MLflow listener

The Kubernetes-only command binds MLflow to `127.0.0.1:5000`. The backend
readiness probe checks `/health` over the Pod loopback interface. The same-Pod
TLS proxy connects to that listener and exposes the approved `mlflow:8443`
Service. The shared image entrypoint keeps its Compose behavior. The
`/auth-data` PVC and existing authentication configuration remain the authority
for reference MLflow credentials across Pod recreation.
