/**
 * UX05-T05 — Step 2 presentation component: Compact human-readable request review plus secondary
 * expandable canonical JSON & Idempotency-Key technical details.
 *
 * Pure presentation only: consumes the exact validated payload produced by
 * `validateIngestionSubmitDraft()` and never constructs a second payload or dispatches mutations.
 */

import type {
  AvailableSourceItem,
  IngestionSubmitRequestBody,
} from "../../api/management/client";
import {
  extractApprovedSourceLimits,
  formatByteCount,
} from "./ingestionDomain";

export interface IngestionRequestReviewProps {
  readonly source: AvailableSourceItem;
  readonly payload: IngestionSubmitRequestBody;
  readonly idempotencyKey: string;
  readonly isRecoveryReplay: boolean;
}

export function IngestionRequestReview(props: IngestionRequestReviewProps) {
  const { source, payload, idempotencyKey, isRecoveryReplay } = props;
  const approved = extractApprovedSourceLimits(source);

  const hasCustomLimits =
    payload.max_bytes !== undefined ||
    payload.max_records !== undefined ||
    payload.timeout_seconds !== undefined;

  return (
    <div data-testid="ingestion-request-preview">
      <div className="ml-ing-review-grid">
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Approved Source</span>
          <span className="ml-ing-meta-value ml-ing-mono-wrap">
            <code>{payload.source_id}</code>
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Immutable Source Version</span>
          <span className="ml-ing-meta-value ml-ing-mono-wrap">
            <code>{payload.source_version}</code>
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Adapter &amp; Format</span>
          <span className="ml-ing-meta-value">
            <code>{source.adapter_type}</code> · <code>{source.data_format}</code>
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Raw Schema Version</span>
          <span className="ml-ing-meta-value ml-ing-mono-wrap">
            <code>{source.schema_version}</code>
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Requested max_bytes</span>
          <span className="ml-ing-meta-value" data-testid="review-effective-max-bytes">
            {payload.max_bytes !== undefined && payload.max_bytes !== null ? (
              <code>{formatByteCount(payload.max_bytes)}</code>
            ) : (
              <span>
                Approved default (
                <code>{formatByteCount(approved.max_bytes)}</code>; omitted from payload)
              </span>
            )}
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Requested max_records</span>
          <span className="ml-ing-meta-value" data-testid="review-effective-max-records">
            {payload.max_records !== undefined && payload.max_records !== null ? (
              <code>{payload.max_records.toLocaleString("en-US")}</code>
            ) : (
              <span>
                Approved default (
                <code>
                  {approved.max_records !== null
                    ? approved.max_records.toLocaleString("en-US")
                    : "unknown"}
                </code>
                ; omitted from payload)
              </span>
            )}
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Requested timeout_seconds</span>
          <span className="ml-ing-meta-value" data-testid="review-effective-timeout-seconds">
            {payload.timeout_seconds !== undefined && payload.timeout_seconds !== null ? (
              <code>{payload.timeout_seconds}s</code>
            ) : (
              <span>
                Approved default (
                <code>
                  {approved.timeout_seconds !== null ? `${approved.timeout_seconds}s` : "unknown"}
                </code>
                ; omitted from payload)
              </span>
            )}
          </span>
        </div>
        <div className="ml-ing-meta-item">
          <span className="ml-ing-meta-label">Override Mode</span>
          <span className="ml-ing-meta-value">
            {hasCustomLimits ? "Tighter limits requested" : "Approved source defaults"}
          </span>
        </div>
      </div>

      <div className="ml-notice ml-notice-info" style={{ fontSize: 13 }}>
        <strong>Admission is not completion:</strong> Submitting sends an explicit{" "}
        <code>POST /mgmt/api/v1/ingestion/jobs</code> request (zero automatic retries). HTTP 202
        confirms durable job admission only; raw snapshot publication occurs only after backend
        execution reaches <code>PUBLISHED</code>.
      </div>

      <details className="ml-ing-tech-details" data-testid="ingestion-technical-details">
        <summary>
          Technical Request Details ({isRecoveryReplay ? "Preserved Idempotency-Key" : "Canonical Payload & Idempotency-Key"})
        </summary>
        <div style={{ marginTop: 8, fontSize: 12 }}>
          <strong>Idempotency-Key: </strong>
          <code className="ml-ing-mono-wrap" data-testid="ingestion-idempotency-key">
            {idempotencyKey}
          </code>
        </div>
        <pre data-testid="ingestion-request-preview-json">
          {JSON.stringify(payload, null, 2)}
        </pre>
      </details>
    </div>
  );
}
