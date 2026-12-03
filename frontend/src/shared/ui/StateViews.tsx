/**
 * Shared presentation states (Loading, Empty, Error, Forbidden, Unavailable, NotFound,
 * PlannedFeatureNotice) and sanitized DiagnosticReference (FE04-T04).
 *
 * Preserves semantic distinction between Empty, Forbidden (403), Unavailable (502/503/504/404-profile),
 * and Invalid responses. Never displays raw bearer tokens or unredacted sensitive payloads.
 */

import { useState, type ReactNode } from "react";

import { AppLink } from "../../app/router";
import { buildSanitizedDiagnosticSummary } from "../diagnostics/diagnostics";
import type { ApiFailure } from "../errors/apiFailure";
import { Button } from "./Button";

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
  const [copied, setCopied] = useState(false);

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

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(safeSummary).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1_500);
      });
    }
  };

  return (
    <div
      data-testid="diagnostic-reference"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        marginTop: 6,
        fontSize: 12,
        color: "var(--ml-ink-secondary)",
        flexWrap: "wrap",
      }}
    >
      <code>{safeSummary}</code>
      {requestId && (
        <Button size="sm" variant="ghost" onClick={handleCopy} aria-label="Copy diagnostic reference">
          {copied ? "Copied" : "Copy Reference"}
        </Button>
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
      {message}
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
    <div role="status" className="ml-notice" data-testid={testId}>
      <strong>{title}</strong>
      {description && <p style={{ margin: "4px 0 0 0", color: "var(--ml-ink-secondary)" }}>{description}</p>}
      {action && <div style={{ marginTop: 8 }}>{action}</div>}
    </div>
  );
}

export function ErrorState(props: {
  readonly title?: string;
  readonly message: string;
  readonly failure?: ApiFailure | null | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly testId?: string;
}) {
  const { title = "Request Error", message, failure, onRetry, testId = "error-state" } = props;
  return (
    <div role="alert" className="ml-notice ml-notice-danger" data-testid={testId}>
      <div>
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
      {onRetry && (
        <div style={{ marginTop: 8 }}>
          <Button size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}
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
      <h2 style={{ margin: "0 0 6px 0", fontSize: 16 }}>{title}</h2>
      <p style={{ margin: "0 0 8px 0" }}>{message}</p>
      <p style={{ margin: "0 0 8px 0", fontSize: 12 }}>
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
      <div style={{ marginTop: 10 }}>
        <AppLink to={fallbackTo} className="ml-btn ml-btn-sm">
          {fallbackLabel}
        </AppLink>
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
      <h2 style={{ margin: "0 0 6px 0", fontSize: 16 }}>{title}</h2>
      <p style={{ margin: "0 0 8px 0" }}>{message}</p>
      {failure && (
        <DiagnosticReference
          requestId={failure.requestId}
          code={failure.code}
          status={failure.status}
          service={failure.service}
        />
      )}
      {onRetry && (
        <div style={{ marginTop: 8 }}>
          <Button size="sm" onClick={onRetry}>
            Retry Check
          </Button>
        </div>
      )}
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
      <h2 className="ml-card-title">{title}</h2>
      <p style={{ margin: "0 0 10px 0", color: "var(--ml-ink-secondary)" }}>
        {message} (Path: <code>{pathname}</code>)
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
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
      <h2 className="ml-card-title">{label} — Not Yet Implemented</h2>
      <p style={{ margin: "0 0 8px 0", color: "var(--ml-ink-secondary)" }}>{summary}</p>
      <p style={{ margin: "0 0 12px 0", fontSize: 12, color: "var(--ml-ink-muted)" }}>
        Route <code>{pathPattern}</code> is reserved in the application route inventory for{" "}
        <code>{targetWorkPackage}</code> (Business Feature Integration) and is intentionally not
        presented as a functional page in FE-PR04.
      </p>
      <AppLink to="/studio" className="ml-btn ml-btn-sm">
        Return to Management Studio Overview
      </AppLink>
    </section>
  );
}
