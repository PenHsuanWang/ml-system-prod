# Documentation standard

Maintained documentation describes the current implementation, its limitations,
and applicable architecture decisions. Derive behavior from source,
composition, schemas and migrations, deployment definitions, and executable
tests. Cite source entry points and keep one authoritative home for each
detailed contract. Remove superseded proposals and completed implementation
plans after migrating still-applicable contracts and verifying their consumers.

## Same-PR synchronization

A change to architecture, module responsibilities, component dependencies,
application services, public APIs, configuration, data contracts, database
relationships, state transitions, runtime behavior, security, isolation,
errors, recovery or deployment placement must update the affected documentation
in the same PR. This applies to SVG and C4 diagrams, Mermaid and other embedded
diagrams, including sequence, state, ER, data-flow, deployment and trust-boundary
views. A refactor that leaves documented behavior intact can record that reason
in the PR review or description.

1. Read [AGENTS.md](../../AGENTS.md), the relevant architecture and contracts,
   current source and tests. Verify whether the requested capability already
   exists and identify the smallest correct change.
2. After editing, review the affected contracts and diagram relationships.
   Verify components, arrows, scope, transitions and placement semantically
   against source. Render changed diagrams and inspect the result.
3. Run applicable executable tests and
   [documentation integrity](../../.github/workflows/documentation.yml). Check
   links, fragments, source paths, XML and the tracked manifest. Record
   verification scope and limitations in the PR.

Deterministic checks establish structural integrity. Independent semantic review
is required for changed architecture or behavior. Use synthetic examples and
preserve executable verification fixtures. Keep secrets, proprietary data,
private infrastructure identifiers, raw logs and transient reports outside
the maintained documentation.
