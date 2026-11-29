# Runtime logging and execution diagnostics

Application events use the existing Python JSON logging contract. No collector,
Loki, EFK or OTLP endpoint is required. Framework logs retain their existing
format. Logs diagnose execution; PostgreSQL, immutable artifacts, audit records,
leases, fencing and broker evidence retain their existing authority.

## Configuration and output

| Setting | Default | Meaning |
| --- | --- | --- |
| `ML_LOG_LEVEL` | `APP_LOG_LEVEL`, then `INFO` | Application severity; use `DEBUG`, `INFO`, `WARNING` or `ERROR` |
| `ML_LOG_HEALTH_INTERVAL_SECONDS` | `60` | Finite interval of at least one second for polling-loop summaries |
| `ML_CODE_REVISION` | Absent | Existing release identity, included when it has the supported revision format |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Absent | Existing optional HTTP OTLP exporter; install the observability extra when enabling it |

Compose's shared environment and optional Ingestion/Dataset Build workers accept
these log settings. Kubernetes's existing `ml-runtime` ConfigMap declares the
same defaults; adjust it through the deployment's normal release process. Local
Serving and Training children receive only the non-secret logging level and code
revision through their existing environment allowlists. Pod-aware Training passes
these settings through its guardian to compute. No credential allowlist expands.
Changing settings requires restarting the affected process; this is not a hot
configuration API. `WARNING` suppresses INFO startup and progress events.

ML roles write application JSON to **stderr**, preserving CLI result JSON on
stdout, including worker `--once`. The generic backend keeps its existing stdout
handler. Management reuses that owned handler, then applies the ML formatter at
its lifespan boundary. Reconfiguration updates an owned handler rather than
adding another one. An embedding application's unrelated handlers are retained.
The public `src.services.observability` formatter/configuration imports remain
available; their common implementation now lives in `src.utils.logging` so that
Infrastructure does not depend on Services.

Direct `python -m` entrypoints use canonical `bootstrap.*` logger names. This
matters because their Python module name is otherwise `__main__`, outside the
configured application roots. Training runner and operations CLI process failures
keep their nonzero exit status and emit safe diagnostics rather than replaying a
private traceback. Programmatic application exceptions still propagate. Existing
one-shot Ingestion operator errors retain their single sanitized JSON object.

## Fields and correlation

Existing `timestamp`, `level`, `logger`, `message`, `service`, `environment`,
`role`, `request_id`, `job_id` and `process_id` remain. ML formatting retains
`trace_id` and `span_id`, which are null without an active trace. Additive event
fields include `event`, `phase`, `outcome`, `elapsed_ms`, `error_code`, authoritative
job/attempt/outbox/deployment/endpoint/binding IDs, generation and route revision,
source/snapshot IDs and digests. Unknown extras and non-scalar payloads are
excluded; structured string fields are bounded to 256 characters. Exception
formatting includes the **exception type**, without exception messages, source
lines, stack traces or locals. Application messages must still be static or use
reviewed, non-sensitive metadata; the formatter is not a universal text scrubber.

HTTP completion uses the safe route **template**, method, status actually observed
and monotonic elapsed duration. Query strings, raw URLs, authorization headers,
request bodies, inputs and predictions are absent. Unknown routes are `unmatched`.
A valid `X-Request-ID` is preserved; invalid values are replaced. The middleware
resets request context in `finally`, including failure paths. A completion event
does not certify that a streamed response body was fully received by the client.

Async Training retains the existing stored HTTP/W3C carrier. Relay and Supervisor
bind its original request ID together with job, attempt and command identities;
thread dispatch preserves context. Legacy missing/invalid diagnostic carriers do
not add an admission requirement. Context scopes reset after each operation.
The Training subprocess has the existing producer job/attempt identities but no
new request/trace payload in its immutable specification: join its events by
those identities. No arbitrary baggage, credentials or source data propagate.

## Event interpretation

| Component/event | What has actually happened |
| --- | --- |
| `relay.started` | Entered the Relay process lifecycle, before dependency initialization |
| `relay.outbox.leased` (DEBUG) | Existing lease call returned; not a publication |
| `relay.publish.succeeded` | Publisher returned its existing publication confirmation |
| `relay.outbox.marked_published` | Separate SQL finalization call returned |
| `relay.publish.failed`, `relay.retry.scheduled` | Publication failed; retry is logged only after the existing retry write returns |
| `relay.lease.failed`, `relay.outbox.finalization.failed`, `relay.retry.failed` | Failure at the named boundary; no corresponding success is implied |
| `deployment.state.changed` | Existing conditional SQL transition returned successfully |
| `deployment.runtime.created` | Local Popen or native Deployment POST returned; not readiness |
| `deployment.runtime.ready` | Candidate readiness check returned true |
| `deployment.route.activated` | SQL activation returned; includes its route revision |
| `deployment.recovery.started` | Local ACTIVE-instance launch returned; join subsequent Serving readiness by deployment ID |
| `deployment.runtime.stop_requested` | Native Deployment DELETE returned; not physical-stop confirmation |
| `deployment.runtime.stop_confirmed` | Existing retirement check returned true before releasing resources |
| `deployment.reconcile.failed`, `deployment.fence.conflict` | Reconciliation failure or rejected activation; original exceptions/fencing remain |
| `http.request.completed` | HTTP middleware finished with request ID, status, route and elapsed duration |
| `gateway.upstream.failed` | Resolution/readiness/prediction/recheck failed; timeout has `UPSTREAM_TIMEOUT`, other caught failures `UPSTREAM_UNAVAILABLE` |
| `gateway.route.rejected` | Existing identity/readiness/route check rejected the operation; the existing 503 contract remains |
| `training.job.admitted`, `training.attempt.claimed` | Existing admission or claim returned; an already-complete replay has a DEBUG replay event |
| `training.execution.launched`, `training.execution.started` | Launch call returned vs. observed RUNNING and recorded that state |
| `training.dataset.materialized`, `training.fit.started`, `training.fit.completed` | Child-side dataset load and trusted fit boundaries; progress checkpoints are DEBUG |
| `training.mlflow.run.started`, `training.model.registered`, `training.evaluation.completed` | Existing tracker/binding/evaluation operations returned; evaluation's outcome is preserved, not assumed approved |
| `training.attempt.finalized` | Existing terminal SQL finish returned; not an ACK |
| `training.message.acked` | Technical snapshot persistence and the existing ACK callback returned; no stronger broker receipt guarantee is added |
| `training.execution.stop_observed` | Existing stop outcome was persisted, with its actual `stop_confirmed` value |
| `ingestion.job.claimed`, `ingestion.source.resolved`, `ingestion.fetch.*`, `ingestion.validation.completed`, `ingestion.snapshot.published` | Existing acquisition/publication stages; published follows SQL completion, not just staging |
| `dataset.build.claimed`, `dataset.build.inputs.*`, `dataset.build.transform.*`, `dataset.build.publication.completed`, `dataset.build.completed` | Existing Dataset Build boundaries, including the existing atomic publisher |
| `dataset.build.interrupted`, `ingestion.attempt.interrupted` | Attempt interrupted with the original safe reason/error classification; not a success event |
| `serving.started`, `serving.bundle.verified`, `serving.ready`, `serving.failed`, `serving.stopped` | Actual startup, materialization verification, runtime construction, initialization failure and executor closure |
| `migrate.started`, `migrate.completed`, `migrate.failed`, `migrate.stopped` | Migration entry/return/failure/exit; completed follows Alembic upgrade returning |

Dataset worker loop startup follows dependency initialization; bootstrap failure
has a separate safe `dataset.build.worker.failed` event. Taskiq startup/shutdown
are application events alongside existing framework logs. Native Pod recovery
remains Kubernetes-managed; there is no invented platform recovery-completed
state. Correlate native resource creation, Serving readiness and SQL route identity.

## Idle progress and repeated failures

Relay, Control, Ingestion and Dataset Build polling loops emit at most one health
summary per configured interval **after a processing iteration returns**. There
is no independent timer asserting progress while a loop stalls. Summaries report
iterations, processed items, explicitly counted loop failures and uptime. For
Control, processed means scanned deployments, not successful rollouts; worker
processed counts similarly do not certify publication. Per-operation errors can
exist even when the loop's aggregate failure counter is zero. Taskiq idle waiting
is broker-owned and has no fabricated SQL polling heartbeat.

An application handler retains the first structured WARNING/ERROR, then bounds
identical event/logger/request/job/attempt/deployment/phase/error-code diagnostics
to once per 30 seconds, with a maximum of 1,024 remembered keys. Different attempts
and error codes remain separate. This is suppression, not a durable error counter
or guaranteed per-failure history. Healthy unchanged ACTIVE reconciliations have
no new per-cycle INFO event. DEBUG can be noisy; enable it for a bounded window.

Graceful polling-loop termination emits stopped after its cleanup boundary. A
SIGKILL, container/node crash or failed cleanup cannot guarantee a shutdown event.
Missing summaries require investigation; absence alone does not prove a dead loop.

## Operator workflow

Use the approved project/context, namespace and access controls. Do not print
private environment files, credential files or complete container inspections.
For an already configured isolated Compose project, filter application JSON:

```sh
docker compose logs --no-color --no-log-prefix relay control supervisor gateway \
  | jq -Rc 'fromjson? | select(.event != null)'
```

Find the validated HTTP request ID, then use `job_id` / `attempt_id` to join Relay,
Supervisor, the compute runner and terminal/ACK events. Use `deployment_id`,
`generation` and `route_revision` to join rollout and prediction checks. A successful
broker publish without SQL finalization can be redelivered; do not manually mark
it published. A finalized Training job without an ACK requires the existing
reconciliation procedure, not a second fit. An active SQL route without runtime
readiness is not proof of inference availability. A stop request without confirmed
retirement must not release a slot. Follow [the existing recovery runbook](ml-runbook.md).

Native roles write container stderr. Local Training/Serving subprocesses continue
writing their existing private `runner.log` / `serving.log` execution files; this
change does not forward those files into a central backend. Retrieve them only
through the approved operator boundary. Central collection, retention, TLS/exporter
qualification, log access control, dashboards and alert policy remain deployment
responsibilities. [The implementation report](reviews/runtime-observability-report.md)
separates local process evidence, blocked Compose/Kubernetes checks and enterprise
qualification. Production acceptance remains false.
