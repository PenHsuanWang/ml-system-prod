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
  reach READY. Metric retries before registration can repeat observations.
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
  terminal SQL state and its Redis snapshot. Control processes at most one
  eligible synchronization obligation after deployment reconciliation in a
  cycle. A fenced 60-second lease, increasing retry delay, maximum 12 tries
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

## Operator procedure and migration

1. Deploy Alembic head `0010_mlflow_tracking` using the approved migration
   role before starting the updated runtime roles. It adds one table and
   one index. Existing training, evaluation, approval, deployment and
   artifact records are kept intact. The readiness check includes the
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
from another create. Existing training recovery still has its own deadline
and reconciliation limit. Pending model registration and remote artifact
operations can consume that budget. General training scheduling and delivery
liveness are follow-up work.

## Qualification and evidence

The first full suites tested `0cd3a8235e94312be59cf8cc37bf6ac8532f60f1`.
The additional restart and Serving probes passed on
`7d4f5c12d369c17182dc55a82106d76ab99b4132`. A minimum-version client probe
then exposed two SDK 3.6 differences. It resolves proxied artifact URIs
from the tracking environment and can discard 429/503 before REST
verification. Those changes are isolated to the helper at
`1d4c38541087b38dfd8cc49656d7eb752161e697`.

Commands ran on Linux with Python 3.12, isolated
SQLite or PostgreSQL 17 authority, synthetic RabbitMQ/Redis/MongoDB, and an
actual loopback MLflow server using a disposable SQLite metadata store and
proxied artifacts. The committed fixture record is from PostgreSQL.
[Sanitized runtime evidence](../evidence/mlflow-dependency-recovery/postgresql-recovery.json)

Forced lost responses called the real SDK operation successfully before a
synthetic timeout was raised. The adapter also exercised real HTTP faults
against a local fault endpoint. The recovery test preserves one attempt,
one run and one model version after replay. A separate Control subprocess
turned PENDING into DONE and RUNNING into FINISHED. The real Serving child
returned an authenticated HTTP 200 with the original model version while
its MLflow endpoint refused connection. It used the already verified cache.
This fixture did not interrupt a shared network or an enterprise server.

The unmodified baseline had a real constructor failure with a refused
connection. The exact baseline plus two disposable probe tests also
reproduced acceptance of the wrong registry origin and terminal replay
leaving termination unrepaired. Probe and SDK transcripts are retained under
`/workspace/pr-c-evidence`.

The complete release-image Compose stack and native Kubernetes are **BLOCKED**
on this VFS host, which had about 1.5 GiB free during qualification. The
existing Backend Stack workflow now requires the real MLflow cases using its
isolated tracking service and retains the sanitized result artifact.
Hosted execution, enterprise artifact transport, external CA, proxies and
credential permissions remain separate qualification. The governed
Kubernetes workflow is intact. Production acceptance remains false.

## Acceptance matrix

| ID | Status | Evidence and qualification boundary |
| --- | --- | --- |
| AC-01 | PASS | Constructor instrumentation stays local with a refused endpoint |
| AC-02 | PASS | Real Taskiq worker establishes its RabbitMQ consumer with unreachable MLflow |
| AC-03 | PASS | Disposable migrated Control process reaches and completes reconciliation with a refused endpoint |
| AC-04 | PASS | Real concurrent creation converges on one active named experiment. The adapter test rejects authorization failure |
| AC-05 | PASS | Real HTTP 401/403/429/503 and timeout, wrapped connection refusal, conflict and artifact integrity regressions |
| AC-06 | PASS | Real fault server observes one request despite SDK retry settings and Retry-After. The helper has a bounded wall timeout |
| AC-07 | PASS | Real SDK commits a run before injected response loss. Exactly one expected run remains |
| AC-08 | PASS | SQL journal and adapter tests reject hidden, duplicate and wrong-lineage runs without a new create |
| AC-09 | PASS | Real SDK commits a model version before injected response loss. Exactly one expected version remains |
| AC-10 | PASS | Wrong run ID and historical mismatched source both reject registration evidence |
| AC-11 | PASS | SQL tests preserve identical binding and reject conflicting immutable fields. Forced PostgreSQL insert race returns one winner |
| AC-12 | PASS | Actual fit output survives injected run, upload, registry and download interruption. Recovery observes the original execution |
| AC-13 | PASS | Real SQL rolls back the obligation after injected INSERT failure; SQL cancellation retains no success obligation |
| AC-14 | PASS | Real MLflow remains RUNNING after SQL success and an injected terminal dependency failure. Pending synchronization later completes |
| AC-15 | PASS | SQL process exits immediately after commit with pending evidence. Real Control restart independently synchronizes a terminal job |
| AC-16 | PASS | SQLite and PostgreSQL prove exclusive synchronization leases, stale completion rejection and retained exhausted obligation |
| AC-17 | PASS | Real Taskiq, RabbitMQ, Redis and MLflow test ACKs SQL SUCCEEDED while the run remains RUNNING and the obligation is pending |
| AC-18 | PASS | Transient retrieval adds no ERROR evaluation, integrity checks reject invalid bundles, policy regressions pass |
| AC-19 | PASS | Qualifying real Serving child predicts HTTP 200 from a verified cache while its tracking endpoint refuses connections. PR-B authenticated TCP and fencing regressed separately |
| AC-20 | PASS | Existing LocalExperimentTracker and complete local tracker test lanes pass |
| AC-21 | PASS | SQL historical enrollment is bounded to one verified result. Inconsistent remote origin remains unresolved. Remote qualification of this historical fixture used a test double |
| AC-22 | PASS | Dependency boundaries, credential/configuration regressions and sanitized evidence passed. External security qualification remains separate |
| AC-23 | PASS | SQLite and PostgreSQL upgrade from 0009, preserve preexisting SQL identity and downgrade an empty ledger |
| AC-24 | PASS | Real SDK and server runs, full local lanes and scoped gates. Hosted, full Compose and native Kubernetes remain environment qualifications |

## Failure scenario evidence

| ID | Scenario | Result |
| --- | --- | --- |
| R01 | Refused connection at construction | PASS. Lazy adapter uses no remote calls |
| R02 | Invalid first-operation credentials | PASS. HTTP 401/403 and typed SDK failures classified |
| R03 | Named experiment creation race | PASS. Actual SQL-backed MLflow concurrent writers converge on one verified experiment |
| R04 | Remote timeout | PASS. Actual HTTP fault and single request under bounded transport |
| R05 | Run create response loss | PASS. Actual committed run recovered |
| R06 | Competing run identities | PASS. Duplicate and inconsistent lineage refused |
| R07 | Artifact upload interruption | PASS. Real upload followed by a lost-response injection, then replay from the original immutable bundle |
| R08 | Version create response loss | PASS. Actual committed version recovered |
| R09 | Registered origin differs | PASS. SQL and remote source mismatches rejected |
| R10 | Model registration pending | PASS. SDK polling disabled; pending returns a transient observation and cannot satisfy registration |
| R11 | Binding insertion race | PASS. Two transactions race from an absent result to one immutable PostgreSQL winner |
| R12 | Artifact download outage | PASS. Simulated temporary outage around real SDK lifecycle leaves no ERROR evaluation |
| R13 | Artifact integrity failure | PASS. Existing verification and evaluation error regressions |
| R14 | SQL rollback | PASS. Injected transaction failure leaves no obligation |
| R15 | Process exits after SQL commit | PASS. Actual child exits after return from commit and preserves durable evidence |
| R16 | Termination response loss | PASS. Actual SDK commits termination before a simulated lost response. Readback converges with one update |
| R17 | Repeated termination outage | PASS. Retryable failure retains pending state and exhaustion retains blocked state |
| R18 | Restart after terminal SQL | PASS. Fresh Control subprocess synchronizes actual MLflow run |
| R19 | Stale sync lease | PASS. Real SQL blocks stale completion |
| R20 | Cancellation races completion | PASS. Repository cancellation fence preserves no false FINISH |
| R21 | Pending synchronization during ACK | PASS. Actual broker and Redis preserve terminal ACK behavior |
| R22 | Existing qualified inference while tracking unavailable | PASS. Real authenticated Serving response on verified cache with refused tracking endpoint |
| R23 | Historical origin mismatch | PASS. Stored SQL and simulated mismatched remote origin refuse enrollment |
| R24 | Local tracker | PASS. Full regression lanes exercise local workflow |

## Changed areas

| Files | Change |
| --- | --- |
| `src/infrastructure/mlflow/{tracking,transport,diagnostics,finalization}.py` | Lazy adapter, bounded SDK calls, immutable reconciliation and terminal status verification |
| `src/infrastructure/persistence/{ml_database,ml_training,ml_registry,tracking_operations}.py`, `migrations/versions/0010_mlflow_tracking.py` | Ledger, SQL authorization, rollback-safe terminal evidence, binding replay and migration |
| `src/application/model_registry/ports.py`, `src/application/training/supervisor.py` | Compose tracking scope, preserve terminal and evaluation semantics |
| `bootstrap/{ml_wiring,ml_cli,mlflow_recovery}.py` | Lazy role wiring, bounded Control sync and one-job operator enrollment |
| `src/infrastructure/serving/materializer.py` | Bound remote retrieval and preserve verified cache |
| `tests/ml/test_mlflow_recovery.py`, `tests/ml/integration/test_receiver.py`, `tests/ml/dataset_builder/test_lineage_migration.py`, `tests/ml/test_{runtime_logging,pod_training_runtime}.py` | External faults, SQL ownership, ACK, migration, retention and compatibility regressions |
| `compose.ml.acceptance.yaml`, `.github/workflows/ml-ci.yml` | Require the real test in the existing isolated Backend Stack lane and retain only the sanitized record |
| `docs/reviews/mlflow-dependency-recovery.md`, `docs/evidence/mlflow-dependency-recovery/postgresql-recovery.json`, `FILE-MANIFEST.json` | Operational procedure, exact qualification and repo integrity |

## Verification commands

Run from the feature checkout with its Python 3.12 environment. Configure
disposable SQL, broker, Redis, MongoDB and MLflow fixtures using the
existing test environment variables. For the mandatory MLflow test, set
`ML_TEST_TRACKING_RECOVERY_URI` and `ML_REQUIRE_TRACKING_RECOVERY=1`.
Set `ML_TEST_TRACKING_RECOVERY_EVIDENCE` to a private output file to retain
the sanitized run record. The existing Backend Stack workflow sets these
variables. The protected live Databricks test remains separate.

```sh
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-sqlite --junitxml=/workspace/pr-c-evidence/final/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-postgres --junitxml=/workspace/pr-c-evidence/final/full-postgres.xml

python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/integration/test_receiver.py tests/ml/dataset_builder/test_lineage_migration.py tests/ml/test_local_serving_recovery.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-focus-postgres --junitxml=/workspace/pr-c-evidence/focus-postgres.xml
python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/integration/test_receiver.py tests/ml/dataset_builder/test_lineage_migration.py tests/ml/test_local_serving_recovery.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-focus-sqlite --junitxml=/workspace/pr-c-evidence/focus-sqlite.xml

# Isolated SDK and MLflow server 3.6.0
PYTHONPATH=/workspace/pr-c-evidence/client36 python -m pytest tests/ml/test_mlflow_recovery.py -q -k 'real_mlflow_durable or real_sdk_http_failures' -p no:cacheprovider --basetemp=/tmp/pr-c-final-client36 --junitxml=/workspace/pr-c-evidence/final/client36.xml

# Expected nonzero when the mandatory fixture is missing
env -u ML_TEST_TRACKING_RECOVERY_URI ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py -q -k real_mlflow_durable -p no:cacheprovider --basetemp=/tmp/pr-c-missing-mlflow

python -m bootstrap.ml_cli migrate
timeout 20 python -m bootstrap.ml_cli control --once
python /workspace/pr-c-evidence/final/consistency_probes.py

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
python -m ruff check bootstrap/mlflow_recovery.py src/infrastructure/mlflow src/infrastructure/persistence/tracking_operations.py migrations/versions/0010_mlflow_tracking.py tests/ml/test_mlflow_recovery.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check a96b679
```

SDK 3.18.0 against server 3.6.0 also passed the real recovery case on
`7d4f5c1`. The SDK 3.6.0 test first reproduced the artifact URI and HTTP
classification gaps, with three failures. The corrected minimum SDK retest
qualifies the supported lower end of the declared client range.

| Verification | Tested source | Exit | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| SQLite full, SDK/server 3.18.0 | `1d4c385` | 0 | 1,649 | 0 | 3 |
| PostgreSQL full, SDK/server 3.18.0 | `1d4c385` | 0 | 1,649 | 0 | 3 |
| SQLite and PostgreSQL focused, each | `7d4f5c1` | 0 | 41 | 0 | 0 |
| Real recovery on SDK 3.18.0 with server 3.6.0 | `7d4f5c1` | 0 | 1 | 0 | 0 |
| SDK/server 3.6.0 recovery and HTTP fault tests | `1d4c385` | 0 | 6 | 0 | 0 |
| Real experiment race, version origin/status, lost termination response, PostgreSQL binding race | `1d4c385` | 0 | 4 probes | 0 | 0 |
| Mandatory fixture absent, expected nonzero | `7d4f5c1` | 1 | 0 | 1 | 0 |
| Offline Control and clean migration | `7d4f5c1` | 0 | N/A | 0 | N/A |
| Architecture, static checks and Compose overlay rendering | `1d4c385` | 0 | N/A | 0 | N/A |
| Documentation, manifest and diff whitespace | Delivery | 0 | N/A | 0 | N/A |

Each full lane skipped the complete live backend stack, the approved
Databricks fixture and the external Management/Prediction URL case. The
real MLflow recovery, actual broker/Redis ACK, migration and PR-B TCP
Serving regressions ran in both lanes. The exact JUnit files, command/exit
JSON and console logs are under `/workspace/pr-c-evidence/final`.
The sanitized PostgreSQL record includes the original task, attempt, run,
model version and manifest digest, one remote run and version, and a
successful cached prediction. Its measured elapsed interval includes the
fresh Control process, SQL/remote readback and Serving verification.

## Review readiness

`READY_FOR_REVIEW_WITH_ENVIRONMENT_QUALIFICATION_PENDING`.

The historical Kubernetes Governed Acceptance failure remains
unqualified. The complete release-image Compose fixture, hosted Actions
and enterprise TLS, credentials, and non-local artifact transport require
separate qualification. PR-D through PR-G remain separate work packages.

## Final review closure

Review base was `cde1b59d701134751a97f99470c37303133d88c1` on
`fix/mlflow-dependency-recovery`. Remote `master` was
`a96b6793d28cd9e1eafd844feed3c94210f0693d`. Implementation started with
`3deb5da131650b428321cdda4baf87926bbcf7a1`. The final source revision
`8401186e821426274d945d44f483e54ad7bf9bb4` narrows the diagnostic types
for structured HTTP status and the optional synchronization error code.

| Finding | Disposition | Verification |
| --- | --- | --- |
| 01 · Mutation dispatch | `tracking.py`, `transport.py` and `tracking_operations.py` preserve the durable pre-spawn intent and allow the same operation to be authorized again only after conclusive local non-dispatch and a current, matching, uncancelled and unexpired SQL claim. Timeout configuration is checked before dispatch. Preparation errors and a failed POSIX exec of the specified interpreter have typed proof. Once the helper could execute, its timeout, exit, HTTP rejection or missing result keeps the operation observation-only. | Actual POSIX missing-interpreter probe, synthetic interpreter launch failure followed by a single real run creation, invalid configuration for RUN and VERSION, stale/expired claims and actual committed-then-lost-response injections. |
| 02 · Dependency classification | `diagnostics.py` gives recognized structured HTTP status precedence over contradictory SDK codes. The explicit named-uniqueness SDK code can refine generic HTTP 400 or 409. Typed transport failures and SDK codes remain available without recognized HTTP evidence. HTTP 429 and 503 remain retryable for FINISH. Classification carries no proof of mutation non-commit. | Contradictory 503/429, HTTP 401/403, consistent and SDK-only errors, wrapped connection/timeout, and actual SDK requests to synthetic HTTP faults. |
| 03 · Committed synchronization and transport logs | `transport.py` restores `mlflow.operation.completed` at debug with phase, duration and available structured identity. `finalization.py` and `tracking_operations.py` report `PENDING`, `BLOCKED` and `DONE` after the corresponding SQL commit. Rejected completion logs the lost lease separately. Pending retries follow the existing persisted pacing. | Tests cover transport response/credential redaction, retry, exhaustion, permanent failure, verified completion, stale lease and invalid authoritative evidence. |
| 04 · Existing-serving outage | The mandatory tracking scenario reuses PR-B's synthetic MongoDB and TCP Gateway fixtures and deploys a real MLflow-backed model. It closes the isolated MLflow endpoint used by the fixture and verifies both authenticated Gateway responses are 200, with identical route revision, approved model provenance, Serving identity and PID. A cold uncached artifact fails closed. An independent deployment from a verified cache starts offline and returns 200. | Real disposable MLflow 3.18.0 and 3.6.0, actual Serving/Gateway subprocesses and SQL state. The mandatory test fails when the synthetic Identity fixture is missing. |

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

### Verification commands

Run from the repository checkout. Local verification used Python 3.12.14,
PostgreSQL 17, RabbitMQ 4.4, Redis 7 and MongoDB 7.
The full and focused lanes used isolated broker, Redis, MongoDB and MLflow
fixtures. The PostgreSQL lane used the existing disposable SQL fixture and
the SQLite lane used pytest-owned storage. For the real tests set the
disposable `ML_TEST_TRACKING_RECOVERY_URI`, `ML_TEST_SERVING_MONGO_URI`,
`ML_REQUIRE_TRACKING_RECOVERY=1` and `ML_REQUIRE_SERVING_RECOVERY=1`.
Raw logs, JUnit and command/exit metadata are under
`/workspace/pr-c-closure-evidence`.

```sh
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-sqlite --junitxml=/workspace/pr-c-closure-evidence/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-full-postgres --junitxml=/workspace/pr-c-closure-evidence/full-postgres.xml
python -m pytest tests/ml/test_mlflow_recovery.py tests/ml/test_runtime_logging.py tests/ml/test_local_serving_recovery.py tests/ml/integration/test_receiver.py tests/ml/dataset_builder/test_lineage_migration.py -q -p no:cacheprovider --basetemp=/tmp/pr-c-final-focus-postgres --junitxml=/workspace/pr-c-closure-evidence/focus-postgres.xml
# The compatible lower SDK version uses the isolated MLflow 3.6.0 server.
PYTHONPATH=/workspace/pr-c-evidence/client36 python -m pytest tests/ml/test_mlflow_recovery.py -q -k 'real_mlflow_durable or real_sdk_http_failures' -p no:cacheprovider --basetemp=/tmp/pr-c-closure-client36 --junitxml=/workspace/pr-c-closure-evidence/client36.xml
# Expected failure with mandatory tracking acceptance and missing Identity.
env -u ML_TEST_SERVING_MONGO_URI ML_REQUIRE_TRACKING_RECOVERY=1 python -m pytest tests/ml/test_mlflow_recovery.py -q -k real_mlflow_durable -p no:cacheprovider --basetemp=/tmp/pr-c-closure-missing-identity
PYTHONPATH=. python /workspace/pr-c-closure-evidence/verify_posix_exec.py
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
python -m ruff check src/infrastructure/mlflow src/infrastructure/persistence/tracking_operations.py tests/ml/serving_fixture.py tests/ml/tracking_fixture.py tests/ml/test_mlflow_recovery.py tests/ml/test_local_serving_recovery.py tests/ml/test_runtime_logging.py
python -m ruff format --check src/infrastructure/mlflow src/infrastructure/persistence/tracking_operations.py tests/ml/serving_fixture.py tests/ml/tracking_fixture.py tests/ml/test_mlflow_recovery.py tests/ml/test_local_serving_recovery.py tests/ml/test_runtime_logging.py
python -m mypy --follow-imports=skip src/domain/ml.py src/infrastructure/mlflow src/infrastructure/persistence/tracking_operations.py
ML_ACCEPTANCE_VAR_DIR="$compose_probe_dir/var" docker compose --env-file "$compose_probe_dir/.env.ml" -f compose.ml.yaml -f compose.ml.acceptance.yaml -p pr-c-closure-config config --quiet
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check cde1b59
```

| Verification | Source | Exit | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| SQLite full, SDK/server 3.18.0 | `8401186` | 0 | 1,672 | 0 | 3 |
| PostgreSQL full, SDK/server 3.18.0 | `8401186` | 0 | 1,672 | 0 | 3 |
| PostgreSQL focused, SDK/server 3.18.0 | `8401186` | 0 | 112 | 0 | 0 |
| SDK/server 3.6.0 recovery and real HTTP faults | `8401186` | 0 | 6 | 0 | 0 |
| Mandatory fixture without Identity, expected nonzero | `8401186` | 1 | 0 | 1 | 0 |
| Actual POSIX exec proof | `8401186` | 0 | 1 probe | 0 | 0 |
| Architecture, Ruff, formatting, Mypy, engineering gates and Compose render | `8401186` | 0 | N/A | 0 | N/A |
| Documentation, generated manifest and whitespace | Delivery | 0 | N/A | 0 | N/A |

Both complete database lanes also passed on `3deb5da` with the same counts.
The three conditional skips in each full lane were the complete Backend
Stack fixture, live Databricks, and the external Management/Prediction URL
fixture. The required MLflow and Gateway scenarios, PostgreSQL and SQLite
migration checks, and manual ACK regressions were executed.

### Qualification scope

The local checkout exercised actual PostgreSQL transactions, 0009 → 0010
migration and empty downgrade, SQLite persistence, broker/Redis
manual ACK, PR-B real Serving recovery, and the mandatory MLflow recovery
case. The tracked [sanitized PostgreSQL record](../evidence/mlflow-dependency-recovery/postgresql-closure-gateway.json)
includes the original run, model version, route revision, runtime identity,
authenticated response statuses and synchronization timing.

The complete release-image Backend Stack is **BLOCKED** locally.
The Docker daemon uses `vfs`, which deep-copies each container's layers.
Only about 0.8–1.4 GiB was available during testing. Even the existing
Control and Supervisor images plus PostgreSQL, MongoDB, MLflow, Gateway and
MinIO would require more than 4.8 GB for container copies alone. The existing
Compose acceptance overlay rendered successfully with disposable settings.
Its hosted workflow already requires the real tracking and Identity
fixtures. GitHub's PR API was forbidden in this workspace. Hosted Actions
results and complete release-image acceptance remain unverified.

Native Kubernetes and enterprise MLflow/Databricks remain **NOT RUN**.
The existing Kubernetes workflow and PR-B production files were unchanged.
The scope is `READY_FOR_REVIEW_WITH_ENVIRONMENT_QUALIFICATION_PENDING`.

### Scheduling after PR-D

PR-D separates the existing FINISH reconciler into its own Control lane. The
durable operation ledger, SQL ownership, verification and retry outcomes above
keep their original contract. See [PR-D](reconciliation-liveness.md) for the
independent-progress qualification.
