# Pod Training Runtime

[ADR-020](../adr/020-pod-training-runtime.md) defines the Pod-aware
ownership, physical-stop and manual ACK contracts. The base profile uses the
local adapter. The Pod-aware adapter runs guardian and compute in the existing
Supervisor Pod.

## Isolated Minikube setup

Build the real production image with the actual published source revision, load
it into Minikube and lock containerd manifest digests using the existing helper:

```sh
docker build --target production --build-arg ML_RELEASE_CODE_REVISION="$(git rev-parse HEAD)" \
  -t ml-k8s-training:qualified -f Dockerfile.ml .
minikube -p minikube image load ml-k8s-training:qualified
python scripts/k8s_foundation.py lock-images \
  --runtime-image ml-k8s-training:qualified --mlflow-image ml-k8s-mlflow:3.6.0 \
  --minio-image ml-system-minio-source:20261109 --mc-image ml-system-mc-source:20261109 \
  --output var/k8s-training-image-lock.json
python scripts/k8s_foundation.py prepare --training-runtime \
  --namespace ml-k8s-training-runtime --directory var/k8s-training-runtime \
  --image-lock var/k8s-training-image-lock.json --revision "$(git rev-parse HEAD)"
python scripts/verify_k8s_training.py --configure var/k8s-training-runtime
python scripts/k8s_foundation.py deploy --namespace ml-k8s-training-runtime \
  --directory var/k8s-training-runtime
python scripts/k8s_foundation.py verify --namespace ml-k8s-training-runtime \
  --directory var/k8s-training-runtime
python scripts/verify_k8s_training.py --output var/k8s-training-runtime/training-result.json
```

Other approved infrastructure images must already be loaded as in the Foundation
runbook. Public overlays contain external Secret references and image placeholders;
do not apply them directly. The helper refuses existing namespaces/output paths.
Private files and credentials remain below ignored var/ and never enter Git.

The configure step is restricted to this isolated namespace. It sets a 60-second
training timeout, 10-second queue budget and one-second cancellation grace for
bounded engineering fault tests; it does not alter the reusable production
configuration or reference workload quality policy. reference workload training/evaluation is verified without
granting Model Approval or claiming product-quality acceptance.

## Runtime qualification procedure

The operator provisions a scoped synthetic account and immutable dataset inputs.
It has no Kubernetes API token and a two-hour deadline. All training requests then
use Management HTTP, the real SQL Outbox/Relay, RabbitMQ and Taskiq Worker. The
operator never calls a trainer directly or edits SQL job/ownership/terminal states.

The runner exercises approved workloads training, technical snapshots and manual ACK;
pauses a compute group in its original Supervisor PID namespace to test cancel
and independent guardian deadline; kills the Taskiq child while its guardian and
same fit remain alive, waits for Control's fenced takeover and resumes that same
compute group; interrupts Redis and verifies terminal SQL evidence, committed SQL deferral and matching negative disposition without positive ACK; restores Redis and verifies the original snapshot and settlement; then normally deletes a busy Supervisor Pod to test drain,
confirmed stop, redelivery and a replacement Pod UID. Fault signals validate
Pod/PID/start-tick identity and are restricted to the disposable namespace.

The receipt contains allowlisted job/attempt/execution/Pod identities, matching
stop confirmations, terminal error codes and Redis/queue counts. It excludes
passwords, tokens, owner tokens, source rows and private connection strings.
Retain failed receipts; the runner refuses to overwrite them. Inspect partial
runs before another attempt rather than replaying a paused or uncertain fit. With
a new output path, `--reuse-fixtures` reuses only the test account/dataset inputs;
it submits fresh jobs for each case and never rewrites SQL state or refits an old
attempt. Do not use it to bypass an uncertain active execution.

The namespace, PVCs, role services, scoped account, completed artifacts and bounded
operator remain for inspection. There is no automatic namespace/PVC deletion.
Earlier Foundation, Storage and Serving namespaces are not changed. Runtime cleanup
requires an explicit decision about the retained local data.

## Operational rules

Only Worker launches new fits. The Control Training lane owns stale SQL claims
and finalizes verified output. A new broker copy may wait for safe admission
while Control observes the old attempt. The guardian remains scoped compute
supervision. Control uses no foreign PID signaling or additional RBAC.

The physical training-slot intent remains reserved through process, Pod and
SQL lease uncertainty. Keep `active-training.json`, the guardian receipt and
the SQL execution reference intact. Missing or contradictory evidence leaves
the attempt unresolved. Recovery-budget escalation initiates paced
re-observation. Node and CSI failures still require an authorized procedure
that establishes physical fencing.

Cancel, deadline and active-fit drain retain physical stop proof. A completed
fit interrupted during drain retains its result for Control. SQL terminal state
and exact command precede Redis persistence, followed by positive ACK.
A Redis outage causes a committed SQL deferral followed by negative
disposition. The same command can return when Redis recovers. See the
[delivery runbook](../ml-runbook.md#broker-and-tracking-failures) for backlog
and recovery diagnostics.

The overlay adds only get-Pod API permission to Supervisor/Control. It grants no
Secret read, Pod exec/delete or cluster-wide rights. Taskiq stops admission on its
normal signals and receives explicit task-drain/shutdown budgets inside the Pod
grace. Trusted compute shares the Supervisor container filesystem; filtering child
environment variables is not a tenant sandbox.

## Validation and remaining gates

Use scripts/check_training_runtime.py, dependency boundaries and strict Domain/
Application typing. Existing local/Compose and real-service Backend tests remain
required; no skips or quality checks are disabled to accept this runtime.

Single-node Minikube cannot qualify node partition/force deletion, cross-node
storage/locks, production CSI, enterprise MLflow authorization, HA, arbitrary
workloads, production capacity/SLO/restore or network-policy enforcement. The [governed K8s Acceptance gate](kubernetes-acceptance.md) combines these
contracts with the complete ML lifecycle/fault coverage; The actual deployment site requires its own qualification. Serving's approvals, platform
Generation, route fencing and two global Serving reservations remain unchanged.
