/**
 * FE07-T04: Explicit Ingestion Job Submission Form with session-scoped durable recovery lifecycle
 * (hardened for B2-F01, B2-F04, R01-A & R01-B; consolidated onto shared mutation lock and scoped
 * cache invalidation primitives in AH-PR03).
 *
 * Enforces:
 * - Narrowing-only optional extraction limits (`max_bytes`, `max_records`, `timeout_seconds`)
 *   against both hard backend bounds and the selected approved source's configured budget.
 * - Single-outstanding-intent policy (R01-A): blocks distinct new submissions while another
 *   source or request has an unresolved admission outcome; never silently overwrites a preserved
 *   `Idempotency-Key` and canonical payload.
 * - Preserves intentional request identity BEFORE dispatch in the volatile session-scoped
 *   `IngestionRecoveryStore` (R01-B) so Clear Selection, pagination, source switches, and full
 *   route navigation away & back NEVER silently discard an in-flight or ambiguous admission.
 * - Shared synchronous double-submit lock (`InFlightMutationGuard`): only the currently owned
 *   request token may update completion state or release the submission lock (`finally` fenced).
 * - Session-epoch-fenced cache invalidation (`invalidateProtectedScopes` with
 *   `PROTECTED_RESOURCE_SCOPES.ingestionJobs`) isolated from HTTP 202 admission classification.
 * - Strict session/tenant/principal isolation via `SessionManager` lifecycle hooks (zero browser
 *   storage persistence).
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type {
  AvailableSourceItem,
  IngestionJobMetadataResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { InFlightMutationGuard } from "../../shared/mutation/mutationSafety";
import {
  invalidateProtectedScopes,
  PROTECTED_RESOURCE_SCOPES,
} from "../../shared/query/queryConventions";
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
  ForbiddenState,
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
import {
  useIngestionRecoveryRecord,
  type UnresolvedIngestionSubmission,
} from "./ingestionRecoveryStore";

export type { UnresolvedIngestionSubmission };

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
  readonly onJobAdmitted?: (job: IngestionJobMetadataResponse, requestId: string | null) => void;
  /**
   * Invoked when `POST /mgmt/api/v1/ingestion/jobs` returns HTTP 403 FORBIDDEN so the parent
   * page can synchronously hide protected source/recovery UI and require re-authorization
   * while preserving any existing ambiguous admission record in volatile session memory.
   */
  readonly onAuthorizationDenied?: (failure: ApiFailure) => void;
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
    onJobAdmitted,
    onAuthorizationDenied,
  } = props;
  const principal = session.principal;

  const sourceKey = makeSourceKey(source);
  const sessionScopeKey = `${session.epoch}::${principal?.tenant_id ?? ""}::${principal?.user_id ?? ""}`;
  const approvedLimits = useMemo(() => extractApprovedSourceLimits(source), [source]);

  const { store: recoveryStore, record: outstandingRecord } = useIngestionRecoveryRecord(
    runtime.sessionManager,
    session,
  );

  // Ambiguous recovery record belonging to THIS source vs ANOTHER source (R01-A).
  const matchingAmbiguous =
    outstandingRecord !== null &&
    outstandingRecord.status === "ambiguous" &&
    outstandingRecord.sourceKey === sourceKey
      ? outstandingRecord
      : null;
  const blockingOtherUnresolved =
    outstandingRecord !== null && outstandingRecord.sourceKey !== sourceKey
      ? outstandingRecord
      : null;
  const ambiguousIntent: IdempotentSubmissionIntent | null = matchingAmbiguous?.intent ?? null;

  const [draft, setDraft] = useState<IngestionLimitDraft>(
    () => matchingAmbiguous?.draft ?? EMPTY_DRAFT,
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>(
    () => matchingAmbiguous?.intent.idempotencyKey ?? generateIngestionIdempotencyKey(),
  );
  const [submitting, setSubmitting] = useState(false);
  const [admitted, setAdmitted] = useState<{
    readonly job: IngestionJobMetadataResponse;
    readonly requestId: string | null;
    readonly replayedOriginalKey: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(
    () => matchingAmbiguous?.failure ?? null,
  );
  const [submitAuthDenied, setSubmitAuthDenied] = useState<ApiFailure | null>(null);
  const [abandonDialogOpen, setAbandonDialogOpen] = useState(false);

  // Per-mutation ownership refs (B2-F01 / R01-A / R01-B), reusing shared InFlightMutationGuard.
  const mutationGuardRef = useRef<InFlightMutationGuard>(new InFlightMutationGuard());
  const activeRecordIdRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const epochRef = useRef<number>(session.epoch);
  const sessionScopeRef = useRef<string>(sessionScopeKey);
  const prevSessionScopeRef = useRef<string>(sessionScopeKey);
  const prevSourceKeyRef = useRef<string>(sourceKey);
  const recoveryStoreRef = useRef(recoveryStore);

  epochRef.current = session.epoch;
  sessionScopeRef.current = sessionScopeKey;
  recoveryStoreRef.current = recoveryStore;

  // Track mount status across React <StrictMode> replay.
  // R01-B: If the form unmounts while a request is in flight (Clear Selection, pagination,
  // or navigating away) within the SAME active session, abort the browser HTTP request AND
  // preserve the in-flight record as "ambiguous" in the session-scoped recovery store so
  // its original Idempotency-Key and canonical payload are NEVER silently lost.
  // If the session itself ended (logout / epoch rotation), the recovery store clears itself.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const interruptedRecordId = activeRecordIdRef.current;
      abortRef.current?.abort();
      abortRef.current = null;
      mutationGuardRef.current.resetOnSessionEnd();
      activeRecordIdRef.current = null;
      if (interruptedRecordId !== null) {
        recoveryStoreRef.current.markAmbiguous(
          interruptedRecordId,
          "UI transition or navigation occurred while HTTP submission was in flight. Aborting the browser request does not prove the backend did not durably admit an ingestion job.",
          null,
        );
      }
    };
  }, []);

  // Strict session/tenant/principal isolation: epoch or identity transitions immediately abort
  // and clear local form state (recoveryStore clears itself synchronously via SessionManager).
  useEffect(() => {
    if (prevSessionScopeRef.current === sessionScopeKey) {
      return;
    }
    prevSessionScopeRef.current = sessionScopeKey;
    prevSourceKeyRef.current = sourceKey;
    abortRef.current?.abort();
    abortRef.current = null;
    mutationGuardRef.current.resetOnSessionEnd();
    activeRecordIdRef.current = null;
    setSubmitting(false);
    setDraft(EMPTY_DRAFT);
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAdmitted(null);
    setFailure(null);
    setSubmitAuthDenied(null);
    setAbandonDialogOpen(false);
  }, [sessionScopeKey, sourceKey]);

  // Source transitions within the SAME authenticated session NEVER silently discard an active or
  // unresolved ambiguous admission (B2-F01 / R01-A / R01-B).
  useEffect(() => {
    if (prevSourceKeyRef.current === sourceKey) {
      return;
    }
    prevSourceKeyRef.current = sourceKey;

    if (mutationGuardRef.current.isLocked && activeRecordIdRef.current !== null) {
      const interruptedRecordId = activeRecordIdRef.current;
      abortRef.current?.abort();
      abortRef.current = null;
      mutationGuardRef.current.resetOnSessionEnd();
      activeRecordIdRef.current = null;
      setSubmitting(false);
      recoveryStoreRef.current.markAmbiguous(
        interruptedRecordId,
        "Source selection changed while HTTP submission was in flight. Aborting the browser request does not prove the backend did not durably admit an ingestion job.",
        null,
      );
    }

    const currentRecord = recoveryStoreRef.current.getSnapshot();
    if (
      currentRecord !== null &&
      currentRecord.status === "ambiguous" &&
      currentRecord.sourceKey === sourceKey
    ) {
      setDraft(currentRecord.draft);
      setIdempotencyKey(currentRecord.intent.idempotencyKey);
      setFailure(currentRecord.failure);
    } else {
      setDraft(EMPTY_DRAFT);
      setIdempotencyKey(generateIngestionIdempotencyKey());
      setFailure(null);
    }
    setAdmitted(null);
    setAbandonDialogOpen(false);
  }, [sourceKey]);

  // Keep key synchronized when matching ambiguous recovery is active for this source.
  useEffect(() => {
    if (matchingAmbiguous) {
      setIdempotencyKey(matchingAmbiguous.intent.idempotencyKey);
    }
  }, [matchingAmbiguous]);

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
    if (mutationGuardRef.current.isLocked) return;
    if (matchingAmbiguous) {
      recoveryStore.abandonExplicitly();
    }
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAdmitted(null);
    setFailure(null);
    setAbandonDialogOpen(false);
  };

  const executeSubmission = async (useAmbiguousOriginalKey: boolean) => {
    if (mutationGuardRef.current.isLocked || !validation.valid || !currentAuthority) {
      return;
    }
    // R01-A: Single-outstanding-intent policy — never start a distinct submission while another
    // source or request holds an unresolved admission record.
    if (blockingOtherUnresolved !== null) {
      return;
    }
    if (useAmbiguousOriginalKey) {
      if (!ambiguousIntent || !replayDecision?.allowed) {
        return;
      }
    } else {
      if (ambiguousIntent !== null || !allowNewSubmission) {
        return;
      }
    }

    const mutationToken = mutationGuardRef.current.tryAcquire();
    if (mutationToken === null) {
      return;
    }

    const submittingEpoch = session.epoch;
    const submittingScope = sessionScopeKey;
    let controller: AbortController | null = null;

    try {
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

      // Preserve intentional request identity BEFORE dispatch in volatile session-scoped store (R01-B).
      const recordId = recoveryStore.beginSubmission({
        source,
        sourceKey,
        draft,
        intent,
      });
      if (recordId === null) {
        return;
      }

      activeRecordIdRef.current = recordId;
      controller = new AbortController();
      abortRef.current = controller;
      setSubmitting(true);
      setFailure(null);

      const activeController = controller;
      const isStillOwned = () =>
        mountedRef.current &&
        mutationGuardRef.current.activeToken === mutationToken &&
        epochRef.current === submittingEpoch &&
        sessionScopeRef.current === submittingScope &&
        !activeController.signal.aborted;

      let response: {
        readonly data: IngestionJobMetadataResponse;
        readonly requestId: string | null;
      };
      try {
        response = await runtime.managementClient.submitIngestionJob(
          validation.payload,
          keyToSend,
          { signal: activeController.signal },
        );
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
          recoveryStore.markAmbiguous(
            recordId,
            isPostAdmissionValidation
              ? `HTTP ${normalized.status} reached the backend, but response validation failed (${normalized.code ?? "INVALID_RESPONSE"}). A durable job may already have been admitted; the original Idempotency-Key is preserved for safe recovery.`
              : "The backend admission result could not be confirmed (timeout or transient failure). The original Idempotency-Key and exact payload are preserved for safe recovery.",
            normalized,
          );
          activeRecordIdRef.current = null;
        } else if (useAmbiguousOriginalKey) {
          // A rejected same-key recovery request (e.g. HTTP 403 checked before idempotency lookup,
          // HTTP 429 capacity/rate rejection, or other non-authoritative failure) does NOT prove
          // the original ambiguous submission failed to create a durable job. Preserve the exact
          // original Idempotency-Key and canonical payload until authoritative 202 recovery,
          // explicit confirmed abandonment, or session termination.
          const recoveryRejectedReason =
            normalized.status === 403
              ? "Recovery request was rejected with HTTP 403 before the backend could verify the original admission record. The original Idempotency-Key and canonical payload remain preserved; re-verify authorization before attempting recovery again."
              : normalized.status === 429
                ? "Recovery request was rejected with HTTP 429 without resolving the original ambiguous admission. The original Idempotency-Key and canonical payload remain preserved for later same-key recovery or explicit abandonment."
                : `Recovery request was rejected (${normalized.status !== null ? `HTTP ${normalized.status}` : (normalized.code ?? "request error")}) without authoritatively resolving the original ambiguous admission. The original Idempotency-Key and canonical payload remain preserved.`;
          recoveryStore.markAmbiguous(recordId, recoveryRejectedReason, normalized);
          activeRecordIdRef.current = null;
          if (normalized.status === 403) {
            setSubmitAuthDenied(normalized);
            onAuthorizationDenied?.(normalized);
          }
        } else {
          // Initial submission definitive rejection (400/403/404/409/422/429 or pre-dispatch URL rejection).
          // For 409 conflict, keep the conflicting key visible locally without auto-regenerating.
          recoveryStore.resolveRecord(recordId);
          activeRecordIdRef.current = null;
          if (normalized.status === 403) {
            setSubmitAuthDenied(normalized);
            onAuthorizationDenied?.(normalized);
          }
        }
        return;
      }

      if (!isStillOwned()) {
        return;
      }
      recoveryStore.resolveRecord(recordId);
      activeRecordIdRef.current = null;
      setSubmitAuthDenied(null);
      setAdmitted({
        job: response.data,
        requestId: response.requestId,
        replayedOriginalKey: useAmbiguousOriginalKey,
      });

      // Targeted, session-epoch-fenced cache invalidation via shared query conventions.
      // Isolated from HTTP admission error handling so local invalidation or callback errors
      // never misclassify a confirmed HTTP 202 admission as a failed backend operation.
      if (principal) {
        void invalidateProtectedScopes({
          queryCache: runtime.queryCache,
          initiatingEpoch: submittingEpoch,
          principal,
          targets: [PROTECTED_RESOURCE_SCOPES.ingestionJobs],
        }).catch(() => undefined);
      }
      try {
        onJobAdmitted?.(response.data, response.requestId);
      } catch {
        // Preserve confirmed HTTP 202 admission even if a parent callback throws locally.
      }
    } finally {
      // Strictly fenced lock release: an older aborted/stale mutation can NEVER unlock a newer one.
      if (mutationGuardRef.current.release(mutationToken)) {
        if (controller !== null && abortRef.current === controller) {
          abortRef.current = null;
        }
        activeRecordIdRef.current = null;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitAuthDenied !== null) {
      return;
    }
    void executeSubmission(ambiguousIntent !== null);
  };

  if (submitAuthDenied !== null) {
    return (
      <section
        className="ml-card"
        style={{ marginTop: 16 }}
        data-testid="ingestion-submit-section"
      >
        <ForbiddenState
          title="Ingestion Submission Restricted"
          message={submitAuthDenied.message}
          failure={submitAuthDenied}
          fallbackTo="/studio"
          fallbackLabel="Return to Studio Overview"
          testId="ingestion-submit-forbidden"
        />
      </section>
    );
  }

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

      {/* R01-A: Single-outstanding-intent block when another source has an unresolved admission */}
      {blockingOtherUnresolved && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ marginBottom: 12 }}
          data-testid="ingestion-blocked-by-other-unresolved"
        >
          <strong>New Submission Blocked (Single Outstanding Intent):</strong>{" "}
          <code>{blockingOtherUnresolved.sourceKey}</code> currently has an unresolved ingestion
          admission under <code>Idempotency-Key</code>{" "}
          <code>{blockingOtherUnresolved.intent.idempotencyKey}</code>. Recover or explicitly
          abandon that unresolved admission before submitting a distinct request for{" "}
          <code>{sourceKey}</code>.
        </div>
      )}

      {!allowNewSubmission && !ambiguousIntent && !blockingOtherUnresolved && (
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
              disabled={submitting || admitted !== null || blockingOtherUnresolved !== null}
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
              disabled={submitting || admitted !== null || blockingOtherUnresolved !== null}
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
              disabled={submitting || admitted !== null || blockingOtherUnresolved !== null}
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
        {ambiguousIntent && matchingAmbiguous && (
          <div
            className="ml-notice ml-notice-warn"
            style={{ marginTop: 12 }}
            data-testid="ingestion-ambiguous-recovery"
          >
            <strong>Ambiguous Admission Outcome:</strong> {matchingAmbiguous.reason} Preserved{" "}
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
                  disabled={
                    submitting || !validation.valid || keyBlockedByDrift || isIdempotencyConflict
                  }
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
                    !allowNewSubmission ||
                    blockingOtherUnresolved !== null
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
