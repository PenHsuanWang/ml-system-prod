/**
 * Shared frontend error normalization extending TransportError (FE02-T09).
 *
 * Preserves safe diagnostics, authoritative correlation-ID precedence, and
 * operation-aware outcome classification (read vs. mutation).
 */

import type { ServiceKey } from "../../api/config";
import { TransportError } from "../../api/transport/httpClient";
import { UrlResolutionError } from "../../api/transport/urlResolver";

export type FailureOutcome = "rejected" | "unknown" | "unavailable";
export type OperationKind = "read" | "mutation";

export interface ApiFailure {
  readonly service: ServiceKey;
  readonly status: number | null;
  readonly code: string | null;
  readonly message: string;
  readonly requestId: string | null;
  readonly retryable: boolean | null;
  readonly retryAfterSeconds: number | null;
  readonly outcome: FailureOutcome;
  readonly isCursorError: boolean;
  readonly causeKind: string;
}

export interface FailureContext {
  readonly service: ServiceKey;
  readonly operationKind: OperationKind;
}

export function resolveAuthoritativeRequestIdFromParts(
  status: number | null,
  headerRequestId: string | null,
  bodyRequestId: string | null,
): string | null {
  // Precedence: 1. X-Request-ID header; 2. valid body request_id (except 422 where header
  // is authoritative and 413 where body omits request_id); 3. null (never fabricated).
  if (headerRequestId && headerRequestId.trim().length > 0) {
    return headerRequestId.trim();
  }
  if (status === 422 || status === 413) {
    return null;
  }
  return bodyRequestId;
}

function resolveAuthoritativeRequestId(error: TransportError): string | null {
  return resolveAuthoritativeRequestIdFromParts(error.status, error.requestId, error.bodyRequestId);
}

export function controlledStatusMessage(
  status: number,
  code: string | null,
  isCursorError: boolean,
): string {
  if (isCursorError) {
    return "Pagination cursor is invalid or expired; restart from the first page.";
  }
  switch (status) {
    case 400:
      return code ? `Request rejected (${code}).` : "Request was rejected; check input values.";
    case 401:
      return "Authentication required or session expired; sign in again.";
    case 403:
      return "Permission denied for this operation.";
    case 404:
      return "Requested resource or endpoint was not found.";
    case 409:
      return code
        ? `Operation conflicted with current state (${code}).`
        : "Operation conflicted with current resource state.";
    case 413:
      return "Request payload exceeds the allowed size limit for this service.";
    case 422:
      return "Request parameters or payload failed validation.";
    case 429:
      return "Service capacity or rate limit reached; try again later.";
    case 503:
      return "Service or backing dependency is temporarily unavailable.";
    case 504:
      return "Upstream service timed out before completing the request.";
    default:
      return status >= 500
        ? `Service error (HTTP ${status}).`
        : `Request failed (HTTP ${status}).`;
  }
}

function classifyHttpOutcome(status: number, operationKind: OperationKind): FailureOutcome {
  if (status === 503 || status === 504 || status === 502) {
    return operationKind === "mutation" ? "unknown" : "unavailable";
  }
  if (status === 429) {
    return "unavailable";
  }
  if (status >= 500) {
    return operationKind === "mutation" ? "unknown" : "unavailable";
  }
  return "rejected";
}

/**
 * Normalize any frontend transport, URL security, or unexpected error into a safe ApiFailure.
 * Never surfaces raw intermediary HTML/text bodies or fabricates correlation IDs.
 */
export function normalizeApiFailure(error: unknown, context: FailureContext): ApiFailure {
  if (error instanceof UrlResolutionError) {
    return {
      service: context.service,
      status: null,
      code: error.code,
      message: "Blocked untrusted or invalid service URL.",
      requestId: null,
      retryable: false,
      retryAfterSeconds: null,
      outcome: "rejected",
      isCursorError: false,
      causeKind: "url_security",
    };
  }

  if (error instanceof TransportError) {
    const requestId = resolveAuthoritativeRequestId(error);

    if (error.kind === "http_error" && error.status !== null) {
      return {
        service: context.service,
        status: error.status,
        code: error.errorCode,
        message: controlledStatusMessage(error.status, error.errorCode, error.isCursorError),
        requestId,
        retryable: error.retryable,
        retryAfterSeconds: error.retryAfterSeconds,
        outcome: classifyHttpOutcome(error.status, context.operationKind),
        isCursorError: error.isCursorError,
        causeKind: error.kind,
      };
    }

    if (error.kind === "aborted") {
      return {
        service: context.service,
        status: null,
        code: error.errorCode ?? "REQUEST_ABORTED",
        message:
          context.operationKind === "mutation"
            ? "Request cancelled; server-side mutation outcome is unknown."
            : "Request was cancelled.",
        requestId,
        retryable: false,
        retryAfterSeconds: null,
        outcome: context.operationKind === "mutation" ? "unknown" : "rejected",
        isCursorError: false,
        causeKind: error.kind,
      };
    }

    if (error.kind === "timeout") {
      return {
        service: context.service,
        status: null,
        code: "REQUEST_TIMEOUT",
        message:
          context.operationKind === "mutation"
            ? "Request timed out; server-side mutation outcome is unknown."
            : "Request timed out before receiving a complete response.",
        requestId,
        retryable: context.operationKind === "read",
        retryAfterSeconds: null,
        outcome: context.operationKind === "mutation" ? "unknown" : "unavailable",
        isCursorError: false,
        causeKind: error.kind,
      };
    }

    if (error.kind === "network") {
      return {
        service: context.service,
        status: null,
        code: "NETWORK_ERROR",
        message:
          context.operationKind === "mutation"
            ? "Network error occurred; server-side mutation outcome is unknown."
            : "Network error communicating with service.",
        requestId,
        retryable: context.operationKind === "read",
        retryAfterSeconds: null,
        outcome: context.operationKind === "mutation" ? "unknown" : "unavailable",
        isCursorError: false,
        causeKind: error.kind,
      };
    }

    if (error.kind === "redirect") {
      return {
        service: context.service,
        status: error.status,
        code: "UNEXPECTED_REDIRECT",
        message: "Unexpected HTTP redirect was rejected.",
        requestId,
        retryable: false,
        retryAfterSeconds: null,
        outcome: "rejected",
        isCursorError: false,
        causeKind: error.kind,
      };
    }

    if (error.kind === "role_mismatch") {
      return {
        service: context.service,
        status: error.status,
        code: "ROLE_MISMATCH",
        message: "Service responded with an unexpected application role.",
        requestId,
        retryable: false,
        retryAfterSeconds: null,
        outcome: "rejected",
        isCursorError: false,
        causeKind: error.kind,
      };
    }

    return {
      service: context.service,
      status: error.status,
      code: error.errorCode ?? "INVALID_RESPONSE",
      message: "Service returned an unexpected or non-JSON response.",
      requestId,
      retryable: false,
      retryAfterSeconds: null,
      outcome: context.operationKind === "mutation" ? "unknown" : "rejected",
      isCursorError: false,
      causeKind: error.kind,
    };
  }

  return {
    service: context.service,
    status: null,
    code: "UNEXPECTED_ERROR",
    message:
      context.operationKind === "mutation"
        ? "Unexpected client error; mutation outcome is unknown."
        : "Unexpected client error occurred.",
    requestId: null,
    retryable: false,
    retryAfterSeconds: null,
    outcome: context.operationKind === "mutation" ? "unknown" : "rejected",
    isCursorError: false,
    causeKind: "unknown",
  };
}
