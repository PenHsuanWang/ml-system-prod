# Runtime observability after PR #26

The [final review closure](#final-review-closure) records the later recovery fixes
and the verification at their implementation commit. Earlier results retain
their original source and qualification scope.

The development base is master commit
`d9606c2f7bfb2662ff0e38ab008acfa6ad8edbaa`, which merged PR #26.
The existing `fix/runtime-observability-hardening` branch was fast-forwarded
from `504683d`. The implementation source is
`66949321a59c90414aba7a13b14c50e48a142af4`.
The delivery commit adds this report, the operator guide and evidence manifest.
Historical investigation started at PR #24 merge `f63a650`. PR #25 merge
`317866a` supplied ingestion, Raw Snapshot and Dataset Build diagnostics.
PR #26 delivered the existing shared formatter, Relay/Control outcomes,
HTTP completion, context isolation and runtime lifecycle events.
[Historical report](runtime-observability-report.md)

| Component and source | Confirmed gap at the merged baseline | Observational change and coverage |
| --- | --- | --- |
| MLflow tracker and bundle materializer | The application log could not identify which SDK operation failed or separate download from integrity verification | Time the existing calls. Classify typed failures and known SDK codes. Controlled SDK failures and a local MLflow lifecycle cover these boundaries. |
| TrainingSupervisor.finalize | The generic finalization failure event could also occur after the SQL terminal commit | Report tracking termination failure with `outcome=sql_terminal`. An injected termination failure is checked against real SQL and a CPU-trained bundle. |
| Training worker and delivery | Existing ACK success and catch-loop events did not show delivery receipt, drain, or which ACK prerequisite failed | Add receipt, drain, terminal eligibility and separate snapshot/transport failure phases. Existing real receiver tests cover commit-before-ACK and duplicate delivery. |
| TrainingReconciler and Control | A pending recovery warning omitted attempt/execution identity and elapsed time. Existing loop summaries did not identify which sequential phase was taking time | Add claim, observation, rejection and completion evidence. DEBUG marks phase boundaries, including entry into Training before its potentially blocking work. |
| Local Serving executor and Gateway | An existing instance file could coexist with an unconfirmed probe. Several distinct Gateway 503 checks shared one classification | Log the existing local observation and refine Gateway categories using the same checks. A probe timeout is evidence of unconfirmed readiness. Physical state still requires the existing ownership evidence. |
| Logging filter | A list in an optional structured field could raise during failure deduplication | Share the bounded scalar check between formatter and filter. The regression submits non-hashable and non-finite optional values. |
| Relay, Ingestion, Dataset Build, native executor lifecycle | Prior PRs already cover the main operation boundaries | The merged implementations and existing regression tests provide coverage. |

The user-provided assignment identifies this work as PR-A. This follow-up uses
the existing branch. PR #26 is merged, so a push updates the branch for review
and leaves the merged PR's diff as historical evidence. The review description
is prepared for the remaining diff. A duplicate PR is outside this assignment.

## Event inventory

Existing request ID, trace ID, role and environment are retained by the
formatter. Fields below apply when the call site has those identities.

| Event | Source | Level and actual trigger | Correlation and safe diagnostic fields |
| --- | --- | --- | --- |
| `mlflow.operation.failed`, `mlflow.operation.completed` | `mlflow/diagnostics.py` around tracker SDK and materializer operations | WARN on propagation, DEBUG on return | Phase, dependency, duration, known attempt/run ID, constant classified error code |
| `mlflow.model_version.reused` | `MLflowExperimentTracker.register` | DEBUG after immutable origin and digest match | Attempt and run ID |
| `training.tracking.finish_failed`, `training.tracking.finished` | `TrainingSupervisor._finalize` | WARN if tracker termination raises after SQL finish, INFO on return | Job, attempt, run, established SQL terminal outcome on failure |
| `training.finalize.failed` | `TrainingSupervisor.finalize` and `_finalize` | WARN for initial heartbeat or before the SQL result path returns | Job, attempt, phase and exception type |
| `training.delivery.received`, `training.delivery.draining` | `bootstrap/ml_worker.py` | INFO on accepted command envelope and existing drain branches | Job, attempt, outbox event and drain phase |
| `training.ack.eligible`, `training.ack.failed` | `acknowledge_terminal` | DEBUG after terminal check and WARN on snapshot/ACK exception | IDs, terminal state or failure phase. Existing `training.message.acked` remains post-callback. |
| `training.execution.launched`, monitor events | `TrainingSupervisor` | Existing levels at existing boundaries | Adds existing execution ID, omits handle details and owner token |
| `training.recovery.claimed`, `training.recovery.observed`, `training.recovery.claim_rejected` | `TrainingReconciler.tick`, `TrainingSupervisor.reconcile_once` | DEBUG after existing claim, observation or caught Conflict | Job, attempt, execution ID, observed result where available |
| `training.recovery.completed`, `training.recovery.pending` | `TrainingReconciler.tick` | INFO for a finished observation, WARN for retained claim after exception | IDs, elapsed duration and exception type on failure |
| `control.phase.started`, `control.phase.returned` | `bootstrap/ml_cli.py` | DEBUG on Training phase entry and observed Training/Deployment returns | Phase and elapsed durations on returns |
| `deployment.reconcile.failed` | `DeploymentController.reconcile` | Existing ERROR when reconciliation raises | Existing IDs plus observed state, phase and duration |
| `deployment.runtime.spec_present`, `deployment.runtime.readiness_pending`, `deployment.runtime.metadata_unreadable` | `LocalServingExecutor.prepare/ready` | DEBUG on existing spec or unconfirmed probe, WARN on metadata read failure | Existing deployment and generation, safe phase/classification and probe observation duration |
| `gateway.route.rejected`, `gateway.upstream.failed` | `bootstrap/ml_gateway.py` | Existing WARN on rejection or dependency failure | Request, endpoint, deployment, generation and evidence-based category |
| `training.supervisor.configured` | `Components.supervisor` | INFO on selected configuration before construction | Validated backend names and numeric limits, syntactically valid image digest when supplied |

## Source inventory

| File | Purpose |
| --- | --- |
| `bootstrap/ml_cli.py` | Control phase boundaries |
| `bootstrap/ml_gateway.py` | Distinct route, readiness, transport and response codes |
| `bootstrap/ml_wiring.py` | Allowlisted supervisor configuration |
| `bootstrap/ml_worker.py` | Delivery receipt/drain and scoped attempt/command IDs |
| `src/application/deployments/service.py` | Reconciliation failure context and elapsed time |
| `src/application/training/delivery.py` | ACK eligibility and failure stage |
| `src/application/training/reconciliation.py` | Fenced recovery breadcrumbs |
| `src/application/training/supervisor.py` | Exact execution identity and terminal SQL/tracker outcome separation |
| `src/infrastructure/deployment/local_serving.py` | Existing metadata/readiness observations |
| `src/infrastructure/mlflow/diagnostics.py` | Shared local timing and safe SDK classifications |
| `src/infrastructure/mlflow/tracking.py` | Observe the existing experiment, run, metric, upload, model and termination calls |
| `src/infrastructure/serving/materializer.py` | Observe download and integrity verification |
| `src/shared_models/runtime_logging.py` | Extra allowlisted scalar fields |
| `src/utils/logging.py` | Validate metadata before deduplication and JSON serialization |
| `tests/ml/test_runtime_logging.py` | Controlled dependency and real SQL/CPU-child diagnostic regressions |
| `docs/runtime-observability.md` | Operator event and diagnosis guide |
| This report and `docs/evidence/runtime-observability-pr-a` | Verification, commands, sanitized records and review description |
| `FILE-MANIFEST.json` | Generated repository integrity manifest |

Exception classifications use the typed SDK error code or transport class.
Unknown evidence maps to a constant category. Operation messages omit exception
strings, SDK request/response objects, raw metrics, URLs, artifact paths,
credentials, ownership tokens, payloads and tensors. The new tests include
synthetic signed-looking URLs, credential markers and invalid optional fields.
The report covers application diagnostics. Third-party server logs and operator
storage use their existing configuration.

The final diff was reviewed against master `d9606c2`. SQL, artifact verification,
registry lookup/collision branches, retry and fencing conditions, evaluation
policy, deadlines, private configuration, identity and tenant boundaries retain
their existing behavior. The existing SQL result, snapshot persistence and
manual ACK order is preserved. The artifact materializer performs all existing
checks in the same order. MLflow errors propagate unchanged and the failure
after SQL finish remains distinguishable. The additions use local observation
and process logging.

## Acceptance and verification

| Suite | Outcome | Exit |
| --- | --- | --- |
| focused | 196 passed, 0 failed, 0 skipped (17.29 s) | 0 |
| sqlite | 1,604 passed, 0 failed, 3 skipped (162.61 s) | 0 |
| postgres | 1,604 passed, 0 failed, 3 skipped (208.13 s) | 0 |
| Local MLflow, training subprocess and Serving smoke | PASS | 0 |
| 10 existing static gates plus scoped Ruff, documentation, manifest and diff checks | PASS | 0 |

| Criterion | Disposition | Evidence and limits |
| --- | --- | --- |
| AC-01 | PASS | Existing JSON formatter and telemetry regression, bounded optional fields and compatible identifiers |
| AC-02 | PASS locally | Real Taskiq receiver, CPU child, SQL finalization and ACK records. Local MLflow run adds the registration/termination operations. |
| AC-03 | PASS | Training failure, drain, execution observation and existing recovery cases |
| AC-04 | PASS at adapter scope | Controlled authentication, authorization, timeout, connection and unknown SDK failures and measured durations. Real local MLflow success. Enterprise MLflow qualification remains BLOCKED. |
| AC-05 | PASS | Actual SQL result remains terminal and original injected tracking termination exception propagates. Distinct success/failure markers. |
| AC-06 | PASS at source, adapter and ASGI scope | Existing local/native adapter tests, direct local probe fault and loaded Serving. Live native recovery remains NOT RUN. |
| AC-07 | PASS | Actual Gateway HTTP fixtures retain 503's contract with correlated phase and bounded output. |
| AC-08 | PASS | Control phase DEBUG events and caught-failure/idle/stall tests. The final review adds direct Pod recovery failure accounting coverage. Sequential execution coupling remains PR-D scope. |
| AC-09 | PASS | Concurrent ContextVar coverage plus final review tests for cross-job threaded recovery and Pod observation context |
| AC-10 | PASS at tested boundaries | Synthetic SDK secret and URL omission, plus original HTTP/payload checks |
| AC-11 | PASS | Unsupported optional metadata dropped before formatter and rate-limit key. Original propagated exception checks pass. |
| AC-12 | PASS | Full application regressions on SQLite/PostgreSQL including real broker receiver tests. Full enterprise deployment qualification remains pending. |
| AC-13 | PASS at application scope | Frequent operation returns and observations at DEBUG, existing bounded failure filter and idle tests |
| AC-14 | PASS | Dependency boundary, lint and type gates. No new deployment service or dependency. |
| AC-15 | PASS | Event inventory and updated operator guide with recovery boundaries |

The actual CLI commands and test counts are in
[verification evidence](../evidence/runtime-observability-pr-a/verification.json).
[Representative logs](../evidence/runtime-observability-pr-a/representative-events.jsonl)
contain only application JSON from local synthetic runs. The focused suite
exercises dependency failures with controlled SDK errors. The local MLflow
probe uses a real loopback server, a seeded synthetic dataset, the actual CPU
child, real registration and evaluation, approval and Serving ASGI inference
with fixture identity. Real RabbitMQ and Redis run in the complete test lanes.
The project suites exercise ingestion and building independently. A single
externally connected ingestion-to-prediction Stack deployment is NOT RUN,
as are native Kubernetes and enterprise Databricks/MLflow qualification.

PR-B owns recovery and stale physical serving metadata. PR-C owns MLflow
initialization, external auth/retry and durable finalization reliability. PR-D
owns reconciliation isolation and delivery liveness. PR-E owns runtime
configuration, PR-F experiment tracking, and PR-G canonical transformations.
These are distinct from diagnostics of existing paths.

`READY_FOR_REVIEW_WITH_EXTERNAL_QUALIFICATION_PENDING`
and `production_accepted=false`.
[Prepared review description](../evidence/runtime-observability-pr-a/review-description.md)


<a id="final-review-closure"></a>

## Final review closure

Branch `fix/runtime-observability-hardening` continues from reviewed head
`07e4d5170e7636cbfccf8dac45f8f5463f610b61`. Remote master was verified at
`d9606c2f7bfb2662ff0e38ab008acfa6ad8edbaa`. The implementation and tested source
is `de73afc9568071a86dfec064e3eb8f4fdfcd72cc`. The subsequent delivery commit
adds documentation, verification evidence and the regenerated manifest.

| Finding | Implementation | Test evidence |
| --- | --- | --- |
| 01 / P1, cross-job worker context | `bootstrap/ml_worker.py` binds the recovered job and attempt, clears the delivery request and trace, and replaces inherited optional diagnostic fields using `src/shared_models/runtime_logging.py`. The monitor supplies the execution ID, and the catch path uses the parsed handle when available. Each scope restores its prior context. | `test_worker_recovers_another_job_without_inheriting_delivery_context` exercises the registered worker callback and actual `asyncio.to_thread()` with controlled process observation. Formatted logs for B omit A's request, command, trace and span. The ACK loop sees A's complete context after both normal return and exception. |
| 02 / P2, Pod correlation | `src/application/training/reconciliation.py` binds the recovered job, attempt and execution around the existing supervisor call and catch branches. Nested diagnostics inherit the scoped fields. | `test_control_health_counts_observed_failures_without_claiming_completion` exercises actual `reconcile_once()` with running, unknown, stopped, rejected and failed observations. Observation, stop and exception records carry the recovered IDs without a fabricated request or command. |
| 03 / P2, Control accounting | The same reconciler returns whether it caught an unexpected recovery exception. `bootstrap/ml_cli.py` uses that result in the existing cycle failure count. Expected fenced-claim rejection retains its own event. | The Control summary reports one failed iteration for the injected caught error and zero for ordinary pending or expected claim rejection. The Deployment callback still runs and the row count still reflects scanned rows. |

The fix uses existing claim and handle metadata. Source review confirms the
same SQL calls, retry and recovery sequence, ownership decisions, sleeps and
manual ACK path. No separate reconciliation task or topology change is needed.

| Execution | Passed | Failed | Skipped | Exit |
| --- | ---: | ---: | ---: | ---: |
| Reviewed source reproduction | 7 | 5 | 0 | 1 |
| Focused | 93 | 0 | 0 | 0 |
| Sqlite | 1,611 | 0 | 3 | 0 |
| Postgresql | 1,611 | 0 | 3 | 0 |
| Architecture, scoped lint/type/format, documentation and manifest | PASS | 0 | — | 0 |

The pre-fix reproduction ran the new cases against reviewed implementation
`07e4d51` with a test-only diff. It reproduced five expected failures. The same
cases pass on the fixed source. The verification record includes exact commands,
exit statuses and skip reasons. Only synthetic fixture data and isolated
loopback test dependencies were used.
[Final review verification](../evidence/runtime-observability-pr-a-final.json)

| Updated criteria | Disposition and scope |
| --- | --- |
| AC-01, AC-09, AC-10 | PASS. Formatted recovery records carry the applicable IDs across the thread boundary and remain free of unrelated delivery fields or the synthetic exception message. |
| AC-03, AC-08 | PASS. Pod observation and stop outcomes retain correlation. Control counts unexpected caught Pod failures and preserves existing pending and Deployment semantics. |
| AC-12, AC-14, AC-15 | PASS at application and documentation scope. SQLite/PostgreSQL and real broker receiver regressions, dependency boundary checks and the updated guide cover the affected paths. |

Other criteria retain the earlier scope and limitations. Hosted CI is
unverified. Complete deployed Compose, Kubernetes and enterprise qualification
were not run for this closure. Real SDK wrapping and enterprise MLflow
qualification remain PR-C scope. `production_accepted=false`.
