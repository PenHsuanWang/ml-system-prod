import { useEffect, useRef, useState } from "react";
import type { TrainingJobDetailResponse, TrainingJobSpec, TrainingJobSummary } from "../../api/management/client";
import { useQueryClient } from "@tanstack/react-query";
import type { InterpretedPage } from "../../shared/pagination/pagination";
import { AppLink } from "../../app/router";
import { TransportError } from "../../api/transport/httpClient";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { TRAINING_JOB_OBSERVATION_POLICY, classifyObservationState } from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import { PROTECTED_RESOURCE_SCOPES as scopes, buildScopedProtectedQueryKey } from "../../shared/query/queryConventions";
import { Button, ConfirmDialog, DiagnosticReference, ErrorState, PageHeader, ResourceTable } from "../../shared/ui";
import { SAFE_RESOURCE_KEY_PATTERN, SAFE_SHA256_DIGEST_PATTERN } from "../../shared/workflow/contextHandoff";
import {
  DatasetFilters, DatasetPageControls, DatasetReadState, useDatasetRead, useDatasetWindow, utc, workspacePage, type DatasetWorkspaceProps,
} from "../datasets/workspaceReads";
import { TrainingAttempts, TrainingMetricsPanel, TrainingOutcome } from "./TrainingEvidence";
import { TrainingRecipePage } from "./TrainingRecipesPage";
import { useTrainingSpec, type TrainingAdmission } from "./trainingAdmission";
import { invalidTrainingEvidence, isTerminalTraining, matchesTrainingSpec, trainingStates } from "./trainingDomain";

export function TrainingJobsPage(props: DatasetWorkspaceProps) {
  const { applied, offset, setOffset, setFilters } = useDatasetWindow();
  const { value, ...bounds } = applied;
  const state = trainingStates.find(item => item === value);
  const jobs = useDatasetRead(props, {
    ...scopes.trainingJobs, qualifiers: [offset, state ?? null, bounds.created_after ?? null, bounds.created_before ?? null],
  }, async options => {
    const response = await props.runtime.managementClient.listTrainingJobs({ ...bounds, offset, ...(state ? { state } : {}) }, options);
    const page = workspacePage(response.data, offset);
    if (page.items.some(row => !row || !SAFE_RESOURCE_KEY_PATTERN.test(row.job_id) ||
      !SAFE_SHA256_DIGEST_PATTERN.test(row.spec_digest) || !SAFE_RESOURCE_KEY_PATTERN.test(row.attempt_id) ||
      !Number.isSafeInteger(row.revision) || row.revision < 0)) invalidTrainingEvidence(response);
    return page;
  });
  const page = jobs.view.data;
  return <>
    <PageHeader title="Training Jobs" subtitle="Inspect durable jobs visible to your account." />
    <DatasetFilters onApply={setFilters}>
      <label>State <select className="ml-input" name="value" defaultValue="">
        <option value="">All states</option>
        {trainingStates.map(item => <option key={item} value={item}>{item}</option>)}
      </select></label>
    </DatasetFilters>
    <DatasetReadState {...jobs} />
    {page && <ResourceTable caption="Authorized training jobs" testId="training-jobs-table" rows={page.items} getRowKey={row => row.job_id}
      columns={[
        { key: "state", header: "State", render: row => row.state },
        { key: "phase", header: "Phase", render: row => row.phase },
        { key: "attempt", header: "Current attempt", render: row => row.attempt_id },
        { key: "created", header: "Created (UTC)", render: row => utc(row.created_at) },
        { key: "binding", header: "Model binding", render: row => row.model_binding_id ?? "Unavailable" },
        { key: "action", header: "Inspect job", render: row =>
          <AppLink to={`/studio/training/jobs/${row.job_id}`} aria-label={`Inspect ${row.job_id}`}
            className="ml-btn ml-btn-sm" data-testid={`inspect-training-${row.job_id}`}>{row.job_id}</AppLink> },
      ]} footer={<DatasetPageControls offset={offset} next={page.continuation.kind === "offset" ? page.continuation.nextOffset : null} onPage={setOffset} />} />}
  </>;
}

export function TrainingJobPage(props: DatasetWorkspaceProps & {
  jobId: string; admission: TrainingAdmission; canReadModel: boolean;
}) {
  const { runtime, session, jobId } = props;
  const [fresh, setFresh] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [awaitingCancel, setAwaitingCancel] = useState(false);
  const [reviewedRecovery, setReviewedRecovery] = useState<TrainingJobDetailResponse | null>(null);
  const [retry, setRetry] = useState(false);
  const postInProgress = useRef(false);
  const observed = useBoundedJobObservation<TrainingJobDetailResponse>({
    session, resourceId: jobId, resourceKey: scopes.trainingJobDetail.resource, service: "management",
    autoStart: false, policy: TRAINING_JOB_OBSERVATION_POLICY,
    readStatus: async ({ resourceId, advertisedStatusUrl, signal, timeoutMs }) => {
      try {
        const response = await runtime.managementClient.getTrainingJob(resourceId, {
          signal, timeoutMs, ...(advertisedStatusUrl ? { advertisedUrl: advertisedStatusUrl } : {}),
        });
        if (!signal.aborted && !postInProgress.current) {
          setFresh(true);
          setAwaitingCancel(false);
        }
        return response;
      } catch (error) {
        if (!signal.aborted) {
          setFresh(false);
          setReviewedRecovery(null);
        }
        throw error;
      }
    },
  });
  const job = fresh && !awaitingCancel && !observed.suppressProtectedState && !observed.failure &&
    observed.detail && classifyObservationState(TRAINING_JOB_OBSERVATION_POLICY, observed.detail.state) !== "unknown" ?
    observed.detail : null;
  const read = useTrainingSpec(props, jobId, !!job);
  const queryClient = useQueryClient();
  const summaries = queryClient.getQueriesData<InterpretedPage<TrainingJobSummary>>({
    queryKey: buildScopedProtectedQueryKey(session, scopes.trainingJobs),
  });
  const specDigests = summaries.flatMap(([, page]) =>
    page?.items.filter(row => row.job_id === jobId).map(row => row.spec_digest) ?? []);
  const expected = props.admission.admissions.get(jobId);
  const spec = read.view.data;
  const inconsistent = !!job && !!spec && (job.retry_of_job_id !== spec.retry_of_job_id || specDigests.some(digest => digest !== spec.spec_digest) ||
    !!expected && !matchesTrainingSpec(spec, expected));
  const canCancel = !!job && !observed.isFetching && !isTerminalTraining(job.state) && job.state !== "CANCEL_REQUESTED" &&
    Boolean(session.principal?.permissions.includes("ml:cancel"));
  const cancel = useSafeMutation<string, TrainingJobDetailResponse>({
    session, queryCache: runtime.queryCache, service: "management", operation: "training.cancel", contextKey: jobId,
    executeRequest: (id, { signal }) => {
      const authority = runtime.sessionManager.getSnapshot();
      if (signal.aborted || !canCancel || id !== jobId || authority.status !== "authenticated" ||
          authority.epoch !== session.epoch || authority.principal?.tenant_id !== session.principal?.tenant_id ||
          authority.principal?.user_id !== session.principal?.user_id ||
          !authority.principal?.permissions.includes("ml:cancel")) {
        throw new TransportError({ kind: "http_error", status: 403, errorCode: "TRAINING_CANCELLATION_ACCESS_REQUIRED",
          requestId: null, contentType: null, message: "Cancellation requires current authorization and an eligible job." });
      }
      return runtime.managementClient.cancelTrainingJob(id, { signal });
    },
    extractAsyncHandle: response => ({ jobId: response.job_id, statusUrl: response.status_url }),
    invalidationTargets: [scopes.trainingJobs],
  });
  const { requiresRecovery, resolveAmbiguousOutcome } = cancel;
  const cancellationConfirmed = job?.state === "CANCEL_REQUESTED" || job?.state === "CANCELLED";
  const recoveryJob = requiresRecovery && !cancellationConfirmed ? job : null;
  useEffect(() => {
    if (requiresRecovery && job && cancellationConfirmed) {
      resolveAmbiguousOutcome({ kind: "confirmed_accepted_async", jobId, statusUrl: job.status_url, data: job });
    }
  }, [job, jobId, requiresRecovery, cancellationConfirmed, resolveAmbiguousOutcome]);

  useEffect(() => {
    const scopesToEvict = observed.suppressProtectedState ?
      [scopes.trainingSpec, scopes.trainingAttempts, scopes.trainingMetrics, scopes.trainingBinding, scopes.trainingEvaluations] :
      !props.canReadModel ? [scopes.trainingBinding, scopes.trainingEvaluations] : [];
    if (scopesToEvict.length === 0) return;
    runtime.queryCache.runIfEpochCurrent(session.epoch, client => {
      for (const scope of scopesToEvict) {
        client.removeQueries({ queryKey: buildScopedProtectedQueryKey(session, { ...scope, qualifiers: [jobId] }) });
      }
    });
  }, [jobId, observed.suppressProtectedState, props.canReadModel, runtime.queryCache, session]);

  async function refreshObservation() {
    // A cached terminal result can otherwise stop the observer before its explicit read.
    setFresh(false);
    setReviewedRecovery(null);
    await queryClient.resetQueries({
      queryKey: buildScopedProtectedQueryKey(session, { ...scopes.trainingJobDetail, qualifiers: [jobId] }),
      exact: true,
    });
    if (runtime.sessionManager.getSnapshot().epoch === session.epoch) observed.resume();
  }

  async function requestCancel() {
    if (!canCancel || cancel.busy || cancel.requiresRecovery || postInProgress.current) return;
    setConfirming(false);
    postInProgress.current = true;
    setAwaitingCancel(true);
    observed.stop();
    try {
      await cancel.submit(jobId);
    } finally {
      postInProgress.current = false;
      // All POST outcomes, including ambiguous acknowledgement, require an authorized GET.
      await refreshObservation();
    }
  }

  const modelReported = job?.state === "SUCCEEDED" && !!job.model_binding_id && SAFE_RESOURCE_KEY_PATTERN.test(job.model_binding_id);
  return <>
    <PageHeader title={`Training job: ${jobId}`} actions={<AppLink to="/studio/training/jobs">All training jobs</AppLink>} />
    <section className="ml-card" data-testid="training-observation">
      <h2>Status observation</h2>
      <p>Stopping observation leaves the training job running.</p>
      {observed.observing ? <Button variant="secondary" onClick={observed.stop}>Stop observing</Button> :
        <Button disabled={cancel.busy} onClick={() => void refreshObservation()}>{observed.stopReason ? "Resume observation" : "Start observing"}</Button>}
      {" "}<Button variant="secondary" disabled={cancel.busy || observed.isFetching}
        onClick={() => { setReviewedRecovery(null); void observed.refresh(); }}>Refresh status</Button>
      {observed.isFetching && <p role="status">Reading current job status…</p>}
      {observed.stopReason === "observation_budget_elapsed" && <p role="status">Observation budget elapsed. Resume to read the current state.</p>}
      {observed.stopReason === "unknown_state" && <ErrorState title="Unknown training state" message="Observation stopped. Resume to request current status." />}
      {observed.failure && <ErrorState title="Training status unavailable" message="Resume observation for a fresh authorized job status." failure={observed.failure} />}
      {awaitingCancel && <p role="status" data-testid="training-cancellation-readback">Awaiting authoritative cancellation status. Resume observation if the read did not complete.</p>}
      {!observed.suppressProtectedState && requiresRecovery &&
        <p role="status">Cancellation acknowledgement is uncertain. Review the latest authorized job status before closing recovery.</p>}
      {recoveryJob && <>
        <Button variant="secondary" disabled={observed.isFetching} onClick={() => setReviewedRecovery(recoveryJob)}>
          Review cancellation recovery
        </Button>
        <ConfirmDialog open={reviewedRecovery === recoveryJob} busy={observed.isFetching}
          title="Close cancellation recovery?"
          description={isTerminalTraining(recoveryJob.state)
            ? `The job reached ${recoveryJob.state}. Closing recovery acknowledges this job outcome. The cancellation acknowledgement remains unknown.`
            : `The job is currently ${recoveryJob.state}. The original cancellation request may still take effect. Closing recovery sends no request. Any later cancellation requires a new confirmation.`}
          confirmLabel="Close recovery" onCancel={() => setReviewedRecovery(null)} onConfirm={() => {
            if (reviewedRecovery !== recoveryJob || observed.isFetching) return;
            resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: `Reviewed current job state: ${recoveryJob.state}.` });
            setReviewedRecovery(null);
          }} />
      </>}
      {!observed.suppressProtectedState && cancel.outcome.kind === "rejected" &&
        <DiagnosticReference requestId={cancel.outcome.failure.requestId} code={cancel.outcome.failure.code} status={cancel.outcome.failure.status} />}
      {job && <DiagnosticReference service="management" operation="training.status" requestId={observed.requestId} observedAtIso={observed.lastObservedIso} />}
    </section>
    {job && <>
      <section className="ml-card" data-testid="training-job-overview">
        <h2 className="ml-card-title">Durable training job</h2>
        <dl className="ml-training-facts">
          <div><dt>Job ID</dt><dd>{job.job_id}</dd></div>
          <div><dt>State</dt><dd data-testid="training-job-state">{job.state}</dd></div>
          <div><dt>Phase</dt><dd>{job.phase}</dd></div>
          <div><dt>Revision</dt><dd>{job.revision}</dd></div>
          <div><dt>Current attempt</dt><dd>{job.attempt_id}</dd></div>
          <div><dt>Created (UTC)</dt><dd>{utc(job.created_at)}</dd></div>
          {job.error_code && <div><dt>Error code</dt><dd>{job.error_code}</dd></div>}
        </dl>
      </section>
      {(canCancel || job.state === "CANCEL_REQUESTED") && <section className="ml-card" data-testid="training-cancellation">
        <h2 className="ml-card-title">Cancellation</h2>
        {job.state === "CANCEL_REQUESTED" && <p>Cancellation is requested. Physical termination is pending confirmation.</p>}
        {canCancel && !cancel.requiresRecovery && <Button variant="secondary" disabled={cancel.busy}
          onClick={() => setConfirming(true)}>Request cancellation</Button>}
      </section>}
      <ConfirmDialog open={confirming && canCancel && !cancel.busy} title="Request training cancellation?"
        description="Management records the request. Wait for authoritative status to confirm cancellation."
        confirmLabel="Confirm cancellation" onCancel={() => setConfirming(false)} onConfirm={() => void requestCancel()} />
      <DatasetReadState {...read} />
      {inconsistent && <ErrorState title="Inconsistent durable training specification" message="The recorded specification does not match the expected job or reviewed configuration. Use the recorded evidence for diagnosis." />}
      {spec && <ExperimentSpec spec={spec} diagnosticOnly={inconsistent} />}
      <TrainingAttempts {...props} job={job} />
      <TrainingMetricsPanel key={job.attempt_id} {...props} job={job} />
      {job.state === "SUCCEEDED" && !modelReported && <p>No verified model binding is available for this job.</p>}
      {modelReported && <p>{props.canReadModel
        ? <>Job-reported binding · <code>{job.model_binding_id}</code></>
        : "Registry evidence requires model read access."}</p>}
      {modelReported && props.canReadModel && spec && !inconsistent && <TrainingOutcome
        key={`${job.model_binding_id}:${spec.spec_digest}`} {...props} spec={spec} job={job} bindingId={job.model_binding_id!} requestId={observed.requestId} />}
      {isTerminalTraining(job.state) && !!spec && !inconsistent && props.admission.canTrain && <>
        <Button variant="secondary" onClick={() => setRetry(value => !value)}>{retry ? "Close retry configuration" : "Configure a new job from this run"}</Button>
        {retry && <TrainingRecipePage {...props} recipeId={spec.recipe.id} version={spec.recipe.version} retry={spec} />}
      </>}
    </>}
  </>;
}

function ExperimentSpec({ spec, diagnosticOnly }: { spec: TrainingJobSpec; diagnosticOnly: boolean }) {
  const { job_id, spec_digest, dataset, recipe, model, training, schema_version, resource_profile_id, evaluation_policy,
    feature_schema_version, output_contract_version, retry_of_job_id } = spec;
  const experimentRef = JSON.stringify({ job_id, spec_digest, dataset, recipe }, null, 2);
  const [copyStatus, setCopyStatus] = useState("");
  const currentCopy = useRef(0);
  useEffect(() => {
    setCopyStatus("");
    return () => { currentCopy.current += 1; };
  }, [job_id, spec_digest, diagnosticOnly]);
  return <section className="ml-card" data-testid="training-spec">
    <h2>{diagnosticOnly ? "Recorded execution specification for diagnosis" : "Immutable execution specification"}</h2>
    <dl className="ml-training-facts">
      <div><dt>Recipe</dt><dd>{recipe.id}@{recipe.version}</dd></div>
      <div><dt>Dataset</dt><dd>{dataset.id}@{dataset.version}</dd></div>
      <div><dt>Schema version</dt><dd>{schema_version}</dd></div>
      <div><dt>Model architecture</dt><dd>{model.architecture}</dd></div>
      <div><dt>Profile</dt><dd>{resource_profile_id}</dd></div>
      <div><dt>Evaluation policy</dt><dd>{evaluation_policy}</dd></div>
      <div><dt>Feature schema</dt><dd>{feature_schema_version}</dd></div>
      <div><dt>Output contract</dt><dd>{output_contract_version}</dd></div>
      {retry_of_job_id && <div><dt>Retry of</dt><dd>{retry_of_job_id}</dd></div>}
      <div className="ml-training-digest"><dt>Dataset content digest</dt><dd><code>{dataset.content_digest}</code></dd></div>
      <div className="ml-training-digest"><dt>Spec digest</dt><dd><code>{spec_digest}</code></dd></div>
    </dl>
    <details><summary>Recorded model configuration and hyperparameters</summary>
      <pre className="ml-dataset-evidence">{JSON.stringify({
        job_id, spec_digest, schema_version, recipe, dataset, model, training, resource_profile_id,
        evaluation_policy, feature_schema_version, output_contract_version, retry_of_job_id,
      }, null, 2)}</pre>
    </details>
    {!diagnosticOnly && <>
      <Button variant="secondary" onClick={async () => {
        const copy = ++currentCopy.current;
        let result: string;
        try {
          await navigator.clipboard.writeText(experimentRef);
          result = "Experiment reference copied.";
        } catch {
          result = "Could not copy the experiment reference.";
        }
        if (currentCopy.current === copy) setCopyStatus(result);
      }}>Copy experiment reference</Button>
      <span role="status">{copyStatus}</span>
    </>}
  </section>;
}
