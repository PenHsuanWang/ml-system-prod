/**
 * UX05-T07 — Uncertain Admission Recovery presentation panel.
 *
 * Pure presentation only: renders the preserved session-scoped ambiguous submission with three
 * explicit operator actions (`Check existing jobs`, `Retry with same key`, `Abandon recovery`),
 * payload drift guidance, and a non-destructive restore control. Never mutates recovery state
 * directly or executes automatic retries.
 */

import { AppLink } from "../../app/router";
import { Button } from "../../shared/ui";
import type { UnresolvedIngestionSubmission } from "./ingestionRecoveryStore";

export interface IngestionAdmissionRecoveryProps {
  readonly record: UnresolvedIngestionSubmission;
  readonly submitting: boolean;
  readonly canRetrySameKey: boolean;
  readonly keyBlockedByDrift: boolean;
  readonly driftReason: string | null;
  readonly onRestorePreservedDraft: () => void;
  readonly onRequestAbandon: () => void;
}

export function IngestionAdmissionRecovery(props: IngestionAdmissionRecoveryProps) {
  const {
    record,
    submitting,
    canRetrySameKey,
    keyBlockedByDrift,
    driftReason,
    onRestorePreservedDraft,
    onRequestAbandon,
  } = props;

  return (
    <div
      className="ml-ing-recovery-panel"
      role="status"
      data-testid="ingestion-ambiguous-recovery"
    >
      <h3 className="ml-ing-recovery-title">Admission not confirmed</h3>
      <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>
        A durable ingestion job may already have been admitted. The original request and{" "}
        <code>Idempotency-Key</code> are preserved in this authenticated session.
      </p>
      <p className="ml-muted" style={{ margin: "0 0 8px 0", fontSize: 12 }}>
        {record.reason}
      </p>

      <div style={{ fontSize: 12, marginBottom: 6 }}>
        <strong>Preserved Source:</strong>{" "}
        <code className="ml-ing-mono-wrap">{record.sourceKey}</code> ·{" "}
        <strong>Idempotency-Key:</strong>{" "}
        <code className="ml-ing-mono-wrap" data-testid="ingestion-idempotency-key">
          {record.intent.idempotencyKey}
        </code>
      </div>

      <details className="ml-ing-tech-details" style={{ marginTop: 8 }}>
        <summary>Preserved Canonical Request Payload</summary>
        <pre data-testid="ingestion-request-preview-json">
          {record.intent.canonicalPayload}
        </pre>
      </details>

      {keyBlockedByDrift && driftReason && (
        <div
          className="ml-notice ml-notice-danger"
          style={{ marginTop: 10, fontSize: 13 }}
          role="alert"
          data-testid="ingestion-key-drift-notice"
        >
          <div>
            <strong>Payload Changed:</strong> {driftReason} Same-key replay is blocked until you
            restore the original request, or explicitly abandon recovery (a backend job may already
            exist under the original key).
          </div>
          <div style={{ marginTop: 8 }}>
            <Button
              size="sm"
              disabled={submitting}
              onClick={onRestorePreservedDraft}
              data-testid="ingestion-restore-preserved-draft"
            >
              Restore preserved request
            </Button>
          </div>
        </div>
      )}

      <div className="ml-ing-recovery-actions">
        <AppLink
          to="/studio/ingestion/jobs"
          className="ml-btn ml-btn-sm"
          data-testid="ingestion-check-existing-jobs"
        >
          Check existing jobs
        </AppLink>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={!canRetrySameKey || submitting}
          data-testid="ingestion-retry-same-key-button"
        >
          {submitting ? "Recovering submission..." : "Retry with same key"}
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={submitting}
          onClick={onRequestAbandon}
          data-testid="ingestion-abandon-recovery-button"
        >
          Abandon recovery
        </Button>
      </div>

      <p className="ml-muted" style={{ margin: "8px 0 0 0", fontSize: 12 }}>
        Tip: In Ingestion Jobs, filter by exact source ID <code>{record.source.source_id}</code>{" "}
        and version <code>{record.source.version}</code>. Viewing jobs does not clear or reconcile
        this preserved key automatically.
      </p>
    </div>
  );
}
