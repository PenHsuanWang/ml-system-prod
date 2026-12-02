/**
 * Feature-local Ingestion domain helpers: authoritative state classification, bounded job polling
 * policy, submission limit narrowing validation, UTC filter parsing, and cancel permission checks
 * (FE07-T04 / FE07-T05 / FE07-T06).
 *
 * Reuses shared observation timing constants and error sentinels from `shared/training/jobPolling.ts`
 * without introducing a competing FE-PR05 polling framework. Candidate for future FE-PR05 consolidation
 * once Agent A merges shared resource workflow primitives.
 */

import type {
  AvailableSourceItem,
  IngestionJobState,
  IngestionSubmitRequestBody,
} from "../../api/management/client";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import type { ApiFailure } from "../../shared/errors/apiFailure";
import {
  DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  DEFAULT_JOB_POLL_INTERVAL_MS,
  type PollingDecision,
  type PollingPolicyOptions,
} from "../../shared/training/jobPolling";
import type { StatusTone } from "../../shared/ui";

export const TERMINAL_INGESTION_JOB_STATES = Object.freeze([
  "PUBLISHED",
  "FAILED",
  "CANCELLED",
] as const satisfies readonly IngestionJobState[]);

export const NONTERMINAL_INGESTION_JOB_STATES = Object.freeze([
  "QUEUED",
  "ACQUIRING",
  "VALIDATING",
  "PUBLISHING",
  "RETRY_WAIT",
  "NEEDS_RECONCILIATION",
] as const satisfies readonly IngestionJobState[]);

export const ALL_INGESTION_JOB_STATES: readonly IngestionJobState[] = Object.freeze([
  ...NONTERMINAL_INGESTION_JOB_STATES,
  ...TERMINAL_INGESTION_JOB_STATES,
]);

const TERMINAL_SET: ReadonlySet<string> = new Set(TERMINAL_INGESTION_JOB_STATES);
const NONTERMINAL_SET: ReadonlySet<string> = new Set(NONTERMINAL_INGESTION_JOB_STATES);

export function isTerminalIngestionJobState(state: string): boolean {
  return TERMINAL_SET.has(state);
}

export function isNonterminalIngestionJobState(state: string): boolean {
  return NONTERMINAL_SET.has(state);
}

export function isKnownIngestionJobState(state: string): state is IngestionJobState {
  return TERMINAL_SET.has(state) || NONTERMINAL_SET.has(state);
}

export function ingestionStateTone(state: string): StatusTone {
  if (state === "PUBLISHED") return "ok";
  if (state === "FAILED") return "danger";
  if (state === "CANCELLED") return "neutral";
  if (state === "RETRY_WAIT" || state === "NEEDS_RECONCILIATION") return "warn";
  if (
    state === "QUEUED" ||
    state === "ACQUIRING" ||
    state === "VALIDATING" ||
    state === "PUBLISHING"
  ) {
    return "info";
  }
  return "neutral";
}

export function ingestionStateSummary(state: string): string {
  switch (state) {
    case "QUEUED":
      return "Non-terminal: admitted and waiting for worker claim.";
    case "ACQUIRING":
      return "Non-terminal: worker is reading bounded records from the approved source.";
    case "VALIDATING":
      return "Non-terminal: worker is validating acquired records against raw schema and limits.";
    case "PUBLISHING":
      return "Non-terminal: worker is durably publishing the immutable raw snapshot.";
    case "RETRY_WAIT":
      return "Non-terminal: waiting for a bounded backend retry attempt (not failed or completed).";
    case "NEEDS_RECONCILIATION":
      return "Non-terminal: publication outcome requires backend reconciliation (not completed or published).";
    case "PUBLISHED":
      return "Terminal: raw snapshot durably published; read authoritative result metadata.";
    case "FAILED":
      return "Terminal: ingestion failed; inspect sanitized error_code and diagnostics.";
    case "CANCELLED":
      return "Terminal: ingestion job stopped in CANCELLED state.";
    default:
      return "Unrecognized backend ingestion state.";
  }
}

/**
 * Evaluate whether a non-overlapping Ingestion Job status polling cycle should schedule another read.
 * Stops cleanly on terminal state (`PUBLISHED`, `FAILED`, `CANCELLED`), session end, user stop,
 * 401/403, 404, or local observation budget exhaustion (respecting Retry-After).
 */
export function evaluateIngestionPollDecision(params: {
  readonly observing: boolean;
  readonly sessionActive: boolean;
  readonly latestState: string | null;
  readonly latestFailure: ApiFailure | null;
  readonly elapsedObservationMs: number;
  readonly options?: PollingPolicyOptions;
}): PollingDecision {
  if (!params.sessionActive) {
    return { continuePolling: false, reason: "session_ended" };
  }
  if (!params.observing) {
    return { continuePolling: false, reason: "user_stopped" };
  }
  if (params.latestState !== null && isTerminalIngestionJobState(params.latestState)) {
    return { continuePolling: false, reason: "terminal_state" };
  }
  if (params.latestFailure !== null) {
    if (params.latestFailure.status === 401 || params.latestFailure.status === 403) {
      return { continuePolling: false, reason: "auth_or_access_denied" };
    }
    if (params.latestFailure.status === 404) {
      return { continuePolling: false, reason: "not_found" };
    }
  }

  const intervalMs = params.options?.intervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
  const maxObservationMs = params.options?.maxObservationMs ?? DEFAULT_JOB_OBSERVATION_BUDGET_MS;
  if (params.elapsedObservationMs >= maxObservationMs) {
    return { continuePolling: false, reason: "observation_budget_elapsed" };
  }

  const remaining = maxObservationMs - params.elapsedObservationMs;
  const retryAfterMs =
    params.latestFailure?.retryAfterSeconds !== null &&
    params.latestFailure?.retryAfterSeconds !== undefined
      ? params.latestFailure.retryAfterSeconds * 1000
      : 0;
  const desiredDelayMs = Math.max(intervalMs, retryAfterMs);

  if (desiredDelayMs >= remaining) {
    return { continuePolling: false, reason: "observation_budget_elapsed" };
  }

  return { continuePolling: true, nextDelayMs: desiredDelayMs };
}

/** Hard backend ingestion extraction bounds (`src/api/ingestion/schemas.py`). */
export const INGESTION_LIMIT_BOUNDS = Object.freeze({
  MAX_BYTES_MIN: 1,
  MAX_BYTES_MAX: 134_217_728, // 128 MiB
  MAX_RECORDS_MIN: 1,
  MAX_RECORDS_MAX: 1_000_000,
  TIMEOUT_SECONDS_MIN_EXCLUSIVE: 0,
  TIMEOUT_SECONDS_MAX: 300,
  HTTP_BODY_LIMIT_BYTES: 65_536, // 64 KiB BodyLimitMiddleware (distinct from extraction max_bytes)
});

export interface ApprovedExtractionLimits {
  readonly max_bytes: number | null;
  readonly max_records: number | null;
  readonly max_line_bytes: number | null;
  readonly timeout_seconds: number | null;
}

function readFiniteNumber(record: Record<string, number>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractApprovedSourceLimits(
  source: Pick<AvailableSourceItem, "limits">,
): ApprovedExtractionLimits {
  const limits = source.limits ?? {};
  return {
    max_bytes: readFiniteNumber(limits, "max_bytes"),
    max_records: readFiniteNumber(limits, "max_records"),
    max_line_bytes: readFiniteNumber(limits, "max_line_bytes"),
    timeout_seconds: readFiniteNumber(limits, "timeout_seconds"),
  };
}

export interface IngestionLimitDraft {
  readonly maxBytes: string;
  readonly maxRecords: string;
  readonly timeoutSeconds: string;
}

export interface IngestionLimitValidationErrors {
  readonly maxBytes?: string;
  readonly maxRecords?: string;
  readonly timeoutSeconds?: string;
}

export type IngestionSubmitValidationResult =
  | {
      readonly valid: true;
      readonly payload: IngestionSubmitRequestBody;
      readonly canonicalPayload: string;
    }
  | {
      readonly valid: false;
      readonly errors: IngestionLimitValidationErrors;
    };

/**
 * Validate optional narrower extraction limits against both hard backend bounds and the selected
 * approved source's configured budget. Omitting a field defers to the approved source budget.
 */
export function validateIngestionSubmitDraft(
  source: Pick<AvailableSourceItem, "source_id" | "version" | "limits">,
  draft: IngestionLimitDraft,
): IngestionSubmitValidationResult {
  const approved = extractApprovedSourceLimits(source);
  const errors: {
    maxBytes?: string;
    maxRecords?: string;
    timeoutSeconds?: string;
  } = {};

  let maxBytes: number | undefined;
  const rawMaxBytes = draft.maxBytes.trim();
  if (rawMaxBytes !== "") {
    if (!/^\d+$/.test(rawMaxBytes)) {
      errors.maxBytes = "max_bytes must be a positive whole integer (bytes).";
    } else {
      const parsed = Number(rawMaxBytes);
      const effectiveCeiling =
        approved.max_bytes !== null
          ? Math.min(INGESTION_LIMIT_BOUNDS.MAX_BYTES_MAX, approved.max_bytes)
          : INGESTION_LIMIT_BOUNDS.MAX_BYTES_MAX;
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < INGESTION_LIMIT_BOUNDS.MAX_BYTES_MIN ||
        parsed > effectiveCeiling
      ) {
        errors.maxBytes =
          approved.max_bytes !== null
            ? `max_bytes must be between 1 and ${effectiveCeiling.toLocaleString("en-US")} (cannot exceed approved source budget).`
            : `max_bytes must be between 1 and ${INGESTION_LIMIT_BOUNDS.MAX_BYTES_MAX.toLocaleString("en-US")}.`;
      } else {
        maxBytes = parsed;
      }
    }
  }

  let maxRecords: number | undefined;
  const rawMaxRecords = draft.maxRecords.trim();
  if (rawMaxRecords !== "") {
    if (!/^\d+$/.test(rawMaxRecords)) {
      errors.maxRecords = "max_records must be a positive whole integer.";
    } else {
      const parsed = Number(rawMaxRecords);
      const effectiveCeiling =
        approved.max_records !== null
          ? Math.min(INGESTION_LIMIT_BOUNDS.MAX_RECORDS_MAX, approved.max_records)
          : INGESTION_LIMIT_BOUNDS.MAX_RECORDS_MAX;
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < INGESTION_LIMIT_BOUNDS.MAX_RECORDS_MIN ||
        parsed > effectiveCeiling
      ) {
        errors.maxRecords =
          approved.max_records !== null
            ? `max_records must be between 1 and ${effectiveCeiling.toLocaleString("en-US")} (cannot exceed approved source budget).`
            : `max_records must be between 1 and ${INGESTION_LIMIT_BOUNDS.MAX_RECORDS_MAX.toLocaleString("en-US")}.`;
      } else {
        maxRecords = parsed;
      }
    }
  }

  let timeoutSeconds: number | undefined;
  const rawTimeout = draft.timeoutSeconds.trim();
  if (rawTimeout !== "") {
    const parsed = Number(rawTimeout);
    const effectiveCeiling =
      approved.timeout_seconds !== null
        ? Math.min(INGESTION_LIMIT_BOUNDS.TIMEOUT_SECONDS_MAX, approved.timeout_seconds)
        : INGESTION_LIMIT_BOUNDS.TIMEOUT_SECONDS_MAX;
    if (
      !/^\d+(?:\.\d+)?$/.test(rawTimeout) ||
      !Number.isFinite(parsed) ||
      parsed <= INGESTION_LIMIT_BOUNDS.TIMEOUT_SECONDS_MIN_EXCLUSIVE ||
      parsed > effectiveCeiling
    ) {
      errors.timeoutSeconds =
        approved.timeout_seconds !== null
          ? `timeout_seconds must be > 0 and <= ${effectiveCeiling} (cannot exceed approved source budget).`
          : `timeout_seconds must be > 0 and <= ${INGESTION_LIMIT_BOUNDS.TIMEOUT_SECONDS_MAX}.`;
    } else {
      timeoutSeconds = parsed;
    }
  }

  if (errors.maxBytes || errors.maxRecords || errors.timeoutSeconds) {
    return { valid: false, errors };
  }

  // Build deterministic key-ordered payload omitting unset optional fields.
  const payload: IngestionSubmitRequestBody = {
    source_id: source.source_id,
    source_version: source.version,
    ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
    ...(maxRecords !== undefined ? { max_records: maxRecords } : {}),
    ...(timeoutSeconds !== undefined ? { timeout_seconds: timeoutSeconds } : {}),
  };

  return {
    valid: true,
    payload,
    canonicalPayload: JSON.stringify(payload),
  };
}

let fallbackKeyCounter = 0;

/**
 * Generate a visible-ASCII `Idempotency-Key` (1–128 chars, 0x21–0x7E) for a distinct intentional
 * ingestion submission.
 */
export function generateIngestionIdempotencyKey(): string {
  let suffix: string;
  if (typeof globalThis.crypto?.randomUUID === "function") {
    suffix = globalThis.crypto.randomUUID();
  } else {
    fallbackKeyCounter += 1;
    suffix = `${Date.now().toString(36)}-${fallbackKeyCounter.toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 10)}`;
  }
  const key = `ingest-${suffix}`.slice(0, 128);
  if (!/^[\x21-\x7e]{1,128}$/.test(key)) {
    throw new Error("Generated Idempotency-Key did not satisfy visible ASCII 1-128 constraint");
  }
  return key;
}

const CANCEL_PERMISSIONS: ReadonlySet<string> = new Set([
  "ml.ingestion.cancel",
  "ml:ingestion:cancel",
  "ml.ingestion.operate",
  "ml:ingestion:operate",
]);

/**
 * Determine whether the authenticated principal advertises cancellation permission.
 *
 * Backend `GET /api/v1/platform/capabilities` does not advertise a dedicated cancellation
 * capability ID (`src/api/ml_platform.py`). `POST /api/v1/ingestion/jobs/{job_id}/cancel`
 * requires `ml:ingestion:cancel` or `ml:ingestion:operate` (expanded from Identity dotted
 * `ml.ingestion.cancel` / `ml.ingestion.operate`). Backend remains authoritative on every request.
 */
export function canRequestIngestionCancel(session: SessionSnapshot): boolean {
  const permissions = session.principal?.permissions;
  if (!permissions || permissions.length === 0) {
    return false;
  }
  return permissions.some((perm) => CANCEL_PERMISSIONS.has(perm));
}

export function formatByteCount(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return "unknown";
  }
  if (bytes < 1024) {
    return `${bytes.toLocaleString("en-US")} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB (${bytes.toLocaleString("en-US")} B)`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString("en-US")} B)`;
}

export function formatUtcTimestamp(unixSeconds: number | null | undefined): string {
  if (unixSeconds === null || unixSeconds === undefined || !Number.isFinite(unixSeconds)) {
    return "unknown";
  }
  return new Date(unixSeconds * 1000).toISOString();
}

export function formatLocalTimestamp(unixSeconds: number | null | undefined): string {
  if (unixSeconds === null || unixSeconds === undefined || !Number.isFinite(unixSeconds)) {
    return "unknown";
  }
  try {
    return new Date(unixSeconds * 1000).toLocaleString();
  } catch {
    return formatUtcTimestamp(unixSeconds);
  }
}

export interface ParsedTimeWindow {
  readonly valid: boolean;
  readonly createdAfter?: number;
  readonly createdBefore?: number;
  readonly error?: string;
}

function parseSingleUtcTimestamp(raw: string, label: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {};
  }
  // Support direct finite Unix seconds (e.g. "1700000000") or ISO-8601 UTC date-time strings.
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      return { error: `${label} must be a non-negative finite UTC Unix timestamp.` };
    }
    return { value: num };
  }
  // Require explicit UTC timezone marker (Z or ±HH:MM) or treat bare YYYY-MM-DDTHH:mm[:ss] as UTC.
  const isoCandidate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
    ? `${trimmed}Z`
    : trimmed;
  const ms = Date.parse(isoCandidate);
  if (!Number.isFinite(ms) || ms < 0) {
    return {
      error: `${label} must be a valid UTC ISO-8601 timestamp (e.g. 2026-01-15T00:00:00Z) or UTC Unix seconds.`,
    };
  }
  return { value: ms / 1000 };
}

/**
 * Parse and validate UTC creation time window filters (`created_after < created_before` when both
 * are supplied, matching backend `CollectionWindow`).
 */
export function parseUtcTimeWindow(
  createdAfterRaw: string,
  createdBeforeRaw: string,
): ParsedTimeWindow {
  const after = parseSingleUtcTimestamp(createdAfterRaw, "Created after (UTC)");
  if (after.error) {
    return { valid: false, error: after.error };
  }
  const before = parseSingleUtcTimestamp(createdBeforeRaw, "Created before (UTC)");
  if (before.error) {
    return { valid: false, error: before.error };
  }
  if (
    after.value !== undefined &&
    before.value !== undefined &&
    !(after.value < before.value)
  ) {
    return {
      valid: false,
      error: "Created after (UTC) must be strictly earlier than Created before (UTC).",
    };
  }
  return {
    valid: true,
    ...(after.value !== undefined ? { createdAfter: after.value } : {}),
    ...(before.value !== undefined ? { createdBefore: before.value } : {}),
  };
}
