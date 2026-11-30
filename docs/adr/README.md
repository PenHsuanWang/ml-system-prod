# Architecture decisions

These decisions explain constraints and trade-offs for the
[implemented architecture](../architecture.md). Site qualification is
independent of the architectural decision.

| Decision | Rationale and current contract |
| --- | --- |
| [014 CPU runtime and authority](014-implementation-baseline.md) | Frozen bundle, SQL fencing, canonical admission, explicit migrations and runtime qualification. |
| [016 Databricks acquisition](016-databricks-batch-ingestion.md) | Reuse versioned, bounded batch acquisition and fenced snapshot publication. |
| [017 Kubernetes foundation](017-kubernetes-runtime-boundaries.md) | Private role configuration and explicit installation/deployment boundaries. |
| [018 Kubernetes storage](018-kubernetes-storage-contracts.md) | Qualify atomic publication, durable evidence and real volume semantics. |
| [019 Native Serving](019-kubernetes-serving-runtime.md) | Resource ownership, Pod identity and SQL routing remain separate concerns. |
| [020 Pod-aware Training](020-pod-training-runtime.md) | Reuse the Supervisor Pod while preserving physical capacity, guardian evidence and manual ACK. |
| [021 Governed qualification](021-kubernetes-acceptance.md) | Run the full synthetic lifecycle and fault cases independently of Compose. |
| [022 Source management](022-runtime-data-source-management.md) | Keep immutable public source definitions separate from deployed connections and credentials. |
| [023 Metadata discovery](023-governed-metadata-discovery.md) | Use a separate, metadata-only identity and admission boundary. |
| [024 Dataset lineage](024-dataset-discovery-lineage.md) | Verify immutable provenance and persist it with the dataset version. |
| [025 Self-service and builds](025-self-service-and-dataset-build.md) | Scoped discovery and explicit fenced build jobs. |
| [026 Recovery](026-runtime-recovery.md) | Physical Serving ownership and journaled MLflow mutations with atomic FINISH intent. |

## Substrate decisions

Use horizontal packages with inward imports and explicit composition. An
application can select known modules, resources and trusted plugins while
preserving stable facades. This keeps product-specific meanings outside the
[reusable backend](../software-design.md). Static checks cover imports and
selected dependencies. They do not establish tenant separation or sandbox
behavior on their own.

The substrate may use an in-process generic job dispatcher or Taskiq,
RabbitMQ and Redis technical snapshots. Cooperative capacity leases provide
ownership tokens for generic work. Their scope does not include the ML
durable outbox, SQL job authority or proof of physical process termination.

Identity uses local accounts, Argon2, session-backed JWT and scoped
authorization. Permission and tenant/owner policies are enforced by installed
capabilities. External identity integration requires a separately qualified
contract. Tests and published API interfaces validate configured behavior.
