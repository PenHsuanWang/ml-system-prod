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

import { QueryObserver, useQueryClient, type QueryClient, type QueryObserverResult } from "@tanstack/react-query";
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
}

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
  readonly #listeners = new Set<() => void>();

  #contextKey: string | null;
  #queryKey: ObservationQueryKey;
  #contextSeq = 0;
  #mounted = false;

  #observing: boolean;
  #observationStartedAt: number;
  #stopReason: ObservationStopReason | null = null;
  #timeline: readonly ObservationTimelineEntry[] = [];
  #lastObservedIso: string | null = null;
  #statusUrl: string | undefined = undefined;
  #latchedAuthFailure: ApiFailure | null = null;
  #awaitingAuthorizedRecovery = false;
  #lastProcessedDataUpdatedAt = 0;
  #budgetTimer: ReturnType<typeof setTimeout> | null = null;

  #snapshot: BoundedJobObservationSnapshot<TDetail>;

  constructor(queryClient: QueryClient, options: UseBoundedJobObservationOptions<TDetail>) {
    this.#queryClient = queryClient;
    this.#options = options;
    this.#contextKey = buildContextKey(options);
    this.#queryKey = buildQueryKey(options);
    const autoStart = options.autoStart ?? true;
    this.#observing = Boolean(autoStart && this.#contextKey !== null);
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
      this.#clearBudgetTimer();
      this.#syncObserverOptions();
      void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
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
    const enabled = this.#mounted && this.#isContextActive() && this.#observing;
    const capturedContextSeq = this.#contextSeq;
    const targetResourceId = this.#options.resourceId;
    const { service, policy } = this.#options;
    const pollIntervalMs = this.#pollIntervalMs();
    const observationBudgetMs = this.#observationBudgetMs();

    return {
      queryKey,
      enabled,
      retry: false as const,
      refetchOnWindowFocus: false as const,
      refetchOnReconnect: false as const,
      queryFn: async ({ signal }: { readonly signal: AbortSignal }) => {
        if (
          !this.#mounted ||
          !this.#observing ||
          !targetResourceId ||
          this.#contextSeq !== capturedContextSeq
        ) {
          throw new ObservationStoppedError();
        }
        const remainingObservationMs = computeRemainingObservationMs(
          this.#observationStartedAt,
          observationBudgetMs,
        );
        if (remainingObservationMs <= 0) {
          if (this.#mounted && this.#contextSeq === capturedContextSeq) {
            this.#observing = false;
            this.#stopReason = "observation_budget_elapsed";
            this.#clearBudgetTimer();
            this.#emit();
          }
          throw new ObservationBudgetExceededError(observationBudgetMs);
        }

        const advertisedStatusUrl = this.#statusUrl;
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
            maxTotalElapsedMs: Math.min(8_000, remainingObservationMs),
          },
        );

        // Fence late responses after unmount, resource switch, or session rotation.
        if (!this.#mounted || this.#contextSeq !== capturedContextSeq) {
          throw new ObservationStoppedError();
        }
        return result;
      },
      refetchInterval: (q: {
        readonly state: {
          readonly data?: BoundedStatusReadResult<TDetail> | undefined;
          readonly error: Error | null;
        };
      }) => {
        if (!this.#mounted || !this.#observing || !targetResourceId || this.#contextSeq !== capturedContextSeq) {
          return false as const;
        }
        const rawData = q.state.data?.data ?? null;
        const matchedState =
          rawData !== null && policy.getResourceId(rawData) === targetResourceId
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
          observing: this.#observing,
          sessionActive: this.#options.session.status === "authenticated",
          latestState: matchedState,
          latestFailure,
          elapsedObservationMs: Date.now() - this.#observationStartedAt,
          options: { intervalMs: pollIntervalMs, maxObservationMs: observationBudgetMs },
        });
        return decision.continuePolling ? decision.nextDelayMs : (false as const);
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
    if (
      !result.isError ||
      isLocalNotice ||
      this.#stopReason === "user_stopped" ||
      this.#stopReason === "observation_budget_elapsed"
    ) {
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
      this.#statusUrl = undefined;
      this.#timeline = [];
      this.#lastObservedIso = null;
      this.#observing = false;
      this.#stopReason =
        rawFailure!.status === 404 ? "not_found" : "auth_or_access_denied";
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
      result.dataUpdatedAt > this.#lastProcessedDataUpdatedAt;

    if (isFreshUpdate && candidateDetail !== null) {
      this.#lastProcessedDataUpdatedAt = result.dataUpdatedAt;
      if (this.#awaitingAuthorizedRecovery || this.#latchedAuthFailure !== null) {
        this.#latchedAuthFailure = null;
        this.#awaitingAuthorizedRecovery = false;
      }
      if (policy.getStatusUrl) {
        this.#statusUrl = policy.getStatusUrl(candidateDetail);
      }
      const nowIso = new Date().toISOString();
      this.#lastObservedIso = nowIso;
      this.#timeline = appendObservationTimeline(this.#timeline, candidateDetail, policy, nowIso);

      const stateKind = classifyObservationState(policy, policy.getState(candidateDetail));
      if (stateKind === "terminal") {
        this.#observing = false;
        this.#stopReason = "terminal_state";
        this.#clearBudgetTimer();
        this.#syncObserverOptions();
      } else if (stateKind === "unknown" && policy.stopOnUnknownState) {
        this.#observing = false;
        this.#stopReason = "unknown_state";
        this.#clearBudgetTimer();
        this.#syncObserverOptions();
      }
    }

    // 3. Re-evaluate stop conditions (e.g. Retry-After >= remaining budget or session ended).
    if (this.#observing) {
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
        this.#clearBudgetTimer();
        if (decision.reason === "observation_budget_elapsed") {
          void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
        }
        this.#syncObserverOptions();
      }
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
      isPending: result.isPending,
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
      this.#clearBudgetTimer();
      void prevQueryClient.cancelQueries({ queryKey: prevQueryKey, exact: true });

      this.#queryClient = queryClient;
      this.#contextKey = nextContextKey;
      this.#queryKey = nextQueryKey;
      this.#statusUrl = undefined;
      this.#timeline = [];
      this.#lastObservedIso = null;
      this.#stopReason = null;
      this.#latchedAuthFailure = null;
      this.#awaitingAuthorizedRecovery = false;
      this.#lastProcessedDataUpdatedAt = 0;
      const autoStart = nextOptions.autoStart ?? true;
      this.#observing = Boolean(autoStart && nextContextKey !== null);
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
    this.#clearBudgetTimer();
    this.#unsubscribeObserver?.();
    this.#unsubscribeObserver = null;
    void this.#queryClient.cancelQueries({ queryKey: this.#queryKey, exact: true });
    this.#syncObserverOptions();
  }

  /** Stop local polling and abort in-flight status GET without calling backend `/cancel`. */
  stop = (): void => {
    this.#observing = false;
    this.#stopReason = "user_stopped";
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
    this.#stopReason = null;
    // Keep latchedAuthFailure & suppressProtectedState active until a new authorized read succeeds!
    this.#awaitingAuthorizedRecovery = hadAuthFailure;
    this.#syncObserverOptions();
    this.#armBudgetTimer();
    this.#emit();
    if (!this.#observer.getCurrentResult().isFetching) {
      void this.#observer.refetch({ cancelRefetch: false });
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
        isPending: nextContextActive && (options.autoStart ?? true),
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

  return {
    ...snapshot,
    stop,
    resume,
  };
}
