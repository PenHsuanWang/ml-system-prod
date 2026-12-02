import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../api/config";
import { CONTRACT_BUILD_METADATA } from "../api/contractMetadata";
import type { ManagementPlatformInfo } from "../api/management/client";
import type { PredictionPlatformInfo } from "../api/prediction/client";
import { TransportError } from "../api/transport/httpClient";
import { UrlResolutionError } from "../api/transport/urlResolver";
import {
  DEFAULT_UI_FALLBACK_ROUTE,
  resolveSafeReturnTo,
  validateReturnTo,
} from "../shared/auth/returnTo";
import {
  classifyCapabilityFailure,
  type CapabilityLoadState,
  type ValidatedCapability,
} from "../shared/capabilities/capabilities";
import { normalizeApiFailure, type ApiFailure } from "../shared/errors/apiFailure";
import type { PredictionCapabilityGate } from "../shared/prediction/provenance";
import type { SessionSnapshot } from "../shared/auth/sessionManager";
import { buildProtectedQueryKeyFromPrincipal } from "../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../shared/retry/retryPolicy";
import { IntegrationSpikeWorkspace } from "../features/integration-spike/IntegrationSpikeWorkspace";
import { createFrontendRuntime, type FrontendRuntime } from "./sessionRuntime";

type PlatformInfo = ManagementPlatformInfo | PredictionPlatformInfo;

interface ServiceProbeState {
  readonly state: "loading" | "connected" | "error";
  readonly httpStatus: number | null;
  readonly requestId: string | null;
  readonly info: PlatformInfo | null;
  readonly errorMessage: string | null;
  readonly errorKind: string | null;
  readonly errorCode: string | null;
}

const INITIAL_PROBE: ServiceProbeState = {
  state: "loading",
  httpStatus: null,
  requestId: null,
  info: null,
  errorMessage: null,
  errorKind: null,
  errorCode: null,
};

function toErrorState(error: unknown): ServiceProbeState {
  if (error instanceof TransportError) {
    return {
      state: "error",
      httpStatus: error.status,
      requestId: error.requestId,
      info: null,
      errorMessage: error.message,
      errorKind: error.kind,
      errorCode: error.errorCode,
    };
  }
  if (error instanceof UrlResolutionError) {
    return {
      state: "error",
      httpStatus: null,
      requestId: null,
      info: null,
      errorMessage: error.message,
      errorKind: error.code,
      errorCode: error.code,
    };
  }
  return {
    state: "error",
    httpStatus: null,
    requestId: null,
    info: null,
    errorMessage: "Unexpected client error",
    errorKind: "unknown",
    errorCode: null,
  };
}

function ServiceCard(props: {
  readonly title: string;
  readonly prefix: string;
  readonly expectedRole: string;
  readonly probe: ServiceProbeState;
}) {
  const { title, prefix, expectedRole, probe } = props;
  return (
    <section
      data-testid={`service-${expectedRole}`}
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h2 style={{ marginTop: 0 }}>{title}</h2>
      <dl style={{ display: "grid", gridTemplateColumns: "180px 1fr", rowGap: 6, margin: 0 }}>
        <dt>Public Prefix</dt>
        <dd style={{ margin: 0 }}>
          <code>{prefix}</code>
        </dd>
        <dt>Expected Role</dt>
        <dd style={{ margin: 0 }}>
          <code>{expectedRole}</code>
        </dd>
        <dt>Discovery Status</dt>
        <dd style={{ margin: 0 }} data-testid={`status-${expectedRole}`}>
          {probe.state === "loading"
            ? "Checking public discovery..."
            : probe.state === "connected"
              ? "Public discovery reachable"
              : "Discovery check failed"}
        </dd>
        <dt>Observed Service Identity</dt>
        <dd style={{ margin: 0 }} data-testid={`identity-${expectedRole}`}>
          <code>{probe.info?.service ?? "unavailable"}</code>
        </dd>
        <dt>Observed HTTP Status</dt>
        <dd style={{ margin: 0 }} data-testid={`http-status-${expectedRole}`}>
          {probe.httpStatus ?? "none"}
        </dd>
        <dt>X-Request-ID</dt>
        <dd style={{ margin: 0 }}>
          <code>{probe.requestId ?? "none"}</code>
        </dd>
      </dl>

      {probe.info && (
        <div style={{ marginTop: 12 }}>
          <h3 style={{ fontSize: 14, marginBottom: 6 }}>Public Discovery Links</h3>
          <ul style={{ margin: 0, paddingLeft: 20 }}>
            <li>
              OpenAPI: <code>{probe.info.openapi_url}</code>
            </li>
            <li>
              Swagger UI: <code>{probe.info.swagger_url}</code>
            </li>
            <li>
              ReDoc: <code>{probe.info.redoc_url}</code>
            </li>
            <li>
              Capabilities (requires auth): <code>{probe.info.capabilities_url}</code>
            </li>
            {probe.info.identity ? (
              <>
                <li>
                  Identity Login: <code>{probe.info.identity.login_url}</code>
                </li>
                <li>
                  Identity Me: <code>{probe.info.identity.me_url}</code>
                </li>
                <li>
                  Identity Logout: <code>{probe.info.identity.logout_url}</code>
                </li>
              </>
            ) : (
              <li>Identity Links: not advertised on this profile</li>
            )}
          </ul>
        </div>
      )}

      {probe.state === "error" && (
        <div
          role="alert"
          style={{
            marginTop: 12,
            padding: 10,
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 4,
            color: "#991b1b",
          }}
        >
          <strong>
            Error ({probe.errorKind}
            {probe.errorCode ? ` / ${probe.errorCode}` : ""}):
          </strong>{" "}
          {probe.errorMessage}
        </div>
      )}
    </section>
  );
}

function CapabilityCard(props: {
  readonly title: string;
  readonly testId: string;
  readonly state: CapabilityLoadState;
}) {
  const { title, testId, state } = props;
  return (
    <section
      data-testid={testId}
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h3 style={{ marginTop: 0 }}>{title}</h3>
      <p style={{ margin: "0 0 8px 0" }} data-testid={`${testId}-status`}>
        Status: <code>{state.status}</code>
      </p>
      {state.status === "available" && (
        <ul style={{ margin: 0, paddingLeft: 20 }} data-testid={`${testId}-list`}>
          {state.items.map((item: ValidatedCapability) => (
            <li key={`${item.id}-${item.method}-${item.url}`}>
              <code>{item.id}</code> (<code>{item.method}</code> <code>{item.url}</code>)
              {!item.exposedInProxy ? " [not exposed in proxy]" : ""}
              {!item.known ? " [unknown capability id]" : ""} — {item.description}
            </li>
          ))}
        </ul>
      )}
      {state.status === "empty" && (
        <p style={{ margin: 0, color: "#475569" }}>
          Authenticated, but no capabilities are granted on this service for this account.
        </p>
      )}
      {(state.status === "forbidden" ||
        state.status === "unavailable" ||
        state.status === "unsupported" ||
        state.status === "invalid") && (
        <div
          role="alert"
          style={{
            padding: 8,
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 4,
            color: "#991b1b",
          }}
        >
          {state.failure.message} (HTTP {state.failure.status ?? "n/a"}, Request-ID:{" "}
          <code>{state.failure.requestId ?? "none"}</code>)
        </div>
      )}
    </section>
  );
}

function derivePredictionCapabilityGate(state: CapabilityLoadState): PredictionCapabilityGate {
  if (state.status === "idle" || state.status === "loading") {
    return "loading";
  }
  if (state.status === "forbidden") {
    return "denied";
  }
  if (state.status === "unavailable" || state.status === "unsupported" || state.status === "invalid") {
    return "unavailable";
  }
  if (state.status === "empty") {
    return "missing";
  }
  return state.items.some((item) => item.id === "prediction") ? "available" : "missing";
}

function AuthenticatedCapabilitiesSection(props: {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly mgmtCapabilitiesUrl: string | undefined;
  readonly gwCapabilitiesUrl: string | undefined;
  readonly restoredRoute: string | null;
}) {
  const { runtime, session, mgmtCapabilitiesUrl, gwCapabilitiesUrl, restoredRoute } = props;

  const isAuthenticated = session.status === "authenticated" && session.principal !== null;
  const principal = session.principal;

  const mgmtQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "capabilities",
        )
      : ["anonymous", "management", "capabilities"],
    enabled: isAuthenticated,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.getCapabilities({
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(mgmtCapabilitiesUrl ? { advertisedUrl: mgmtCapabilitiesUrl } : {}),
          }),
        { service: "management", signal },
      ),
  });

  const gwQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "prediction",
          "capabilities",
        )
      : ["anonymous", "prediction", "capabilities"],
    enabled: isAuthenticated,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.getCapabilities({
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(gwCapabilitiesUrl ? { advertisedUrl: gwCapabilitiesUrl } : {}),
          }),
        { service: "prediction", signal },
      ),
  });

  const toState = (
    service: "management" | "prediction",
    query: typeof mgmtQuery,
  ): CapabilityLoadState => {
    if (!isAuthenticated) return { status: "idle" };
    if (query.isPending || query.isFetching) return { status: "loading" };
    if (query.isError) {
      const failure = normalizeApiFailure(query.error, { service, operationKind: "read" });
      return classifyCapabilityFailure(failure);
    }
    if (query.data) {
      if (query.data.data.length === 0) {
        return { status: "empty", items: [], requestId: query.data.requestId };
      }
      return {
        status: "available",
        items: query.data.data,
        requestId: query.data.requestId,
      };
    }
    return { status: "idle" };
  };

  if (!isAuthenticated) {
    return null;
  }

  const mgmtState = toState("management", mgmtQuery);
  const gwState = toState("prediction", gwQuery);
  const predictionCapabilityGate = derivePredictionCapabilityGate(gwState);

  return (
    <>
      <section data-testid="capabilities-panel" style={{ marginBottom: 16 }}>
        <h2>Authenticated Capability Discovery</h2>
        <p style={{ marginTop: 0, fontSize: 13, color: "#475569" }}>
          Capabilities are queried independently per service under session epoch{" "}
          <code>{session.epoch}</code>. Presence of an entry point does not attest to worker, model,
          or resource-level eligibility.
        </p>
        <CapabilityCard
          title="Management Capabilities"
          testId="capabilities-management"
          state={mgmtState}
        />
        <CapabilityCard
          title="Prediction Gateway Capabilities"
          testId="capabilities-prediction"
          state={gwState}
        />
      </section>
      <IntegrationSpikeWorkspace
        runtime={runtime}
        session={session}
        restoredRoute={restoredRoute}
        predictionCapabilityGate={predictionCapabilityGate}
      />
    </>
  );
}

export function App(props: { readonly runtime?: FrontendRuntime } = {}) {
  const runtimeRef = useRef<FrontendRuntime | null>(props.runtime ?? null);
  if (runtimeRef.current === null) {
    runtimeRef.current = createFrontendRuntime();
  }
  const runtime = runtimeRef.current;

  const subscribeSession = useCallback(
    (cb: () => void) => runtime.sessionManager.subscribe(cb),
    [runtime],
  );
  const getSessionSnapshot = useCallback(
    () => runtime.sessionManager.getSnapshot(),
    [runtime],
  );
  const subscribeQueryCache = useCallback(
    (cb: () => void) => runtime.queryCache.subscribe(cb),
    [runtime],
  );
  const getQueryCacheSnapshot = useCallback(
    () => runtime.queryCache.getSnapshot(),
    [runtime],
  );

  const session = useSyncExternalStore(subscribeSession, getSessionSnapshot);
  const queryState = useSyncExternalStore(subscribeQueryCache, getQueryCacheSnapshot);

  const [management, setManagement] = useState<ServiceProbeState>(INITIAL_PROBE);
  const [prediction, setPrediction] = useState<ServiceProbeState>(INITIAL_PROBE);
  const [tenantId, setTenantId] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState<ApiFailure | null>(null);
  const [pendingReturnTo, setPendingReturnTo] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = `${window.location.pathname}${window.location.search}`;
    const validated = validateReturnTo(raw, runtime.config, window.location.origin);
    return validated && validated !== DEFAULT_UI_FALLBACK_ROUTE ? validated : null;
  });
  const [restoredRoute, setRestoredRoute] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const authActionSeqRef = useRef(0);

  const runDiagnostics = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    runtime.sessionManager.resetIdentityDiscovery();
    setManagement(INITIAL_PROBE);
    setPrediction(INITIAL_PROBE);

    let mgmtInfo: ManagementPlatformInfo | null = null;
    let predInfo: PredictionPlatformInfo | null = null;
    let predConflictReason: string | null = null;

    const reconcileIdentity = () => {
      if (predConflictReason !== null) {
        runtime.sessionManager.markIdentityUnavailable(predConflictReason);
        return;
      }
      if (mgmtInfo) {
        try {
          runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, predInfo);
        } catch {
          // Recorded on sessionManager snapshot for diagnostic display.
        }
      }
    };

    void runtime.managementClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        mgmtInfo = res.data;
        setManagement({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
        reconcileIdentity();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setManagement(toErrorState(error));
        runtime.sessionManager.markIdentityUnavailable("Management platform discovery failed");
      });

    void runtime.predictionClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        predInfo = res.data;
        setPrediction({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
        reconcileIdentity();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPrediction(toErrorState(error));
        if (
          error instanceof UrlResolutionError ||
          (error instanceof TransportError && error.kind === "role_mismatch")
        ) {
          predConflictReason =
            "Prediction Gateway advertised conflicting or untrusted discovery links";
          runtime.sessionManager.markIdentityUnavailable(predConflictReason);
        }
      });
  }, [runtime]);

  useEffect(() => {
    runDiagnostics();
    return () => {
      abortRef.current?.abort();
    };
  }, [runDiagnostics]);

  const handleSignIn = async (event: FormEvent) => {
    event.preventDefault();
    const actionSeq = ++authActionSeqRef.current;
    setAuthError(null);
    const submittedPassword = password;
    setPassword("");
    try {
      await runtime.sessionManager.login(
        {
          tenant_id: tenantId.trim(),
          username: username.trim(),
          password: submittedPassword,
        },
        { requireDiscoveredIdentity: true },
      );
      if (authActionSeqRef.current !== actionSeq) {
        return;
      }
      const postLogin = runtime.sessionManager.getSnapshot();
      if (postLogin.status !== "authenticated") {
        return;
      }
      if (pendingReturnTo) {
        const safeTarget = resolveSafeReturnTo(
          pendingReturnTo,
          runtime.config,
          window.location.origin,
        );
        window.history.replaceState(null, "", safeTarget);
        setRestoredRoute(safeTarget);
        setPendingReturnTo(null);
      }
    } catch (error) {
      if (authActionSeqRef.current !== actionSeq) {
        return;
      }
      setAuthError(
        normalizeApiFailure(error, { service: "management", operationKind: "mutation" }),
      );
    }
  };

  const handleRefreshSession = async () => {
    const initiatingEpoch = runtime.sessionManager.getSnapshot().epoch;
    setAuthError(null);
    try {
      await runtime.sessionManager.refreshPrincipal();
      await runtime.queryCache.runIfEpochCurrent(initiatingEpoch, (client) =>
        client.invalidateQueries(),
      );
    } catch (error) {
      if (runtime.sessionManager.getSnapshot().epoch === initiatingEpoch) {
        setAuthError(normalizeApiFailure(error, { service: "management", operationKind: "read" }));
      }
    }
  };

  const handleSignOut = async () => {
    const actionSeq = ++authActionSeqRef.current;
    setAuthError(null);
    setRestoredRoute(null);
    await runtime.sessionManager.logout();
    if (authActionSeqRef.current !== actionSeq) {
      return;
    }
  };

  const mgmtCapabilitiesUrl =
    management.info?.service === "management" ? management.info.capabilities_url : undefined;
  const gwCapabilitiesUrl =
    prediction.info?.service === "prediction-gateway"
      ? prediction.info.capabilities_url
      : undefined;
  const canSubmitLogin =
    session.identityLinks !== null &&
    session.status !== "authenticating" &&
    session.status !== "signing-out";

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        maxWidth: 880,
        margin: "24px auto",
        padding: "0 16px",
        color: "#0f172a",
      }}
    >
        <header style={{ marginBottom: 20 }}>
          <h1 style={{ marginBottom: 6 }}>
            Enterprise ML Platform — Frontend Integration Diagnostics
          </h1>
          <p style={{ marginTop: 0, color: "#475569" }}>
            FE-PR03 diagnostic integration spike (shared memory-only session, dual-service
            transport, capability & resource discovery, runtime prediction contract validation,
            real inference provenance, and async Training Job polling). Not a production UI.
          </p>
          <button
            type="button"
            onClick={runDiagnostics}
            style={{
              padding: "8px 14px",
              borderRadius: 4,
              border: "1px solid #334155",
              backgroundColor: "#f8fafc",
              cursor: "pointer",
            }}
          >
            Refresh Diagnostics
          </button>
        </header>

        <section
          data-testid="auth-session-panel"
          style={{
            border: "1px solid #cbd5e1",
            borderRadius: 6,
            padding: 16,
            marginBottom: 16,
            backgroundColor: "#ffffff",
          }}
        >
          <h2 style={{ marginTop: 0 }}>Authentication & Shared Session</h2>
          <dl style={{ display: "grid", gridTemplateColumns: "200px 1fr", rowGap: 6, margin: "0 0 12px 0" }}>
            <dt>Session Status</dt>
            <dd style={{ margin: 0 }} data-testid="session-status">
              <code>{session.status}</code> (epoch <code>{session.epoch}</code>)
            </dd>
            {session.lastInvalidationReason && (
              <>
                <dt>Last Invalidation</dt>
                <dd style={{ margin: 0 }} data-testid="session-invalidation-reason">
                  <code>{session.lastInvalidationReason}</code>
                </dd>
              </>
            )}
            {session.lastLogoutOutcome && (
              <>
                <dt>Last Logout Outcome</dt>
                <dd style={{ margin: 0 }} data-testid="session-logout-outcome">
                  <code>{session.lastLogoutOutcome}</code>
                </dd>
              </>
            )}
            {pendingReturnTo && (
              <>
                <dt>Pending Return Route</dt>
                <dd style={{ margin: 0 }} data-testid="pending-return-to">
                  <code>{pendingReturnTo}</code>
                </dd>
              </>
            )}
            {restoredRoute && (
              <>
                <dt>Restored Route</dt>
                <dd style={{ margin: 0 }} data-testid="restored-route">
                  <code>{restoredRoute}</code>
                </dd>
              </>
            )}
            {session.identityDiscoveryError && (
              <>
                <dt>Identity Discovery</dt>
                <dd style={{ margin: 0, color: "#991b1b" }}>{session.identityDiscoveryError}</dd>
              </>
            )}
          </dl>

          {session.status === "authenticated" && session.principal ? (
            <div data-testid="authenticated-principal">
              <dl style={{ display: "grid", gridTemplateColumns: "200px 1fr", rowGap: 6, margin: "0 0 12px 0" }}>
                <dt>Principal Username</dt>
                <dd style={{ margin: 0 }} data-testid="principal-username">
                  <code>{session.principal.username}</code>
                </dd>
                <dt>Tenant ID</dt>
                <dd style={{ margin: 0 }} data-testid="principal-tenant">
                  <code>{session.principal.tenant_id}</code>
                </dd>
                <dt>User ID</dt>
                <dd style={{ margin: 0 }} data-testid="principal-userid">
                  <code>{session.principal.user_id}</code>
                </dd>
                <dt>Identity Permissions</dt>
                <dd style={{ margin: 0 }} data-testid="principal-permissions">
                  <code>{session.principal.permissions.join(", ") || "none"}</code>
                </dd>
                <dt>Local Expiry Hint</dt>
                <dd style={{ margin: 0 }} data-testid="session-expires-at">
                  <code>
                    {session.expiresAtMs ? new Date(session.expiresAtMs).toISOString() : "unknown"}
                  </code>
                </dd>
              </dl>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  data-testid="refresh-session-button"
                  onClick={() => void handleRefreshSession()}
                  style={{
                    padding: "6px 12px",
                    borderRadius: 4,
                    border: "1px solid #334155",
                    backgroundColor: "#f8fafc",
                    cursor: "pointer",
                  }}
                >
                  Refresh Principal & Capabilities
                </button>
                <button
                  type="button"
                  data-testid="sign-out-button"
                  onClick={() => void handleSignOut()}
                  style={{
                    padding: "6px 12px",
                    borderRadius: 4,
                    border: "1px solid #991b1b",
                    backgroundColor: "#fef2f2",
                    color: "#991b1b",
                    cursor: "pointer",
                  }}
                >
                  Sign Out
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSignIn(e)} data-testid="login-form">
              <div style={{ display: "grid", gridTemplateColumns: "140px 1fr", gap: 8, maxWidth: 440 }}>
                <label htmlFor="tenant-input">Tenant ID</label>
                <input
                  id="tenant-input"
                  data-testid="tenant-input"
                  type="text"
                  autoComplete="organization"
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                  required
                />
                <label htmlFor="username-input">Username</label>
                <input
                  id="username-input"
                  data-testid="username-input"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
                <label htmlFor="password-input">Password</label>
                <input
                  id="password-input"
                  data-testid="password-input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <button
                type="submit"
                data-testid="sign-in-button"
                disabled={!canSubmitLogin}
                style={{
                  marginTop: 10,
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "1px solid #1e3a8a",
                  backgroundColor: "#eff6ff",
                  color: "#1e3a8a",
                  cursor: canSubmitLogin ? "pointer" : "not-allowed",
                  opacity: canSubmitLogin ? 1 : 0.6,
                }}
              >
                {session.status === "authenticating"
                  ? "Signing in..."
                  : session.identityLinks === null
                    ? "Identity Discovery Required"
                    : "Sign In"}
              </button>
            </form>
          )}

          {authError && (
            <div
              role="alert"
              data-testid="auth-error"
              style={{
                marginTop: 12,
                padding: 10,
                backgroundColor: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: 4,
                color: "#991b1b",
              }}
            >
              <strong>
                Auth Error ({authError.outcome}
                {authError.code ? ` / ${authError.code}` : ""}):
              </strong>{" "}
              {authError.message} (HTTP {authError.status ?? "n/a"}, Request-ID:{" "}
              <code>{authError.requestId ?? "none"}</code>)
            </div>
          )}
        </section>

        <QueryClientProvider key={queryState.epoch} client={queryState.client}>
          {session.status === "authenticated" &&
            session.principal !== null &&
            queryState.epoch === session.epoch && (
              <AuthenticatedCapabilitiesSection
                runtime={runtime}
                session={session}
                mgmtCapabilitiesUrl={mgmtCapabilitiesUrl}
                gwCapabilitiesUrl={gwCapabilitiesUrl}
                restoredRoute={restoredRoute}
              />
            )}
        </QueryClientProvider>

        <ServiceCard
          title="Management API"
          prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.management.prefix}
          expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.management.expectedRole}
          probe={management}
        />

        <ServiceCard
          title="Prediction Gateway"
          prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.prefix}
          expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.expectedRole}
          probe={prediction}
        />

        <section
          data-testid="contract-build-metadata"
          style={{
            border: "1px solid #cbd5e1",
            borderRadius: 6,
            padding: 16,
            backgroundColor: "#f8fafc",
          }}
        >
          <h2 style={{ marginTop: 0 }}>Contract Bundle Build-Input Metadata</h2>
          <p style={{ marginTop: 0, fontSize: 13, color: "#475569" }}>
            Static metadata captured when TypeScript types were generated before build; this is
            build-input provenance only, not live runtime attestation.
          </p>
          <dl style={{ display: "grid", gridTemplateColumns: "210px 1fr", rowGap: 6, margin: 0 }}>
            <dt>Deployment Profile</dt>
            <dd style={{ margin: 0 }}>
              <code>{CONTRACT_BUILD_METADATA.deployment_profile}</code>
            </dd>
            <dt>Manifest Provenance Status</dt>
            <dd style={{ margin: 0 }}>
              <code>{CONTRACT_BUILD_METADATA.provenance_status}</code>
            </dd>
            <dt>Manifest Source Revision</dt>
            <dd style={{ margin: 0 }}>
              <code>{CONTRACT_BUILD_METADATA.manifest_source_revision ?? "null (UNVERIFIED)"}</code>
            </dd>
            <dt>Observed Build Git Revision</dt>
            <dd style={{ margin: 0 }}>
              <code>{CONTRACT_BUILD_METADATA.observed_git_revision ?? "unavailable"}</code>
            </dd>
            <dt>Code Generator</dt>
            <dd style={{ margin: 0 }}>
              <code>
                {CONTRACT_BUILD_METADATA.generator.name}@{CONTRACT_BUILD_METADATA.generator.version}
              </code>
            </dd>
            <dt>Management OpenAPI SHA-256</dt>
            <dd style={{ margin: 0, wordBreak: "break-all" }}>
              <code>{CONTRACT_BUILD_METADATA.contracts.management.sha256}</code>
            </dd>
            <dt>Prediction OpenAPI SHA-256</dt>
            <dd style={{ margin: 0, wordBreak: "break-all" }}>
              <code>{CONTRACT_BUILD_METADATA.contracts.prediction.sha256}</code>
            </dd>
          </dl>
        </section>
      </main>
  );
}
