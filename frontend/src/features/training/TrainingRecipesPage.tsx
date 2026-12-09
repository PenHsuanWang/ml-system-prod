import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TrainingJobSpec, TrainingRecipe, TrainingRecipeDetail, TrainingSubmission } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { PROTECTED_RESOURCE_SCOPES as scopes, type ProtectedQueryViewState } from "../../shared/query/queryConventions";
import { createConfigDraftFromExample, type ConfigurationDraft } from "../../shared/schema/configurationSchema";
import {
  Button, ConfigSchemaEditor, ConfirmDialog, ErrorState, PageHeader, StatusIndicator,
  ResourcePicker, ResourceTable, type ResourcePickerLoadStatus,
} from "../../shared/ui";
import {
  SAFE_RESOURCE_KEY_PATTERN, formatCopyableResourceRef, verifyDatasetVersionIdentity, type DatasetVersionRef,
} from "../../shared/workflow/contextHandoff";
import { DatasetPageControls, DatasetReadState, useDatasetRead, workspacePage, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import type { TrainingAdmission } from "./trainingAdmission";
import {
  compatibleProfile, datasetCompatibility, invalidTrainingEvidence, parseDatasetHandoff,
  prepareTrainingSchema, retryDraft, validDatasetRef, validateTrainingDraft,
} from "./trainingDomain";
import "./trainingExperience.css";

const steps = ["Select inputs", "Configure experiment", "Review & submit"] as const;
type WizardStep = 1 | 2 | 3;

function useProfiles(props: DatasetWorkspaceProps, enabled: boolean) {
  return useDatasetRead(props, scopes.trainingProfiles, async options => {
    const response = await props.runtime.managementClient.listTrainingResourceProfiles(options);
    if (!Array.isArray(response.data) || response.data.some(profile =>
      !profile || !SAFE_RESOURCE_KEY_PATTERN.test(profile.resource_profile_id) || typeof profile.device !== "string" ||
      !Array.isArray(profile.recipes) || profile.recipes.some(ref => !ref || typeof ref.id !== "string" || typeof ref.version !== "string"))) {
      invalidTrainingEvidence(response);
    }
    return response.data;
  }, enabled);
}

function RecipeFacts({ recipe, detail }: { recipe: TrainingRecipe; detail?: TrainingRecipeDetail }) {
  return <dl className="ml-training-facts">
    <div><dt>Architecture</dt><dd>{recipe.architecture}</dd></div>
    <div><dt>Feature schema</dt><dd>{recipe.input_schema_version}</dd></div>
    <div><dt>Dataset schema</dt><dd>{recipe.dataset_schema_version ?? "Unavailable"}</dd></div>
    <div><dt>Resource profile</dt><dd>{recipe.resource_profile_id}</dd></div>
    <div><dt>Artifact profile</dt><dd>{recipe.artifact_profile}</dd></div>
    {detail && <>
      <div><dt>Per-sample dimensions (stored axis order)</dt><dd>{detail.feature_shape.join(" × ")}</dd></div>
      <div><dt>Output schema</dt><dd>{detail.output_schema_version}</dd></div>
      <div><dt>Evaluator</dt><dd>{detail.evaluator_version}</dd></div>
      <div><dt>Evaluation policy</dt><dd>{detail.evaluation_policy}</dd></div>
    </>}
  </dl>;
}

export function TrainingRecipesPage(props: DatasetWorkspaceProps) {
  const enabled = useCapabilities().hasCapability("management", "training");
  const recipes = useDatasetRead(props, scopes.trainingRecipes, async options => {
    const response = await props.runtime.managementClient.listTrainingRecipes(options);
    if (!Array.isArray(response.data) || response.data.some(row => !row?.recipe ||
      !SAFE_RESOURCE_KEY_PATTERN.test(row.recipe.id) || !SAFE_RESOURCE_KEY_PATTERN.test(row.recipe.version) ||
      ![row.architecture, row.input_schema_version, row.resource_profile_id, row.artifact_profile]
        .every(value => typeof value === "string" && value.length > 0) ||
      (row.dataset_schema_version !== null && typeof row.dataset_schema_version !== "string")) ||
      new Set(response.data.map(row => `${row.recipe.id}@${row.recipe.version}`)).size !== response.data.length) {
      invalidTrainingEvidence(response);
    }
    return response.data;
  }, enabled);
  const profiles = useProfiles(props, enabled);
  return <>
    <PageHeader title="Training Recipes" subtitle="Choose an approved immutable recipe version." />
    <DatasetReadState {...recipes} />
    {recipes.view.data?.length === 0 && <p>No approved training recipes were returned.</p>}
    {!!recipes.view.data?.length && (
      <ul className="ml-training-recipes" data-testid="training-recipe-cards" aria-label="Approved recipe versions">
        {recipes.view.data.map(row => (
          <li className="ml-card" key={`${row.recipe.id}@${row.recipe.version}`}>
            <h2 className="ml-card-title">{row.recipe.id} @ {row.recipe.version}</h2>
            <RecipeFacts recipe={row} />
            <AppLink className="ml-btn ml-btn-primary"
              to={`/studio/training/recipes/${row.recipe.id}/versions/${row.recipe.version}`}
              data-testid={`configure-training-${row.recipe.id}-${row.recipe.version}`}
              aria-label={`Configure training ${row.recipe.id} @ ${row.recipe.version}`}>
              Configure training
            </AppLink>
          </li>
        ))}
      </ul>
    )}
    {enabled && <details className="ml-card">
      <summary>Approved resource profiles</summary>
      <p>Profiles identify admission eligibility.</p>
      <DatasetReadState {...profiles} />
      {profiles.view.data && <ResourceTable caption="Training resource profiles" rows={profiles.view.data}
        getRowKey={profile => profile.resource_profile_id}
        columns={[
          { key: "profile", header: "Profile", render: row => row.resource_profile_id },
          { key: "device", header: "Device", render: row => row.device },
          { key: "recipes", header: "Approved recipes", render: row => row.recipes.map(ref => `${ref.id}@${ref.version}`).join(", ") },
        ]} />}
    </details>}
  </>;
}

export function TrainingRecipePage(props: DatasetWorkspaceProps & {
  recipeId: string; version: string; admission: TrainingAdmission; retry?: TrainingJobSpec | undefined;
}) {
  const { recipeId, version, retry } = props;
  const allowed = useCapabilities().hasCapability("management", "training");
  const recipe = useDatasetRead(props, { ...scopes.trainingRecipeDetail, qualifiers: [recipeId, version] },
    async options => (await props.runtime.managementClient.getTrainingRecipe(recipeId, version, options)).data, allowed);
  const profiles = useProfiles(props, allowed);
  const detail = recipe.view.data;
  const profile = detail && profiles.view.data?.find(value => compatibleProfile(value, detail));
  const prepared = useMemo(() => detail && prepareTrainingSchema(detail), [detail]);
  return <>
    {!retry && <PageHeader title="Training recipe" actions={<AppLink to="/studio/training/recipes">All recipes</AppLink>} />}
    <DatasetReadState {...recipe} />
    {detail && <>
      <section className="ml-card" data-testid="training-recipe-inspector">
        <h2 className="ml-card-title">{detail.recipe.id} @ {detail.recipe.version}</h2>
        <RecipeFacts recipe={detail} detail={detail} />
        <details><summary>Dataset requirements and request schema</summary>
          <pre className="ml-dataset-evidence">{JSON.stringify(detail.dataset_requirements, null, 2)}</pre>
          <pre className="ml-dataset-evidence">{JSON.stringify(detail.spec_schema, null, 2)}</pre>
        </details>
        {detail.evaluation_policy_configurable && <p>The operator configures evaluation policy.</p>}
      </section>
      <DatasetReadState {...profiles} />
      {prepared && !prepared.supported && <ErrorState title="Unsupported training request schema" message={prepared.reason} />}
      {profiles.view.data && prepared?.supported && <TrainingConfiguration
        key={JSON.stringify([props.session.epoch, props.session.principal?.tenant_id, props.session.principal?.user_id,
          detail, profile ?? null, retry?.job_id, retry?.spec_digest])}
        {...props} recipe={detail} profile={profile?.resource_profile_id} prepared={prepared} />}
    </>}
  </>;
}

function TrainingConfiguration(props: DatasetWorkspaceProps & {
  recipe: TrainingRecipeDetail; admission: TrainingAdmission; profile: string | undefined;
  retry?: TrainingJobSpec | undefined; prepared: ReturnType<typeof prepareTrainingSchema>;
}) {
  const { recipe, profile, retry } = props;
  const [step, setStep] = useState<WizardStep>(1);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  function goTo(next: WizardStep) {
    focusHeading.current = true;
    setStep(next);
  }
  useEffect(() => {
    if (focusHeading.current) {
      focusHeading.current = false;
      heading.current?.focus();
    }
  }, [step]);
  const [selectedProfile, setSelectedProfile] = useState("");
  const [family, setFamily] = useState("");
  const [familyOffset, setFamilyOffset] = useState(0);
  const [versionOffset, setVersionOffset] = useState(0);
  const [pasted, setPasted] = useState("");
  const [issue, setIssue] = useState("");
  const [candidate, setCandidate] = useState<DatasetVersionRef | null>(() => retry ? {
    kind: "dataset_version", dataset_id: retry.dataset.id, version: retry.dataset.version, content_digest: retry.dataset.content_digest,
  } : null);
  const [selection, setSelection] = useState<string | null>(null);
  const client = props.runtime.managementClient;
  const families = useDatasetRead(props, { ...scopes.datasets, qualifiers: [familyOffset] },
    async options => workspacePage((await client.listDatasets({ offset: familyOffset }, options)).data, familyOffset), !retry);
  const versions = useDatasetRead(props, { ...scopes.datasetVersions, qualifiers: [family, versionOffset] },
    async options => workspacePage((await client.listDatasetVersions(family, { offset: versionOffset }, options)).data, versionOffset), !!family && !retry);
  const metadata = useDatasetRead(props, {
    ...scopes.datasetMetadata, qualifiers: [candidate?.dataset_id ?? null, candidate?.version ?? null, candidate?.content_digest ?? null],
  }, async options => {
    const response = await client.getDatasetVersion(candidate!.dataset_id, candidate!.version, options);
    if (!verifyDatasetVersionIdentity(candidate!, response.data).matched) invalidTrainingEvidence(response);
    return response.data;
  }, !!candidate && validDatasetRef(candidate));

  const assessment = metadata.view.data ? datasetCompatibility(metadata.view.data, recipe) : null;
  const pin: DatasetVersionRef | null = candidate && metadata.view.data ? {
    ...candidate, content_digest: metadata.view.data.content_digest,
  } : null;
  const pinKey = pin && formatCopyableResourceRef(pin);
  const authorizedInput = pin && pinKey && selection === pinKey && assessment === "compatible" &&
    profile && selectedProfile === profile ? pin : null;
  useEffect(() => {
    if (metadata.view.kind === "forbidden" || metadata.view.kind === "not_found" ||
        metadata.view.kind === "invalid" || (assessment !== null && assessment !== "compatible")) {
      setSelection(null);
      if (step !== 1) {
        focusHeading.current = true;
        setStep(1);
      }
    }
  }, [metadata.view.kind, assessment, step]);

  function verify(reference: DatasetVersionRef) {
    if (!validDatasetRef(reference)) {
      setIssue("Choose an exact immutable dataset version.");
      return;
    }
    setSelection(null);
    setCandidate(reference);
    setIssue("");
    if (reference.dataset_id === candidate?.dataset_id && reference.version === candidate.version &&
        reference.content_digest === candidate.content_digest) metadata.refresh();
  }

  return <section className="ml-training-wizard" aria-label="Configure training">
    <nav aria-label="Training wizard steps">
      <ol className="ml-training-steps" data-testid="training-wizard-step" data-step={step}>
        {steps.map((label, index) => <li key={label} aria-current={step === index + 1 ? "step" : undefined}>
          {index + 1}. {label}
        </li>)}
      </ol>
    </nav>
    <h2 ref={heading} tabIndex={-1}>{steps[step - 1]}</h2>
    {step === 1 && <>
    <div className="ml-training-inputs">
    <section className="ml-card">
      <h3>Dataset and resource profile</h3>
      <label>Resource profile <select className="ml-input" data-testid="training-resource-profile" value={selectedProfile} onChange={event => setSelectedProfile(event.target.value)}>
        <option value="">Select resource profile</option>
        {profile && <option value={profile}>{profile}</option>}
      </select></label>
      {!profile && <p>No compatible resource profile was returned.</p>}
      {!retry && <div className="ml-dataset-actions">
        <label>Dataset handoff reference <textarea className="ml-input" data-testid="training-dataset-handoff-input" maxLength={4096} value={pasted}
          onChange={event => setPasted(event.target.value)} /></label>
        <Button variant="secondary" onClick={() => {
          const reference = parseDatasetHandoff(pasted);
          if (reference) verify(reference);
          else setIssue("Paste the exact dataset reference copied from the Dataset Workspace.");
        }}>Read dataset reference</Button>
      </div>}
      {issue && <p role="alert">{issue}</p>}
    </section>
    {candidate && <DatasetReadState {...metadata} />}
    {pin && pinKey && <section className="ml-card" data-testid="training-dataset-readback">
      <h3>Verified dataset version</h3>
      <pre className="ml-dataset-evidence">{pinKey}</pre>
      <dl className="ml-training-facts">
        <div><dt>Feature schema</dt><dd>{metadata.view.data?.feature_schema_version ?? "Unavailable"}</dd></div>
        <div><dt>Per-sample feature shape</dt><dd>{metadata.view.data?.feature_shape?.join(" × ") ?? "Unavailable"}</dd></div>
        <div><dt>Recorded training / validation / test samples</dt>
        <dd>{metadata.view.data?.samples ?
          [metadata.view.data.samples.training, metadata.view.data.samples.validation, metadata.view.data.samples.test].join(" / ") :
          "Unavailable"}</dd></div>
      </dl>
      <StatusIndicator label={`Recipe compatibility from metadata · ${assessment === "unknown" ? "Cannot be determined" : assessment}`}
        tone={assessment === "compatible" ? "ok" : "warn"} />
      <Button disabled={assessment !== "compatible" || selection === pinKey}
        onClick={() => setSelection(pinKey)}>Use this dataset</Button>
    </section>}
    </div>
    <Button variant="primary" data-testid="training-to-configure" disabled={!authorizedInput}
      onClick={() => { if (authorizedInput) goTo(2); }}>Continue to configuration</Button>
    {!retry && <ResourcePicker testId="training-dataset-families" title="Dataset families" caption="Authorized dataset families"
      status={pickerStatus(families.view)} failure={pickerFailure(families.view)} onRetry={families.refresh}
      items={families.view.data?.items ?? []} getKey={row => row.dataset_id} selectedKeys={family ? [family] : []}
      columns={[{ key: "id", header: "Dataset ID", render: row => row.dataset_id }]}
      onSelect={row => {
        if (row.dataset_id === family || !SAFE_RESOURCE_KEY_PATTERN.test(row.dataset_id)) return;
        setFamily(row.dataset_id);
        setVersionOffset(0);
        setCandidate(null);
        setSelection(null);
      }}
      paginationFooter={families.view.data && pageControls(families.view.data.continuation, familyOffset, setFamilyOffset)}
    />}
    {!retry && family && <ResourcePicker testId="training-dataset-versions" title="Dataset versions" caption={`Authorized versions of ${family}`}
      status={pickerStatus(versions.view)} failure={pickerFailure(versions.view)} onRetry={versions.refresh}
      items={versions.view.data?.items ?? []} getKey={row => row.version}
      selectedKeys={candidate?.dataset_id === family ? [candidate.version] : []}
      columns={[
        { key: "version", header: "Version", render: row => row.version },
        { key: "visibility", header: "Visibility", render: row => row.visibility },
        { key: "schema", header: "Feature schema", render: row => row.feature_schema_version ?? "Unavailable" },
      ]}
      onSelect={row => verify({ kind: "dataset_version", dataset_id: family, version: row.version, content_digest: row.content_digest })}
      paginationFooter={versions.view.data && pageControls(versions.view.data.continuation, versionOffset, setVersionOffset)}
    />}
    </>}
    {step !== 1 && !authorizedInput && <Button onClick={() => goTo(1)}>Return to inputs</Button>}
    {authorizedInput && profile &&
      <TrainingEditor key={`${pinKey}:${profile}`} {...props} dataset={authorizedInput} profile={profile} step={step} goTo={goTo} />}
  </section>;
}

function pickerStatus<T>(view: ProtectedQueryViewState<T>): ResourcePickerLoadStatus {
  switch (view.kind) {
    case "authorized": case "empty": case "unavailable": case "loading": return view.kind;
    case "unauthenticated": case "forbidden": return "forbidden";
    default: return "error";
  }
}
function pickerFailure<T>(view: ProtectedQueryViewState<T>) {
  return "failure" in view ? view.failure : null;
}
function pageControls(continuation: { kind: string; nextOffset?: number }, offset: number, onPage: (offset: number) => void) {
  return <DatasetPageControls offset={offset} next={continuation.nextOffset ?? null} onPage={onPage} />;
}

function TrainingEditor({ admission, dataset, profile, recipe, retry, prepared, step, goTo }: {
  admission: TrainingAdmission; dataset: DatasetVersionRef; profile: string;
  recipe: TrainingRecipeDetail; retry?: TrainingJobSpec | undefined;
  prepared: ReturnType<typeof prepareTrainingSchema>; step: WizardStep; goTo: (step: WizardStep) => void;
}) {
  const example = () => {
    const source = retry ? retryDraft(retry).spec : recipe.submit_example.spec;
    return createConfigDraftFromExample({
      spec: { ...source, recipe: recipe.recipe, dataset: { id: dataset.dataset_id, version: dataset.version }, resource_profile_id: profile },
      ...(retry ? { retry_of_job_id: retry.job_id } : {}),
    }, prepared.schemaIdentity);
  };
  const [draft, setDraft] = useState(example);
  const [reviewed, setReviewed] = useState<TrainingSubmission | null>(null);
  const reviewRef = useRef<TrainingSubmission | null>(null);
  useLayoutEffect(() => () => { reviewRef.current = null; }, []);
  const [submitted, setSubmitted] = useState(false);
  const checked = validateTrainingDraft(draft, prepared, recipe, dataset, profile, retry?.job_id);
  const request = checked.request;
  const canSubmit = step === 3 && !!request && !!dataset.content_digest && admission.canTrain &&
    !submitted && !admission.busy && !admission.requiresRecovery && admission.outcome.kind === "idle";

  function clearReview() {
    reviewRef.current = null;
    setReviewed(null);
  }

  function updateDraft(next: ConfigurationDraft) {
    clearReview();
    setDraft(next);
  }

  if (step === 1) return null;
  if (step === 2) return <>
    <ConfigSchemaEditor prepared={prepared} draft={draft} onDraftChange={updateDraft}
      title="Model configuration and training parameters" onResetExample={() => updateDraft(example())}
      testId="training-config" />
    {checked.error && <p role="status">{checked.error}</p>}
    <div className="ml-dataset-actions">
      <Button variant="secondary" onClick={() => { clearReview(); goTo(1); }}>Back to inputs</Button>
      <Button variant="primary" disabled={!request} data-testid="training-to-review"
        onClick={() => { if (request) goTo(3); }}>Continue to review</Button>
    </div>
  </>;

  return <>
    <section className="ml-card" data-testid="training-review">
      {request && <>
        <dl className="ml-training-facts">
          <div><dt>Recipe</dt><dd>{recipe.recipe.id}@{recipe.recipe.version}</dd></div>
          <div><dt>Dataset</dt><dd>{dataset.dataset_id}@{dataset.version}</dd></div>
          <div><dt>Architecture</dt><dd>{recipe.architecture}</dd></div>
          <div><dt>Approved profile</dt><dd>{profile}</dd></div>
          <div><dt>Evaluation policy</dt><dd>{recipe.evaluation_policy}</dd></div>
          {retry && <div><dt>Linked retry of</dt><dd>{retry.job_id}</dd></div>}
          <div className="ml-training-digest"><dt>Verified Dataset content digest</dt><dd><code>{dataset.content_digest}</code></dd></div>
        </dl>
        <details>
          <summary>Explicit model parameters</summary>
          <TrainingReviewFields fields={request.spec.model?.config ?? {}} />
        </details>
        <details>
          <summary>Explicit training parameters</summary>
          <TrainingReviewFields fields={request.spec.training ?? {}} />
        </details>
        <details>
          <summary>Exact training request JSON</summary>
          <pre className="ml-dataset-evidence" data-testid="training-preview">{JSON.stringify(request, null, 2)}</pre>
        </details>
      </>}
      <p>HTTP 202 confirms durable admission. The immutable execution specification is verified separately.</p>
      <div className="ml-dataset-actions">
        <Button variant="secondary" onClick={() => { clearReview(); goTo(2); }}>Back to configuration</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={() => {
          if (!canSubmit || !request) return;
          reviewRef.current = request;
          setReviewed(request);
        }}>Review and submit training</Button>
        {submitted && !admission.busy && !admission.requiresRecovery && <Button variant="secondary" onClick={() => {
          admission.reset();
          clearReview();
          setSubmitted(false);
          goTo(2);
        }}>Configure a distinct experiment</Button>}
      </div>
    </section>
    <ConfirmDialog open={reviewed !== null && reviewed === request && canSubmit}
      title={retry ? "Submit new job linked to the original?" : "Submit training job?"}
      description="Management will admit a job for the reviewed recipe, dataset version, resource profile and configuration."
      confirmLabel="Submit training job" onCancel={clearReview} onConfirm={() => {
        if (!canSubmit || !request || reviewRef.current !== request || !dataset.content_digest) return;
        clearReview();
        setSubmitted(true);
        void admission.submit({ request, datasetDigest: dataset.content_digest });
      }} />
  </>;
}

function TrainingReviewFields({ fields }: { fields: object }) {
  const entries = Object.entries(fields);
  return entries.length
    ? <dl className="ml-training-facts">{entries.map(([field, value]) => (
      <div key={field}><dt>{field}</dt><dd><code>{JSON.stringify(value)}</code></dd></div>
    ))}</dl>
    : <p>No explicit values. The recipe supplies defaults for omitted fields.</p>;
}
