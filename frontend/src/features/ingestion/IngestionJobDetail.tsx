/**
 * FE07-T05, FE07-T06 & FE07-T07 Publication Gate: Ingestion Job Detail (`/studio/ingestion/jobs/:jobId`).
 *
 * Implements:
 * - Authoritative readback (`GET /mgmt/api/v1/ingestion/jobs/{jobId}`) via trusted status_url.
 * - Explicit Start/Stop bounded non-overlapping job observation (`evaluateIngestionPollDecision`,
 *   hard budget timeout, automatic stop on terminal state / logout / jobId change / unmount / 401/403/404).
 *   Stopping UI observation NEVER calls `/cancel`.
 * - Authorized cancellation (`POST /mgmt/api/v1/ingestion/jobs/{jobId}/cancel`) gated by
 *   `canRequestIngestionCancel(session)` + `<ConfirmDialog>`, with mandatory authoritative status
 *   readback after HTTP 202 and mandatory status reread before retry after 409 / ambiguous failure.
 * - Publication Gate: preallocated `snapshot_id` is explicitly marked unpublished before `PUBLISHED`;
 *   only after `PUBLISHED` does the page fetch `GET /mgmt/api/v1/ingestion/jobs/{jobId}/result`
 *   (handling `409 STALE_REVISION` truthfully without fabricating a snapshot) and expose the
 *   published snapshot link + Dataset Workspace handoff reference.
 * - Scoped cache cleanup on confirmed 403/404 without disturbing unrelated session queries.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  IngestionJobMetadataResponse,
  RawSnapshotMetadataResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  computeRemainingObservationMs,
  DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  DEFAULT_JOB_POLL_INTERVAL_MS,
  ObservationBudgetExceededError,
  ObservationStoppedError,
  type PollingPolicyOptions,
} from "../../shared/training/jobPolling";
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  ResourceDetailLayout,
  StatusIndicator,
  UnavailableState,
} from "../../shared/ui";
import {
  buildPublishedSnapshotHandoff,
  serializeSnapshotReferenceJson,
} from "../snapshots/snapshotHandoff";
import {
  canRequestIngestionCancel,
  evaluateIngestionPollDecision,
  formatByteCount,
  formatLocalTimestamp,
  formatUtcTimestamp,
  ingestionStateSummary,
  ingestionStateTone,
  isTerminalIngestionJobState,
} from "./ingestionDomain";

export interface IngestionJobDetailProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly jobId: string;
  /** Optional bounded polling override for deterministic testing. */
  readonly pollOptions?: PollingPolicyOptions;
  /** Start in observing mode automatically when non-terminal (default: false; explicit start). */
  readonly autoObserve?: boolean;
}

interface JobQueryData {
  readonly job: IngestionJobMetadataResponse;
  readonly requestId: string | null;
  readonly observedAtMs: number;
}

interface ResultQueryData {
  readonly snapshot: RawSnapshotMetadataResponse;
  readonly requestId: string | null;
}

export function IngestionJobDetail(props: IngestionJobDetailProps) {
  const { runtime, session, jobId, pollOptions, autoObserve = false } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const intervalMs = pollOptions?.intervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
  const maxObservationMs = pollOptions?.maxObservationMs ?? DEFAULT_JOB_OBSERVATION_BUDGET_MS;

  const [observing, setObserving] = useState<boolean>(autoObserve);
  const [stopReason, setStopReason] = useState<string | null>(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState<boolean>(false);
  const [cancelBusy, setCancelBusy] = useState<boolean>(false);
  const [cancelNotice, setCancelNotice] = useState<{
    readonly kind: "accepted" | "readback_failed" | "conflict" | "error";
    readonly message: string;
    readonly requestId: string | null;
    readonly failure?: ApiFailure;
  } | null>(null);
  const [cancelNeedsReread, setCancelNeedsReread] = useState<boolean>(false);
  const [copiedHandoff, setCopiedHandoff] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const observingRef = useRef<boolean>(autoObserve);
  const observationStartedAtRef = useRef<number>(Date.now());
  const advertisedStatusUrlRef = useRef<string | undefined>(undefined);
  const nextCancelIdRef = useRef<number>(0);
  const activeCancelIdRef = useRef<number | null>(null);
  const cancelAbortRef = useRef<AbortController | null>(null);
  const epochRef = useRef<number>(session.epoch);
  const jobIdRef = useRef<string>(jobId);
  epochRef.current = session.epoch;
  jobIdRef.current = jobId;

  const jobQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "ingestion-job-detail",
            [jobId],
          )
        : (["anonymous", "ingestion-job-detail", jobId] as const),
    [principal, session.epoch, jobId],
  );

  const resultQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "ingestion-job-result",
            [jobId],
          )
        : (["anonymous", "ingestion-job-result", jobId] as const),
    [principal, session.epoch, jobId],
  );

  const stopObservation = useCallback(
    (reason: string) => {
      observingRef.current = false;
      setObserving(false);
      setStopReason(reason);
      void queryClient.cancelQueries({ queryKey: jobQueryKey, exact: true });
    },
    [queryClient, jobQueryKey],
  );

  // Track mount status across React <StrictMode> replay.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      observingRef.current = false;
      cancelAbortRef.current?.abort();
      cancelAbortRef.current = null;
      activeCancelIdRef.current = null;
    };
  }, []);

  // Reset state and cancel in-flight mutations on jobId or session change.
  useEffect(() => {
    cancelAbortRef.current?.abort();
    cancelAbortRef.current = null;
    activeCancelIdRef.current = null;
    advertisedStatusUrlRef.current = undefined;
    observingRef.current = autoObserve;
    observationStartedAtRef.current = Date.now();
    setObserving(autoObserve);
    setStopReason(null);
    setCancelDialogOpen(false);
    setCancelBusy(false);
    setCancelNotice(null);
    setCancelNeedsReread(false);
    setCopiedHandoff(false);
    return () => {
      observingRef.current = false;
      cancelAbortRef.current?.abort();
      cancelAbortRef.current = null;
      activeCancelIdRef.current = null;
    };
  }, [jobId, session.epoch, principal?.tenant_id, principal?.user_id, autoObserve]);

  // Hard local observation budget timer.
  useEffect(() => {
    if (!observing || session.status !== "authenticated") {
      return;
    }
    const remainingMs = computeRemainingObservationMs(
      observationStartedAtRef.current,
      maxObservationMs,
    );
    if (remainingMs <= 0) {
      stopObservation("observation_budget_elapsed");
      return;
    }
    const timer = setTimeout(() => {
      stopObservation("observation_budget_elapsed");
    }, remainingMs);
    return () => {
      clearTimeout(timer);
    };
  }, [observing, session.status, maxObservationMs, stopObservation]);

  // Query 1: Authoritative ingestion job status (with optional bounded non-overlapping polling).
  const jobQuery = useQuery<JobQueryData>({
    queryKey: jobQueryKey,
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const targetJobId = jobId;
      const targetEpoch = session.epoch;
      let maxTotalElapsedMs = 8_000;
      if (observingRef.current) {
        const remaining = computeRemainingObservationMs(
          observationStartedAtRef.current,
          maxObservationMs,
        );
        if (remaining <= 0) {
          throw new ObservationBudgetExceededError(maxObservationMs);
        }
        maxTotalElapsedMs = Math.min(8_000, remaining);
      }

      const res = await executeReadWithRetry(
        (_attempt, ctx) => {
          if (jobIdRef.current !== targetJobId || epochRef.current !== targetEpoch) {
            throw new ObservationStoppedError();
          }
          return runtime.managementClient.getIngestionJob(targetJobId, {
            ...(advertisedStatusUrlRef.current !== undefined
              ? { advertisedUrl: advertisedStatusUrlRef.current }
              : {}),
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          });
        },
        { service: "management", signal, maxTotalElapsedMs },
      );

      // Reject late response if jobId or session changed while in flight.
      if (jobIdRef.current !== targetJobId || epochRef.current !== targetEpoch) {
        throw new ObservationStoppedError();
      }
      advertisedStatusUrlRef.current = res.data.status_url;
      return {
        job: res.data,
        requestId: res.requestId,
        observedAtMs: Date.now(),
      };
    },
  });

  const jobFailure = useMemo(() => {
    if (
      !jobQuery.error ||
      jobQuery.error instanceof ObservationBudgetExceededError ||
      jobQuery.error instanceof ObservationStoppedError
    ) {
      return null;
    }
    return normalizeApiFailure(jobQuery.error, {
      service: "management",
      operationKind: "read",
    });
  }, [jobQuery.error]);

  const currentJob = jobFailure?.status === 403 || jobFailure?.status === 404
    ? null
    : (jobQuery.data?.job ?? null);

  // Bounded, strictly non-overlapping status polling scheduler driven by evaluateIngestionPollDecision.
  // Only schedules the next read after the current fetch settles (`!jobQuery.isFetching`) and stops
  // cleanly on terminal state, auth/404, logout, jobId change, unmount, or budget exhaustion.
  useEffect(() => {
    if (!observing || session.status !== "authenticated" || !principal) {
      return;
    }
    if (jobQuery.isFetching) {
      return;
    }
    if (jobQuery.error instanceof ObservationBudgetExceededError) {
      observingRef.current = false;
      setObserving(false);
      setStopReason("observation_budget_elapsed");
      return;
    }
    const elapsed = Math.max(0, Date.now() - observationStartedAtRef.current);
    const decision = evaluateIngestionPollDecision({
      observing: observingRef.current,
      sessionActive: session.status === "authenticated",
      latestState: currentJob?.state ?? null,
      latestFailure: jobFailure,
      elapsedObservationMs: elapsed,
      options: { intervalMs, maxObservationMs },
    });
    if (!decision.continuePolling) {
      observingRef.current = false;
      setObserving(false);
      setStopReason(decision.reason);
      return;
    }
    const timer = setTimeout(() => {
      if (observingRef.current && epochRef.current === session.epoch && jobIdRef.current === jobId) {
        void jobQuery.refetch();
      }
    }, decision.nextDelayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [
    observing,
    session.status,
    session.epoch,
    principal,
    jobId,
    jobQuery.isFetching,
    jobQuery.dataUpdatedAt,
    jobQuery.errorUpdatedAt,
    jobQuery.error,
    currentJob?.state,
    jobFailure,
    intervalMs,
    maxObservationMs,
    jobQuery.refetch,
  ]);

  // Scoped cache cleanup on confirmed 403/404 authorization/visibility loss.
  useEffect(() => {
    if (jobFailure?.status === 403 || jobFailure?.status === 404) {
      void queryClient.cancelQueries({ queryKey: jobQueryKey, exact: true });
      void queryClient.cancelQueries({ queryKey: resultQueryKey, exact: true });
      queryClient.removeQueries({ queryKey: resultQueryKey, exact: true });
      const cached = queryClient.getQueryCache().find({ queryKey: jobQueryKey, exact: true });
      if (cached && cached.state.data !== undefined) {
        cached.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [jobFailure?.status, queryClient, jobQueryKey, resultQueryKey]);

  // Query 2: Publication Gate — ONLY fetch `/result` when authoritative state is PUBLISHED.
  // Validates returned snapshot_id, job_id, source_id, source_version, and SHA-256 digests
  // against the authoritative observed job (B2-F04).
  const isPublished = currentJob?.state === "PUBLISHED";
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

  // Scoped eviction of cached publication result on confirmed 403/404 so revoked result data
  // cannot resurface without a fresh authoritative GET /result (B2-F04).
  useEffect(() => {
    if (resultFailure?.status === 403 || resultFailure?.status === 404) {
      void queryClient.cancelQueries({ queryKey: resultQueryKey, exact: true });
      const cached = queryClient.getQueryCache().find({ queryKey: resultQueryKey, exact: true });
      if (cached && cached.state.data !== undefined) {
        cached.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [resultFailure?.status, queryClient, resultQueryKey]);

  // Never render or construct handoff from stale/failed result or preallocated snapshot_id.
  const publishedSnapshot =
    !isPublished || resultFailure !== null ? null : (resultQuery.data?.snapshot ?? null);
  const handoff = useMemo(() => {
    if (!publishedSnapshot) return null;
    try {
      return buildPublishedSnapshotHandoff(publishedSnapshot);
    } catch {
      return null;
    }
  }, [publishedSnapshot]);

  const handleStartObserving = () => {
    if (!currentJob || isTerminalIngestionJobState(currentJob.state)) return;
    observationStartedAtRef.current = Date.now();
    observingRef.current = true;
    setObserving(true);
    setStopReason(null);
    void jobQuery.refetch();
  };

  const handleStopObserving = () => {
    stopObservation("user_stopped");
  };

  const handleManualRefresh = async () => {
    const targetJobId = jobId;
    const targetEpoch = session.epoch;
    const refreshed = await jobQuery.refetch();
    if (
      !mountedRef.current ||
      epochRef.current !== targetEpoch ||
      jobIdRef.current !== targetJobId
    ) {
      return;
    }
    if (!refreshed.isError && !refreshed.error && refreshed.data) {
      setCancelNeedsReread(false);
      if (refreshed.data.job.state === "PUBLISHED") {
        void resultQuery.refetch();
      }
    }
  };

  const canCancel =
    canRequestIngestionCancel(session) &&
    currentJob !== null &&
    !isTerminalIngestionJobState(currentJob.state);

  const handleConfirmCancel = async () => {
    // Re-verify current permission, non-terminal state, and exclusive lock at confirmation time (B2-F03).
    if (
      activeCancelIdRef.current !== null ||
      !canRequestIngestionCancel(session) ||
      !currentJob ||
      isTerminalIngestionJobState(currentJob.state)
    ) {
      return;
    }

    const cancelId = nextCancelIdRef.current + 1;
    nextCancelIdRef.current = cancelId;
    activeCancelIdRef.current = cancelId;

    const targetJobId = jobId;
    const targetEpoch = session.epoch;
    const controller = new AbortController();
    cancelAbortRef.current = controller;
    setCancelBusy(true);
    setCancelNotice(null);

    const isCancelOwned = () =>
      mountedRef.current &&
      activeCancelIdRef.current === cancelId &&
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

      // Immediately reread authoritative job status after HTTP 202 acceptance.
      const reread = await jobQuery.refetch();
      // Recheck ownership AFTER awaiting status readback (job switch or logout may have occurred).
      if (!isCancelOwned()) {
        return;
      }

      // Explicitly inspect refetch outcome; NEVER use stale cached data or mutation response to
      // claim an authoritative readback succeeded (B2-F03).
      if (reread.isError || reread.error || !reread.data) {
        const readbackFailure = normalizeApiFailure(
          reread.error ?? new Error("Authoritative status readback did not return job data"),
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

      const observedState = reread.data.job.state;
      setCancelNeedsReread(false);
      setCancelNotice({
        kind: "accepted",
        message:
          observedState === "CANCELLED"
            ? "Cancellation accepted (HTTP 202) and authoritative status readback confirmed state CANCELLED."
            : `Cancellation request accepted (HTTP 202). Authoritative status readback reports state ${observedState} (cancel_requested=${String(reread.data.job.cancel_requested)}). Remote worker stop is not confirmed until state reaches CANCELLED.`,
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
        // Require authoritative status reread before allowing another explicit cancel request.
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
      // Strictly fenced lock release: an older aborted/stale cancellation can NEVER unlock a newer one.
      if (activeCancelIdRef.current === cancelId) {
        if (cancelAbortRef.current === controller) {
          cancelAbortRef.current = null;
        }
        activeCancelIdRef.current = null;
        if (mountedRef.current) {
          setCancelBusy(false);
        }
      }
    }
  };

  const handleCopyHandoff = async () => {
    if (!handoff) return;
    const json = serializeSnapshotReferenceJson(handoff);
    try {
      await globalThis.navigator?.clipboard?.writeText(json);
      setCopiedHandoff(true);
    } catch {
      setCopiedHandoff(false);
    }
  };

  return (
    <div data-testid="ingestion-job-detail-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title={`Ingestion Job: ${jobId}`}
        subtitle="Authoritative ingestion job observation, lifecycle state, cancellation controls, and published raw snapshot gate."
        actions={
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <AppLink to="/studio/ingestion/jobs" className="ml-btn">
              Back to Ingestion Jobs
            </AppLink>
            <Button
              onClick={() => void handleManualRefresh()}
              data-testid="job-detail-refresh"
            >
              Refresh Status
            </Button>
          </div>
        }
      />

      {jobQuery.isPending ? (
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
          <ResourceDetailLayout
            title={`Job ${currentJob.job_id}`}
            summaryBanner={
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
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
                      label="cancel_requested = true"
                      tone="warn"
                      testId="job-detail-cancel-requested-badge"
                    />
                  )}
                  {observing && (
                    <StatusIndicator
                      label={`Observing (${intervalMs}ms bounded)`}
                      tone="info"
                      testId="job-detail-observing-badge"
                    />
                  )}
                </div>
                <div style={{ fontSize: 13 }} data-testid="job-detail-state-summary">
                  {ingestionStateSummary(currentJob.state)}
                </div>
                {stopReason && (
                  <div className="ml-muted" style={{ fontSize: 12 }} data-testid="job-observation-stop-reason">
                    Observation stopped: <code>{stopReason}</code>
                    {stopReason === "user_stopped"
                      ? " (UI observation stopped locally; backend ingestion job was NOT cancelled)."
                      : stopReason === "observation_budget_elapsed"
                        ? " (local observation budget elapsed; backend ingestion job was NOT cancelled)."
                        : "."}
                  </div>
                )}
              </div>
            }
            metadata={[
              { label: "Job ID", value: <code>{currentJob.job_id}</code> },
              { label: "State", value: <code>{currentJob.state}</code> },
              { label: "Revision", value: <code>{currentJob.revision}</code> },
              {
                label: "Approved Source",
                value: (
                  <code>
                    {currentJob.source_id}@{currentJob.source_version}
                  </code>
                ),
              },
              {
                label: "Attempt ID",
                value: currentJob.attempt_id ? (
                  <code>{currentJob.attempt_id}</code>
                ) : (
                  <span className="ml-muted">unclaimed</span>
                ),
              },
              { label: "Attempt Count", value: <code>{currentJob.attempt_count}</code> },
              {
                label: "Snapshot ID",
                value: (
                  <span data-testid="job-detail-snapshot-id">
                    <code>{currentJob.snapshot_id}</code>{" "}
                    {currentJob.state !== "PUBLISHED" ? (
                      <span className="ml-muted">(preallocated — NOT published)</span>
                    ) : (
                      <span className="ml-muted">(published — verify via /result below)</span>
                    )}
                  </span>
                ),
              },
              {
                label: "Created At",
                value: (
                  <span>
                    <code>{formatUtcTimestamp(currentJob.created_at)}</code>{" "}
                    <span className="ml-muted">
                      (Local: {formatLocalTimestamp(currentJob.created_at)})
                    </span>
                  </span>
                ),
              },
              {
                label: "Deadline",
                value: (
                  <span>
                    <code>{formatUtcTimestamp(currentJob.deadline)}</code>{" "}
                    <span className="ml-muted">
                      (Local: {formatLocalTimestamp(currentJob.deadline)})
                    </span>
                  </span>
                ),
              },
              {
                label: "Cancel Requested",
                value: <code>{String(currentJob.cancel_requested)}</code>,
              },
              {
                label: "Error Code",
                value: currentJob.error_code ? (
                  <code data-testid="job-detail-error-code">{currentJob.error_code}</code>
                ) : (
                  <span className="ml-muted">none</span>
                ),
              },
              { label: "Trusted Status URL", value: <code>{currentJob.status_url}</code> },
              { label: "Trusted Result URL", value: <code>{currentJob.result_url}</code> },
              {
                label: "Last Observed At",
                value: jobQuery.data?.observedAtMs ? (
                  <code>{new Date(jobQuery.data.observedAtMs).toISOString()}</code>
                ) : (
                  <span className="ml-muted">unknown</span>
                ),
              },
            ]}
            actions={
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {!isTerminalIngestionJobState(currentJob.state) && (
                  <>
                    {observing ? (
                      <Button
                        size="sm"
                        onClick={handleStopObserving}
                        data-testid="ingestion-stop-observing"
                      >
                        Stop Observing (Does Not Cancel Job)
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={handleStartObserving}
                        data-testid="ingestion-start-observing"
                      >
                        Start Observing
                      </Button>
                    )}
                  </>
                )}
                {canCancel && (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={cancelBusy || cancelNeedsReread}
                    onClick={() => setCancelDialogOpen(true)}
                    data-testid="ingestion-cancel-button"
                  >
                    {cancelNeedsReread
                      ? "Refresh Status Before Cancelling"
                      : "Request Job Cancellation"}
                  </Button>
                )}
              </div>
            }
            testId="job-detail-layout"
          >
            <DiagnosticReference
              requestId={jobQuery.data?.requestId}
              status={200}
              service="management"
            />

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
                      Reread Authoritative Job Status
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
          </ResourceDetailLayout>

          {/* FE07-T07 Publication Gate: Authoritative Job Result */}
          <section
            className="ml-card"
            style={{ marginTop: 16 }}
            data-testid="job-publication-gate-section"
          >
            <h2 className="ml-card-title">Published Raw Snapshot Result (Publication Gate)</h2>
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
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                  <StatusIndicator label="Durably Published" tone="ok" />
                  <AppLink
                    to={`/studio/snapshots/${publishedSnapshot.snapshot_id}`}
                    className="ml-btn ml-btn-primary ml-btn-sm"
                    data-testid="job-result-open-snapshot-link"
                  >
                    Open Published Raw Snapshot
                  </AppLink>
                  <Button
                    size="sm"
                    onClick={() => void handleCopyHandoff()}
                    data-testid="job-result-copy-handoff"
                  >
                    {copiedHandoff ? "Copied Snapshot Reference" : "Copy Snapshot Reference"}
                  </Button>
                </div>

                <dl className="ml-dl">
                  <dt>Snapshot ID</dt>
                  <dd>
                    <code data-testid="result-snapshot-id">{publishedSnapshot.snapshot_id}</code>
                  </dd>
                  <dt>Manifest Digest</dt>
                  <dd>
                    <code data-testid="result-manifest-digest">
                      {publishedSnapshot.manifest_digest}
                    </code>
                  </dd>
                  <dt>Content Digest</dt>
                  <dd>
                    <code data-testid="result-content-digest">
                      {publishedSnapshot.content_digest}
                    </code>
                  </dd>
                  <dt>Source Configuration Digest</dt>
                  <dd>
                    <code data-testid="result-source-config-digest">
                      {publishedSnapshot.source_configuration_digest}
                    </code>
                  </dd>
                  <dt>Upstream Source Revision</dt>
                  <dd>
                    <code>{publishedSnapshot.source_revision}</code>
                  </dd>
                  <dt>Records / Size</dt>
                  <dd>
                    <code>{publishedSnapshot.record_count.toLocaleString("en-US")}</code> records ·{" "}
                    <code>{formatByteCount(publishedSnapshot.size_bytes)}</code>
                  </dd>
                </dl>
                <DiagnosticReference
                  requestId={resultQuery.data?.requestId}
                  status={200}
                  service="management"
                />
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
