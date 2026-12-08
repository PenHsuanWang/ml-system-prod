/**
 * Operation-specific retry and mutation recovery policy (FE02-T11).
 *
 * - Single retry owner for bounded read-only GET retries (QueryClient retry is disabled).
 * - Explicit idempotent submission intent tracking for Training, Ingestion, and Dataset Build.
 * - Strictly forbids automatic replay for non-idempotent mutations and Prediction inference.
 */

import type { ServiceKey } from "../../api/config";
import { TransportError } from "../../api/transport/httpClient";
import { combineAbortSignals } from "../auth/cancellation";
import { normalizeApiFailure, type ApiFailure } from "../errors/apiFailure";

export type IdempotentSubmissionOperation =
  | "training.submit"
  | "ingestion.submit"
  | "dataset_build.submit";

export type NonIdempotentMutationOperation =
  | "identity.login"
  | "identity.register"
  | "identity.update_user"
  | "identity.logout"
  | "training.cancel"
  | "ingestion.cancel"
  | "source.toggle"
  | "model.approve"
  | "deployment.create"
  | "deployment.rollback"
  | "prediction.predict";

export type SourceRegistrationOperation = "source.register" | "source.register_version";

export type ManagedOperation =
  | "read"
  | IdempotentSubmissionOperation
  | SourceRegistrationOperation
  | NonIdempotentMutationOperation;

export interface OperationPolicy {
  readonly operation: ManagedOperation;
  readonly allowAutoRetry: boolean;
  readonly usesIdempotencyKey: boolean;
  /** Default known server-side retention window in ms, or null if no short-term TTL contract. */
  readonly idempotencyRetentionMs: number | null;
  readonly recoveryGuidance: string;
}

export const TRAINING_IDEMPOTENCY_RETENTION_MS = 86_400 * 1000; // 24 hours default

export const OPERATION_RETRY_POLICIES: Readonly<Record<ManagedOperation, OperationPolicy>> =
  Object.freeze({
    read: {
      operation: "read",
      allowAutoRetry: true,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Safe for bounded exponential backoff on transient 429/503/504/network errors.",
    },
    "training.submit": {
      operation: "training.submit",
      allowAutoRetry: false,
      usesIdempotencyKey: true,
      idempotencyRetentionMs: TRAINING_IDEMPOTENCY_RETENTION_MS,
      recoveryGuidance:
        "Replay only with exact original Idempotency-Key and canonical payload within 86,400s retention; confirm durable state if uncertain.",
    },
    "ingestion.submit": {
      operation: "ingestion.submit",
      allowAutoRetry: false,
      usesIdempotencyKey: true,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "Replay only with exact original Idempotency-Key and canonical payload while key remains stored (not guaranteed infinite); confirm durable state if uncertain.",
    },
    "dataset_build.submit": {
      operation: "dataset_build.submit",
      allowAutoRetry: false,
      usesIdempotencyKey: true,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "Replay only with exact original Idempotency-Key and canonical payload while key remains stored (not guaranteed infinite); confirm durable state if uncertain.",
    },
    "source.register": {
      operation: "source.register",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "No Idempotency-Key header. Re-read GET /api/v1/ingestion/sources/{source_id}/versions/{version} after ambiguous failure before repeating.",
    },
    "source.register_version": {
      operation: "source.register_version",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "No Idempotency-Key header. Re-read GET /api/v1/ingestion/sources/{source_id}/versions/{version} after ambiguous failure before repeating.",
    },
    "identity.login": {
      operation: "identity.login",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Never auto-retry; each successful login creates a distinct server session.",
    },
    "identity.register": {
      operation: "identity.register",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "Never auto-retry; inspect GET /api/v1/identity/users (bounded list; no single-user detail API yet).",
    },
    "identity.update_user": {
      operation: "identity.update_user",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "Never auto-retry; inspect GET /api/v1/identity/users (bounded list; no single-user detail API yet).",
    },
    "identity.logout": {
      operation: "identity.logout",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Never auto-replay; local session is already cleared.",
    },
    "training.cancel": {
      operation: "training.cancel",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read job status_url before deciding whether to act again.",
    },
    "ingestion.cancel": {
      operation: "ingestion.cancel",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read ingestion job status_url before deciding whether to act again.",
    },
    "source.toggle": {
      operation: "source.toggle",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read source version enabled state before deciding whether to act again.",
    },
    "model.approve": {
      operation: "model.approve",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read binding approvals before deciding whether to act again.",
    },
    "deployment.create": {
      operation: "deployment.create",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read GET /api/v1/deployments before creating another rollout generation.",
    },
    "deployment.rollback": {
      operation: "deployment.rollback",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance: "Re-read GET /api/v1/deployments before requesting another rollback.",
    },
    "prediction.predict": {
      operation: "prediction.predict",
      allowAutoRetry: false,
      usesIdempotencyKey: false,
      idempotencyRetentionMs: null,
      recoveryGuidance:
        "Never auto-replay inference; a second call re-executes prediction and may observe a newer active generation.",
    },
  });

export interface ReadAttemptContext {
  readonly signal: AbortSignal;
  readonly remainingMs: number;
  readonly attemptTimeoutMs: number;
  readonly deadlineAtMs: number;
}

export interface ReadRetryOptions {
  readonly service: ServiceKey;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxTotalElapsedMs?: number;
  /** Optional per-attempt timeout cap (ms), bounded by remaining total budget. */
  readonly maxAttemptTimeoutMs?: number;
  /**
   * Optional minimum remaining total budget (ms) required after backoff wait to launch
   * another attempt. Prevents late timeouts from starting an insufficient-budget retry.
   */
  readonly minRemainingMsForRetry?: number;
  readonly signal?: AbortSignal | undefined;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Bounded deadline and retry contract for remote Catalog metadata queries
 * (listCatalogs, listCatalogSchemas, listCatalogTables, listCatalogColumns).
 *
 * Aligns with the 90s backend hard deadline and 110s Nginx proxy read timeout:
 * - Total operation budget: 130s (never reset across attempts)
 * - Per-attempt HTTP cap: 110s
 * - Max automatic attempts: 2 (at most 1 automatic retry)
 * - Minimum remaining budget for auto-retry: 95s (prevents a late 90s/110s timeout
 *   from automatically launching a second doomed full-length warehouse query)
 */
export const CATALOG_REMOTE_TOTAL_BUDGET_MS = 130_000;
export const CATALOG_REMOTE_ATTEMPT_TIMEOUT_MS = 110_000;
export const CATALOG_REMOTE_MIN_RETRY_REMAINING_MS = 95_000;
export const CATALOG_REMOTE_MAX_ATTEMPTS = 2;
export const CATALOG_REMOTE_BASE_DELAY_MS = 500;
export const CATALOG_REMOTE_MAX_DELAY_MS = 5_000;

export const CATALOG_REMOTE_READ_RETRY_POLICY = Object.freeze({
  maxAttempts: CATALOG_REMOTE_MAX_ATTEMPTS,
  baseDelayMs: CATALOG_REMOTE_BASE_DELAY_MS,
  maxDelayMs: CATALOG_REMOTE_MAX_DELAY_MS,
  maxTotalElapsedMs: CATALOG_REMOTE_TOTAL_BUDGET_MS,
  maxAttemptTimeoutMs: CATALOG_REMOTE_ATTEMPT_TIMEOUT_MS,
  minRemainingMsForRetry: CATALOG_REMOTE_MIN_RETRY_REMAINING_MS,
});

const RETRYABLE_READ_STATUSES = new Set([429, 503, 504]);

export function isReadFailureRetryable(failure: ApiFailure): boolean {
  if (failure.retryable === false) {
    return false;
  }
  if (
    failure.causeKind === "aborted" ||
    failure.causeKind === "url_security" ||
    failure.causeKind === "role_mismatch" ||
    failure.causeKind === "redirect"
  ) {
    return false;
  }
  if (failure.status !== null) {
    return RETRYABLE_READ_STATUSES.has(failure.status);
  }
  return failure.causeKind === "network" || failure.causeKind === "timeout";
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function makeRetryAbortError(message: string): TransportError {
  return new TransportError({
    kind: "aborted",
    message,
    status: null,
    requestId: null,
    contentType: null,
    errorCode: "REQUEST_ABORTED",
  });
}

function makeRetryTimeoutError(maxTotalElapsedMs: number): TransportError {
  return new TransportError({
    kind: "timeout",
    message: `Read retry total deadline exceeded (${maxTotalElapsedMs}ms)`,
    status: null,
    requestId: null,
    contentType: null,
    errorCode: "RETRY_DEADLINE_EXCEEDED",
  });
}

function raceAttemptWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    const err = new Error("Aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (reason: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(reason);
      },
    );
  });
}

/**
 * Single retry owner for bounded read-only GET operations.
 * Enforces a real total deadline across all HTTP attempts and backoff waits,
 * passes the remaining budget and AbortSignal into each attempt, never retries earlier
 * than an applicable Retry-After header, respects explicit retryable=false metadata,
 * and stops immediately on cancellation or budget exhaustion.
 */
export async function executeReadWithRetry<T>(
  operation: (attempt: number, context: ReadAttemptContext) => Promise<T>,
  options: ReadRetryOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 2_000;
  const maxTotalElapsedMs = options.maxTotalElapsedMs ?? 8_000;
  const maxAttemptTimeoutMs = options.maxAttemptTimeoutMs;
  const minRemainingMsForRetry = options.minRemainingMsForRetry ?? 0;
  if (
    maxAttemptTimeoutMs !== undefined &&
    (!Number.isFinite(maxAttemptTimeoutMs) || maxAttemptTimeoutMs <= 0)
  ) {
    throw new Error("maxAttemptTimeoutMs must be a positive finite number");
  }
  if (!Number.isFinite(minRemainingMsForRetry) || minRemainingMsForRetry < 0) {
    throw new Error("minRemainingMsForRetry must be a non-negative finite number");
  }
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = now();
  const deadlineAt = startedAt + maxTotalElapsedMs;

  let attempt = 1;
  let lastError: unknown = null;
  while (true) {
    if (options.signal?.aborted) {
      throw makeRetryAbortError("Read operation cancelled before starting attempt");
    }

    const remainingBeforeAttempt = deadlineAt - now();
    if (remainingBeforeAttempt <= 0) {
      throw lastError ?? makeRetryTimeoutError(maxTotalElapsedMs);
    }
    const attemptTimeoutMs =
      maxAttemptTimeoutMs !== undefined
        ? Math.min(remainingBeforeAttempt, maxAttemptTimeoutMs)
        : remainingBeforeAttempt;

    const deadlineController = new AbortController();
    let deadlineExceeded = false;
    const deadlineTimer = setTimeout(() => {
      deadlineExceeded = true;
      deadlineController.abort("RETRY_DEADLINE_EXCEEDED");
    }, remainingBeforeAttempt);
    const combined = combineAbortSignals([options.signal, deadlineController.signal]);

    try {
      return await raceAttemptWithSignal(
        operation(attempt, {
          signal: combined.signal,
          remainingMs: remainingBeforeAttempt,
          attemptTimeoutMs,
          deadlineAtMs: deadlineAt,
        }),
        combined.signal,
      );
    } catch (error) {
      if (options.signal?.aborted) {
        throw makeRetryAbortError("Read operation cancelled");
      }
      if (deadlineExceeded) {
        throw makeRetryTimeoutError(maxTotalElapsedMs);
      }

      lastError = error;
      const failure = normalizeApiFailure(error, {
        service: options.service,
        operationKind: "read",
      });
      if (attempt >= maxAttempts || !isReadFailureRetryable(failure)) {
        throw error;
      }

      const remaining = deadlineAt - now();
      if (remaining <= 0) {
        throw error;
      }

      const exponentialDelay = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
      const retryAfterMs =
        failure.retryAfterSeconds !== null ? failure.retryAfterSeconds * 1000 : null;

      let waitMs: number;
      if (retryAfterMs !== null) {
        // Never retry earlier than Retry-After; stop automatic retry if it exceeds the waiting budget.
        if (retryAfterMs > maxDelayMs || retryAfterMs >= remaining) {
          throw error;
        }
        waitMs = Math.max(retryAfterMs, exponentialDelay);
      } else {
        waitMs = exponentialDelay;
      }

      const remainingAfterWait = remaining - waitMs;
      if (waitMs <= 0 || remainingAfterWait <= 0 || remainingAfterWait < minRemainingMsForRetry) {
        throw error;
      }

      try {
        await sleep(waitMs, options.signal);
      } catch {
        if (options.signal?.aborted) {
          throw makeRetryAbortError("Read retry cancelled during backoff");
        }
        throw error;
      }

      if (options.signal?.aborted) {
        throw makeRetryAbortError("Read retry cancelled after backoff");
      }
      const remainingAfterSleep = deadlineAt - now();
      if (remainingAfterSleep <= 0 || remainingAfterSleep < minRemainingMsForRetry) {
        throw error;
      }

      attempt += 1;
    } finally {
      clearTimeout(deadlineTimer);
      combined.dispose();
    }
  }
}

/** Volatile session-bound idempotent submission intent helper (FE02-T11). */
export interface IdempotentSubmissionIntent {
  readonly operation: IdempotentSubmissionOperation;
  readonly service: "management";
  readonly sessionEpoch: number;
  readonly tenantId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly canonicalPayload: string;
  readonly createdAtMs: number;
}

export interface ReplayAuthorityContext {
  readonly sessionEpoch: number;
  readonly tenantId: string;
  readonly actorId: string;
}

export type IdempotentReplayDecision =
  | { readonly allowed: true; readonly idempotencyKey: string; readonly canonicalPayload: string }
  | { readonly allowed: false; readonly reason: string };

export function createIdempotentSubmissionIntent(
  operation: IdempotentSubmissionOperation,
  authority: ReplayAuthorityContext,
  idempotencyKey: string,
  canonicalPayload: string,
  nowMs: number = Date.now(),
): IdempotentSubmissionIntent {
  if (!/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
    throw new Error("Idempotency-Key must be 1-128 visible ASCII characters");
  }
  return Object.freeze({
    operation,
    service: "management",
    sessionEpoch: authority.sessionEpoch,
    tenantId: authority.tenantId,
    actorId: authority.actorId,
    idempotencyKey,
    canonicalPayload,
    createdAtMs: nowMs,
  });
}

/**
 * Evaluate whether an existing idempotent submission intent may be replayed explicitly.
 * Rejects cross-session/cross-account replay, payload drift, and expired retention windows.
 */
export function evaluateIdempotentReplay(
  intent: IdempotentSubmissionIntent,
  currentAuthority: ReplayAuthorityContext,
  candidateCanonicalPayload: string,
  nowMs: number = Date.now(),
): IdempotentReplayDecision {
  if (
    intent.sessionEpoch !== currentAuthority.sessionEpoch ||
    intent.tenantId !== currentAuthority.tenantId ||
    intent.actorId !== currentAuthority.actorId
  ) {
    return {
      allowed: false,
      reason: "Cannot replay idempotent submission intent under a different session or account",
    };
  }
  if (candidateCanonicalPayload !== intent.canonicalPayload) {
    return {
      allowed: false,
      reason: "Payload changed; reusing an Idempotency-Key with a different payload conflicts (409)",
    };
  }
  const retentionMs = OPERATION_RETRY_POLICIES[intent.operation].idempotencyRetentionMs;
  if (retentionMs !== null && nowMs - intent.createdAtMs >= retentionMs) {
    return {
      allowed: false,
      reason: `Known idempotency retention window (${retentionMs / 1000}s) has elapsed; inspect durable jobs before resubmitting`,
    };
  }
  return {
    allowed: true,
    idempotencyKey: intent.idempotencyKey,
    canonicalPayload: intent.canonicalPayload,
  };
}
