/**
 * Operation-aware mutation safety, synchronous double-submit protection, session-scoped
 * idempotency intent lifecycle, HTTP 202 admission classification, and ambiguous outcome
 * recovery helpers (FE05-T05).
 *
 * Strictly reuses `OPERATION_RETRY_POLICIES`, `createIdempotentSubmissionIntent`, and
 * `evaluateIdempotentReplay` from `retryPolicy.ts`. Never attaches `Idempotency-Key` to
 * operations that do not support it and never auto-replays non-idempotent mutations.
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
      readonly reason: string;
      readonly recoveryGuidance: string;
    };

/**
 * Volatile, session-scoped tracker for one explicit idempotent submission intent
 * (`ingestion.submit`, `dataset_build.submit`, `training.submit`).
 *
 * - Preserves exact original `Idempotency-Key` and serialized payload for permitted replay.
 * - Never reuses a key when the serialized payload changed.
 * - Never auto-replaces a key after an ambiguous outcome (requires explicit user decision).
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
   * - If an ambiguous intent exists and the payload matches, replays the exact original key.
   * - If the payload changed, clears the old key and issues a brand-new key (never reuses old key!).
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
          reason: replayDecision.reason,
          recoveryGuidance: policy.recoveryGuidance,
        };
      }

      // If previous outcome was ambiguous and retention expired, block automatic new key creation
      // so the user inspects durable server jobs before creating a potentially duplicate job.
      if (
        this.#lastOutcomeAmbiguous &&
        canonicalPayload === this.#intent.canonicalPayload
      ) {
        return {
          kind: "blocked",
          reason: replayDecision.reason,
          recoveryGuidance: policy.recoveryGuidance,
        };
      }

      // Payload changed: NEVER reuse the old key. Issue a fresh intent with a new key.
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

export type SafeMutationOutcome<TData> =
  | { readonly kind: "idle" }
  | { readonly kind: "submitting" }
  | {
      /** Synchronous completion (HTTP 200/201/204). */
      readonly kind: "completed";
      readonly status: number;
      readonly data: TData;
      readonly requestId: string | null;
      readonly observedAtIso: string;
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
    }
  | {
      /** Definitive server rejection (e.g. 400/401/403/404/409/413/422). */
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
      readonly recoveryGuidance: string;
      readonly observedAtIso: string;
    };

export function classifyMutationSuccess<TData>(
  response: MutationSuccessResponse<TData>,
  extractAsyncHandle?: (data: TData) => { readonly jobId: string | null; readonly statusUrl: string | null },
  observedAtIso: string = new Date().toISOString(),
): Extract<SafeMutationOutcome<TData>, { readonly kind: "completed" | "accepted_async" }> {
  if (response.status === 202) {
    const handle = extractAsyncHandle ? extractAsyncHandle(response.data) : { jobId: null, statusUrl: null };
    return {
      kind: "accepted_async",
      status: 202,
      data: response.data,
      requestId: response.requestId,
      jobId: handle.jobId,
      statusUrl: handle.statusUrl,
      observedAtIso,
    };
  }
  return {
    kind: "completed",
    status: response.status,
    data: response.data,
    requestId: response.requestId,
    observedAtIso,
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
}
