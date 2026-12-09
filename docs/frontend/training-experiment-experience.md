# Governed Training & Experiment Experience

Training Studio supports the Data Scientist workflow from recipe selection to an exact Model Registry handoff. Management authorizes each read and mutation. The browser keeps the training draft, submission review and unresolved admission in memory. The [Studio runbook](training-experiment-studio.md) lists the API routes and disposable runtime prerequisites.

## Select inputs

Open **Training Recipes** and configure an explicitly selected version. Each card describes a runtime-discovered recipe and its approved profile. Expand the profile inventory or exact recipe details to inspect the architecture, dataset requirements, input and output schema, feature dimensions, artifacts, evaluator and evaluation policy. A profile describes eligibility. The runtime makes the admission decision.

Browse the authorized Dataset families and versions or paste a reference copied from [Dataset Workspace](dataset-workspace-experience.md). For example:

```text
kind=dataset_version dataset_id=dataset-demo version=v1 content_digest=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

The exact metadata read verifies identity and any copied digest. Check the compatibility result, then choose **Use this dataset** and select the approved resource profile. Incompatible or insufficient metadata blocks continuation. The assessment uses recorded metadata. Artifact validation runs on the backend. Changing a verified input requires a new assessment.

## Configure and review

1. Choose **Continue to configuration**. The initial draft uses the approved recipe example with the selected recipe, Dataset and profile pinned. Edit model configuration and training parameters in the shared editor. Use **Raw JSON** for nested configurations such as EBM kernels and strides. The complete wrapped `spec` is validated in either mode. Operators control the evaluation policy.
2. Choose **Continue to review**. Review the recipe, Dataset digest, architecture, profile, explicit model and training values, and any retry origin. Expand **Exact training request JSON** to inspect the actual payload. Omitted fields can receive backend defaults. The Dataset content digest stays in local verification evidence.
3. Choose **Review and submit training**, then confirm **Submit training job**. Step navigation and Back leave submission to this confirmation. A material edit closes the earlier review and requires confirmation of the current draft.

## Admission and recovery

If Training access changes during recovery preflight, restore access and explicitly recover again. Earlier readbacks cannot authorize replay.

An **HTTP 202** receipt identifies the durable job, its admitted state and any diagnostic request ID. Open the admitted job after exact immutable spec verification. Management may fill omitted defaults. Different explicitly submitted values, a different Dataset digest or an unavailable spec leave only the diagnostic link available. Execution, registration and evaluation have their own evidence.

If the outcome is uncertain, **Check existing training jobs** performs authorized reads. An empty list or a similar job leaves the original intent unresolved. **Recover training admission** reuses the original request and key after a bounded 25-second readback of the exact recipe, Dataset digest, compatible profile and any retry origin. The current session, capability, cancellation signal and replay expiry must still allow dispatch. The browser's default retention is 86,400 seconds. A conflicting key or expired window requires operator review of durable jobs and explicit local abandonment if recovery is unavailable. Abandonment affects the locally retained intent. An admitted job remains in Management. Signing out also removes session-scoped intent.

## Observe an experiment

Start, stop or explicitly resume a bounded observation window. Use **Refresh status** for a single read. Only a fresh authorized status drives job actions. Job state, execution phase and observation state have separate indicators. The immutable spec, recorded SQL heartbeat and persisted attempt table remain available within the job's authorized scope.

**Request cancellation** requires a cancellable job and current permission. After confirmation the browser sends one POST and reads authoritative status. `CANCEL_REQUESTED` is pending physical termination. `CANCELLED` confirms it. If acknowledgement is uncertain, review the fresh status and explicitly close recovery when allowed. Failed or forbidden readback leaves recovery unresolved.

For a consistent terminal job, **Configure a new job from this run** creates a draft linked by `retry_of_job_id`. Review and submit it with a new key after the original job is checked again. Automatic execution attempts and same-key admission recovery keep their existing job identity.

Select a metric from the names persisted for the current attempt. The chart uses the recorded epoch indices and finite values. Gaps remain visible and the table lists exact values. **Refresh metrics** updates that evidence. Attempt transitions clear the previous chart and table. When the API reports unknown metrics, the page states that no recorded metrics are available for the attempt.

## Handoff to UX-PR08

Once authorized readback verifies a successful job's binding against a consistent spec, **Model Registry handoff** includes exact `binding_id`, `registered_name`, `model_version` and `manifest_digest`. The link opens `/studio/models/:bindingId` within the current authority. Review persisted evaluation separately. The binding remains available for governance inspection when evidence is missing or the evaluator rejected the model. Approval, contract publication and deployment remain downstream actions with independent permissions.

## Accessibility and qualification

The active step is marked in the navigation, focus moves to the incoming step heading and confirmation returns focus to its trigger when cancelled. Use the labelled metric selector or the numeric table when inspecting values without the chart. Long identities wrap within readable regions.

Controlled frontend tests and a synthetic Chromium run can verify interactions and bounds. Run the formal `training-mvp` and integrated lifecycle profiles against actual enrolled disposable stacks to qualify training, persisted evidence and role-separated handoff. Use exact-candidate [final qualification](../deployment/release-1-final-qualification-playbook.md) for rollout decisions.
