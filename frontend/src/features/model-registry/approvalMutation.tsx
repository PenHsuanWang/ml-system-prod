/**
 * FE10-T07: Shell-mounted non-idempotent approval mutation owner and approval-history
 * reconciliation UI.
 *
 * Uses `useSafeMutation()` with `operation: "model.approve"` (`allowAutoRetry=false`,
 * `usesIdempotencyKey=false`, `idempotencyRetentionMs=null`). Never attaches an invented
 * `Idempotency-Key`, never auto-replays, blocks competing approvals while an ambiguous
 * outcome is unresolved, preserves unresolved intent across ordinary SPA navigation,
 * suppresses protected recovery evidence on authorization loss, and requires fresh
 * authorized approval-history readback before explicit reviewed closure.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  ApprovalEnvironment,
  ModelApprovalRecord,
  ModelApprovalResponse,
} from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { buildScopedProtectedQueryKey, PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  ResourceTable,
  StatusIndicator,
} from "../../shared/ui";
import {
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  utc,
  workspacePage,
  type DatasetWorkspaceProps,
} from "../datasets/workspaceReads";
import {
  classifyApprovalReconciliationCandidate,
  DEFAULT_GOVERNANCE_PAGE_LIMIT,
  hasModelApprovalPermission,
  invalidGovernanceEvidence,
  isValidApprovalCreateResponse,
  isValidApprovalHistoryPage,
} from "./modelGovernanceDomain";

export interface ApprovalMutationIntent {
  readonly bindingId: string;
  readonly registeredName: string;
  readonly modelVersion: string;
  readonly manifestDigest: string;
  readonly bindingDigest: string;
  readonly evaluationId: string;
  readonly reportDigest: string;
  readonly policyVersion: string;
  readonly decision: string;
  readonly environment: ApprovalEnvironment;
  readonly tenantId: string;
  readonly actorId: string;
  readonly knownPreSubmissionApprovalIds: readonly string[];
  readonly preSubmissionWasComplete: boolean;
}

export interface CreatedApprovalRecord {
  readonly intent: ApprovalMutationIntent;
  readonly response: ModelApprovalResponse;
  readonly requestId: string | null;
  readonly observedAtIso: string;
}

function hasModelReadPermission(session: SessionSnapshot): boolean {
  return session.principal?.permissions.some((permission) =>
    permission === "ml.model.read" || permission === "ml:model:read",
  ) ?? false;
}

function preDispatchRejected(status: number, code: string, message: string): TransportError {
  return new TransportError({
    kind: "http_error",
    status,
    requestId: null,
    contentType: null,
    errorCode: code,
    message,
  });
}

export function useModelApprovalMutation(
  props: DatasetWorkspaceProps & { readonly canReadModel: boolean },
) {
  const { runtime, session, canReadModel } = props;
  const canApprove = hasModelApprovalPermission(session);
  const canReadModelRef = useRef(canReadModel);
  const canApproveRef = useRef(canApprove);
  canReadModelRef.current = canReadModel;
  canApproveRef.current = canApprove;

  const [pendingIntent, setPendingIntent] = useState<ApprovalMutationIntent | null>(null);
  const [lastCreated, setLastCreated] = useState<CreatedApprovalRecord | null>(null);
  const [recoveryReviewedSeq, setRecoveryReviewedSeq] = useState<number>(0);
  const activeScopeKey = `${session.epoch}::${session.principal?.tenant_id ?? ""}::${session.principal?.user_id ?? ""}`;
  const lineageConflicts = useMemo(() => new Set<string>(), [activeScopeKey]);
  const prevScopeRef = useRef(activeScopeKey);

  // Clear all in-memory approval intent & creation evidence on session/tenant/principal change.
  useEffect(() => {
    if (prevScopeRef.current !== activeScopeKey) {
      prevScopeRef.current = activeScopeKey;
      setPendingIntent(null);
      setLastCreated(null);
      setRecoveryReviewedSeq(0);
    }
  }, [activeScopeKey]);

  // Mounted at the AuthenticatedShellView level so ordinary SPA navigation preserves unresolved intent.
  const mutation = useSafeMutation<ApprovalMutationIntent, ModelApprovalResponse>({
    session,
    queryCache: runtime.queryCache,
    service: "management",
    operation: "model.approve",
    contextKey: JSON.stringify([session.principal?.tenant_id, session.principal?.user_id]),
    serializePayload: (intent) =>
      JSON.stringify({
        binding_id: intent.bindingId,
        evaluation_id: intent.evaluationId,
        environment: intent.environment,
        report_digest: intent.reportDigest,
        binding_digest: intent.bindingDigest,
      }),
    executeRequest: async (intent, { signal }) => {
      const authority = runtime.sessionManager.getSnapshot();
      const liveCanApprove = hasModelApprovalPermission(authority);
      if (
        signal.aborted ||
        !canReadModelRef.current ||
        !hasModelReadPermission(authority) ||
        !canApproveRef.current ||
        !liveCanApprove ||
        authority.status !== "authenticated" ||
        authority.epoch !== session.epoch ||
        authority.principal?.tenant_id !== intent.tenantId ||
        authority.principal?.user_id !== intent.actorId
      ) {
        throw preDispatchRejected(
          403,
          "MODEL_APPROVAL_ACCESS_REQUIRED",
          "Current model read and ml:model:approve permissions are required before dispatching approval.",
        );
      }
      const response = await runtime.managementClient.approveModelBinding(
        intent.bindingId,
        {
          evaluation_id: intent.evaluationId,
          environment: intent.environment,
        },
        { signal },
      );
      // Verify HTTP 201 response strictly; mismatched identity MUST remain unresolved (B5-V36).
      if (
        !isValidApprovalCreateResponse(response.data, {
          tenantId: intent.tenantId,
          actorId: intent.actorId,
          bindingId: intent.bindingId,
          evaluationId: intent.evaluationId,
          reportDigest: intent.reportDigest,
          bindingDigest: intent.bindingDigest,
          environment: intent.environment,
        })
      ) {
        throw new TransportError({
          kind: "invalid_response",
          status: response.status,
          requestId: response.requestId,
          contentType: response.contentType,
          errorCode: "APPROVAL_IDENTITY_MISMATCH",
          message:
            "HTTP 201 approval response did not match the reviewed binding, evaluation, digests, environment, or principal. Inspect durable approval history before taking further action.",
        });
      }
      return response;
    },
    // Invalidate ONLY model approval collection scopes (never unrelated dataset or training caches).
    invalidationTargets: [scopes.modelApprovals],
  });

  const submitApproval = useCallback(
    async (intent: ApprovalMutationIntent) => {
      if (mutation.busy || mutation.requiresRecovery) {
        return mutation.outcome;
      }
      setPendingIntent(intent);
      const outcome = await mutation.submit(intent);
      const currentSession = runtime.sessionManager.getSnapshot();
      if (!outcome || currentSession.epoch !== session.epoch) {
        return outcome;
      }
      if (outcome.kind === "completed") {
        setLastCreated({
          intent,
          response: outcome.data,
          requestId: outcome.requestId,
          observedAtIso: outcome.observedAtIso,
        });
        setPendingIntent(null);
      } else if (outcome.kind === "rejected") {
        // Definitive pre-dispatch or 4xx rejection: no unresolved ambiguity to retain.
        setPendingIntent(null);
      }
      // If outcome.kind === "ambiguous", keep pendingIntent retained until reviewed closure!
      return outcome;
    },
    [mutation, runtime.sessionManager, session.epoch],
  );

  const closeRecoveryAfterReview = useCallback(
    (reviewedIntent: ApprovalMutationIntent, note: string): boolean => {
      const authority = runtime.sessionManager.getSnapshot();
      if (!mutation.requiresRecovery || pendingIntent !== reviewedIntent || !canReadModelRef.current || !hasModelReadPermission(authority) ||
          authority.status !== "authenticated" || authority.epoch !== session.epoch ||
          authority.principal?.tenant_id !== reviewedIntent.tenantId ||
          authority.principal?.user_id !== reviewedIntent.actorId) {
        return false;
      }
      const trimmed = note.trim();
      if (!trimmed) {
        return false;
      }
      const closed = mutation.resolveAmbiguousOutcome({
        kind: "abandoned_after_review",
        note: trimmed,
      });
      if (closed) {
        setPendingIntent(null);
        setRecoveryReviewedSeq((prev) => prev + 1);
      }
      return closed;
    },
    [mutation, pendingIntent, runtime.sessionManager, session.epoch],
  );

  const dismissNotice = useCallback(() => {
    if (mutation.requiresRecovery) return;
    mutation.reset();
  }, [mutation]);

  return {
    ...mutation,
    canReadModel,
    canApprove,
    pendingIntent,
    lastCreated,
    lineageConflicts,
    recoveryReviewedSeq,
    submitApproval,
    closeRecoveryAfterReview,
    dismissNotice,
    clearLastCreated: () => setLastCreated(null),
  };
}

export type ModelApprovalMutation = ReturnType<typeof useModelApprovalMutation>;

/**
 * Shell-level banner rendered inside `AuthenticatedShellView` so unresolved approval
 * uncertainty stays visible across route transitions and suppresses protected details
 * when authorization is lost (B5-V38 / B5-V39 / B5-V43).
 */
export function ModelApprovalStatusBanner(props: {
  readonly approval: ModelApprovalMutation;
  readonly activePathname: string;
}) {
  const { approval, activePathname } = props;
  const { pendingIntent, outcome } = approval;

  if (approval.busy) {
    return (
      <div className="ml-notice ml-notice-info" role="status" data-testid="approval-submitting-banner">
        Submitting non-idempotent approval request… Duplicate submissions are blocked until this
        request settles.
      </div>
    );
  }

  if (approval.requiresRecovery && pendingIntent) {
    if (!approval.canReadModel) {
      return (
        <section
          className="ml-card"
          role="status"
          style={{ marginBottom: 16 }}
          data-testid="approval-recovery-restricted-banner"
        >
          <h2 className="ml-card-title">Unresolved Model Approval — Access Restricted</h2>
          <p style={{ margin: 0, fontSize: 13 }}>
            An earlier non-idempotent approval request had an uncertain outcome, and protected
            recovery details are hidden because current model-registry authorization is missing.
            Restore authorized access and inspect durable approval history before deciding whether
            to act again.
          </p>
        </section>
      );
    }

    const detailPath = `/studio/models/${pendingIntent.bindingId}`;
    const alreadyOnBinding = activePathname === detailPath;
    return (
      <section
        className="ml-card"
        role="alert"
        style={{ marginBottom: 16, borderLeft: "4px solid var(--ml-warn, #b45309)" }}
        data-testid="approval-unresolved-banner"
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <h2 className="ml-card-title" style={{ margin: 0 }}>
            Unresolved Model Approval Outcome (No Auto-Replay)
          </h2>
          <StatusIndicator label="recovery required" tone="warn" />
        </div>
        <p style={{ margin: "8px 0", fontSize: 13 }}>
          A non-idempotent approval request for{" "}
          <code>
            {pendingIntent.registeredName}@{pendingIntent.modelVersion}
          </code>{" "}
          (binding <code>{pendingIntent.bindingId}</code>, evaluation{" "}
          <code>{pendingIntent.evaluationId}</code>, environment{" "}
          <code>{pendingIntent.environment}</code>) did not return a verified creation response.
          Because approval does not support an <code>Idempotency-Key</code>, repeating the POST
          could create a duplicate approval record. Competing approvals are blocked until you
          inspect fresh durable approval history and explicitly close local recovery.
        </p>
        {outcome.kind === "ambiguous" && (
          <DiagnosticReference
            requestId={outcome.failure.requestId}
            code={outcome.failure.code}
            status={outcome.failure.status}
            service="management"
          />
        )}
        {!alreadyOnBinding && (
          <div style={{ marginTop: 8 }}>
            <AppLink
              to={detailPath}
              className="ml-btn ml-btn-primary"
              data-testid="approval-recovery-open-binding-link"
            >
              Inspect Approval History for {pendingIntent.bindingId}
            </AppLink>
          </div>
        )}
      </section>
    );
  }

  return null;
}

/**
 * Bounded approval-history reconciliation panel rendered inside the binding detail page
 * while `approval.requiresRecovery` is true for the active binding (FE10-T07, B5-V40..V45).
 */
export function ApprovalRecoveryPanel(props: {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly approval: ModelApprovalMutation;
  readonly onSelectExistingApproval?: (record: ModelApprovalRecord | null) => void;
}) {
  const { runtime, session, approval, onSelectExistingApproval } = props;
  const intent = approval.pendingIntent;
  const [offset, setOffset] = useState(0);
  const [reviewed, setReviewed] = useState<{
    readonly intent: ApprovalMutationIntent;
    readonly scope: string;
    readonly readToken: symbol;
  } | null>(null);

  useEffect(() => {
    setOffset(0);
    setReviewed(null);
  }, [intent]);

  const queryClient = useQueryClient();
  const historyScope = {
    ...scopes.modelApprovals,
    qualifiers: [
      "recovery",
      intent?.bindingId ?? "none",
      DEFAULT_GOVERNANCE_PAGE_LIMIT,
      offset,
      approval.outcome.kind === "ambiguous" ? approval.outcome.observedAtIso : "idle",
    ],
  };
  const history = useDatasetRead(
    { runtime, session },
    historyScope,
    async (options) => {
      if (!intent) {
        throw new Error("No pending approval intent");
      }
      const response = await runtime.managementClient.listModelApprovals(
        intent.bindingId,
        { limit: DEFAULT_GOVERNANCE_PAGE_LIMIT, offset },
        options,
      );
      const page = workspacePage(response.data, offset);
      if (!isValidApprovalHistoryPage(page.items, intent.bindingId, intent.bindingDigest)) {
        invalidGovernanceEvidence(
          response,
          "Approval history response failed binding or digest verification.",
        );
      }
      // Identical response bodies still represent separate readbacks.
      return { page, requestId: response.requestId, readToken: Symbol() };
    },
    Boolean(intent && approval.requiresRecovery && approval.canReadModel),
  );

  const authorizedHistory =
    approval.canReadModel && history.view.kind === "authorized" ? history.view.data : null;
  const historyStillCurrent = () => {
    const query = queryClient.getQueryState(buildScopedProtectedQueryKey(session, historyScope));
    return authorizedHistory !== null && query?.status === "success" &&
      query.fetchStatus === "idle" && query.data === authorizedHistory;
  };
  const scope = JSON.stringify([
    session.epoch, session.principal?.tenant_id, session.principal?.user_id, offset,
  ]);
  const reviewIsCurrent = reviewed !== null && reviewed.intent === intent &&
    reviewed.scope === scope && reviewed.readToken === authorizedHistory?.readToken && historyStillCurrent() &&
    approval.requiresRecovery && !approval.busy;
  useEffect(() => {
    if (!reviewIsCurrent) setReviewed(null);
  }, [reviewIsCurrent]);
  useEffect(() => {
    if (!authorizedHistory && history.view.kind !== "loading") onSelectExistingApproval?.(null);
  }, [authorizedHistory, history.view.kind, onSelectExistingApproval]);

  if (!approval.requiresRecovery || !intent) return null;
  const page = authorizedHistory?.page ?? null;
  const freshAuthorizedRead = page !== null;
  const classifiedRows = page
    ? page.items.map((record) => ({
        record,
        matchKind: classifyApprovalReconciliationCandidate(record, intent),
      }))
    : [];
  const matchingOnPage = classifiedRows.filter((row) => row.matchKind !== "not_matching");
  const nextOffset =
    page && page.continuation.kind === "offset" ? page.continuation.nextOffset : null;

  return (
    <section
      className="ml-card"
      style={{ marginTop: 16, border: "1px solid var(--ml-warn, #b45309)" }}
      data-testid="approval-recovery-panel"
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
        <h3 className="ml-card-title" style={{ margin: 0 }}>
          Reconcile Unresolved Approval Against Durable History
        </h3>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setReviewed(null);
            history.refresh();
          }}
          disabled={!approval.canReadModel}
          data-testid="approval-recovery-refresh-button"
        >
          Refresh Approval History
        </Button>
      </div>

      <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>
        Captured intent: binding <code>{intent.bindingId}</code>, evaluation{" "}
        <code>{intent.evaluationId}</code>, environment <code>{intent.environment}</code>,
        report digest <code>{intent.reportDigest}</code>, binding digest{" "}
        <code>{intent.bindingDigest}</code>.
      </p>

      <div className="ml-notice ml-notice-warn" style={{ marginBottom: 12, fontSize: 12 }}>
        <strong>Attribution &amp; Non-Idempotency Boundary:</strong> Paginated approval history
        (<code>GET /api/v1/model_registry/bindings/&#123;binding_id&#125;/approvals</code>) does
        not return <code>approver_id</code>, and concurrent authorized principals may create
        equivalent approvals. Matching rows are candidate reconciliation evidence only and never
        prove which POST created them.
      </div>

      <DatasetReadState {...history} />

      {page && (
        <>
          {matchingOnPage.length === 0 ? (
            <div
              className="ml-notice ml-notice-info"
              style={{ marginBottom: 12 }}
              data-testid="approval-recovery-no-match-on-page"
            >
              No matching approval appeared on this page (offset {offset}, limit{" "}
              {DEFAULT_GOVERNANCE_PAGE_LIMIT}).{" "}
              <strong>
                Absence on this page (or across bounded reads) does NOT establish that the
                original approval request failed.
              </strong>
              {nextOffset !== null && " Inspect the next page before closing local recovery."}
            </div>
          ) : (
            <div
              className="ml-notice ml-notice-warn"
              style={{ marginBottom: 12 }}
              data-testid="approval-recovery-candidates-notice"
            >
              Found <strong>{matchingOnPage.length}</strong> matching approval record(s) on this
              page. Inspect them explicitly — do not assume attribution to your uncertain POST.
              You may independently select a verified approval below for Deployment Workspace
              handoff without conflating it with POST attribution.
            </div>
          )}

          <ResourceTable
            caption="Authoritative approval history for reconciliation"
            rows={classifiedRows}
            getRowKey={(row) => row.record.approval_id}
            emptyTitle="No approval records returned on this page"
            testId="approval-recovery-table"
            columns={[
              {
                key: "approval_id",
                header: "Approval ID",
                render: (row) => <code>{row.record.approval_id}</code>,
              },
              {
                key: "classification",
                header: "Reconciliation Evidence",
                render: (row) => {
                  if (row.matchKind === "preexisting_match") {
                    return (
                      <StatusIndicator
                        label="Existing match (observed before POST · unattributed)"
                        tone="neutral"
                      />
                    );
                  }
                  if (row.matchKind === "new_candidate_match") {
                    return (
                      <StatusIndicator
                        label="New candidate match (attribution unverified)"
                        tone="warn"
                      />
                    );
                  }
                  return <span className="ml-muted">Different evaluation/environment</span>;
                },
              },
              {
                key: "environment",
                header: "Environment",
                render: (row) => <code>{row.record.environment}</code>,
              },
              {
                key: "evaluation_id",
                header: "Evaluation ID",
                render: (row) => <code>{row.record.evaluation_id}</code>,
              },
              {
                key: "created_at",
                header: "Created (UTC)",
                render: (row) => utc(row.record.created_at),
              },
              {
                key: "use",
                header: "Independent Selection",
                render: (row) =>
                  onSelectExistingApproval ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onSelectExistingApproval(row.record)}
                      data-testid={`recovery-select-approval-${row.record.approval_id}`}
                    >
                      Select for Handoff
                    </Button>
                  ) : null,
              },
            ]}
            footer={
              <DatasetPageControls offset={offset} next={nextOffset} onPage={(next) => {
                setReviewed(null);
                setOffset(next);
              }} />
            }
          />
        </>
      )}

      <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        <Button
          variant="secondary"
          disabled={!freshAuthorizedRead || approval.busy}
          onClick={() => {
            if (!authorizedHistory || !historyStillCurrent() || approval.busy) return;
            setReviewed({ intent, scope, readToken: authorizedHistory.readToken });
          }}
          data-testid="approval-recovery-close-button"
        >
          Close Local Recovery After Review
        </Button>
      </div>
      {!freshAuthorizedRead && (
        <p style={{ margin: "6px 0 0 0", fontSize: 12 }} className="ml-muted">
          Fresh authorized approval-history readback is required before closing local recovery.
        </p>
      )}

      <ConfirmDialog
        open={reviewIsCurrent}
        title="Close Local Approval Recovery?"
        description="Closing local recovery sends NO new POST request, does NOT revoke or modify any backend approval, does NOT establish that the original approval failed, and does NOT prove attribution to your account. Any subsequent approval attempt will require a separate explicit confirmation."
        confirmLabel="Close Local Recovery (No POST)"
        cancelLabel="Keep Recovery Open"
        onCancel={() => setReviewed(null)}
        onConfirm={() => {
          if (!reviewIsCurrent || !reviewed || !historyStillCurrent()) return;
          approval.closeRecoveryAfterReview(
            reviewed.intent,
            `Reviewed authorized approval history (offset=${offset}) for binding=${intent.bindingId}, evaluation=${intent.evaluationId}, environment=${intent.environment}.`,
          );
          setReviewed(null);
        }}
      />
    </section>
  );
}
