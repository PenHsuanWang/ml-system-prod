# Governed Kubernetes engineering acceptance

Use an isolated `ml-k8s-acceptance` namespace to exercise the governed
lifecycle with synthetic data. Review [Kubernetes placement](kubernetes-architecture.md)
and [ADR-021](../adr/021-kubernetes-acceptance.md) before startup.

## Build and prepare

Start the existing local `minikube` profile/context. Build from a committed,
published source with no tracked modifications. Use the actual full commit and
containerd manifest digests, not Docker image IDs. The tools image extends the
same production build but adds dev tests/tools only for a bounded operator.

```sh
docker build -f Dockerfile.ml --target production \
  --build-arg ML_RELEASE_CODE_REVISION="$(git rev-parse HEAD)" \
  -t ml-k8s-acceptance:qualified .
docker build -f Dockerfile.ml --target k8s-acceptance \
  --build-arg ML_RELEASE_CODE_REVISION="$(git rev-parse HEAD)" \
  -t ml-k8s-acceptance-tools:qualified .
minikube -p minikube image load ml-k8s-acceptance:qualified
minikube -p minikube image load ml-k8s-acceptance-tools:qualified
python scripts/k8s_foundation.py lock-images \
  --runtime-image ml-k8s-acceptance:qualified --mlflow-image ml-k8s-mlflow:3.6.0 \
  --minio-image ml-system-minio-source:20261109 --mc-image ml-system-mc-source:20261109 \
  --output var/k8s-acceptance-images.json
python scripts/verify_k8s_storage.py lock-image \
  --local-tag ml-k8s-acceptance-tools:qualified --output var/k8s-acceptance-tools.txt
python scripts/k8s_foundation.py prepare --acceptance --namespace ml-k8s-acceptance \
  --directory var/k8s-acceptance --image-lock var/k8s-acceptance-images.json \
  --revision "$(git rev-parse HEAD)"
python scripts/k8s_foundation.py deploy --namespace ml-k8s-acceptance \
  --directory var/k8s-acceptance
python scripts/k8s_foundation.py verify --namespace ml-k8s-acceptance \
  --directory var/k8s-acceptance
python -m scripts.verify_k8s_acceptance \
  --tools-image "$(cat var/k8s-acceptance-tools.txt)" \
  --output var/k8s-acceptance-evidence
```

Load the remaining documented Foundation infrastructure images before locking.
The helper refuses existing namespace/private directories. Never apply the public
placeholder overlay directly. Private rendered resources, credentials, CA keys,
fixture identities and raw synthetic data stay below ignored `var/`. Upload only
the explicitly allowlisted result files, never the full private directory.

The opt-in Acceptance overlay alone sets a named engineering reference workload policy and
60-second Training/10-second queue/one-second stop-grace budgets for bounded
faults. Strict production entrypoint, verified MLflow TLS and the production
model-environment value remain in use. Reviewer approvals target that isolated
test namespace's environment and never authorize a real production installation.
No shared base, workload, loss, seed, feature, schema or approval rule is changed.

## Standard hosted runner storage

The governed acceptance workflow checks filesystem bytes, inodes and Docker
usage before building. GitHub-hosted jobs can reclaim Docker build cache. If
that leaves less than 16 GiB or fewer than 150,000 free inodes, the job checks
only its explicit Android and Haskell toolchain paths for measurable reclaim
on the Docker filesystem. The workflow records the free bytes and inodes
recovered by each cleanup. Self-hosted runners run the capacity checks with
their existing storage.

Before pulling missing infrastructure images, the workflow reserves room for
each host pull and the cluster import. It recalculates the import budget from
actual image sizes after pulls. Per-pull and per-import measurements show how
the estimate compares with runtime consumption. These are capacity checks for
the current runner. Reliability on the previously observed smaller
filesystem requires a completed run on comparable capacity.

## Operations and faults under test

The tools operator has no API token, retains non-root/read-only runtime security,
and stops after two hours. It creates scoped reviewer/viewer/foreign-tenant test
accounts and synthetic inputs. Existing ingestion and DatasetBuilder adapters
publish and verify the reference workload input lineage; these are fixture preparation, not
evidence of a live external Warehouse. MLP includes a deliberately inverted
test-label dataset to verify real quality rejection.

All model fits go through HTTP admission, SQL Outbox, Relay, RabbitMQ/Taskiq,
Pod guardian, unchanged compute, MLflow registration and independent evaluation.
The harness exercises idempotency, tenant isolation, permission denial and missing
approval; explicit HTTP approval, native activation and Gateway inference;
Serving Pod deletion, ACTIVE Deployment reconstruction and Control/Gateway
restart; policy rejection; a real candidate reader-auth failure; approved update,
retirement and rollback as a new generation; reference workload lineage/inference; and the global
two-Serving-reservation limit. Existing Training's seven real cases then execute
in this same namespace while both approved endpoints remain active.

The Redis interruption case requires terminal SQL evidence, a committed redelivery
schedule for the original command and matching Worker negative disposition.
After Redis restoration it requires that command's Redis snapshot and post-ACK
SQL settlement. A returned negative disposition does not prove DLQ persistence.

The reader-auth fault changes only the source Secret copied by a newly created
candidate Pod. Its original value is restored in a finally block as soon as init
has made the private copy. Existing ACTIVE Pods retain their original private
configuration. The candidate must fail, be fenced and physically retired before
its capacity is released; its failure may increment the route authority revision
while the ACTIVE deployment, generation, approval and spec remain unchanged.
Never overwrite a failed receipt, patch SQL terminal/owner/route fields, forge a
stop receipt or force-delete Pods. Investigate retained resources after an
interruption, including reader configuration restoration and uncertain fits.

One explicit continuation exists for an interrupted harness immediately after
the first model's Pod/ACTIVE-resource recovery (exactly the first five checks).
With a new output directory, `--resume-after-recovery <old-result.json>` verifies
the same source, runtime/tools images, operator, one completed fit and unchanged
approved route before continuing. It preserves and hashes the original receipt;
it neither refits nor repeats approval. Later checkpoints are rejected. A fresh
CI qualification always starts from zero and does not use this option. Private
subprocess output stays in `private-operation-error.log` for local diagnosis.
The runner writes `failure.json` on failure. It identifies the checkout and
known runtime revisions, scenario, operation, phase, safe error code and
exit status. Lineage failures list the completed phases and report an observed
HTTP status or explicit retry classification when available. An
`operator.invoke` failure without a lineage marker means the runner could
not establish that the fixture entered the lineage operation.

## MLflow terminal synchronization

The EBM lineage check verifies the binding's exact registered version and run before approval.
SQL commits `SUCCEEDED`, immutable binding and evaluation, and a durable FINISH obligation
together. Control's tracking lane owns reconciliation after that commit. A healthy run can still
be `RUNNING` when the verifier starts.

The Kubernetes fixture reads the exact registered version using the attempt-scoped
MLflow lookup, then independently observes the same active run. It requires `FINISHED`
within 75 seconds, an observation window that covers the existing 60-second synchronization
lease and a bounded read with scheduling margin. The existing transport caps each read to the
remaining window or its 12-second process limit, whichever is shorter, and disables SDK retries.
The fixture permits one retry after a transient read, without restarting the observation window.
A contradictory identity, missing lineage, conflicting terminal state or authorization rejection
ends verification immediately. The verifier performs only reads and still materializes and verifies
the exact artifact and dataset lineage before proceeding.
The final read also verifies the exact attempt's SQL FINISH obligation. A `BLOCKED`
obligation stops acceptance even if MLflow reports `FINISHED`. A verified `PENDING`
obligation can briefly overlap remote `FINISHED` before Control records `DONE`.

New receipts distinguish `TRACKER_TERMINAL_SYNC_TIMEOUT`, `TRACKER_TERMINAL_STATE_CONFLICT`,
`TRACKER_TERMINAL_SYNC_BLOCKED`, `TRACKER_RUN_IDENTITY_MISMATCH` and
`TRACKER_VERSION_RUN_MISMATCH`. They include allowlisted run and obligation states and
bounded elapsed time where available. A terminal timeout means the fixture did
not confirm `FINISHED` within the window. Inspect Control's durable synchronization evidence and
tracking dependency health to establish why. The historical `TRACKER_LINEAGE_MISMATCH` receipt
remains readable and does not identify which old predicate failed.


## Independent Compose regression and CI

The `Kubernetes governed acceptance` workflow builds pinned runtime/tools and
infrastructure, starts a disposable Minikube, locks actual manifests and runs the
same complete gate. Public artifacts contain result and training receipts,
sanitized failure evidence, source and image pins, Foundation smoke and
bounded Pod status. Failure and partial receipts remain incomplete.

The hosted governed job uses checksum-verified Minikube v1.39.0 and kubectl
v1.37.0. It checks the Kubernetes pin against Minikube's bundled version list
before provisioning. The job checks Docker free space before building and
measures the retained host images before importing them into the node. Its
import budget allows a full unshared node-side image set, the largest image
in transit, and additional space for the cluster and runtime data. The
capacity diagnostics include host and node filesystems. Cache reclamation
targets unused build layers on the disposable hosted runner and leaves
the images required for acceptance available.

`ML contracts and CPU lifecycle` continues to run the entire existing isolated
real-service Compose Backend acceptance, including reference workload, with zero required-suite
skips. Keep this independent gate; do not repoint Compose tests at Kubernetes or
replace the existing local adapter. Foundation/profile and fail-closed evidence
tests run in both relevant CI paths. Live Databricks remains a separate approved
external qualification.

Minikube acceptance leaves production CSI/flock across nodes, node partitions,
force deletion, CNI enforcement, enterprise identity/MLflow authorization,
production SLO/capacity, backup/restore and deployment operations unqualified.
The actual site requires independent qualification. The synthetic gate does not set `production_accepted`.
