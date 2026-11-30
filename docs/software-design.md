# Reusable backend substrate

The reusable backend provides a FastAPI factory, explicit module assembly,
identity, technical job dispatch, solution-kernel and export contracts.
The [ML architecture](architecture.md) describes the independently wired
governed ML roles and their durable business state.

## Assembly and ownership

[server.py](../server.py) constructs the HTTP app. [worker.py](../worker.py)
starts the generic distributed worker. [bootstrap/wiring.py](../bootstrap/wiring.py)
selects modules, and [ModuleCatalog](../bootstrap/components.py) validates
names, required dependencies, and ordering. Per-process lifespan builds
concrete resources under an exit stack. A module exposes a public facade and
its task, kernel and dataset bindings through explicit exports. API dependency
providers use the owning runtime for access during requests.

Generic jobs use the configured in-process or distributed dispatch adapters.
The shared dispatcher and its Redis snapshots support technical task status;
it does not replace the ML Job/Attempt, durable outbox or manual ACK
contracts. Generic capacity leases coordinate cooperative work. Release or
expiration of a lease alone says nothing about a separate process's physical
lifetime.

Identity resolves accounts and sessions through the configured store. API and
use-case policies enforce access in each capability. Plugin registration
selects known Python code. The package checker detects disallowed imports and
does not provide a code sandbox. Each installed workload defines its own
resource, data, output and authority contracts.

## Developer navigation

Use the [package map](module-spec.md) for import rules, the
[developer guide](developer-guide.md) for an executable synthetic extension
example, and the [interface contracts](microservice-contracts.md) for the
running ML transports. The [substrate diagram](diagrams/backend-platform.svg)
shows the common composition model.
