/** Thin Native Fetch JSON transport with bounded deadlines and safe error preservation. */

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
  readonly rawTextPreview: string | null;
}

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly status: number | null;
  readonly requestId: string | null;
  readonly contentType: string | null;
  readonly errorCode: string | null;
  readonly rawTextPreview: string | null;

  constructor(details: TransportErrorDetails) {
    super(details.message);
    this.name = "TransportError";
    this.kind = details.kind;
    this.status = details.status;
    this.requestId = details.requestId;
    this.contentType = details.contentType;
    this.errorCode = details.errorCode;
    this.rawTextPreview = details.rawTextPreview;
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
const MAX_PREVIEW_CHARS = 200;

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function sanitizePreview(text: string): string | null {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return null;
  }
  return collapsed.slice(0, MAX_PREVIEW_CHARS);
}

function extractSafeErrorFields(body: unknown): { code: string | null; message: string | null } {
  if (typeof body !== "object" || body === null) {
    return { code: null, message: null };
  }
  const record = body as Record<string, unknown>;
  if (typeof record["code"] === "string" || typeof record["message"] === "string") {
    return {
      code: typeof record["code"] === "string" ? record["code"] : null,
      message: typeof record["message"] === "string" ? record["message"] : null,
    };
  }
  const nested = record["error"];
  if (typeof nested === "object" && nested !== null) {
    const errObj = nested as Record<string, unknown>;
    return {
      code: typeof errObj["code"] === "string" ? errObj["code"] : null,
      message: typeof errObj["message"] === "string" ? errObj["message"] : null,
    };
  }
  if (typeof record["detail"] === "string") {
    return { code: null, message: record["detail"] };
  }
  return { code: null, message: null };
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
      rawTextPreview: null,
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
        rawTextPreview: null,
      });
    }
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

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

  let response: Response;
  try {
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
    response = await fetchImpl(url, init);
  } catch (error) {
    if (timedOut) {
      throw new TransportError({
        kind: "timeout",
        message: `Request timed out after ${timeoutMs}ms`,
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
        rawTextPreview: null,
      });
    }
    if (callerAborted || (error instanceof Error && error.name === "AbortError")) {
      throw new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: null,
        rawTextPreview: null,
      });
    }
    const detail = error instanceof Error ? error.message : "Network request failed";
    const looksLikeRedirect = /redirect/i.test(detail);
    throw new TransportError({
      kind: looksLikeRedirect ? "redirect" : "network",
      message: looksLikeRedirect ? "Unexpected HTTP redirect rejected" : detail,
      status: null,
      requestId: null,
      contentType: null,
      errorCode: null,
      rawTextPreview: null,
    });
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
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
      rawTextPreview: null,
    });
  }

  if (!response.ok) {
    let errorCode: string | null = null;
    let errorMessage = `HTTP ${response.status}`;
    let rawTextPreview: string | null = null;

    try {
      const text = await response.text();
      if (isJsonContentType(contentType)) {
        const parsed: unknown = JSON.parse(text);
        const extracted = extractSafeErrorFields(parsed);
        errorCode = extracted.code;
        if (extracted.message) {
          errorMessage = extracted.message;
        }
      } else {
        rawTextPreview = sanitizePreview(text);
      }
    } catch {
      // Preserve HTTP status and request ID even if error body cannot be read or parsed.
    }

    throw new TransportError({
      kind: "http_error",
      message: errorMessage,
      status: response.status,
      requestId,
      contentType,
      errorCode,
      rawTextPreview,
    });
  }

  if (!isJsonContentType(contentType)) {
    let preview: string | null = null;
    try {
      preview = sanitizePreview(await response.text());
    } catch {
      // Ignore secondary body read error.
    }
    throw new TransportError({
      kind: "invalid_content_type",
      message: `Expected JSON response, received '${contentType ?? "unknown"}'`,
      status: response.status,
      requestId,
      contentType,
      errorCode: null,
      rawTextPreview: preview,
    });
  }

  let data: T;
  try {
    data = (await response.json()) as T;
  } catch {
    throw new TransportError({
      kind: "invalid_json",
      message: "Response declared JSON content type but could not be parsed",
      status: response.status,
      requestId,
      contentType,
      errorCode: null,
      rawTextPreview: null,
    });
  }

  return {
    data,
    status: response.status,
    requestId,
    contentType: contentType ?? "application/json",
  };
}
