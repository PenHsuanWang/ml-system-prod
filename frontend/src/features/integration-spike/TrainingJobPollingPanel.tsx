/**
 * Representative asynchronous Training Job status observer consuming the shared bounded
 * observation foundation (`useBoundedJobObservation` + `TRAINING_JOB_OBSERVATION_POLICY`).
 *
 * - Stopping observation or exhausting the local observation budget never calls `/cancel`.
 * - Authorization denial (401/403) or resource invisibility (404) immediately suppresses
 *   previously cached job detail, summary metadata, and timeline entries (FE05-T01 fix).
 */

import { useCallback } from "react";

import type {
  TrainingJobDetailResponse,
  TrainingJobSummary,
} from "../../api/management/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import {
  TRAINING_JOB_OBSERVATION_POLICY,
  type JobObservationPolicy,
} from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import {
  DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  DEFAULT_JOB_POLL_INTERVAL_MS,
} from "../../shared/training/jobPolling";

export interface TrainingJobPollingPanelProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly jobId: string | null;
  readonly summary?: TrainingJobSummary | undefined;
  readonly pollIntervalMs?: number;
  readonly observationBudgetMs?: number;
}

const TRAINING_DETAIL_POLICY =
  TRAINING_JOB_OBSERVATION_POLICY as unknown as JobObservationPolicy<TrainingJobDetailResponse>;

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

  const readStatus = useCallback(
    ({
      resourceId,
      advertisedStatusUrl,
      signal,
      timeoutMs,
    }: {
      readonly resourceId: string;
      readonly advertisedStatusUrl?: string | undefined;
      readonly signal: AbortSignal;
      readonly timeoutMs: number;
    }) =>
      runtime.managementClient.getTrainingJob(resourceId, {
        signal,
        timeoutMs,
        ...(advertisedStatusUrl ? { advertisedUrl: advertisedStatusUrl } : {}),
      }),
    [runtime.managementClient],
  );

  const observation = useBoundedJobObservation<TrainingJobDetailResponse>({
    session,
    service: "management",
    resourceKey: "training-job-detail",
    resourceId: jobId,
    policy: TRAINING_DETAIL_POLICY,
    readStatus,
    pollIntervalMs,
    observationBudgetMs,
  });

  if (!principal || session.status !== "authenticated" || !jobId) {
    return null;
  }

  const job = observation.detail;
  const failure = observation.failure;
  const visibleSummary =
    !observation.suppressProtectedState && summary && summary.job_id === jobId
      ? summary
      : undefined;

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
        {observation.observing ? (
          <button type="button" data-testid="stop-polling-button" onClick={observation.stop}>
            Stop Observing
          </button>
        ) : (
          <button type="button" data-testid="resume-polling-button" onClick={observation.resume}>
            Resume / Refresh Observation
          </button>
        )}
        <span style={{ fontSize: 12 }} data-testid="polling-status">
          Observer:{" "}
          <code>
            {observation.observing ? "polling" : `stopped (${observation.stopReason ?? "idle"})`}
          </code>
        </span>
      </div>

      {observation.stopReason === "observation_budget_elapsed" && (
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

      {observation.isPending && observation.observing && (
        <p data-testid="job-detail-loading">Reading training job status...</p>
      )}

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
          <strong>
            {failure.status === 403
              ? "Job Access Restricted"
              : failure.status === 404
                ? "Job Not Visible"
                : "Job Status Error"}{" "}
            (HTTP {failure.status ?? "n/a"}):
          </strong>{" "}
          {failure.message} (Request-ID: <code>{failure.requestId ?? "none"}</code>)
        </div>
      )}

      {job && !observation.suppressProtectedState && (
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
            {visibleSummary && (
              <>
                <dt>Deadline (Unix)</dt>
                <dd style={{ margin: 0 }}>
                  <code>{visibleSummary.deadline}</code>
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
              <code>{observation.lastObservedIso ?? "pending"}</code> (Request-ID:{" "}
              <code>{observation.requestId ?? "none"}</code>)
            </dd>
          </dl>

          <h3 style={{ fontSize: 14, marginBottom: 4 }}>Observed State / Revision Progression</h3>
          <ol
            data-testid="job-timeline"
            style={{ margin: 0, paddingLeft: 20, fontSize: 12 }}
          >
            {observation.timeline.map((entry, idx) => (
              <li key={`${entry.state}-${entry.revision ?? "none"}-${idx}`}>
                <code>{entry.state}</code> (phase: <code>{entry.phase ?? "none"}</code>, rev:{" "}
                <code>{entry.revision ?? "none"}</code>) at <code>{entry.observedAtIso}</code>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
