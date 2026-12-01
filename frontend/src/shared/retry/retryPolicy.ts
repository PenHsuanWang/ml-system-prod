/**
 * Operation-specific retry and mutation recovery policy (FE02-T11).
 *
 * - Single retry owner for bounded read-only GET retries (QueryClient retry is disabled).
 * - Explicit idempotent submission intent tracking for Training, Ingestion, and Dataset Build.
 * - Strictly forbids automatic replay for non-idempotent mutations and Prediction inference.
 */

import type { ServiceKey } from "../../api/config";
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

export interface ReadRetryOptions {
  readonly service: ServiceKey;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxTotalElapsedMs?: number;
  readonly signal?: AbortSignal | undefined;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const RETRYABLE_READ_STATUSES = new Set([429, 503, 504]);

export function isReadFailureRetryable(failure: ApiFailure): boolean {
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

/**
 * Single retry owner for bounded read-only GET operations.
 * Honors Retry-After (capped by remaining time budget) and stops immediately on abort or non-retryable failure.
 */
export async function executeReadWithRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: ReadRetryOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 2_000;
  const maxTotalElapsedMs = options.maxTotalElapsedMs ?? 8_000;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = now();

  let attempt = 1;
  while (true) {
    try {
      return await operation(attempt);
    } catch (error) {
      const failure = normalizeApiFailure(error, {
        service: options.service,
        operationKind: "read",
      });
      if (attempt >= maxAttempts || options.signal?.aborted || !isReadFailureRetryable(failure)) {
        throw error;
      }

      const elapsed = now() - startedAt;
      const remaining = maxTotalElapsedMs - elapsed;
      if (remaining <= 0) {
        throw error;
      }

      const exponentialDelay = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
      const retryAfterMs =
        failure.retryAfterSeconds !== null ? failure.retryAfterSeconds * 1000 : null;
      const desiredDelay =
        retryAfterMs !== null ? Math.min(Math.max(retryAfterMs, exponentialDelay), maxDelayMs) : exponentialDelay;
      const boundedDelay = Math.min(desiredDelay, remaining);
      if (boundedDelay <= 0) {
        throw error;
      }

      try {
        await sleep(boundedDelay, options.signal);
      } catch {
        throw error;
      }
      attempt += 1;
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
