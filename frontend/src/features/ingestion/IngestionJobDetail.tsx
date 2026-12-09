/**
 * UX-PR05 + FE07-T05/T06/T07: Ingestion Job Detail (`/studio/ingestion/jobs/:jobId`),
 * built on shared bounded observation (`useBoundedJobObservation` + `INGESTION_JOB_OBSERVATION_POLICY`)
 * and shared cancellation lock (`InFlightMutationGuard`).
 *
 * Structured presentation:
 * 1. Job identity & authoritative state
 * 2. Source & immutable version
 * 3. Live observation controls (visually separate from cancellation; pause NEVER calls `/cancel`)
 * 4. Execution summary
 * 5. Authorized cancellation controls (explicit confirmation + mandatory post-202 readback + reread gate)
 * 6. Publication Gate result & immutable raw snapshot handoff (strictly gated on `observation.resultAvailable`)
 * 7. Expandable technical details
 */

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  IngestionJobMetadataResponse,
  RawSnapshotMetadataResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { InFlightMutationGuard } from "../../shared/mutation/mutationSafety";
import {
  DEFAULT_OBSERVATION_BUDGET_MS,
  DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
  INGESTION_JOB_OBSERVATION_POLICY,
} from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import {
  buildScopedProtectedQueryKey,
  PROTECTED_RESOURCE_SCOPES,
} from "../../shared/query/queryConventions";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import type { PollingPolicyOptions } from "../../shared/training/jobPolling";
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  StatusIndicator,
  UnavailableState,
} from "../../shared/ui";
import {
  buildPublishedSnapshotHandoff,
  serializeSnapshotReferenceJson,
} from "../snapshots/snapshotHandoff";
import {
  canRequestIngestionCancel,
  formatByteCount,
  formatLocalTimestamp,
  formatUtcTimestamp,
  ingestionStateSummary,
  ingestionStateTone,
  isTerminalIngestionJobState,
} from "./ingestionDomain";
import "./ingestionExperience.css";

export interface IngestionJobDetailProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly jobId: string;
  /** Optional bounded polling override for deterministic testing. */
  readonly pollOptions?: PollingPolicyOptions;
  /** Start in observing mode automatically when non-terminal (default: false; explicit start). */
  readonly autoObserve?: boolean;
}

interface ResultQueryData {
  readonly snapshot: RawSnapshotMetadataResponse;
  readonly requestId: string | null;
}

export function IngestionJobDetail(props: IngestionJobDetailProps) {
  const { runtime, session, jobId, pollOptions, autoObserve = false } = props;
  const principal = session.principal;

  const intervalMs = pollOptions?.intervalMs ?? DEFAULT_OBSERVATION_POLL_INTERVAL_MS;
  const maxObservationMs = pollOptions?.maxObservationMs ?? DEFAULT_OBSERVATION_BUDGET_MS;

  const [cancelDialogOpen, setCancelDialogOpen] = useState<boolean>(false);
  const [cancelBusy, setCancelBusy] = useState<boolean>(false);
  const [cancelNotice, setCancelNotice] = useState<{
    readonly kind: "accepted" | "readback_failed" | "conflict" | "error";
    readonly message: string;
    readonly requestId: string | null;
    readonly failure?: ApiFailure;
  } | null>(null);
  const [cancelNeedsReread, setCancelNeedsReread] = useState<boolean>(false);
  const [copyFeedback, setCopyFeedback] = useState<"idle" | "copied" | "failed">("idle");

  const mountedRef = useRef<boolean>(true);
  const cancelGuardRef = useRef<InFlightMutationGuard>(new InFlightMutationGuard());
  const cancelAbortRef = useRef<AbortController | null>(null);
  const copySeqRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const epochRef = useRef<number>(session.epoch);
  const jobIdRef = useRef<string>(jobId);
  epochRef.current = session.epoch;
  jobIdRef.current = jobId;

  const resultQueryKey = useMemo(
    () =>
      buildScopedProtectedQueryKey(session, {
        service: "management",
        resource: "ingestion-job-result",
        qualifiers: [jobId],
      }),
    [session, jobId],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelAbortRef.current?.abort();
      cancelAbortRef.current = null;
      cancelGuardRef.current.resetOnSessionEnd();
    };
  }, []);

  // Reset local cancellation state and cancel in-flight cancellation on jobId or session change.
  useEffect(() => {
    cancelAbortRef.current?.abort();
    cancelAbortRef.current = null;
    cancelGuardRef.current.resetOnSessionEnd();
    setCancelDialogOpen(false);
    setCancelBusy(false);
    setCancelNotice(null);
    setCancelNeedsReread(false);
    return () => {
      cancelAbortRef.current?.abort();
      cancelAbortRef.current = null;
      cancelGuardRef.current.resetOnSessionEnd();
    };
  }, [jobId, session.epoch, principal?.tenant_id, principal?.user_id, autoObserve]);

  // Query 1: Authoritative ingestion job status via shared bounded observation controller.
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
      runtime.managementClient.getIngestionJob(resourceId, {
        ...(advertisedStatusUrl !== undefined ? { advertisedUrl: advertisedStatusUrl } : {}),
        signal,
        timeoutMs,
      }),
    [runtime.managementClient],
  );

  const observation = useBoundedJobObservation<IngestionJobMetadataResponse>({
    session,
    service: "management",
    resourceKey: PROTECTED_RESOURCE_SCOPES.ingestionJobDetail.resource,
    resourceId: jobId,
    policy: INGESTION_JOB_OBSERVATION_POLICY,
    readStatus,
    pollIntervalMs: intervalMs,
    observationBudgetMs: maxObservationMs,
    autoStart: autoObserve,
    loadInitial: true,
  });

  const jobFailure = observation.failure;
  const currentJob = observation.suppressProtectedState ? null : observation.detail;
  const observing = observation.observing;
  const stopReason = observation.stopReason;

  // Scoped eviction of cached publication result on status-level authorization/visibility loss.
  useEffect(() => {
    if (
      observation.suppressProtectedState ||
      jobFailure?.status === 401 ||
      jobFailure?.status === 403 ||
      jobFailure?.status === 404
    ) {
      runtime.queryCache.runIfEpochCurrent(session.epoch, (client) => {
        void client.cancelQueries({ queryKey: resultQueryKey, exact: true });
        client.removeQueries({ queryKey: resultQueryKey, exact: true });
      });
    }
  }, [
    observation.suppressProtectedState,
    jobFailure?.status,
    runtime.queryCache,
    session.epoch,
    resultQueryKey,
  ]);

  // Query 2: Publication Gate — ONLY fetch `/result` when authoritative state is PUBLISHED.
  const isPublished =
    observation.resultAvailable &&
    currentJob !== null &&
    !observation.suppressProtectedState &&
    jobFailure === null;
  const resultQuery = useQuery<ResultQueryData>({
    queryKey: resultQueryKey,
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      isPublished &&
      currentJob !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.getIngestionJobResult(jobId, {
            ...(currentJob?.result_url !== undefined
              ? { advertisedUrl: currentJob.result_url }
              : {}),
            ...(currentJob?.snapshot_id !== undefined
              ? { expectedSnapshotId: currentJob.snapshot_id }
              : {}),
            ...(currentJob?.source_id !== undefined
              ? { expectedSourceId: currentJob.source_id }
              : {}),
            ...(currentJob?.source_version !== undefined
              ? { expectedSourceVersion: currentJob.source_version }
              : {}),
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          }),
        { service: "management", signal },
      );
      return {
        snapshot: res.data,
        requestId: res.requestId,
      };
    },
  });

  const resultFailure = resultQuery.error
    ? normalizeApiFailure(resultQuery.error, { service: "management", operationKind: "read" })
    : null;

  // Scoped eviction of cached publication result on confirmed 401/403/404.
  useEffect(() => {
    if (
      resultFailure?.status === 401 ||
      resultFailure?.status === 403 ||
      resultFailure?.status === 404
    ) {
      runtime.queryCache.runIfEpochCurrent(session.epoch, (client) => {
        void client.cancelQueries({ queryKey: resultQueryKey, exact: true });
        const cached = client.getQueryCache().find({ queryKey: resultQueryKey, exact: true });
        if (cached && cached.state.data !== undefined) {
          cached.setState({ data: undefined, dataUpdatedAt: 0 });
        }
      });
    }
  }, [resultFailure?.status, runtime.queryCache, session.epoch, resultQueryKey]);

  // Never render or construct handoff from stale/failed result or preallocated snapshot_id.
  const resultSnapshot = resultQuery.data?.snapshot;
  const publishedSnapshot =
    isPublished &&
    resultFailure === null &&
    resultSnapshot &&
    currentJob &&
    resultSnapshot.job_id === jobId &&
    resultSnapshot.snapshot_id === currentJob.snapshot_id &&
    resultSnapshot.source_id === currentJob.source_id &&
    resultSnapshot.source_version === currentJob.source_version
      ? resultSnapshot
      : null;
  const handoff = useMemo(() => {
    if (!publishedSnapshot) return null;
    try {
      return buildPublishedSnapshotHandoff(publishedSnapshot);
    } catch {
      return null;
    }
  }, [publishedSnapshot]);

  const copyScope =
    session.status === "authenticated" && principal && handoff
      ? JSON.stringify([
          session.epoch,
          principal.tenant_id,
          principal.user_id,
          jobId,
          handoff.snapshot_id,
          handoff.manifest_digest,
        ])
      : null;

  useLayoutEffect(() => {
    setCopyFeedback("idle");
    return () => {
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [runtime, copyScope]);

  const handleStartObserving = () => {
    if (!currentJob || isTerminalIngestionJobState(currentJob.state)) return;
    observation.resume();
  };

  const handleStopObserving = () => {
    observation.stop();
  };

  const handleManualRefresh = async () => {
    const targetJobId = jobId;
    const targetEpoch = session.epoch;
    const refreshed = await observation.refresh();
    if (
      !mountedRef.current ||
      epochRef.current !== targetEpoch ||
      jobIdRef.current !== targetJobId
    ) {
      return;
    }
    if (refreshed.status === "ok") {
      setCancelNeedsReread(false);
      if (refreshed.detail.state === "PUBLISHED") {
        void resultQuery.refetch();
      }
    }
  };

  const canCancel =
    canRequestIngestionCancel(session) &&
    currentJob !== null &&
    !isTerminalIngestionJobState(currentJob.state);

  const handleConfirmCancel = async () => {
    if (
      cancelGuardRef.current.isLocked ||
      !canRequestIngestionCancel(session) ||
      !currentJob ||
      isTerminalIngestionJobState(currentJob.state)
    ) {
      return;
    }

    const cancelToken = cancelGuardRef.current.tryAcquire();
    if (cancelToken === null) {
      return;
    }

    const targetJobId = jobId;
    const targetEpoch = session.epoch;
    const controller = new AbortController();
    cancelAbortRef.current = controller;
    setCancelBusy(true);
    setCancelNotice(null);

    const isCancelOwned = () =>
      mountedRef.current &&
      cancelGuardRef.current.activeToken === cancelToken &&
      epochRef.current === targetEpoch &&
      jobIdRef.current === targetJobId &&
      !controller.signal.aborted;

    try {
      const response = await runtime.managementClient.cancelIngestionJob(targetJobId, {
        signal: controller.signal,
      });
      if (!isCancelOwned()) {
        return;
      }
      setCancelDialogOpen(false);

      const reread = await observation.refresh();
      if (!isCancelOwned()) {
        return;
      }

      if (reread.status === "context_lost") {
        return;
      }

      if (reread.status !== "ok") {
        const readbackFailure =
          reread.status === "error"
            ? reread.failure
            : normalizeApiFailure(
                new Error("Authoritative status readback was cancelled before returning job data"),
                { service: "management", operationKind: "read" },
              );
        setCancelNeedsReread(true);
        setCancelNotice({
          kind: "readback_failed",
          message: `Cancellation request was admitted (HTTP 202), but authoritative status readback failed (${readbackFailure.status ?? readbackFailure.code ?? "error"}: ${readbackFailure.message}). Do not assume the job has stopped; reread authoritative status before taking further action.`,
          requestId: response.requestId,
          failure: readbackFailure,
        });
        return;
      }

      const observedState = reread.detail.state;
      setCancelNeedsReread(false);
      setCancelNotice({
        kind: "accepted",
        message:
          observedState === "CANCELLED"
            ? "Cancellation accepted (HTTP 202) and authoritative status readback confirmed state CANCELLED."
            : `Cancellation request accepted (HTTP 202). Authoritative status readback reports state ${observedState} (cancel_requested=${String(reread.detail.cancel_requested)}). Remote worker stop is not confirmed until state reaches CANCELLED.`,
        requestId: response.requestId,
      });
    } catch (error) {
      if (!isCancelOwned()) {
        return;
      }
      const normalized = normalizeApiFailure(error, {
        service: "management",
        operationKind: "mutation",
      });
      setCancelDialogOpen(false);
      if (normalized.status === 409 || normalized.outcome === "unknown") {
        setCancelNeedsReread(true);
        setCancelNotice({
          kind: normalized.status === 409 ? "conflict" : "error",
          message:
            normalized.status === 409
              ? `Cancellation rejected (HTTP 409 ${normalized.code ?? "CONFLICT"}): ${normalized.message}. Refresh authoritative job status before taking further action.`
              : `Cancellation outcome is ambiguous: ${normalized.message}. Reread authoritative job status before retrying cancellation.`,
          requestId: normalized.requestId,
          failure: normalized,
        });
      } else {
        setCancelNotice({
          kind: "error",
          message: `Cancellation failed: ${normalized.message}`,
          requestId: normalized.requestId,
          failure: normalized,
        });
      }
    } finally {
      if (cancelGuardRef.current.release(cancelToken)) {
        if (cancelAbortRef.current === controller) {
          cancelAbortRef.current = null;
        }
        if (mountedRef.current) {
          setCancelBusy(false);
        }
      }
    }
  };

  const handleCopyHandoff = async () => {
    if (!handoff || copyScope === null || !principal) return;
    const seq = ++copySeqRef.current;
    const isCurrentCopy = () => {
      const current = runtime.sessionManager.getSnapshot();
      return (
        mountedRef.current &&
        copySeqRef.current === seq &&
        current.status === "authenticated" &&
        current.epoch === session.epoch &&
        current.principal?.tenant_id === principal.tenant_id &&
        current.principal.user_id === principal.user_id
      );
    };
    if (!isCurrentCopy()) return;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyFeedback("idle");

    let feedback: "copied" | "failed";
    try {
      await navigator.clipboard.writeText(serializeSnapshotReferenceJson(handoff));
      feedback = "copied";
    } catch {
      feedback = "failed";
    }
    if (!isCurrentCopy()) return;
    setCopyFeedback(feedback);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (isCurrentCopy()) setCopyFeedback("idle");
    }, 3000);
  };

  return (
    <div data-testid="ingestion-job-detail-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title={`Ingestion Job: ${jobId}`}
        subtitle="Observe authoritative ingestion lifecycle state, manage bounded live updates, and access published raw snapshots."
        actions={
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <AppLink to="/studio/ingestion/jobs" className="ml-btn">
              Back to Ingestion Jobs
            </AppLink>
            <Button
              onClick={() => void handleManualRefresh()}
              data-testid="job-detail-refresh"
            >
              Refresh status
            </Button>
          </div>
        }
      />

      {observation.isPending && !jobFailure ? (
        <LoadingState message={`Loading ingestion job ${jobId}...`} testId="job-detail-loading" />
      ) : jobFailure ? (
        jobFailure.status === 403 ? (
          <ForbiddenState
            title="Ingestion Job Access Restricted"
            message={jobFailure.message}
            failure={jobFailure}
            fallbackTo="/studio/ingestion/jobs"
            fallbackLabel="Return to Ingestion Jobs"
            testId="job-detail-error"
          />
        ) : jobFailure.status === 404 ? (
          <NotFoundState
            pathname={`/studio/ingestion/jobs/${jobId}`}
            title="Ingestion Job Not Found"
            message="The requested ingestion job was not found within your tenant and visibility scope."
            testId="job-detail-not-found"
          />
        ) : jobFailure.outcome === "unavailable" ? (
          <UnavailableState
            title="Ingestion Job Status Temporarily Unavailable"
            message={jobFailure.message}
            failure={jobFailure}
            onRetry={() => void handleManualRefresh()}
            testId="job-detail-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Ingestion Job"
            message={jobFailure.message}
            failure={jobFailure}
            onRetry={() => void handleManualRefresh()}
            testId="job-detail-error"
          />
        )
      ) : currentJob ? (
        <>
          {/* 1, 2, 3, 4: Identity, Authoritative State, Observation Controls & Execution Summary */}
          <section className="ml-card" data-testid="job-detail-layout">
            <div className="ml-ing-obs-bar">
              <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <StatusIndicator
                    label={currentJob.state}
                    tone={ingestionStateTone(currentJob.state)}
                    testId="job-detail-state-badge"
                  />
                  <StatusIndicator
                    label={
                      isTerminalIngestionJobState(currentJob.state) ? "Terminal" : "Non-terminal"
                    }
                    tone={isTerminalIngestionJobState(currentJob.state) ? "neutral" : "info"}
                    testId="job-detail-terminality-badge"
                  />
                  {currentJob.cancel_requested && (
                    <StatusIndicator
                      label="Cancellation requested"
                      tone="warn"
                      testId="job-detail-cancel-requested-badge"
                    />
                  )}
                  {observing && (
                    <StatusIndicator
                      label={`Live updates (${intervalMs}ms bounded)`}
                      tone="info"
                      testId="job-detail-observing-badge"
                    />
                  )}
                </div>
                <div style={{ fontSize: 13 }} data-testid="job-detail-state-summary">
                  {ingestionStateSummary(currentJob.state)}
                </div>
                {stopReason && (
                  <div
                    className="ml-muted"
                    style={{ fontSize: 12 }}
                    data-testid="job-observation-stop-reason"
                  >
                    Live updates stopped: <code>{stopReason}</code>
                    {stopReason === "user_stopped"
                      ? " (paused locally; backend ingestion job was NOT cancelled)."
                      : stopReason === "observation_budget_elapsed"
                        ? " (local observation budget elapsed; backend ingestion job was NOT cancelled)."
                        : stopReason === "unknown_state"
                          ? " (unrecognized backend ingestion state; polling stopped fail-closed)."
                          : "."}
                  </div>
                )}
              </div>

              {/* Observation controls strictly separated from cancellation */}
              {!isTerminalIngestionJobState(currentJob.state) && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {observing ? (
                      <Button
                        size="sm"
                        onClick={handleStopObserving}
                        data-testid="ingestion-stop-observing"
                      >
                        Pause live updates
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={handleStartObserving}
                        data-testid="ingestion-start-observing"
                      >
                        {stopReason ? "Resume live updates" : "Start live updates"}
                      </Button>
                    )}
                  </div>
                  <span className="ml-muted" style={{ fontSize: 11 }}>
                    Pausing live updates never cancels the backend job.
                  </span>
                </div>
              )}
            </div>

            <div className="ml-ing-detail-grid">
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Job ID</span>
                <span className="ml-ing-meta-value ml-ing-mono-wrap">
                  <code>{currentJob.job_id}</code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Approved Source &amp; Version</span>
                <span className="ml-ing-meta-value ml-ing-mono-wrap">
                  <code>
                    {currentJob.source_id}@{currentJob.source_version}
                  </code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Revision · Attempts</span>
                <span className="ml-ing-meta-value">
                  Rev <code>{currentJob.revision}</code> · Attempts{" "}
                  <code>{currentJob.attempt_count}</code>
                  {currentJob.attempt_id ? (
                    <>
                      {" "}
                      (<code>{currentJob.attempt_id}</code>)
                    </>
                  ) : (
                    <span className="ml-muted"> (unclaimed)</span>
                  )}
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Snapshot ID</span>
                <span className="ml-ing-meta-value ml-ing-mono-wrap" data-testid="job-detail-snapshot-id">
                  <code>{currentJob.snapshot_id}</code>{" "}
                  {currentJob.state !== "PUBLISHED" ? (
                    <span className="ml-muted">(preallocated — NOT published)</span>
                  ) : (
                    <span className="ml-muted">(published — verify via /result below)</span>
                  )}
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Created At (UTC)</span>
                <span className="ml-ing-meta-value">
                  <code>{formatUtcTimestamp(currentJob.created_at)}</code>
                  <div className="ml-muted" style={{ fontSize: 11 }}>
                    Local: {formatLocalTimestamp(currentJob.created_at)}
                  </div>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Deadline (UTC)</span>
                <span className="ml-ing-meta-value">
                  <code>{formatUtcTimestamp(currentJob.deadline)}</code>
                  <div className="ml-muted" style={{ fontSize: 11 }}>
                    Local: {formatLocalTimestamp(currentJob.deadline)}
                  </div>
                </span>
              </div>
              {currentJob.error_code && (
                <div className="ml-ing-meta-item">
                  <span className="ml-ing-meta-label">Error Code</span>
                  <span className="ml-ing-meta-value">
                    <code data-testid="job-detail-error-code">{currentJob.error_code}</code>
                  </span>
                </div>
              )}
            </div>

            <details className="ml-ing-tech-details" data-testid="job-technical-details">
              <summary>Technical Details (Authoritative URLs &amp; Diagnostics)</summary>
              <dl className="ml-dl" style={{ marginTop: 8 }}>
                <dt>Cancel Requested</dt>
                <dd>
                  <code>{String(currentJob.cancel_requested)}</code>
                </dd>
                <dt>Trusted Status URL</dt>
                <dd>
                  <code className="ml-ing-mono-wrap">{currentJob.status_url}</code>
                </dd>
                <dt>Trusted Result URL</dt>
                <dd>
                  <code className="ml-ing-mono-wrap">{currentJob.result_url}</code>
                </dd>
                <dt>Last Observed At</dt>
                <dd>
                  {observation.lastObservedIso ? (
                    <code>{observation.lastObservedIso}</code>
                  ) : (
                    <span className="ml-muted">unknown</span>
                  )}
                </dd>
              </dl>
              <DiagnosticReference
                requestId={observation.requestId}
                status={200}
                service="management"
              />
            </details>
          </section>

          {/* 5: Visually separated Authorized Cancellation section (UX05-T10) */}
          {(canCancel || cancelNotice !== null) && (
            <section
              className="ml-ing-cancel-card"
              aria-label="Job cancellation controls"
              data-testid="job-cancellation-section"
            >
              <div className="ml-ing-cancel-row">
                <div>
                  <h2 className="ml-card-title" style={{ margin: "0 0 4px 0" }}>
                    Cancellation Control
                  </h2>
                  <p className="ml-muted" style={{ margin: 0, fontSize: 13 }}>
                    Requesting cancellation sends an explicit backend mutation (HTTP 202) and
                    requires authoritative status readback; remote execution is not confirmed
                    stopped until state reaches <code>CANCELLED</code>.
                  </p>
                </div>
                {canCancel && (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={cancelBusy || cancelNeedsReread}
                    onClick={() => setCancelDialogOpen(true)}
                    data-testid="ingestion-cancel-button"
                  >
                    {cancelNeedsReread
                      ? "Refresh status before cancelling"
                      : "Request job cancellation"}
                  </Button>
                )}
              </div>

              {cancelNotice && (
                <div
                  className={
                    cancelNotice.kind === "accepted"
                      ? "ml-notice ml-notice-info"
                      : "ml-notice ml-notice-warn"
                  }
                  style={{ marginTop: 12 }}
                  role="status"
                  data-testid={
                    cancelNotice.kind === "conflict"
                      ? "job-cancel-conflict"
                      : cancelNotice.kind === "readback_failed"
                        ? "job-cancel-readback-failed"
                        : cancelNotice.kind === "accepted"
                          ? "job-cancel-accepted"
                          : "job-cancel-error"
                  }
                >
                  <div>{cancelNotice.message}</div>
                  {cancelNeedsReread && (
                    <div style={{ marginTop: 8 }}>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void handleManualRefresh()}
                        data-testid="job-cancel-reread-button"
                      >
                        Reread authoritative job status
                      </Button>
                    </div>
                  )}
                  <DiagnosticReference
                    requestId={cancelNotice.requestId}
                    code={cancelNotice.failure?.code}
                    status={cancelNotice.failure?.status}
                    service="management"
                  />
                </div>
              )}
            </section>
          )}

          {/* 6: Publication Gate — Authoritative Published Raw Snapshot Result */}
          <section
            className="ml-card"
            style={{ marginTop: 16 }}
            data-testid="job-publication-gate-section"
          >
            <h2 className="ml-card-title">Published Raw Snapshot Result</h2>
            {!isPublished ? (
              <div className="ml-notice ml-notice-info" data-testid="job-not-published-notice">
                <strong>Not Durably Published:</strong> Current authoritative job state is{" "}
                <code>{currentJob.state}</code>. Preallocated snapshot ID{" "}
                <code>{currentJob.snapshot_id}</code> is <strong>not</strong> a published artifact
                and <code>GET /result</code> is only valid once the job reaches{" "}
                <code>PUBLISHED</code>.
              </div>
            ) : resultQuery.isPending ? (
              <LoadingState
                message="Reading authoritative published snapshot result..."
                testId="job-result-loading"
              />
            ) : resultFailure ? (
              resultFailure.status === 409 ? (
                <div
                  className="ml-notice ml-notice-warn"
                  data-testid="job-result-conflict-409"
                >
                  <strong>Snapshot Not Yet Durably Published (HTTP 409):</strong>{" "}
                  {resultFailure.message}. Refresh status before retrying the result read.
                  <DiagnosticReference
                    requestId={resultFailure.requestId}
                    code={resultFailure.code}
                    status={resultFailure.status}
                    service="management"
                  />
                </div>
              ) : (
                <ErrorState
                  title="Failed to Read Published Job Result"
                  message={resultFailure.message}
                  failure={resultFailure}
                  onRetry={() => void resultQuery.refetch()}
                  testId="job-result-error"
                />
              )
            ) : publishedSnapshot && handoff ? (
              <div data-testid="job-result-published">
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 12 }}>
                  <StatusIndicator label="Durably Published" tone="ok" />
                  <AppLink
                    to={`/studio/snapshots/${publishedSnapshot.snapshot_id}`}
                    className="ml-btn ml-btn-primary ml-btn-sm"
                    data-testid="job-result-open-snapshot-link"
                  >
                    Open published raw snapshot
                  </AppLink>
                  <Button
                    size="sm"
                    onClick={() => void handleCopyHandoff()}
                    data-testid="job-result-copy-handoff"
                  >
                    {copyFeedback === "copied"
                      ? "Copied snapshot reference"
                      : copyFeedback === "failed"
                        ? "Copy failed"
                        : "Copy snapshot reference"}
                  </Button>
                  <span role="status" aria-live="polite" className="ml-sr-only">
                    {copyFeedback === "copied"
                      ? "Snapshot reference copied to clipboard."
                      : copyFeedback === "failed"
                        ? "Clipboard write failed."
                        : ""}
                  </span>
                </div>

                <div className="ml-ing-detail-grid">
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Snapshot ID</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code data-testid="result-snapshot-id">{publishedSnapshot.snapshot_id}</code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Records / Size</span>
                    <span className="ml-ing-meta-value">
                      <code>{publishedSnapshot.record_count.toLocaleString("en-US")}</code> records
                      {" · "}
                      <code>{formatByteCount(publishedSnapshot.size_bytes)}</code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Upstream Source Revision</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code>{publishedSnapshot.source_revision}</code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Manifest Digest</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code data-testid="result-manifest-digest">
                        {publishedSnapshot.manifest_digest}
                      </code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Content Digest</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code data-testid="result-content-digest">
                        {publishedSnapshot.content_digest}
                      </code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Source Configuration Digest</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code data-testid="result-source-config-digest">
                        {publishedSnapshot.source_configuration_digest}
                      </code>
                    </span>
                  </div>
                </div>

                <details className="ml-ing-tech-details" style={{ marginTop: 10 }}>
                  <summary>Publication Diagnostics</summary>
                  <DiagnosticReference
                    requestId={resultQuery.data?.requestId}
                    status={200}
                    service="management"
                  />
                </details>
              </div>
            ) : null}
          </section>

          <ConfirmDialog
            open={cancelDialogOpen}
            title={`Request Cancellation for ${currentJob.job_id}?`}
            description="Sends POST /mgmt/api/v1/ingestion/jobs/{job_id}/cancel. QUEUED or RETRY_WAIT jobs may transition immediately to CANCELLED; active acquisition or validation records cancel_requested while backend work stops cooperatively; publishing stages or terminal jobs may reject with HTTP 409. HTTP 202 acceptance does not prove remote query termination until authoritative status confirms CANCELLED."
            confirmLabel="Confirm Cancellation Request"
            cancelLabel="Keep Job Running"
            destructive
            busy={cancelBusy}
            onConfirm={() => void handleConfirmCancel()}
            onCancel={() => {
              if (!cancelBusy) setCancelDialogOpen(false);
            }}
          />
        </>
      ) : null}
    </div>
  );
}
