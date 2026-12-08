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
| `relay.publish.failed`, `relay.retry.completed` | Publication failed; the existing retry operation returned. It may schedule PENDING, exhaust to DEAD, or do nothing for a stale lease; the event does not assert any of these outcomes |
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
| `gateway.route.lookup.failed`, `gateway.route.inactive` | Initial route lookup raised (original exception/status preserved), or the resolved route has no active deployment; phase is `route_lookup`, endpoint and request IDs are retained |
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

Relay, Control, Ingestion and Dataset Build emit bounded health summaries after
work returns. Control reports `control.training.health.summary`,
`control.deployment.health.summary`, `control.tracking.health.summary` and
`control.deadlines.health.summary` independently. Processed counts represent observed work, not necessarily successful business transitions: Training includes recovery observations/decisions, Deployment scans rows (including pending results), Tracking counts synchronization observations/decisions, and Deadlines counts expired jobs. A lane's failure count is the
number of iterations containing an observed failure. An ordinary RUNNING
observation is progress in observation. It carries no success claim about the
job. A long invocation emits `control.lane.in_flight` with its phase and age.
A fatal exception stops Control supervision and is reported on the owning lane.
Taskiq idle waiting is broker-owned.

An application handler retains the first structured WARNING/ERROR, then bounds
identical event/logger/request/job/attempt/deployment/phase/error-code diagnostics
to once per 30 seconds, with a maximum of 1,024 remembered keys. Different attempts
and error codes remain separate. This is suppression, not a durable error counter
or guaranteed per-failure history. Healthy unchanged ACTIVE reconciliations have
no new per-cycle INFO event. DEBUG can be noisy; enable it for a bounded window.

Graceful polling-loop termination emits stopped after its cleanup boundary. A
SIGKILL, container/node crash or failed cleanup cannot guarantee a shutdown event.
Missing summaries require investigation; absence alone does not prove a dead loop.

## Startup and readiness diagnosis

The production entrypoint reports safe configuration codes on stderr.
`RELEASE_REVISION_MISMATCH` means the declared revision did not match a usable
image record. `INVALID_RUNTIME_CONFIGURATION` includes the setting name for
typed setting failures. `STORAGE_ACCESS_DENIED` identifies execution HOME setup.
Management and Gateway readiness keep their public boolean contract. Debug
failure events distinguish the SQL/schema path from the Identity path. Model
readiness remains an endpoint-level decision. A Control lane in flight is
reported independently from progress in the other lanes.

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

Native role entrypoints write container stderr. Child destinations depend on the
existing execution adapter:

| Execution mode | Destination | Authorized retrieval |
| --- | --- | --- |
| Local/Compose Training (`LocalProcessExecutor`) | `ML_EXECUTION_ROOT/<execution_id>/runner.log` combines compute stdout/stderr | On the worker host, or `docker compose exec -T supervisor tail -n 200 /app/var/executions/EXECUTION_ID/runner.log` when using the reference mount |
| Pod-aware Training (`PodProcessExecutor`) | `ML_EXECUTION_ROOT/<execution_id>/guardian.log` combines guardian stdout/stderr; its compute child inherits those descriptors, so its records are in the same file, not a separate runner.log | `kubectl exec -n APPROVED_NAMESPACE SUPERVISOR_POD -c supervisor -- tail -n 200 /app/var/executions/EXECUTION_ID/guardian.log` |
| Local/Compose Serving (`LocalServingExecutor`) | `ML_EXECUTION_ROOT/serving/<deployment_id>/serving-<runtime_id>.log` combines stdout/stderr for one physical instance | Match `runtime_id` in Control recovery events with the corresponding file. Older installations may also have a preserved `serving.log`. |
| Native Kubernetes Serving | Main Serving process stdout/stderr | `kubectl logs -n APPROVED_NAMESPACE SERVING_POD -c serving --tail=200` |

For local Serving, `deployment.recovery.ownership_acquired` records the
exclusive launch attempt, `deployment.recovery.started` records child creation
for an ACTIVE deployment, and `deployment.recovery.ready` records the first
verified observation of an ACTIVE physical instance by that Control process.
`deployment.recovery.blocked` identifies missing or legacy ownership evidence.
Use the deployment ID, generation, SQL route revision where present, and
physical runtime ID to correlate events. Control may observe an existing healthy
instance after restarting. See the lifecycle and operator checklist.
[Serving runtime recovery](serving-runtime-recovery.md#operator-procedure)

Replace the uppercase placeholders using approved operator metadata and verify
context/namespace before retrieval. Paths above use the reference execution root;
follow the configured root for other deployments. Execution IDs come from existing
restricted attempt execution metadata, not a new public discovery field. Extract
only the needed ID/directory; do not dump the full execution reference, launch
receipt, identity envelope or environment because they may contain ownership
secrets. These commands require existing operator host/exec/log access; this
change grants no new permissions. Supervisor `kubectl logs` shows its main process
output, not all compute/guardian file records. Local/Compose child file records
are likewise not automatically copied into container logs or a central backend. Central collection, retention, TLS/exporter
qualification, log access control, dashboards and alert policy remain deployment
responsibilities. [Runtime recovery decisions](adr/026-runtime-recovery.md)
separates local process evidence, blocked Compose/Kubernetes checks and enterprise
qualification. Production acceptance remains false.

## Diagnosing training and MLflow operation failures

MLflow helper failure events include the operation in `phase` and the
existing `error_code`. `failure_stage` distinguishes local configuration,
preflight, spawn, helper execution, deadline, SDK dispatch, an HTTP error
response, result read and result decoding. `dispatch_outcome` marks proven
non-dispatch, an observed HTTP rejection or a possibly dispatched operation.
An observed response carries `http_status` when available. A failed helper can
carry its exit code or termination signal, and a classified SDK failure can
carry a fixed exception category and SDK error code. These diagnostic fields
do not alter tracking journal decisions. An unexplained exit or unreadable
result still leaves the remote mutation outcome uncertain.

`--observe-training` on the disposable C3 runner correlates the first safe
failure with owned-role and tracker state, attempt checkpoints, a local bundle
integrity check, and read-only remote artifact metadata when available. Treat a
remote listing as evidence of object presence. Artifact acceptance still
requires verified content and lineage.

Use the request ID or job ID to find `training.delivery.received`. Follow the
outbox event and attempt IDs through `training.execution.launched`, the execution
ID, bundle registration and `training.attempt.finalized`. A finalize event
records the SQL terminal commit. `training.tracking.finished` records the
subsequent tracker return. If `training.tracking.finish_failed` appears with
`outcome=sql_terminal`, inspect the matching tracker run and SQL job individually.
The delivery loop retains its existing acknowledgement eligibility check. At DEBUG,
`training.ack.eligible` follows the terminal SQL check. `training.ack.failed`
identifies snapshot persistence or broker ACK callback. `training.message.acked`
records the successful callback.

For MLflow, filter `event=mlflow.operation.failed`. The `phase` describes the
existing SDK operation and `elapsed_ms` includes its elapsed time. An SDK
authentication or authorization status is classified separately. Typed transport
timeouts and connection errors are classified without reading exception text.
Unknown codes remain `UNEXPECTED_ERROR`. The diagnostic does not infer token
expiration, retry eligibility or the identity of a private server. Artifact
download and bundle verification have distinct phases. An immutable registry
origin conflict has its own code. Enable DEBUG for operation returns or confirmed
model version reuse. Experiment and run names, remote response bodies, URLs,
local artifact paths, metric values and credentials are omitted.

During post-fit publication, `phase=experiment.read` reports the bounded
remote observation. `phase=experiment.reconcile` reports the overall
reconciliation, including read-only verification. Successful `phase=metrics`
returns record writes of missing parameters or points. A conflicting value or
unexpected history interrupts finalization with a sanitized conflict code.
Parameter values and raw tags stay out of diagnostics.

A Worker scope contains only the delivered command. Control starts each lane in
an independent thread. Recovery binds that job, attempt and execution without
an inherited request, command or trace carrier. Unparseable persisted identity
is reported as `training.recovery.blocked`. A handoff event records a committed
SQL schedule. A later delivery disposition event records the AMQP write.
Positive ACK has its own event after Redis and the AMQP ACK return. `training.recovery.handoff_committed` records SQL deferral; `training.delivery.deferred` records the returned negative disposition, not durable DLQ storage; `training.delivery.disposition_failed` records uncertainty.

The readiness of an existing local
instance can remain unconfirmed because the request timed out, the request
failed, a response could not be parsed, or the response did not confirm readiness.
The DEBUG event preserves the observed result while the existing timeout and
ownership checks govern execution. A malformed instance metadata read emits a
warning. A Gateway 503 can be correlated to the initial route lookup, assignment,
resolution, readiness, upstream response or final route recheck. Gateway errors
keep their existing public status and envelope. No prediction request or response
payload is included in the diagnostic.

Runtime role and environment come from the existing formatter. Supervisor
configuration reports the selected backends, training timeout, pending limit and
a supplied syntactically valid image digest. These fields describe configuration.
Image and source qualification still follow the existing deployment contract.
