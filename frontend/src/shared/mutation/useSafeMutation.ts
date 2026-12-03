/**
 * Reusable controller and React hook for operation-aware, session-fenced,
 * double-submit-protected mutations with immutable submission snapshots, unresolved
 * ambiguous-outcome recovery enforcement, and targeted cache invalidation (FE05-T05 / A2-FIX).
 */

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import type { ServiceKey } from "../../api/config";
import type { SessionSnapshot } from "../auth/sessionManager";
import { normalizeApiFailure } from "../errors/apiFailure";
import {
  invalidateProtectedScopes,
  type ProtectedInvalidationTarget,
} from "../query/queryConventions";
import type { SessionQueryCacheManager } from "../query/sessionQueryCache";
import type { IdempotentSubmissionIntent } from "../retry/retryPolicy";
import {
  captureImmutableSubmissionSnapshot,
  classifyMutationFailure,
  classifyMutationSuccess,
  getMutationPolicy,
  IdempotentIntentTracker,
  InFlightMutationGuard,
  isAsyncAdmissionOperation,
  isIdempotentSubmissionOperation,
  type AmbiguousRecoveryResolution,
  type MutationExecutionContext,
  type MutationOperation,
  type MutationSuccessResponse,
  type SafeMutationOutcome,
} from "./mutationSafety";

export interface UseSafeMutationOptions<TPayload, TData> {
  readonly session: SessionSnapshot;
  readonly queryCache: SessionQueryCacheManager;
  readonly service: ServiceKey;
  readonly operation: MutationOperation;
  /** Optional resource/workflow context identifier; changing it fences in-flight work and clears prior mutation state. */
  readonly contextKey?: string | null | undefined;
  /** Serialize payload deterministically for idempotency intent checks when `usesIdempotencyKey` is true. */
  readonly serializePayload?: ((payload: TPayload) => string) | undefined;
  readonly executeRequest: (
    payload: TPayload,
    ctx: MutationExecutionContext,
  ) => Promise<MutationSuccessResponse<TData>>;
  readonly extractAsyncHandle?:
    | ((data: TData) => { readonly jobId: string | null; readonly statusUrl: string | null })
    | undefined;
  /** Explicit resource scopes to invalidate after confirmed completion/admission (never global). */
  readonly invalidationTargets?:
    | readonly ProtectedInvalidationTarget[]
    | ((data: TData) => readonly ProtectedInvalidationTarget[])
    | undefined;
}

export interface SafeMutationSnapshot<TData> {
  readonly busy: boolean;
  readonly outcome: SafeMutationOutcome<TData>;
  readonly currentIntent: IdempotentSubmissionIntent | null;
  readonly requiresRecovery: boolean;
  readonly canReplayLastIntent: boolean;
  readonly recoveryGuidance: string;
}

export interface SafeMutationHandle<TPayload, TData> extends SafeMutationSnapshot<TData> {
  readonly submit: (payload: TPayload) => Promise<SafeMutationOutcome<TData> | null>;
  readonly replayLastIntent: () => Promise<SafeMutationOutcome<TData> | null>;
  readonly resolveAmbiguousOutcome: (resolution: AmbiguousRecoveryResolution<TData>) => boolean;
  readonly reset: () => void;
}

/**
 * Framework-free controller executing all mutation safety invariants consumed by `useSafeMutation`:
 * - Synchronous double-submit mutex guaranteed to release in `finally` across all paths.
 * - Immutable payload snapshot cloning & exact serialized payload tracking.
 * - Mandatory recovery enforcement after unresolved ambiguous non-idempotent outcomes
 *   (neither ordinary `submit()` nor generic `reset()` can bypass recovery).
 * - Separation of authoritative backend success from local post-processing / cache invalidation errors.
 * - Strict execution-token, session-epoch, and lifecycle fencing of state updates and return values.
 */
export class SafeMutationController<TPayload, TData> {
  #options: UseSafeMutationOptions<TPayload, TData>;
  readonly #guard = new InFlightMutationGuard();
  readonly #intentTracker = new IdempotentIntentTracker();
  readonly #listeners = new Set<() => void>();

  #lastPayloadSnapshot: TPayload | null = null;
  #abortController: AbortController | null = null;
  #activeSessionEpoch: number;
  #activeSessionStatus: SessionSnapshot["status"];
  #activeOperation: MutationOperation;
  #activeContextKey: string | null;
  #activeQueryCache: SessionQueryCacheManager;
  #executionSeq = 0;
  #deactivated = false;
  #disposed = false;

  #busy = false;
  #outcome: SafeMutationOutcome<TData> = { kind: "idle" };
  #unresolvedAmbiguous = false;
  #lastAmbiguousFailureRequestId: string | null = null;
  #snapshot: SafeMutationSnapshot<TData>;

  constructor(options: UseSafeMutationOptions<TPayload, TData>) {
    this.#options = options;
    this.#activeSessionEpoch = options.session.epoch;
    this.#activeSessionStatus = options.session.status;
    this.#activeOperation = options.operation;
    this.#activeContextKey = options.contextKey ?? null;
    this.#activeQueryCache = options.queryCache;
    this.#snapshot = this.#buildSnapshot();
  }

  #buildSnapshot(): SafeMutationSnapshot<TData> {
    const policy = getMutationPolicy(this.#options.operation);
    const currentIntent = this.#intentTracker.currentIntent;
    const requiresRecovery = this.#unresolvedAmbiguous || this.#intentTracker.hasAmbiguousIntent;
    return Object.freeze({
      busy: this.#busy,
      outcome: this.#outcome,
      currentIntent,
      requiresRecovery,
      canReplayLastIntent:
        policy.usesIdempotencyKey &&
        currentIntent !== null &&
        this.#lastPayloadSnapshot !== null &&
        this.#outcome.kind === "ambiguous" &&
        this.#outcome.canExplicitReplay,
      recoveryGuidance: policy.recoveryGuidance,
    });
  }

  #emit(): void {
    this.#snapshot = this.#buildSnapshot();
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

  getSnapshot = (): SafeMutationSnapshot<TData> => {
    return this.#snapshot;
  };

  #isExecutionCurrent(initiatingEpoch: number, execSeq: number): boolean {
    return (
      !this.#disposed &&
      !this.#deactivated &&
      this.#executionSeq === execSeq &&
      !this.#options.queryCache.isEpochFenced(initiatingEpoch)
    );
  }

  #clearContextState(abortReason: string, shouldEmit: boolean): void {
    this.#executionSeq += 1;
    this.#abortController?.abort(abortReason);
    this.#abortController = null;
    this.#guard.resetOnSessionEnd();
    this.#intentTracker.clear();
    this.#lastPayloadSnapshot = null;
    this.#busy = false;
    this.#outcome = { kind: "idle" };
    this.#unresolvedAmbiguous = false;
    this.#lastAmbiguousFailureRequestId = null;
    if (shouldEmit) {
      this.#emit();
    } else {
      this.#snapshot = this.#buildSnapshot();
    }
  }

  /** Pure check indicating whether committed options differ from the controller's active context. */
  isContextMismatch(nextOptions: UseSafeMutationOptions<TPayload, TData>): boolean {
    return (
      nextOptions.session.epoch !== this.#activeSessionEpoch ||
      nextOptions.session.status !== this.#activeSessionStatus ||
      nextOptions.operation !== this.#activeOperation ||
      (nextOptions.contextKey ?? null) !== this.#activeContextKey ||
      nextOptions.queryCache !== this.#activeQueryCache
    );
  }

  /**
   * Synchronize latest React options. Immediately fences and clears protected state when
   * session epoch, authentication status, operation kind, resource context, or QueryCache changes.
   */
  updateOptions(
    nextOptions: UseSafeMutationOptions<TPayload, TData>,
    notifyListeners = true,
  ): void {
    const contextChanged = this.isContextMismatch(nextOptions);
    this.#options = nextOptions;

    if (contextChanged) {
      this.#activeSessionEpoch = nextOptions.session.epoch;
      this.#activeSessionStatus = nextOptions.session.status;
      this.#activeOperation = nextOptions.operation;
      this.#activeContextKey = nextOptions.contextKey ?? null;
      this.#activeQueryCache = nextOptions.queryCache;
      this.#clearContextState("MUTATION_CONTEXT_CHANGED", notifyListeners);
    }
  }

  /** Activate controller for a mounted React lifecycle (repeatable under React StrictMode). */
  activate(): void {
    if (this.#disposed) {
      return;
    }
    this.#deactivated = false;
  }

  /**
   * Abort in-flight work and fence late completions on React effect cleanup / unmount without
   * permanently disabling the controller across React StrictMode mount/cleanup/remount replay.
   */
  deactivate(): void {
    if (this.#deactivated) {
      return;
    }
    this.#deactivated = true;
    this.#executionSeq += 1;
    this.#abortController?.abort("COMPONENT_UNMOUNTED");
    this.#abortController = null;
    this.#guard.resetOnSessionEnd();
    this.#busy = false;
    this.#snapshot = this.#buildSnapshot();
  }

  /** Permanently abort in-flight work, clear protected state, and detach all listeners. */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#deactivated = true;
    this.#clearContextState("COMPONENT_UNMOUNTED", false);
    this.#listeners.clear();
  }

  #makePolicyGuardRejection(
    code: string,
    message: string,
    recoveryGuidance: string,
  ): Extract<SafeMutationOutcome<TData>, { readonly kind: "rejected" }> {
    return {
      kind: "rejected",
      failure: {
        service: this.#options.service,
        status: null,
        code,
        message,
        requestId: null,
        retryable: false,
        retryAfterSeconds: null,
        outcome: "rejected",
        isCursorError: false,
        causeKind: "policy_guard",
      },
      isIdempotencyConflict: false,
      recoveryGuidance,
      observedAtIso: new Date().toISOString(),
    };
  }

  async #runExecution(
    payload: TPayload,
    explicitReplayOnly: boolean,
  ): Promise<SafeMutationOutcome<TData> | null> {
    if (this.#disposed || this.#deactivated) {
      return null;
    }
    const {
      session,
      queryCache,
      service,
      operation,
      serializePayload,
      executeRequest,
      extractAsyncHandle,
      invalidationTargets,
    } = this.#options;
    const policy = getMutationPolicy(operation);

    if (session.status !== "authenticated" || !session.principal) {
      return null;
    }

    // Finding 01: Block ordinary submit() when a non-idempotent ambiguous outcome is unresolved.
    // Preserves the unresolved `ambiguous` outcome state until explicit recovery occurs.
    if (!policy.usesIdempotencyKey && this.#unresolvedAmbiguous) {
      return this.#makePolicyGuardRejection(
        "RECOVERY_REQUIRED",
        `Previous '${operation}' outcome is unresolved; reconcile authoritative backend state via resolveAmbiguousOutcome() before submitting again.`,
        policy.recoveryGuidance,
      );
    }

    // Non-idempotent mutations strictly forbid explicit blind replay.
    if (!policy.usesIdempotencyKey && explicitReplayOnly) {
      return this.#makePolicyGuardRejection(
        "BLIND_REPLAY_FORBIDDEN",
        `Operation '${operation}' does not support idempotent replay.`,
        policy.recoveryGuidance,
      );
    }

    // Synchronous mutex prevents duplicate execution before React state updates commit.
    const token = this.#guard.tryAcquire();
    if (token === null) {
      return null;
    }

    const initiatingEpoch = session.epoch;
    const principal = session.principal;
    const execSeq = ++this.#executionSeq;
    let controller: AbortController | null = null;

    // Finding 02: Every operation after mutex acquisition runs inside try/finally so
    // serialization, cloning, or intent-preparation errors ALWAYS release the mutex.
    try {
      let submissionSnapshot: TPayload;
      let serializedPayload: string;
      try {
        const captured = captureImmutableSubmissionSnapshot(payload, serializePayload);
        submissionSnapshot = captured.snapshot;
        serializedPayload = captured.serializedPayload;
      } catch (serializationError) {
        const reason =
          serializationError instanceof Error
            ? serializationError.message
            : "Failed to serialize or snapshot mutation payload.";
        const rejected = this.#makePolicyGuardRejection(
          "PAYLOAD_SERIALIZATION_FAILED",
          `Mutation payload could not be safely prepared: ${reason}`,
          policy.recoveryGuidance,
        );
        // Preserve any pre-existing unresolved ambiguous outcome rather than overwriting it.
        if (
          this.#isExecutionCurrent(initiatingEpoch, execSeq) &&
          !this.#unresolvedAmbiguous &&
          !this.#intentTracker.hasAmbiguousIntent
        ) {
          this.#outcome = rejected;
          this.#emit();
        }
        return this.#isExecutionCurrent(initiatingEpoch, execSeq) ? rejected : null;
      }

      let idempotencyKey: string | undefined;
      if (isIdempotentSubmissionOperation(operation)) {
        let prepared;
        try {
          prepared = this.#intentTracker.prepare({
            operation,
            authority: {
              sessionEpoch: initiatingEpoch,
              tenantId: principal.tenant_id,
              actorId: principal.user_id,
            },
            canonicalPayload: serializedPayload,
            explicitReplayOnly,
          });
        } catch (intentError) {
          const reason =
            intentError instanceof Error
              ? intentError.message
              : "Failed to prepare idempotent submission intent.";
          const rejected = this.#makePolicyGuardRejection(
            "INTENT_PREPARATION_FAILED",
            reason,
            policy.recoveryGuidance,
          );
          if (
            this.#isExecutionCurrent(initiatingEpoch, execSeq) &&
            !this.#intentTracker.hasAmbiguousIntent
          ) {
            this.#outcome = rejected;
            this.#emit();
          }
          return this.#isExecutionCurrent(initiatingEpoch, execSeq) ? rejected : null;
        }

        if (prepared.kind === "blocked") {
          const blockedOutcome = this.#makePolicyGuardRejection(
            prepared.code,
            prepared.reason,
            prepared.recoveryGuidance,
          );
          // Do not overwrite an unresolved ambiguous outcome with a local policy guard error.
          if (
            this.#isExecutionCurrent(initiatingEpoch, execSeq) &&
            !this.#intentTracker.hasAmbiguousIntent
          ) {
            this.#outcome = blockedOutcome;
            this.#emit();
          }
          return this.#isExecutionCurrent(initiatingEpoch, execSeq) ? blockedOutcome : null;
        }

        idempotencyKey = prepared.intent.idempotencyKey;
        if (prepared.kind === "fresh") {
          this.#lastPayloadSnapshot = submissionSnapshot;
        }
      }

      controller = new AbortController();
      this.#abortController = controller;
      this.#busy = true;
      this.#outcome = { kind: "submitting" };
      this.#emit();

      // Pass an isolated clone to the request adapter so adapter-side mutation cannot corrupt
      // the retained snapshot used for replay.
      const requestPayload =
        isIdempotentSubmissionOperation(operation) && this.#lastPayloadSnapshot !== null
          ? structuredClone(this.#lastPayloadSnapshot)
          : structuredClone(submissionSnapshot);

      let response: MutationSuccessResponse<TData>;
      try {
        response = await executeRequest(requestPayload, {
          service,
          operation,
          signal: controller.signal,
          serializedPayload,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
      } catch (requestError) {
        if (!this.#isExecutionCurrent(initiatingEpoch, execSeq)) {
          return null;
        }
        const failure = normalizeApiFailure(requestError, { service, operationKind: "mutation" });
        const hasReplayableIntent =
          isIdempotentSubmissionOperation(operation) &&
          this.#intentTracker.currentIntent !== null &&
          this.#lastPayloadSnapshot !== null;
        const classified = classifyMutationFailure(operation, failure, hasReplayableIntent);

        if (classified.kind === "ambiguous") {
          this.#unresolvedAmbiguous = true;
          this.#lastAmbiguousFailureRequestId = classified.failure.requestId;
          if (isIdempotentSubmissionOperation(operation)) {
            this.#intentTracker.markAmbiguous();
          }
        } else if (isIdempotentSubmissionOperation(operation)) {
          if (classified.isIdempotencyConflict && idempotencyKey !== undefined) {
            // F01-R1: Mark key conflicted so it can never be reused, while preserving any
            // pre-existing unresolved ambiguous intent so recovery context is never discarded.
            this.#intentTracker.markKeyConflicted(idempotencyKey);
            if (!this.#unresolvedAmbiguous && !this.#intentTracker.hasAmbiguousIntent) {
              this.#lastPayloadSnapshot = null;
            }
          }
        }

        this.#outcome = classified;
        this.#emit();
        return classified;
      }

      // Fence late responses after session change, unmount, or newer execution start.
      if (!this.#isExecutionCurrent(initiatingEpoch, execSeq)) {
        return null;
      }

      // F02-R2: Authoritative backend mutation succeeded. `classifyMutationSuccess` isolates
      // consumer `extractAsyncHandle` exceptions so known HTTP 202 admission is never erased.
      const baseSuccess = classifyMutationSuccess(response, extractAsyncHandle);
      this.#unresolvedAmbiguous = false;
      this.#lastAmbiguousFailureRequestId = null;
      if (isIdempotentSubmissionOperation(operation)) {
        this.#intentTracker.markConfirmed();
        this.#lastPayloadSnapshot = null;
      }

      let postProcessingError: string | null = null;
      try {
        const targets =
          typeof invalidationTargets === "function"
            ? invalidationTargets(response.data)
            : (invalidationTargets ?? []);
        if (targets.length > 0) {
          await invalidateProtectedScopes({
            queryCache,
            initiatingEpoch,
            principal,
            targets,
          });
        }
      } catch (invalidationError) {
        postProcessingError =
          invalidationError instanceof Error
            ? `Cache invalidation warning: ${invalidationError.message}`
            : "Cache invalidation failed after backend mutation succeeded.";
      }

      if (!this.#isExecutionCurrent(initiatingEpoch, execSeq)) {
        return null;
      }

      const finalOutcome: SafeMutationOutcome<TData> =
        postProcessingError !== null
          ? { ...baseSuccess, postProcessingError }
          : baseSuccess;
      this.#outcome = finalOutcome;
      this.#emit();
      return finalOutcome;
    } finally {
      if (controller !== null && this.#abortController === controller) {
        this.#abortController = null;
      }
      this.#guard.release(token);
      if (this.#isExecutionCurrent(initiatingEpoch, execSeq) && this.#busy) {
        this.#busy = false;
        this.#emit();
      }
    }
  }

  submit = (payload: TPayload): Promise<SafeMutationOutcome<TData> | null> => {
    return this.#runExecution(payload, false);
  };

  replayLastIntent = async (): Promise<SafeMutationOutcome<TData> | null> => {
    const policy = getMutationPolicy(this.#options.operation);
    if (!policy.usesIdempotencyKey || this.#lastPayloadSnapshot === null) {
      return null;
    }
    return this.#runExecution(this.#lastPayloadSnapshot, true);
  };

  /**
   * Explicitly resolve an unresolved ambiguous mutation outcome using consumer-supplied
   * authoritative readback or explicit operator review (F02-R2).
   *
   * - Never fabricates an unobserved HTTP status code (uses `observedHttpStatus ?? null`).
   * - Refuses to mark an asynchronous admission operation (`ingestion.submit`, `dataset_build.submit`,
   *   `training.submit`, `deployment.create`, `deployment.rollback`) as `completed` via
   *   `confirmed_applied`; requires `confirmed_accepted_async` instead.
   */
  resolveAmbiguousOutcome = (resolution: AmbiguousRecoveryResolution<TData>): boolean => {
    if (this.#disposed || this.#deactivated || this.#guard.isLocked) {
      return false;
    }
    if (!this.#unresolvedAmbiguous && !this.#intentTracker.hasAmbiguousIntent) {
      return false;
    }
    if (resolution.kind === "abandoned_after_review" && resolution.note.trim().length === 0) {
      return false;
    }
    if (
      resolution.kind === "confirmed_applied" &&
      isAsyncAdmissionOperation(this.#options.operation)
    ) {
      return false;
    }

    const originalFailureRequestId = this.#lastAmbiguousFailureRequestId;
    this.#unresolvedAmbiguous = false;
    this.#lastAmbiguousFailureRequestId = null;
    this.#intentTracker.clear();
    this.#lastPayloadSnapshot = null;

    if (resolution.kind === "confirmed_applied") {
      this.#outcome = {
        kind: "completed",
        status: resolution.observedHttpStatus ?? null,
        data: resolution.data,
        requestId: resolution.requestId ?? originalFailureRequestId ?? null,
        observedAtIso: new Date().toISOString(),
        responseInterpretationError: null,
        postProcessingError: null,
        reconciledFromReadback: true,
        recoveryNote: resolution.note ?? null,
        originalFailureRequestId,
      };
    } else if (resolution.kind === "confirmed_accepted_async") {
      this.#outcome = {
        kind: "accepted_async",
        status: resolution.observedHttpStatus ?? null,
        data: resolution.data,
        requestId: resolution.requestId ?? originalFailureRequestId ?? null,
        jobId: resolution.jobId,
        statusUrl: resolution.statusUrl,
        observedAtIso: new Date().toISOString(),
        responseInterpretationError: null,
        postProcessingError: null,
        reconciledFromReadback: true,
        recoveryNote: resolution.note ?? null,
        originalFailureRequestId,
      };
    } else {
      this.#outcome = { kind: "idle" };
    }
    this.#emit();
    return true;
  };

  /**
   * Reset idle/completed/rejected mutation state.
   * Finding 01: Strictly refuses to clear an unresolved ambiguous outcome (must use
   * `resolveAmbiguousOutcome(...)` or explicit permitted replay instead).
   */
  reset = (): void => {
    if (
      this.#disposed ||
      this.#deactivated ||
      this.#guard.isLocked ||
      this.#unresolvedAmbiguous ||
      this.#intentTracker.hasAmbiguousIntent
    ) {
      return;
    }
    this.#intentTracker.clear();
    this.#lastPayloadSnapshot = null;
    this.#outcome = { kind: "idle" };
    this.#emit();
  };
}

export function useSafeMutation<TPayload, TData>(
  options: UseSafeMutationOptions<TPayload, TData>,
): SafeMutationHandle<TPayload, TData> {
  const controllerRef = useRef<SafeMutationController<TPayload, TData> | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new SafeMutationController(options);
  }
  const controller = controllerRef.current;

  const storeSnapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  // Purely mask stale prior-context state during the render frame before commit so we never
  // execute abort/clear side effects during speculative React renders (F02-R1).
  const snapshot: SafeMutationSnapshot<TData> = controller.isContextMismatch(options)
    ? Object.freeze({
        busy: false,
        outcome: { kind: "idle" } as SafeMutationOutcome<TData>,
        currentIntent: null,
        requiresRecovery: false,
        canReplayLastIntent: false,
        recoveryGuidance: getMutationPolicy(options.operation).recoveryGuidance,
      })
    : storeSnapshot;

  useEffect(() => {
    controller.activate();
    return () => {
      controller.deactivate();
    };
  }, [controller]);

  useEffect(() => {
    controller.updateOptions(options, true);
  }, [controller, options]);

  const submit = useCallback(
    (payload: TPayload) => controller.submit(payload),
    [controller],
  );
  const replayLastIntent = useCallback(
    () => controller.replayLastIntent(),
    [controller],
  );
  const resolveAmbiguousOutcome = useCallback(
    (resolution: AmbiguousRecoveryResolution<TData>) =>
      controller.resolveAmbiguousOutcome(resolution),
    [controller],
  );
  const reset = useCallback(() => controller.reset(), [controller]);

  return {
    ...snapshot,
    submit,
    replayLastIntent,
    resolveAmbiguousOutcome,
    reset,
  };
}
