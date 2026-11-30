# MLflow dependency and finalization recovery

Development baseline is `a96b6793d28cd9e1eafd844feed3c94210f0693d`, the remote
master merge of PR #28. Feature branch `fix/mlflow-dependency-recovery` starts
from that commit. The local qualification SDK is MLflow 3.18.0.

| ID | Baseline inspection and failure | Preserved invariant and planned test |
| --- | --- | --- |
| MLF-01 | `tracking.__init__` looks up the remote experiment during Worker and Control supervisor construction. Real localhost connection refusal reproduced the startup failure. | Lazy adapter initialization, verified experiment winner, real process startup |
| MLF-02 | `tracking.start` picks the first attempt tag match or creates immediately. | Commit dispatch evidence before create, require unique full lineage, test committed response loss and delayed visibility |
| MLF-03/04 | `tracking.register` matches attempt and digest, then synthesizes a reference from the current run. Model version create waits in the SDK and can lose the response after commit. | Verify run, actual source, name, version and readiness, record a separate mutation intent |
| MLF-05/06 | `supervisor._finalize` commits SQL then terminates the run. `execute` skips terminal claims and `recoverable` excludes terminal jobs. | Atomically enqueue the exact run at SQL commit, reconcile independently after restart, preserve manual ACK |
| MLF-07 | `diagnostics` recognizes direct transport errors. SDK 3.18 wrapped a refused connection in INTERNAL_ERROR with a typed ConnectionError context. Requests deadlines are socket-based and artifact clients have separate retry/poll behavior. | Classify typed exception chains and HTTP status, one bounded helper process per operation, no implicit REST retries or model version poll |
| MLF-08 | `ml_registry.save_binding` reuses an attempt binding on manifest equality alone. | Compare all immutable fields and re-read the unique winner on contention |
| MLF-09 | Both bundle evaluators materialize artifacts before evaluation. A broad boundary writes ERROR for every failure, including transport failures. | Propagate classified dependency failures without writing an evaluation, preserve immutable ERROR on verification/evaluation failure |

The existing attempt run ID can represent a known run, but it has no evidence
for a possibly dispatched request. The training-command outbox only publishes
RabbitMQ training commands, and terminal jobs are outside training recovery.
A single additive per-attempt tracking ledger records mutation evidence and
terminal synchronization without changing result JSON or job/ACK semantics.
Only a journal transaction under the existing claim can authorize each new
non-idempotent mutation. Ambiguous absence permits observation only. Historical
in-flight output without a journal must reconcile visible matching objects
before it can proceed. SQL locks never span transport calls.
