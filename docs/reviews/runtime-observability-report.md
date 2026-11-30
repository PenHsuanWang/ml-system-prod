# Runtime observability hardening — implementation and verification report

Date: 2026-11-30 (Asia/Taipei). Baseline and tests identify UTC timestamps where recorded.

The latest [PR #26 closure](#pr26-closure) records the current reviewed fixes and
healthy PostgreSQL rerun. Earlier sections/evidence retain their original source
identity and historical limitations.

## A. Executive summary and provenance

Structured application logging now reuses the Management formatter/owned handlers
across ML entrypoints, adds actual Relay/Control outcomes, HTTP completion and
Training/Ingestion/Dataset/Serving phases, and preserves the existing SQL,
publication, fencing, authorization, quality and ACK contracts. No new collector,
dependency, service, schema, migration, model algorithm or public API is introduced.

Initial inspection started at master `317866a77c0f2605607570a359847274f750b9c1`
(PR #25 included). A later fast-forward incorporated master
`0e05d053e69f06ed69cb53d7727ca294d2923b83`, which changes only CI triggers.
Feature: `fix/runtime-observability-hardening`. The old user checkouts, ignored
configuration and unrelated branches remain untouched. No applicable AGENTS.md
was found. The staging-evidence changes already merged into master were inspected;
the old remote feature branch was absent. No unrelated cherry-pick was performed.

**Implementation/test source:** `703ad5887a4dc3d2dae9c7fa89a742472f517e06`.
The subsequent evidence commit changes only this report, evidence and the generated
manifest. Final branch identity is available in Git; no self-referential commit
hash is fabricated inside its own documentation.

Development used a separate tmpfs worktree because the persistent filesystem was
almost full. The normal sandbox and the execution host expose different tmpfs
views; the original edits were recovered in the host view without reconstructing
or discarding them. Source changes were committed and pushed to preserve work.

Local process/application verification is distinct from target deployment
qualification. Compose creation is blocked by filesystem exhaustion, Minikube is
not installed, and no corporate Databricks/MLflow or enterprise Kubernetes is used.
Production acceptance remains false.

## B. Findings resolution matrix

| Finding / initial classification | Confirmed root cause and source | Correction | Evidence / disposition |
| --- | --- | --- | --- |
| Shared initialization — CONFIRMED | `bootstrap/ml_telemetry.py` had a second handler path, fixed INFO and one-time configuration; Management already had an owned JSON handler | Reuse `configure_logging`; reconfigure owned handlers without duplicates; preserve public Services imports; move common implementation to Utils for dependency direction | Formatter/configuration tests; static boundaries; RESOLVED |
| Direct entrypoint isolation — CONFIRMED | Under `python -m`, `__name__` becomes `__main__`, outside the configured `src`/`bootstrap` roots | Canonical module logger names for CLI/runner/workers; safe process exit diagnostics, unchanged nonzero exit status | Real subprocess negative tests and Training runner records; RESOLVED |
| Relay — CONFIRMED | `src/application/training/outbox.py` lacked operation events; broker publication and SQL finalization were not independently visible | Per-boundary lease/publish/finalize/retry events, original request/job/attempt/command correlation; existing order and exception paths retained | Formatted unit failure/success/order cases; real process broker-refusal smoke; live successful broker publication BLOCKED |
| Control — CONFIRMED | Reconciliation had sparse warnings and no committed transition/activation evidence | Post-operation transition/readiness/route events; failed observation, stop-request vs confirmed-stop, local recovery launch and native creation events | Real SQL/Controller regression; empty process/idle/SIGTERM smoke; native runtime/recovery qualification BLOCKED |
| Gateway — CONFIRMED | Trace middleware had no HTTP completion record | Method, safe route template, request ID, observed status and monotonic duration; safe upstream/identity category and phase | Actual ASGI HTTP success/errors/proxy regression; RESOLVED at application level |
| Training — CONFIRMED | Taskiq framework logs and progress files did not expose lifecycle boundaries; compute entrypoint did not initialize logging | Admission/claim/launch vs observed RUNNING, load/fit/checkpoint, tracker/register/evaluate/finalize, stop result and post-callback ACK events | Real CPU subprocess, SQL, bundle/evaluation/ASGI prediction regressions; broker receiver qualification remains separate |
| Ingestion — PARTIALLY_CONFIRMED | PR #25 already supplied safe phase/overflow diagnostics | Preserve them; add structured claim/source/fetch/validation/snapshot events and bounded loop evidence; retain one-shot operator error JSON | Existing process/API/recovery/security tests; RESOLVED at available layers |
| Dataset Build — PARTIALLY_CONFIRMED | Existing completed/interrupted messages and reliable WP6 execution were present | Add claim/input/transform/publication fields and polling summary; failed build explicitly emits interrupted, not completed | Actual SQL builder/lease/atomic publication tests and negative log assertion; RESOLVED at application/repository level |
| Serving / migration — CONFIRMED | Telemetry/framework initialization existed; application load/readiness/migration outcomes were sparse | Verified-bundle, ready, startup-failure and shutdown events; migration return/failure boundaries | Real migration process; loaded runtime/contract tests; target Serving Pod qualification BLOCKED |

A development-only Control warning indentation regression was caught and fixed
before final verification. A new test checks both successful reconciliation and
Unavailable handling. Early CLI stderr regressions were fixed without weakening
single-object operator assertions. Safe stderr formatting in the actual child was
then verified, rather than relying on imported-module unit tests alone.

## C. Runtime coverage matrix

IMPLEMENTED refers to source wiring. Evidence names explicitly distinguish real
processes from controlled adapters/identities and in-process ASGI. No row implies
that a complete multi-container deployment was qualified.

| Role | Startup | Lifecycle | Failure | Correlation | Idle health | Shutdown | Evidence and remaining scope |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Management | Existing template + ML event | HTTP/admission | Existing safe API errors | HTTP/job | N/A | Lifespan | Actual ASGI + SQL; live Identity-backed process NOT_RUN |
| Gateway | Lifespan | HTTP completion | Upstream/route phases | Request + trace | N/A | Lifespan | Actual ASGI HTTP with controlled upstream/Identity; live Gateway sockets NOT_RUN |
| Relay | Process context | Separate broker/SQL outcomes | Lease, broker, finalization, retry | Original request/job/attempt/command | Bounded helper | Graceful context | Real connection-refusal process + formatted unit publication; healthy live broker BLOCKED |
| Control | Process context | State/activation/observation | Reconcile/fence | Deployment/binding/generation/revision | Actual SQL loop | Actual SIGTERM | Real PostgreSQL idle CLI and SQL regression; target recovery/retirement runtime BLOCKED |
| Taskiq Supervisor | Worker hook | Claim/registration/evaluation/finalization/ACK | Original reconciliation paths | Original carrier/job/attempt | N/A: broker wait | Worker hook | Real compute/SQL tests + unit ACK callback ordering; broker receiver tests skipped |
| Training compute | Canonical entrypoint | Load/fit/checkpoint | Safe nonzero process exit | Producer job/attempt | N/A | Existing exit receipt | Real CPU subprocess; request/trace carrier not added to immutable spec |
| Ingestion Worker | Loop + canonical CLI config | Claim through published snapshot | Existing classifications + phase | Job/request/attempt/source/snapshot | Bounded helper | Existing signal/finally | Real fixture worker process/API/SQL tests; live Warehouse NOT_RUN |
| Dataset Build Worker | Loop; bootstrap error event | Input/transform/atomic publication | Original fail/retry code | Job; receipt/content metadata | Bounded helper | Existing signal/finally | Real SQL/storage builder tests; standalone Identity-backed target process NOT_RUN |
| Local/Native Serving | Lifespan | Bundle verification and runtime ready | Initialization failure | Deployment/generation; Pod UID when available | N/A | Executor close | Loaded real MLP/EBM runtime via ASGI; native Pod execution NOT_RUN |
| Migration | Process context | Alembic returned | Safe process failure | Role/revision when supplied | N/A | Context exit | Actual PostgreSQL migration process to head |

Started is a lifecycle-entry marker, not a readiness assertion. Dataset worker
loop startup follows its dependencies. Completed is emitted only on normal
return; SIGTERM has stopped without completed. Stopped is not guaranteed after
SIGKILL or node loss. No periodic timer asserts that a stalled loop is healthy.

## D. Source code impact

The following inventory is generated from the feature diff. No file is deleted.
Domain, Plugins and historical migrations are unchanged. Typed contracts, model
numbers, immutable artifacts, SQL tables, leases, retry budgets, approval decisions
and ACK ordering remain unchanged. Compose/ConfigMap changes add two non-secret
log settings only; there is no topology or credential change.

| File | Change | Purpose | Impact |
| --- | --- | --- | --- |
| `FILE-MANIFEST.json` | MODIFIED | Generated tracked-file integrity | Metadata only |
| `README.md` | MODIFIED | Operator contract and evidence | Documentation only |
| `bootstrap/dataset_build_worker.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ingestion_cli.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_api.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_cli.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_gateway.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_serving.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_telemetry.py` | MODIFIED | Common initialization/trace fields/safe HTTP completion; preserve imports | Diagnostic output only |
| `bootstrap/ml_training_runner.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/ml_worker.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `bootstrap/runtime_logging.py` | NEW | Reuse common formatter/handlers; scoped context or bounded loop diagnostics | Diagnostics only |
| `compose.ml.dataset-build.yaml` | MODIFIED | Expose non-secret severity/summary defaults | Logging configuration only |
| `compose.ml.external-mlflow.yaml` | MODIFIED | Expose non-secret severity/summary defaults | Logging configuration only |
| `compose.ml.ingestion.yaml` | MODIFIED | Expose non-secret severity/summary defaults | Logging configuration only |
| `compose.ml.yaml` | MODIFIED | Expose non-secret severity/summary defaults | Logging configuration only |
| `deploy/k8s/base/configmap.yaml` | MODIFIED | Expose non-secret severity/summary defaults | Logging configuration only |
| `docs/ml-runbook.md` | MODIFIED | Operator contract and evidence | Documentation only |
| `docs/reviews/runtime-observability-report.md` | NEW | Operator contract and evidence | Documentation only |
| `docs/runtime-observability.md` | NEW | Operator contract and evidence | Documentation only |
| `src/application/datasets/build_jobs.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/datasets/builder.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/deployments/service.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/ingestion/supervisor.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/training/delivery.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/training/outbox.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/training/service.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/application/training/supervisor.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/infrastructure/deployment/kubernetes_serving.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/infrastructure/deployment/local_serving.py` | MODIFIED | Instrument existing operation and failure/exit boundaries | Diagnostic output; business calls/order retained |
| `src/infrastructure/execution/local_process.py` | MODIFIED | Pass only non-secret severity/source identity to existing compute child | Diagnostic environment allowlist only |
| `src/infrastructure/execution/pod_process.py` | MODIFIED | Pass only non-secret severity/source identity to existing compute child | Diagnostic environment allowlist only |
| `src/infrastructure/ml_tracing.py` | MODIFIED | Common initialization/trace fields/safe HTTP completion; preserve imports | Diagnostic output only |
| `src/services/observability.py` | MODIFIED | Common initialization/trace fields/safe HTTP completion; preserve imports | Diagnostic output only |
| `src/shared_models/runtime_logging.py` | NEW | Reuse common formatter/handlers; scoped context or bounded loop diagnostics | Diagnostics only |
| `src/utils/logging.py` | NEW | Reuse common formatter/handlers; scoped context or bounded loop diagnostics | Diagnostics only |
| `tests/ml/dataset_builder/test_build_jobs.py` | MODIFIED | Focused diagnostic/security/ordering regression; preserve earlier assertions | Tests only |
| `tests/ml/ingestion/test_databricks_recovery.py` | MODIFIED | Focused diagnostic/security/ordering regression; preserve earlier assertions | Tests only |
| `tests/ml/test_runtime_logging.py` | NEW | Focused diagnostic/security/ordering regression; preserve earlier assertions | Tests only |
| `docs/evidence/runtime-observability-20261130/*` | NEW | Sanitized verification and representative records | Evidence only |

## E. Representative actual structured records

[Representative records](../evidence/runtime-observability-20261130/representative-events.jsonl)
retain actual formatter output in an evidence envelope identifying source commit
and evidence level. Their companion summary lists test context and limitations.
No illustrative record is presented as a live broker or Kubernetes result.

| Requested example | Available evidence |
| --- | --- |
| Relay successful publish and separate SQL finalization | Controlled publisher/repository unit records, not a live RabbitMQ claim |
| Relay publication failure/retry | Controlled negative records; separate actual CLI broker-connection refusal |
| Control transition/activation | Controlled Controller records and existing real SQL regression |
| Control recovery | Creation/recovery instrumentation inspected; no actual recovery log sample collected — NOT_RUN |
| Gateway HTTP | Actual ASGI HTTP formatted records; validated request ID, safe route, actual status/duration |
| Training | Actual compute child load/fit events plus actual SQL registration/evaluation/finalization records |
| Ingestion | Actual SQL/adapter fixture execution and worker process regressions |
| Idle summary | Actual empty PostgreSQL Control loop and SIGTERM; fake-clock unit test separately proves stalled loops do not emit progress |

Missing actual Control recovery and live broker success samples remain deployment
qualification gaps. The log guide explains why no stronger recovery, physical
stop or acknowledgement assertion is made.

## F. Regression and execution evidence

The durable [verification summary](../evidence/runtime-observability-20261130/verification.json)
records the tested source, counts, exit status, commands, environment and explicit
skips/blockers. [Commands](../evidence/runtime-observability-20261130/commands.json)
retain argv and scoped environment descriptions without database credentials.

Final results at the implementation source above:

| Validation | Result | Exit | Evidence level |
| --- | --- | --- | --- |
| Full SQLite ML + boundary + generic observability | 1582 passed, 0 failed, 5 skipped; 115.62 s | 0 | Application/repository/process regression |
| Full PostgreSQL final attempt | 1415 passed, 0 assertion failures, 3 skipped, **169 setup/teardown errors**; 105.93 s | 1 | **BLOCKED** after isolated server WAL storage filled; not a pass |
| Earlier PostgreSQL full lane, immutable source `1ee638ce40d90b661ebcc2d354d2347e42eb4a30` | 1579 passed, 0 failed, 5 skipped; 143.55 s | 0 | Historical engineering evidence, not final-head acceptance |
| Final logging/HTTP/tracing focus | 41 passed, 0 failed, 0 skipped | 0 | Formatter + HTTP + process negative tests; final source adds the environment/revision assertion |
| SQLite log capture probe | 49 passed, 0 failed, 0 skipped; 27.70 s | 0 | Real CPU child + SQL + ASGI and controlled negative cases; 43 representative records retained |
| PostgreSQL log capture probe after server loss | 18 passed, 31 fixture errors | 1 | BLOCKED; not substituted for a successful runtime probe |
| Final scoped static gates | All executed gates passed | 0 | Source/static; commands and checked-file counts retained |
| Migration / Control once / idle+SIGTERM / controlled Relay refusal | Expected outcomes observed | 0 / 0 / 0 / 1 respectively | Real CLI processes and disposable PostgreSQL; refusal is deliberately nonzero |

The complete suite is:

```sh
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q   -p no:cacheprovider --basetemp=ISOLATED_TMP --junitxml=RESULT.xml
```

The selected PostgreSQL source is a dedicated database in the previously stopped,
zero-bind-mount, tmpfs-only `wp3-discovery-pg-20261127` PostgreSQL 17 container.
Fixtures create/drop unique per-test schemas. It was started for this task and
was left stopped after the isolated server exhausted its WAL tmpfs. A subsequent
restart was blocked by the host filesystem; proposed test-only WAL limits could
not be applied, and no server configuration change actually executed. No user database, volume, credential or
active endpoint is used. Tests use synthetic actors/data and original policies.

To accommodate the full filesystem, test processes use this **infrastructure-only**
mount namespace, not an altered compute algorithm, execution allowlist or runtime:

```sh
bwrap --ro-bind / / --dev-bind /dev /dev --proc /proc   --bind /dev/shm /dev/shm --bind /dev/shm/obs-tmp /tmp --   /workspace/ml-system-prod/.venv/bin/python -m pytest ...
```

The PostgreSQL lane uses its own tmp mount and the existing
`ML_TEST_DATABASE_URL` fixture convention. No business state is patched to obtain
success. Logs from real compute subprocesses remain in their existing execution
files. This is host/process engineering evidence, not production-image or full
Compose qualification.

Five expected skips in the completed full lanes: external EBM backend Stack, approved live
Databricks, live full Backend Stack, and two real RabbitMQ/Redis receiver cases.
The final interrupted PostgreSQL lane reached only three skips before fixture errors prevented the other cases from executing. Neither lane's count is added to the other; these are overlapping test scopes.

Executed static gates use the existing CI commands: `check_boundaries.py`, Pyflakes
across bootstrap/src/tests/ml, the CI 44-file core Mypy invocation,
`check_ingestion.py`, `check_deployment.py`, `check_serving_runtime.py`,
`check_k8s_acceptance.py`, `check_training_runtime.py`, `check_ebm_typing.py`,
`check_init.py`, documentation, manifest and `git diff --check`. New logging modules
also receive Ruff lint/format and explicit Mypy checks. Legacy files outside the
CI lint scopes are not claimed to be globally Ruff-clean; unrelated existing
formatting is retained. No quality rule is relaxed.

Historical development results are retained as history, not final acceptance:
initial unmodified focused baseline 37 passed; early instrumentation full run
1566 passed/4 failed/5 skipped; a later run 1557 passed/22 failed/5 skipped included
8 operator stderr regressions and 14 child/fit consequences of disk exhaustion.
The operator output was corrected; the environment failures were reproduced by a
PyTorch temporary-directory ENOSPC trace and rerun in the isolated tmp mount.
An intermediate pair at `1ee638c` passed 1579 with 5 skips per database. A subsequent development worktree pair passed 1581 with 5 skips; it is not attributed to a frozen final revision. New actual-entrypoint
negative tests initially failed (2 failed/26 passed), exposed the `__main__`
handler defect and then passed (28). All are superseded by pinned final results.
Development worktree results are not falsely assigned an exact implementation
commit where no such commit existed yet.

Docker attempts: RabbitMQ cached-image creation failed while copying its VFS init
layer; a second tiny cached-image Compose attempt also failed before container
creation. Both are BLOCKED by ENOSPC, not application test failures. No existing
image/container/volume was pruned. The isolated Compose project has no created
container. Minikube profile inspection returned command-not-found (exit 127).
Kubernetes dynamic acceptance is NOT_RUN/BLOCKED; static gates are separate.

The final PostgreSQL failure is infrastructure exhaustion: psycopg reports
`DiskFull` writing `pg_wal/xlogtemp`, followed by recovery/connection fixture errors.
It is not classified as a successful database regression. A dedicated local retry
requires a fresh adequately sized PostgreSQL target; do not reuse corrupted
publication state or patch application algorithms. The log probe attempted against
the unavailable server separately returned 18 passed/31 fixture errors. Its
successful local SQLite retry is recorded independently.

GitHub API access returned Forbidden. A Git HTTPS push succeeded. Master now
triggers CI on PRs rather than pushes, so a pushed branch is not remote CI proof.
Draft creation and hosted CI must be confirmed separately; no successful PR/API
operation is fabricated.

## G. Acceptance criteria

| ID | Status | Evidence / exact qualification limit |
| --- | --- | --- |
| AC-01 | PASSED | Common owned handlers; canonical entrypoint names; actual child formatting and level/reconfiguration tests |
| AC-02 | BLOCKED | Operation/order/failure unit checks and real refusal process pass; healthy real-broker publication/SQL finalization runtime still unavailable |
| AC-03 | BLOCKED | Transition/activation/stop semantics, native API adapter and idle CLI checks pass; target recovery/retirement scenario not executed |
| AC-04 | PASSED | Actual HTTP requests and safe category/phase/request ID/duration assertions; existing Gateway error and proxy regression |
| AC-05 | PASSED | Real CPU child fit, SQL registration/evaluation/finalization; separate ACK-callback unit contract; broker-specific qualification stays AC-02/12 |
| AC-06 | PASSED | Existing real worker-process/API/SQL fixture acquisition, validation/publication/recovery tests |
| AC-07 | PASSED | Actual immutable Dataset publisher/lease/lineage tests and loaded MLP/EBM Serving runtime checks; no live Pod claim |
| AC-08 | PASSED | Original carrier binding, request/job/attempt join and concurrent ContextVar reset tests; child joins by existing producer IDs |
| AC-09 | PASSED | Bounded fake-clock helper plus actual SQL Control loop summaries; no claim of live healthy Relay qualification |
| AC-10 | PASSED | Per-boundary failures, failed-publication exclusion, real refused connection and safe process exit tests |
| AC-11 | PASSED | Synthetic password/token/path/raw-array exclusion in formatter/HTTP/actual subprocess output; arbitrary application message text still requires review |
| AC-12 | BLOCKED | Local process evidence passes; Compose creation ENOSPC and Minikube unavailable; no supported-release/container/Kubernetes qualification claim |
| AC-13 | BLOCKED | Final SQLite and earlier PostgreSQL pass; final PostgreSQL full rerun requires a healthy disposable server after WAL/host exhaustion. Source/order and available fencing/authorization regressions remain verified |
| AC-14 | PASSED | Executed test/gate records and available process smoke evidence retained; unavailable scopes explicitly BLOCKED |
| AC-15 | PASSED | Logging guide, configuration, event semantics, operator troubleshooting, report and manifest |
| AC-16 | PASSED | No dependencies, services, domain/plugin/algorithm/schema/migration changes; protected contracts preserved |

PASSED above describes the stated implementation/application test scope. The
BLOCKED criteria prohibit a full runtime-qualification claim or production rollout.

## H. Remaining limitations and external dependencies

- Final PostgreSQL regression must be repeated on a healthy, adequately sized disposable server. Final-head fixture errors are recorded rather than suppressed.
- Full Compose, real RabbitMQ/Redis delivery/ACK and native Serving recovery need
  an adequately provisioned disposable Docker host and the existing backend
  acceptance command. This task did not install another execution framework.
- Kubernetes/enterprise roles require their approved namespace, pinned image,
  shared storage, Identity, Databricks, MLflow and least-privilege configuration.
  Minikube is missing locally. No claim of corporate infrastructure qualification.
- Central log shipping, retention, collector availability, sampling, dashboard and
  alert policy are unchanged deployment responsibilities. Local subprocess files
  are not automatically shipped to container stdout. Optional OTLP is not required.
- Application formatter excludes exception text; existing framework/third-party
  logs retain their existing configuration/format. This is not a general secret
  scrubber for arbitrary text logged by unrelated libraries or future callers.
- Rate suppression loses repeated identical records, retains first and bounded
  recurrences, and does not replace audit/counters. Shutdown cannot survive SIGKILL.
- Hosted CI and Draft PR creation require working GitHub API access. A 403 alone
  does not establish that the account lacks repository write permission; Git push
  works and the managed network policy does not list api.github.com.

## I. Release decision

```text
implementation_complete: true
local_runtime_qualified: false
kubernetes_runtime_qualified: false
enterprise_observability_qualified: false
production_accepted: false
```

Implementation is prepared for independent code review, with the explicit target
runtime blockers above. It is not a production or full-stack acceptance decision.
No merge or production deployment is authorized or performed.


Delivery closure: Git HTTPS push to `fix/runtime-observability-hardening` succeeded.
The explicit `gh pr create --draft --base master --head
fix/runtime-observability-hardening` operation with the prepared title/body failed
(exit 1): `Post "https://api.github.com/graphql": Forbidden`. No Draft PR URL or
hosted CI result can be confirmed. The [branch comparison](https://github.com/PenHsuanWang/ml-system-prod/compare/master...fix/runtime-observability-hardening)
is available for review/manual Draft creation. Master was not modified; no PR was
merged. No additional API retries or production actions were attempted.

<a id="pr26-closure"></a>

## PR #26 review closure — 2026-11-30

This section supersedes affected current-contract/acceptance statements above;
original execution results and evidence remain historical. PR #26 is identified by
the review request; the earlier failed Draft creation record does not describe
its current GitHub state.

Reviewed head: `10cb7c9bc375ac7a78bd93abdd8cf0192e4a4141`.
Implementation and test source: `311aa930af91fb13070e55423a5fab362938655c`.
Existing feature branch remains `fix/runtime-observability-hardening`. No new
branch/PR, production change, dependency, migration or architecture was introduced.
Only three production files change in this closure; SQL Outbox persistence is
unchanged. Subsequent commits contain documentation/evidence/manifest only.

### Confirmed findings and minimum corrections

| Item | Confirmed behavior | Correction / verification | Disposition |
| --- | --- | --- | --- |
| Fix 1: retry truthfulness | `SQLOutboxRepository.retry()` can write PENDING, write DEAD at try 20, or return without a write for a replaced lease | `relay.retry.completed` now says only that handling returned. No new query, return contract, transaction or retry change. Actual SQL tests verify all three outcomes; stale state remains identical and lease tokens remain absent from output | RESOLVED |
| Fix 2: Control accounting | Caught Training/Serving reconciliation exceptions and Conflicts left summary failures at zero | Record whether each completed iteration caught any such failure; pass that Boolean into the existing summary. Failures count failed **iterations**, not individual exceptions; processed remains scanned Deployment rows, not successful operations. Pending returns/rejections never imply activation. Idle and existing stalled-clock tests remain valid | RESOLVED |
| Fix 3: initial Gateway routes | Lookup and no-active checks preceded the diagnostic boundary | Narrow logging/re-raise around the existing lookup plus a separate inactive event; endpoint/request ID, phase and constant codes distinguish outcomes. Existing authentication, single lookup/order, exception identities, 404/503 semantics and no-upstream-on-failure behavior remain | RESOLVED |
| Verification 4: child files | Compute output goes to runner.log locally, but inherits guardian.log in Pod-aware Training; local Serving goes to serving.log | Guide now documents each path, approved operator retrieval, ownership-secret caution and native Serving console distinction. Local regression produced 22 runner files/65 JSON records and 3 guardian files/3 JSON records; Serving descriptor/path is source-verified (fixture files are empty). Live kubectl retrieval is not claimed | VERIFIED at stated source/process levels |
| Verification 5: sensitive data | Formatter field allowlisting does not sanitize arbitrary messages | Reviewed 102 new/changed log calls against master 0e05d05 and all 43 prior committed samples. Messages are constant or contain approved IDs/codes/digests/limits/counts/durations; no raw records, credential values or ownership tokens are introduced. Added SQL/cause/token assertions only within confirmed-gap tests; no redaction framework | VERIFIED within application-owned logging scope |

`gateway.route.lookup.failed` uses `ROUTE_LOOKUP_FAILED`; no assignment uses
`gateway.route.inactive` / `NO_ACTIVE_DEPLOYMENT`. Both have `phase=route_lookup`.
Historical `relay.retry.scheduled` samples belong to their recorded older source;
they were not rewritten to conceal the old semantics.

### Reproduction, regression and environment evidence

[Closure verification](../evidence/runtime-observability-pr26-20261130/verification.json),
[exact command scopes](../evidence/runtime-observability-pr26-20261130/commands.json),
[formatted records](../evidence/runtime-observability-pr26-20261130/representative-events.jsonl)
and the [call-site inventory](../evidence/runtime-observability-pr26-20261130/logger-callsite-audit.json)
retain evidence without private connection values. Test counts overlap and must
not be added together.

| Execution | Outcome | Exit |
| --- | --- | --- |
| Test-first reproduction on reviewed code | 23 passed, **9 failed** (three retry outcomes, three caught-failure summaries, three initial-route diagnostics) | 1, expected reproduction |
| Focused SQLite: runtime logging, Training contracts, Gateway docs/contracts, tracing and generic observability | **80 passed**, zero failed/skipped; 2.41 s | 0 |
| Equivalent focused PostgreSQL | **80 passed**, zero failed/skipped; 4.52 s | 0 |
| Complete SQLite ML + boundaries + generic observability | **1,595 passed, 3 skipped**, zero failed/errors; 134.87 s | 0 |
| Complete PostgreSQL ML + boundaries + generic observability | **1,595 passed, 3 skipped**, zero failed/errors; 158.70 s | 0 |
| Focused formatted-record capture | **32 passed**, zero failed/skipped | 0 |
| Real Relay + RabbitMQ + PostgreSQL | Broker publication and separate SQL finalization observed; Outbox PUBLISHED and job QUEUED, not falsely SUCCEEDED | 0 |
| Controlled real publisher channel fault | Closed the isolated publisher channel; publish failed with ChannelInvalidStateError, retry handling returned and actual SQL row is PENDING with tries=1; no successful publication | 0 |
| Real healthy idle Relay + SIGTERM | Two bounded progress summaries, then stopped; exit 0 | 0 |
| Existing boundaries/Pyflakes/core Mypy and seven scoped CI gates; focused Ruff lint/format | All 12 commands passed | 0 |

The full commands remain `python -m pytest tests/ml tests/test_boundaries.py
tests/test_observability.py -q`, with isolated basetemp/JUnit output and the
existing ML_TEST_DATABASE_URL / ML_TEST_AMQP_URL / ML_TEST_REDIS_URL fixture
conventions. Both full lanes executed the two **real** Taskiq/RabbitMQ/Redis
receiver cases, including terminal-write rejection before ACK and duplicate
delivery without another fit. Remaining skips require approved live Databricks
or the complete external Backend Stack (including the opt-in raw-EBM Stack case).
They are not passed qualification. No mocks are labelled as live runtime evidence.

At the user's cleanup request, only Docker **build cache** was cleared (reported
6.892 GB; 8.9 GiB free afterward). No existing Docker image, container, volume,
repository, private setup or user data was pruned. The clean feature checkout was
moved by copy/repair to persistent `/workspace/ml-observability`, preserving the
original copy and all other worktrees. New labelled, loopback-only test containers
provide PostgreSQL 17.12, RabbitMQ and Redis. PostgreSQL uses 2 GiB tmpfs,
max_wal_size=128 MB, min_wal_size=32 MB and checkpoint_timeout=30 s; these are
isolated test infrastructure settings, not deployment changes. No filesystem
mount workaround or production-code modification was needed for the final runs.
The old interrupted 512 MiB PostgreSQL run remains historical; this healthy full
rerun resolves its application-regression evidence gap.

The live Relay probe proves publication/finalization and isolated channel-fault
handling, not a complete HTTP-to-model workflow or production network partition.
The application runs from the checkout; no rebuilt production image or full
Compose/Kubernetes deployment qualification is claimed. Child retrieval commands
are operator procedures, not new public APIs or permission grants.

### Updated AC-01–AC-16 assessment

These are implementation/local engineering results. Target qualification stays
separate; historical blocked results above were not retroactively changed.

| ID | Current status | Closure evidence / remaining limit |
| --- | --- | --- |
| AC-01 | PASSED | Existing role configuration and actual process-format tests retained |
| AC-02 | PASSED locally | Real publisher/SQL outcome, idle/SIGTERM and controlled channel fault; three SQL retry outcomes have truthful neutral logs; no enterprise guarantee |
| AC-03 | BLOCKED for target recovery | Caught failures now enter loop summaries and state/fence regression passes; actual native recovery/retirement target scenario not run |
| AC-04 | PASSED | Initial lookup/inactive 404/503 HTTP and formatted diagnostics now covered; original auth/upstream/proxy tests preserved |
| AC-05 | PASSED | Real CPU/SQL regression plus real Taskiq receiver ACK/dedup tests |
| AC-06 | PASSED | Existing process/API/SQL Ingestion regression preserved; live Warehouse qualification separate |
| AC-07 | PASSED at application level | Immutable builder/lineage and real loaded-runtime regressions preserved; accurate child file destinations documented |
| AC-08 | PASSED | Correlation, ContextVar isolation and original request/endpoint metadata maintained |
| AC-09 | PASSED | Idle/pending/failing Control summaries, existing no-progress-on-stall clock test and actual bounded Relay loop evidence |
| AC-10 | PASSED | SQL/lease/exhaustion distinctions, original errors and safe route diagnostics; closed channel does not emit publication success |
| AC-11 | PASSED for reviewed scope | All introduced log calls and committed samples reviewed; actual lease token and synthetic cause secrets absent; no universal text scrubber claimed |
| AC-12 | BLOCKED for target deployment | Real local processes/dependencies passed; full Compose/Kubernetes release qualification NOT_RUN here |
| AC-13 | PASSED | Healthy full SQLite/PostgreSQL and live receiver regression; the old final-PostgreSQL infrastructure gap is resolved |
| AC-14 | PASSED | Actual commands, counts, scoped runtime evidence and explicit remaining skips retained |
| AC-15 | PASSED | Current event/counter semantics and runner/guardian/serving retrieval guide corrected |
| AC-16 | PASSED | Three localized production edits; no registry/state machine/schema/policy/framework change |

Implementation is ready for independent PR review. `local_runtime_qualified`,
`kubernetes_runtime_qualified`, `enterprise_observability_qualified` and
`production_accepted` remain **false** for the overall platform. Full Stack,
enterprise Databricks/MLflow and Kubernetes acceptance remain separate work.
Master was not modified and PR #26 must not be merged by this task.


PR #26 delivery: corrections and evidence were pushed to the existing branch.
The authorized `gh pr comment 26 --repo PenHsuanWang/ml-system-prod --body-file
/workspace/pr26-evidence/pr-comment.md` update failed with exit 1:
`Post "https://api.github.com/graphql": Forbidden`. The prepared summary remains
at that local path for manual posting. Git HTTPS push succeeded; GitHub API write
access and final-head hosted CI remain unverified. No replacement PR was created.
Only the three newly created test containers were stopped after verification;
pre-existing images, containers, volumes and worktrees remain preserved.
