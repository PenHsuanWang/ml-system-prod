/**
 * FE07-T04: Explicit Ingestion Job Submission Form with mutation ownership fencing and durable
 * Idempotency-Key recovery (hardened for B2-F01 & B2-F04).
 *
 * Enforces:
 * - Narrowing-only optional extraction limits (`max_bytes`, `max_records`, `timeout_seconds`)
 *   against both hard backend bounds and the selected approved source's configured budget.
 * - Monotonic per-mutation ownership token (`activeMutationIdRef`): only the currently owned
 *   request may update completion state or release the submission lock (`finally` fenced).
 * - Preserves the exact original `Idempotency-Key` and canonical payload in volatile session
 *   memory whenever admission remains uncertain (timeout, 5xx, network, post-admission response/URL
 *   validation failure, or source transition while a request is in flight).
 * - Never silently discards an unresolved ambiguous admission on source transition; abandoning
 *   recovery requires explicit user confirmation explaining that a backend job may already exist.
 * - Clears all volatile state immediately on session epoch, tenant, or principal change.
 * - Zero browser storage persistence (`localStorage` / `sessionStorage` / `IndexedDB`).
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
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  FieldPrimitive,
  StatusIndicator,
} from "../../shared/ui";
import {
  extractApprovedSourceLimits,
  formatByteCount,
  generateIngestionIdempotencyKey,
  INGESTION_LIMIT_BOUNDS,
  validateIngestionSubmitDraft,
  type IngestionLimitDraft,
} from "./ingestionDomain";

export interface UnresolvedIngestionSubmission {
  readonly source: AvailableSourceItem;
  readonly sourceKey: string;
  readonly draft: IngestionLimitDraft;
  readonly intent: IdempotentSubmissionIntent;
  readonly reason: string;
  readonly failure: ApiFailure | null;
}

export interface IngestionSubmitFormProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly source: AvailableSourceItem;
  /**
   * False during temporary discovery failures when current source admission is unverified.
   * Blocks new submissions while preserving explicit same-key recovery for an existing
   * unresolved ambiguous admission (B2-F01 / B2-F02).
   */
  readonly allowNewSubmission?: boolean;
  /** Optional volatile session-scoped unresolved submission lifted by parent page. */
  readonly unresolvedSubmission?: UnresolvedIngestionSubmission | null;
  readonly onUnresolvedSubmissionChange?: (next: UnresolvedIngestionSubmission | null) => void;
  readonly onJobAdmitted?: (job: IngestionJobMetadataResponse, requestId: string | null) => void;
}

const EMPTY_DRAFT: IngestionLimitDraft = {
  maxBytes: "",
  maxRecords: "",
  timeoutSeconds: "",
};

function makeSourceKey(source: Pick<AvailableSourceItem, "source_id" | "version">): string {
  return `${source.source_id}@${source.version}`;
}

export function IngestionSubmitForm(props: IngestionSubmitFormProps) {
  const {
    runtime,
    session,
    source,
    allowNewSubmission = true,
    unresolvedSubmission: externalUnresolved,
    onUnresolvedSubmissionChange,
    onJobAdmitted,
  } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const sourceKey = makeSourceKey(source);
  const sessionScopeKey = `${session.epoch}::${principal?.tenant_id ?? ""}::${principal?.user_id ?? ""}`;
  const approvedLimits = useMemo(() => extractApprovedSourceLimits(source), [source]);

  const [internalUnresolved, setInternalUnresolved] =
    useState<UnresolvedIngestionSubmission | null>(null);
  const isExternallyManaged = onUnresolvedSubmissionChange !== undefined;
  const unresolved = isExternallyManaged ? (externalUnresolved ?? null) : internalUnresolved;
  const setUnresolved = (next: UnresolvedIngestionSubmission | null) => {
    if (isExternallyManaged) {
      onUnresolvedSubmissionChange(next);
    } else {
      setInternalUnresolved(next);
    }
  };

  const matchingUnresolved =
    unresolved !== null && unresolved.sourceKey === sourceKey ? unresolved : null;
  const ambiguousIntent: IdempotentSubmissionIntent | null = matchingUnresolved?.intent ?? null;

  const [draft, setDraft] = useState<IngestionLimitDraft>(
    () => matchingUnresolved?.draft ?? EMPTY_DRAFT,
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>(
    () => matchingUnresolved?.intent.idempotencyKey ?? generateIngestionIdempotencyKey(),
  );
  const [submitting, setSubmitting] = useState(false);
  const [admitted, setAdmitted] = useState<{
    readonly job: IngestionJobMetadataResponse;
    readonly requestId: string | null;
    readonly replayedOriginalKey: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(
    () => matchingUnresolved?.failure ?? null,
  );
  const [abandonDialogOpen, setAbandonDialogOpen] = useState(false);

  // Per-mutation ownership refs (B2-F01): only the currently owned mutationId may release the lock
  // or write completion state. Late settled/aborted requests cannot release a newer request's lock.
  const nextMutationIdRef = useRef<number>(0);
  const activeMutationIdRef = useRef<number | null>(null);
  const activeAttemptRef = useRef<{
    readonly source: AvailableSourceItem;
    readonly sourceKey: string;
    readonly draft: IngestionLimitDraft;
    readonly intent: IdempotentSubmissionIntent;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const epochRef = useRef<number>(session.epoch);
  const sessionScopeRef = useRef<string>(sessionScopeKey);
  const prevSessionScopeRef = useRef<string>(sessionScopeKey);
  const prevSourceKeyRef = useRef<string>(sourceKey);
  const unresolvedRef = useRef<UnresolvedIngestionSubmission | null>(unresolved);
  const setUnresolvedRef = useRef(setUnresolved);

  epochRef.current = session.epoch;
  sessionScopeRef.current = sessionScopeKey;
  unresolvedRef.current = unresolved;
  setUnresolvedRef.current = setUnresolved;

  // Track mount status across React <StrictMode> replay.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      activeMutationIdRef.current = null;
      activeAttemptRef.current = null;
    };
  }, []);

  // Strict session/tenant/principal isolation: epoch or identity transitions immediately abort and
  // discard all volatile submission/recovery state.
  useEffect(() => {
    if (prevSessionScopeRef.current === sessionScopeKey) {
      return;
    }
    prevSessionScopeRef.current = sessionScopeKey;
    prevSourceKeyRef.current = sourceKey;
    abortRef.current?.abort();
    abortRef.current = null;
    activeMutationIdRef.current = null;
    activeAttemptRef.current = null;
    setSubmitting(false);
    setDraft(EMPTY_DRAFT);
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setUnresolvedRef.current(null);
    setAdmitted(null);
    setFailure(null);
    setAbandonDialogOpen(false);
  }, [sessionScopeKey, sourceKey]);

  // Source transitions within the SAME authenticated session NEVER silently discard an active or
  // unresolved ambiguous admission (B2-F01).
  useEffect(() => {
    if (prevSourceKeyRef.current === sourceKey) {
      return;
    }
    prevSourceKeyRef.current = sourceKey;

    // If a submission for the previous source was still in flight, abort the frontend HTTP request
    // (fencing its late completion via activeMutationIdRef) AND record it as an unresolved ambiguous
    // admission because aborting in the browser does not prove the backend did not admit the job.
    if (activeMutationIdRef.current !== null && activeAttemptRef.current !== null) {
      const interrupted = activeAttemptRef.current;
      abortRef.current?.abort();
      abortRef.current = null;
      activeMutationIdRef.current = null;
      activeAttemptRef.current = null;
      setSubmitting(false);
      setUnresolvedRef.current({
        source: interrupted.source,
        sourceKey: interrupted.sourceKey,
        draft: interrupted.draft,
        intent: interrupted.intent,
        reason:
          "Source selection changed while HTTP submission was in flight. Aborting the browser request does not prove the backend did not durably admit an ingestion job.",
        failure: null,
      });
    }

    const existingForNext =
      unresolvedRef.current !== null && unresolvedRef.current.sourceKey === sourceKey
        ? unresolvedRef.current
        : null;

    if (existingForNext) {
      setDraft(existingForNext.draft);
      setIdempotencyKey(existingForNext.intent.idempotencyKey);
      setFailure(existingForNext.failure);
    } else {
      setDraft(EMPTY_DRAFT);
      setIdempotencyKey(generateIngestionIdempotencyKey());
      setFailure(null);
    }
    setAdmitted(null);
    setAbandonDialogOpen(false);
  }, [sourceKey]);

  // Synchronize draft & key if parent restores an unresolved recovery for this source.
  useEffect(() => {
    if (matchingUnresolved) {
      setIdempotencyKey(matchingUnresolved.intent.idempotencyKey);
    }
  }, [matchingUnresolved]);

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
    if (activeMutationIdRef.current !== null) return;
    setIdempotencyKey(generateIngestionIdempotencyKey());
    if (matchingUnresolved) {
      setUnresolved(null);
    }
    setAdmitted(null);
    setFailure(null);
    setAbandonDialogOpen(false);
  };

  const executeSubmission = async (useAmbiguousOriginalKey: boolean) => {
    if (activeMutationIdRef.current !== null || !validation.valid || !currentAuthority) {
      return;
    }
    if (useAmbiguousOriginalKey) {
      if (!ambiguousIntent || !replayDecision?.allowed) {
        return;
      }
    } else {
      if (ambiguousIntent !== null || !allowNewSubmission) {
        // Never submit while an unresolved intent holds this source's key or while source admission is unverified.
        return;
      }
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

    const mutationId = nextMutationIdRef.current + 1;
    nextMutationIdRef.current = mutationId;
    activeMutationIdRef.current = mutationId;

    const submittingEpoch = session.epoch;
    const submittingScope = sessionScopeKey;
    const submittingSource = source;
    const submittingSourceKey = sourceKey;
    const submittingDraft = draft;

    const controller = new AbortController();
    abortRef.current = controller;
    activeAttemptRef.current = {
      source: submittingSource,
      sourceKey: submittingSourceKey,
      draft: submittingDraft,
      intent,
    };
    setSubmitting(true);
    setFailure(null);

    const isStillOwned = () =>
      mountedRef.current &&
      activeMutationIdRef.current === mutationId &&
      epochRef.current === submittingEpoch &&
      sessionScopeRef.current === submittingScope &&
      !controller.signal.aborted;

    try {
      const response = await runtime.managementClient.submitIngestionJob(
        validation.payload,
        keyToSend,
        { signal: controller.signal },
      );
      if (!isStillOwned()) {
        return;
      }
      if (unresolvedRef.current?.sourceKey === submittingSourceKey) {
        setUnresolved(null);
      }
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
      if (!isStillOwned()) {
        return;
      }
      const normalized = normalizeApiFailure(error, {
        service: "management",
        operationKind: "mutation",
      });
      setFailure(normalized);
      if (normalized.outcome === "unknown") {
        // Retain exact original key and canonical payload across timeouts, 5xx, network errors,
        // AND post-admission response/URL validation failures (B2-F01 & B2-F04).
        const isPostAdmissionValidation =
          normalized.causeKind === "invalid_response" &&
          normalized.status !== null &&
          normalized.status >= 200 &&
          normalized.status < 300;
        setUnresolved({
          source: submittingSource,
          sourceKey: submittingSourceKey,
          draft: submittingDraft,
          intent,
          reason: isPostAdmissionValidation
            ? `HTTP ${normalized.status} reached the backend, but response validation failed (${normalized.code ?? "INVALID_RESPONSE"}). A durable job may already have been admitted; the original Idempotency-Key is preserved for safe recovery.`
            : "The backend admission result could not be confirmed (timeout or transient failure). The original Idempotency-Key and exact payload are preserved for safe recovery.",
          failure: normalized,
        });
      } else if (normalized.status === 409) {
        // Keep the conflicting key visible and do NOT silently regenerate it.
        if (unresolvedRef.current?.sourceKey === submittingSourceKey) {
          setUnresolved(null);
        }
      } else {
        // Definitive rejection (400/403/404/422/429 or pre-dispatch URL rejection).
        if (unresolvedRef.current?.sourceKey === submittingSourceKey) {
          setUnresolved(null);
        }
      }
    } finally {
      // Strictly fenced lock release: an older aborted/stale mutation can NEVER unlock a newer one.
      if (activeMutationIdRef.current === mutationId) {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        activeMutationIdRef.current = null;
        activeAttemptRef.current = null;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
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

      {!allowNewSubmission && !ambiguousIntent && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ marginBottom: 12 }}
          data-testid="ingestion-submit-unverified-blocked"
        >
          <strong>New Submission Paused:</strong> Current approved-source discovery is temporarily
          unavailable, so this source&apos;s current admission has not been re-verified. Refresh
          Approved Data Sources before starting a new submission.
        </div>
      )}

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
        {ambiguousIntent && matchingUnresolved && (
          <div
            className="ml-notice ml-notice-warn"
            style={{ marginTop: 12 }}
            data-testid="ingestion-ambiguous-recovery"
          >
            <strong>Ambiguous Admission Outcome:</strong> {matchingUnresolved.reason} Preserved{" "}
            <code>Idempotency-Key</code>: <code>{ambiguousIntent.idempotencyKey}</code>.
            {keyBlockedByDrift && replayDecision && !replayDecision.allowed && (
              <div style={{ marginTop: 6 }} data-testid="ingestion-key-drift-notice">
                <strong>Payload Changed:</strong> {replayDecision.reason} Revert your changes to
                recover with the original key, or explicitly abandon recovery to start a new
                submission (a backend job may already exist for the original key).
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
                    : failure.outcome === "unknown" &&
                        failure.causeKind === "invalid_response" &&
                        failure.status !== null &&
                        failure.status >= 200 &&
                        failure.status < 300
                      ? "Post-Admission Response Validation Failed (Admission Uncertain)"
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
                  onClick={() => setAbandonDialogOpen(true)}
                  data-testid="ingestion-abandon-recovery-button"
                >
                  Abandon Recovery &amp; Start New Key
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={
                    submitting ||
                    !validation.valid ||
                    isIdempotencyConflict ||
                    !allowNewSubmission
                  }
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

      <ConfirmDialog
        open={abandonDialogOpen}
        title="Abandon Unresolved Admission Recovery?"
        description="A durable ingestion job may already have been admitted on the backend under the preserved Idempotency-Key. Abandoning recovery discards this key and starts a new distinct submission key without checking or cancelling any backend job. Inspect Ingestion Jobs if you are unsure."
        confirmLabel="Abandon Recovery & Generate New Key"
        cancelLabel="Keep Preserved Key"
        destructive
        onConfirm={startFreshSubmission}
        onCancel={() => setAbandonDialogOpen(false)}
      />
    </section>
  );
}
