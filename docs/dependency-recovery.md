# Dependency recovery

Current local/VM and MLflow recovery contracts; Kubernetes uses its own runtime adapter. SQL remains authoritative. Engineering tests do not qualify external services or production.


Optional dynamic MLflow authentication uses the same durable recovery
contract. Failed credential acquisition is pre-dispatch evidence, while a
timeout after SDK launch preserves possible remote dispatch. A confirmed
SDK 401 invalidates the used lease generation. The transport only retries
an explicitly safe observation, within the same deadline. Writes remain
subject to the existing observation, fencing and reconciliation rules.
Terminal synchronization reserves the last five seconds of its SQL lease
for local completion. The SQL completion path checks the matching lease
token and expiry after it acquires the row lock or SQLite write
transaction. A successor verifies current remote run state before it
decides whether termination is required.
See [credential and dispatch evidence](deployment/dynamic-mlflow-authentication.md#transport-deadlines-and-dispatch-evidence).

## Architecture and consistency decisions

- The adapter validates an explicit HTTP(S) tracking endpoint and experiment
  name locally. The registry uses that same endpoint under the existing
  configuration contract. Experiment lookup occurs at the first tracking
  operation, and only an active exact-name experiment is cached. A concurrent
  name collision requires a second lookup for the verified winner.
- Each synchronous SDK operation runs in a disposable local helper. The wall
  budget is up to 12 seconds for metadata and 30 seconds for metric or artifact
  operations, also limited by the remaining attempt deadline where applicable.
  Socket timeouts are capped at five seconds. REST retries, Retry-After waits,
  redirects and SDK model creation polling are disabled in the helper. The
  process is killed and reaped on timeout. The external request may already
  have committed. The helper inherits the role's approved authentication,
  proxy and CA settings.
- SQL binds every managed attempt to a digest of the configured tracking and
  registry endpoint, workspace and experiment. The run intent includes the
  resolved experiment and immutable lineage. The version intent includes the
  exact run, name, artifact reference and manifest digest. Only the current
  claim can authorize dispatch or confirm evidence. A conflicting or
  incomplete search blocks adoption. The SDK is asked for a bounded
  attempt-filtered result and any continuation token fails closed.
- Persisting dispatch before creation prevents another owner from dispatching
  that mutation. A temporarily invisible object keeps its dispatch evidence.
  Even structured rejection evidence is retained for review because an
  intermediary can return a status without proving non-commit. A visible
  candidate must pass all identity checks, and a registered version must
  reach READY. Experiment parameters and fit history follow the replay
  contract below.
  Artifact retries reuse the verified training output and existing bundle
  layout. Confirmed registration prevents a new upload.
- SQL replay compares the complete immutable binding origin and re-reads
  the winning row after an insertion race. The original binding ID survives
  identity-equivalent replay. Finalization preserves the existing training
  output checkpoint and execution reference.
- Artifact retrieval failures cross the evaluator boundary as sanitized
  dependency failures. The verifier still rejects corrupt bundles before
  allowing a policy evaluation. Genuine integrity or evaluator errors retain
  immutable ERROR evidence. Policy rejection and approval rules are unchanged.
- The SQL completion transaction verifies the existing attempt claim,
  cancellation and result evidence, then records FINISH with the exact run,
  binding and evaluation before committing SUCCEEDED. ACK still depends on
  terminal SQL state and its Redis snapshot. Control's independent Tracking lane processes at most one eligible
  synchronization obligation per iteration, without waiting for Deployment or Training. A fenced 60-second lease, increasing retry delay, maximum 12 tries
  and retained BLOCKED state preserve the outcome and failed attempts.
- The reconciler reads and verifies run identity and current status before
  calling termination and verifies FINISHED afterward. Observing FINISHED
  resolves a lost response. Conflicting terminal status blocks the operation.
  MLflow exposes no compare-and-set for status, so writer identity must be
  governed. A concurrent external status writer remains outside SQL control.
- In-flight output from an older release has no reliable pre-dispatch
  evidence. It can adopt verified visible objects. Missing objects require
  operator investigation. Historical terminal jobs use the explicit
  single-job verification path below.

## Post-fit experiment tracking

The Supervisor creates or adopts the attempt run after checkpointing completed
fit output. New runs use `<recipe>-<architecture>-<first eight attempt ID characters>`
as the display name and retain the configured experiment. The complete attempt
ID and original lineage tags still define RUN identity. The immutable VERSION
fingerprint and artifact reference also retain their original inputs.

The [experiment projection](../src/application/training/experiment.py) exports
approved parameters from the resolved spec. `training.*` includes the effective
epochs, batch size, learning rate and seed. MLP also exports optimizer, loss,
precision and `model.hidden_units`. EBM exports the approved objective and
sampling parameters, weight decay, risk coefficient and CNN configuration.
Numbers and integer arrays use canonical JSON text. Fixed identifiers use their
string values. The record allows up to 32 parameters with values of at most
256 UTF-8 bytes each. A finite scalar whose decimal expansion exceeds the
limit uses exact scientific notation for tracking. The stored spec and its
digest remain the source of truth. Invalid or oversized evidence is rejected.

The `dataset.ref` digest is scoped to the dataset's tenant and ID. Additional
parameters expose feature schema, split strategy and digest, recipe ID, model
architecture and resource profile. Existing tags carry the dataset version and
digest, recipe version, spec digest, source/image identity and evaluation lineage.
The projection does not publish rows, raw dataset names, storage references or
credentials. Apply the authorized MLflow experiment's access policy when sharing
this metadata. SQL tenant filtering applies to platform APIs.

Each expected metric has one finite value per zero-based epoch in the completed
output. New runs carry `experiment_history_contract=v1`. They use the verified
run start timestamp for all publications, including replay. This is a stable
publication identity for a metric key, step and exact value. It does not encode
each epoch's wall-clock time. The helper requests one history page per expected
key and rejects excess pages, unexpected points or divergent values. SDK writes
contain up to 1,000 total metric points and parameter entries. After an upload
interruption or lost reply, the next finalizer observes the verified run and
publishes only missing entries. Invalid local experiment evidence has the
attempt-specific code `EXPERIMENT_EVIDENCE_INVALID`. Control preserves the
available checkpoint, execution evidence and journal and retries at the
existing recovery pace. Other lanes continue. A remote conflict also retains
the result and journal for investigation.

New RUN dispatch records persist the expected history version and deterministic
name in the existing SQL journal before the MLflow call. Finalization compares
both remote attributes on recovery, including read-only checks of registered
v1 versions. The journal entry preserves the contract independently of changes
to the remote tag or name. These attributes leave the original fingerprints
and mutation authorization unchanged.

An unregistered run from an earlier release can resume with the original name
and journal. Matching legacy points retain their timestamps, including
same-value duplicates within the bounded observation window of twice the
expected count per key. Missing points use the run start timestamp. Registered
legacy runs skip enrichment. A run from an earlier PR-F release can establish
its journal evidence when its deterministic name and v1 marker both match. If
only one matches, recovery blocks. If both attributes were erased before any
SQL evidence was recorded, the original contract cannot be distinguished from
legacy history and has no v1 qualification. Limit external MLflow metadata
writes to authorized operators. Terminal command replay does not publish
metadata. The local tracker preserves
its epoch files and records immutable `run-metadata.json` next to its bundle.
Native MLflow dataset inputs are unsupported. See the [runbook](ml-runbook.md#training-recipe-and-job-discovery)
for SQL fit-metric visibility and [runtime diagnostics](runtime-observability.md#diagnosing-training-and-mlflow-operation-failures)
for reconciliation events.

### Artifact upload observations

A successful fit can retain its verified result and stable attempt while MLflow
publication is interrupted. The REGISTER checkpoint precedes artifact upload,
model version confirmation and binding creation. Use the persisted attempt and
the first `mlflow.operation.failed` event to distinguish the failed operation
from later reconciliation exhaustion. The isolated helper reports bounded
diagnostic fields while preserving the existing deadline and mutating-call
journal. Retry and adoption still depend on the authoritative evidence for the
existing run and version. [Runtime failure fields](runtime-observability.md#diagnosing-training-and-mlflow-operation-failures)

## Operator procedure and migration

1. Deploy the current Alembic head using the approved
   migration role after quiescing old roles; see the [Day-1 runbook](deployment/day1-deployment-runbook.md).
   Revision `0010_mlflow_tracking` adds the tracking table and index; 0011 adds
   delivery and physical recovery evidence. Existing training, evaluation, approval,
   deployment and artifact records are kept intact. The readiness check includes the
   ledger. Downgrade is supported on an unused ledger and intentionally
   refuses to discard retained mutation or synchronization evidence.
2. Worker and Control must use the same approved MLflow endpoint, experiment
   and workspace for recovery. Worker needs tracking, artifact and registry
   write access. Control needs those rights for existing training recovery,
   plus run read and terminal-status update for synchronization. Serving
   keeps its scoped reader credentials. Compose service dependency gates
   are independent of lazy application startup.
3. Use the normal credential rotation process after authentication or
   authorization failure. Review terminal state in the Management API and
   inspect `mlflow_tracking_operations` for the exact attempt from an
   approved read-only database session. The `FINISH` row records the
   configured store digest, run ID, state, retry count, next eligibility and
   sanitized last error. Check events
   `training.tracking.sync_pending` and `training.tracking.sync_completed`.
4. For a legacy SUCCEEDED job or a previously blocked FINISH, independently
   confirm which approved store originated the binding and the exact SQL
   evaluation. Use the existing private operator role. Store ID printing
   computes the local identity without a remote lookup. The enrollment
   operation verifies SQL, experiment, run, artifact source and model
   version. A historical job with multiple candidate evaluations remains
   unresolved. An existing managed FINISH can use its recorded evaluation.
   The operation queues a single obligation after another SQL validation.
   Control performs the remote update under its lease.

```sh
python -m bootstrap.mlflow_recovery --print-store-id
python -m bootstrap.mlflow_recovery --job-id "$approved_job" \
  --evaluation-id "$approved_evaluation" --approved-store-id "$approved_store_id"
```

Keep result and mutation evidence when a run or version remains ambiguous.
The HTTP APIs cannot prove absence after a lost response. A retried lookup
can reconcile delayed visibility, and an unresolved operation stays blocked
from another create. Training recovery retains immutable deadlines and escalates
at five acquisitions while allowing paced re-observation. This does not reset
MLflow mutation authorization or FINISH retry limits. Preserve evidence and
investigate blocked operations under current claim and operator procedures.

### Operator procedure for unresolved RUN or VERSION operations

Use approved read-only SQL access to identify the attempt, operation kind,
tracking-store identity hash, fingerprint and state. With authorized read
access to that same configured MLflow store, compare the expected experiment,
job and attempt tags and spec digest. For VERSION also verify the registered
name, version status, original run and exact artifact source and manifest
digest. A unique matching object can be observed by an existing authorized
attempt through its normal reconciliation path.

Keep `DISPATCH_POSSIBLE` and `REJECTED` rows intact when evidence is missing,
delayed or conflicting. Retain the SQL and remote identifiers for operator
investigation of the underlying store. Empty search results, transport
failure and HTTP rejection leave the remote outcome uncertain. This release
offers no reset or force-retry operation for these rows. `NOT_DISPATCHED` can
be persisted only from conclusive local evidence under the original SQL
fence. Reauthorization checks the claim, store, fingerprint and deadline
before the intent returns to `DISPATCH_POSSIBLE`. A crash between the durable
intent and recording local proof intentionally leaves the outcome ambiguous.
The historical FINISH enrollment path is only for verified SQL success.

The MLflow subprocess environment is scoped to the selected store and the
operation's approved identity. Production accepts artifacts proxied by that
store and verifies bundle digests before loading. See the
[network and deadline reference](configuration-reference.md#external-mlflow-network-contract)
for proxy, CA and timeout behavior.

## Verification

Use `tests/ml/test_mlflow_recovery.py` and the actual PostgreSQL/MLflow/Gateway integration lane in the [ML workflow](../.github/workflows/ml-ci.yml). Verify remote committed-response loss, delayed visibility, conflicting identities, no duplicate creation, bounded timeout and durable FINISH recovery, and continued loaded prediction during tracking outage. Missing mandatory fixtures are failures, not passes. External store writer governance, TLS, authorization and availability remain separate qualification.
