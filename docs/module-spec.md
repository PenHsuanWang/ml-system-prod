# Package boundaries and extension points

This matrix describes static imports between repository layers. It includes
imports inside functions and type-checking blocks. Runtime invocation through
an injected Protocol, network calls and container placement are different views.

| Package | Responsibility | Allowed in-repository layer imports |
| --- | --- | --- |
| `src/domain` | Immutable values, policies and domain contracts | domain, shared_models |
| `src/application` | Use cases and their consumer-side ports | application, domain, shared_models, utils |
| `src/plugins` | Explicitly approved computation | plugins, domain, shared_models, utils |
| `src/infrastructure` | Persistence, execution and external transport adapters | infrastructure, domain, shared_models, utils, config |
| `src/services` | Generic runtime-support services | services, config, domain, shared_models, utils, infrastructure |
| `src/api` | Inbound DTOs, auth dependencies and routers | api, application, domain, shared_models, utils, services |
| `src/config` | Configuration models | config, shared_models |
| `src/utils`, `src/shared_models` | Shared helpers and stable models | utils, shared_models |
| `bootstrap`, entry points | Construct concrete objects and join interfaces at process startup | Composition roots |

The [boundary checker](../scripts/check_boundaries.py) limits Domain,
Application, Utils and Shared Models to the standard library for external
imports. It checks a plugin adapter-library denylist. The
`src.api.dependencies` access to `bootstrap.container` is a narrow provider
exception. Application ports are satisfied structurally so infrastructure
does not need to import use-case modules. Runtime plugins remain trusted code.

[ModuleCatalog](../bootstrap/components.py) is the generic substrate module
composition path. ML wiring explicitly assembles [management and background
roles](architecture.md#runtime-responsibilities). Training workload
registration and adapter selection do not use automatic package scanning.

- Approved workload changes start at the [dispatch and compatibility contract](workload-extension-contract.md).
- Batch source adapter changes start at the [ingestion ports and registry](data-ingress-implementation.md).
- Public API changes start at the [API standard](standards/api-design-standard.md) and the applicable router.
- Generic substrate changes can follow the [executable extension tutorial](developer-guide.md).
