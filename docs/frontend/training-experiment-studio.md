# Training & Experiment Studio

The Studio lets a Data Scientist review and submit an approved training intent, then inspect evidence from the durable job, its attempts and any registered model binding. The Management API owns authorization, admission, execution, registration and evaluation. [Training experience](training-experiment-experience.md) · [Frontend architecture](architecture.md) · [Dataset Workspace](dataset-workspace.md)

## Routes and permissions

| Route | Access and behavior |
| --- | --- |
| `/studio/training/recipes` | The Management `training` capability (`ml:train`) allows discovery of approved recipes and resource profiles. |
| `/studio/training/recipes/:recipeId/versions/:recipeVersion` | Reads the exact recipe version and prepares a reviewed training request. |
| `/studio/training/jobs` | Shows jobs visible to the authenticated owner or a same-tenant operator with `ml:jobs:read_all`. |
| `/studio/training/jobs/:trainingJobId` | Reads an exact visible job, including for an owner who has lost submission permission. Cancellation additionally requires `ml:cancel`. Binding and evaluation reads require `ml:model:read` (`model-registry`). |

The existing route registry validates identifiers for direct navigation and login return-to. Recipe and job reads use the existing same-origin `/mgmt` proxy. Job navigation grants no authority over another tenant's resources. [Training discovery](../../src/api/training_discovery.py) · [Job control](../../src/api/ml_http.py) · [Governance discovery](../../src/api/governance_discovery.py)

| Existing Management operation under `/api/v1` | Studio use |
| --- | --- |
| GET `/training/recipes`, `/training/recipes/{recipe_id}/versions/{version}`, `/training/resource-profiles` | Discover the admitted architecture, input and output contracts, resource profile, evaluator and policy. |
| GET `/datasets`, `/datasets/{dataset_id}/versions`, `/datasets/{dataset_id}/versions/{version}` | Browse immutable versions and verify the exact selected dataset digest. |
| GET, POST `/training/jobs` | Discover jobs with bounded continuation, state and exclusive UTC creation filters. Explicitly submit a reviewed intent. |
| GET `/training/jobs/{job_id}`, `/spec`, `/attempts`, `/metrics` | Inspect exact authorized job status, immutable spec and persisted attempt evidence. The last three suffixes extend the exact job path. |
| POST `/training/jobs/{job_id}/cancel` | Request cancellation and reread authoritative status. |
| GET `/model_registry/bindings/{binding_id}`, `/model_registry/bindings/{binding_id}/evaluation-results` | Verify registered identity and read paginated evaluation evidence for the binding. |

## Configure a run

Choose the exact recipe version. The current backend advertises `nn_classifier@1.0.0` with `mlp_v1` and `cpu-small-v1`, and `ebm_poc_replay_v1@1.0.0` with `ebm_cnn_v1` and `cpu-ebm-v1`. The discovered profile governs admission. Worker capacity and utilization are unavailable in this view. The EBM evaluation policy is operator configuration and the submission schema contains no per-job override.

Browse the dataset pages or paste the Dataset Workspace handoff. The copyable handoff contains a line in the form below. The example is synthetic.

```text
kind=dataset_version dataset_id=synthetic-ebm version=v1 content_digest=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

The Studio reads exact authorized metadata to verify the selection and any supplied digest. Select **Use this dataset** after reviewing compatibility, then explicitly select the approved resource profile. Changing the recipe or dataset requires a current assessment. MLP checks feature schema `1` and the ordered `sensor_a`, `sensor_b` features. EBM checks the advertised dataset and feature schema, stored per-sample dimensions, signal axis metadata and pad order. Missing required metadata produces an unknown assessment. Restricted upstream lineage alone does not prevent metadata-based selection. The backend validates the actual dataset artifact and admission contract.

The shared editor validates the wrapped `spec` with the exact recipe's `spec_schema`. The model and hyperparameter draft starts from `submit_example`, with authoritative recipe, dataset and profile. The EBM example typically requires validated Raw JSON for nested kernel and stride arrays. Both modes pin the recipe, dataset, schema version, architecture and profile. EBM also checks layer counts, two-dimensional kernel and stride entries, rank group size and at least one positive objective. The immutable dataset digest stays in local verification evidence and the submitted inner dataset contains only ID and version.

## Admission, recovery and observation

Complete **Select inputs**, **Configure experiment**, and **Review & submit** before confirming. Inspect **Exact training request JSON** on the review step. HTTP 202 admits a durable job. The Studio validates the returned status operation and reads the immutable spec. It checks the schema version, recipe, dataset digest, architecture, resource profile, retry origin, explicit model configuration and explicit training parameters. The backend can fill omitted defaults. A mismatch blocks normal progression and model handoff while keeping authorized job diagnostics available.

An ambiguous POST retains its captured payload and idempotency key under the authenticated shell across route changes. Recover only through an explicit action. The bounded preflight rechecks exact recipe, Dataset, compatible profile and any retry origin. Current authority and retention are checked again immediately before same-key dispatch. A rejected replay or unusable 202 leaves the original intent unresolved. Revoked access suppresses protected details, and abandonment requires confirmation after reviewing durable jobs. Signing out discards in-memory intent, so investigate durable jobs after a lost session. Deploy against the documented retention setting when qualifying recovery. [Shared mutation contracts](resource-workflow-foundation.md) · [Training operations](../ml-runbook.md)

Start, stop or resume bounded observation for a single job. Status, execution phase and observation budget are independent. `RETRY_WAIT` and `NEEDS_RECONCILIATION` remain nonterminal. The observer stops on terminal or unknown state, visibility loss or budget exhaustion. An explicit resume clears the selected status cache entry so a stale terminal result cannot stop the fresh read. Stopping observation makes no server mutation. To cancel, confirm the action on an authorized, cancellable job. The Studio sends one cancellation request without a key and immediately rereads status. `CANCEL_REQUESTED` awaits physical-stop evidence, and only `CANCELLED` confirms cancellation.

If the cancellation response is uncertain, a fresh authorized `CANCEL_REQUESTED` or `CANCELLED` status resolves recovery. For a nonterminal status or a `SUCCEEDED` or `FAILED` outcome, review the fresh status and confirm **Close recovery** to clear the local hold while leaving the original acknowledgement unknown. Another cancellation is available only for an eligible job and requires a separate confirmation. A failed or forbidden read leaves recovery unresolved.

A visible `SUCCEEDED`, `FAILED` or `CANCELLED` job can initialize a new retry draft for users with training access. The new request projects only intent fields, re-verifies the origin and dataset, and carries `retry_of_job_id` under a new key. Automatic backend attempts and replay of an unresolved admission remain independent.

## Experiment and registry evidence

The exact spec shows the resolved dataset digest, recipe, model, hyperparameters, resource profile, feature and output contracts, policy, retry origin and spec digest. Copying the experiment reference includes only its job, spec, dataset and recipe identities. The attempt table distinguishes current and historical attempts using recorded SQL timestamps. Each metrics read is tied to the observed attempt. Only recorded finite samples appear in the selector, chart and exact numeric table. Read time marks the most recent successful fetch.

Training success and policy decisions appear separately. A successful job can report a model binding ID, while the registry-capable view independently verifies the exact binding, model version and manifest digest. Persisted evaluation records must match that binding, its manifest and the job spec's dataset digest. The report digest identifies the stored report. The browser displays its allowed metric projection and recorded policy decision. It does not compute evaluations, proxy MLflow APIs or guess run links.

Copy the verified binding ID, registered name, model version and manifest digest from **Model Registry handoff** or open the verified binding directly in [Model Registry & Governance](model-registry-governance.md) (`/studio/models/:bindingId`) for contract, lineage, evaluation and explicit approval review. Training success alone does not establish policy pass, human approval or readiness for deployment.

## Runtime qualification

The isolated `training-mvp` Playwright profile uses a real EBM job through the SPA. Existing `m1`, `ebm-mvp`, `all`, `ingestion-mvp` and `dataset-build-mvp` profiles keep their existing test selection.

Supply a disposable actual Management API via the [frontend Nginx overlay](../../compose.ml.frontend.yaml), Identity, SQL, broker, running training worker, supported artifact storage, the approved EBM recipe and CPU profile, operator evaluation policy, and configured MLflow integration when enabled. Use verified Management and Gateway OpenAPI artifacts. Enroll an acceptance principal with `ml:train`, access to the exact dataset version and `ml:model:read`. Use a synthetic B3 publication or the approved ten-Lot [C2 public HTTP fixture](../ebm-public-api-acceptance.md) while its stack and dataset still exist. A separately prepared immutable dataset can qualify isolated B4. Integrated B2-to-B4 evidence requires continuity of the actual browser-produced fixture.

Set `PLAYWRIGHT_BASE_URL`, `TRAINING_TENANT`, `TRAINING_USER`, `TRAINING_PASSWORD`, `TRAINING_DATASET_ID`, `TRAINING_DATASET_VERSION` and `TRAINING_DATASET_DIGEST` privately. Optionally supply `TRAINING_EXPECTED_EVALUATION_DECISION` for a fixture with a known decision, such as `APPROVED_BY_POLICY` for a promotion-ready fixture. Keep the original evaluation policy and store only sanitized results. The test requires persisted attempts, metrics and evaluation records. It uses at most two explicit observation resumes within its overall deadline.

```bash
cd frontend
PLAYWRIGHT_E2E_PROFILE=training-mvp npx playwright test --list
PLAYWRIGHT_E2E_PROFILE=training-mvp npx playwright test
```

Source-contract tests verify the actual MLP and EBM schema through the backend recipe factory. Mounted frontend tests exercise the browser workflow with controlled HTTP responses. Formal runtime execution requires the enrolled disposable stack and is pending. [Frontend regressions](../../frontend/tests/trainingStudio.test.tsx) · [Live browser scenario](../../frontend/e2e/training-qualification.spec.ts)
