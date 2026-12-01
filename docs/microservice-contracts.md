# Runtime interface contracts

The [architecture](architecture.md) identifies physical roles. Each interface
has a separate authority and compatibility contract.

| Boundary | Implemented interface and authority |
| --- | --- |
| Client → Management | Authenticated FastAPI routes, scoped read access and authorized mutations. SQL stores admitted identities. See [API standard](standards/api-design-standard.md) and [runtime commands](ml-runbook.md). |
| SQL outbox → Relay → Supervisor | [TrainingCommand](../src/domain/training/models.py) carries the exact persisted command identity. [Outbox publishing](../src/application/training/outbox.py) confirms broker acceptance and rejects unroutable commands; initial and due replay publication retain the original command. Exact SQL identity, attempt fencing and physical capacity determine execution eligibility. |
| Supervisor → Redis → RabbitMQ | [Delivery contract](../src/application/training/delivery.py) validates terminal SQL, writes a technical snapshot and calls manual positive ACK, followed by SQL settlement. Unresolved deliveries commit SQL deferral before negative disposition; replay does not authorize a second fit. See [delivery recovery](ml-runbook.md#broker-and-tracking-failures). |
| Supervisor → tracking and artifacts | [Tracking adapter](../src/infrastructure/mlflow/tracking.py) pins external identity and reconciles ambiguous mutations. It publishes resolved parameters and completed fit history to the verified run before registration. [Dependency recovery](dependency-recovery.md#post-fit-experiment-tracking) specifies replay, FINISH and operator contracts. |
| Client → Gateway → Serving | [Gateway](../bootstrap/ml_gateway.py) resolves an authorized SQL route and trusted runtime address, validates readiness, forwards and checks response provenance and the final route. [Prediction contract](prediction-contract.md) defines discovery and schemas. |
| Ingestion Worker → acquisition | [BatchSourceAdapter](../src/application/ingestion/ports.py) accepts approved immutable source input; lease and manifest publication bind actual bytes. [Ingress guide](data-ingress-implementation.md) defines the error and approval boundary. |

For HTTP and message evolution, preserve existing versioned keys, schema
identity, tenant/actor checks and response meaning. Consult the actual
router and application validation as well as OpenAPI. Timeout or network
loss does not prove that a side effect failed; retry only the operation
permitted by its identity, ownership and outcome contract. Propagate safe
request correlation according to [runtime observability](runtime-observability.md).
