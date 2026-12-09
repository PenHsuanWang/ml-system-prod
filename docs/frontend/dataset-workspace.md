# Dataset Workspace

Management Studio's Dataset Engineering area provides three entry points. **Datasets** opens immutable family, version and lineage metadata. **Dataset Builders** opens an approved builder version and its three-step wizard. **Dataset Build Jobs** lists visible durable jobs and opens a separately observed job. Publication, transformation and training eligibility remain backend decisions.

| UI route | Management operations under `/mgmt/api/v1` | Authorization |
| --- | --- | --- |
| `/studio/datasets` | `GET /datasets` | `dataset-read` via `ml:train` or `ml:dataset:read` |
| `/studio/datasets/:datasetId/versions` | `GET /datasets/{dataset_id}/versions` | Dataset read, subject to tenant/public visibility and backend shadow rules |
| `/studio/datasets/:datasetId/versions/:datasetVersion` | `GET /datasets/{dataset_id}/versions/{version}` and `/lineage` | Dataset read. Complete lineage additionally requires access to its input snapshots. |
| `/studio/builders` | `GET /datasets/builders` | Advertised `dataset-build` via `ml:dataset:manage` |
| `/studio/builders/:builderId/versions/:builderVersion` | `GET /datasets/builders/{builder_id}/versions/{version}`, `GET /ingestion/snapshots`, `GET /ingestion/snapshots/{snapshot_id}`, `POST /datasets/build-jobs` | Builder discovery and submission require `dataset-build`. Snapshot selection and submission also require `snapshot-read` and access to every input. |
| `/studio/dataset-builds` | `GET /datasets/build-jobs` | Owner, or same-tenant `ml:jobs:read_all`; enforced by the backend |
| `/studio/dataset-builds/:buildJobId` | `GET /datasets/build-jobs/{job_id}` and `/result` | Same job visibility. Dataset metadata and lineage require their own authorized reads. |

The Route Registry and login return-to allowlist validate the same paths. Dataset ID and version use the 64-character `DatasetKey` contract. The browser resolves advertised build status, result, and dataset links against the exact expected Management operation and identity. It displays no storage paths or raw artifact links. Prediction-only principals receive the existing restricted experience for dataset and builder routes. Job routes remain available for authenticated owner readback even when a principal has lost submission permission. An account with the build grant sees an unavailable state if its deployment does not advertise Dataset Build.

## Browse and configure

The [Dataset Workspace experience guide](dataset-workspace-experience.md) describes the updated Builder Cards and wizard. Assign roles and verify published inputs, configure the Dataset version, then review the exact validated request and confirm admission.

- Dataset family filters accept an exact family ID and exclusive UTC creation bounds. Version lists are lexically ordered. Visibility and shadowing come from Management. Collection requests use explicit continuation offsets, limit 25 by default, API maximum limit 100 and maximum offset 1,000,000. A later empty page retains navigation. Counts shown for a family can reflect the active time filter.
- Builder discovery is unpaginated. Select `ebm-dataset-builder@1.0.0` for `ebm-raw-input-v1` rows or `@2.0.0` for `ebm-native-row-v1` rows. Both versions expose per-sample output shape, required input roles `fdc` and `wafer`, and limits. The worker performs native transformation. A builder change starts a fresh draft under the newly selected version. Previously copied snapshot references may be reassigned and verified explicitly.
- The published snapshot picker and B2 paste path both create an unverified `RawSnapshotRef`. Choose the role before adding each reference. The format and storage schema on published metadata are `jsonl` and `raw-json-object-v1` for both builders. These describe the outer stored payload, while the builder advertises the inner row contract. The browser verifies exact snapshot ID and manifest digest with authorized detail reads. It does not infer roles or row semantics from source names. Multiple distinct snapshots per role are supported. Missing roles, duplicate IDs, incompatible metadata, and limits from the exact builder version block the request.
- The verified summary checks aggregate snapshot count, byte count, and record count. For the current EBM profiles the backend publishes a maximum of 32 inputs, 16 MiB, and 8,192 canonical or 50,000 native records. Native worker limits for row size, trace groups, observations and assembly are displayed as provided. Content validity remains a worker check.
- The structured editor is generated from the runtime request schema for dataset identity and configuration fields. The picker owns the structured input array and builder selection pins both builder fields. The structured presentation projects those separately managed fields out of the form, while strict Ajv compiles and validates the original full schema in direct mode. Raw JSON uses that same schema, response version, readback and budget checks. Both editor modes reject the reserved dataset IDs `dataset-demo` and `latest` and the reserved version `latest`. Editing the inputs in JSON clears their previous verification. The illustrative request does not initialize snapshot IDs, digests or dataset identity in a new draft.

## Submit and recover

On Review & submit, expand Exact build request JSON when you need the canonical request. Confirm Submit build job to explicitly dispatch. The existing `dataset_build.submit` mutation policy captures the immutable payload and supplies an `Idempotency-Key`. A verified HTTP 202 is durable job admission. Unknown transport outcome or an unusable post-dispatch response leaves the original key and payload available for explicit recovery.

The authenticated shell owns the A2 `useSafeMutation` instance for the current session and principal. The builder form can unmount, change builder, or discard its draft without clearing that controller. An unresolved intent blocks a new submission. Recovery validates fresh access to the original version and pinned inputs before an explicit same-key replay. A rejected recovery retains the original unresolved intent. The UI does not display a rejected recovery's protected payload or key. A key conflict requires investigation of the durable job collection; the existing mutation controller prevents reuse of a key explicitly reported conflicted. Abandoning recovery requires confirmation and only drops the local intent. Logout, epoch or principal change fences completion and clears state. All of this is memory-only.

## Observe and verify

Observe a single job from its detail page. Start, Stop, and Resume control UI observation. `QUEUED` includes retry wait, `RUNNING` is active, and `SUCCEEDED` and `FAILED` are terminal. The bounded observation policy surfaces elapsed budget, last authorized observation time and available request ID. Stopping observation does not cancel a dataset build. Job admission refreshes the job collection only.

Only an authorized `SUCCEEDED` status unlocks result lookup. Match job ID, exact target dataset/version, content digest, receipt digest, and the advertised operation. Fetch the exact version metadata independently before enabling its handoff. Verified publication invalidates dataset family and version collections. Metadata displays nullable feature and split fields as Unavailable, and shape as per-sample dimensions in stored order.

Complete lineage must match the metadata's dataset identity and, when observed from a build, the build result's receipt digest. It displays exact source references, input roles, source revisions, content/configuration digests, counts, configuration and feature/split policies. Receipt v2 also exposes the backend's native transformation identity, quality policy, canonical digest, and actual transformation counts. Receipt v1 has no transformation section. Restricted lineage shows `input_access_required` and discards visible receipt details. Incomplete lineage shows the backend reason, such as `legacy_metadata_missing` or `receipt_integrity_failed`. Metadata, complete lineage, and runtime artifact readiness describe different facts.

The Training Workspace handoff copies the authorized exact `dataset_id`, `version`, and dataset `content_digest`. It does not carry the receipt digest as content identity. The handoff becomes available after a lineage response matches the dataset identity. Matching restricted or incomplete lineage permits copying the reference. Pending, unavailable, or inconsistent lineage leaves the metadata visible and the handoff unavailable. With the Training route capability, open [Training Recipes](training-experiment-studio.md), select a recipe version and paste the copied reference for fresh dataset verification. Any training submission is reviewed and confirmed in Training Studio.

## Integration and verification

[Dataset workspace sources](../../frontend/src/features/datasets) compose A2's `ResourcePicker`, `ConfigSchemaEditor`, protected query conventions, `useSafeMutation`, `useBoundedJobObservation` with `DATASET_BUILD_OBSERVATION_POLICY`, immutable resource validators, `RoleHandoffCard`, and sanitized diagnostics. The authenticated shell owns admission and recovery. The feature-local wizard owns the draft, role assignments, verification, and review. Both the direct version route and verified build-result view use the same metadata and lineage panel.

For the formal browser case, use real Management and Gateway/OpenAPI, the existing [Nginx overlay](../../compose.ml.frontend.yaml), SQL and Identity, the [Dataset Build Worker overlay](../../compose.ml.dataset-build.yaml) and its existing shared immutable filesystem. Use a disposable tenant with builder, dataset, and input grants for the end-to-end test. Provision separate read-only, restricted-lineage and same-tenant operator principals for additional authorization qualification. Preserve snapshot IDs and digests from B2 browser ingestion or the [C2 public HTTP fixture](../ebm-public-api-acceptance.md); a separately provisioned pair demonstrates B3 only.

Run the dedicated Playwright profile against that isolated Web origin.

```bash
cd frontend
PLAYWRIGHT_E2E_PROFILE=dataset-build-mvp npm run test:e2e
```

Set `PLAYWRIGHT_BASE_URL`, `DATASET_BUILD_TENANT`, `DATASET_BUILD_USER`, `DATASET_BUILD_PASSWORD`, `DATASET_BUILD_BUILDER_VERSION`, `DATASET_BUILD_DATASET_ID`, `DATASET_BUILD_DATASET_VERSION`, `DATASET_BUILD_RECIPE_ID`, and `DATASET_BUILD_SEGMENT_ID`. Set each of `DATASET_BUILD_FDC_SNAPSHOT` and `DATASET_BUILD_WAFER_SNAPSHOT` to its exact `snapshot_id:manifest_digest` pair, visible on the first bounded snapshot page of the disposable tenant. Use a fresh immutable output version on each qualification run. Supply credentials privately. Missing fixtures fail the selected case. If the observation budget expires, the scenario explicitly resumes once within its overall deadline. The M1, EBM Portal, combined and ingestion profiles retain their scope.

The repository tests cover mounted React lifecycle and actual backend API contracts independently. Formal Compose/Nginx browser acceptance and release-provenance OpenAPI remain pending against the isolated runtime. No dataset mutation, artifact download, upload, build cancellation, or automatic training is provided.
