/**
 * Reusable TanStack QueryObserver controller and React hook for bounded, non-overlapping,
 * domain-parameterized asynchronous resource observation (FE05-T01 / A2-FIX Finding 04).
 *
 * - Synchronously isolates per-resource and per-session state (timeline, status URL,
 *   stop reason, timestamps, and authorization state) before paint on context switch.
 * - Keeps previously denied protected data suppressed across `resume()` until a fresh,
 *   authorized, identity-matching response actually succeeds.
 * - Reuses existing `executeReadWithRetry`, `QueryClient`, and `normalizeApiFailure`
 *   without introducing a second retry owner or custom scheduler library.
 */

import {
  focusManager,
  QueryObserver,
  useQueryClient,
  type QueryClient,
  type QueryObserverResult,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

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
  /**
   * When `autoStart` is `false`, set `loadInitial: true` to perform a single authoritative
   * status read when the context becomes active without starting automatic polling.
   * Defaults to `false`.
   */
  readonly loadInitial?: boolean | undefined;
}

export type BoundedObservationRefreshResult<TDetail> =
  | {
      readonly status: "ok";
      readonly detail: TDetail;
      readonly requestId: string | null;
    }
  | {
      readonly status: "error";
      readonly failure: ApiFailure;
    }
  | {
      readonly status: "cancelled";
    }
  | {
      readonly status: "context_lost";
    };

export interface BoundedJobObservationSnapshot<TDetail> {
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
}

export interface BoundedJobObservationState<TDetail>
  extends BoundedJobObservationSnapshot<TDetail> {
  readonly stop: () => void;
  readonly resume: () => void;
  /**
   * Execute a single awaitable authoritative status read for the current context without
   * starting automatic polling or resetting the observation budget.
   */
  readonly refresh: () => Promise<BoundedObservationRefreshResult<TDetail>>;
}

function buildContextKey<TDetail>(options: UseBoundedJobObservationOptions<TDetail>): string | null {
  const principal = options.session.principal;
  if (!principal || options.session.status !== "authenticated" || !options.resourceId) {
    return null;
  }
  return [
    options.session.epoch,
    principal.tenant_id,
    principal.user_id,
    options.service,
    options.resourceKey,
    options.resourceId,
  ].join("::");
}

function buildQueryKey<TDetail>(
  options: UseBoundedJobObservationOptions<TDetail>,
): readonly (string | number | boolean | null)[] {
  const principal = options.session.principal;
  if (principal && options.resourceId) {
    return buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      options.session.epoch,
      principal,
      options.service,
      options.resourceKey,
      [options.resourceId],
    );
  }
  return Object.freeze(["anonymous", options.service, options.resourceKey]);
}

type ObservationQueryKey = readonly (string | number | boolean | null)[];

/**
 * Framework-free TanStack `QueryObserver` controller implementing synchronous context
 * isolation, non-overlapping polling, hard local budgets, and authorization-loss recovery.
 */
export class BoundedJobObservationController<TDetail> {
  #queryClient: QueryClient;
  #options: UseBoundedJobObservationOptions<TDetail>;
  #observer: QueryObserver<
    BoundedStatusReadResult<TDetail>,
    Error,
    BoundedStatusReadResult<TDetail>,
    BoundedStatusReadResult<TDetail>,
    ObservationQueryKey
  >;
  #unsubscribeObserver: (() => void) | null = null;
  #unsubscribeFocus: (() => void) | null = null;
  readonly #listeners = new Set<() => void>();

  #contextKey: string | null;
  #queryKey: ObservationQueryKey;
  #contextSeq = 0;
  #mounted = false;

  #observing: boolean;
  #initialLoadPending: boolean;
  #observationStartedAt: number;
  #stopReason: ObservationStopReason | null = null;
  #suppressPreStopError = false;
  #timeline: readonly ObservationTimelineEntry[] = [];
  #lastObservedIso: string | null = null;
  #statusUrl: string | undefined = undefined;
  #latchedAuthFailure: ApiFailure | null = null;
  #awaitingAuthorizedRecovery = false;
  #lastProcessedDataUpdatedAt = 0;
  #readRunSeq = 0;
  #completedReadSeq = 0;
  #lastProcessedReadSeq = 0;
  #lastErrorRunSeq = 0;
  #lastReadError: unknown = null;
  #refreshSeq = 0;
  #activeRefreshId: number | null = null;
  #cancellingForRefreshCount = 0;
  #stopSeq = 0;
  #budgetTimer: ReturnType<typeof setTimeout> | null = null;
  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #deferredPollWhileHidden = false;

  #snapshot: BoundedJobObservationSnapshot<TDetail>;

  constructor(queryClient: QueryClient, options: UseBoundedJobObservationOptions<TDetail>) {
    this.#queryClient = queryClient;
    this.#options = options;
    this.#contextKey = buildContextKey(options);
    this.#queryKey = buildQueryKey(options);
    const autoStart = options.autoStart ?? true;
    this.#observing = Boolean(autoStart && this.#contextKey !== null);
    this.#initialLoadPending = Boolean(
      !autoStart && (options.loadInitial ?? false) && this.#contextKey !== null,
    );
    this.#observationStartedAt = Date.now();
    this.#observer = new QueryObserver(queryClient, this.#buildObserverOptions());
    this.#snapshot = this.#computeSnapshot(this.#observer.getCurrentResult());
  }

  #pollIntervalMs(): number {
    return this.#options.pollIntervalMs ?? this.#options.policy.defaultPollIntervalMs;
  }

  #observationBudgetMs(): number {
    return this.#options.observationBudgetMs ?? this.#options.policy.defaultObservationBudgetMs;
  }

  #isContextActive(): boolean {
    return (
      this.#contextKey !== null &&
      this.#options.session.status === "authenticated" &&
      this.#options.session.principal !== null &&
      this.#options.resourceId !== null
    );
  }

  #clearBudgetTimer(): void {
    if (this.#budgetTimer !== null) {
      clearTimeout(this.#budgetTimer);
      this.#budgetTimer = null;
    }
  }

  #clearPollTimer(): void {
    if (this.#pollTimer !== null) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = null;
    }
    this.#deferredPollWhileHidden = false;
  }

  #dispatchScheduledPoll(capturedSeq: number): void {
    if (
      !this.#mounted ||
      !this.#observing ||
      this.#contextSeq !== capturedSeq ||
      !this.#isContextActive()
    ) {
      return;
    }
    if (
      computeRemainingObservationMs(
        this.#observationStartedAt,
        this.#observationBudgetMs(),
      ) <= 0
    ) {
      this.#observing = false;
      this.#stopReason = "observation_budget_elapsed";
      this.#suppressPreStopError = true;
      this.#clearPollTimer();
      this.#clearBudgetTimer();
      this.#syncObserverOptions();
      this.#emit();
      return;
    }
    if (!focusManager.isFocused()) {
      this.#deferredPollWhileHidden = true;
      return;
    }
    this.#deferredPollWhileHidden = false;
    if (!this.#observer.getCurrentResult().isFetching) {
      void this.#observer.refetch({ cancelRefetch: false });
    }
  }

  #armBudgetTimer(): void {
    this.#clearBudgetTimer();
    if (!this.#mounted || !this.#observing || !this.#isContextActive()) {
      return;
    }
    const capturedSeq = this.#contextSeq;
    const budgetMs = this.#observationBudgetMs();
    const remainingMs = computeRemainingObservationMs(this.#observationStartedAt, budgetMs);
    const stopForBudget = () => {
      if (!this.#mounted || !this.#observing || this.#contextSeq !== capturedSeq) {
        return;
      }
      this.#observing = false;
      this.#stopReason = "observation_budget_elapsed";
      this.#clearPollTimer();
      this.#clearBudgetTimer();
      this.#syncObserverOptions();
      if (this.#activeRefreshId === null) {
        this.#suppressPreStopError = true;
        void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
      }
      this.#emit();
    };
    if (remainingMs <= 0) {
      stopForBudget();
      return;
    }
    this.#budgetTimer = setTimeout(stopForBudget, remainingMs);
  }

  #buildObserverOptions() {
    const queryKey = this.#queryKey;
    const enabled =
      this.#mounted && this.#isContextActive() && (this.#observing || this.#initialLoadPending);
    const capturedContextSeq = this.#contextSeq;
    const targetResourceId = this.#options.resourceId;
    const { service } = this.#options;
    const observationBudgetMs = this.#observationBudgetMs();

    return {
      queryKey,
      enabled,
      retry: false as const,
      refetchOnWindowFocus: false as const,
      refetchOnReconnect: false as const,
      refetchInterval: false as const,
      queryFn: async ({ signal }: { readonly signal: AbortSignal }) => {
        const isExplicitRefresh = this.#activeRefreshId !== null;
        const isInitialLoad = !this.#observing && !isExplicitRefresh && this.#initialLoadPending;
        if (
          !this.#mounted ||
          (!this.#observing && !isExplicitRefresh && !isInitialLoad) ||
          !targetResourceId ||
          this.#contextSeq !== capturedContextSeq
        ) {
          throw new ObservationStoppedError();
        }
        let maxTotalElapsedMs = 8_000;
        if (this.#observing && !isExplicitRefresh) {
          const remainingObservationMs = computeRemainingObservationMs(
            this.#observationStartedAt,
            observationBudgetMs,
          );
          if (remainingObservationMs <= 0) {
            if (this.#mounted && this.#contextSeq === capturedContextSeq) {
              this.#observing = false;
              this.#stopReason = "observation_budget_elapsed";
              this.#suppressPreStopError = true;
              this.#clearBudgetTimer();
              this.#emit();
            }
            throw new ObservationBudgetExceededError(observationBudgetMs);
          }
          maxTotalElapsedMs = Math.min(8_000, remainingObservationMs);
        }

        const runId = ++this.#readRunSeq;
        const advertisedStatusUrl = this.#statusUrl;
        try {
          const result = await executeReadWithRetry(
            (_attempt, ctx) =>
              this.#options.readStatus({
                resourceId: targetResourceId,
                advertisedStatusUrl,
                signal: ctx.signal,
                timeoutMs: ctx.remainingMs,
              }),
            {
              service,
              signal,
              maxTotalElapsedMs,
            },
          );

          // Fence late responses after unmount, resource switch, or session rotation.
          if (!this.#mounted || this.#contextSeq !== capturedContextSeq) {
            throw new ObservationStoppedError();
          }
          this.#completedReadSeq = runId;
          return result;
        } catch (error) {
          if (this.#contextSeq === capturedContextSeq) {
            this.#lastErrorRunSeq = runId;
            this.#lastReadError = error;
          }
          throw error;
        }
      },
    };
  }

  #syncObserverOptions(): void {
    this.#observer.setOptions(this.#buildObserverOptions());
  }

  #extractRawFailure(
    result: QueryObserverResult<BoundedStatusReadResult<TDetail>, Error>,
  ): ApiFailure | null {
    const isLocalNotice =
      result.error instanceof ObservationBudgetExceededError ||
      result.error instanceof ObservationStoppedError;
    if (!result.isError || isLocalNotice || this.#suppressPreStopError) {
      return null;
    }
    return normalizeApiFailure(result.error, {
      service: this.#options.service,
      operationKind: "read",
    });
  }

  #handleObserverResult(
    result: QueryObserverResult<BoundedStatusReadResult<TDetail>, Error>,
  ): void {
    if (!this.#mounted) {
      return;
    }
    const { policy, resourceId } = this.#options;
    const rawFailure = this.#extractRawFailure(result);

    // 1. Authorization or visibility denial (401/403/404): immediately purge cached data,
    //    wipe timeline/statusUrl, latch failure, and stop polling.
    if (isAuthorizationOrVisibilityFailure(rawFailure)) {
      this.#latchedAuthFailure = rawFailure;
      this.#awaitingAuthorizedRecovery = false;
      this.#initialLoadPending = false;
      this.#statusUrl = undefined;
      this.#timeline = [];
      this.#lastObservedIso = null;
      this.#observing = false;
      this.#stopReason =
        rawFailure!.status === 404 ? "not_found" : "auth_or_access_denied";
      this.#clearPollTimer();
      this.#clearBudgetTimer();
      this.#queryClient.removeQueries({ queryKey: this.#queryKey, exact: true });
      this.#syncObserverOptions();
      this.#emit();
      return;
    }

    // 2. Fresh authorized, identity-matching response: clears any latched auth failure ONLY now.
    const candidateDetail =
      !result.isError && result.data ? result.data.data : null;
    const isFreshUpdate =
      candidateDetail !== null &&
      resourceId !== null &&
      policy.getResourceId(candidateDetail) === resourceId &&
      (this.#completedReadSeq > this.#lastProcessedReadSeq ||
        result.dataUpdatedAt > this.#lastProcessedDataUpdatedAt);

    if (isFreshUpdate && candidateDetail !== null) {
      this.#lastProcessedReadSeq = this.#completedReadSeq;
      this.#lastProcessedDataUpdatedAt = result.dataUpdatedAt;
      if (this.#awaitingAuthorizedRecovery || this.#latchedAuthFailure !== null) {
        this.#latchedAuthFailure = null;
        this.#awaitingAuthorizedRecovery = false;
        if (
          this.#stopReason === "auth_or_access_denied" ||
          this.#stopReason === "not_found"
        ) {
          this.#stopReason = null;
        }
      }
      if (policy.getStatusUrl) {
        this.#statusUrl = policy.getStatusUrl(candidateDetail);
      }
      const nowIso = new Date().toISOString();
      this.#lastObservedIso = nowIso;
      this.#timeline = appendObservationTimeline(this.#timeline, candidateDetail, policy, nowIso);

      const stateKind = classifyObservationState(policy, policy.getState(candidateDetail));
      if (stateKind === "terminal" && this.#observing) {
        this.#observing = false;
        this.#stopReason = "terminal_state";
        this.#clearPollTimer();
        this.#clearBudgetTimer();
        this.#syncObserverOptions();
      } else if (stateKind === "unknown" && policy.stopOnUnknownState) {
        this.#observing = false;
        this.#stopReason = "unknown_state";
        this.#clearPollTimer();
        this.#clearBudgetTimer();
        this.#syncObserverOptions();
      }
    }

    // Complete one-shot initial load once its fetch settles so automatic polling does not start.
    if (
      this.#initialLoadPending &&
      !result.isFetching &&
      (!result.isPending || result.isError)
    ) {
      this.#initialLoadPending = false;
      this.#syncObserverOptions();
    }

    // 3. Re-evaluate stop conditions and schedule strictly non-overlapping next poll after settlement.
    if (this.#observing) {
      if (result.isFetching || this.#cancellingForRefreshCount > 0) {
        this.#clearPollTimer();
      } else {
        const latestState =
          candidateDetail && resourceId && policy.getResourceId(candidateDetail) === resourceId
            ? policy.getState(candidateDetail)
            : null;
        const decision = evaluateBoundedObservationDecision({
          policy,
          observing: this.#observing,
          sessionActive: this.#options.session.status === "authenticated",
          latestState,
          latestFailure: rawFailure,
          elapsedObservationMs: Date.now() - this.#observationStartedAt,
          options: {
            intervalMs: this.#pollIntervalMs(),
            maxObservationMs: this.#observationBudgetMs(),
          },
        });
        if (!decision.continuePolling && decision.reason !== "user_stopped") {
          this.#observing = false;
          this.#stopReason = decision.reason;
          this.#clearPollTimer();
          this.#clearBudgetTimer();
          if (decision.reason === "observation_budget_elapsed") {
            this.#suppressPreStopError = true;
            void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
          }
          this.#syncObserverOptions();
        } else if (decision.continuePolling) {
          this.#clearPollTimer();
          const capturedSeq = this.#contextSeq;
          this.#pollTimer = setTimeout(() => {
            this.#pollTimer = null;
            this.#dispatchScheduledPoll(capturedSeq);
          }, decision.nextDelayMs);
        }
      }
    } else {
      this.#clearPollTimer();
    }

    this.#emit(result);
  }

  #computeSnapshot(
    result: QueryObserverResult<BoundedStatusReadResult<TDetail>, Error>,
  ): BoundedJobObservationSnapshot<TDetail> {
    const rawDetail = result.data?.data ?? null;
    const rawFailure = this.#extractRawFailure(result);
    const effectiveFailure = rawFailure ?? this.#latchedAuthFailure;

    const visibility = resolveObservationVisibility({
      resourceId: this.#options.resourceId,
      detail: this.#awaitingAuthorizedRecovery ? null : rawDetail,
      failure: effectiveFailure,
      stopReason: this.#stopReason,
      policy: this.#options.policy,
    });

    const suppress = visibility.suppressProtectedState || this.#awaitingAuthorizedRecovery;
    const visibleDetail = suppress ? null : visibility.visibleDetail;
    const resultAvailable =
      visibleDetail !== null && this.#options.policy.isResultAvailable
        ? this.#options.policy.isResultAvailable(visibleDetail)
        : false;

    return Object.freeze({
      detail: visibleDetail,
      requestId: visibleDetail !== null ? (result.data?.requestId ?? null) : null,
      failure: visibility.visibleFailure,
      isPending: result.isPending && effectiveFailure === null && !suppress,
      isFetching: result.isFetching,
      observing: this.#observing,
      stopReason: this.#stopReason,
      suppressProtectedState: suppress,
      resultAvailable,
      lastObservedIso: suppress ? null : this.#lastObservedIso,
      timeline: suppress ? [] : this.#timeline,
    });
  }

  #emit(result?: QueryObserverResult<BoundedStatusReadResult<TDetail>, Error>): void {
    const currentResult = result ?? this.#observer.getCurrentResult();
    this.#snapshot = this.#computeSnapshot(currentResult);
    for (const listener of this.#listeners) {
      listener();
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): BoundedJobObservationSnapshot<TDetail> => {
    return this.#snapshot;
  };

  /** Pure check indicating whether queryClient or resource/session context differs from active state. */
  isContextMismatch(
    queryClient: QueryClient,
    nextOptions: UseBoundedJobObservationOptions<TDetail>,
  ): boolean {
    return buildContextKey(nextOptions) !== this.#contextKey || queryClient !== this.#queryClient;
  }

  /**
   * Synchronously reconcile QueryClient, session, resourceId, or policy changes.
   * Immediately clears per-resource state when context changes so stale timelines, status URLs,
   * timestamps, or auth failures are NEVER exposed under a different resource or session.
   */
  syncOptions(
    queryClient: QueryClient,
    nextOptions: UseBoundedJobObservationOptions<TDetail>,
    notifyListeners = true,
  ): void {
    const nextContextKey = buildContextKey(nextOptions);
    const nextQueryKey = buildQueryKey(nextOptions);
    const clientChanged = queryClient !== this.#queryClient;
    const contextChanged = nextContextKey !== this.#contextKey || clientChanged;

    const prevQueryKey = this.#queryKey;
    const prevQueryClient = this.#queryClient;
    this.#options = nextOptions;

    if (contextChanged) {
      this.#contextSeq += 1;
      this.#clearPollTimer();
      this.#clearBudgetTimer();
      void prevQueryClient.cancelQueries({ queryKey: prevQueryKey, exact: true });

      this.#queryClient = queryClient;
      this.#contextKey = nextContextKey;
      this.#queryKey = nextQueryKey;
      this.#statusUrl = undefined;
      this.#timeline = [];
      this.#lastObservedIso = null;
      this.#stopReason = null;
      this.#suppressPreStopError = false;
      this.#latchedAuthFailure = null;
      this.#awaitingAuthorizedRecovery = false;
      this.#lastProcessedDataUpdatedAt = 0;
      this.#completedReadSeq = 0;
      this.#lastProcessedReadSeq = 0;
      this.#lastErrorRunSeq = 0;
      this.#lastReadError = null;
      this.#activeRefreshId = null;
      const autoStart = nextOptions.autoStart ?? true;
      this.#observing = Boolean(autoStart && nextContextKey !== null);
      this.#initialLoadPending = Boolean(
        !autoStart && (nextOptions.loadInitial ?? false) && nextContextKey !== null,
      );
      this.#observationStartedAt = Date.now();

      if (clientChanged) {
        this.#unsubscribeObserver?.();
        this.#unsubscribeObserver = null;
        this.#observer = new QueryObserver(queryClient, this.#buildObserverOptions());
        if (this.#mounted) {
          this.#unsubscribeObserver = this.#observer.subscribe((res) =>
            this.#handleObserverResult(res),
          );
        }
      } else {
        this.#syncObserverOptions();
      }

      if (this.#mounted) {
        this.#armBudgetTimer();
      }

      const nextSnapshot = this.#computeSnapshot(this.#observer.getCurrentResult());
      this.#snapshot = nextSnapshot;
      if (notifyListeners) {
        for (const listener of this.#listeners) {
          listener();
        }
      }
    }
  }

  /** Attach QueryObserver subscription and observation budget timer (StrictMode-safe). */
  mount(): void {
    if (this.#mounted) {
      return;
    }
    this.#mounted = true;
    this.#unsubscribeObserver = this.#observer.subscribe((res) =>
      this.#handleObserverResult(res),
    );
    this.#unsubscribeFocus = focusManager.subscribe((isFocused) => {
      if (isFocused && this.#deferredPollWhileHidden) {
        this.#dispatchScheduledPoll(this.#contextSeq);
      }
    });
    this.#syncObserverOptions();
    this.#armBudgetTimer();
    const initialResult = this.#observer.getCurrentResult();
    if (!initialResult.isPending || initialResult.isError) {
      this.#handleObserverResult(initialResult);
    } else {
      this.#emit(initialResult);
    }
  }

  /** Detach subscription, abort in-flight status read, and fence late responses. */
  unmount(): void {
    if (!this.#mounted) {
      return;
    }
    this.#mounted = false;
    this.#contextSeq += 1;
    this.#activeRefreshId = null;
    this.#clearPollTimer();
    this.#clearBudgetTimer();
    this.#unsubscribeObserver?.();
    this.#unsubscribeObserver = null;
    this.#unsubscribeFocus?.();
    this.#unsubscribeFocus = null;
    void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
    this.#syncObserverOptions();
  }

  /** Stop local polling and abort in-flight status GET without calling backend `/cancel`. */
  stop = (): void => {
    this.#stopSeq += 1;
    this.#observing = false;
    this.#initialLoadPending = false;
    this.#stopReason = "user_stopped";
    this.#suppressPreStopError = true;
    this.#clearPollTimer();
    this.#clearBudgetTimer();
    this.#syncObserverOptions();
    void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
    this.#emit();
  };

  /**
   * Explicitly resume observation for the active authenticated session and resource ID.
   * - Validates active session & non-null resourceId before issuing any status read.
   * - Keeps previously denied protected data suppressed until a fresh authorized response succeeds.
   */
  resume = (): void => {
    if (!this.#mounted || !this.#isContextActive()) {
      return;
    }
    const hadAuthFailure = this.#latchedAuthFailure !== null;
    this.#observationStartedAt = Date.now();
    this.#observing = true;
    this.#initialLoadPending = false;
    this.#stopReason = null;
    this.#suppressPreStopError = false;
    this.#clearPollTimer();
    // Keep latchedAuthFailure & suppressProtectedState active until a new authorized read succeeds!
    this.#awaitingAuthorizedRecovery = hadAuthFailure;
    this.#syncObserverOptions();
    this.#armBudgetTimer();
    this.#emit();
    if (!this.#observer.getCurrentResult().isFetching) {
      void this.#observer.refetch({ cancelRefetch: false });
    }
  };

  /**
   * Perform a single awaitable authoritative status read for the current context.
   *
   * - Works when automatic observation is stopped without implicitly restarting polling or
   *   resetting the observation budget.
   * - Supersedes any pre-existing in-flight status read (`cancelRefetch: true`) so post-admission
   *   readback cannot be satisfied by joining an older pre-admission GET and overlapping
   *   independent status reads are prevented.
   * - Never treats stale cached data as a fresh read and never clears authorization-loss state
   *   until a fresh authorized, identity-matching response succeeds.
   */
  refresh = async (): Promise<BoundedObservationRefreshResult<TDetail>> => {
    if (!this.#mounted || !this.#isContextActive()) {
      return { status: "context_lost" };
    }

    const capturedContextSeq = this.#contextSeq;
    const capturedStopSeq = this.#stopSeq;
    const targetResourceId = this.#options.resourceId;
    const myRefreshId = ++this.#refreshSeq;

    this.#activeRefreshId = myRefreshId;
    this.#initialLoadPending = false;
    this.#suppressPreStopError = false;
    this.#clearPollTimer();
    if (this.#latchedAuthFailure !== null) {
      this.#awaitingAuthorizedRecovery = true;
      this.#emit();
    }

    try {
      // In `@tanstack/query-core@5.108.4`, `observer.refetch({ cancelRefetch: true })` only cancels
      // an in-flight fetch when `state.data !== undefined`. Explicitly cancel any active fetch on
      // this exact query key first so cold-cache initial reads, post-eviction recovery reads, and
      // concurrent refresh calls are always superseded by a genuinely new authoritative read.
      if (this.#observer.getCurrentResult().isFetching) {
        this.#cancellingForRefreshCount += 1;
        try {
          await this.#queryClient.cancelQueries(
            { queryKey: this.#queryKey, exact: true },
            { silent: true },
          );
        } finally {
          this.#cancellingForRefreshCount -= 1;
        }

        if (
          !this.#mounted ||
          this.#contextSeq !== capturedContextSeq ||
          !this.#isContextActive()
        ) {
          return { status: "context_lost" };
        }

        if (
          this.#stopSeq !== capturedStopSeq ||
          this.#activeRefreshId !== myRefreshId
        ) {
          return { status: "cancelled" };
        }
      }

      const runSeqBeforeRefresh = this.#readRunSeq;
      const res = await this.#observer.refetch({ cancelRefetch: true });

      if (
        !this.#mounted ||
        this.#contextSeq !== capturedContextSeq ||
        !this.#isContextActive()
      ) {
        return { status: "context_lost" };
      }

      if (
        this.#stopSeq !== capturedStopSeq ||
        this.#activeRefreshId !== myRefreshId ||
        res.error instanceof ObservationStoppedError ||
        res.error instanceof ObservationBudgetExceededError
      ) {
        return { status: "cancelled" };
      }

      const freshError =
        res.isError || res.error
          ? res.error
          : this.#lastErrorRunSeq > runSeqBeforeRefresh
            ? this.#lastReadError
            : null;
      if (freshError !== null) {
        if (
          freshError instanceof ObservationStoppedError ||
          freshError instanceof ObservationBudgetExceededError
        ) {
          return { status: "cancelled" };
        }
        const failure = normalizeApiFailure(freshError, {
          service: this.#options.service,
          operationKind: "read",
        });
        if (failure.causeKind === "aborted") {
          return { status: "cancelled" };
        }
        return { status: "error", failure };
      }

      if (
        this.#completedReadSeq <= runSeqBeforeRefresh ||
        !res.data ||
        targetResourceId === null
      ) {
        return { status: "cancelled" };
      }

      if (this.#options.policy.getResourceId(res.data.data) !== targetResourceId) {
        const failure = normalizeApiFailure(
          new Error(`Status response resource identity mismatch (expected ${targetResourceId}).`),
          { service: this.#options.service, operationKind: "read" },
        );
        return { status: "error", failure };
      }

      return {
        status: "ok",
        detail: res.data.data,
        requestId: res.data.requestId,
      };
    } finally {
      if (this.#activeRefreshId === myRefreshId) {
        this.#activeRefreshId = null;
      }
    }
  };
}

export function useBoundedJobObservation<TDetail>(
  options: UseBoundedJobObservationOptions<TDetail>,
): BoundedJobObservationState<TDetail> {
  const queryClient = useQueryClient();
  const controllerRef = useRef<BoundedJobObservationController<TDetail> | null>(null);

  if (controllerRef.current === null) {
    controllerRef.current = new BoundedJobObservationController(queryClient, options);
  }
  const controller = controllerRef.current;

  const storeSnapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  // Purely mask stale prior-context state during the render frame before commit so we never
  // execute QueryClient cancellations, observer subscriptions, or timers during speculative renders.
  const contextMismatched = controller.isContextMismatch(queryClient, options);
  const nextContextActive = buildContextKey(options) !== null;
  const snapshot: BoundedJobObservationSnapshot<TDetail> = contextMismatched
    ? Object.freeze({
        detail: null,
        requestId: null,
        failure: null,
        isPending: nextContextActive && ((options.autoStart ?? true) || (options.loadInitial ?? false)),
        isFetching: false,
        observing: Boolean((options.autoStart ?? true) && nextContextActive),
        stopReason: null,
        suppressProtectedState: false,
        resultAvailable: false,
        lastObservedIso: null,
        timeline: [],
      })
    : storeSnapshot;

  useEffect(() => {
    controller.syncOptions(queryClient, options, true);
  }, [controller, queryClient, options]);

  useEffect(() => {
    controller.mount();
    return () => {
      controller.unmount();
    };
  }, [controller]);

  const stop = useCallback(() => controller.stop(), [controller]);
  const resume = useCallback(() => controller.resume(), [controller]);
  const refresh = useCallback(() => controller.refresh(), [controller]);

  return {
    ...snapshot,
    stop,
    resume,
    refresh,
  };
}
