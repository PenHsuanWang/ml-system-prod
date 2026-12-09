import { useLayoutEffect, useRef, useState } from "react";
import type { TrainingJobDetailResponse, TrainingJobSpec } from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import { AppLink } from "../../app/router";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { createConfigDraftFromExample } from "../../shared/schema/configurationSchema";
import { TRAINING_IDEMPOTENCY_RETENTION_MS } from "../../shared/retry/retryPolicy";
import { Button, ConfirmDialog, DiagnosticReference, ErrorState } from "../../shared/ui";
import { verifyDatasetVersionIdentity } from "../../shared/workflow/contextHandoff";
import { DatasetReadState, useDatasetRead, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { compatibleProfile, datasetCompatibility, isTerminalTraining, matchesTrainingSpec, prepareTrainingSchema, validateTrainingDraft, type TrainingIntentEvidence } from "./trainingDomain";

function trainingRejected(status: number, code: string) {
  return new TransportError({
    kind: "http_error", status, requestId: null, contentType: null,
    message: "Training admission preflight did not confirm the required evidence.", errorCode: code,
  });
}

export function useTrainingAdmission({ runtime, session, canTrain }: DatasetWorkspaceProps & { canTrain: boolean }) {
  const scope = JSON.stringify([session.epoch, session.principal?.tenant_id, session.principal?.user_id]);
  const [receipts, setReceipts] = useState(() => ({ scope, values: new Map<string, TrainingIntentEvidence>() }));
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  const replay = useRef<{ scope: string; deadline: number } | null>(null);
  // Restored authority requires fresh preflight reads for the retained request.
  const authorityRef = useRef<{ scope: string; controller: AbortController } | null>(null);
  useLayoutEffect(() => {
    const controller = canTrain ? new AbortController() : null;
    authorityRef.current = controller ? { scope, controller } : null;
    return () => {
      controller?.abort();
      authorityRef.current = null;
    };
  }, [scope, canTrain]);
  const client = runtime.managementClient;

  // Mounted with the authenticated shell, so route transitions do not reset the shared intent.
  const mutation = useSafeMutation<TrainingIntentEvidence, TrainingJobDetailResponse>({
    session, queryCache: runtime.queryCache, service: "management", operation: "training.submit",
    contextKey: JSON.stringify([session.principal?.tenant_id, session.principal?.user_id]),
    serializePayload: evidence => JSON.stringify(evidence.request),
    executeRequest: async (evidence, { signal, idempotencyKey }) => {
      const dispatchAuthority = authorityRef.current;
      if (dispatchAuthority?.scope !== scope || !idempotencyKey) throw trainingRejected(403, "TRAINING_ACCESS_REQUIRED");
      const { request } = evidence;
      const replayUntil = replay.current?.scope === scope ? replay.current.deadline : null;
      if (replayUntil !== null || request.retry_of_job_id) {
        const authoritySignal = dispatchAuthority.controller.signal;
        const preflight = combineAbortSignals([signal, authoritySignal, AbortSignal.timeout(25_000)]);
        const options = { signal: preflight.signal };
        try {
          const { recipe, dataset, resource_profile_id: profile } = request.spec;
          const [{ data: detail }, { data: version }, { data: profiles }] = await Promise.all([
            client.getTrainingRecipe(recipe.id, recipe.version, options),
            client.getDatasetVersion(dataset.id, dataset.version, options),
            client.listTrainingResourceProfiles(options),
          ]);
          if (preflight.signal.aborted) throw trainingRejected(409, "TRAINING_PREFLIGHT_EXPIRED");
          const pinnedDataset = {
            kind: "dataset_version" as const, dataset_id: dataset.id, version: dataset.version,
            content_digest: evidence.datasetDigest,
          };
          const prepared = prepareTrainingSchema(detail);
          if (!verifyDatasetVersionIdentity(pinnedDataset, version).matched ||
              datasetCompatibility(version, detail) !== "compatible" ||
              !Array.isArray(profiles) || !profiles.some(entry =>
                entry?.resource_profile_id === profile && compatibleProfile(entry, detail)) ||
              !validateTrainingDraft(createConfigDraftFromExample(request, prepared.schemaIdentity),
                prepared, detail, pinnedDataset, profile, request.retry_of_job_id ?? undefined).request) {
            throw trainingRejected(409, "TRAINING_INPUTS_CHANGED");
          }
          if (request.retry_of_job_id) {
            const { data: origin } = await client.getTrainingJob(request.retry_of_job_id, options);
            if (!isTerminalTraining(origin.state)) throw trainingRejected(409, "TRAINING_RETRY_REQUIRES_TERMINAL_JOB");
          }
          if (preflight.signal.aborted) throw trainingRejected(409, "TRAINING_PREFLIGHT_EXPIRED");
        } catch (error) {
          if (authoritySignal.aborted) throw trainingRejected(403, "TRAINING_ACCESS_REQUIRED");
          if (preflight.signal.aborted && !signal.aborted) throw trainingRejected(409, "TRAINING_PREFLIGHT_EXPIRED");
          throw error;
        } finally {
          preflight.dispose();
        }
      }

      const authority = runtime.sessionManager.getSnapshot();
      if (signal.aborted || authorityRef.current !== dispatchAuthority ||
          authority.epoch !== session.epoch || authority.status !== "authenticated" ||
          authority.principal?.user_id !== session.principal?.user_id ||
          authority.principal?.tenant_id !== session.principal?.tenant_id) {
        throw trainingRejected(403, "TRAINING_ACCESS_REQUIRED");
      }
      if (replayUntil !== null && Date.now() >= replayUntil) {
        setExpiredKey(idempotencyKey);
        throw trainingRejected(409, "TRAINING_REPLAY_WINDOW_ELAPSED");
      }
      const response = await client.submitTraining(request, idempotencyKey, { signal });
      const current = runtime.sessionManager.getSnapshot();
      if (!signal.aborted && current.epoch === session.epoch &&
          current.principal?.tenant_id === session.principal?.tenant_id &&
          current.principal?.user_id === session.principal?.user_id) {
        setReceipts(current => ({
          scope,
          values: new Map(current.scope === scope ? current.values : undefined).set(response.data.job_id, evidence),
        }));
      }
      return response;
    },
    extractAsyncHandle: job => ({ jobId: job.job_id, statusUrl: job.status_url }),
    invalidationTargets: [scopes.trainingJobs],
  });

  return {
    ...mutation, admissions: receipts.scope === scope ? receipts.values : new Map<string, TrainingIntentEvidence>(),
    canTrain, expired: expiredKey !== null && expiredKey === mutation.currentIntent?.idempotencyKey,
    async replay() {
      const intent = mutation.currentIntent;
      if (!canTrain || !intent || !mutation.requiresRecovery || mutation.busy || replay.current?.scope === scope ||
          (mutation.outcome.kind === "rejected" && mutation.outcome.isIdempotencyConflict)) return;
      const deadline = intent.createdAtMs + TRAINING_IDEMPOTENCY_RETENTION_MS;
      if (Date.now() >= deadline) {
        setExpiredKey(intent.idempotencyKey);
        return;
      }
      const operation = { scope, deadline };
      replay.current = operation;
      try {
        await mutation.replayLastIntent();
      } finally {
        if (replay.current === operation) replay.current = null;
      }
    },
    abandon() {
      if (mutation.resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: "Reviewed durable jobs before abandoning training admission." })) setExpiredKey(null);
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
  if (admission.busy) return <p role="status" data-testid="training-admission-pending">Submitting training request…</p>;
  if (admission.requiresRecovery) {
    const conflict = outcome.kind === "rejected" && outcome.isIdempotencyConflict;
    return <section className="ml-card" data-testid="training-admission-recovery">
      <h2>Training admission is unresolved</h2>
      <p>{conflict ? "The original key conflicts. Review durable jobs before abandoning recovery." :
        admission.expired ? "The replay window elapsed. Review durable jobs before abandoning recovery." :
        "Review or recover the original admission with the same key and payload."}</p>
      {(outcome.kind === "rejected" || outcome.kind === "ambiguous") &&
        <DiagnosticReference requestId={outcome.failure.requestId} code={outcome.failure.code} status={outcome.failure.status} />}
      <AppLink className="ml-btn" to="/studio/training/jobs">Check existing training jobs</AppLink>{" "}
      <Button disabled={conflict || admission.expired} onClick={() => void admission.replay()}>Recover training admission</Button>{" "}
      <Button variant="secondary" onClick={() => setConfirm(true)}>Review abandonment</Button>
      <ConfirmDialog open={confirm} title="Abandon local training recovery?" confirmLabel="Abandon recovery"
        description="Review durable jobs first. Abandoning discards the browser’s intent. It does not cancel, delete or roll back any job."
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
    <p>HTTP 202 acknowledged a durable job. Execution and model evidence remain separate.</p>
    <dl className="ml-training-facts">
      <div><dt>Job</dt><dd>{outcome.data.job_id}</dd></div>
      <div><dt>Admitted state</dt><dd>{outcome.data.state}</dd></div>
    </dl>
    <DiagnosticReference requestId={outcome.requestId} />
    {evidence && <AdmittedSpec {...props} jobId={outcome.data.job_id} evidence={evidence} />}
    <Button variant="secondary" onClick={admission.reset}>Dismiss training notice</Button>
  </section>;
}

function AdmittedSpec(props: DatasetWorkspaceProps & { jobId: string; evidence: TrainingIntentEvidence }) {
  const read = useTrainingSpec(props, props.jobId);
  const spec: TrainingJobSpec | null = read.view.data;
  const path = `/studio/training/jobs/${props.jobId}`;
  if (spec && matchesTrainingSpec(spec, props.evidence)) {
    return <AppLink to={path}>Open admitted training job</AppLink>;
  }
  return <>
    {spec ? <ErrorState title="Inconsistent admitted training specification"
      message="The durable specification does not match the reviewed inputs." /> : <DatasetReadState {...read} />}
    <AppLink to={path}>Inspect admitted job for diagnosis</AppLink>
  </>;
}
