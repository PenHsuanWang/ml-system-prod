# ML System engineering guidance

Start with the [documentation index](docs/README.md), [current architecture](docs/architecture.md),
[capabilities](docs/implementation-status.md), [ADRs](docs/adr/README.md),
[engineering constitution](specs/constitution.md) (including Principle VIII) and
[developer guide](docs/developer-guide.md).

## Before Implementation

- Read the relevant contracts, current source, executable tests and accepted decisions.
- Identify existing reusable implementations before introducing new components, services, adapters, controllers, policies, utilities or workflow mechanisms.
- Identify the owning module and expected dependency direction.
- Select the smallest correct change that satisfies the approved requirement or confirmed defect.
- Flag architectural conflicts, breaking contract impacts and unjustified scope expansion before coding.

## During Implementation

- Reuse established ports, services, repositories, shared execution mechanisms, policies and tests where compatible; document why reuse is inappropriate when a separate implementation is justified.
- Preserve dependency direction and module boundaries. Domain and Application do not import concrete infrastructure, including type-checking imports. API adapts transport. Bootstrap composes roles. Approved plugins implement trusted computation. Shared frontend primitives do not depend on application assembly or feature internals. New adapters do not depend on legacy adapter internals.
- Prefer composition and cohesive functions. Avoid speculative abstractions, arbitrary file-splitting and parallel workflow mechanisms without justification.
- Preserve domain-specific behavior and all platform guarantees: tenant, owner and permission checks, SQL authority, transactional outbox, at-least-once delivery, execution ownership and fencing, physical-stop proof, immutable lineage and artifacts, exact evaluation and approval, and fixed-version routing. Require evidence before concluding that an external mutation failed or a process exited.
- Use the [workload contract](docs/workload-extension-contract.md) for dispatch, [API standard](docs/standards/api-design-standard.md) for public interfaces, and the applicable ADR and operations guide for recovery.
- Public API Compatibility Policy: preserve existing public HTTP paths, methods, operation IDs, status codes, wire fields, nullability, and error representations. Prefer compatible additive extensions; any breaking public API change requires explicit review and approval before implementation. Update OpenAPI metadata, DTO schemas, and executable HTTP contract tests in the same PR as public behavior changes, verify actual HTTP runtime responses rather than accepting OpenAPI generation alone, and do not expose speculative or unimplemented endpoints or fields. Follow the [API standard](docs/standards/api-design-standard.md) for detailed rules.

## Before Delivery

- Review the complete diff for unrelated restructuring, renaming, dependency upgrades, formatting churn or out-of-scope changes.
- Explain any new abstractions, dependencies or justified exceptions in the PR (see the [PR template](.github/pull_request_template.md) and [developer guide](docs/developer-guide.md)).
- Verify public behavior, compatibility and behavior-preserving regression guarantees; run [applicable tests and checks](docs/implementation-status.md#驗證入口) and report passed, failed, blocked and unexecuted checks separately.
- In the same PR, update affected documentation and diagrams when architecture, responsibilities, dependencies, services, APIs, configuration, data, schema relationships, states, runtime behavior, security, isolation, errors, recovery or deployment change. This includes SVG, C4, Mermaid, sequence, state, ER, data-flow, deployment and trust-boundary diagrams. Review each affected contract against current source, render changed diagrams, and record the reason in the PR if documented behavior is unaffected. Follow the [documentation standard](docs/standards/documentation-standard.md).
- Keep examples synthetic. Keep credentials, proprietary data, private infrastructure identities, raw incident evidence and obsolete implementation plans outside maintained documentation.
- Stop once the approved task and acceptance criteria are complete.
