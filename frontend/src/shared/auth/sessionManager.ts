/**
 * Single volatile in-memory authentication session authority for the frontend application.
 *
 * Security invariants:
 * - Access tokens live strictly in private volatile memory (never persisted or exposed to React state).
 * - Monotonically advancing session epochs guarantee single-flight 401 invalidation and race safety.
 * - Authorization headers are attached only after service-aware URL validation succeeds.
 */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  validatePublicServicesConfig,
  type PublicServicesConfig,
  type ServiceKey,
} from "../../api/config";
import type { components as ManagementComponents } from "../../api/generated/management";
import type { components as PredictionComponents } from "../../api/generated/prediction";
import {
  fetchJson,
  fetchNoContent,
  TransportError,
  type StatusObserver,
} from "../../api/transport/httpClient";
import {
  resolveAdvertisedUrl,
  resolveTrustedIdentityActionUrl,
  UrlResolutionError,
} from "../../api/transport/urlResolver";
import { combineAbortSignals, composeStreamAbortSignal } from "./cancellation";

export type SessionStatus = "anonymous" | "authenticating" | "authenticated" | "signing-out";

export type SessionPrincipal = ManagementComponents["schemas"]["PrincipalResponse"];
export type SessionLoginInput = ManagementComponents["schemas"]["LoginRequest"];
export type SessionTokenResponse = ManagementComponents["schemas"]["TokenResponse"];
export type ManagementPlatformInfo = ManagementComponents["schemas"]["PlatformInfo"];
export type PredictionPlatformInfo = PredictionComponents["schemas"]["PlatformInfo"];

export interface ValidatedIdentityLinks {
  readonly loginUrl: string;
  readonly meUrl: string;
  readonly logoutUrl: string;
}

export type SessionEndReason =
  | "logout"
  | "unauthorized_401"
  | "expired"
  | "account_switch"
  | "identity_mismatch"
  | "disposed";

export type LogoutOutcome = "revoked" | "already_invalid" | "local_only_unconfirmed";

export interface SessionSnapshot {
  readonly status: SessionStatus;
  readonly epoch: number;
  readonly principal: SessionPrincipal | null;
  readonly expiresAtMs: number | null;
  readonly identityLinks: ValidatedIdentityLinks | null;
  readonly identityDiscoveryError: string | null;
  readonly lastInvalidationReason: SessionEndReason | null;
  readonly lastLogoutOutcome: LogoutOutcome | null;
}

export interface AuthorizedRequestContext {
  readonly epoch: number;
  readonly signal: AbortSignal;
  readonly headers: Record<string, string>;
  readonly onStatusObserved: StatusObserver;
  readonly isStillCurrent: () => boolean;
}

export type SessionListener = (snapshot: SessionSnapshot) => void;
export type SessionEndHook = (endingEpoch: number, reason: SessionEndReason) => void;

export interface SessionManagerOptions {
  readonly config?: PublicServicesConfig;
  readonly origin?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** When true (default in the SPA runtime), login requires validated Management Identity discovery. */
  readonly requireDiscoveredIdentity?: boolean;
}

/**
 * Validate Identity discovery links advertised by Management (and optionally Prediction Gateway).
 * Fails closed if Management identity is absent, malformed, or disagrees with Gateway identity links.
 */
export function validateIdentityDiscovery(
  managementInfo: ManagementPlatformInfo,
  predictionInfo?: PredictionPlatformInfo | null,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): ValidatedIdentityLinks {
  const validated = validatePublicServicesConfig(config);
  if (managementInfo.service !== validated.management.expectedRole) {
    throw new UrlResolutionError(
      "IDENTITY_ROLE_MISMATCH",
      "Management platform info reported an unexpected service role",
    );
  }
  if (!managementInfo.identity) {
    throw new UrlResolutionError(
      "IDENTITY_UNAVAILABLE",
      "Management platform info does not advertise Identity endpoints",
    );
  }
  const mgmtLinks: ValidatedIdentityLinks = {
    loginUrl: resolveTrustedIdentityActionUrl(
      "login",
      managementInfo.identity.login_url,
      validated,
      origin,
    ),
    meUrl: resolveTrustedIdentityActionUrl("me", managementInfo.identity.me_url, validated, origin),
    logoutUrl: resolveTrustedIdentityActionUrl(
      "logout",
      managementInfo.identity.logout_url,
      validated,
      origin,
    ),
  };

  if (predictionInfo) {
    if (predictionInfo.service !== validated.prediction.expectedRole) {
      throw new UrlResolutionError(
        "IDENTITY_ROLE_MISMATCH",
        "Prediction Gateway platform info reported an unexpected service role",
      );
    }
    if (predictionInfo.identity) {
      const predLogin = resolveTrustedIdentityActionUrl(
        "login",
        predictionInfo.identity.login_url,
        validated,
        origin,
      );
      const predMe = resolveTrustedIdentityActionUrl(
        "me",
        predictionInfo.identity.me_url,
        validated,
        origin,
      );
      const predLogout = resolveTrustedIdentityActionUrl(
        "logout",
        predictionInfo.identity.logout_url,
        validated,
        origin,
      );
      if (
        predLogin !== mgmtLinks.loginUrl ||
        predMe !== mgmtLinks.meUrl ||
        predLogout !== mgmtLinks.logoutUrl
      ) {
        throw new UrlResolutionError(
          "IDENTITY_LINK_MISMATCH",
          "Management and Prediction Gateway advertise conflicting Identity URLs",
        );
      }
    }
  }

  return Object.freeze(mgmtLinks);
}

function defaultIdentityLinks(
  config: PublicServicesConfig,
  origin: string,
): ValidatedIdentityLinks {
  const base = `${config.management.prefix}/api/v1/identity`;
  return Object.freeze({
    loginUrl: resolveTrustedIdentityActionUrl("login", `${base}/login`, config, origin),
    meUrl: resolveTrustedIdentityActionUrl("me", `${base}/me`, config, origin),
    logoutUrl: resolveTrustedIdentityActionUrl("logout", `${base}/logout`, config, origin),
  });
}

function validatePrincipalPayload(
  principal: unknown,
  expectedTenantId?: string,
  expectedUserId?: string,
): SessionPrincipal {
  if (typeof principal !== "object" || principal === null || Array.isArray(principal)) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Identity principal response is invalid",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: "INVALID_PRINCIPAL",
    });
  }
  const p = principal as Record<string, unknown>;
  if (
    typeof p["user_id"] !== "string" ||
    !p["user_id"] ||
    typeof p["tenant_id"] !== "string" ||
    !p["tenant_id"] ||
    typeof p["username"] !== "string" ||
    !p["username"] ||
    !Array.isArray(p["permissions"]) ||
    !p["permissions"].every((item) => typeof item === "string")
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Identity principal response is missing required fields",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: "INVALID_PRINCIPAL",
    });
  }
  if (expectedTenantId !== undefined && p["tenant_id"] !== expectedTenantId) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Identity principal tenant does not match authenticated tenant",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: "TENANT_MISMATCH",
    });
  }
  if (expectedUserId !== undefined && p["user_id"] !== expectedUserId) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Identity principal user does not match authenticated user",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: "PRINCIPAL_IDENTITY_MISMATCH",
    });
  }
  return {
    user_id: p["user_id"],
    tenant_id: p["tenant_id"],
    username: p["username"],
    permissions: [...p["permissions"]],
  };
}

export class SessionManager {
  readonly #config: PublicServicesConfig;
  readonly #origin: string;
  readonly #fetchImpl: typeof fetch | undefined;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #requireDiscoveredIdentity: boolean;

  // Volatile in-memory secret; never included in snapshots, logs, or storage.
  #accessToken: string | null = null;
  #principal: SessionPrincipal | null = null;
  #expiresAtMs: number | null = null;
  #activeSessionLinks: ValidatedIdentityLinks | null = null;
  #status: SessionStatus = "anonymous";
  #epoch = 0;
  #loginAttemptSeq = 0;
  #activeLoginController: AbortController | null = null;
  #activeLoginRequiresDiscovery = false;
  #sessionController: AbortController | null = null;
  #expiryTimer: ReturnType<typeof setTimeout> | null = null;
  #identityLinks: ValidatedIdentityLinks | null = null;
  #identityDiscoveryError: string | null = null;
  #lastInvalidationReason: SessionEndReason | null = null;
  #lastLogoutOutcome: LogoutOutcome | null = null;
  #disposed = false;

  readonly #listeners = new Set<SessionListener>();
  readonly #sessionEndHooks = new Set<SessionEndHook>();
  #cachedSnapshot: SessionSnapshot;

  constructor(options: SessionManagerOptions = {}) {
    this.#config = validatePublicServicesConfig(options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG);
    this.#origin = options.origin ?? globalThis.location?.origin ?? "http://localhost";
    this.#fetchImpl = options.fetchImpl;
    this.#now = options.now ?? (() => Date.now());
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#requireDiscoveredIdentity = options.requireDiscoveredIdentity ?? false;
    this.#cachedSnapshot = this.#buildSnapshot();
  }

  get config(): PublicServicesConfig {
    return this.#config;
  }

  get origin(): string {
    return this.#origin;
  }

  getSnapshot(): SessionSnapshot {
    return this.#cachedSnapshot;
  }

  /** Local UI hint only; backend validation remains authoritative. */
  hasActiveSession(): boolean {
    if (this.#status !== "authenticated" || this.#accessToken === null || this.#expiresAtMs === null) {
      return false;
    }
    return this.#now() < this.#expiresAtMs;
  }

  subscribe(listener: SessionListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onSessionEnd(hook: SessionEndHook): () => void {
    this.#sessionEndHooks.add(hook);
    return () => {
      this.#sessionEndHooks.delete(hook);
    };
  }

  /** Configure validated Identity endpoints from public platform discovery. */
  applyIdentityDiscovery(
    managementInfo: ManagementPlatformInfo,
    predictionInfo?: PredictionPlatformInfo | null,
  ): ValidatedIdentityLinks {
    try {
      const links = validateIdentityDiscovery(
        managementInfo,
        predictionInfo,
        this.#config,
        this.#origin,
      );
      this.#identityLinks = links;
      this.#identityDiscoveryError = null;
      this.#emit();
      return links;
    } catch (error) {
      this.#identityLinks = null;
      this.#identityDiscoveryError =
        error instanceof Error ? error.message : "Identity discovery is unavailable";
      this.#abortPendingDiscoveryLogin();
      this.#emit();
      throw error;
    }
  }

  markIdentityUnavailable(reason: string): void {
    this.#identityLinks = null;
    this.#identityDiscoveryError = reason;
    this.#abortPendingDiscoveryLogin();
    this.#emit();
  }

  /** Reset pending discovery state before a fresh public discovery probe begins. */
  resetIdentityDiscovery(): void {
    this.#identityLinks = null;
    this.#identityDiscoveryError = null;
    this.#abortPendingDiscoveryLogin();
    this.#emit();
  }

  #abortPendingDiscoveryLogin(): void {
    if (this.#activeLoginController !== null && this.#activeLoginRequiresDiscovery) {
      this.#loginAttemptSeq += 1;
      const controller = this.#activeLoginController;
      this.#activeLoginController = null;
      this.#activeLoginRequiresDiscovery = false;
      if (this.#status === "authenticating") {
        this.#status = "anonymous";
      }
      controller.abort("identity_discovery_invalidated");
    }
  }

  #isDiscoveryStillValidForLogin(
    links: ValidatedIdentityLinks,
    requireDiscovery: boolean,
  ): boolean {
    if (this.#identityDiscoveryError !== null) {
      return false;
    }
    if (!requireDiscovery) {
      return true;
    }
    return (
      this.#identityLinks !== null &&
      this.#identityLinks.loginUrl === links.loginUrl &&
      this.#identityLinks.meUrl === links.meUrl &&
      this.#identityLinks.logoutUrl === links.logoutUrl
    );
  }

  /**
   * Perform credential login + principal establishment.
   * Never automatically retried; superseded login attempts cannot overwrite newer sessions.
   */
  async login(
    input: SessionLoginInput,
    options: { readonly signal?: AbortSignal; readonly requireDiscoveredIdentity?: boolean } = {},
  ): Promise<SessionPrincipal> {
    if (this.#disposed) {
      throw new TransportError({
        kind: "aborted",
        message: "SessionManager has been disposed",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: "SESSION_DISPOSED",
      });
    }

    const requireDiscovery = options.requireDiscoveredIdentity ?? this.#requireDiscoveredIdentity;
    // Never fall back to default Identity URLs when discovery failed/conflicted or is required.
    const links =
      this.#identityLinks ??
      (requireDiscovery || this.#identityDiscoveryError !== null
        ? null
        : defaultIdentityLinks(this.#config, this.#origin));
    if (!links) {
      throw new TransportError({
        kind: "invalid_response",
        message: this.#identityDiscoveryError ?? "Identity discovery is unavailable",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: "IDENTITY_UNAVAILABLE",
      });
    }

    const attemptId = ++this.#loginAttemptSeq;
    this.#activeLoginController?.abort();
    const attemptController = new AbortController();
    this.#activeLoginController = attemptController;
    this.#activeLoginRequiresDiscovery = requireDiscovery;

    const hadAuthenticatedSession = this.#status === "authenticated" && this.#accessToken !== null;
    if (!hadAuthenticatedSession) {
      this.#status = "authenticating";
      this.#lastInvalidationReason = null;
      this.#emit();
    }

    const combined = combineAbortSignals([attemptController.signal, options.signal]);
    let acquiredToken: string | null = null;

    try {
      const tokenRes = await fetchJson<SessionTokenResponse>(links.loginUrl, {
        method: "POST",
        body: JSON.stringify({
          tenant_id: input.tenant_id,
          username: input.username,
          password: input.password,
        }),
        signal: combined.signal,
        timeoutMs: this.#timeoutMs,
        authenticated: false,
        fetchImpl: this.#fetchImpl,
      });

      const tokenBody = tokenRes.data;
      if (
        typeof tokenBody !== "object" ||
        tokenBody === null ||
        tokenBody.token_type !== "bearer" ||
        typeof tokenBody.access_token !== "string" ||
        tokenBody.access_token.length === 0 ||
        typeof tokenBody.expires_in !== "number" ||
        !Number.isFinite(tokenBody.expires_in) ||
        tokenBody.expires_in <= 0
      ) {
        throw new TransportError({
          kind: "invalid_response",
          message: "Invalid token response from Identity API",
          status: tokenRes.status,
          requestId: tokenRes.requestId,
          contentType: tokenRes.contentType,
          errorCode: "INVALID_TOKEN_RESPONSE",
        });
      }

      acquiredToken = tokenBody.access_token;
      const expiresAtMs = this.#now() + tokenBody.expires_in * 1000;

      if (!this.#isDiscoveryStillValidForLogin(links, requireDiscovery)) {
        this.#bestEffortRevokeAbandonedToken(links.logoutUrl, acquiredToken);
        acquiredToken = null;
        throw new TransportError({
          kind: "invalid_response",
          message:
            this.#identityDiscoveryError ?? "Identity discovery became invalid during login",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "IDENTITY_UNAVAILABLE",
        });
      }

      if (this.#disposed || attemptId !== this.#loginAttemptSeq) {
        this.#bestEffortRevokeAbandonedToken(links.logoutUrl, acquiredToken);
        acquiredToken = null;
        throw new TransportError({
          kind: "aborted",
          message: "Login attempt superseded by a newer authentication attempt",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "LOGIN_SUPERSEDED",
        });
      }

      const meRes = await fetchJson<SessionPrincipal>(links.meUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${acquiredToken}` },
        signal: combined.signal,
        timeoutMs: this.#timeoutMs,
        authenticated: false,
        fetchImpl: this.#fetchImpl,
      });

      const principal = validatePrincipalPayload(meRes.data, input.tenant_id);

      if (!this.#isDiscoveryStillValidForLogin(links, requireDiscovery)) {
        this.#bestEffortRevokeAbandonedToken(links.logoutUrl, acquiredToken);
        acquiredToken = null;
        throw new TransportError({
          kind: "invalid_response",
          message:
            this.#identityDiscoveryError ?? "Identity discovery became invalid before session publication",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "IDENTITY_UNAVAILABLE",
        });
      }

      if (this.#disposed || attemptId !== this.#loginAttemptSeq) {
        this.#bestEffortRevokeAbandonedToken(links.logoutUrl, acquiredToken);
        acquiredToken = null;
        throw new TransportError({
          kind: "aborted",
          message: "Login attempt superseded before session publication",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "LOGIN_SUPERSEDED",
        });
      }

      // Fence any previous authenticated session before publishing the new epoch.
      if (this.#accessToken !== null || this.#sessionController !== null) {
        this.#teardownActiveSession("account_switch", "authenticating");
      }

      this.#epoch += 1;
      this.#accessToken = acquiredToken;
      acquiredToken = null;
      this.#principal = principal;
      this.#expiresAtMs = expiresAtMs;
      this.#activeSessionLinks = links;
      this.#status = "authenticated";
      this.#lastInvalidationReason = null;
      this.#lastLogoutOutcome = null;
      this.#sessionController = new AbortController();
      this.#armExpiryTimer(this.#epoch, expiresAtMs);
      this.#emit();
      return principal;
    } catch (error) {
      if (acquiredToken !== null) {
        this.#bestEffortRevokeAbandonedToken(links.logoutUrl, acquiredToken);
        acquiredToken = null;
      }
      if (attemptId === this.#loginAttemptSeq && this.#status === "authenticating") {
        this.#status = "anonymous";
        this.#emit();
      }
      if (attemptController.signal.reason === "identity_discovery_invalidated") {
        throw new TransportError({
          kind: "invalid_response",
          message:
            this.#identityDiscoveryError ?? "Identity discovery became invalid during login",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "IDENTITY_UNAVAILABLE",
        });
      }
      throw error;
    } finally {
      combined.dispose();
      if (this.#activeLoginController === attemptController) {
        this.#activeLoginController = null;
        this.#activeLoginRequiresDiscovery = false;
      }
    }
  }

  /**
   * Re-read current Identity principal from GET /identity/me under the active session.
   * A transient 503/network error does not log the user out.
   * Verifies tenant_id and user_id against the initiating principal and discards obsolete epochs.
   */
  async refreshPrincipal(options: { readonly signal?: AbortSignal } = {}): Promise<SessionPrincipal> {
    const links =
      this.#activeSessionLinks ?? this.#identityLinks ?? defaultIdentityLinks(this.#config, this.#origin);
    const ctx = this.authorizeRequest("management", links.meUrl);
    const initiatingPrincipal = this.#principal;
    if (initiatingPrincipal === null) {
      throw new TransportError({
        kind: "http_error",
        message: "Authentication required",
        status: 401,
        requestId: null,
        contentType: null,
        errorCode: "NOT_AUTHENTICATED",
      });
    }
    const combined = combineAbortSignals([ctx.signal, options.signal]);
    try {
      const response = await fetchJson<SessionPrincipal>(links.meUrl, {
        method: "GET",
        headers: ctx.headers,
        signal: combined.signal,
        timeoutMs: this.#timeoutMs,
        authenticated: false,
        onStatusObserved: ctx.onStatusObserved,
        fetchImpl: this.#fetchImpl,
      });
      if (!ctx.isStillCurrent()) {
        throw new TransportError({
          kind: "aborted",
          message: "Principal refresh discarded because initiating session ended",
          status: null,
          requestId: response.requestId,
          contentType: null,
          errorCode: "SESSION_SUPERSEDED",
        });
      }
      let validated: SessionPrincipal;
      try {
        validated = validatePrincipalPayload(
          response.data,
          initiatingPrincipal.tenant_id,
          initiatingPrincipal.user_id,
        );
      } catch (error) {
        if (
          error instanceof TransportError &&
          (error.errorCode === "TENANT_MISMATCH" ||
            error.errorCode === "PRINCIPAL_IDENTITY_MISMATCH") &&
          ctx.isStillCurrent()
        ) {
          this.#teardownActiveSession("identity_mismatch", "anonymous");
          this.#lastInvalidationReason = "identity_mismatch";
          this.#emit();
        }
        throw error;
      }
      if (!ctx.isStillCurrent()) {
        throw new TransportError({
          kind: "aborted",
          message: "Principal refresh discarded because initiating session ended",
          status: null,
          requestId: response.requestId,
          contentType: null,
          errorCode: "SESSION_SUPERSEDED",
        });
      }
      this.#principal = validated;
      this.#emit();
      return validated;
    } finally {
      combined.dispose();
    }
  }

  /**
   * End the current session immediately, cancel its protected work, clear local credentials,
   * and attempt server-side revocation via POST /identity/logout (204 No Content).
   */
  async logout(): Promise<LogoutOutcome> {
    const endingToken = this.#accessToken;
    const links =
      this.#activeSessionLinks ?? this.#identityLinks ?? defaultIdentityLinks(this.#config, this.#origin);

    // Advance login sequence so any in-flight login started before logout cannot commit.
    this.#loginAttemptSeq += 1;
    this.#activeLoginController?.abort();
    this.#activeLoginController = null;
    this.#activeLoginRequiresDiscovery = false;

    if (endingToken === null) {
      if (this.#status !== "anonymous") {
        this.#teardownActiveSession("logout", "anonymous");
        this.#emit();
      }
      return "already_invalid";
    }

    const logoutEpoch = this.#teardownActiveSession("logout", "signing-out");
    this.#emit();

    let outcome: LogoutOutcome = "local_only_unconfirmed";
    try {
      await fetchNoContent(links.logoutUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${endingToken}` },
        timeoutMs: this.#timeoutMs,
        authenticated: false,
        fetchImpl: this.#fetchImpl,
      });
      outcome = "revoked";
    } catch (error) {
      if (error instanceof TransportError && error.status === 401) {
        outcome = "already_invalid";
      } else {
        outcome = "local_only_unconfirmed";
      }
    } finally {
      // Never disturb a newer login that started and succeeded while this logout was in flight.
      if (this.#epoch === logoutEpoch && this.#status === "signing-out") {
        this.#status = "anonymous";
        this.#lastLogoutOutcome = outcome;
        this.#emit();
      }
    }

    return outcome;
  }

  /**
   * Single-flight 401 invalidation bound strictly to the initiating session epoch.
   * Returns true if this call performed the invalidation; false if already invalidated or obsolete.
   */
  invalidateOnUnauthorized(initiatingEpoch: number): boolean {
    if (initiatingEpoch !== this.#epoch || this.#status !== "authenticated") {
      return false;
    }
    this.#teardownActiveSession("unauthorized_401", "anonymous");
    this.#lastInvalidationReason = "unauthorized_401";
    this.#emit();
    return true;
  }

  /**
   * Validate target URL against service boundary and produce a session-scoped Authorization context.
   * Rejects expired, anonymous, or untrusted destinations fail-closed.
   */
  authorizeRequest(
    service: ServiceKey,
    resolvedUrl: string,
    options: { readonly allowTrustedIdentity?: boolean } = {},
  ): AuthorizedRequestContext {
    if (
      this.#disposed ||
      this.#status !== "authenticated" ||
      this.#accessToken === null ||
      this.#expiresAtMs === null ||
      this.#sessionController === null
    ) {
      throw new TransportError({
        kind: "http_error",
        message: "Authentication required",
        status: 401,
        requestId: null,
        contentType: null,
        errorCode: "NOT_AUTHENTICATED",
      });
    }

    if (this.#now() >= this.#expiresAtMs) {
      const expiredEpoch = this.#epoch;
      this.#expireSession(expiredEpoch);
      throw new TransportError({
        kind: "http_error",
        message: "Session expired; sign in again",
        status: 401,
        requestId: null,
        contentType: null,
        errorCode: "SESSION_EXPIRED",
      });
    }

    // Re-validate destination before attaching Authorization header.
    resolveAdvertisedUrl(service, resolvedUrl, this.#config, this.#origin, options);

    const epoch = this.#epoch;
    const token = this.#accessToken;
    const signal = this.#sessionController.signal;

    return {
      epoch,
      signal,
      headers: { Authorization: `Bearer ${token}` },
      onStatusObserved: (status: number) => {
        if (status === 401) {
          this.invalidateOnUnauthorized(epoch);
        }
      },
      isStillCurrent: () => this.#epoch === epoch && this.#status === "authenticated",
    };
  }

  /**
   * Execute a raw authenticated Fetch (for streaming legacy AuthClient.authorizedFetch compatibility)
   * using the single shared token store, single-flight 401 invalidation, obsolete-session fencing,
   * and native `AbortSignal.any()` stream-lifetime cancellation returning the original Response.
   */
  async authorizedRawFetch(
    service: ServiceKey,
    resolvedUrl: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const ctx = this.authorizeRequest(service, resolvedUrl);
    if (init.signal?.aborted) {
      throw new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: null,
        contentType: null,
        errorCode: "REQUEST_ABORTED",
      });
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", ctx.headers["Authorization"] ?? "");
    const streamAbort = composeStreamAbortSignal(ctx.signal, init.signal ?? undefined);
    const fetchImpl = this.#fetchImpl ?? globalThis.fetch;

    let response: Response;
    try {
      response = await fetchImpl(resolvedUrl, {
        ...init,
        headers,
        credentials: "omit",
        redirect: "error",
        signal: streamAbort.signal,
      });
    } catch (error) {
      streamAbort.dispose();
      throw error;
    }

    if (!ctx.isStillCurrent()) {
      streamAbort.dispose();
      await response.body?.cancel().catch(() => undefined);
      throw new TransportError({
        kind: "aborted",
        message: "Response discarded because initiating session ended",
        status: null,
        requestId: response.headers.get("X-Request-ID"),
        contentType: null,
        errorCode: "SESSION_SUPERSEDED",
      });
    }

    ctx.onStatusObserved(response.status, response.headers);

    if (init.signal?.aborted) {
      streamAbort.dispose();
      await response.body?.cancel().catch(() => undefined);
      throw new TransportError({
        kind: "aborted",
        message: "Request cancelled by caller",
        status: null,
        requestId: response.headers.get("X-Request-ID"),
        contentType: null,
        errorCode: "REQUEST_ABORTED",
      });
    }

    if (response.status === 401) {
      streamAbort.dispose();
      return response;
    }

    if (!ctx.isStillCurrent()) {
      streamAbort.dispose();
      await response.body?.cancel().catch(() => undefined);
      throw new TransportError({
        kind: "aborted",
        message: "Response discarded because initiating session ended",
        status: null,
        requestId: response.headers.get("X-Request-ID"),
        contentType: null,
        errorCode: "SESSION_SUPERSEDED",
      });
    }

    return response;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#loginAttemptSeq += 1;
    this.#activeLoginController?.abort();
    this.#activeLoginController = null;
    this.#activeLoginRequiresDiscovery = false;
    this.#teardownActiveSession("disposed", "anonymous");
    this.#listeners.clear();
    this.#sessionEndHooks.clear();
  }

  #armExpiryTimer(epoch: number, expiresAtMs: number): void {
    this.#clearExpiryTimer();
    const delayMs = Math.max(0, expiresAtMs - this.#now());
    // Clamp to 32-bit signed max timeout (~24.8 days) to prevent Node/browser overflow.
    const safeDelay = Math.min(delayMs, 2_147_483_647);
    this.#expiryTimer = setTimeout(() => {
      if (this.#epoch === epoch && this.#status === "authenticated") {
        if (this.#now() >= expiresAtMs) {
          this.#expireSession(epoch);
        } else {
          this.#armExpiryTimer(epoch, expiresAtMs);
        }
      }
    }, safeDelay);
  }

  #clearExpiryTimer(): void {
    if (this.#expiryTimer !== null) {
      clearTimeout(this.#expiryTimer);
      this.#expiryTimer = null;
    }
  }

  #expireSession(epoch: number): void {
    if (epoch !== this.#epoch || this.#status !== "authenticated") {
      return;
    }
    this.#teardownActiveSession("expired", "anonymous");
    this.#lastInvalidationReason = "expired";
    this.#emit();
  }

  #teardownActiveSession(reason: SessionEndReason, nextStatus: SessionStatus): number {
    const endingEpoch = this.#epoch;
    this.#clearExpiryTimer();
    this.#epoch += 1;
    const oldController = this.#sessionController;
    this.#sessionController = null;
    this.#accessToken = null;
    this.#principal = null;
    this.#expiresAtMs = null;
    this.#activeSessionLinks = null;
    this.#status = nextStatus;

    oldController?.abort(reason);
    for (const hook of this.#sessionEndHooks) {
      try {
        hook(endingEpoch, reason);
      } catch {
        // Isolate teardown hooks so session clearing always completes.
      }
    }
    return this.#epoch;
  }

  #bestEffortRevokeAbandonedToken(logoutUrl: string, token: string): void {
    void fetchNoContent(logoutUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 5_000,
      authenticated: false,
      fetchImpl: this.#fetchImpl,
    }).catch(() => undefined);
  }

  #buildSnapshot(): SessionSnapshot {
    return Object.freeze({
      status: this.#status,
      epoch: this.#epoch,
      principal: this.#principal
        ? Object.freeze({
            ...this.#principal,
            permissions: Object.freeze([...this.#principal.permissions]) as unknown as string[],
          })
        : null,
      expiresAtMs: this.#expiresAtMs,
      identityLinks: this.#identityLinks,
      identityDiscoveryError: this.#identityDiscoveryError,
      lastInvalidationReason: this.#lastInvalidationReason,
      lastLogoutOutcome: this.#lastLogoutOutcome,
    });
  }

  #emit(): void {
    this.#cachedSnapshot = this.#buildSnapshot();
    for (const listener of this.#listeners) {
      listener(this.#cachedSnapshot);
    }
  }
}
