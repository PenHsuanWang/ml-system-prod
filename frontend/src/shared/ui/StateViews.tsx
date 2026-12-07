/**
 * Shared presentation states (Loading, Empty, Error, Forbidden, Unavailable, NotFound,
 * PlannedFeatureNotice) and sanitized DiagnosticReference (FE04-T04 / UX-PR01).
 *
 * Preserves semantic distinction between Empty, Forbidden (403), Unavailable (502/503/504/404-profile),
 * and Invalid responses. Never displays raw bearer tokens or unredacted sensitive payloads.
 */

import { useEffect, useRef, useState, type ReactNode } from "react";

import { AppLink } from "../../app/router";
import { buildSanitizedDiagnosticSummary } from "../diagnostics/diagnostics";
import type { ApiFailure } from "../errors/apiFailure";
import { Button } from "./Button";

type StateIconKind = "loading" | "empty" | "error" | "forbidden" | "unavailable" | "not_found" | "planned";

function StateIcon(props: { readonly kind: StateIconKind; readonly size?: "sm" | "md" }) {
  const { kind, size = "sm" } = props;
  const cls = size === "md" ? "ml-icon ml-icon-md" : "ml-icon";
  const shared = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    focusable: "false" as const,
    className: cls,
  };

  if (kind === "loading") {
    return (
      <svg {...shared}>
        <circle cx="12" cy="12" r="9" strokeOpacity="0.28" />
        <path d="M12 3a9 9 0 0 1 9 9" />
      </svg>
    );
  }
  if (kind === "empty") {
    return (
      <svg {...shared}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M3 13h5l2 3h4l2-3h5" />
      </svg>
    );
  }
  if (kind === "error") {
    return (
      <svg {...shared}>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 8v5" />
        <path d="M12 16.5h.01" />
      </svg>
    );
  }
  if (kind === "forbidden") {
    return (
      <svg {...shared}>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
    );
  }
  if (kind === "unavailable") {
    return (
      <svg {...shared}>
        <path d="M10.3 3.9 2.6 17.3A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.7L13.7 3.9a2 2 0 0 0-3.4 0Z" />
        <path d="M12 9v4" />
        <path d="M12 16.5h.01" />
      </svg>
    );
  }
  if (kind === "not_found") {
    return (
      <svg {...shared}>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
    );
  }
  return (
    <svg {...shared}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

export interface DiagnosticReferenceProps {
  readonly requestId: string | null | undefined;
  readonly code?: string | null | undefined;
  readonly status?: number | null | undefined;
  readonly service?: string | undefined;
  readonly operation?: string | null | undefined;
  readonly resourceType?: string | null | undefined;
  readonly resourceId?: string | null | undefined;
  readonly observedAtIso?: string | null | undefined;
  readonly recoveryGuidance?: string | null | undefined;
}

export function DiagnosticReference(props: DiagnosticReferenceProps) {
  const {
    requestId,
    code,
    status,
    service,
    operation,
    resourceType,
    resourceId,
    observedAtIso,
    recoveryGuidance,
  } = props;
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const copySeqRef = useRef(0);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const safeSummary = buildSanitizedDiagnosticSummary({
    service,
    operation,
    status,
    code,
    requestId,
    resourceType,
    resourceId,
    observedAtIso,
    recoveryGuidance,
  }).text;

  const scheduleReset = (seq: number, delayMs: number) => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      if (mountedRef.current && copySeqRef.current === seq) {
        setCopyStatus("idle");
      }
    }, delayMs);
  };

  const handleCopy = () => {
    const seq = (copySeqRef.current += 1);
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }

    const markFailed = () => {
      if (!mountedRef.current || copySeqRef.current !== seq) {
        return;
      }
      setCopyStatus("failed");
      scheduleReset(seq, 2_000);
    };

    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      try {
        void Promise.resolve(navigator.clipboard.writeText(safeSummary)).then(
          () => {
            if (!mountedRef.current || copySeqRef.current !== seq) {
              return;
            }
            setCopyStatus("copied");
            scheduleReset(seq, 1_500);
          },
          markFailed,
        );
      } catch {
        markFailed();
      }
    } else {
      markFailed();
    }
  };

  const statusAnnouncement =
    copyStatus === "copied"
      ? "Diagnostic reference copied to clipboard."
      : copyStatus === "failed"
        ? "Failed to copy diagnostic reference to clipboard."
        : "";

  return (
    <div data-testid="diagnostic-reference" className="ml-diagnostic-ref">
      <code>{safeSummary}</code>
      {requestId && (
        <>
          <Button
            size="sm"
            variant="ghost"
            onClick={handleCopy}
            aria-label="Copy diagnostic reference"
            data-testid="diagnostic-reference-copy"
          >
            {copyStatus === "copied"
              ? "Copied"
              : copyStatus === "failed"
                ? "Copy Failed"
                : "Copy Reference"}
          </Button>
          <span
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="ml-sr-only"
            data-testid="diagnostic-reference-copy-status"
          >
            {statusAnnouncement}
          </span>
        </>
      )}
    </div>
  );
}

export function LoadingState(props: {
  readonly message?: string;
  readonly testId?: string;
}) {
  const { message = "Loading...", testId = "loading-state" } = props;
  return (
    <div role="status" aria-live="polite" className="ml-notice ml-notice-info" data-testid={testId}>
      <div className="ml-state-row">
        <span className="ml-state-icon">
          <StateIcon kind="loading" />
        </span>
        <div className="ml-state-body">{message}</div>
      </div>
    </div>
  );
}

export function EmptyState(props: {
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
  readonly testId?: string;
}) {
  const { title, description, action, testId = "empty-state" } = props;
  return (
    <div role="status" className="ml-empty-state" data-testid={testId}>
      <span className="ml-empty-state-icon">
        <StateIcon kind="empty" size="md" />
      </span>
      <strong className="ml-empty-state-title">{title}</strong>
      {description && <p className="ml-empty-state-description">{description}</p>}
      {action && <div className="ml-state-actions">{action}</div>}
    </div>
  );
}

export function ErrorState(props: {
  readonly title?: string;
  readonly message: string;
  readonly failure?: ApiFailure | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly retryDisabled?: boolean | undefined;
  readonly retryLabel?: string | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly dismissLabel?: string | undefined;
  readonly testId?: string;
}) {
  const {
    title = "Request Error",
    message,
    failure,
    onRetry,
    retryDisabled = false,
    retryLabel = "Retry",
    onDismiss,
    dismissLabel = "Dismiss",
    testId = "error-state",
  } = props;
  return (
    <div role="alert" className="ml-notice ml-notice-danger" data-testid={testId}>
      <div className="ml-state-row">
        <span className="ml-state-icon">
          <StateIcon kind="error" size="md" />
        </span>
        <div className="ml-state-body">
          <div className="ml-state-message">
            <strong>
              {title}
              {failure?.status ? ` (HTTP ${failure.status})` : ""}:
            </strong>{" "}
            {message}
          </div>
          {failure && (
            <DiagnosticReference
              requestId={failure.requestId}
              code={failure.code}
              status={failure.status}
              service={failure.service}
            />
          )}
          {(onRetry || onDismiss) && (
            <div className="ml-state-actions">
              {onRetry && (
                <Button
                  size="sm"
                  onClick={onRetry}
                  disabled={retryDisabled}
                  data-testid={`${testId}-retry`}
                >
                  {retryLabel}
                </Button>
              )}
              {onDismiss && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onDismiss}
                  data-testid={`${testId}-dismiss`}
                >
                  {dismissLabel}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function ForbiddenState(props: {
  readonly title?: string;
  readonly message: string;
  readonly failure?: ApiFailure | null | undefined;
  readonly fallbackTo?: string;
  readonly fallbackLabel?: string;
  readonly testId?: string;
}) {
  const {
    title = "Access Restricted",
    message,
    failure,
    fallbackTo = "/operations",
    fallbackLabel = "Go to Platform Operations",
    testId = "forbidden-state",
  } = props;
  return (
    <section role="alert" className="ml-notice ml-notice-warn" data-testid={testId}>
      <div className="ml-state-row">
        <span className="ml-state-icon">
          <StateIcon kind="forbidden" size="md" />
        </span>
        <div className="ml-state-body">
          <h2 className="ml-state-title">{title}</h2>
          <p className="ml-state-message">{message}</p>
          <p className="ml-state-meta">
            Backend authorization remains authoritative; your current session remains active.
          </p>
          {failure && (
            <DiagnosticReference
              requestId={failure.requestId}
              code={failure.code}
              status={failure.status}
              service={failure.service}
            />
          )}
          <div className="ml-state-actions">
            <AppLink to={fallbackTo} className="ml-btn ml-btn-sm">
              {fallbackLabel}
            </AppLink>
          </div>
        </div>
      </div>
    </section>
  );
}

export function UnavailableState(props: {
  readonly title?: string;
  readonly message: string;
  readonly failure?: ApiFailure | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly testId?: string;
}) {
  const {
    title = "Service or Capability Unavailable",
    message,
    failure,
    onRetry,
    testId = "unavailable-state",
  } = props;
  return (
    <section role="alert" className="ml-notice ml-notice-warn" data-testid={testId}>
      <div className="ml-state-row">
        <span className="ml-state-icon">
          <StateIcon kind="unavailable" size="md" />
        </span>
        <div className="ml-state-body">
          <h2 className="ml-state-title">{title}</h2>
          <p className="ml-state-message">{message}</p>
          {failure && (
            <DiagnosticReference
              requestId={failure.requestId}
              code={failure.code}
              status={failure.status}
              service={failure.service}
            />
          )}
          {onRetry && (
            <div className="ml-state-actions">
              <Button size="sm" onClick={onRetry}>
                Retry Check
              </Button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function NotFoundState(props: {
  readonly pathname: string;
  readonly title?: string;
  readonly message?: string;
  readonly testId?: string;
}) {
  const {
    pathname,
    title = "Page Not Found",
    message = "The requested route is not registered in this application shell.",
    testId = "not-found-state",
  } = props;
  return (
    <section className="ml-card" data-testid={testId}>
      <div className="ml-state-row">
        <span className="ml-state-icon ml-muted">
          <StateIcon kind="not_found" size="md" />
        </span>
        <div className="ml-state-body">
          <h2 className="ml-card-title">{title}</h2>
          <p className="ml-state-message" style={{ color: "var(--ml-ink-secondary)" }}>
            {message} (Path: <code>{pathname}</code>)
          </p>
          <div className="ml-state-actions">
            <AppLink to="/studio" className="ml-btn ml-btn-sm">
              Management Studio Overview
            </AppLink>
            <AppLink to="/portal" className="ml-btn ml-btn-sm">
              Model Service Portal
            </AppLink>
            <AppLink to="/operations" className="ml-btn ml-btn-sm">
              Platform Operations
            </AppLink>
          </div>
        </div>
      </div>
    </section>
  );
}

export function PlannedFeatureNotice(props: {
  readonly label: string;
  readonly pathPattern: string;
  readonly targetWorkPackage: string;
  readonly summary: string;
}) {
  const { label, pathPattern, targetWorkPackage, summary } = props;
  return (
    <section className="ml-card" data-testid="planned-feature-state">
      <div className="ml-state-row">
        <span className="ml-state-icon ml-muted">
          <StateIcon kind="planned" size="md" />
        </span>
        <div className="ml-state-body">
          <h2 className="ml-card-title">{label} — Not Yet Implemented</h2>
          <p className="ml-state-message" style={{ color: "var(--ml-ink-secondary)" }}>
            {summary}
          </p>
          <p className="ml-state-meta">
            Route <code>{pathPattern}</code> is reserved in the application route inventory for{" "}
            <code>{targetWorkPackage}</code> (Business Feature Integration) and is intentionally not
            presented as a functional page in FE-PR04.
          </p>
          <div className="ml-state-actions">
            <AppLink to="/studio" className="ml-btn ml-btn-sm">
              Return to Management Studio Overview
            </AppLink>
          </div>
        </div>
      </div>
    </section>
  );
}
