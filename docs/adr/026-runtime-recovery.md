# ADR-026: Runtime recovery and external consistency

Status: implemented for the existing runtime profiles; production qualification remains separate.

SQL owns training, deployment and route authorization. A timeout, absent PID, lost response or expired lease is not proof of physical termination or remote non-commit.

- Local serving uses durable enrolled inode and inherited flock for physical lifetime, private runtime identity and current SQL fencing for logical authorization. Retain reservations until physical stop is proven. Preserve the original rollout deadline through replacement; ACTIVE recovery does not grant new approval or generation. Unknown legacy ownership requires offline qualification.
- MLflow initialization is lazy. Use bounded, physically reaped transport helpers and a durable per-attempt mutation ledger. Persist dispatch intent before non-idempotent external operations; ambiguous absence permits observation only. Verify the unique immutable remote identity before adoption.
- SQL success and the exact run FINISH obligation commit together. External synchronization is separately leased, retried and blocked on exhaustion/conflict. ACK still requires SQL terminal evidence and the technical Redis snapshot. No external status writer CAS exists; govern writers. Dependency outage is not a model evaluation error.
- Training delivery retains terminal-only positive ACK after Redis; commit paced original-command SQL replay before negative disposition. Local admission is serialized under SQL and physical stop evidence; Pod guardian capacity remains authoritative. Stale recovery is Control-owned for both backends, with bounded claims and paced re-observation after escalation. Independent managed Training, Deployment, Tracking and Deadlines lanes isolate progress, including lease renewal cleanup before resource disposal.
- Already-loaded, authorized prediction does not fetch the model or call tracking on each request; preserve route/runtime verification during dependency outages.
- Log bounded structured lifecycle events, correlation IDs and safe failure classes; never log credentials, raw payloads or proprietary data. Technical logs are not authoritative durable business state.

Detailed contracts and operator recovery: [local serving](../serving-runtime-recovery.md), [dependency recovery](../dependency-recovery.md), [observability](../runtime-observability.md), [training delivery](../ml-runbook.md#broker-and-tracking-failures). Native Kubernetes adapter retains its existing ownership contract. No distributed filesystem or multi-host active local Control guarantee.
