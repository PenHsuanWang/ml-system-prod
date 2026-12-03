import { useEffect, useRef, useState } from "react";
import type { TrainingJobDetailResponse, TrainingJobSpec, TrainingJobSummary } from "../../api/management/client";
import { useQueryClient } from "@tanstack/react-query";
import type { InterpretedPage } from "../../shared/pagination/pagination";
import { AppLink } from "../../app/router";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { TRAINING_JOB_OBSERVATION_POLICY, classifyObservationState } from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import { PROTECTED_RESOURCE_SCOPES as scopes, buildScopedProtectedQueryKey } from "../../shared/query/queryConventions";
import { Button, ConfirmDialog, DiagnosticReference, ErrorState, PageHeader, ResourceDetailLayout, ResourceTable } from "../../shared/ui";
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
    {page && <ResourceTable caption="Authorized training jobs" rows={page.items} getRowKey={row => row.job_id}
      columns={[
        { key: "job", header: "Job ID", render: row => <AppLink to={`/studio/training/jobs/${row.job_id}`}>{row.job_id}</AppLink> },
        { key: "state", header: "State", render: row => row.state },
        { key: "phase", header: "Phase", render: row => row.phase },
        { key: "revision", header: "Revision", render: row => row.revision },
        { key: "attempt", header: "Current attempt", render: row => row.attempt_id },
        { key: "spec", header: "Spec digest", render: row => <code className="ml-dataset-evidence">{row.spec_digest}</code> },
        { key: "created", header: "Created (UTC)", render: row => utc(row.created_at) },
        { key: "deadline", header: "Deadline (UTC)", render: row => utc(row.deadline) },
        { key: "binding", header: "Model binding", render: row => row.model_binding_id ?? "Unavailable" },
        { key: "error", header: "Error code", render: row => row.error_code ?? "Unavailable" },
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
    executeRequest: (id, { signal }) => runtime.managementClient.cancelTrainingJob(id, { signal }),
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
    <PageHeader title="Training job" actions={<AppLink to="/studio/training/jobs">All training jobs</AppLink>} />
    <section className="ml-card">
      <h2>Status observation</h2>
      <p>Stopping observation leaves the training job running.</p>
      {observed.observing ? <Button variant="secondary" onClick={observed.stop}>Stop observing</Button> :
        <Button disabled={cancel.busy} onClick={() => void refreshObservation()}>{observed.stopReason ? "Resume observation" : "Start observing"}</Button>}
      {observed.isFetching && <p role="status">Reading current job status…</p>}
      {observed.stopReason === "observation_budget_elapsed" && <p role="status">Observation budget elapsed. Resume to read the current state.</p>}
      {observed.stopReason === "unknown_state" && <ErrorState title="Unknown training state" message="Observation stopped. Resume to request current status." />}
      {observed.failure && <ErrorState title="Training status unavailable" message="Resume observation for a fresh authorized job status." failure={observed.failure} />}
      {awaitingCancel && <p role="status">Awaiting authoritative cancellation status. Resume observation if the read did not complete.</p>}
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
      <ResourceDetailLayout title="Durable training job" metadata={[
        { label: "Job ID", value: job.job_id },
        { label: "State", value: job.state, testId: "training-job-state" },
        { label: "Phase", value: job.phase },
        { label: "Revision", value: job.revision },
        { label: "Current attempt", value: job.attempt_id },
        { label: "Created (UTC)", value: utc(job.created_at) },
        { label: "Error code", value: job.error_code ?? "Unavailable" },
      ]} />
      {job.state === "CANCEL_REQUESTED" && <p>Cancellation is requested. Physical termination is pending confirmation.</p>}
      {canCancel && !cancel.requiresRecovery && <Button variant="secondary" disabled={cancel.busy} onClick={() => setConfirming(true)}>Request cancellation</Button>}
      <ConfirmDialog open={confirming && canCancel && !cancel.busy} title="Request training cancellation?"
        description="Management records the request. Wait for authoritative status to confirm cancellation."
        confirmLabel="Confirm cancellation" onCancel={() => setConfirming(false)} onConfirm={() => void requestCancel()} />
      <DatasetReadState {...read} />
      {inconsistent && <ErrorState title="Inconsistent durable training specification" message="The recorded specification does not match the expected job or reviewed configuration. Use the recorded evidence for diagnosis." />}
      {spec && <ExperimentSpec spec={spec} diagnosticOnly={inconsistent} />}
      <TrainingAttempts {...props} job={job} />
      <TrainingMetricsPanel key={job.attempt_id} {...props} job={job} />
      {job.state === "SUCCEEDED" && !modelReported && <p>No verified model binding is available for this job.</p>}
      {modelReported && <p>Job-reported binding · <code>{job.model_binding_id}</code>
        {!props.canReadModel && ". Registry evidence requires model read access."}
      </p>}
      {modelReported && props.canReadModel && spec && !inconsistent && <TrainingOutcome
        key={job.model_binding_id!} {...props} spec={spec} job={job} bindingId={job.model_binding_id!} requestId={observed.requestId} />}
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
  return <section className="ml-card" data-testid="training-spec">
    <h2>{diagnosticOnly ? "Recorded execution specification for diagnosis" : "Immutable execution specification"}</h2>
    <pre className="ml-dataset-evidence">{JSON.stringify({
      job_id, spec_digest, schema_version, recipe, dataset, model, training, resource_profile_id,
      evaluation_policy, feature_schema_version, output_contract_version, retry_of_job_id,
    }, null, 2)}</pre>
    {!diagnosticOnly && <Button variant="secondary" onClick={() => void navigator.clipboard?.writeText(experimentRef)}>Copy experiment reference</Button>}
  </section>;
}
