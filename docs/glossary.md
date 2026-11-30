# Platform terminology

| Term | Meaning in this repository |
| --- | --- |
| Actor, owner and tenant | An authenticated subject, an ownership scope and its tenant boundary. Visibility and mutations also require applicable permissions. |
| Source version / Raw Snapshot | Immutable approved acquisition definition / published bytes with their manifest and authoritative metadata. |
| DatasetVersion / build receipt | Pinned training data identity / provenance linking input snapshots, builder and resulting bytes. |
| Recipe / workload | An exact approved Recipe version resolves immutable computation, resource and compatibility contracts. |
| Training request fingerprint / spec digest | Canonical submitted request identity for idempotency / canonical resolved runtime and dataset identity. |
| Job / attempt / execution | Durable business request / fenced attempt identity / physical process and evidence. |
| Outbox / ACK snapshot | Committed SQL intent to publish a command / technical Redis evidence written before manual ACK. |
| Model binding / evaluation / approval | Fixed artifact origin / decision evidence on exact bytes / independent authorization for deployability. |
| Deployment generation / active route revision | Immutable deployment identity / version of authoritative routing for a tenant endpoint. |
| Physical runtime identity | The observed process instance or Pod identity for a deployment generation; it can change during ACTIVE recovery. |
| Prediction contract | Published, binding-specific input/output and usage metadata for authorized endpoints. |
| Capability / module / role | A user-facing ability / an explicitly wired package contribution / a process responsibility. Container placement depends on profile. |
