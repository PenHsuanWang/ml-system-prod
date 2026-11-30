# ML System engineering guidance

Start with the [documentation index](docs/README.md), [current architecture](docs/architecture.md),
[capabilities](docs/implementation-status.md), [ADRs](docs/adr/README.md) and
[engineering constitution](specs/constitution.md).

- Before implementation, read the relevant contracts, current source and executable tests. Verify whether the capability already exists. Select the smallest correct change and flag conflicts with accepted decisions.
- Preserve dependency direction. Domain and Application do not import concrete infrastructure, including type-checking imports. API adapts transport. Bootstrap composes roles. Approved plugins implement trusted computation. Reuse existing ports, services, repositories and tests.
- Preserve tenant, owner and permission checks, SQL authority, transactional outbox, at-least-once delivery, execution ownership and fencing, physical-stop proof, immutable lineage and artifacts, exact evaluation and approval, and fixed-version routing. Require evidence before concluding that an external mutation failed or a process exited.
- Use the [workload contract](docs/workload-extension-contract.md) for dispatch, [API standard](docs/standards/api-design-standard.md) for public interfaces, and the applicable ADR and operations guide for recovery.
- In the same PR, update affected documentation and diagrams when architecture, responsibilities, dependencies, services, APIs, configuration, data, schema relationships, states, runtime behavior, security, isolation, errors, recovery or deployment change. This includes SVG, C4, Mermaid, sequence, state, ER, data-flow, deployment and trust-boundary diagrams. Follow the [documentation standard](docs/standards/documentation-standard.md).
- Review each affected contract against current source and render changed diagrams. Run [applicable tests and checks](docs/implementation-status.md#驗證入口). Report passed, failed, blocked and unexecuted checks separately. Record the reason in the PR if documented behavior is unaffected.
- Keep examples synthetic. Keep credentials, proprietary data, private infrastructure identities, raw incident evidence and obsolete implementation plans outside maintained documentation.
