/** Thin Native Fetch JSON & 204 transport with full-lifecycle deadlines and early status hooks. */

export type TransportErrorKind =
  | "aborted"
  | "timeout"
  | "redirect"
  | "network"
  | "http_error"
  | "invalid_content_type"
  | "invalid_json"
  | "role_mismatch"
  | "invalid_response";

export interface TransportErrorDetails {
  readonly kind: TransportErrorKind;
  readonly message: string;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly bodyRequestId?: string | null;
  readonly contentType: string | null;
  readonly errorCode: string | null;
  readonly retryable?: boolean | null;
  readonly retryAfterSeconds?: number | null;
  readonly isCursorError?: boolean;
}

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly bodyRequestId: string | null;
  readonly contentType: string | null;
  readonly errorCode: string | null;
  readonly retryable: boolean | null;
  readonly retryAfterSeconds: number | null;
  readonly isCursorError: boolean;

  constructor(details: TransportErrorDetails) {
    super(details.message);
    this.name = "TransportError";
    this.kind = details.kind;
    this.status = details.status;
    this.requestId = details.requestId;
    this.bodyRequestId = details.bodyRequestId ?? null;
    this.contentType = details.contentType;
    this.errorCode = details.errorCode;
    this.retryable = details.retryable ?? null;
    this.retryAfterSeconds = details.retryAfterSeconds ?? null;
    this.isCursorError = details.isCursorError ?? false;
  }
}

export interface JsonResponse<T> {
  readonly data: T;
  readonly status: number;
  readonly requestId: string | null;
  readonly contentType: string;
}

export interface NoContentResponse {
  readonly status: number;
  readonly requestId: string | null;
}

/** Minimal composition hook for the shared Session Manager. */
export type AuthHeaderProvider = () => Record<string, string> | undefined;

/** Early status observer fired as soon as HTTP headers arrive, before body consumption. */
export type StatusObserver = (status: number, headers: Headers) => void;

export interface FetchJsonOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number;
  /** Public discovery calls keep authenticated=false so credentials are never attached. */
  readonly authenticated?: boolean;
  readonly getAuthHeaders?: AuthHeaderProvider | undefined;
  readonly onStatusObserved?: StatusObserver | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const deltaSeconds = Math.ceil((parsedDate - Date.now()) / 1000);
    return deltaSeconds > 0 ? deltaSeconds : 0;
  }
  return null;
}

export interface ParsedErrorMetadata {
  readonly errorCode: string | null;
  readonly bodyRequestId: string | null;
  readonly retryable: boolean | null;
  readonly isCursorError: boolean;
}

export function extractSafeErrorMetadata(body: unknown, status: number): ParsedErrorMetadata {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { errorCode: null, bodyRequestId: null, retryable: null, isCursorError: false };
  }
  const record = body as Record<string, unknown>;

  let errorCode: string | null = null;
  const directCode = record["code"];
  if (typeof directCode === "string" && SAFE_ERROR_CODE.test(directCode)) {
    errorCode = directCode;
  } else {
    const nested = record["error"];
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      const nestedCode = (nested as Record<string, unknown>)["code"];
      if (typeof nestedCode === "string" && SAFE_ERROR_CODE.test(nestedCode)) {
        errorCode = nestedCode;
      }
    }
  }

  let bodyRequestId: string | null = null;
  const rawReqId = record["request_id"];
  if (typeof rawReqId === "string" && SAFE_REQUEST_ID.test(rawReqId)) {
    bodyRequestId = rawReqId;
  }

  const retryable = typeof record["retryable"] === "boolean" ? record["retryable"] : null;

  // Detect Prediction Gateway invalid/expired cursor without exposing arbitrary backend messages.
  const rawMessage = record["message"];
  const isCursorError =
    status === 422 &&
    errorCode === "SCHEMA_MISMATCH" &&
    typeof rawMessage === "string" &&
    /\bcursor\b/i.test(rawMessage);

  return { errorCode, bodyRequestId, retryable, isCursorError };
}

/** Race an async operation (fetch or body consumption) against the shared AbortSignal. */
function raceWithSignal<R>(promise: Promise<R>, signal: AbortSignal): Promise<R> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    const err = new Error("Aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<R>((resolve, reject) => {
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

async function executeFetchWithLifecycle<R>(
  url: string,
  options: FetchJsonOptions,
  handleSuccess: (
    response: Response,
    signal: AbortSignal,
    classifyAbort: () => TransportError,
  ) => Promise<R>,
): Promise<R> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TransportError({
      kind: "invalid_response",
      message: "timeoutMs must be a positive finite number",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: null,
    });
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      throw new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
      });
    }
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const classifyAbort = (): TransportError =>
    new TransportError({
      kind: timedOut ? "timeout" : "aborted",
      message: timedOut
        ? `Request timed out after ${timeoutMs}ms`
        : "Request cancelled by caller",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: null,
    });

  try {
    const headers = new Headers(options.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }
    if (options.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    if (options.authenticated === true && options.getAuthHeaders) {
      const authHeaders = options.getAuthHeaders();
      if (authHeaders) {
        for (const [key, value] of Object.entries(authHeaders)) {
          headers.set(key, value);
        }
      }
    }

    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      init.body = options.body;
    }

    let response: Response;
    try {
      response = await raceWithSignal(fetchImpl(url, init), controller.signal);
    } catch (error) {
      if (timedOut || callerAborted || (error instanceof Error && error.name === "AbortError")) {
        throw classifyAbort();
      }
      const detail = error instanceof Error ? error.message : "";
      const looksLikeRedirect = /redirect/i.test(detail);
      throw new TransportError({
        kind: looksLikeRedirect ? "redirect" : "network",
        message: looksLikeRedirect
          ? "Unexpected HTTP redirect rejected"
          : "Network request failed",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
      });
    }

    const requestId = response.headers.get("X-Request-ID");
    const contentType = response.headers.get("Content-Type");
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("Retry-After"));
    const wasCallerAbortedBeforeObserve = callerAborted;

    // Observe HTTP status immediately before error-body consumption so 401 invalidation
    // is never lost when an error body stalls, is malformed, or is cancelled.
    options.onStatusObserved?.(response.status, response.headers);

    const abortedByStatusObserver = !wasCallerAbortedBeforeObserve && callerAborted;

    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new TransportError({
        kind: "redirect",
        message: `Unexpected HTTP redirect (${response.status}) rejected`,
        status: response.status,
        requestId,
        contentType,
        errorCode: null,
      });
    }

    if (!response.ok) {
      let metadata: ParsedErrorMetadata = {
        errorCode: null,
        bodyRequestId: null,
        retryable: null,
        isCursorError: false,
      };
      // If early 401 observation triggered session invalidation, do not wait on a potentially
      // stalled body and do not overwrite the observed HTTP 401 / X-Request-ID with an abort error.
      if (response.status === 401 && abortedByStatusObserver) {
        void response.body?.cancel().catch(() => undefined);
      } else if (isJsonContentType(contentType)) {
        let text: string;
        try {
          text = await raceWithSignal(response.text(), controller.signal);
        } catch (error) {
          if (
            timedOut ||
            callerAborted ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            if (response.status === 401 && options.signal?.reason === "unauthorized_401") {
              void response.body?.cancel().catch(() => undefined);
              text = "";
            } else {
              throw classifyAbort();
            }
          } else {
            text = "";
          }
        }
        if (text) {
          try {
            metadata = extractSafeErrorMetadata(JSON.parse(text), response.status);
          } catch {
            // Invalid JSON error payload; preserve HTTP status and header request ID safely.
          }
        }
      }

      const safeMessage = isJsonContentType(contentType)
        ? metadata.errorCode
          ? `Request failed with HTTP ${response.status} (${metadata.errorCode})`
          : `Request failed with HTTP ${response.status}`
        : `Unexpected non-JSON error response (HTTP ${response.status})`;

      throw new TransportError({
        kind: "http_error",
        message: safeMessage,
        status: response.status,
        requestId,
        bodyRequestId: metadata.bodyRequestId,
        contentType,
        errorCode: metadata.errorCode,
        retryable: metadata.retryable,
        retryAfterSeconds,
        isCursorError: metadata.isCursorError,
      });
    }

    return await handleSuccess(response, controller.signal, classifyAbort);
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

export async function fetchJson<T>(
  url: string,
  options: FetchJsonOptions = {},
): Promise<JsonResponse<T>> {
  return executeFetchWithLifecycle(url, options, async (response, signal, classifyAbort) => {
    const requestId = response.headers.get("X-Request-ID");
    const contentType = response.headers.get("Content-Type");

    if (!isJsonContentType(contentType)) {
      const mediaType = (contentType?.split(";", 1)[0] ?? "unknown").trim() || "unknown";
      throw new TransportError({
        kind: "invalid_content_type",
        message: `Expected JSON response, received '${mediaType}'`,
        status: response.status,
        requestId,
        contentType,
        errorCode: null,
      });
    }

    let rawJsonText: string;
    try {
      rawJsonText = await raceWithSignal(response.text(), signal);
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw classifyAbort();
      }
      throw new TransportError({
        kind: "network",
        message: "Failed while reading JSON response body",
        status: response.status,
        requestId,
        contentType,
        errorCode: null,
      });
    }

    let data: T;
    try {
      data = JSON.parse(rawJsonText) as T;
    } catch {
      throw new TransportError({
        kind: "invalid_json",
        message: "Response declared JSON content type but could not be parsed",
        status: response.status,
        requestId,
        contentType,
        errorCode: null,
      });
    }

    return {
      data,
      status: response.status,
      requestId,
      contentType: contentType ?? "application/json",
    };
  });
}

/**
 * Execute an HTTP operation expecting an empty success response (for example 204 No Content
 * on POST /api/v1/identity/logout) without invoking a JSON parser.
 */
export async function fetchNoContent(
  url: string,
  options: FetchJsonOptions = {},
): Promise<NoContentResponse> {
  return executeFetchWithLifecycle(url, options, async (response) => {
    if (response.status !== 204 && response.status !== 200) {
      throw new TransportError({
        kind: "invalid_response",
        message: `Expected HTTP 204 No Content, received HTTP ${response.status}`,
        status: response.status,
        requestId: response.headers.get("X-Request-ID"),
        contentType: response.headers.get("Content-Type"),
        errorCode: null,
      });
    }
    return {
      status: response.status,
      requestId: response.headers.get("X-Request-ID"),
    };
  });
}
