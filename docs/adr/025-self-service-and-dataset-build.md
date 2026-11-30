# ADR-025: Governed self-service and durable dataset builds

Status: implemented; target-environment qualification is separate.

- Discovery uses existing Management/Gateway services, SQL metadata authority, current Identity, bounded deterministic pagination and safe metadata allowlists. Read authorization is tenant and owner/explicit grant scoped; discovery never grants deployment or source admission.
- Prediction discovery resolves active routes without calling artifact storage or MLflow. Technical contract publication is explicit, immutable and verified against the exact bundle and trusted code revision; reviewed usage is separately versioned. Incomplete legacy metadata is explicit. Invalid authoritative route identity fails closed rather than skipping rows and corrupting cursor continuation.
- Dataset build submission is explicit, not an automatic ingestion trigger. The dedicated worker reuses the approved builder and immutable inputs. Canonical actor/tenant-scoped idempotency, SQL claims, deadline-capped lease renewal, and fresh authorization before access and publication protect execution.
- Publication checks the live claim and binds DatasetVersion, verified receipt and terminal build result in one SQL transaction. A stale claim rolls back catalog writes. Ambiguous commit is reconciled before retry; committed success retains one version, receipt and audit event. Corrupt or unauthorized input fails closed, temporary classified dependencies may retry within the deadline.
- Discovery of training, registry and deployment does not mutate state; observed readiness is distinct from SQL route authorization. Preserve error envelopes and public contracts. Invalid persisted metadata uses safe 503, invalid client input uses 422. Evaluation pagination projects only visible page rows, not its continuation sentinel; numeric metrics must be finite and typed.
- Platform info and capabilities are scoped entry points, not new services; subject audit reads require explicit permission. Use actual API factories and tests, not historical route inventories.

Contracts: [prediction](../prediction-contract.md), [API standard](../standards/api-design-standard.md), [lineage](024-dataset-discovery-lineage.md), [operations](../ml-runbook.md). No automatic backfill, dynamic plugin loading or automatic model promotion is introduced.
