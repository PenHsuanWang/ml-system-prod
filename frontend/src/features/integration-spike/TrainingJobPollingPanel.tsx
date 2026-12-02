/**
 * Representative asynchronous Training Job status observer with bounded non-overlapping
 * TanStack Query polling (FE03-T09).
 *
 * Stopping observation or exhausting the local observation budget never calls `/cancel`.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  TrainingJobDetailResponse,
  TrainingJobSummary,
} from "../../api/management/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  computeRemainingObservationMs,
  DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  DEFAULT_JOB_POLL_INTERVAL_MS,
  evaluateTrainingPollDecision,
  isTerminalTrainingJobState,
  ObservationBudgetExceededError,
  ObservationStoppedError,
} from "../../shared/training/jobPolling";

export interface TrainingJobPollingPanelProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly jobId: string | null;
  readonly summary?: TrainingJobSummary | undefined;
  readonly pollIntervalMs?: number;
  readonly observationBudgetMs?: number;
}

interface TimelineEntry {
  readonly state: string;
  readonly phase: string;
  readonly revision: number;
  readonly observedAtIso: string;
}

export function TrainingJobPollingPanel(props: TrainingJobPollingPanelProps) {
  const {
    runtime,
    session,
    jobId,
    summary,
    pollIntervalMs = DEFAULT_JOB_POLL_INTERVAL_MS,
    observationBudgetMs = DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  } = props;
  const principal = session.principal;

  const queryClient = useQueryClient();
  const [observing, setObserving] = useState(true);
  const [observationStartedAt, setObservationStartedAt] = useState<number>(() => Date.now());
  const [stopReason, setStopReason] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<readonly TimelineEntry[]>([]);
  const [lastObservedIso, setLastObservedIso] = useState<string | null>(null);
  const statusUrlRef = useRef<string | undefined>(undefined);
  const observingStateRef = useRef(observing);
  observingStateRef.current = observing;
  const observingRef = useRef(true);
  const observationStartedAtRef = useRef<number>(observationStartedAt);
  const mountedRef = useRef(true);

  const queryKey = useMemo(
    () =>
      principal && jobId
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "training-job-detail",
            [jobId],
          )
        : (["anonymous", "management", "training-job-detail"] as const),
    [principal, session.epoch, jobId],
  );

  useEffect(() => {
    mountedRef.current = true;
    // Restore observingRef from authoritative React state so StrictMode setup/cleanup/setup
    // replay does not leave a live remounted observer permanently disabled.
    observingRef.current = observingStateRef.current;
    return () => {
      mountedRef.current = false;
      observingRef.current = false;
      void queryClient.cancelQueries({ queryKey, exact: true });
    };
  }, [queryClient, queryKey]);

  // Hard observation budget guard (F06-B): cancels any in-flight status read when local budget elapses
  // without cancelling the backend job or labelling timeout as backend job failure.
  useEffect(() => {
    if (!observing || !principal || session.status !== "authenticated" || !jobId) {
      return;
    }
    const remainingMs = computeRemainingObservationMs(
      observationStartedAtRef.current,
      observationBudgetMs,
    );
    const stopForBudget = () => {
      if (!mountedRef.current || !observingRef.current) return;
      observingRef.current = false;
      setObserving(false);
      setStopReason("observation_budget_elapsed");
      void queryClient.cancelQueries({ queryKey, exact: true });
    };
    if (remainingMs <= 0) {
      stopForBudget();
      return;
    }
    const timer = setTimeout(stopForBudget, remainingMs);
    return () => {
      clearTimeout(timer);
    };
  }, [observing, principal, session.status, jobId, observationStartedAt, observationBudgetMs, queryClient, queryKey]);

  const jobQuery = useQuery({
    queryKey,
    enabled: Boolean(principal && session.status === "authenticated" && jobId && observing),
    queryFn: async ({ signal }) => {
      if (!observingRef.current) {
        throw new ObservationStoppedError();
      }
      const remainingObservationMs = computeRemainingObservationMs(
        observationStartedAtRef.current,
        observationBudgetMs,
      );
      if (remainingObservationMs <= 0) {
        if (mountedRef.current) {
          observingRef.current = false;
          setObserving(false);
          setStopReason("observation_budget_elapsed");
        }
        throw new ObservationBudgetExceededError(observationBudgetMs);
      }
      return executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.getTrainingJob(jobId!, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(statusUrlRef.current ? { advertisedUrl: statusUrlRef.current } : {}),
          }),
        {
          service: "management",
          signal,
          maxTotalElapsedMs: Math.min(8_000, remainingObservationMs),
        },
      );
    },
    refetchInterval: (query) => {
      if (!observingRef.current) {
        return false;
      }
      const latestData = query.state.data?.data ?? null;
      const latestFailure =
        query.state.error &&
        !(query.state.error instanceof ObservationBudgetExceededError) &&
        !(query.state.error instanceof ObservationStoppedError)
          ? normalizeApiFailure(query.state.error, { service: "management", operationKind: "read" })
          : null;
      const decision = evaluateTrainingPollDecision({
        observing: observingRef.current,
        sessionActive: session.status === "authenticated",
        latestState: latestData?.state ?? null,
        latestFailure,
        elapsedObservationMs: Date.now() - observationStartedAtRef.current,
        options: { intervalMs: pollIntervalMs, maxObservationMs: observationBudgetMs },
      });
      if (!decision.continuePolling) {
        return false;
      }
      return decision.nextDelayMs;
    },
  });

  const job: TrainingJobDetailResponse | null = jobQuery.data?.data ?? null;
  const isLocalObservationNoticeError =
    jobQuery.error instanceof ObservationBudgetExceededError ||
    jobQuery.error instanceof ObservationStoppedError;
  const failure =
    jobQuery.isError && !isLocalObservationNoticeError && stopReason !== "user_stopped" && stopReason !== "observation_budget_elapsed"
      ? normalizeApiFailure(jobQuery.error, { service: "management", operationKind: "read" })
      : null;

  useEffect(() => {
    if (!job || job.job_id !== jobId) return;
    statusUrlRef.current = job.status_url;
    const nowIso = new Date().toISOString();
    setLastObservedIso(nowIso);
    setTimeline((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.state === job.state && last.phase === job.phase && last.revision === job.revision) {
        return prev;
      }
      return [...prev, { state: job.state, phase: job.phase, revision: job.revision, observedAtIso: nowIso }];
    });
    if (isTerminalTrainingJobState(job.state)) {
      observingRef.current = false;
      setObserving(false);
      setStopReason("terminal_state");
    }
  }, [job, jobId]);

  useEffect(() => {
    if (!observing) return;
    const decision = evaluateTrainingPollDecision({
      observing,
      sessionActive: session.status === "authenticated",
      latestState: job?.state ?? null,
      latestFailure: failure,
      elapsedObservationMs: Date.now() - observationStartedAtRef.current,
      options: { intervalMs: pollIntervalMs, maxObservationMs: observationBudgetMs },
    });
    if (!decision.continuePolling && decision.reason !== "user_stopped") {
      observingRef.current = false;
      setObserving(false);
      setStopReason(decision.reason);
      if (decision.reason === "observation_budget_elapsed") {
        void queryClient.cancelQueries({ queryKey, exact: true });
      }
    }
  }, [observing, session.status, job?.state, failure, observationStartedAt, pollIntervalMs, observationBudgetMs, queryClient, queryKey]);

  if (!principal || session.status !== "authenticated" || !jobId) {
    return null;
  }

  const handleResume = () => {
    const now = Date.now();
    observationStartedAtRef.current = now;
    observingStateRef.current = true;
    observingRef.current = true;
    setObservationStartedAt(now);
    setStopReason(null);
    setObserving(true);
    void jobQuery.refetch();
  };

  const handleStop = () => {
    observingStateRef.current = false;
    observingRef.current = false;
    setObserving(false);
    setStopReason("user_stopped");
    // Immediately abort any in-flight status GET without calling backend /cancel (F06-A).
    void queryClient.cancelQueries({ queryKey, exact: true });
  };

  return (
    <section
      data-testid="training-job-polling-panel"
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h2 style={{ marginTop: 0 }}>
        Training Job Lifecycle Observer (<code>{jobId}</code>)
      </h2>
      <p style={{ marginTop: 0, fontSize: 12, color: "#475569" }}>
        Terminal states: <code>SUCCEEDED</code>, <code>FAILED</code>, <code>CANCELLED</code>.
        Nonterminal states include <code>RETRY_WAIT</code>, <code>NEEDS_RECONCILIATION</code>, and{" "}
        <code>CANCEL_REQUESTED</code>. Stopping observation never cancels the backend job.
      </p>

      <div style={{ display: "flex", gap: 8, marginBottom: 10, alignItems: "center" }}>
        {observing ? (
          <button type="button" data-testid="stop-polling-button" onClick={handleStop}>
            Stop Observing
          </button>
        ) : (
          <button type="button" data-testid="resume-polling-button" onClick={handleResume}>
            Resume / Refresh Observation
          </button>
        )}
        <span style={{ fontSize: 12 }} data-testid="polling-status">
          Observer: <code>{observing ? "polling" : `stopped (${stopReason ?? "idle"})`}</code>
        </span>
      </div>

      {stopReason === "observation_budget_elapsed" && (
        <div
          role="status"
          data-testid="observation-budget-notice"
          style={{
            padding: 10,
            marginBottom: 10,
            backgroundColor: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: 4,
            color: "#92400e",
            fontSize: 13,
          }}
        >
          Local observation budget elapsed; polling stopped locally. The backend training job was{" "}
          <strong>not</strong> cancelled and has <strong>not</strong> failed. Click{" "}
          <em>Resume / Refresh Observation</em> to re-read authoritative status.
        </div>
      )}

      {jobQuery.isPending && observing && <p data-testid="job-detail-loading">Reading training job status...</p>}

      {failure && (
        <div
          role="alert"
          data-testid="job-detail-error"
          style={{
            padding: 10,
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 4,
            color: "#991b1b",
            fontSize: 13,
          }}
        >
          <strong>Job Status Error (HTTP {failure.status ?? "n/a"}):</strong> {failure.message}{" "}
          (Request-ID: <code>{failure.requestId ?? "none"}</code>)
        </div>
      )}

      {job && (
        <div data-testid="job-detail-view">
          <dl
            style={{
              display: "grid",
              gridTemplateColumns: "180px 1fr",
              rowGap: 4,
              margin: "0 0 10px 0",
              fontSize: 13,
            }}
          >
            <dt>Job ID</dt>
            <dd style={{ margin: 0 }} data-testid="job-id">
              <code>{job.job_id}</code>
            </dd>
            <dt>Authoritative State</dt>
            <dd style={{ margin: 0 }} data-testid="job-state">
              <code>{job.state}</code>
            </dd>
            <dt>Phase</dt>
            <dd style={{ margin: 0 }} data-testid="job-phase">
              <code>{job.phase}</code>
            </dd>
            <dt>Attempt ID</dt>
            <dd style={{ margin: 0 }}>
              <code>{job.attempt_id}</code>
            </dd>
            <dt>Revision</dt>
            <dd style={{ margin: 0 }} data-testid="job-revision">
              <code>{job.revision}</code>
            </dd>
            {summary && (
              <>
                <dt>Deadline (Unix)</dt>
                <dd style={{ margin: 0 }}>
                  <code>{summary.deadline}</code>
                </dd>
              </>
            )}
            <dt>Model Binding ID</dt>
            <dd style={{ margin: 0 }} data-testid="job-binding-id">
              <code>{job.model_binding_id ?? "none"}</code>
              {job.model_binding_id ? (
                <span style={{ fontSize: 12, color: "#475569" }}>
                  {" "}
                  (inspect via{" "}
                  <code>/mgmt/api/v1/model_registry/bindings/{job.model_binding_id}</code>;
                  registration alone does not establish evaluation approval or deployment)
                </span>
              ) : null}
            </dd>
            <dt>Error Code</dt>
            <dd style={{ margin: 0 }} data-testid="job-error-code">
              <code>{job.error_code ?? "none"}</code>
            </dd>
            <dt>Status URL</dt>
            <dd style={{ margin: 0 }}>
              <code>{job.status_url}</code>
            </dd>
            <dt>Last Observation</dt>
            <dd style={{ margin: 0 }}>
              <code>{lastObservedIso ?? "pending"}</code> (Request-ID:{" "}
              <code>{jobQuery.data?.requestId ?? "none"}</code>)
            </dd>
          </dl>

          <h3 style={{ fontSize: 14, marginBottom: 4 }}>Observed State / Revision Progression</h3>
          <ol
            data-testid="job-timeline"
            style={{ margin: 0, paddingLeft: 20, fontSize: 12 }}
          >
            {timeline.map((entry, idx) => (
              <li key={`${entry.state}-${entry.revision}-${idx}`}>
                <code>{entry.state}</code> (phase: <code>{entry.phase}</code>, rev:{" "}
                <code>{entry.revision}</code>) at <code>{entry.observedAtIso}</code>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
