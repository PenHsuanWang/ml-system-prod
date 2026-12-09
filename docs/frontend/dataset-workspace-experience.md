# Governed Dataset Workspace Experience

Use **Dataset Builders** to select a published builder version, **Build Jobs** to observe durable execution, and **Datasets** to inspect immutable versions and provenance. [Routes, permissions, and runtime qualification](dataset-workspace.md)

## Select and verify inputs

Each card identifies a distinct builder ID, version, input row contract, and output schema. Opening a card reads that exact version. Its inspector adds required roles, per-sample output dimensions, schema support, aggregate limits, and the runtime request schema. An unsupported schema disables configuration.

1. **Assign inputs.** Choose a role explicitly for each published snapshot. Use the bounded picker or paste the `snapshot_id` and `manifest_digest` copied from Raw Snapshot Detail. A role can contain several distinct snapshots. Duplicate IDs across roles, missing roles, incompatible storage metadata, and exceeded limits block the request.
2. Click **Verify selected inputs**. The browser reads each exact authorized snapshot and compares its ID and manifest digest. It checks format, storage schema, and actual byte and record totals against the exact builder version. This verifies metadata. The worker checks the row contract and performs the transformation.
3. Continue to **Configure dataset**. Enter an explicit Dataset ID and version and fill the configuration supplied by the runtime schema. The structured and JSON editors validate the same complete request. `dataset-demo` and `latest` are reserved Dataset IDs. `latest` is also a reserved version. Changes to input references require fresh verification in Assign inputs. Back navigation retains the draft.
4. Continue to **Review & submit**. Check the builder, immutable output identity, covered roles, verified totals, and configuration. **Exact build request JSON** exposes the validated request. Confirm **Submit build job** to dispatch. Navigation and configuration do not create jobs.

## Admission and observation

If Dataset Build or Snapshot Read access changes during replay verification, restore access and explicitly recover again. The new attempt rereads the exact builder and snapshots before using the original request and key.

HTTP 202 confirms durable job admission. The receipt shows the exact job, target version, and observed state. **Open admitted build job** leads to authorized status observation.

If the request outcome is uncertain, the authenticated shell retains the original request and key in memory across Studio navigation. **Check existing build jobs** reads the visible collection. An empty collection or a similar job cannot resolve the original request. **Recover original admission** rechecks the original builder, its limits, and every pinned input before an explicit same-key replay. A denial keeps the intent unresolved, and a key conflict blocks replay. **Review abandonment** explains the consequences before the user can discard the local intent. Abandonment does not cancel the job or roll back publication. Logout or a principal change clears this session-scoped state.

The job detail supports bounded Start, Stop, and Resume, plus a one-shot status refresh. Stopping observation leaves the backend job running. There is no build cancellation operation. Owners with appropriate read access can still inspect their jobs after losing submission permission. The backend also enforces authorized same-tenant operator visibility.

## Publication, lineage, and Training

Only authorized `SUCCEEDED` status allows result retrieval. The result must identify the exact job and target version. The browser independently reads that version and matches its content digest, then checks lineage and the receipt digest where applicable.

Dataset families show the matching version count under the active filters. Versions remain ordered by the backend and are selected explicitly. Metadata displays stored sample dimensions, available feature metadata and split counts, and Unavailable for absent fields. The lineage view distinguishes complete, restricted, incomplete, pending, unavailable, and inconsistent evidence. Receipt v1 shows the inputs, configuration, and policies. Receipt v2 also shows the actual native transformation identity, policy, canonical digest, and counts. Restricted lineage removes the prior receipt details. Incomplete lineage shows the provided reason.

**Copy Sanitized Reference** transfers the exact Dataset ID, version, and **content digest**. Matching restricted or incomplete lineage can authorize this reference. Pending, unavailable, or inconsistent lineage suppresses the action. A change in dataset, session, or lineage scopes clipboard feedback to the current view. **Open Training Recipes** also requires the existing Training route capability. Training independently verifies the pasted reference and controls recipe choice and submission. This reference is the handoff to UX-PR07. [Training Workspace](training-experiment-studio.md)

## Accessibility and qualification

The step list identifies the current step with text and `aria-current`. Step navigation focuses its heading. Roles and inputs have visible labels, verification has explicit status text, and submission uses the existing focus-managed dialog. Use the mounted Dataset Workspace tests and synthetic Chromium to check the interaction and layout. Run the existing `dataset-build-mvp` and C3 profiles against a disposable, authorized runtime for actual workload qualification. The existing release workflow defines the required candidate provenance and separate site evidence. [Dataset Build runtime procedure](dataset-workspace.md#integration-and-verification) · [Release qualification](../deployment/release-1-final-qualification-playbook.md)
