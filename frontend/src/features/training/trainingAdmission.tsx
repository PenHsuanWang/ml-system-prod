import { useRef, useState } from "react";
import type { TrainingJobDetailResponse, TrainingJobSpec } from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import { AppLink } from "../../app/router";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { TRAINING_IDEMPOTENCY_RETENTION_MS } from "../../shared/retry/retryPolicy";
import { Button, ConfirmDialog, DiagnosticReference, ErrorState } from "../../shared/ui";
import { verifyDatasetVersionIdentity } from "../../shared/workflow/contextHandoff";
import { DatasetReadState, useDatasetRead, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { datasetCompatibility, isTerminalTraining, matchesTrainingSpec, type TrainingIntentEvidence } from "./trainingDomain";

function trainingRejected(status: number, code: string) {
  return new TransportError({
    kind: "http_error", status, requestId: null, contentType: null,
    message: "Training admission preflight did not confirm the required evidence.", errorCode: code,
  });
}

export function useTrainingAdmission({ runtime, session, canTrain }: DatasetWorkspaceProps & { canTrain: boolean }) {
  const [admissions, setAdmissions] = useState<ReadonlyMap<string, TrainingIntentEvidence>>(() => new Map());
  const [expired, setExpired] = useState(false);
  const replayDeadline = useRef<number | null>(null);
  const client = runtime.managementClient;

  // Mounted with the authenticated shell, so route transitions do not reset the shared intent.
  const mutation = useSafeMutation<TrainingIntentEvidence, TrainingJobDetailResponse>({
    session, queryCache: runtime.queryCache, service: "management", operation: "training.submit",
    contextKey: JSON.stringify([session.principal?.tenant_id, session.principal?.user_id]),
    serializePayload: evidence => JSON.stringify(evidence.request),
    executeRequest: async (evidence, { signal, idempotencyKey }) => {
      if (!canTrain || !idempotencyKey) throw trainingRejected(403, "TRAINING_ACCESS_REQUIRED");
      const { request } = evidence;
      const replayUntil = replayDeadline.current;
      if (replayUntil !== null || request.retry_of_job_id) {
        const preflight = combineAbortSignals([signal, AbortSignal.timeout(25_000)]);
        const options = { signal: preflight.signal };
        try {
          if (replayUntil !== null) {
            const { recipe, dataset } = request.spec;
            const [{ data: detail }, { data: version }] = await Promise.all([
              client.getTrainingRecipe(recipe.id, recipe.version, options),
              client.getDatasetVersion(dataset.id, dataset.version, options),
            ]);
            if (!verifyDatasetVersionIdentity({
              kind: "dataset_version", dataset_id: dataset.id, version: dataset.version,
              content_digest: evidence.datasetDigest,
            }, version).matched || datasetCompatibility(version, detail) !== "compatible") {
              throw trainingRejected(409, "TRAINING_INPUTS_CHANGED");
            }
          }
          if (request.retry_of_job_id) {
            const { data: origin } = await client.getTrainingJob(request.retry_of_job_id, options);
            if (!isTerminalTraining(origin.state)) throw trainingRejected(409, "TRAINING_RETRY_REQUIRES_TERMINAL_JOB");
          }
        } finally {
          preflight.dispose();
        }
      }

      const authority = runtime.sessionManager.getSnapshot();
      if (signal.aborted || authority.epoch !== session.epoch || authority.status !== "authenticated" ||
          authority.principal?.user_id !== session.principal?.user_id ||
          authority.principal?.tenant_id !== session.principal?.tenant_id) {
        throw trainingRejected(403, "TRAINING_ACCESS_REQUIRED");
      }
      if (replayUntil !== null && Date.now() >= replayUntil) {
        setExpired(true);
        throw trainingRejected(409, "TRAINING_REPLAY_WINDOW_ELAPSED");
      }
      const response = await client.submitTraining(request, idempotencyKey, { signal });
      if (!signal.aborted && runtime.sessionManager.getSnapshot().epoch === session.epoch) {
        setAdmissions(current => new Map(current).set(response.data.job_id, evidence));
      }
      return response;
    },
    extractAsyncHandle: job => ({ jobId: job.job_id, statusUrl: job.status_url }),
    invalidationTargets: [scopes.trainingJobs],
  });

  return {
    ...mutation, admissions, canTrain, expired,
    async replay() {
      if (!canTrain || !mutation.currentIntent || !mutation.requiresRecovery || mutation.busy || replayDeadline.current !== null) return;
      const deadline = mutation.currentIntent.createdAtMs + TRAINING_IDEMPOTENCY_RETENTION_MS;
      if (Date.now() >= deadline) {
        setExpired(true);
        return;
      }
      replayDeadline.current = deadline;
      try {
        await mutation.replayLastIntent();
      } finally {
        replayDeadline.current = null;
      }
    },
    abandon() {
      if (mutation.resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: "Reviewed durable jobs before abandoning training admission." })) setExpired(false);
    },
  };
}

export type TrainingAdmission = ReturnType<typeof useTrainingAdmission>;

export function useTrainingSpec(props: DatasetWorkspaceProps, jobId: string, enabled = true) {
  return useDatasetRead(props, { ...scopes.trainingSpec, qualifiers: [jobId] },
    async options => (await props.runtime.managementClient.getTrainingJobSpec(jobId, options)).data, enabled);
}

export function TrainingAdmissionStatus(props: DatasetWorkspaceProps & { admission: TrainingAdmission }) {
  const { admission } = props;
  const [confirm, setConfirm] = useState(false);
  const { outcome } = admission;
  if (!admission.canTrain) return admission.requiresRecovery ? <p role="status">Training recovery is restricted. Restore current training access.</p> : null;
  if (admission.busy) return <p role="status">Submitting training request…</p>;
  if (admission.requiresRecovery) {
    const conflict = outcome.kind === "rejected" && outcome.isIdempotencyConflict;
    return <section className="ml-card">
      <h2>Training admission is unresolved</h2>
      <p>{conflict ? "The original key conflicts. Review durable jobs before abandoning recovery." :
        admission.expired ? "The replay window elapsed. Review durable jobs before abandoning recovery." :
        "Review or recover the original admission with the same key and payload."}</p>
      <Button disabled={conflict || admission.expired} onClick={() => void admission.replay()}>Recover training admission</Button>{" "}
      <Button variant="secondary" onClick={() => setConfirm(true)}>Review abandonment</Button>
      <ConfirmDialog open={confirm} title="Abandon local training recovery?" confirmLabel="Abandon recovery"
        description="Review durable jobs first. Abandoning recovery does not cancel or delete any job."
        onCancel={() => setConfirm(false)} onConfirm={() => { admission.abandon(); setConfirm(false); }} />
    </section>;
  }
  if (outcome.kind === "rejected") return <section className="ml-card">
    <p role="alert">{outcome.failure.message}</p>
    <DiagnosticReference requestId={outcome.failure.requestId} code={outcome.failure.code} status={outcome.failure.status} />
    <Button variant="secondary" onClick={admission.reset}>Dismiss training notice</Button>
  </section>;
  if (outcome.kind !== "accepted_async") return null;
  const evidence = admission.admissions.get(outcome.data.job_id);
  return <section className="ml-card" data-testid="training-admitted">
    <h2>Training job admitted</h2>
    <p>HTTP 202 acknowledged a durable job.</p>
    <DiagnosticReference requestId={outcome.requestId} />
    {evidence && <AdmittedSpec {...props} jobId={outcome.data.job_id} evidence={evidence} />}
    <Button variant="secondary" onClick={admission.reset}>Dismiss training notice</Button>
  </section>;
}

function AdmittedSpec(props: DatasetWorkspaceProps & { jobId: string; evidence: TrainingIntentEvidence }) {
  const read = useTrainingSpec(props, props.jobId);
  const spec: TrainingJobSpec | null = read.view.data;
  if (!spec) return <DatasetReadState {...read} />;
  if (!matchesTrainingSpec(spec, props.evidence)) {
    return <ErrorState title="Inconsistent admitted training specification" message="The durable specification does not match the reviewed inputs." />;
  }
  return <AppLink to={`/studio/training/jobs/${props.jobId}`}>Open admitted training job</AppLink>;
}
