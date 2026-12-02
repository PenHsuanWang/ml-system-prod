/**
 * Sanitized diagnostic summary builder using a strict field allowlist (FE05-T06).
 *
 * Never fabricates missing fields (e.g. `request_id=none`), never copies request/response
 * bodies, and strips/redacts any accidentally supplied secrets, bearer tokens, internal
 * hostnames/ports, or multiline stack traces.
 */

import type { ServiceKey } from "../../api/config";
import type { ApiFailure, FailureOutcome } from "../errors/apiFailure";

export interface SanitizedDiagnosticInput {
  readonly service?: ServiceKey | string | undefined;
  readonly operation?: string | null | undefined;
  readonly status?: number | null | undefined;
  readonly code?: string | null | undefined;
  readonly requestId?: string | null | undefined;
  readonly resourceType?: string | null | undefined;
  readonly resourceId?: string | null | undefined;
  readonly outcome?: FailureOutcome | string | null | undefined;
  readonly observedAtIso?: string | null | undefined;
  readonly recoveryGuidance?: string | null | undefined;
}

export interface SanitizedDiagnosticSummary {
  /** Strictly allowlisted structured fields (safe for rendering or clipboard export). */
  readonly fields: Readonly<Record<string, string>>;
  /** Single-line copy-safe summary string containing only allowlisted values. */
  readonly text: string;
}

const SENSITIVE_PATTERN =
  /(?:bearer\s+\S+|access_token|refresh_token|password|secret|authorization:|cookie:|https?:\/\/\S+|\b\d{1,3}(?:\.\d{1,3}){3}\b|:\d{4,5}\b|traceback|at\s+\S+\s+\()/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function sanitizeTokenValue(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const singleLine = raw.replace(CONTROL_CHARS, " ").trim();
  if (singleLine.length === 0) {
    return null;
  }
  if (SENSITIVE_PATTERN.test(singleLine)) {
    return "[redacted]";
  }
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen)}…` : singleLine;
}

/**
 * Build a strictly allowlisted, sanitized diagnostic summary from explicit diagnostic fields.
 * Never echoes raw bodies, bearer tokens, credentials, internal infrastructure addresses,
 * or exception stack traces.
 */
export function buildSanitizedDiagnosticSummary(
  input: SanitizedDiagnosticInput,
): SanitizedDiagnosticSummary {
  const fields: Record<string, string> = {};

  const service = sanitizeTokenValue(input.service ?? null, 32);
  if (service) fields["service"] = service;

  const operation = sanitizeTokenValue(input.operation, 64);
  if (operation) fields["operation"] = operation;

  if (typeof input.status === "number" && Number.isInteger(input.status)) {
    fields["status"] = String(input.status);
  }

  const code = sanitizeTokenValue(input.code, 64);
  if (code) fields["code"] = code;

  const outcome = sanitizeTokenValue(input.outcome, 32);
  if (outcome) fields["outcome"] = outcome;

  const requestId = sanitizeTokenValue(input.requestId, 128);
  fields["request_id"] = requestId ?? "none";

  const resourceType = sanitizeTokenValue(input.resourceType, 48);
  if (resourceType) fields["resource_type"] = resourceType;

  const resourceId = sanitizeTokenValue(input.resourceId, 128);
  if (resourceId) fields["resource_id"] = resourceId;

  const observedAt = sanitizeTokenValue(input.observedAtIso, 40);
  if (observedAt) fields["observed_at"] = observedAt;

  const guidance = sanitizeTokenValue(input.recoveryGuidance, 200);
  if (guidance) fields["guidance"] = guidance;

  const orderedKeys = [
    "service",
    "operation",
    "status",
    "code",
    "outcome",
    "request_id",
    "resource_type",
    "resource_id",
    "observed_at",
    "guidance",
  ] as const;

  const parts: string[] = [];
  for (const key of orderedKeys) {
    const val = fields[key];
    if (val !== undefined) {
      parts.push(val.includes(" ") ? `${key}="${val}"` : `${key}=${val}`);
    }
  }

  return {
    fields: Object.freeze(fields),
    text: parts.join(" "),
  };
}

/** Build a sanitized diagnostic summary directly from a normalized `ApiFailure`. */
export function buildDiagnosticFromApiFailure(
  failure: ApiFailure,
  extra?: {
    readonly operation?: string | undefined;
    readonly resourceType?: string | undefined;
    readonly resourceId?: string | undefined;
    readonly observedAtIso?: string | undefined;
    readonly recoveryGuidance?: string | undefined;
  },
): SanitizedDiagnosticSummary {
  return buildSanitizedDiagnosticSummary({
    service: failure.service,
    operation: extra?.operation,
    status: failure.status,
    code: failure.code,
    outcome: failure.outcome,
    requestId: failure.requestId,
    resourceType: extra?.resourceType,
    resourceId: extra?.resourceId,
    observedAtIso: extra?.observedAtIso,
    recoveryGuidance: extra?.recoveryGuidance,
  });
}
