/**
 * UX-PR05 + FE07-T04: Explicit Ingestion Job Submission three-step wizard (Configure -> Review ->
 * Submit & Observe) with session-scoped durable recovery lifecycle.
 *
 * Single stable owner of submission state across all three wizard steps:
 * - Never remounts or recreates `InFlightMutationGuard` during wizard step transitions.
 * - Narrowing-only optional extraction limits (`max_bytes`, `max_records`, `timeout_seconds`)
 *   validated exclusively via `validateIngestionSubmitDraft()`.
 * - Explicit Review confirmation fingerprint (`reviewedConfirmation`) invalidated automatically
 *   if source identity, approved limits, draft values, or session authority change before dispatch.
 * - Accidental Enter submission blocked on Steps 1 and 2 (`wizardStep !== 3`).
 * - Single-outstanding-intent policy (R01-A) and volatile session-scoped `IngestionRecoveryStore`
 *   (R01-B) preserved verbatim.
 * - Session-epoch-fenced cache invalidation (`invalidateProtectedScopes`) isolated from HTTP 202
 *   admission classification.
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
  type StatusTone,
} from "../../shared/ui";
import { IngestionAdmissionRecovery } from "./IngestionAdmissionRecovery";
import {
  extractApprovedSourceLimits,
  formatByteCount,
  generateIngestionIdempotencyKey,
  INGESTION_LIMIT_BOUNDS,
  validateIngestionSubmitDraft,
  type IngestionLimitDraft,
} from "./ingestionDomain";
import "./ingestionExperience.css";
import {
  useIngestionRecoveryRecord,
  type UnresolvedIngestionSubmission,
} from "./ingestionRecoveryStore";
import { IngestionRequestReview } from "./IngestionRequestReview";

export type { UnresolvedIngestionSubmission };

export type IngestionWizardStep = 1 | 2 | 3;

export interface IngestionSubmitFormProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly source: AvailableSourceItem;
  /**
   * False when no fresh authorized page contains this source version.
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

interface ReviewedConfirmation {
  readonly sourceKey: string;
  readonly canonicalPayload: string;
  readonly limitsSignature: string;
  readonly sessionScopeKey: string;
}

function makeSourceKey(source: Pick<AvailableSourceItem, "source_id" | "version">): string {
  return `${source.source_id}@${source.version}`;
}

function hasCustomDraftValues(draft: IngestionLimitDraft | null | undefined): boolean {
  if (!draft) return false;
  return (
    draft.maxBytes.trim() !== "" ||
    draft.maxRecords.trim() !== "" ||
    draft.timeoutSeconds.trim() !== ""
  );
}

const WIZARD_STEPS: readonly { readonly step: IngestionWizardStep; readonly label: string }[] = [
  { step: 1, label: "Configure" },
  { step: 2, label: "Review" },
  { step: 3, label: "Submit & Observe" },
];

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
  const limitsSignature = useMemo(() => JSON.stringify(approvedLimits), [approvedLimits]);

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

  const [wizardStep, setWizardStep] = useState<IngestionWizardStep>(() =>
    matchingAmbiguous ? 3 : 1,
  );
  const [limitMode, setLimitMode] = useState<"defaults" | "custom">(() =>
    hasCustomDraftValues(matchingAmbiguous?.draft) ? "custom" : "defaults",
  );
  const [draft, setDraft] = useState<IngestionLimitDraft>(
    () => matchingAmbiguous?.draft ?? EMPTY_DRAFT,
  );
  const [reviewedConfirmation, setReviewedConfirmation] = useState<ReviewedConfirmation | null>(
    null,
  );
  const [idempotencyKey, setIdempotencyKey] = useState<string>(
    () => matchingAmbiguous?.intent.idempotencyKey ?? generateIngestionIdempotencyKey(),
  );
  const [submissionMode, setSubmissionMode] = useState<"new" | "recovery" | null>(null);
  const submitting = submissionMode !== null;
  const displayedRecovery =
    matchingAmbiguous ??
    (submissionMode === "recovery" && outstandingRecord?.sourceKey === sourceKey
      ? outstandingRecord
      : null);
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
  // Fence repeat submit events even between an HTTP settlement and the next React commit.
  const settledKeyRef = useRef<string | null>(null);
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

  // Preserve in-flight submission as ambiguous on same-session unmount (R01-B).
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

  // Strict session/tenant/principal isolation.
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
    setSubmissionMode(null);
    setWizardStep(1);
    setLimitMode("defaults");
    setDraft(EMPTY_DRAFT);
    setReviewedConfirmation(null);
    settledKeyRef.current = null;
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAdmitted(null);
    setFailure(null);
    setSubmitAuthDenied(null);
    setAbandonDialogOpen(false);
  }, [sessionScopeKey, sourceKey]);

  // Source transitions within the same session preserve active/unresolved recovery (R01-A / R01-B).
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
      setSubmissionMode(null);
      recoveryStoreRef.current.markAmbiguous(
        interruptedRecordId,
        "Source selection changed while HTTP submission was in flight. Aborting the browser request does not prove the backend did not durably admit an ingestion job.",
        null,
      );
    }

    settledKeyRef.current = null;
    const currentRecord = recoveryStoreRef.current.getSnapshot();
    if (
      currentRecord !== null &&
      currentRecord.status === "ambiguous" &&
      currentRecord.sourceKey === sourceKey
    ) {
      setDraft(currentRecord.draft);
      setLimitMode(hasCustomDraftValues(currentRecord.draft) ? "custom" : "defaults");
      setIdempotencyKey(currentRecord.intent.idempotencyKey);
      setFailure(currentRecord.failure);
      setWizardStep(3);
    } else {
      setDraft(EMPTY_DRAFT);
      setLimitMode("defaults");
      setIdempotencyKey(generateIngestionIdempotencyKey());
      setFailure(null);
      setWizardStep(1);
    }
    setReviewedConfirmation(null);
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

  // UX05-T05 (ING-20): Confirm that the reviewed payload, source, limits, and session still match.
  const isReviewCurrent =
    validation.valid &&
    reviewedConfirmation !== null &&
    reviewedConfirmation.sourceKey === sourceKey &&
    reviewedConfirmation.canonicalPayload === validation.canonicalPayload &&
    reviewedConfirmation.limitsSignature === limitsSignature &&
    reviewedConfirmation.sessionScopeKey === sessionScopeKey;

  const handleSelectLimitMode = (mode: "defaults" | "custom") => {
    if (submitting || admitted !== null || blockingOtherUnresolved !== null) {
      return;
    }
    setLimitMode(mode);
    if (mode === "defaults") {
      setDraft(EMPTY_DRAFT);
    }
    setReviewedConfirmation(null);
  };

  const handleDraftFieldChange = (field: keyof IngestionLimitDraft, value: string) => {
    setDraft((prev) => ({ ...prev, [field]: value }));
    setReviewedConfirmation(null);
  };

  const handleAdvanceFromConfigure = () => {
    if (!validation.valid || blockingOtherUnresolved !== null) {
      return;
    }
    setWizardStep(2);
  };

  const handleAdvanceFromReview = () => {
    if (!validation.valid || blockingOtherUnresolved !== null) {
      return;
    }
    setReviewedConfirmation({
      sourceKey,
      canonicalPayload: validation.canonicalPayload,
      limitsSignature,
      sessionScopeKey,
    });
    setWizardStep(3);
  };

  const handleRestorePreservedDraft = () => {
    if (!matchingAmbiguous || submitting) return;
    setDraft(matchingAmbiguous.draft);
    setLimitMode(hasCustomDraftValues(matchingAmbiguous.draft) ? "custom" : "defaults");
  };

  const startFreshSubmission = () => {
    if (mutationGuardRef.current.isLocked) return;
    if (matchingAmbiguous) {
      recoveryStore.abandonExplicitly();
    }
    settledKeyRef.current = null;
    setIdempotencyKey(generateIngestionIdempotencyKey());
    setAdmitted(null);
    setFailure(null);
    setReviewedConfirmation(null);
    setAbandonDialogOpen(false);
    setWizardStep(1);
  };

  const canDispatch =
    wizardStep === 3 &&
    admitted === null &&
    !submitting &&
    !isIdempotencyConflict &&
    submitAuthDenied === null &&
    validation.valid &&
    currentAuthority !== null &&
    blockingOtherUnresolved === null;
  const canSubmitNew =
    canDispatch && ambiguousIntent === null && allowNewSubmission && isReviewCurrent;
  const canReplay = canDispatch && ambiguousIntent !== null && replayDecision?.allowed === true;

  const executeSubmission = async () => {
    const keyToSend = ambiguousIntent?.idempotencyKey ?? idempotencyKey;
    if (
      !mountedRef.current ||
      mutationGuardRef.current.isLocked ||
      settledKeyRef.current === keyToSend ||
      !validation.valid ||
      !currentAuthority ||
      (!canSubmitNew && !canReplay)
    ) {
      return;
    }
    const useAmbiguousOriginalKey = ambiguousIntent !== null;

    const mutationToken = mutationGuardRef.current.tryAcquire();
    if (mutationToken === null) {
      return;
    }

    const submittingEpoch = session.epoch;
    const submittingScope = sessionScopeKey;
    let controller: AbortController | null = null;

    try {
      const intent =
        ambiguousIntent ??
        createIdempotentSubmissionIntent(
          "ingestion.submit",
          currentAuthority,
          keyToSend,
          validation.canonicalPayload,
        );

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
      setSubmissionMode(useAmbiguousOriginalKey ? "recovery" : "new");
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
        if (normalized.status === 409 || normalized.code === "IDEMPOTENCY_CONFLICT") {
          settledKeyRef.current = keyToSend;
        }
        setFailure(normalized);
        if (normalized.outcome === "unknown") {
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
      settledKeyRef.current = keyToSend;
      recoveryStore.resolveRecord(recordId);
      activeRecordIdRef.current = null;
      setSubmitAuthDenied(null);
      setAdmitted({
        job: response.data,
        requestId: response.requestId,
        replayedOriginalKey: useAmbiguousOriginalKey,
      });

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
      if (mutationGuardRef.current.release(mutationToken)) {
        if (controller !== null && abortRef.current === controller) {
          abortRef.current = null;
        }
        activeRecordIdRef.current = null;
        if (mountedRef.current) {
          setSubmissionMode(null);
        }
      }
    }
  };

  // UX05-T03 (ING-21): Never allow Enter or form submit on Steps 1 or 2 to dispatch ingestion.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void executeSubmission();
  };

  // Derive concise admission status indicator for Step 3 (UX05-T06)
  const admissionBadge: { readonly label: string; readonly tone: StatusTone } = submitting
    ? { label: "Submitting", tone: "info" }
    : admitted
      ? { label: "Job admitted", tone: "ok" }
      : ambiguousIntent
        ? { label: "Admission not confirmed", tone: "warn" }
        : isIdempotencyConflict
          ? { label: "Conflict requiring explicit resolution", tone: "danger" }
          : failure
            ? { label: "Request rejected", tone: "danger" }
            : !allowNewSubmission
              ? { label: "Source admission unverified", tone: "warn" }
              : !isReviewCurrent
                ? { label: "Review required", tone: "warn" }
                : { label: "Ready to submit", tone: "neutral" };

  if (submitAuthDenied !== null) {
    return (
      <section className="ml-ing-wizard-card" data-testid="ingestion-submit-section">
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
    <section className="ml-ing-wizard-card" data-testid="ingestion-submit-section">
      {/* Three-step wizard progress indicator (UX05-T03 — never color alone) */}
      <nav aria-label="Ingestion wizard steps">
        <ol className="ml-ing-stepper" data-testid="ingestion-wizard-step" data-step={wizardStep}>
          {WIZARD_STEPS.map(({ step, label }) => {
            const isCurrent = wizardStep === step;
            const isCompleted = wizardStep > step || (step === 3 && admitted !== null);
            return (
              <li
                key={step}
                className="ml-ing-step-item"
                aria-current={isCurrent ? "step" : undefined}
                data-step-state={isCurrent ? "current" : isCompleted ? "completed" : "upcoming"}
              >
                <span className="ml-ing-step-num" aria-hidden="true">
                  {isCompleted && !isCurrent ? "✓" : step}
                </span>
                <span>
                  Step {step}: {label}
                  {isCurrent ? " (Current)" : isCompleted ? " (Done)" : ""}
                </span>
              </li>
            );
          })}
        </ol>
      </nav>

      {/* R01-A: Single-outstanding-intent block when another source has an unresolved admission */}
      {blockingOtherUnresolved && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ marginBottom: 12 }}
          role="status"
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

      {!allowNewSubmission && !displayedRecovery && !admitted && !blockingOtherUnresolved && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ marginBottom: 12 }}
          role="status"
          data-testid="ingestion-submit-unverified-blocked"
        >
          <strong>New Submission Paused:</strong> This version needs to appear on a fresh approved
          sources page before you can submit a new request.
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate data-testid="ingestion-submit-form">
        {/* STEP 1: CONFIGURE EXTRACTION LIMITS (UX05-T04) */}
        {wizardStep === 1 && (
          <div data-testid="ingestion-step-configure">
            <div className="ml-ing-step-heading-row">
              <h2 className="ml-ing-step-title">1. Configure Extraction Limits</h2>
              <StatusIndicator
                label="Explicit Mutation · Zero Auto-Retry"
                tone="info"
                testId="ingestion-submit-policy-badge"
              />
            </div>
            <p className="ml-muted" style={{ fontSize: 13, marginTop: 0 }}>
              Use the approved extraction limits for <code>{sourceKey}</code>, or specify narrower
              optional limits. Extraction <code>max_bytes</code> (up to 128 MiB) is distinct from
              the HTTP request-body limit (
              {formatByteCount(INGESTION_LIMIT_BOUNDS.HTTP_BODY_LIMIT_BYTES)}), and{" "}
              <code>max_line_bytes</code> is read-only source configuration.
            </p>

            <div className="ml-ing-mode-group" role="radiogroup" aria-label="Extraction limit mode">
              <label
                className="ml-ing-mode-option"
                data-selected={limitMode === "defaults" ? "true" : "false"}
              >
                <input
                  type="radio"
                  name="ingestion-limit-mode"
                  value="defaults"
                  checked={limitMode === "defaults"}
                  disabled={submitting || admitted !== null || blockingOtherUnresolved !== null}
                  onChange={() => handleSelectLimitMode("defaults")}
                  data-testid="ingestion-limits-mode-defaults"
                />
                <span>
                  <span className="ml-ing-mode-title">Use approved source limits</span>
                  <span className="ml-ing-mode-desc">
                    Omit optional override fields so backend applies the approved source budget.
                  </span>
                </span>
              </label>

              <label
                className="ml-ing-mode-option"
                data-selected={limitMode === "custom" ? "true" : "false"}
              >
                <input
                  type="radio"
                  name="ingestion-limit-mode"
                  value="custom"
                  checked={limitMode === "custom"}
                  disabled={submitting || admitted !== null || blockingOtherUnresolved !== null}
                  onChange={() => handleSelectLimitMode("custom")}
                  data-testid="ingestion-limits-mode-custom"
                />
                <span>
                  <span className="ml-ing-mode-title">Specify tighter limits</span>
                  <span className="ml-ing-mode-desc">
                    Optionally narrow max bytes, max records, or timeout below the approved ceiling.
                  </span>
                </span>
              </label>
            </div>

            {limitMode === "custom" && (
              <div className="ml-grid-3" data-testid="ingestion-custom-limits-fields">
                <FieldPrimitive
                  id="ingest-max-bytes"
                  label="Optional max_bytes (narrower)"
                  hint={
                    approvedLimits.max_bytes !== null
                      ? `Approved ceiling: ${formatByteCount(approvedLimits.max_bytes)}`
                      : "Approved limit unknown · Hard ceiling: 128 MiB (134,217,728 B)"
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
                    onChange={(e) => handleDraftFieldChange("maxBytes", e.target.value)}
                    data-testid="ingestion-input-max-bytes"
                  />
                </FieldPrimitive>

                <FieldPrimitive
                  id="ingest-max-records"
                  label="Optional max_records (narrower)"
                  hint={
                    approvedLimits.max_records !== null
                      ? `Approved ceiling: ${approvedLimits.max_records.toLocaleString("en-US")}`
                      : "Approved limit unknown · Hard ceiling: 1,000,000"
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
                    onChange={(e) => handleDraftFieldChange("maxRecords", e.target.value)}
                    data-testid="ingestion-input-max-records"
                  />
                </FieldPrimitive>

                <FieldPrimitive
                  id="ingest-timeout-seconds"
                  label="Optional timeout_seconds (narrower)"
                  hint={
                    approvedLimits.timeout_seconds !== null
                      ? `Approved ceiling: ${approvedLimits.timeout_seconds}s`
                      : "Approved limit unknown · Hard ceiling: 300s"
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
                    onChange={(e) => handleDraftFieldChange("timeoutSeconds", e.target.value)}
                    data-testid="ingestion-input-timeout-seconds"
                  />
                </FieldPrimitive>
              </div>
            )}

            <div className="ml-ing-wizard-footer">
              <span className="ml-muted" style={{ fontSize: 12 }}>
                Step navigation validates locally and issues zero backend requests.
              </span>
              <div className="ml-ing-wizard-actions">
                {ambiguousIntent && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setWizardStep(3)}
                    data-testid="ingestion-return-to-recovery"
                  >
                    Return to Admission Recovery
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  disabled={!validation.valid || blockingOtherUnresolved !== null}
                  onClick={handleAdvanceFromConfigure}
                  data-testid="ingestion-wizard-next"
                >
                  Continue to review
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* STEP 2: REVIEW EXACT REQUEST (UX05-T05) */}
        {wizardStep === 2 && (
          <div data-testid="ingestion-step-review">
            <div className="ml-ing-step-heading-row">
              <h2 className="ml-ing-step-title">2. Review Exact Request</h2>
              <StatusIndicator label="Read-Only Review · Not Yet Submitted" tone="neutral" />
            </div>

            {validation.valid ? (
              <IngestionRequestReview
                source={source}
                payload={validation.payload}
                idempotencyKey={ambiguousIntent ? ambiguousIntent.idempotencyKey : idempotencyKey}
                isRecoveryReplay={ambiguousIntent !== null}
              />
            ) : (
              <div className="ml-notice ml-notice-danger" role="alert">
                Draft limits are no longer valid against the latest observed source metadata. Return
                to Step 1 to resolve field errors before continuing.
              </div>
            )}

            <div className="ml-ing-wizard-footer">
              <Button
                type="button"
                onClick={() => setWizardStep(1)}
                data-testid="ingestion-wizard-back"
              >
                Back to configure
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={!validation.valid || blockingOtherUnresolved !== null}
                onClick={handleAdvanceFromReview}
                data-testid="ingestion-wizard-next"
              >
                Continue to submit
              </Button>
            </div>
          </div>
        )}

        {/* STEP 3: SUBMIT & OBSERVE / RECOVERY (UX05-T06 & UX05-T07) */}
        {wizardStep === 3 && (
          <div data-testid="ingestion-step-submit">
            <div className="ml-ing-step-heading-row">
              <h2 className="ml-ing-step-title">3. Submit &amp; Observe</h2>
              <StatusIndicator
                label={admissionBadge.label}
                tone={admissionBadge.tone}
                testId="ingestion-admission-status-badge"
              />
            </div>

            {/* Review invalidation notice when source limits or draft changed after review (ING-20) */}
            {!admitted && !displayedRecovery && !isReviewCurrent && (
              <div
                className="ml-notice ml-notice-warn"
                style={{ marginBottom: 12 }}
                role="status"
                data-testid="ingestion-review-invalidated"
              >
                <strong>Review Confirmation Required:</strong> The source metadata, extraction
                limits, or session context changed after your previous review. Return to Step 2 to
                review the updated payload before submitting.
              </div>
            )}

            {/* Ready-to-submit compact summary + secondary technical details */}
            {!admitted && !displayedRecovery && validation.valid && (
              <div style={{ marginBottom: 12 }}>
                {canSubmitNew && (
                  <p className="ml-muted" style={{ fontSize: 13, margin: "0 0 8px 0" }}>
                    Ready to submit an explicit durable ingestion job for{" "}
                    <code>{sourceKey}</code>. Clicking <strong>Submit ingestion</strong> sends one{" "}
                    <code>POST /mgmt/api/v1/ingestion/jobs</code> request with zero automatic retries.
                  </p>
                )}
                <details className="ml-ing-tech-details" data-testid="ingestion-technical-details">
                  <summary>Technical Request Details (Idempotency-Key &amp; Payload)</summary>
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    <strong>Idempotency-Key: </strong>
                    <code className="ml-ing-mono-wrap" data-testid="ingestion-idempotency-key">
                      {idempotencyKey}
                    </code>
                  </div>
                  <pre data-testid="ingestion-request-preview-json">
                    {JSON.stringify(validation.payload, null, 2)}
                  </pre>
                </details>
              </div>
            )}

            {/* Uncertain admission recovery panel (UX05-T07) */}
            {!admitted && displayedRecovery && (
              <IngestionAdmissionRecovery
                record={displayedRecovery}
                submitting={submitting}
                canRetrySameKey={canReplay}
                keyBlockedByDrift={keyBlockedByDrift}
                driftReason={
                  replayDecision && !replayDecision.allowed ? replayDecision.reason : null
                }
                onRestorePreservedDraft={handleRestorePreservedDraft}
                onRequestAbandon={() => setAbandonDialogOpen(true)}
              />
            )}

            {/* Failure panel (definitive rejection, 409 conflict, or post-admission validation error) */}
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
                    The backend revalidated source admission and rejected this source version. No
                    other source was substituted automatically.
                  </div>
                )}
                {isIdempotencyConflict && (
                  <div style={{ marginTop: 4, fontSize: 12 }}>
                    This <code>Idempotency-Key</code> was already bound to a different request
                    payload. Start a distinct new submission with a new key if you intend to submit
                    a different request.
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

            {/* HTTP 202 Admitted panel (UX05-T06) */}
            {admitted && (
              <div
                className="ml-notice ml-notice-info"
                style={{ marginTop: 12 }}
                role="status"
                data-testid="ingestion-submit-admitted"
              >
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 8 }}>
                  <StatusIndicator label={`Admitted · ${admitted.job.state}`} tone="info" />
                  {admitted.replayedOriginalKey && (
                    <StatusIndicator label="Recovered via Original Idempotency-Key" tone="ok" />
                  )}
                </div>
                <p style={{ margin: "0 0 10px 0", fontSize: 13 }}>
                  <strong>
                    HTTP 202 Accepted confirms durable job admission, not ingestion completion.
                  </strong>{" "}
                  Preallocated snapshot ID <code>{admitted.job.snapshot_id}</code> is{" "}
                  <strong>not yet published</strong> until backend execution reaches{" "}
                  <code>PUBLISHED</code> and the authoritative job result is read.
                </p>
                <div className="ml-ing-meta-strip">
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Durable Job ID</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code data-testid="admitted-job-id">{admitted.job.job_id}</code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Observed State</span>
                    <span className="ml-ing-meta-value">
                      <code data-testid="admitted-job-state">{admitted.job.state}</code>
                    </span>
                  </div>
                  <div className="ml-ing-meta-item">
                    <span className="ml-ing-meta-label">Approved Source</span>
                    <span className="ml-ing-meta-value ml-ing-mono-wrap">
                      <code>
                        {admitted.job.source_id}@{admitted.job.source_version}
                      </code>
                    </span>
                  </div>
                </div>

                <details className="ml-ing-tech-details" style={{ marginTop: 10 }}>
                  <summary>Admission Technical Details (Request ID &amp; Preallocated Snapshot)</summary>
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    <div>
                      <strong>Preallocated Snapshot ID:</strong>{" "}
                      <code>{admitted.job.snapshot_id}</code>{" "}
                      <span className="ml-muted">(not published until PUBLISHED)</span>
                    </div>
                    <div style={{ marginTop: 4 }}>
                      <strong>Idempotency-Key:</strong>{" "}
                      <code className="ml-ing-mono-wrap">{idempotencyKey}</code>
                    </div>
                  </div>
                  <DiagnosticReference
                    requestId={admitted.requestId}
                    status={202}
                    service="management"
                  />
                </details>

                <div className="ml-ing-wizard-actions" style={{ marginTop: 12 }}>
                  <AppLink
                    to={`/studio/ingestion/jobs/${admitted.job.job_id}`}
                    className="ml-btn ml-btn-primary"
                    data-testid="admitted-inspect-job-link"
                  >
                    Inspect job
                  </AppLink>
                  <Button
                    type="button"
                    disabled={!allowNewSubmission}
                    onClick={startFreshSubmission}
                    data-testid="ingestion-start-another-button"
                  >
                    New distinct submission
                  </Button>
                </div>
              </div>
            )}

            {/* Step 3 Footer Controls */}
            {!admitted && (
              <div className="ml-ing-wizard-footer">
                <Button
                  type="button"
                  disabled={submitting}
                  onClick={() => setWizardStep(displayedRecovery ? 1 : 2)}
                  data-testid="ingestion-wizard-back"
                >
                  {displayedRecovery ? "Inspect limits" : "Back to review"}
                </Button>
                {!displayedRecovery && (
                  <div className="ml-ing-wizard-actions">
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={!canSubmitNew}
                      data-testid="ingestion-submit-button"
                    >
                      {submitting ? "Submitting ingestion..." : "Submit ingestion"}
                    </Button>
                    {isIdempotencyConflict && (
                      <Button
                        type="button"
                        disabled={submitting}
                        onClick={startFreshSubmission}
                        data-testid="ingestion-new-key-button"
                      >
                        Start fresh submission (new key)
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </form>

      <ConfirmDialog
        open={abandonDialogOpen}
        title="Abandon Unresolved Admission Recovery?"
        description="A durable ingestion job may already exist on the backend under the preserved Idempotency-Key. Abandoning recovery does not cancel any backend job, discards the original key and unresolved recovery identity, and a subsequent new submission may create a separate job. Inspect Ingestion Jobs if you are unsure."
        confirmLabel="Abandon Recovery & Generate New Key"
        cancelLabel="Keep Preserved Key"
        destructive
        onConfirm={startFreshSubmission}
        onCancel={() => setAbandonDialogOpen(false)}
      />
    </section>
  );
}
