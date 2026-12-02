/**
 * Operation-aware mutation safety, synchronous double-submit protection, session-scoped
 * idempotency intent lifecycle, HTTP 202 admission classification, and ambiguous outcome
 * recovery helpers (FE05-T05 / A2-FIX Findings 01 & 02).
 *
 * Strictly reuses `OPERATION_RETRY_POLICIES`, `createIdempotentSubmissionIntent`, and
 * `evaluateIdempotentReplay` from `retryPolicy.ts`. Never attaches `Idempotency-Key` to
 * operations that do not support it, never auto-replays non-idempotent mutations, and
 * enforces explicit recovery before permitting another submission after an unresolved
 * ambiguous outcome.
 */

import type { ServiceKey } from "../../api/config";
import type { ApiFailure } from "../errors/apiFailure";
import {
  createIdempotentSubmissionIntent,
  evaluateIdempotentReplay,
  OPERATION_RETRY_POLICIES,
  type IdempotentSubmissionIntent,
  type IdempotentSubmissionOperation,
  type ManagedOperation,
  type OperationPolicy,
  type ReplayAuthorityContext,
} from "../retry/retryPolicy";

export type MutationOperation = Exclude<ManagedOperation, "read">;

export function getMutationPolicy(operation: MutationOperation): OperationPolicy {
  return OPERATION_RETRY_POLICIES[operation];
}

export function isIdempotentSubmissionOperation(
  operation: MutationOperation,
): operation is IdempotentSubmissionOperation {
  return OPERATION_RETRY_POLICIES[operation].usesIdempotencyKey;
}

/**
 * Generate a caller-supplied Idempotency-Key matching backend visible-ASCII contract
 * (`1-128` bytes in `0x21-0x7E`).
 */
export function generateIdempotencyKey(operation: IdempotentSubmissionOperation): string {
  const prefix = operation.replace(/[^a-z0-9]/gi, "-").slice(0, 24);
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `${prefix}-${Date.now().toString(36)}-${randomPart}`;
}

/**
 * Create an isolated deep copy and exact serialized string for a mutation payload before
 * transmitting so caller-side mutations after `submit()` cannot alter the transmitted or
 * replayed payload. Does NOT invent a backend canonicalization algorithm.
 */
export function captureImmutableSubmissionSnapshot<TPayload>(
  payload: TPayload,
  serializePayload?: ((payload: TPayload) => string) | undefined,
): { readonly snapshot: TPayload; readonly serializedPayload: string } {
  const snapshot = structuredClone(payload);
  const serializedPayload = serializePayload
    ? serializePayload(snapshot)
    : JSON.stringify(snapshot);
  if (typeof serializedPayload !== "string") {
    throw new Error("Mutation payload could not be serialized to a string.");
  }
  return { snapshot, serializedPayload };
}

/**
 * Synchronous double-submit guard independent of React state batching.
 *
 * Ensures repeated clicks before React commits a `disabled` button state can NEVER launch
 * duplicate concurrent mutations, and an old execution token can NEVER unlock a newer one.
 */
export class InFlightMutationGuard {
  #activeToken: number | null = null;
  #nextToken = 0;

  get isLocked(): boolean {
    return this.#activeToken !== null;
  }

  get activeToken(): number | null {
    return this.#activeToken;
  }

  /** Synchronously acquire execution lock; returns a unique token or `null` if already locked. */
  tryAcquire(): number | null {
    if (this.#activeToken !== null) {
      return null;
    }
    this.#nextToken += 1;
    this.#activeToken = this.#nextToken;
    return this.#activeToken;
  }

  /** Release only if the caller owns the currently active execution token. */
  release(token: number): boolean {
    if (this.#activeToken !== token) {
      return false;
    }
    this.#activeToken = null;
    return true;
  }

  /** Force-reset on session invalidation (advances token counter so stale releases no-op). */
  resetOnSessionEnd(): void {
    this.#nextToken += 1;
    this.#activeToken = null;
  }
}

export type PreparedIntentResolution =
  | {
      readonly kind: "fresh";
      readonly intent: IdempotentSubmissionIntent;
      readonly replacedChangedIntent: boolean;
    }
  | {
      readonly kind: "replay";
      readonly intent: IdempotentSubmissionIntent;
    }
  | {
      readonly kind: "blocked";
      readonly code:
        | "IDEMPOTENCY_REPLAY_BLOCKED"
        | "AMBIGUOUS_INTENT_UNRESOLVED";
      readonly reason: string;
      readonly recoveryGuidance: string;
    };

/**
 * Volatile, session-scoped tracker for one explicit idempotent submission intent
 * (`ingestion.submit`, `dataset_build.submit`, `training.submit`).
 *
 * - Preserves exact original `Idempotency-Key` and serialized payload for permitted replay.
 * - Never reuses a key when the serialized payload changed.
 * - Never silently discards an unresolved ambiguous intent merely because the draft changed;
 *   requires either exact replay of the original intent or explicit recovery acknowledgement.
 * - Clears protected intent payloads immediately on session/tenant/actor change.
 */
export class IdempotentIntentTracker {
  #intent: IdempotentSubmissionIntent | null = null;
  #lastOutcomeAmbiguous = false;

  get currentIntent(): IdempotentSubmissionIntent | null {
    return this.#intent;
  }

  get hasAmbiguousIntent(): boolean {
    return this.#intent !== null && this.#lastOutcomeAmbiguous;
  }

  clear(): void {
    this.#intent = null;
    this.#lastOutcomeAmbiguous = false;
  }

  markAmbiguous(): void {
    if (this.#intent !== null) {
      this.#lastOutcomeAmbiguous = true;
    }
  }

  markConfirmed(): void {
    this.#intent = null;
    this.#lastOutcomeAmbiguous = false;
  }

  /**
   * Prepare an intent for explicit submission.
   *
   * - If `explicitReplayOnly` is true, permits ONLY exact replay of the existing intent under
   *   the same session/tenant/actor/payload and within known retention.
   * - If an ambiguous intent exists and the payload matches within retention, replays the exact
   *   original key.
   * - If an ambiguous intent exists and the payload changed (or retention elapsed), BLOCKS
   *   instead of silently discarding the unresolved intent; caller must explicitly reconcile
   *   via `resolveAmbiguousOutcome(...)` first.
   * - If no ambiguous outcome is pending and the payload changed, rotates to a fresh key
   *   (never reusing the old key).
   */
  prepare(params: {
    readonly operation: IdempotentSubmissionOperation;
    readonly authority: ReplayAuthorityContext;
    readonly canonicalPayload: string;
    readonly explicitKey?: string | undefined;
    readonly explicitReplayOnly?: boolean | undefined;
    readonly nowMs?: number | undefined;
  }): PreparedIntentResolution {
    const {
      operation,
      authority,
      canonicalPayload,
      explicitKey,
      explicitReplayOnly = false,
      nowMs = Date.now(),
    } = params;
    const policy = OPERATION_RETRY_POLICIES[operation];

    // Drop any intent belonging to another session, tenant, actor, or operation immediately.
    if (
      this.#intent !== null &&
      (this.#intent.operation !== operation ||
        this.#intent.sessionEpoch !== authority.sessionEpoch ||
        this.#intent.tenantId !== authority.tenantId ||
        this.#intent.actorId !== authority.actorId)
    ) {
      this.clear();
    }

    if (this.#intent !== null) {
      const replayDecision = evaluateIdempotentReplay(
        this.#intent,
        authority,
        canonicalPayload,
        nowMs,
      );
      if (replayDecision.allowed) {
        return { kind: "replay", intent: this.#intent };
      }

      if (explicitReplayOnly) {
        return {
          kind: "blocked",
          code: "IDEMPOTENCY_REPLAY_BLOCKED",
          reason: replayDecision.reason,
          recoveryGuidance: policy.recoveryGuidance,
        };
      }

      // Never silently discard an unresolved ambiguous intent because of draft edits or
      // retention expiry: require explicit replay of original payload or authoritative recovery.
      if (this.#lastOutcomeAmbiguous) {
        return {
          kind: "blocked",
          code: "AMBIGUOUS_INTENT_UNRESOLVED",
          reason:
            canonicalPayload !== this.#intent.canonicalPayload
              ? "Previous submission outcome is still ambiguous; replay the exact original intent or reconcile authoritative backend state before submitting a modified payload."
              : replayDecision.reason,
          recoveryGuidance: policy.recoveryGuidance,
        };
      }

      // Non-ambiguous changed payload: NEVER reuse the old key. Issue a fresh intent with a new key.
      const freshKey = explicitKey ?? generateIdempotencyKey(operation);
      const fresh = createIdempotentSubmissionIntent(
        operation,
        authority,
        freshKey,
        canonicalPayload,
        nowMs,
      );
      this.#intent = fresh;
      this.#lastOutcomeAmbiguous = false;
      return { kind: "fresh", intent: fresh, replacedChangedIntent: true };
    }

    if (explicitReplayOnly) {
      return {
        kind: "blocked",
        code: "IDEMPOTENCY_REPLAY_BLOCKED",
        reason: "No active idempotent submission intent is available to replay.",
        recoveryGuidance: policy.recoveryGuidance,
      };
    }

    const freshKey = explicitKey ?? generateIdempotencyKey(operation);
    const fresh = createIdempotentSubmissionIntent(
      operation,
      authority,
      freshKey,
      canonicalPayload,
      nowMs,
    );
    this.#intent = fresh;
    this.#lastOutcomeAmbiguous = false;
    return { kind: "fresh", intent: fresh, replacedChangedIntent: false };
  }
}

export interface MutationSuccessResponse<TData> {
  readonly status: number;
  readonly data: TData;
  readonly requestId: string | null;
}

/**
 * Explicit consumer-supplied reconciliation after an ambiguous mutation outcome.
 * Keeps operation-specific readback logic in feature consumers while preventing blind replay
 * or generic `reset()` bypasses.
 */
export type AmbiguousRecoveryResolution<TData> =
  | {
      /** Consumer confirmed via authoritative backend readback that the mutation succeeded. */
      readonly kind: "confirmed_applied";
      readonly data: TData;
      readonly requestId?: string | null | undefined;
      readonly note?: string | undefined;
    }
  | {
      /** Consumer confirmed via authoritative backend readback that the mutation was NOT applied. */
      readonly kind: "confirmed_not_applied";
      readonly note?: string | undefined;
    }
  | {
      /** User/operator explicitly abandoned the unresolved intent after manual review. */
      readonly kind: "abandoned_after_review";
      readonly note: string;
    };

export type SafeMutationOutcome<TData> =
  | { readonly kind: "idle" }
  | { readonly kind: "submitting" }
  | {
      /** Synchronous completion (HTTP 200/201/204) or authoritative readback reconciliation. */
      readonly kind: "completed";
      readonly status: number;
      readonly data: TData;
      readonly requestId: string | null;
      readonly observedAtIso: string;
      /** Set when backend mutation succeeded but local post-processing (e.g. cache invalidation) failed. */
      readonly postProcessingError?: string | null | undefined;
      /** True when confirmed via explicit feature readback after an ambiguous response. */
      readonly reconciledFromReadback?: boolean | undefined;
    }
  | {
      /**
       * Asynchronous queue admission (HTTP 202).
       * Explicitly distinct from completion: does NOT synthesize a published artifact or model.
       */
      readonly kind: "accepted_async";
      readonly status: 202;
      readonly data: TData;
      readonly requestId: string | null;
      readonly jobId: string | null;
      readonly statusUrl: string | null;
      readonly observedAtIso: string;
      /** Set when backend admission succeeded (202) but local post-processing (e.g. cache invalidation) failed. */
      readonly postProcessingError?: string | null | undefined;
    }
  | {
      /** Definitive server rejection or local policy/serialization guard failure. */
      readonly kind: "rejected";
      readonly failure: ApiFailure;
      readonly isIdempotencyConflict: boolean;
      readonly recoveryGuidance: string;
      readonly observedAtIso: string;
    }
  | {
      /**
       * Ambiguous transport/upstream outcome (timeout, network error, abort, 502/503/504).
       * Server-side state is uncertain; never falsely claims confirmed failure or success.
       */
      readonly kind: "ambiguous";
      readonly failure: ApiFailure;
      readonly canExplicitReplay: boolean;
      readonly requiresRecovery: boolean;
      readonly recoveryGuidance: string;
      readonly observedAtIso: string;
    };

export function classifyMutationSuccess<TData>(
  response: MutationSuccessResponse<TData>,
  extractAsyncHandle?: (data: TData) => { readonly jobId: string | null; readonly statusUrl: string | null },
  observedAtIso: string = new Date().toISOString(),
): Extract<SafeMutationOutcome<TData>, { readonly kind: "completed" | "accepted_async" }> {
  if (response.status === 202) {
    const handle = extractAsyncHandle
      ? extractAsyncHandle(response.data)
      : { jobId: null, statusUrl: null };
    return {
      kind: "accepted_async",
      status: 202,
      data: response.data,
      requestId: response.requestId,
      jobId: handle.jobId,
      statusUrl: handle.statusUrl,
      observedAtIso,
      postProcessingError: null,
    };
  }
  return {
    kind: "completed",
    status: response.status,
    data: response.data,
    requestId: response.requestId,
    observedAtIso,
    postProcessingError: null,
  };
}

export function classifyMutationFailure(
  operation: MutationOperation,
  failure: ApiFailure,
  hasReplayableIntent: boolean,
  observedAtIso: string = new Date().toISOString(),
): Extract<SafeMutationOutcome<never>, { readonly kind: "rejected" | "ambiguous" }> {
  const policy = OPERATION_RETRY_POLICIES[operation];
  const isAmbiguous =
    failure.outcome === "unknown" ||
    failure.causeKind === "timeout" ||
    failure.causeKind === "network" ||
    failure.causeKind === "aborted" ||
    failure.status === 502 ||
    failure.status === 503 ||
    failure.status === 504;

  if (isAmbiguous) {
    return {
      kind: "ambiguous",
      failure,
      canExplicitReplay: policy.usesIdempotencyKey && hasReplayableIntent,
      requiresRecovery: true,
      recoveryGuidance: policy.recoveryGuidance,
      observedAtIso,
    };
  }

  return {
    kind: "rejected",
    failure,
    isIdempotencyConflict:
      failure.status === 409 && failure.code === "IDEMPOTENCY_CONFLICT",
    recoveryGuidance: policy.recoveryGuidance,
    observedAtIso,
  };
}

export interface MutationExecutionContext {
  readonly service: ServiceKey;
  readonly operation: MutationOperation;
  readonly signal: AbortSignal;
  /** Defined ONLY for operations where `OPERATION_RETRY_POLICIES[op].usesIdempotencyKey === true`. */
  readonly idempotencyKey?: string | undefined;
  /** Exact serialized payload string captured from the immutable submission snapshot. */
  readonly serializedPayload?: string | undefined;
}
