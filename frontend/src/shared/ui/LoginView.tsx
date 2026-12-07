/**
 * Bright, focused two-region Enterprise ML Platform sign-in presentation (UX02-T06).
 *
 * Preserves the exact volatile memory-only authentication contract (`tenant_id`, `username`,
 * `password`), existing input IDs/testIds, identity discovery gating, and diagnostics disclosure
 * without introducing SSO, registration, persistent storage, or fake support links.
 */

import type { FormEvent, ReactNode } from "react";

import type { SessionSnapshot } from "../auth/sessionManager";
import type { ApiFailure } from "../errors/apiFailure";
import { Button } from "./Button";
import { FieldPrimitive } from "./FieldPrimitive";
import { ShellIcon } from "./NavIcons";
import { ErrorState, LoadingState, UnavailableState } from "./StateViews";

export interface LoginViewProps {
  readonly session: SessionSnapshot;
  readonly managementDiscoveryState: "loading" | "connected" | "error";
  readonly predictionDiscoveryState: "loading" | "connected" | "error";
  readonly pendingReturnTo: string | null;
  readonly tenantId: string;
  readonly username: string;
  readonly password: string;
  readonly authError: ApiFailure | null;
  readonly canSubmitLogin: boolean;
  readonly onTenantIdChange: (value: string) => void;
  readonly onUsernameChange: (value: string) => void;
  readonly onPasswordChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onRetryDiscovery: () => void;
  readonly diagnosticsContent: ReactNode;
}

function formatInvalidationGuidance(reason: string): string {
  if (reason === "unauthorized_401") {
    return "Your previous session expired or was revoked. Sign in again to continue.";
  }
  if (reason === "identity_mismatch") {
    return "Your session ended because the verified account identity changed. Sign in again to continue.";
  }
  return "Your previous session ended. Sign in again to continue.";
}

function LifecycleIllustration() {
  return (
    <svg
      viewBox="0 0 360 116"
      fill="none"
      className="ml-login-illustration"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="8" y="20" width="92" height="76" rx="10" fill="#ffffff" stroke="#cbd5e1" strokeWidth="1.5" />
      <rect x="22" y="36" width="44" height="8" rx="4" fill="#dbeafe" />
      <rect x="22" y="52" width="64" height="6" rx="3" fill="#e2e8f0" />
      <rect x="22" y="66" width="52" height="6" rx="3" fill="#e2e8f0" />

      <path d="M104 58h24" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" />
      <path d="m122 52 6 6-6 6" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />

      <rect x="134" y="20" width="92" height="76" rx="10" fill="#ffffff" stroke="#93c5fd" strokeWidth="1.5" />
      <circle cx="162" cy="48" r="10" fill="#eff6ff" stroke="#2563eb" strokeWidth="1.75" />
      <circle cx="198" cy="48" r="10" fill="#eff6ff" stroke="#2563eb" strokeWidth="1.75" />
      <path d="M172 48h16" stroke="#2563eb" strokeWidth="1.75" />
      <rect x="150" y="70" width="60" height="8" rx="4" fill="#dbeafe" />

      <path d="M230 58h24" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" />
      <path d="m248 52 6 6-6 6" stroke="#2563eb" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />

      <rect x="260" y="20" width="92" height="76" rx="10" fill="#ffffff" stroke="#bbf7d0" strokeWidth="1.5" />
      <circle cx="282" cy="46" r="6" fill="#f0fdf4" stroke="#15803d" strokeWidth="1.75" />
      <rect x="296" y="42" width="40" height="8" rx="4" fill="#dcfce7" />
      <rect x="276" y="64" width="60" height="6" rx="3" fill="#e2e8f0" />
      <rect x="276" y="76" width="44" height="6" rx="3" fill="#e2e8f0" />
    </svg>
  );
}

export function LoginView(props: LoginViewProps) {
  const {
    session,
    managementDiscoveryState,
    predictionDiscoveryState,
    pendingReturnTo,
    tenantId,
    username,
    password,
    authError,
    canSubmitLogin,
    onTenantIdChange,
    onUsernameChange,
    onPasswordChange,
    onSubmit,
    onRetryDiscovery,
    diagnosticsContent,
  } = props;

  const isAuthenticating = session.status === "authenticating";
  const isSigningOut = session.status === "signing-out";
  const isDiscoveryLoading =
    session.identityLinks === null &&
    session.identityDiscoveryError === null &&
    managementDiscoveryState === "loading";
  const isDiscoveryBlocked =
    session.identityLinks === null &&
    (session.identityDiscoveryError !== null || managementDiscoveryState === "error");

  const isConflictOrInvalid =
    session.identityDiscoveryError !== null &&
    /conflict|untrusted|invalid|disabled/i.test(session.identityDiscoveryError);

  const submitLabel = isAuthenticating
    ? "Signing in..."
    : isSigningOut
      ? "Signing out..."
      : isDiscoveryLoading
        ? "Checking connection..."
        : session.identityLinks === null
          ? "Connection required"
          : "Sign in";

  return (
    <div className="ml-login-shell" data-testid="unauthenticated-shell">
      <div className="ml-login-layout">
        <section className="ml-login-brand-panel" aria-label="Platform overview">
          <div className="ml-login-brand-inner">
            <div className="ml-login-brand-badge">
              <span className="ml-brand-mark" aria-hidden="true">
                <ShellIcon name="brand" />
              </span>
              <span>Enterprise ML Platform</span>
            </div>

            <h1 className="ml-login-brand-heading">From data to intelligence.</h1>
            <p className="ml-login-brand-description">
              A governed workspace for data exploration, model development, and production
              inference.
            </p>

            <LifecycleIllustration />

            <ul className="ml-login-pillars">
              <li>Governed data discovery, raw snapshots, and reproducible datasets</li>
              <li>Immutable model bindings, evaluations, and explicit human approvals</li>
              <li>Fixed-generation deployments and audited inference provenance</li>
            </ul>
          </div>
        </section>

        <main className="ml-login-form-panel" id="main-content" tabIndex={-1}>
          <div className="ml-login-card" data-testid="auth-session-panel">
            <div className="ml-login-card-header">
              <h2 className="ml-login-form-title">Sign in</h2>
              <p className="ml-login-form-subtitle">Access your machine learning workspace.</p>
            </div>

            {pendingReturnTo && (
              <div
                className="ml-notice ml-notice-info ml-login-context-notice"
                role="status"
                data-testid="pending-return-to-notice"
              >
                After signing in, you will return to{" "}
                <code data-testid="pending-return-to">{pendingReturnTo}</code>.
              </div>
            )}

            {session.lastInvalidationReason && (
              <div
                className="ml-notice ml-notice-warn ml-login-context-notice"
                role="alert"
                data-testid="session-expired-notice"
              >
                {formatInvalidationGuidance(session.lastInvalidationReason)}
              </div>
            )}

            {isSigningOut && (
              <LoadingState message="Signing out of previous session..." testId="login-signing-out" />
            )}

            {isDiscoveryLoading && (
              <LoadingState
                message="Checking connection to platform identity service..."
                testId="login-discovery-loading"
              />
            )}

            {isDiscoveryBlocked &&
              (isConflictOrInvalid ? (
                <ErrorState
                  title="Identity Discovery Blocked"
                  message={
                    session.identityDiscoveryError ??
                    "Service discovery returned a conflicting or invalid identity configuration."
                  }
                  onRetry={onRetryDiscovery}
                  testId="login-discovery-blocked"
                />
              ) : (
                <UnavailableState
                  title="Connection Unavailable"
                  message={
                    session.identityDiscoveryError ??
                    "Unable to reach the Management platform identity service. Check network connectivity and retry."
                  }
                  onRetry={onRetryDiscovery}
                  testId="login-discovery-unavailable"
                />
              ))}

            <form
              onSubmit={onSubmit}
              data-testid="login-form"
              className="ml-login-form"
            >
              <FieldPrimitive id="tenant-input" label="Tenant ID" required>
                <input
                  id="tenant-input"
                  className="ml-input ml-login-input"
                  data-testid="tenant-input"
                  type="text"
                  autoComplete="organization"
                  value={tenantId}
                  onChange={(e) => onTenantIdChange(e.target.value)}
                  disabled={isAuthenticating || isSigningOut}
                  required
                />
              </FieldPrimitive>

              <FieldPrimitive id="username-input" label="Username" required>
                <input
                  id="username-input"
                  className="ml-input ml-login-input"
                  data-testid="username-input"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => onUsernameChange(e.target.value)}
                  disabled={isAuthenticating || isSigningOut}
                  required
                />
              </FieldPrimitive>

              <FieldPrimitive id="password-input" label="Password" required>
                <input
                  id="password-input"
                  className="ml-input ml-login-input"
                  data-testid="password-input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => onPasswordChange(e.target.value)}
                  disabled={isAuthenticating || isSigningOut}
                  required
                />
              </FieldPrimitive>

              <Button
                type="submit"
                variant="primary"
                className="ml-login-submit"
                data-testid="sign-in-button"
                disabled={!canSubmitLogin}
              >
                {submitLabel}
              </Button>
            </form>

            {authError && (
              <div className="ml-login-auth-error" data-testid="auth-error">
                <ErrorState
                  title={`Sign-In Failed (${authError.outcome}${authError.code ? ` / ${authError.code}` : ""})`}
                  message={authError.message}
                  failure={authError}
                />
              </div>
            )}

            <p className="ml-login-help">Need access? Contact your platform administrator.</p>

            <details className="ml-login-diagnostics" data-testid="login-diagnostics">
              <summary data-testid="login-diagnostics-toggle">Connection &amp; diagnostics</summary>
              <div className="ml-login-diagnostics-body">
                {session.identityLinks !== null && predictionDiscoveryState === "error" && (
                  <p className="ml-login-diagnostics-note">
                    Prediction Gateway discovery is currently unreachable; Management sign-in
                    remains available.
                  </p>
                )}

                <dl className="ml-dl ml-login-diagnostics-dl">
                  <dt>Session Status</dt>
                  <dd data-testid="session-status">
                    <code>{session.status}</code> (epoch <code>{session.epoch}</code>)
                  </dd>
                  {session.lastInvalidationReason && (
                    <>
                      <dt>Last Invalidation</dt>
                      <dd data-testid="session-invalidation-reason">
                        <code>{session.lastInvalidationReason}</code>
                      </dd>
                    </>
                  )}
                  {session.lastLogoutOutcome && (
                    <>
                      <dt>Last Logout Outcome</dt>
                      <dd data-testid="session-logout-outcome">
                        <code>{session.lastLogoutOutcome}</code>
                      </dd>
                    </>
                  )}
                  {session.identityDiscoveryError && (
                    <>
                      <dt>Identity Discovery</dt>
                      <dd style={{ color: "var(--ml-status-danger-fg)" }}>
                        {session.identityDiscoveryError}
                      </dd>
                    </>
                  )}
                </dl>

                <div className="ml-login-diagnostics-actions">
                  <Button
                    size="sm"
                    onClick={onRetryDiscovery}
                    data-testid="refresh-discovery-button"
                  >
                    Refresh Discovery
                  </Button>
                </div>

                {diagnosticsContent}
              </div>
            </details>
          </div>
        </main>
      </div>
    </div>
  );
}
