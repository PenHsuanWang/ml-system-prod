# PR-D | Training delivery and reconciliation liveness

Development baseline: master `86bda973e41cae73bc2c715facbff1b4608436b0` (PR #29).
Feature branch: `fix/reconciliation-liveness`.

## Source investigation and design

| Finding | Verified baseline path | Safety boundary and proposed regression |
| --- | --- | --- |
| LIVE-01, LIVE-02 | Worker ACK wait at `bootstrap/ml_worker.py` retains an unacknowledged delivery under quorum QoS 1 and one Taskiq callback. | SQL terminal state and a Redis snapshot still precede positive ACK. Exercise two commands and observe broker disposition. |
| LIVE-03 | The local ACK loop fetches every stale training claim. | Control observes stale work in a clean correlation scope. The callback handles only its own command. |
| LIVE-04, LIVE-05 | `SQLTrainingRepository.recoverable` excludes count 5 and charges budget before discovering absent evidence. | Keep ownership fenced, pace subsequent observations, and distinguish a committed launch intent, an explicit no-intent checkpoint, and unknown historical state. |
| LIVE-06, LIVE-07 | Control calls local `monitor`; Pod `reconcile_once` can still perform external finalization. | Both profiles observe through the same Training lane. Verify Serving recovers during an active Training fault. |
| LIVE-08, LIVE-10 | `bootstrap/ml_cli.py` runs training, deployment and tracking serially and shares a completion summary. | Each lane owns one synchronous iteration at a time. SQL queue deadlines use a short independent iteration. Exercise stalled dependencies, signal drain and one-shot execution. |
| LIVE-09 | `TrainingReconciler.tick` parses persisted handles outside a per-record boundary. | A malformed reference remains unresolved and observable. Expected dependency errors affect only their lane. Programming errors stop supervision visibly. |

Taskiq 0.12.6, taskiq-aio-pika 0.6.1 and aio-pika 9.6.2 were inspected.
Taskiq manual Context exposes positive ACK. Its requeue method republishes a Taskiq
message and raises NoResultError. The aio-pika broker exposes ACK alone at its
public listen boundary. PR-D keeps the Taskiq broker and task runner. A narrow
single-queue listener retains the original aio-pika delivery so the Worker can
negatively dispose it after a SQL scheduling commit. Definitively invalid
deliveries go to the existing dead-letter queue. Rejecting a valid deferred
copy also sends that copy to the existing dead-letter queue. SQL remains the
source for redelivery and does not require consuming the dead-letter queue.

The existing relay republishes the exact durable command with publisher confirms
and mandatory routing. Additional due and settled evidence leaves initial
PENDING, PUBLISHED and DEAD transitions intact. Only queued or terminal work
needs a command from the relay; SQL Control can observe active attempts without
a delivery. The initial publication lease records a slower fallback for a broker copy
lost before Worker handoff. Positive ACK follows exact SQL evidence and Redis
persistence. A post-ACK SQL scheduling update prevents further copies. A lost
ACK channel or crash leaves SQL evidence available for replay.

Local fit admission uses a transaction-scoped SQL gate. Capacity remains occupied
until verified physical stop, including while an earlier Worker or Control is
unreachable. The stop checkpoint is separate from finalization. Pod retains its
guardian slot. New attempts explicitly record the durable launch-intent boundary;
legacy metadata remains ambiguous. Recovery after the fifth ownership acquisition
is paced with a capped delay. Old tokens cannot publish or commit state.

Control uses a fixed number of managed threads in the existing process. Training,
Deployment, Tracking (MLflow only) and queue deadline work have separate
iterations and health. Each operation acquires its own SQL connection. SIGTERM
stops scheduling and joins in-flight work before disposing the pool. The
orchestrator's termination grace remains the hard process boundary. A one-shot
run joins one iteration per enabled lane. No workload, approval or route
authority moves into the scheduler.
