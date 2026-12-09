import { useEffect, useRef, useState, type ReactNode } from "react";
import type { DeploymentDetail, ManagementEndpoint } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, ConfirmDialog, ErrorState, PageHeader } from "../../shared/ui";
import { verifyApprovalIdentity, verifyEvaluationIdentity } from "../../shared/workflow/contextHandoff";
import { DatasetPageControls, DatasetReadState, workspacePage, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import {
  compareEvaluationDatasetWithLineage, isValidApprovalHistoryPage, isValidBindingDetail, isValidBindingSummaryPage, isValidEvaluationPage, isValidModelLineage,
  resolveVerifiedBindingDigestFromPage, verifyDeploymentHandoffBundle, verifyPastedModelBindingHandoff,
} from "../model-registry/modelGovernanceDomain";
import { parseDeploymentHandoff, rejectDeploymentEvidence, sameGeneration, validEndpoint, type DeploymentHandoff, type DeploymentIntent } from "./deploymentDomain";
import type { DeploymentMutation } from "./deploymentMutation";
import { useDeploymentRead, useHistory, useRoute } from "./deploymentReads";
import "./deploymentExperience.css";

const rolloutSteps = ["Verify governance", "Inspect endpoint", "Review & submit"] as const;
type RolloutStep = 1 | 2 | 3;

export function DeploymentConfiguration(props: DatasetWorkspaceProps & { mutation: DeploymentMutation; canReadModel: boolean }) {
  const [text, setText] = useState("");
  const [handoff, setHandoff] = useState<DeploymentHandoff | null>(null);
  const [error, setError] = useState(false);
  const [step, setStep] = useState<RolloutStep>(1);
  const requestedStep = useRef<RolloutStep>(1);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    if (moveFocus.current) {
      moveFocus.current = false;
      stepHeading.current?.focus();
    }
  }, [step]);
  function goTo(next: RolloutStep) {
    moveFocus.current = true;
    requestedStep.current = next;
    setStep(next);
  }
  const canReviewModel = props.canReadModel && props.session.principal?.permissions.some(permission =>
    permission === "ml:model:read" || permission === "ml.model.read");
  return <>
    <PageHeader title="New rollout" actions={<AppLink to="/studio/deployments">All deployments</AppLink>} />
    {!canReviewModel ? <p>Reviewed rollout requires model-registry read access. Deployment resources remain available to authorized deployment readers.</p> : <>
      <nav aria-label="Rollout review steps">
        <ol className="ml-rollout-steps" data-testid="rollout-step" data-step={step}>
          {rolloutSteps.map((label, index) => <li key={label} aria-current={step === index + 1 ? "step" : undefined}>
            {index + 1}. {label}
          </li>)}
        </ol>
      </nav>
      <h2 ref={stepHeading} tabIndex={-1}>{rolloutSteps[step - 1]}</h2>
      {step === 1 && <section className="ml-card" data-testid="rollout-governance-input">
        <h2>Approved model reference</h2>
        <label htmlFor="deployment-handoff">Paste the Model Registry deployment handoff</label>
        <textarea className="ml-input" id="deployment-handoff" rows={5} maxLength={4096} value={text}
          onChange={event => { setText(event.target.value); setHandoff(null); setError(false); }} />
        <Button variant="secondary" onClick={() => {
          const parsed = parseDeploymentHandoff(text);
          setError(!parsed);
          setHandoff(parsed);
        }}>Read governance evidence</Button>
        {error && <p role="alert">An exact binding, evaluation and approval reference is required.</p>}
      </section>}
      {handoff && <GovernanceReview key={JSON.stringify(handoff)} {...props} handoff={handoff} step={step} goTo={goTo}
        stepCurrent={() => requestedStep.current === step} />}
    </>}
  </>;
}

function GovernanceReview(props: DatasetWorkspaceProps & {
  mutation: DeploymentMutation; handoff: DeploymentHandoff; step: RolloutStep; goTo: (step: RolloutStep) => void; stepCurrent: () => boolean;
}) {
  const { handoff, step, goTo } = props;
  const [endpoint, setEndpoint] = useState("");
  const [selectedEndpoint, setSelectedEndpoint] = useState("");
  const [lookupError, setLookupError] = useState(false);
  const [bindingOffset, setBindingOffset] = useState(0);
  const [evaluationOffset, setEvaluationOffset] = useState(0);
  const [approvalOffset, setApprovalOffset] = useState(0);
  const client = props.runtime.managementClient;
  const { binding_id: id, registered_name: name, model_version: version, manifest_digest: manifest } = handoff.binding;
  const detail = useDeploymentRead(props, { ...scopes.modelBindingDetail, qualifiers: [id] }, async options => {
    const response = await client.getModelBinding(id, options);
    if (!isValidBindingDetail(response.data, id)) rejectDeploymentEvidence(response);
    return response.data;
  });
  const summary = useDeploymentRead(props, { ...scopes.modelBindings, qualifiers: ["deployment-review", id, name, version, bindingOffset] }, async options => {
    const response = await client.listModelBindings({ registered_name: name, model_version: version, offset: bindingOffset }, options);
    const page = workspacePage(response.data, bindingOffset);
    if (!isValidBindingSummaryPage(page.items)) rejectDeploymentEvidence(response);
    return page;
  });
  const lineage = useDeploymentRead(props, { ...scopes.modelLineage, qualifiers: [id, manifest] }, async options => {
    const response = await client.getModelLineage(id, options);
    if (!isValidModelLineage(response.data, id, manifest)) rejectDeploymentEvidence(response);
    return response.data;
  });
  const evaluations = useDeploymentRead(props, { ...scopes.modelEvaluations, qualifiers: ["deployment-review", id, manifest, evaluationOffset] }, async options => {
    const response = await client.listModelEvaluationResults(id, { offset: evaluationOffset }, options);
    const page = workspacePage(response.data, evaluationOffset);
    if (!isValidEvaluationPage(page.items, { binding_id: id, manifest_digest: manifest })) rejectDeploymentEvidence(response);
    return page;
  });
  const approvals = useDeploymentRead(props, { ...scopes.modelApprovals, qualifiers: ["deployment-review", id, approvalOffset] }, async options => {
    const response = await client.listModelApprovals(id, { offset: approvalOffset }, options);
    const page = workspacePage(response.data, approvalOffset);
    if (!isValidApprovalHistoryPage(page.items, id)) rejectDeploymentEvidence(response);
    return page;
  });
  const binding = detail.view.data;
  const bindingResult = binding && summary.view.data && resolveVerifiedBindingDigestFromPage(summary.view.data.items, binding);
  const bindingDigest = bindingResult?.kind === "matched" ? bindingResult.summary.binding_digest : null;
  const evaluation = evaluations.view.data?.items.find(row => row.evaluation_id === handoff.evaluation.evaluation_id);
  const approval = approvals.view.data?.items.find(row => row.approval_id === handoff.approval.approval_id);
  // Binding, evaluation and approval always need their exact current record. Dataset lineage
  // is optional evidence, so specifically remember a mismatch when that evidence disappears.
  const datasetConflicts = props.mutation.contradictions.governanceDatasets;
  const handoffKey = JSON.stringify(handoff);
  const datasetComparison = evaluation && compareEvaluationDatasetWithLineage(evaluation, lineage.view.data);
  const bundleMatches = binding && lineage.view.data && evaluation && approval &&
    verifyPastedModelBindingHandoff(handoff.binding, binding, bindingDigest).matched &&
    verifyEvaluationIdentity(handoff.evaluation, evaluation).matched &&
    verifyApprovalIdentity(handoff.approval, approval).matched &&
    verifyDeploymentHandoffBundle({ binding, bindingDigest, evaluation, approval, lineage: lineage.view.data }).ok;
  const resolvesDataset = !!bundleMatches && datasetComparison === "matched" &&
    [detail, summary, evaluations, approvals, lineage].every(read => read.current());
  const datasetBlocked = datasetComparison === "mismatch" || (datasetConflicts.has(handoffKey) && !resolvesDataset);
  useEffect(() => {
    if (datasetComparison === "mismatch") datasetConflicts.add(handoffKey);
    if (resolvesDataset) datasetConflicts.delete(handoffKey);
  }, [datasetComparison, datasetConflicts, handoffKey, resolvesDataset]);
  const verified = bundleMatches && !datasetBlocked;
  const governanceCurrent = () => props.stepCurrent() && !!verified && (!datasetConflicts.has(handoffKey) || resolvesDataset) &&
    [detail, summary, evaluations, approvals, lineage].every(read => read.current());

  return <>
    <section className="ml-card" data-testid="rollout-governance-summary">
      <h3>Governance evidence</h3>
      <p>{name}@{version} · binding <code>{id}</code> · approval <code>{handoff.approval.approval_id}</code> for {handoff.approval.environment}</p>
      <p>Management enforces its configured environment at admission. This API does not advertise that environment.</p>
      <DatasetReadState {...detail} />
      <DatasetReadState {...summary} />
      <DatasetReadState {...lineage} />
      <DatasetReadState {...evaluations} />
      <DatasetReadState {...approvals} />
      <div className="ml-dataset-actions">
        <Button variant="secondary" onClick={() => [detail, summary, evaluations, approvals, lineage].forEach(read => read.refresh())}>Refresh governance evidence</Button>
      </div>
      {step === 1 && summary.view.data && <div><h4>Binding page</h4>
        <p>{bindingResult?.kind === "matched" ? "Exact binding found" : "Exact binding evidence unavailable on this page"}</p>
        <DatasetPageControls offset={bindingOffset} next={nextPage(summary.view.data)} onPage={setBindingOffset} /></div>}
      {step === 1 && evaluations.view.data && <div><h4>Evaluation page</h4>
        <p>{evaluation ? `${evaluation.evaluation_id} · ${evaluation.decision} · ${evaluation.policy_version}` : "Exact evaluation not on this page"}</p>
        <DatasetPageControls offset={evaluationOffset} next={nextPage(evaluations.view.data)} onPage={setEvaluationOffset} /></div>}
      {step === 1 && approvals.view.data && <div><h4>Approval page</h4>
        <p>{approval ? `${approval.approval_id} · ${approval.environment}` : "Exact approval not on this page"}</p>
        <DatasetPageControls offset={approvalOffset} next={nextPage(approvals.view.data)} onPage={setApprovalOffset} /></div>}
      {lineage.view.data && <p>Authorized lineage · {lineage.view.data.status}{!lineage.view.data.dataset && " · dataset comparison unavailable"}</p>}
      {datasetBlocked && <p role="alert">The evaluation dataset conflicts with model lineage. Read matching authorized lineage to continue.</p>}
      {verified ? <p role="status" data-testid="rollout-governance-verified">Verified binding, evaluation and approval.</p> :
        <p role="status">Deployment review requires matching, current authorized evidence.</p>}
      {step === 1 && <Button variant="primary" data-testid="rollout-to-endpoint" disabled={!governanceCurrent()}
        onClick={() => { if (governanceCurrent()) goTo(2); }}>Continue to endpoint</Button>}
    </section>
    {step === 2 && <form className="ml-card" data-testid="rollout-endpoint-form" onSubmit={event => {
      event.preventDefault();
      setLookupError(!validEndpoint(endpoint));
      setSelectedEndpoint(validEndpoint(endpoint) ? endpoint : "");
    }}>
      <label>Logical endpoint <input className="ml-input" value={endpoint} maxLength={64}
        onChange={event => { setEndpoint(event.target.value); setSelectedEndpoint(""); setLookupError(false); }} /></label>
      <Button type="submit" variant="secondary">Inspect endpoint for rollout</Button>
      {lookupError && <p role="alert">Use a lowercase endpoint identifier of up to 64 characters, starting with a letter.</p>}
    </form>}
    {step > 1 && <Button variant="secondary" onClick={() => goTo(step === 3 ? 2 : 1)}>
      {step === 3 ? "Back to endpoint" : "Back to governance"}
    </Button>}
    {step > 1 && selectedEndpoint && <DeploymentActionReview key={selectedEndpoint} {...props} endpoint={selectedEndpoint}
      {...(step === 2 ? { continueReview: () => goTo(3) } : {})}
      source={{ kind: "create", governance: handoff, readCurrent: governanceCurrent, evidence: verified ? {
        evaluation, approval, lineage: lineage.view.data,
      } : null }} />}
  </>;
}

type ReviewSource =
  | { kind: "create"; governance: DeploymentHandoff; evidence: unknown; readCurrent: () => boolean }
  | { kind: "rollback"; target: DeploymentDetail; readCurrent: () => boolean };

export function DeploymentActionReview(props: DatasetWorkspaceProps & {
  mutation: DeploymentMutation; endpoint: string; source: ReviewSource; continueReview?: () => void;
}) {
  const { mutation, session, source, endpoint, continueReview } = props;
  const [review, setReview] = useState<string | null>(null);
  const [targetOffset, setTargetOffset] = useState(0);
  const selectedOffset = useRef(0);
  const create = source.kind === "create";
  const route = useRoute(props, endpoint, true, create);
  const history = useHistory(props, endpoint, 0, true, create);
  const currentRoute = route.view.data?.record;
  const page = history.view.data?.record;
  const rows = page?.items ?? [];
  const target = source.kind === "rollback" ? source.target : null;
  const browsingHistory = !!target && targetOffset > 0;
  const historicalPage = useHistory(props, browsingHistory ? endpoint : "", targetOffset, browsingHistory);
  const targetPage = targetOffset === 0 ? page : historicalPage.view.data?.record;
  const targetRow = targetPage?.items.find(row => row.deployment_id === target?.deployment_id);
  const activeRow = rows.find(row => row.deployment_id === currentRoute?.deployment_id);
  const baseCurrent = () => route.current() && history.current() && source.readCurrent() &&
    selectedOffset.current === targetOffset && (targetOffset === 0 || historicalPage.current());
  const replacesActive = currentRoute?.route_state === "active" && currentRoute.deployment_id !== target?.deployment_id;
  const redeploysUnassigned = currentRoute?.route_state === "unassigned";
  const canReview = !!session.principal && mutation.canDeploy && !mutation.blocked && baseCurrent() &&
    currentRoute !== undefined && page !== undefined && (currentRoute === null) === (page === null) &&
    currentRoute?.route_state !== "inconsistent" &&
    rows.every(row => row.route_revision === currentRoute?.route_revision) &&
    (!activeRow || activeRow.routed && activeRow.generation === currentRoute?.generation &&
      activeRow.model_binding_id === currentRoute.model_binding_id && activeRow.approval_id === currentRoute.approval_id &&
      activeRow.registered_name === currentRoute.registered_name && activeRow.model_version === currentRoute.model_version &&
      activeRow.manifest_digest === currentRoute.manifest_digest && activeRow.environment === currentRoute.environment) &&
    rows.every(row => !row.routed || row.deployment_id === currentRoute?.deployment_id) &&
    (!target || (replacesActive || redeploysUnassigned) && !!targetRow &&
      sameGeneration(targetRow, target) && targetPage?.items.every(row =>
        row.route_revision === currentRoute.route_revision && (!row.routed || row.deployment_id === currentRoute.deployment_id)));
  const intent: DeploymentIntent | null = canReview && session.principal ? {
    kind: source.kind, endpointId: endpoint,
    bindingId: source.kind === "create" ? source.governance.binding.binding_id : source.target.model_binding_id,
    approvalId: source.kind === "create" ? source.governance.approval.approval_id : source.target.approval_id,
    ...(source.kind === "create" ? { governance: source.governance } : { historicalId: source.target.deployment_id }),
    routeRevision: currentRoute?.route_revision ?? null,
    knownIds: [...new Set([...rows, ...(targetPage?.items ?? [])].map(row => row.deployment_id))],
    newestObserved: Math.max(rows[0]?.generation ?? 0, currentRoute?.generation ?? 0, target?.generation ?? 0) || null,
    epoch: session.epoch, tenantId: session.principal.tenant_id, actorId: session.principal.user_id,
  } : null;
  const fingerprint = intent ? JSON.stringify([intent, currentRoute, page, targetRow, source.kind === "create" ? source.evidence : source.target]) : null;
  const reviewCurrent = !continueReview && review !== null && review === fingerprint;
  useEffect(() => { if (!reviewCurrent) setReview(null); }, [reviewCurrent]);

  return <section className="ml-card" data-testid="deployment-action-review">
    <h3>{continueReview ? "Endpoint inspection" : create ? "Rollout review" : "Historical rollback review"} · {endpoint}</h3>
    <DatasetReadState {...route} />
    <DatasetReadState {...history} />
    {currentRoute === null && <p>Management returned no visible assignment for this endpoint. Admission determines whether it can be used.</p>}
    {currentRoute && <RouteSummary route={currentRoute} />}
    {page && <details>
      <summary>Recorded generation history</summary>
      <p>Loaded history page · {rows.length} generations. <AppLink to={`/studio/deployments/endpoints/${endpoint}`}>Endpoint history</AppLink></p>
      {rows.length > 0 && <ul>{rows.map(row => <li key={row.deployment_id}>
        Generation {row.generation} · {row.deployment_id} · {row.registered_name}@{row.model_version} · {row.state}
      </li>)}</ul>}
    </details>}
    {source.kind === "create" && !continueReview && <dl className="ml-rollout-facts">
      <div><dt>Binding</dt><dd><code>{source.governance.binding.binding_id}</code></dd></div>
      <div><dt>Approved model</dt><dd>{source.governance.binding.registered_name}@{source.governance.binding.model_version}</dd></div>
      <div><dt>Approval</dt><dd><code>{source.governance.approval.approval_id}</code> · {source.governance.approval.environment}</dd></div>
      <div><dt>Evaluation</dt><dd><code>{source.governance.evaluation.evaluation_id}</code></dd></div>
    </dl>}
    {target && <>
      {targetOffset > 0 && <DatasetReadState {...historicalPage} />}
      <p>Historical target {target.deployment_id} · generation {target.generation} · binding {target.model_binding_id}, approval {target.approval_id}.</p>
      {targetRow && <p>Fixed model {targetRow.registered_name}@{targetRow.model_version} · manifest <code>{targetRow.manifest_digest}</code></p>}
      {!targetRow && <p>Find the exact historical target on an authorized history page before confirming.</p>}
      {targetPage && <DatasetPageControls offset={targetOffset} next={nextPage(targetPage)} onPage={next => {
        selectedOffset.current = next;
        setTargetOffset(next);
        setReview(null);
      }} />}
      {replacesActive && <p>Replacement of the currently assigned generation.</p>}
      {redeploysUnassigned && <p>Historical redeployment to an unassigned endpoint.</p>}
    </>}
    {!intent && <p role="status">Review needs current, consistent endpoint and history evidence and permission to submit.</p>}
    <div className="ml-dataset-actions">
      <Button variant="secondary" onClick={() => {
        setReview(null); route.refresh(); history.refresh();
        if (targetOffset > 0) historicalPage.refresh();
      }}>Refresh endpoint and history</Button>
      {continueReview ? <Button disabled={!intent} data-testid="rollout-to-review"
        onClick={() => { if (intent && baseCurrent()) continueReview(); }}>Continue to review</Button> :
      <Button disabled={!intent} onClick={() => { if (baseCurrent()) setReview(fingerprint); }}>
        {create ? "Review rollout" : "Review rollback"}
      </Button>}
    </div>
    <ConfirmDialog open={reviewCurrent} title={create ? "Request this rollout?" : redeploysUnassigned
      ? "Redeploy the historical model to this unassigned endpoint?" : "Replace the current assignment with a new generation?"}
      confirmLabel={create ? "Submit rollout" : "Submit rollback"}
      description={intent ? `Endpoint ${endpoint}, binding ${intent.bindingId}, approval ${intent.approvalId}. ${intent.historicalId ? `Historical deployment ${intent.historicalId}. ` : ""}An accepted request allocates a generation. Management checks environment, capacity and qualification.` : ""}
      onCancel={() => setReview(null)} onConfirm={() => {
        setReview(null);
        if (reviewCurrent && baseCurrent() && intent) void mutation.submit(intent);
      }} />
  </section>;
}

export function nextPage(page: { continuation: { kind: string; nextOffset?: number } }) {
  return page.continuation.kind === "offset" ? page.continuation.nextOffset ?? null : null;
}

export function RouteSummary({ route, children }: { route: ManagementEndpoint; children?: ReactNode }) {
  return <div data-testid="deployment-route-assignment">
    <p>SQL route · {route.route_state} · revision {route.route_revision}. Runtime readiness · unknown.</p>
    {route.route_state === "inconsistent" && <ErrorState title="Inconsistent SQL assignment" message="Management withheld assignment identities." />}
    {route.route_state === "active" && <p>
      Generation {route.generation} · deployment <AppLink to={`/studio/deployments/${route.deployment_id}`}>{route.deployment_id}</AppLink>
      {" · "}{route.registered_name}@{route.model_version} · binding {route.model_binding_id} · approval {route.approval_id} ({route.environment})
    </p>}
    {route.route_state === "active" && <p>Manifest digest <code>{route.manifest_digest}</code></p>}
    {children}
  </div>;
}
