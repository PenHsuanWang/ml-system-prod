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

## Ownership and disposition details

- Worker validates the immutable command against SQL and only attempts admission
  for pending work. Its callback proceeds to a single terminal ACK check or a
  durable deferral. It uses aio-pika's original negative disposition, rather
  than Taskiq's message-republish API. An attempted ACK with an uncertain
  outcome triggers consumer drain. It leaves SQL evidence available for replay
  after a channel closes. A SQL outage leaves accepted copies unacknowledged
  and uses heartbeat-spaced requeue. Quorum exhaustion can remove an individual
  copy, while the relay's initial-publication fallback is durable.
- The outbox keeps its original publication state. `delivery_due` and
  `delivery_settled` describe a separate obligation for the same command.
  Active and unresolved fits have no periodic broker copy while Control owns
  recovery. The acknowledged terminal snapshot precedes ACK. Settlement
  follows the return of the ACK call. Lease expiry during an ambiguous
  publication can repeat transport delivery. Exact identity and SQL fit
  admission handle that duplicate. Initial DEAD remains evidence of exhausted
  initial publication. An already committed delivery fallback can remain due.
- Local admission serializes competing claims with a PostgreSQL transaction
  advisory guard or SQLite's existing immediate transaction. A current SQL
  owner commits the launch reference before the external spawn. A short SQL
  ownership guard protects the actual local subprocess creation against
  recovery's row-lock transfer. Model execution, remote I/O and result work do
  not run inside that guard. The live slot is released only with verified stop
  evidence. Linux local stop uses pidfd and verifies PID namespace, boot and
  process identity. Pod guardian ownership and its receipt remain separate.
- Control selects at most ten stale Training claims, ordered by oldest
  heartbeat and then job ID. PostgreSQL skips locked jobs. RUNNING observations
  retain one scoped claim, up to the batch bound. UNKNOWN or failed observations
  surrender their claim and retain the committed schedule. At acquisition five,
  recovery enters capped escalation up to 300 seconds. Missing references do
  not charge the acquisition counter. Missing legacy identity and malformed
  evidence retain reservations and report distinct reasons.
- Control owns exactly one in-flight loop per enabled lane. Deployment scans
  25 eligible rows per iteration with stable ID pagination. An ordinary
  pending observation counts as an observation. Expected dependency failures
  leave other lanes running. An unexpected failure terminates supervision
  after joining managed work. PostgreSQL applies short connection, pool,
  row-lock and statement bounds. SQLite serializes write transactions.
  SIGTERM joins in-flight work, with orchestrator hard termination handling
  calls that exceed the existing grace. A verified loaded Serving process can
  continue to own its lifetime across Control recreation.
- Migrate to `0011_training_liveness` before restarting the upgraded relay,
  Worker and Control. Quiesce older Supervisors before enabling SQL capacity
  enforcement. Migrated legacy references keep their evidence and unproven
  stop status. Downgrade rejects outstanding delivery obligations. Existing
  ports, quorum routing, QoS, service privileges, approvals and serving
  topology stay compatible.

## Change inventory

| Files | Purpose |
| --- | --- |
| `bootstrap/ml_worker.py`, `src/infrastructure/messaging/ml_{topology,rabbitmq}.py` | Original delivery disposition, strict envelope preflight, terminal ACK and managed drain |
| `src/infrastructure/persistence/ml_{training,outbox,database}.py`, `migrations/versions/0011_training_liveness.py` | Paced ownership, launch and stop fences, single Local fit slot, replay schedule and database bounds |
| `src/application/training/{ports,reconciliation,supervisor}.py`, `src/domain/training/models.py`, `src/infrastructure/execution/local_process.py` | Per-record recovery, stop evidence, Local PID checks and retained completed output |
| `bootstrap/ml_{cli,control_lanes,wiring}.py`, `bootstrap/runtime_logging.py`, `src/application/model_registry/ports.py`, `src/infrastructure/mlflow/finalization.py` | Independently scheduled Control progress and observed FINISH results |
| `tests/ml/test_{reconciliation_liveness,training_contracts,runtime_logging,pod_training_runtime}.py`, `tests/ml/{integration/test_receiver,dataset_builder/test_lineage_migration}.py` | Real PostgreSQL, RabbitMQ, Redis, MLflow, Gateway, Control and subprocess regressions |
| `scripts/check_training_runtime.py`, `FILE-MANIFEST.json` | Include new runtime contract files in scoped checks and preserve generated inventory |
| `scripts/{k8s_training_fixture,verify_k8s_training,k8s_acceptance_contract}.py`, `tests/ml/k8s/test_acceptance.py` | Native qualification requires a persisted deferral, original command identity and post-restore ACK instead of using an unacknowledged delivery as the waiting signal |
| Affected runtime and deployment runbooks, this report and the sanitized records | Rollout, diagnostics, actual evidence and qualification boundaries |

## Acceptance matrix

PASS identifies the listed local evidence level. Native Kubernetes and the
complete release-image Stack require separate execution.

| AC | Status | Evidence and limitation |
| --- | --- | --- |
| 01 | PASS | Real Taskiq + PostgreSQL/Redis/MLflow and normal approval and TCP prediction regressions |
| 02 | PASS | Job A negatively disposed and B run under one Worker with QoS 1 |
| 03 | PASS | Actual broker progress and absent Redis/positive ACK for non-terminal A |
| 04 | PASS | Real unresolved command survives closure of an unacknowledged channel. Taskiq restart after committed replay state resumes the same command. |
| 05 | PASS | Real B SUCCEEDED while A remained unresolved after its fit physically stopped |
| 06 | PASS | Real SQL admission race and unknown-stop check. No new fit is authorized until the stopped checkpoint |
| 07 | PASS | Real replay after lost registry reply and Worker restart uses one fit per attempt |
| 08 | PASS | RabbitMQ 4.4 actual quorum exhaustion and channel redelivery, plus committed publication followed by synthetic confirmation loss |
| 09 | PASS | Delayed leases with no immediate duplicate and real unresolved A suppressed from relay publication |
| 10 | PASS | Eight stale ownership transfers, renewed repository instances and durable pacing on both databases |
| 11 | PASS | Real CPU output and original MLflow run/version reused after the fault ends |
| 12 | PASS | New pre-intent attempt fenced and safely resolved. Ambiguous legacy slot stays blocked. |
| 13 | PASS | Real SQL rejects stale stop checkpoint and spawn guard. PR-C mutation fence covered by regression. |
| 14 | PASS | Existing cancellation and deadline contracts and unknown-pod regressions |
| 15 | PASS | Actual Control Training finalization remained blocked during Deployment progress |
| 16 | PASS | Controlled blocking Tracking invocation alongside independent Deployment; actual PR-C FINISH and lease regressions separately |
| 17 | PASS | Actual authenticated Gateway 200 → 503 → 200 under held Training fault, with immutable route and provenance |
| 18 | PASS | Actual isolated Control expired an undelivered SQL job while Training remained blocked. |
| 19 | PASS | Real Redis connection refusal defers terminal A. Resumed Redis produces snapshot and confirmed callback ACK. |
| 20 | PASS | Real SQL corrupt handle stays blocked while a separate valid recovery finishes |
| 21 | PASS | Per-lane structured summaries, explicit failure accounting and Control process logs |
| 22 | PASS | Held operations remain one in flight per lane with continued independent iterations |
| 23 | PASS | Real SIGTERM during held Control recovery joins managed work. Worker restart and channel-closure replay are separately exercised. |
| 24 | PASS | Guarded Local runtime plus Pod adapter/guardian tests. Native Kubernetes remains unverified. |
| 25 | PASS | Real ambiguous version creation reconciles one original run and version; committed FINISH retains the exact run |
| 26 | PASS | Boundary/static checks and identity/approval/capacity regressions. No role privilege or workflow topology change. |
| 27 | PASS | Clean migration and 0010 → 0011 upgrade on SQLite/PostgreSQL, guarded downgrade and Compose render |
| 28 | PASS | Exact commands, source revision, test counts and sanitized runtime records documented |

## Failure scenarios

| Scenario | Expected | Observed | Status |
| --- | --- | --- | --- |
| R01 Normal delivery | Complete and ACK in sequence | Actual Taskiq, SQL completion and Redis evidence | PASS |
| R02 Terminal duplicate | Replay the snapshot and ACK | Execution directory count unchanged | PASS |
| R03 Unresolved callback | Commit deferral and release delivery | Actual Job B progressed behind declined A | PASS |
| R04 Before handoff | Preserve unacknowledged original or SQL eligibility | Closing real AMQP channel requeued the original ID | PASS |
| R05 After handoff | Keep durable responsibility | Worker restart and a new Control process resume A from SQL | PASS |
| R06 Lost broker result | Preserve replay | Actual publication with synthetic lost confirm returns to fenced retry. Lost ACK/reject response branch is source-verified. | PASS |
| R07 Repeated redelivery | Avoid hot loop and command loss | Quorum exhaustion plus persisted pacing and replay | PASS |
| R08 Redis outage | No premature positive ACK | Actual refused Redis endpoint deferred the terminal job | PASS |
| R09 Redis restored | ACK the same terminal command | Real snapshot, settlement and one training execution | PASS |
| R10 Stopped A remains unresolved | Admit B | B ran successfully and ACKed under QoS 1 | PASS |
| R11 Unknown physical capacity | Retain slot | SQL refuses the competing claim | PASS |
| R12 Budget exceeded | Keep paced eligibility | Eight acquisitions on real database transactions | PASS |
| R13 Restart after escalation | Re-read original evidence | Restored repository after every acquisition. Dedicated process kill at acquisition five was not exercised. | PASS |
| R14 Missing execution reference | Require positive launch-boundary proof | New no-intent and ambiguous legacy paths differ | PASS |
| R15 Malformed reference | Isolate known invalid record | Another record continues in the same batch | PASS |
| R16 Stale owner mutation | Fence stale authority | Real SQL stale owner cannot enter launch guard or write stop checkpoint | PASS |
| R17 External finalization fault | Keep original result and operation | Actual version mutation commits then loses its reply | PASS |
| R18 Dependency restored | Reconcile original result and version | Control reuses both and preserves FINISH ledger | PASS |
| R19 Cancellation | Require physical evidence | Local and Pod contract tests retain fencing | PASS |
| R20 Training stall | Deployment continues | Actual authenticated inference recovery with Training held | PASS |
| R21 Tracking stall | Deployment continues | Controlled lane concurrency, with separate real MLflow regressions | PASS |
| R22 Actual Serving crash | Restore same SQL identity | Actual replacement process while fault remains active | PASS |
| R23 Shared SQL interruption | Report shared failure and preserve uncertainty | Real PostgreSQL connection refusal made each enabled SQL lane report a dependency failure and zero processed items. An in-flight server partition was not exercised. | PASS |
| R24 Worker drain | Keep unresolved recovery evidence | Actual Taskiq restart after deferral, with tested channel-closure recovery | PASS |
| R25 Control SIGTERM | Join in-flight work | Actual signal held process until the blocked operation returned | PASS |
| R26 Uncertain Pod identity | Keep guardian capacity | Pod adapter and host guardian tests preserve uncertainty | PASS |
| R27 Invalid command | Deny launch and false ACK | A malformed envelope ahead of valid deliveries is quarantined in real RabbitMQ. SQL tests reject mismatched command identity. | PASS |
| R28 One-shot Control | Join one bounded iteration per enabled lane | Actual CLI resumed original MLflow attempt and terminated | PASS |

## Verification commands

Local verification used Python 3.12, Taskiq 0.12.6, taskiq-aio-pika 0.6.1,
aio-pika 9.6.2, PostgreSQL 17, RabbitMQ 4.4, Redis 7, MongoDB 7 and MLflow
3.18.0 client/server on disposable storage. The test runner records the exact
source SHA, command, exit status and JUnit XML under `/workspace/pr-d-evidence`.
The complete tests set `ML_REQUIRE_TRACKING_RECOVERY=1` and
`ML_REQUIRE_SERVING_RECOVERY=1` with isolated fixture URLs.

```sh
# Source baseline extracted with git archive of 86bda973; expected failure on acquisition six.
python -m pytest tests/ml/test_pr_d_baseline_probe.py -q -p no:cacheprovider --basetemp=/tmp/pr-d-original-baseline
# SQLite and PostgreSQL lanes, with the corresponding disposable URL configured.
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-sqlite --junitxml=/workspace/pr-d-evidence/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-postgres --junitxml=/workspace/pr-d-evidence/full-postgres.xml
python -m pytest tests/ml/integration/test_receiver.py -q -p no:cacheprovider --basetemp=/tmp/pr-d-broker-postgres --junitxml=/workspace/pr-d-evidence/broker-postgres.xml
python -m pytest tests/ml/test_reconciliation_liveness.py -q -k during_real_control -p no:cacheprovider --basetemp=/tmp/pr-d-serving-real --junitxml=/workspace/pr-d-evidence/serving-isolation.xml
python scripts/check_boundaries.py
python -m pyflakes bootstrap src tests/ml
python -m mypy --follow-imports=skip src/domain/ml.py src/domain/training src/domain/deployments src/domain/model_registry src/domain/prediction src/domain/datasets src/application/training src/application/deployments src/application/model_registry src/application/prediction src/application/datasets src/application/ml_services.py
python scripts/check_ingestion.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_k8s_acceptance.py
python scripts/check_training_runtime.py
python scripts/check_ebm_typing.py
python scripts/check_init.py
ML_ACCEPTANCE_VAR_DIR="$compose_probe_dir/var" docker compose --env-file "$compose_probe_dir/.env.ml" -f compose.ml.yaml -f compose.ml.acceptance.yaml -p pr-d-config config --quiet
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check 86bda973
```

| Verification | Source | Exit | Passed | Failed | Skipped | Elapsed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Sixth recovery attempt on master, expected defect | `86bda973` | 1 | 0 | 1 | 0 | 0.07 s |
| SQLite full with required broker, MLflow and Serving fixtures | `2644dc9` | 0 | 1,687 | 0 | 3 | 298.89 s |
| PostgreSQL full with the same required fixtures | `2644dc9` | 0 | 1,687 | 0 | 3 | 331.06 s |
| Architecture, scoped Ruff, Mypy, initialization and engineering gates | `2644dc9` | 0 | N/A | 0 | N/A | See gate logs |
| Compose and Kustomize configuration render | Implementation | 0 | N/A | 0 | N/A | Static |
| Refused PostgreSQL endpoint with actual Control `--once` | `2644dc9` | 0 | 1 probe | 0 | 0 | Under 1 s |
| Documentation, manifest and diff whitespace | Delivery | 0 | N/A | 0 | N/A | Static |

The three conditional skips per full lane were release-image Backend Stack
qualification, live Databricks, and external Management/Prediction URL
qualification. The required real broker, Redis, MLflow, serving and database
migration tests ran. Development focused runs include six real PostgreSQL
broker tests and 84 local reconciliation, native-verifier and runtime logging
tests. Those counts overlap the full suites.

Kubernetes render commands were
`kubectl kustomize deploy/k8s/base` and
`kubectl kustomize deploy/k8s/overlays/minikube-training`. The SQL failure
probe ran `timeout 20 python -m bootstrap.ml_cli control --once` with
`ML_DEPLOYMENT_ROLE=control`, `ML_TRACKER_BACKEND=local`, a disposable root
and an intentionally refused local PostgreSQL port. The gate JSON and raw
qualification logs under `/workspace/pr-d-evidence` are local evidence.
Only the selected sanitized records accompany this report.

## PR description

**fix(runtime): isolate reconciliation and recover stalled training deliveries**

Under QoS 1 an unresolved delivery occupied the only callback while polling
for terminal SQL evidence. Independently, long training and tracking operations
delayed Serving recovery, and recovery exhaustion could drop future observation
eligibility. This change uses the existing relay and an additive SQL schedule to
release unresolved broker copies without a positive ACK. Control owns paced,
fenced Training recovery, separate from Deployment, Tracking and queue deadlines.
Local fit admission now uses verified physical stop evidence. Pod guardian and
PR-B/PR-C authority remain intact.

Before rollout, quiesce the previous Supervisor and relay and apply revision
`0011_training_liveness`. Use disposable validation for the actual broker,
Redis and Serving recovery scenarios. The full release-image Stack and native
Kubernetes require their own qualification. PR-E through PR-G remain separate.

## Runtime evidence

The final source tested was `2644dc922414c3a9b1b3695bb5c923a4d0d7973e`.
The implementation began at `6e2da5c0d7d0ae6f264ba5e596e10bf39bcdcf6e`.
The first commit passed both full suites with 1,682 passed and three conditional
skips each. The follow-up added stricter acceptance evidence and separated the
stop checkpoint from output decoding. A development assertion initially
counted healthy Training iterations before the injected hold. The final
assertion checks the window after the fault begins.

- In the [PostgreSQL broker record](../evidence/reconciliation-liveness/postgresql-delivery.json),
  Job A was RUNNING in REGISTER with a verified stopped fit and an unresolved
  version-create response. It negatively disposed the original delivery after
  its SQL schedule committed. B received a new delivery about four milliseconds
  after A's disposition and reached SUCCEEDED with a Redis-backed ACK. A had no
  positive ACK at that time or during a later Redis outage. New Control and
  Worker processes resumed the same attempt, run, version and command ID
  after the faults cleared. Each attempt had one fit. B's ACK was observed
  23.72 seconds after relay began, and A's verified SQL recovery and final ACK
  were observed after 36.52 and 47.35 seconds, respectively.
- In the [PostgreSQL Serving record](../evidence/reconciliation-liveness/postgresql-serving-isolation.json),
  authenticated requests observed 200 → 503 → 200. SQL deployment, generation
  and route revision 1 remained the same. The recovered runtime ID changed.
  Training was held throughout the measured 3.13-second recovery. A separate
  queued job expired without a broker delivery while Training was held.
  Control drained after actual SIGTERM and exited in 0.41 seconds after the
  held operation was allowed to return. These are sample times under local
  qualification load.
- The refused-SQL probe ran the real Control CLI with an isolated unused
  PostgreSQL loopback endpoint. The training, deployment and deadlines
  summaries each counted one dependency failure and zero processed items.
  It left the existing disposable databases available for their independent
  test lanes.

## Qualification limits

The complete release-image Backend Stack is **BLOCKED** locally. Docker uses
`vfs` on the same overlay as the workspace. Available space during testing
was approximately 0.8–1.2 GiB. Existing image sizes alone imply more than
4.8 GB of writable storage for the required independent container copies.
The actual acceptance Compose configuration rendered successfully.

Native Kubernetes qualification is **BLOCKED** here. The isolated Minikube
home had no profile (profile query exit 14). Its disposable node and images
would require additional writable storage. Kustomize rendered both the base
and Training overlay successfully. The existing workflow files and manifests
are unchanged. The current native verifier now requires SQL deferral,
correlated negative disposition and the same command's restored Redis and
settlement evidence. Earlier runtime qualifications remain historical.
GitHub's PR/Actions API is forbidden from this workspace. Hosted CI and
external company services remain unverified.

The locally tested behavior is **READY_FOR_REVIEW_WITH_ENVIRONMENT_QUALIFICATION_PENDING**.
Production acceptance remains false.

## Final review closure

Remote branch and master matched the reviewed head
`038159abd9f23b165bb19df2a6f61bca549ea841` and baseline
`86bda973e41cae73bc2c715facbff1b4608436b0` before editing.

| Finding | Change and proof |
| --- | --- |
| 01 · Historical settlement | The existing 0011 schema distinguishes a current recorded settlement from an unscheduled legacy row with unknown settlement. The operator command enrolls one verified terminal command, with exact SQL job, attempt, digest and state checks. It refuses current settled, already queued, mismatched and non-terminal records. The real migration/receiver test discards the original broker copy on 0010, upgrades, enrolls under 0011 and settles through the normal relay and Redis ACK. A second historically acknowledged command stays unscheduled. Prior results, attempt revisions and binding remain intact. |
| 02 · Heartbeat ownership | Finalization keeps its renewal thread under the caller's lifetime, copies diagnostic context and joins the thread before returning or propagating a shutdown error. A controlled heartbeat call remains blocked beyond the former one-second timeout in both normal and interrupted finalization. The interrupted case preserves the result and verifies the stale owner cannot complete after reacquisition. Existing SQL operation bounds and orchestrator termination grace provide the runtime boundaries. |
| 03 · Lane counters | Training counts execution observations and SQL-only dispositions, including invalid or missing evidence as measured failures. Tracking counts one claimed synchronization or blocked evidence decision. Zero is idle or a tick that failed before processing a record. Failure counters and in-flight events remain separate. Committed outcomes keep their existing domain events. |
| 04 · Dead-letter qualification | The inspected Taskiq/aio-pika topology routes to the existing durable quorum `taskiq.dead_letter` queue. A fresh disposable vhost test reads both persistent copies and their rejected-source metadata from that actual queue. It consumes only its own copies before resuming SQL replay. The malformed envelope has no Redis ACK or execution and the valid command later settles from SQL. Disposition logs carry no destination persistence guarantee. |

[Operator qualification and retention procedure](../ml-runbook.md#unresolved-delivery-settlement-after-upgrading-from-0010).

### Closure verification commands

The implementation source is `5098329a364c22aa88fbc899ba10ffd5167ab0e7`.
The disposable runtime used PostgreSQL 17, RabbitMQ 4.4, Redis 7, MongoDB 7
and MLflow 3.18. Each full lane used the required Serving and MLflow
fixtures and a fresh, dedicated broker vhost for
`ML_TEST_DEAD_LETTER_AMQP_URL`. Only that vhost's fixture-owned copies
were consumed for observation. The Python commands below used the existing
project virtual environment.

```sh
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-sqlite --junitxml=/workspace/pr-d-closure-evidence/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-postgres --junitxml=/workspace/pr-d-closure-evidence/full-postgres.xml
# The same focused selection ran once per database lane.
python -m pytest tests/ml/dataset_builder/test_lineage_migration.py tests/ml/test_reconciliation_liveness.py tests/ml/test_runtime_logging.py tests/ml/test_mlflow_recovery.py -q -k 'historical_terminal_enrollment or finalization_keeps_sql_owned or control_health_counts or sync_logs_only' -p no:cacheprovider --basetemp="/tmp/pr-d-closure-focused-$lane" --junitxml="/workspace/pr-d-closure-evidence/focused-$lane.xml"
docker exec pr26-observability-rabbit rabbitmqctl list_queues -p pr-d-close-full-postgres name durable type messages_ready --formatter json
ML_ACCEPTANCE_VAR_DIR="$compose_dir/var" docker compose --env-file "$compose_dir/.env.ml" -f compose.ml.yaml -f compose.ml.acceptance.yaml -p pr-d-closure-config config --quiet
kubectl kustomize deploy/k8s/overlays/minikube-training
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check 038159a
```

Architecture, Pyflakes, Mypy, ingestion, deployment, Serving, Kubernetes,
Training, EBM and initialization gates repeated the corresponding exact
commands in the PR-D verification block above. Their exit statuses are in
`/workspace/pr-d-closure-evidence/gates.json`. JUnit and command output are
in the same directory.

| Closure verification | Source | Exit | Passed | Failed | Skipped |
| --- | --- | ---: | ---: | ---: | ---: |
| SQLite full, with real broker, MLflow and Serving fixtures | `5098329` | 0 | 1,691 | 0 | 3 |
| PostgreSQL full, with the same real integration fixtures | `5098329` | 0 | 1,691 | 0 | 3 |
| SQLite focused migration, heartbeat and counters | `5098329` | 0 | 19 | 0 | 0 |
| PostgreSQL focused migration, heartbeat and counters | `5098329` | 0 | 19 | 0 | 0 |
| Architecture, lint, typing and engineering gates | `5098329` | 0 | N/A | 0 | N/A |
| Compose and Kustomize render, durable quorum DLQ inspection | `5098329` | 0 | N/A | 0 | N/A |
| Documentation, manifest and whitespace | Delivery | 0 | N/A | 0 | N/A |

The full SQLite and PostgreSQL suites took 311.73 and 343.05 seconds,
respectively. Their three conditional skips were the release-image Backend
Stack, live Databricks, and external Management/Prediction endpoints.
Both full lanes executed the PR-A, PR-B and PR-C regressions, held-Training
Serving recovery, and real legacy and dead-letter qualification. The shared
DLQ was observed as durable and quorum. The broker readback establishes
retention for those copies in this fixture. Default forwarding can still
lose messages under an unavailable destination. SQL remains authoritative
for valid deferred commands.

The complete release-image Backend Stack and native Kubernetes remain
**BLOCKED** locally. Docker uses `vfs`, with 763–905 MiB available during
closure inventory and more than 4.8 GB needed for independent writable
container copies from the cached images. The isolated Minikube profile list
returned 14 with no profile. Workflow definitions and Kubernetes manifests
are unchanged. Enterprise qualification and production acceptance are
outside this local evidence. [Sanitized PostgreSQL closure record](../evidence/reconciliation-liveness/final-review-postgresql.json).
