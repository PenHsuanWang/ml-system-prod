/**
 * Same-origin JWT Bearer client. Tokens live only in volatile memory.
 *
 * Compatibility facade reconciled with the shared SessionManager (FE02-T01):
 * - When constructed with `{ sessionManager }`, delegates login, me, logout,
 *   session state, and authorizedFetch directly to that single shared authority.
 * - Standalone legacy consumers (`new AuthClient("/api/v1", onUnauthorized)`)
 *   retain existing constructor, methods, types, and streaming authorizedFetch
 *   with hardened path validation.
 */

import { extractSafeErrorMetadata, TransportError } from "./src/api/transport/httpClient";
import type { SessionManager } from "./src/shared/auth/sessionManager";
import {
  controlledStatusMessage,
  normalizeApiFailure,
  resolveAuthoritativeRequestIdFromParts,
} from "./src/shared/errors/apiFailure";

export interface Principal {
  user_id: string;
  tenant_id: string;
  username: string;
  permissions: string[];
}

export interface ManagedUser extends Principal {
  active: boolean;
  created_at: string;
}

export interface LoginInput {
  tenant_id: string;
  username: string;
  password: string;
}

export interface RegisterInput {
  username: string;
  password: string;
  permissions?: string[];
}

export interface UserUpdate {
  active?: boolean;
  permissions?: string[];
}

interface TokenResponse {
  access_token: string;
  token_type: "bearer";
  expires_in: number;
}

export interface AuthClientOptions {
  /** Shared application SessionManager so there is strictly one volatile token store. */
  readonly sessionManager?: SessionManager;
  readonly fetchImpl?: typeof fetch;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string | null,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const ENCODED_SEPARATOR = /%(?:2f|5c)/i;

function assertSafeRelativePath(path: string, label: string): void {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("#")
  ) {
    throw new Error(`${label} must be a safe same-origin path`);
  }
  const queryIndex = path.indexOf("?");
  const rawPath = queryIndex === -1 ? path : path.slice(0, queryIndex);
  if (ENCODED_SEPARATOR.test(rawPath)) {
    throw new Error(`${label} must not contain encoded path separators`);
  }
  if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new Error(`${label} must not contain path traversal segments`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new Error(`${label} contains malformed percent-encoding`);
  }
  if (
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`${label} must not contain encoded path traversal segments`);
  }
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (error instanceof TransportError) {
    const failure = normalizeApiFailure(error, { service: "management", operationKind: "mutation" });
    return new ApiError(
      failure.status ?? 0,
      failure.code ?? failure.causeKind,
      failure.message,
      failure.requestId,
    );
  }
  return new ApiError(0, "network_error", "Request failed", null);
}

export class AuthClient {
  private accessToken: string | null = null;
  private expiresAt = 0;
  private readonly apiBase: string;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly sessionManager: SessionManager | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly unsubscribeSession: (() => void) | undefined;

  constructor(
    apiBase = "/api/v1",
    onUnauthorized?: () => void,
    options: AuthClientOptions = {},
  ) {
    if (!apiBase.startsWith("/") || apiBase.startsWith("//") || apiBase.includes("?")) {
      throw new Error("apiBase must be a same-origin absolute path");
    }
    assertSafeRelativePath(apiBase, "apiBase");
    this.apiBase = apiBase.replace(/\/$/, "");
    this.onUnauthorized = onUnauthorized;
    this.sessionManager = options.sessionManager;
    this.fetchImpl = options.fetchImpl;

    if (this.sessionManager && onUnauthorized) {
      this.unsubscribeSession = this.sessionManager.onSessionEnd((_epoch, reason) => {
        if (reason === "unauthorized_401") {
          onUnauthorized();
        }
      });
    }
  }

  /** A UI hint only; the server checks sessions and permissions on every request. */
  get hasSession(): boolean {
    if (this.sessionManager) {
      return this.sessionManager.hasActiveSession();
    }
    return this.accessToken !== null && Date.now() < this.expiresAt;
  }

  async login(input: LoginInput): Promise<Principal> {
    if (this.sessionManager) {
      try {
        return await this.sessionManager.login(input);
      } catch (error) {
        throw toApiError(error);
      }
    }
    const token = await this.json<TokenResponse>(
      "/identity/login",
      { method: "POST", body: JSON.stringify(input) },
      false,
    );
    if (
      token.token_type !== "bearer" ||
      typeof token.access_token !== "string" ||
      !token.access_token ||
      !Number.isFinite(token.expires_in) ||
      token.expires_in <= 0
    ) {
      throw new Error("Invalid token response");
    }
    this.accessToken = token.access_token;
    this.expiresAt = Date.now() + token.expires_in * 1000;
    return this.me();
  }

  async me(): Promise<Principal> {
    if (this.sessionManager) {
      try {
        return await this.sessionManager.refreshPrincipal();
      } catch (error) {
        throw toApiError(error);
      }
    }
    return this.json<Principal>("/identity/me");
  }

  register(input: RegisterInput): Promise<ManagedUser> {
    return this.json<ManagedUser>("/identity/register", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listUsers(limit = 100): Promise<ManagedUser[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("limit must be an integer between 1 and 100");
    }
    return this.json<ManagedUser[]>(`/identity/users?limit=${limit}`);
  }

  updateUser(userId: string, update: UserUpdate): Promise<ManagedUser> {
    return this.json<ManagedUser>(`/identity/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(update),
    });
  }

  async logout(): Promise<void> {
    if (this.sessionManager) {
      await this.sessionManager.logout();
      return;
    }
    const token = this.accessToken;
    try {
      if (token !== null) {
        await this.authorizedFetch("/identity/logout", { method: "POST" });
      }
    } finally {
      if (this.accessToken === token) this.clearSession();
    }
  }

  /** For same-origin application APIs, including streaming export responses. */
  authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    return this.send(path, init, true);
  }

  dispose(): void {
    this.unsubscribeSession?.();
  }

  private clearSession(): void {
    this.accessToken = null;
    this.expiresAt = 0;
  }

  private async json<T>(
    path: string,
    init: RequestInit = {},
    authenticated = true,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    const response = await this.send(path, { ...init, headers }, authenticated);
    return (await response.json()) as T;
  }

  private async send(
    path: string,
    init: RequestInit,
    authenticated: boolean,
  ): Promise<Response> {
    assertSafeRelativePath(path, "API path");
    const fullPath = `${this.apiBase}${path}`;

    if (this.sessionManager && authenticated) {
      let response: Response;
      try {
        response = await this.sessionManager.authorizedRawFetch("management", fullPath, init);
      } catch (error) {
        throw toApiError(error);
      }
      if (response.ok) return response;
      throw await this.readApiError(response);
    }

    const origin = globalThis.location?.origin ?? "http://localhost";
    const url = new URL(fullPath, origin);
    if (url.origin !== origin) {
      throw new Error("Cross-origin API requests are not allowed");
    }
    const token = authenticated ? this.accessToken : null;
    if (authenticated && token === null) {
      throw new ApiError(401, "not_authenticated", "Login required", null);
    }
    const headers = new Headers(init.headers);
    if (token !== null) headers.set("Authorization", `Bearer ${token}`);
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;
    const response = await fetchImpl(url, {
      ...init,
      headers,
      credentials: "omit",
      redirect: "error",
    });
    if (response.ok) return response;
    if (response.status === 401 && token !== null && this.accessToken === token) {
      this.clearSession();
      this.onUnauthorized?.();
    }
    throw await this.readApiError(response);
  }

  private async readApiError(response: Response): Promise<ApiError> {
    let parsedBody: unknown = null;
    try {
      parsedBody = await response.json();
    } catch {
      // Intermediaries can return non-JSON or malformed errors.
    }
    const metadata = extractSafeErrorMetadata(parsedBody, response.status);
    const requestId = resolveAuthoritativeRequestIdFromParts(
      response.status,
      response.headers.get("X-Request-ID"),
      metadata.bodyRequestId,
    );
    return new ApiError(
      response.status,
      metadata.errorCode ?? "http_error",
      controlledStatusMessage(response.status, metadata.errorCode, metadata.isCursorError),
      requestId,
    );
  }
}
