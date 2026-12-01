/** Thin Native Fetch JSON transport with full-lifecycle deadlines and safe error metadata. */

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
  readonly contentType: string | null;
  readonly errorCode: string | null;
}

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly contentType: string | null;
  readonly errorCode: string | null;

  constructor(details: TransportErrorDetails) {
    super(details.message);
    this.name = "TransportError";
    this.kind = details.kind;
    this.status = details.status;
    this.requestId = details.requestId;
    this.contentType = details.contentType;
    this.errorCode = details.errorCode;
  }
}

export interface JsonResponse<T> {
  readonly data: T;
  readonly status: number;
  readonly requestId: string | null;
  readonly contentType: string;
}

/** Minimal composition hook for the future FE-PR02 shared Session Manager. */
export type AuthHeaderProvider = () => Record<string, string> | undefined;

export interface FetchJsonOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number;
  /** Public discovery calls keep authenticated=false so credentials are never attached. */
  readonly authenticated?: boolean;
  readonly getAuthHeaders?: AuthHeaderProvider | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function extractSafeErrorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const record = body as Record<string, unknown>;
  const direct = record["code"];
  if (typeof direct === "string" && SAFE_ERROR_CODE.test(direct)) {
    return direct;
  }
  const nested = record["error"];
  if (typeof nested === "object" && nested !== null) {
    const nestedCode = (nested as Record<string, unknown>)["code"];
    if (typeof nestedCode === "string" && SAFE_ERROR_CODE.test(nestedCode)) {
      return nestedCode;
    }
  }
  return null;
}

/** Race an async operation (fetch or body consumption) against the shared AbortSignal. */
function raceWithSignal<R>(promise: Promise<R>, signal: AbortSignal): Promise<R> {
  if (signal.aborted) {
    // Suppress unhandled rejection from the abandoned operation.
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

export async function fetchJson<T>(
  url: string,
  options: FetchJsonOptions = {},
): Promise<JsonResponse<T>> {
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
      let errorCode: string | null = null;
      if (isJsonContentType(contentType)) {
        let text: string;
        try {
          text = await raceWithSignal(response.text(), controller.signal);
        } catch (error) {
          if (
            timedOut ||
            callerAborted ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            throw classifyAbort();
          }
          text = "";
        }
        if (text) {
          try {
            errorCode = extractSafeErrorCode(JSON.parse(text));
          } catch {
            // Invalid JSON error payload; preserve HTTP status and request ID safely.
          }
        }
      }

      const safeMessage = isJsonContentType(contentType)
        ? errorCode
          ? `Request failed with HTTP ${response.status} (${errorCode})`
          : `Request failed with HTTP ${response.status}`
        : `Unexpected non-JSON error response (HTTP ${response.status})`;

      throw new TransportError({
        kind: "http_error",
        message: safeMessage,
        status: response.status,
        requestId,
        contentType,
        errorCode,
      });
    }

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
      rawJsonText = await raceWithSignal(response.text(), controller.signal);
    } catch (error) {
      if (timedOut || callerAborted || (error instanceof Error && error.name === "AbortError")) {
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
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}
