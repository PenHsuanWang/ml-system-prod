/**
 * Reusable React hook for operation-aware, session-fenced, double-submit-protected
 * mutations with explicit idempotent replay and targeted cache invalidation (FE05-T05).
 */

import { useCallback, useEffect, useRef, useState } from "react";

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
  classifyMutationFailure,
  classifyMutationSuccess,
  getMutationPolicy,
  IdempotentIntentTracker,
  InFlightMutationGuard,
  isIdempotentSubmissionOperation,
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

export interface SafeMutationHandle<TPayload, TData> {
  readonly busy: boolean;
  readonly outcome: SafeMutationOutcome<TData>;
  readonly currentIntent: IdempotentSubmissionIntent | null;
  readonly canReplayLastIntent: boolean;
  readonly recoveryGuidance: string;
  readonly submit: (payload: TPayload) => Promise<SafeMutationOutcome<TData> | null>;
  readonly replayLastIntent: () => Promise<SafeMutationOutcome<TData> | null>;
  readonly reset: () => void;
}

export function useSafeMutation<TPayload, TData>(
  options: UseSafeMutationOptions<TPayload, TData>,
): SafeMutationHandle<TPayload, TData> {
  const {
    session,
    queryCache,
    service,
    operation,
    serializePayload,
    executeRequest,
    extractAsyncHandle,
    invalidationTargets,
  } = options;

  const policy = getMutationPolicy(operation);
  const guardRef = useRef(new InFlightMutationGuard());
  const intentTrackerRef = useRef(new IdempotentIntentTracker());
  const lastPayloadRef = useRef<TPayload | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SafeMutationOutcome<TData>>({ kind: "idle" });
  const [currentIntent, setCurrentIntent] = useState<IdempotentSubmissionIntent | null>(null);

  // Fence and clear all protected mutation state immediately on session epoch change or unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort("COMPONENT_UNMOUNTED");
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    abortRef.current?.abort("SESSION_EPOCH_CHANGED");
    abortRef.current = null;
    guardRef.current.resetOnSessionEnd();
    intentTrackerRef.current.clear();
    lastPayloadRef.current = null;
    setBusy(false);
    setOutcome({ kind: "idle" });
    setCurrentIntent(null);
  }, [session.epoch, session.status]);

  const runExecution = useCallback(
    async (
      payload: TPayload,
      explicitReplayOnly: boolean,
    ): Promise<SafeMutationOutcome<TData> | null> => {
      if (session.status !== "authenticated" || !session.principal) {
        return null;
      }

      // Synchronous mutex prevents duplicate execution before React state updates commit.
      const token = guardRef.current.tryAcquire();
      if (token === null) {
        return null;
      }

      const initiatingEpoch = session.epoch;
      const principal = session.principal;
      let idempotencyKey: string | undefined;

      if (isIdempotentSubmissionOperation(operation)) {
        const canonicalPayload = serializePayload
          ? serializePayload(payload)
          : JSON.stringify(payload);
        const prepared = intentTrackerRef.current.prepare({
          operation,
          authority: {
            sessionEpoch: initiatingEpoch,
            tenantId: principal.tenant_id,
            actorId: principal.user_id,
          },
          canonicalPayload,
          explicitReplayOnly,
        });
        if (prepared.kind === "blocked") {
          guardRef.current.release(token);
          const blockedOutcome: SafeMutationOutcome<TData> = {
            kind: "rejected",
            failure: {
              service,
              status: null,
              code: "IDEMPOTENCY_REPLAY_BLOCKED",
              message: prepared.reason,
              requestId: null,
              retryable: false,
              retryAfterSeconds: null,
              outcome: "rejected",
              isCursorError: false,
              causeKind: "policy_guard",
            },
            isIdempotencyConflict: false,
            recoveryGuidance: prepared.recoveryGuidance,
            observedAtIso: new Date().toISOString(),
          };
          if (mountedRef.current && !queryCache.isEpochFenced(initiatingEpoch)) {
            setOutcome(blockedOutcome);
          }
          return blockedOutcome;
        }
        idempotencyKey = prepared.intent.idempotencyKey;
        lastPayloadRef.current = payload;
        if (mountedRef.current) {
          setCurrentIntent(prepared.intent);
        }
      } else if (explicitReplayOnly) {
        // Non-idempotent mutations strictly forbid blind replay.
        guardRef.current.release(token);
        return null;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      if (mountedRef.current) {
        setBusy(true);
        setOutcome({ kind: "submitting" });
      }

      try {
        const response = await executeRequest(payload, {
          service,
          operation,
          signal: controller.signal,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });

        // Session fencing: discard late response if session ended or switched mid-flight.
        if (queryCache.isEpochFenced(initiatingEpoch)) {
          return null;
        }

        const classified = classifyMutationSuccess(response, extractAsyncHandle);
        if (isIdempotentSubmissionOperation(operation)) {
          intentTrackerRef.current.markConfirmed();
          lastPayloadRef.current = null;
        }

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

        if (mountedRef.current && !queryCache.isEpochFenced(initiatingEpoch)) {
          setCurrentIntent(intentTrackerRef.current.currentIntent);
          setOutcome(classified);
        }
        return classified;
      } catch (error) {
        if (queryCache.isEpochFenced(initiatingEpoch)) {
          return null;
        }
        const failure = normalizeApiFailure(error, { service, operationKind: "mutation" });
        const hasReplayableIntent =
          isIdempotentSubmissionOperation(operation) &&
          intentTrackerRef.current.currentIntent !== null;
        const classified = classifyMutationFailure(operation, failure, hasReplayableIntent);

        if (isIdempotentSubmissionOperation(operation)) {
          if (classified.kind === "ambiguous") {
            intentTrackerRef.current.markAmbiguous();
          } else if (classified.isIdempotencyConflict) {
            intentTrackerRef.current.clear();
            lastPayloadRef.current = null;
          }
        }

        if (mountedRef.current && !queryCache.isEpochFenced(initiatingEpoch)) {
          setCurrentIntent(intentTrackerRef.current.currentIntent);
          setOutcome(classified);
        }
        return classified;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        guardRef.current.release(token);
        if (mountedRef.current && !queryCache.isEpochFenced(initiatingEpoch)) {
          setBusy(false);
        }
      }
    },
    [
      session.status,
      session.epoch,
      session.principal,
      operation,
      serializePayload,
      service,
      queryCache,
      executeRequest,
      extractAsyncHandle,
      invalidationTargets,
    ],
  );

  const submit = useCallback(
    (payload: TPayload) => runExecution(payload, false),
    [runExecution],
  );

  const replayLastIntent = useCallback(async (): Promise<SafeMutationOutcome<TData> | null> => {
    if (!policy.usesIdempotencyKey || lastPayloadRef.current === null) {
      return null;
    }
    return runExecution(lastPayloadRef.current, true);
  }, [policy.usesIdempotencyKey, runExecution]);

  const reset = useCallback(() => {
    if (guardRef.current.isLocked) {
      return;
    }
    intentTrackerRef.current.clear();
    lastPayloadRef.current = null;
    setCurrentIntent(null);
    setOutcome({ kind: "idle" });
  }, []);

  return {
    busy,
    outcome,
    currentIntent,
    canReplayLastIntent:
      policy.usesIdempotencyKey &&
      currentIntent !== null &&
      outcome.kind === "ambiguous" &&
      outcome.canExplicitReplay,
    recoveryGuidance: policy.recoveryGuidance,
    submit,
    replayLastIntent,
    reset,
  };
}
