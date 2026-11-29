# Runtime observability investigation and verification

Initial master was 317866a77c0f2605607570a359847274f750b9c1, including PR #25.
Resumed development fast-forwarded to 0e05d053e69f06ed69cb53d7727ca294d2923b83;
that intervening commit changes CI triggers only. Verification closure is pending.
The merged staging-evidence branch is already in master. No remote branch of that
name remains. No applicable AGENTS.md was found in the repository.
Development uses a tmpfs checkout because the workspace has approximately 6 MiB
free. Existing checkouts and their private configuration remain preserved.

## Baseline findings

| Role | Entrypoint | Existing configuration/events | Gap | Disposition |
| --- | --- | --- | --- | --- |
| Management | ml_api | Generic JSON HTTP logging and optional ML telemetry | Preserve generic fields | PARTIALLY_CONFIRMED |
| Gateway | ml_gateway | ML telemetry and trace middleware | Trace middleware has no completion log | CONFIRMED |
| Relay | ml_cli relay | ML telemetry, no application lifecycle events | Broker result and SQL finalization indistinguishable in logs | CONFIRMED |
| Control | ml_cli control | ML telemetry, sparse warnings | No committed transition/readiness/activation evidence | CONFIRMED |
| Supervisor | ml_worker | ML telemetry, Taskiq and reconciliation warnings | Missing claim/register/evaluate/finalize events | CONFIRMED |
| Training child | ml_training_runner | File progress and exit evidence | No logging initialization | CONFIRMED |
| Ingestion | ingestion_cli work | ML telemetry, PR #25 phase/failure messages | Preserve PR #25 and add structured phase fields | PARTIALLY_CONFIRMED |
| Dataset build | dataset_build_worker | ML telemetry, completed and interrupted messages | Missing claim, input, transform and loop summary | PARTIALLY_CONFIRMED |
| Serving | ml_serving | Telemetry and trace middleware | Missing model-load/readiness/shutdown events | CONFIRMED |
| Migration | ml_cli migrate | Telemetry and Alembic | Missing application start/completion/failure | CONFIRMED |

Existing shared mechanisms are src.services.observability JsonFormatter and
configure_logging, shared_models.context for delivery/request context, and
infrastructure.ml_tracing for W3C propagation. ML telemetry currently owns a
second set of unmarked handlers, hard-codes INFO and skips role updates after
first configuration. Reuse the owned generic handlers and preserve Management
fields while extending ML trace and allowlisted structured event fields.
Application instrumentation uses standard logging and shared process-local
context, with no infrastructure import.

Runtime qualification will identify synthetic and unavailable external scopes.
Logs remain diagnostic. Authoritative state and physical-stop semantics remain
the source of truth.
