/**
 * FE07-T04: Explicit Ingestion Job Submission Form with durable Idempotency-Key safety.
 *
 * Enforces:
 * - Narrowing-only optional extraction limits (`max_bytes`, `max_records`, `timeout_seconds`)
 *   against both hard backend bounds and the selected approved source's configured budget.
 * - Synchronous in-flight submission lock preventing concurrent duplicate requests.
 * - Stable `Idempotency-Key` preservation across ambiguous failures (`outcome === "unknown"`),
 *   using shared `createIdempotentSubmissionIntent` / `evaluateIdempotentReplay` so unchanged
 *   requests can be recovered explicitly with the original key while changed requests cannot
 *   silently reuse it.
 * - Explicit `409 IDEMPOTENCY_CONFLICT` and `400 SOURCE_REJECTED` handling without automatic
 *   key regeneration or source substitution.
 * - Truthful HTTP 202 admission semantics (admitted !== completed; preallocated snapshot_id !== published).
 * - Session-epoch fencing and unmount abort cleanup.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  AvailableSourceItem,
  IngestionJobMetadataResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  createIdempotentSubmissionIntent,
  evaluateIdempotentReplay,
  type IdempotentSubmissionIntent,
  type ReplayAuthorityContext,
} from "../../shared/retry/retryPolicy";
import { Button, DiagnosticReference, FieldPrimitive, StatusIndicator } from "../../shared/ui";
import {
  extractApprovedSourceLimits,
  formatByteCount,
  generateIngestionIdempotencyKey,
  INGESTION_LIMIT_BOUNDS,
  validateIngestionSubmitDraft,
  type IngestionLimitDraft,
} from "./ingestionDomain";

export interface IngestionSubmitFormProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly source: AvailableSourceItem;
  readonly onJobAdmitted?: (job: IngestionJobMetadataResponse, requestId: string | null) => void;
}

const EMPTY_DRAFT: IngestionLimitDraft = {
  maxBytes: "",
  maxRecords: "",
  timeoutSeconds: "",
};

export function IngestionSubmitForm(props: IngestionSubmitFormProps) {
  const { runtime, session, source, onJobAdmitted } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const sourceKey = `${source.source_id}@${source.version}`;
  const approvedLimits = useMemo(() => extractApprovedSourceLimits(source), [source]);

  const [draft, setDraft] = useState<IngestionLimitDraft>(EMPTY_DRAFT);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    generateIngestionIdempotencyKey(),
  );
  const [ambiguousIntent, setAmbiguousIntent] = useState<IdempotentSubmissionIntent | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [admitted, setAdmitted] = useState<{
    readonly job: IngestionJobMetadataResponse;
    readonly requestId: string | null;
    readonly replayedOriginalKey: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const epochRef = useRef<number>(session.epoch);
  epochRef.current = session.epoch;

  // Reset form state and abort any active request when selected source or session epoch changes.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    setSubmitting(false);
    setDraft(EMPTY_DRAFT);
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAmbiguousIntent(null);
    setAdmitted(null);
    setFailure(null);
  }, [sourceKey, session.epoch, principal?.tenant_id, principal?.user_id]);

  // Abort on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const validation = useMemo(
    () => validateIngestionSubmitDraft(source, draft),
    [source, draft],
  );

  const currentAuthority: ReplayAuthorityContext | null = useMemo(() => {
    if (session.status !== "authenticated" || !principal) {
      return null;
    }
    return {
      sessionEpoch: session.epoch,
      tenantId: principal.tenant_id,
      actorId: principal.user_id,
    };
  }, [session.status, session.epoch, principal]);

  const replayDecision = useMemo(() => {
    if (!ambiguousIntent || !currentAuthority || !validation.valid) {
      return null;
    }
    return evaluateIdempotentReplay(
      ambiguousIntent,
      currentAuthority,
      validation.canonicalPayload,
    );
  }, [ambiguousIntent, currentAuthority, validation]);

  const keyBlockedByDrift =
    ambiguousIntent !== null &&
    replayDecision !== null &&
    !replayDecision.allowed;

  const isIdempotencyConflict =
    failure !== null && (failure.status === 409 || failure.code === "IDEMPOTENCY_CONFLICT");

  const startFreshSubmission = () => {
    if (inFlightRef.current) return;
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAmbiguousIntent(null);
    setAdmitted(null);
    setFailure(null);
  };

  const executeSubmission = async (useAmbiguousOriginalKey: boolean) => {
    if (inFlightRef.current || !validation.valid || !currentAuthority) {
      return;
    }
    if (useAmbiguousOriginalKey) {
      if (!ambiguousIntent || !replayDecision?.allowed) {
        return;
      }
    } else if (ambiguousIntent !== null) {
      // Never submit an edited or unrecovered request while an ambiguous intent holds the key.
      return;
    }

    const keyToSend = useAmbiguousOriginalKey
      ? ambiguousIntent!.idempotencyKey
      : idempotencyKey;
    const intent =
      useAmbiguousOriginalKey && ambiguousIntent
        ? ambiguousIntent
        : createIdempotentSubmissionIntent(
            "ingestion.submit",
            currentAuthority,
            keyToSend,
            validation.canonicalPayload,
          );

    const submittingEpoch = session.epoch;
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    setSubmitting(true);
    setFailure(null);

    try {
      const response = await runtime.managementClient.submitIngestionJob(
        validation.payload,
        keyToSend,
        { signal: controller.signal },
      );
      // Fence late response if session ended or rotated while in flight.
      if (epochRef.current !== submittingEpoch || controller.signal.aborted) {
        return;
      }
      setAmbiguousIntent(null);
      setAdmitted({
        job: response.data,
        requestId: response.requestId,
        replayedOriginalKey: useAmbiguousOriginalKey,
      });
      // Invalidate ingestion-jobs list for this session epoch only.
      runtime.queryCache.runIfEpochCurrent(submittingEpoch, (client) => {
        if (principal) {
          void client.invalidateQueries({
            queryKey: [
              "protected",
              CONTRACT_BUILD_METADATA.deployment_profile,
              submittingEpoch,
              principal.tenant_id,
              principal.user_id,
              "management",
              "ingestion-jobs",
            ],
          });
        }
      });
      // Also notify QueryClient if tests pass a custom QueryClientProvider.
      if (principal) {
        void queryClient.invalidateQueries({
          queryKey: [
            "protected",
            CONTRACT_BUILD_METADATA.deployment_profile,
            submittingEpoch,
            principal.tenant_id,
            principal.user_id,
            "management",
            "ingestion-jobs",
          ],
        });
      }
      onJobAdmitted?.(response.data, response.requestId);
    } catch (error) {
      if (epochRef.current !== submittingEpoch || controller.signal.aborted) {
        return;
      }
      const normalized = normalizeApiFailure(error, {
        service: "management",
        operationKind: "mutation",
      });
      setFailure(normalized);
      if (normalized.outcome === "unknown") {
        // Retain exact original key and canonical payload for explicit recovery.
        setAmbiguousIntent(intent);
      } else if (normalized.status === 409) {
        // Keep the conflicting key visible and do NOT silently regenerate it.
        setAmbiguousIntent(null);
      } else {
        // Definitive rejection (400/403/404/422/429): clear ambiguous state; key remains visible.
        setAmbiguousIntent(null);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void executeSubmission(ambiguousIntent !== null);
  };

  return (
    <section
      className="ml-card"
      style={{ marginTop: 16 }}
      data-testid="ingestion-submit-section"
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 8,
        }}
      >
        <h2 className="ml-card-title" style={{ margin: 0 }}>
          Submit Durable Ingestion Job
        </h2>
        <StatusIndicator
          label="Explicit Mutation · Zero Auto-Retry"
          tone="info"
          testId="ingestion-submit-policy-badge"
        />
      </div>

      <p className="ml-muted" style={{ fontSize: 13, marginTop: 0 }}>
        Submits <code>POST /mgmt/api/v1/ingestion/jobs</code> for{" "}
        <code>
          {source.source_id}@{source.version}
        </code>
        . Optional extraction limits may only <strong>narrow</strong> the approved source budget;
        leaving a field blank uses the approved source budget. Note that extraction{" "}
        <code>max_bytes</code> (up to 128 MiB) is distinct from the HTTP request-body limit (
        {formatByteCount(INGESTION_LIMIT_BOUNDS.HTTP_BODY_LIMIT_BYTES)}).
      </p>

      <form onSubmit={handleSubmit} noValidate data-testid="ingestion-submit-form">
        <div className="ml-grid-3">
          <FieldPrimitive
            id="ingest-max-bytes"
            label="Optional max_bytes (narrower)"
            hint={
              approvedLimits.max_bytes !== null
                ? `Approved ceiling: ${formatByteCount(approvedLimits.max_bytes)}`
                : "Hard ceiling: 128 MiB"
            }
            error={!validation.valid ? (validation.errors.maxBytes ?? null) : null}
          >
            <input
              id="ingest-max-bytes"
              className="ml-input"
              inputMode="numeric"
              placeholder={
                approvedLimits.max_bytes !== null ? String(approvedLimits.max_bytes) : ""
              }
              value={draft.maxBytes}
              disabled={submitting || admitted !== null}
              onChange={(e) => setDraft((prev) => ({ ...prev, maxBytes: e.target.value }))}
              data-testid="ingestion-input-max-bytes"
            />
          </FieldPrimitive>

          <FieldPrimitive
            id="ingest-max-records"
            label="Optional max_records (narrower)"
            hint={
              approvedLimits.max_records !== null
                ? `Approved ceiling: ${approvedLimits.max_records.toLocaleString("en-US")}`
                : "Hard ceiling: 1,000,000"
            }
            error={!validation.valid ? (validation.errors.maxRecords ?? null) : null}
          >
            <input
              id="ingest-max-records"
              className="ml-input"
              inputMode="numeric"
              placeholder={
                approvedLimits.max_records !== null ? String(approvedLimits.max_records) : ""
              }
              value={draft.maxRecords}
              disabled={submitting || admitted !== null}
              onChange={(e) => setDraft((prev) => ({ ...prev, maxRecords: e.target.value }))}
              data-testid="ingestion-input-max-records"
            />
          </FieldPrimitive>

          <FieldPrimitive
            id="ingest-timeout-seconds"
            label="Optional timeout_seconds (narrower)"
            hint={
              approvedLimits.timeout_seconds !== null
                ? `Approved ceiling: ${approvedLimits.timeout_seconds}s`
                : "Hard ceiling: 300s"
            }
            error={!validation.valid ? (validation.errors.timeoutSeconds ?? null) : null}
          >
            <input
              id="ingest-timeout-seconds"
              className="ml-input"
              inputMode="decimal"
              placeholder={
                approvedLimits.timeout_seconds !== null
                  ? String(approvedLimits.timeout_seconds)
                  : ""
              }
              value={draft.timeoutSeconds}
              disabled={submitting || admitted !== null}
              onChange={(e) => setDraft((prev) => ({ ...prev, timeoutSeconds: e.target.value }))}
              data-testid="ingestion-input-timeout-seconds"
            />
          </FieldPrimitive>
        </div>

        <div
          style={{
            marginTop: 12,
            padding: 10,
            border: "1px solid var(--ml-border-subtle)",
            borderRadius: "var(--ml-radius-sm)",
            background: "var(--ml-bg-subtle)",
          }}
          data-testid="ingestion-request-preview"
        >
          <div style={{ fontSize: 12, marginBottom: 6 }}>
            <strong>Idempotency-Key: </strong>
            <code data-testid="ingestion-idempotency-key">
              {ambiguousIntent ? ambiguousIntent.idempotencyKey : idempotencyKey}
            </code>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
            Reviewable Request Body Preview
          </div>
          <pre
            style={{
              margin: 0,
              fontSize: 12,
              overflowX: "auto",
            }}
            data-testid="ingestion-request-preview-json"
          >
            {validation.valid
              ? JSON.stringify(validation.payload, null, 2)
              : "// Fix validation errors above to preview a valid submission payload."}
          </pre>
        </div>

        {/* Ambiguous failure recovery guidance */}
        {ambiguousIntent && (
          <div
            className="ml-notice ml-notice-warn"
            style={{ marginTop: 12 }}
            data-testid="ingestion-ambiguous-recovery"
          >
            <strong>Ambiguous Admission Outcome:</strong> The backend admission result could not be
            confirmed (timeout or transient failure). The original{" "}
            <code>Idempotency-Key</code> (<code>{ambiguousIntent.idempotencyKey}</code>) and exact
            payload have been preserved so you can safely recover the existing accepted job without
            creating a duplicate.
            {keyBlockedByDrift && replayDecision && !replayDecision.allowed && (
              <div style={{ marginTop: 6 }} data-testid="ingestion-key-drift-notice">
                <strong>Payload Changed:</strong> {replayDecision.reason} Revert your changes to
                recover with the original key, or click <em>Start Fresh Submission (New Key)</em>{" "}
                for a distinct new submission.
              </div>
            )}
          </div>
        )}

        {/* Failure panel */}
        {failure && (
          <div
            className="ml-notice ml-notice-danger"
            style={{ marginTop: 12 }}
            role="alert"
            data-testid={
              isIdempotencyConflict
                ? "ingestion-idempotency-conflict"
                : "ingestion-submit-error"
            }
          >
            <div>
              <strong>
                {isIdempotencyConflict
                  ? "Idempotency Conflict (HTTP 409)"
                  : failure.status === 400 && failure.code === "SOURCE_REJECTED"
                    ? "Approved Source No Longer Eligible (Backend Rejected)"
                    : "Ingestion Submission Failed"}
                :
              </strong>{" "}
              {failure.message}
            </div>
            {failure.status === 400 && failure.code === "SOURCE_REJECTED" && (
              <div style={{ marginTop: 4, fontSize: 12 }}>
                The backend revalidated source admission and rejected this source version. No other
                source was substituted automatically.
              </div>
            )}
            {isIdempotencyConflict && (
              <div style={{ marginTop: 4, fontSize: 12 }}>
                This <code>Idempotency-Key</code> was already bound to a different request payload.
                Start a distinct new submission with a new key if you intend to submit a different
                request.
              </div>
            )}
            <DiagnosticReference
              requestId={failure.requestId}
              code={failure.code}
              status={failure.status}
              service={failure.service}
            />
          </div>
        )}

        {/* HTTP 202 Admitted panel */}
        {admitted && (
          <div
            className="ml-notice ml-notice-info"
            style={{ marginTop: 12 }}
            data-testid="ingestion-submit-admitted"
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <StatusIndicator label={`Admitted · ${admitted.job.state}`} tone="info" />
              {admitted.replayedOriginalKey && (
                <StatusIndicator label="Recovered via Original Idempotency-Key" tone="ok" />
              )}
            </div>
            <p style={{ margin: "4px 0", fontSize: 13 }}>
              <strong>HTTP 202 Accepted means durable job admission, not ingestion completion.</strong>{" "}
              Preallocated snapshot ID <code>{admitted.job.snapshot_id}</code> is{" "}
              <strong>not yet published</strong> until the job reaches <code>PUBLISHED</code> and
              the authoritative job result is read.
            </p>
            <dl className="ml-dl" style={{ marginTop: 8 }}>
              <dt>Durable Job ID</dt>
              <dd>
                <code data-testid="admitted-job-id">{admitted.job.job_id}</code>
              </dd>
              <dt>Observed State</dt>
              <dd>
                <code data-testid="admitted-job-state">{admitted.job.state}</code>
              </dd>
              <dt>Preallocated Snapshot ID</dt>
              <dd>
                <code>{admitted.job.snapshot_id}</code>{" "}
                <span className="ml-muted">(not published until PUBLISHED)</span>
              </dd>
            </dl>
            <DiagnosticReference requestId={admitted.requestId} status={202} service="management" />
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <AppLink
                to={`/studio/ingestion/jobs/${admitted.job.job_id}`}
                className="ml-btn ml-btn-primary"
                data-testid="admitted-inspect-job-link"
              >
                Inspect &amp; Observe Job
              </AppLink>
              <Button
                onClick={startFreshSubmission}
                data-testid="ingestion-start-another-button"
              >
                New Distinct Submission
              </Button>
            </div>
          </div>
        )}

        {/* Action controls */}
        {!admitted && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 14 }}>
            {ambiguousIntent ? (
              <>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={submitting || !validation.valid || keyBlockedByDrift}
                  data-testid="ingestion-retry-same-key-button"
                >
                  {submitting
                    ? "Recovering Submission..."
                    : "Retry Same Request with Original Key"}
                </Button>
                <Button
                  disabled={submitting}
                  onClick={startFreshSubmission}
                  data-testid="ingestion-new-key-button"
                >
                  Start Fresh Submission (New Key)
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={submitting || !validation.valid || isIdempotencyConflict}
                  data-testid="ingestion-submit-button"
                >
                  {submitting ? "Submitting Ingestion..." : "Submit Ingestion"}
                </Button>
                {isIdempotencyConflict && (
                  <Button
                    disabled={submitting}
                    onClick={startFreshSubmission}
                    data-testid="ingestion-new-key-button"
                  >
                    Start Fresh Submission (New Key)
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </form>
    </section>
  );
}
