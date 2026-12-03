import { useMemo, useState } from "react";
import type { TrainingJobSpec, TrainingRecipeDetail } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { PROTECTED_RESOURCE_SCOPES as scopes, type ProtectedQueryViewState } from "../../shared/query/queryConventions";
import { createConfigDraftFromExample } from "../../shared/schema/configurationSchema";
import {
  Button, ConfigSchemaEditor, ConfirmDialog, PageHeader, ResourceDetailLayout,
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

function useProfiles(props: DatasetWorkspaceProps) {
  return useDatasetRead(props, scopes.trainingProfiles, async options => {
    const response = await props.runtime.managementClient.listTrainingResourceProfiles(options);
    if (!Array.isArray(response.data) || response.data.some(profile =>
      !profile || !SAFE_RESOURCE_KEY_PATTERN.test(profile.resource_profile_id) || typeof profile.device !== "string" ||
      !Array.isArray(profile.recipes) || profile.recipes.some(ref => !ref || typeof ref.id !== "string" || typeof ref.version !== "string"))) {
      invalidTrainingEvidence(response);
    }
    return response.data;
  });
}

export function TrainingRecipesPage(props: DatasetWorkspaceProps) {
  const recipes = useDatasetRead(props, scopes.trainingRecipes, async options => {
    const response = await props.runtime.managementClient.listTrainingRecipes(options);
    if (!Array.isArray(response.data) || response.data.some(row => !row?.recipe ||
      !SAFE_RESOURCE_KEY_PATTERN.test(row.recipe.id) || !SAFE_RESOURCE_KEY_PATTERN.test(row.recipe.version))) {
      invalidTrainingEvidence(response);
    }
    return response.data;
  });
  const profiles = useProfiles(props);
  return <>
    <PageHeader title="Training Recipes" subtitle="Choose an approved recipe version and configure a training run." />
    <DatasetReadState {...recipes} />
    {recipes.view.data && <ResourceTable caption="Approved training recipes" rows={recipes.view.data}
      getRowKey={row => `${row.recipe.id}@${row.recipe.version}`}
      columns={[
        { key: "recipe", header: "Recipe version", render: row => <AppLink to={`/studio/training/recipes/${row.recipe.id}/versions/${row.recipe.version}`}>{row.recipe.id} @ {row.recipe.version}</AppLink> },
        { key: "architecture", header: "Architecture", render: row => row.architecture },
        { key: "input", header: "Feature schema", render: row => row.input_schema_version },
        { key: "dataset", header: "Dataset schema", render: row => row.dataset_schema_version ?? "Unavailable" },
        { key: "resource", header: "Resource profile", render: row => row.resource_profile_id },
        { key: "artifact", header: "Artifact profile", render: row => row.artifact_profile },
      ]} />}
    <section className="ml-card">
      <h2>Resource profiles</h2>
      <p>Profiles control training admission. Worker capacity and queue health are unavailable here.</p>
      <DatasetReadState {...profiles} />
      {profiles.view.data && <ResourceTable caption="Training resource profiles" rows={profiles.view.data}
        getRowKey={profile => profile.resource_profile_id}
        columns={[
          { key: "profile", header: "Profile", render: row => row.resource_profile_id },
          { key: "device", header: "Device", render: row => row.device },
          { key: "recipes", header: "Approved recipes", render: row => row.recipes.map(ref => `${ref.id}@${ref.version}`).join(", ") },
        ]} />}
    </section>
  </>;
}

export function TrainingRecipePage(props: DatasetWorkspaceProps & {
  recipeId: string; version: string; admission: TrainingAdmission; retry?: TrainingJobSpec | undefined;
}) {
  const { recipeId, version, retry } = props;
  const recipe = useDatasetRead(props, { ...scopes.trainingRecipeDetail, qualifiers: [recipeId, version] },
    async options => (await props.runtime.managementClient.getTrainingRecipe(recipeId, version, options)).data);
  const profiles = useProfiles(props);
  const detail = recipe.view.data;
  return <>
    {!retry && <PageHeader title="Training recipe" actions={<AppLink to="/studio/training/recipes">All recipes</AppLink>} />}
    <DatasetReadState {...recipe} />
    {detail && <>
      <ResourceDetailLayout title={`${detail.recipe.id} @ ${detail.recipe.version}`} metadata={[
        { label: "Architecture", value: detail.architecture },
        { label: "Feature schema", value: detail.input_schema_version },
        { label: "Dataset schema", value: detail.dataset_schema_version ?? "Unavailable" },
        { label: "Dataset requirements", value: <pre className="ml-dataset-evidence">{JSON.stringify(detail.dataset_requirements, null, 2)}</pre> },
        { label: "Per-sample feature shape (stored axis order)", value: detail.feature_shape.join(" × ") },
        { label: "Artifact profile", value: detail.artifact_profile },
        { label: "Output schema", value: detail.output_schema_version },
        { label: "Evaluator", value: detail.evaluator_version },
        { label: "Evaluation policy", value: detail.evaluation_policy },
      ]} />
      {detail.evaluation_policy_configurable && <p>Evaluation policy is configured by the operator. The training request cannot override it.</p>}
      <DatasetReadState {...profiles} />
      {profiles.view.data && <TrainingConfiguration key={`${recipeId}@${version}:${retry?.job_id ?? ""}`}
        {...props} recipe={detail} profile={profiles.view.data.find(value => compatibleProfile(value, detail))?.resource_profile_id} />}
    </>}
  </>;
}

function TrainingConfiguration(props: DatasetWorkspaceProps & {
  recipe: TrainingRecipeDetail; admission: TrainingAdmission; profile: string | undefined; retry?: TrainingJobSpec | undefined;
}) {
  const { recipe, profile, retry } = props;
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

  return <>
    <section className="ml-card">
      <h2>Training inputs</h2>
      <label>Resource profile <select className="ml-input" value={selectedProfile} onChange={event => setSelectedProfile(event.target.value)}>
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
    {candidate && <DatasetReadState {...metadata} />}
    {pin && pinKey && <section className="ml-card" data-testid="training-dataset-readback">
      <h2>Verified dataset version</h2>
      <pre className="ml-dataset-evidence">{pinKey}</pre>
      <dl>
        <dt>Feature schema</dt><dd>{metadata.view.data?.feature_schema_version ?? "Unavailable"}</dd>
        <dt>Per-sample feature shape</dt><dd>{metadata.view.data?.feature_shape?.join(" × ") ?? "Unavailable"}</dd>
        <dt>Recorded training / validation / test samples</dt>
        <dd>{metadata.view.data?.samples ?
          [metadata.view.data.samples.training, metadata.view.data.samples.validation, metadata.view.data.samples.test].join(" / ") :
          "Unavailable"}</dd>
      </dl>
      <p>Recipe compatibility from metadata · {assessment === "unknown" ? "Cannot be determined" : assessment}</p>
      <Button disabled={assessment !== "compatible" || selection === pinKey}
        onClick={() => setSelection(pinKey)}>Use this dataset</Button>
    </section>}
    {pin && pinKey && selection === pinKey && assessment === "compatible" && profile && selectedProfile === profile &&
      <TrainingEditor key={`${pinKey}:${profile}`} {...props} dataset={pin} profile={profile} />}
  </>;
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

function TrainingEditor({ admission, dataset, profile, recipe, retry }: {
  admission: TrainingAdmission; dataset: DatasetVersionRef; profile: string;
  recipe: TrainingRecipeDetail; retry?: TrainingJobSpec | undefined;
}) {
  const prepared = useMemo(() => prepareTrainingSchema(recipe), [recipe]);
  const example = () => {
    const source = retry ? retryDraft(retry).spec : recipe.submit_example.spec;
    return createConfigDraftFromExample({
      spec: { ...source, recipe: recipe.recipe, dataset: { id: dataset.dataset_id, version: dataset.version }, resource_profile_id: profile },
      ...(retry ? { retry_of_job_id: retry.job_id } : {}),
    }, prepared.schemaIdentity);
  };
  const [draft, setDraft] = useState(example);
  const [reviewing, setReviewing] = useState(false);
  const checked = validateTrainingDraft(draft, prepared, recipe, dataset, profile, retry?.job_id);
  const canSubmit = !!checked.request && !!dataset.content_digest && admission.canTrain && !admission.busy && !admission.requiresRecovery;
  return <>
    <ConfigSchemaEditor prepared={prepared} draft={draft} onDraftChange={setDraft}
      title="Configure training" onResetExample={() => setDraft(example())} testId="training-config" />
    <section className="ml-card">
      <h2>Review training request</h2>
      {checked.error && <p>{checked.error}</p>}
      {checked.request && <pre className="ml-dataset-evidence" data-testid="training-preview">{JSON.stringify(checked.request, null, 2)}</pre>}
      <Button disabled={!canSubmit} onClick={() => setReviewing(true)}>Review and submit training</Button>
    </section>
    <ConfirmDialog open={reviewing && canSubmit} title={retry ? "Submit new job linked to the original?" : "Submit training job?"}
      description="Management will admit a job for the reviewed recipe, dataset version, resource profile and configuration."
      confirmLabel="Submit training job" onCancel={() => setReviewing(false)} onConfirm={() => {
        if (!canSubmit || !checked.request || !dataset.content_digest) return;
        setReviewing(false);
        void admission.submit({ request: checked.request, datasetDigest: dataset.content_digest });
      }} />
  </>;
}
