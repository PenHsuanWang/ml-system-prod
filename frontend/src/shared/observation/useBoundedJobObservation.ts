/**
 * Reusable TanStack Query hook for bounded, non-overlapping, domain-parameterized
 * asynchronous resource observation (FE05-T01).
 *
 * Reuses existing `executeReadWithRetry`, `SessionQueryCacheManager`, and `normalizeApiFailure`
 * without introducing a second retry owner or custom scheduler library.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ServiceKey } from "../../api/config";
import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { SessionSnapshot } from "../auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../query/sessionQueryCache";
import { executeReadWithRetry } from "../retry/retryPolicy";
import {
  appendObservationTimeline,
  classifyObservationState,
  computeRemainingObservationMs,
  evaluateBoundedObservationDecision,
  isAuthorizationOrVisibilityFailure,
  ObservationBudgetExceededError,
  ObservationStoppedError,
  resolveObservationVisibility,
  type JobObservationPolicy,
  type ObservationStopReason,
  type ObservationTimelineEntry,
} from "./jobObservation";

export interface BoundedStatusReadResult<TDetail> {
  readonly data: TDetail;
  readonly requestId: string | null;
}

export interface UseBoundedJobObservationOptions<TDetail> {
  readonly session: SessionSnapshot;
  readonly service: ServiceKey;
  /** Protected query resource key segment (e.g. "training-job-detail", "ingestion-job-detail"). */
  readonly resourceKey: string;
  readonly resourceId: string | null;
  readonly policy: JobObservationPolicy<TDetail>;
  readonly readStatus: (params: {
    readonly resourceId: string;
    readonly advertisedStatusUrl?: string | undefined;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
  }) => Promise<BoundedStatusReadResult<TDetail>>;
  readonly pollIntervalMs?: number | undefined;
  readonly observationBudgetMs?: number | undefined;
  readonly autoStart?: boolean | undefined;
}

export interface BoundedJobObservationState<TDetail> {
  readonly detail: TDetail | null;
  readonly requestId: string | null;
  readonly failure: ApiFailure | null;
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly observing: boolean;
  readonly stopReason: ObservationStopReason | null;
  readonly suppressProtectedState: boolean;
  readonly resultAvailable: boolean;
  readonly lastObservedIso: string | null;
  readonly timeline: readonly ObservationTimelineEntry[];
  readonly stop: () => void;
  readonly resume: () => void;
}

export function useBoundedJobObservation<TDetail>(
  options: UseBoundedJobObservationOptions<TDetail>,
): BoundedJobObservationState<TDetail> {
  const {
    session,
    service,
    resourceKey,
    resourceId,
    policy,
    readStatus,
    pollIntervalMs = policy.defaultPollIntervalMs,
    observationBudgetMs = policy.defaultObservationBudgetMs,
    autoStart = true,
  } = options;

  const principal = session.principal;
  const isAuthenticated = Boolean(principal && session.status === "authenticated");
  const queryClient = useQueryClient();

  const [observing, setObserving] = useState(autoStart);
  const [observationStartedAt, setObservationStartedAt] = useState<number>(() => Date.now());
  const [stopReason, setStopReason] = useState<ObservationStopReason | null>(null);
  const [timeline, setTimeline] = useState<readonly ObservationTimelineEntry[]>([]);
  const [lastObservedIso, setLastObservedIso] = useState<string | null>(null);
  const [latchedAuthFailure, setLatchedAuthFailure] = useState<ApiFailure | null>(null);

  const statusUrlRef = useRef<string | undefined>(undefined);
  const observingStateRef = useRef(observing);
  observingStateRef.current = observing;
  const observingRef = useRef(autoStart);
  const observationStartedAtRef = useRef<number>(observationStartedAt);
  const mountedRef = useRef(true);
  const activeResourceRef = useRef<string | null>(resourceId);
  const readStatusRef = useRef(readStatus);
  readStatusRef.current = readStatus;

  const queryKey = useMemo(
    () =>
      principal && resourceId
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            service,
            resourceKey,
            [resourceId],
          )
        : (["anonymous", service, resourceKey] as const),
    [principal, session.epoch, service, resourceKey, resourceId],
  );

  // Reset per-resource observation state cleanly whenever resourceId or session epoch changes
  // so prior timelines, status URLs, or stop reasons never bleed across resources or sessions.
  useEffect(() => {
    activeResourceRef.current = resourceId;
    statusUrlRef.current = undefined;
    const now = Date.now();
    observationStartedAtRef.current = now;
    setObservationStartedAt(now);
    setTimeline([]);
    setLastObservedIso(null);
    setStopReason(null);
    setLatchedAuthFailure(null);
    observingStateRef.current = autoStart;
    observingRef.current = autoStart;
    setObserving(autoStart);
  }, [resourceId, session.epoch, autoStart]);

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

  // Hard local observation budget timer: aborts in-flight status read when budget elapses
  // without cancelling the backend job or labelling timeout as backend job failure.
  useEffect(() => {
    if (!observing || !isAuthenticated || !resourceId) {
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
  }, [
    observing,
    isAuthenticated,
    resourceId,
    observationStartedAt,
    observationBudgetMs,
    queryClient,
    queryKey,
  ]);

  const query = useQuery({
    queryKey,
    enabled: Boolean(isAuthenticated && resourceId && observing),
    queryFn: async ({ signal }) => {
      const targetId = resourceId!;
      if (!observingRef.current) {
        throw new ObservationStoppedError();
      }
      const remainingObservationMs = computeRemainingObservationMs(
        observationStartedAtRef.current,
        observationBudgetMs,
      );
      if (remainingObservationMs <= 0) {
        if (mountedRef.current && activeResourceRef.current === targetId) {
          observingRef.current = false;
          setObserving(false);
          setStopReason("observation_budget_elapsed");
        }
        throw new ObservationBudgetExceededError(observationBudgetMs);
      }
      return executeReadWithRetry(
        (_attempt, ctx) =>
          readStatusRef.current({
            resourceId: targetId,
            advertisedStatusUrl: statusUrlRef.current,
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          }),
        {
          service,
          signal,
          maxTotalElapsedMs: Math.min(8_000, remainingObservationMs),
        },
      );
    },
    refetchInterval: (q) => {
      if (!observingRef.current || !resourceId) {
        return false;
      }
      const rawData = q.state.data?.data ?? null;
      const matchedState =
        rawData !== null && policy.getResourceId(rawData) === resourceId
          ? policy.getState(rawData)
          : null;
      const latestFailure =
        q.state.error &&
        !(q.state.error instanceof ObservationBudgetExceededError) &&
        !(q.state.error instanceof ObservationStoppedError)
          ? normalizeApiFailure(q.state.error, { service, operationKind: "read" })
          : null;
      const decision = evaluateBoundedObservationDecision({
        policy,
        observing: observingRef.current,
        sessionActive: session.status === "authenticated",
        latestState: matchedState,
        latestFailure,
        elapsedObservationMs: Date.now() - observationStartedAtRef.current,
        options: { intervalMs: pollIntervalMs, maxObservationMs: observationBudgetMs },
      });
      return decision.continuePolling ? decision.nextDelayMs : false;
    },
  });

  const rawDetail: TDetail | null = query.data?.data ?? null;
  const isLocalNoticeError =
    query.error instanceof ObservationBudgetExceededError ||
    query.error instanceof ObservationStoppedError;

  const rawFailure: ApiFailure | null =
    query.isError &&
    !isLocalNoticeError &&
    stopReason !== "user_stopped" &&
    stopReason !== "observation_budget_elapsed"
      ? normalizeApiFailure(query.error, { service, operationKind: "read" })
      : null;

  const effectiveFailure = rawFailure ?? latchedAuthFailure;

  const visibility = resolveObservationVisibility({
    resourceId,
    detail: rawDetail,
    failure: effectiveFailure,
    stopReason,
    policy,
  });

  // Immediately clear protected timeline & purge cached protected query entry when authorization
  // or visibility is denied (401/403/404) while latching the failure banner for display.
  useEffect(() => {
    if (!isAuthorizationOrVisibilityFailure(rawFailure)) {
      return;
    }
    statusUrlRef.current = undefined;
    setLatchedAuthFailure(rawFailure);
    setTimeline([]);
    setLastObservedIso(null);
    queryClient.removeQueries({ queryKey, exact: true });
  }, [rawFailure, queryClient, queryKey]);

  // Append timeline & stop on terminal/unknown state only when detail is currently authorized & matched.
  useEffect(() => {
    const detail = visibility.visibleDetail;
    if (!detail || !resourceId || visibility.suppressProtectedState) {
      return;
    }
    if (policy.getStatusUrl) {
      statusUrlRef.current = policy.getStatusUrl(detail);
    }
    const nowIso = new Date().toISOString();
    setLastObservedIso(nowIso);
    setTimeline((prev) => appendObservationTimeline(prev, detail, policy, nowIso));

    const stateKind = classifyObservationState(policy, policy.getState(detail));
    if (stateKind === "terminal") {
      observingRef.current = false;
      setObserving(false);
      setStopReason("terminal_state");
    } else if (stateKind === "unknown" && policy.stopOnUnknownState) {
      observingRef.current = false;
      setObserving(false);
      setStopReason("unknown_state");
    }
  }, [visibility.visibleDetail, visibility.suppressProtectedState, resourceId, policy]);

  // Stop polling cleanly on terminal state, auth/visibility denial, session end, or budget elapsed.
  useEffect(() => {
    if (!observing) return;
    const latestState = visibility.visibleDetail ? policy.getState(visibility.visibleDetail) : null;
    const decision = evaluateBoundedObservationDecision({
      policy,
      observing,
      sessionActive: session.status === "authenticated",
      latestState,
      latestFailure: rawFailure,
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
  }, [
    observing,
    session.status,
    visibility.visibleDetail,
    rawFailure,
    observationStartedAt,
    pollIntervalMs,
    observationBudgetMs,
    policy,
    queryClient,
    queryKey,
  ]);

  const stop = useCallback(() => {
    observingStateRef.current = false;
    observingRef.current = false;
    setObserving(false);
    setStopReason("user_stopped");
    // Abort any in-flight status read locally without ever calling backend cancel.
    void queryClient.cancelQueries({ queryKey, exact: true });
  }, [queryClient, queryKey]);

  const resume = useCallback(() => {
    const now = Date.now();
    observationStartedAtRef.current = now;
    observingStateRef.current = true;
    observingRef.current = true;
    setObservationStartedAt(now);
    setStopReason(null);
    setLatchedAuthFailure(null);
    setObserving(true);
    void query.refetch();
  }, [query]);

  const visibleTimeline = visibility.suppressProtectedState ? [] : timeline;
  const resultAvailable =
    visibility.visibleDetail !== null && policy.isResultAvailable
      ? policy.isResultAvailable(visibility.visibleDetail)
      : false;

  return {
    detail: visibility.visibleDetail,
    requestId: visibility.visibleDetail !== null ? (query.data?.requestId ?? null) : null,
    failure: visibility.visibleFailure,
    isPending: query.isPending,
    isFetching: query.isFetching,
    observing,
    stopReason,
    suppressProtectedState: visibility.suppressProtectedState,
    resultAvailable,
    lastObservedIso: visibility.suppressProtectedState ? null : lastObservedIso,
    timeline: visibleTimeline,
    stop,
    resume,
  };
}
