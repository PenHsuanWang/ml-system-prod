# Governed Model Delivery Experience

A Model Reviewer inspects a registered binding and records human approval for one environment. A Deployment Operator verifies that approval and reviews an exact rollout or historical rollback. A Service Consumer uses the Prediction Gateway catalog, published contract and Playground with independent permissions. All three use their existing routes and a volatile authenticated session.

## Review a registered model

In **Model Registry & Governance**, filter by exact registered name and model version or inspect the current page. To use a reference from [Training Studio](training-experiment-experience.md), paste it in **Verify a Training handoff**, request exact readback and open the verified binding. Each model version has its own identity.

The inspector shows the binding ID, registered name, model version and model artifact manifest digest. The detail API omits the binding digest. The inspector obtains that digest from an authorized summary page filtered by name and version, and matches the other identity fields. Use **Check Next Summary Page** when required. Missing or contradictory digest evidence blocks approval and handoff.

Use the **Contract**, **Lineage**, **Evaluations** and **Approvals and handoff** links to move between sections.

- **Contract** shows the technical contract and reviewed usage when authorized and published. A technical contract can exist before reviewed usage is complete. Unknown units remain unknown. An authorized operator runs the documented [publication CLI](../prediction-contract.md#deployment-and-publication), then the reviewer can use **Refresh Contract**. Registry examples are read-only. The existing backend decides deployment eligibility.
- **Lineage** displays the authorized Training and Dataset fields and their navigation. Incomplete lineage can reflect a visibility limit or absent provenance. Previously visible origin details disappear when the fresh response withholds them. A confirmed Dataset digest mismatch blocks approval and handoff until matching authorized lineage is read again.
- **Evaluations** lists persisted decisions and allowlisted metrics. Expand **Report and metrics** for binding, model manifest, report digest and individual values. A null metric is unavailable. Select the exact passing evaluation for approval. Rejected and unknown decisions remain inspectable.
- **Approvals** requires an explicit `dev`, `staging` or `prod` choice. **Review & Approve Binding** opens the confirmation for the exact binding, evaluation, lineage and environment. Evidence refresh or a page change closes stale review. The authorized confirmation sends one approval POST. A valid HTTP 201 receipt can stay visible while its exact history row is off-page or unavailable.

An unclear approval acknowledgement leaves the original intent unresolved across navigation. Review fresh authorized history and explicitly close local recovery when appropriate. Similar rows may be concurrent work and public history omits the approver. Closing recovery sends no POST. Select the exact approval after verifying its evaluation and lineage, then copy the three-reference bundle. The Deployment Workspace link additionally requires rollout authority.

## Review and observe a rollout

Open **New rollout** in Deployment Workspace.

1. **Verify governance**. Paste the binding, evaluation and approval references and choose **Read governance evidence**. Navigate the independent evidence pages when necessary. Continue after all exact reads agree, including any required resolution of a previous Dataset contradiction.
2. **Inspect endpoint**. Enter the exact logical endpoint ID and choose **Inspect endpoint for rollout**. Inspect the SQL assignment, route revision and recorded generation history. If both reads return 404, Management exposed no visible assignment. Backend admission still decides eligibility.
3. **Review & submit**. Verify the endpoint, binding, evaluation, approval and current route/history. Choose **Review rollout**, then confirm. Back, Continue and refresh perform no mutation. The final POST carries the existing endpoint ID, binding ID and approval ID.

HTTP 202 records allocation of a `REQUESTED` generation. Exact-detail readback verifies the returned deployment ID and generation where available. A known acknowledgement with failed readback is distinct from an ambiguous allocation. Both rollout and rollback share one unresolved-intent lock. For recovery, review authorized endpoint history and use exact-ID readback when the receipt supplies it. History omission leaves the original outcome unresolved. Closing recovery performs no replay or write.

Use **Start observing**, **Stop observing**, or **Resume observation** on the generation. **Refresh status once** reads a settled or stopped observation without starting continuous observation. Inspect exact creation audit and resource release where recorded. To roll back, open the historical generation, choose **Use this generation as rollback target**, verify exact current route and history, and confirm. The backend decides eligibility, including conditions on the currently assigned generation. A rollback allocates a successor and preserves the selected historical identity.

Verify the generation state, independent Management SQL route and Gateway discovery separately. Confirmed fixed identity conflicts require agreeing current route and exact history evidence. Readiness remains unknown from discovery. The advisory Portal handoff carries the reviewed deployment and generation. The Portal reads the currently assigned endpoint under the Consumer's authority and explains any change.

## Discover and consume a service

Use **Service Catalog** with Prediction Gateway discovery permission. The filter searches the loaded page. Use the page controls for the next opaque cursor, or reset from an invalid or expired cursor. Inspect the endpoint and switch between **Overview**, **Technical Contract**, **Playground** and **Integration Guide**.

Review the exact contract, schema versions, shapes, limits, preprocessing, and output semantics. Incomplete contract evidence still supports discovery. The Playground and Integration Guide require a complete published contract and valid example. When eligible, edit a structured request or full Raw JSON. The editor validates the runtime schema and counts serialized UTF-8 bytes. Only **Run Prediction** invokes the Gateway.

Inspect the result with its execution-time provenance. The model, version, manifest, generation and route revision describe the actual execution. MLP scores are uncalibrated. EBM sigma describes the latent feature standard deviation. A route or contract mismatch blocks further submission while the endpoint refreshes. The executed result remains linked to its original evidence. After a successful refresh, acknowledge the new contract and explicitly run a valid request if appropriate. Confirmed access loss removes protected evidence and fences late responses.

The Integration Guide derives curl and fetch examples from published contracts. Use the file-based request example for large or multiline payloads. Replace only the operator-supplied origin and token placeholders. API-key management and production machine-to-machine qualification remain separate.

## Qualification and UX-PR09 handoff

Use the existing B5, B6, B1 and C3 disposable runtime instructions for actual approval, allocation, rollout, rollback and prediction. Mounted tests and synthetic browser captures establish interaction and identity-handling behavior. Keep exact-candidate STANDARD, FULL and SITE results separate. Carry forward UX-PR09 integrated QA and the previously recorded UX06 and UX07 browser coverage limits. [Registry](model-registry-governance.md) · [Deployment](deployment-requalification.md) · [Portal](model-service-portal.md) · [Release qualification](../deployment/release-1-final-qualification-playbook.md)
