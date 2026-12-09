/**
 * FE10-T06 (Explicit Human Approval), FE10-T07 (Non-idempotent Recovery Integration),
 * Immutable Approval History, and FE10-T08 (Deployment Workspace Handoff).
 *
 * - Requires explicit target environment (`dev`, `staging`, `prod` — no production default),
 *   verified `binding_digest`, explicit `APPROVED_BY_POLICY` evaluation, `ml:model:approve`,
 *   no dataset lineage mismatch, no unresolved competing approval, and explicit confirmation.
 * - Invalidates pending confirmation whenever binding, evaluation, or environment changes.
 * - Never sends `Idempotency-Key`, never auto-replays, never invents approval deletion/revocation/
 *   editing/mutable stages, and never executes deployment.
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  ApprovalEnvironment,
  ModelApprovalRecord,
  ModelLineageResponse,
  TrainingBinding,
  TrainingEvaluation,
} from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { buildScopedProtectedQueryKey, PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  ResourceTable,
  RoleHandoffCard,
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
  ApprovalRecoveryPanel,
  type ApprovalMutationIntent,
  type ModelApprovalMutation,
} from "./approvalMutation";
import {
  APPROVAL_ENVIRONMENTS,
  APPROVED_POLICY_DECISION,
  DEFAULT_GOVERNANCE_PAGE_LIMIT,
  invalidGovernanceEvidence,
  isApprovalEligibleDecision,
  isApprovalEnvironment,
  isValidApprovalHistoryPage,
  isValidEvaluationRecord,
  matchesApprovalReadback,
  verifyDeploymentHandoffBundle,
} from "./modelGovernanceDomain";

export interface ModelApprovalsPanelProps extends DatasetWorkspaceProps {
  readonly binding: TrainingBinding;
  readonly verifiedBindingDigest: string | null;
  readonly bindingDigestError: string | null;
  readonly lineage: ModelLineageResponse | null;
  readonly evaluationsUnavailable: boolean;
  readonly reviewReadsCurrent: () => boolean;
  readonly evaluationSelectionCurrent: () => boolean;
  readonly hasDatasetConflict: (evaluation: TrainingEvaluation) => boolean;
  readonly selectedEvaluation: TrainingEvaluation | null;
  readonly verifiedEvaluationsById: ReadonlyMap<string, TrainingEvaluation>;
  readonly approval: ModelApprovalMutation;
}

interface PinnedReviewSnapshot {
  readonly epoch: number;
  readonly datasetDigest: string;
  readonly lineage: ModelLineageResponse;
  readonly historyOffset: number;
  readonly historyIds: readonly string[];
  readonly intent: Omit<ApprovalMutationIntent, "knownPreSubmissionApprovalIds" | "preSubmissionWasComplete">;
}

export function ModelApprovalsPanel(props: ModelApprovalsPanelProps) {
  const {
    runtime,
    session,
    binding,
    verifiedBindingDigest,
    bindingDigestError,
    lineage,
    evaluationsUnavailable,
    reviewReadsCurrent,
    evaluationSelectionCurrent,
    hasDatasetConflict,
    selectedEvaluation,
    verifiedEvaluationsById,
    approval,
  } = props;

  const [environment, setEnvironment] = useState<"" | ApprovalEnvironment>("");
  const [pinnedReview, setPinnedReview] = useState<PinnedReviewSnapshot | null>(null);
  const [historyOffset, setHistoryOffset] = useState(0);
  const requestedHistoryOffset = useRef(0);
  const [selectedApproval, setSelectedApproval] = useState<ModelApprovalRecord | null>(null);
  const queryClient = useQueryClient();
  const canOpenDeployment = useCapabilities().hasCapability("management", "deployment-submit");
  const pendingReview = useRef<PinnedReviewSnapshot | null>(null);
  useLayoutEffect(() => () => { pendingReview.current = null; }, []);

  // Reset form selections whenever the active binding changes.
  useEffect(() => {
    setEnvironment("");
    setPinnedReview(null);
    setHistoryOffset(0);
    requestedHistoryOffset.current = 0;
    setSelectedApproval(null);
  }, [binding.binding_id, binding.manifest_digest, session.epoch, session.principal?.tenant_id, session.principal?.user_id]);

  const historyScope = { ...scopes.modelApprovals, qualifiers: [binding.binding_id, DEFAULT_GOVERNANCE_PAGE_LIMIT, historyOffset] };
  const approvalsRead = useDatasetRead(
    { runtime, session }, historyScope,
    async (options) => {
      const response = await runtime.managementClient.listModelApprovals(
        binding.binding_id,
        { limit: DEFAULT_GOVERNANCE_PAGE_LIMIT, offset: historyOffset },
        options,
      );
      const page = workspacePage(response.data, historyOffset);
      if (!isValidApprovalHistoryPage(page.items, binding.binding_id, verifiedBindingDigest)) {
        invalidGovernanceEvidence(
          response,
          `Approval history for binding '${binding.binding_id}' failed identity or binding_digest validation.`,
        );
      }
      return page;
    },
    approval.canReadModel,
  );

  const historyPage = approvalsRead.view.kind === "authorized" ? approvalsRead.view.data : null;
  const historyQueryState = () => queryClient.getQueryState(buildScopedProtectedQueryKey(session, historyScope));
  const historyCurrent = () => {
    const query = historyQueryState();
    return requestedHistoryOffset.current === historyOffset && historyPage !== null &&
      query?.status === "success" && query.fetchStatus === "idle" && query.data === historyPage;
  };
  const historyReviewCurrent = () => requestedHistoryOffset.current === historyOffset &&
    (historyPage ? historyCurrent() : historyQueryState()?.fetchStatus !== "fetching");
  useEffect(() => {
    if (evaluationsUnavailable || (!historyPage && approvalsRead.view.kind !== "loading")) {
      setSelectedApproval(null);
    }
  }, [historyPage, approvalsRead.view.kind, evaluationsUnavailable]);

  const historyNextOffset =
    historyPage && historyPage.continuation.kind === "offset"
      ? historyPage.continuation.nextOffset
      : null;

  // Compute distinct environments observed on the loaded history page (never collapsed into one "Approved" badge).
  const loadedEnvironments = useMemo(() => {
    if (!historyPage) return [];
    return APPROVAL_ENVIRONMENTS.filter((env) =>
      historyPage.items.some((record) => record.environment === env),
    );
  }, [historyPage]);

  // Evaluate explicit UI approval preconditions (separating UI readback gates from backend API rules).
  const evaluationMatchesBinding =
    selectedEvaluation !== null && isValidEvaluationRecord(selectedEvaluation, binding);
  const evaluationEligible =
    selectedEvaluation !== null && isApprovalEligibleDecision(selectedEvaluation.decision);

  const blockers: string[] = [];
  if (session.status !== "authenticated" || !session.principal) {
    blockers.push("Authenticated principal is required.");
  }
  if (!approval.canReadModel) {
    blockers.push("Authorized model registry read access (ml:model:read) is required for reviewed UI approval.");
  }
  if (!approval.canApprove) {
    blockers.push("Principal lacks ml:model:approve permission (model-registry capability grants read access only).");
  }
  if (bindingDigestError) {
    blockers.push(`Binding digest verification failed: ${bindingDigestError}`);
  } else if (!verifiedBindingDigest) {
    blockers.push("Authoritative binding_digest has not yet been verified from binding summary evidence.");
  }
  if (!lineage) {
    blockers.push("Wait for current authorized lineage evidence. An incomplete lineage response can be reviewed.");
  }
  if (!selectedEvaluation) {
    blockers.push("Select an exact persisted evaluation record above.");
  } else {
    if (!evaluationMatchesBinding) {
      blockers.push("Selected evaluation does not match this binding ID and manifest_digest.");
    }
    if (!evaluationEligible) {
      blockers.push(
        `Selected evaluation decision '${selectedEvaluation.decision}' is not '${APPROVED_POLICY_DECISION}'.`,
      );
    }
    if (hasDatasetConflict(selectedEvaluation)) {
      blockers.push(
        "Evaluation dataset_digest does not match the authorized dataset lineage. Read matching lineage to continue.",
      );
    }
  }
  if (!isApprovalEnvironment(environment)) {
    blockers.push("Explicitly select a target deployment environment (dev, staging, or prod).");
  }
  if (approval.requiresRecovery) {
    blockers.push(
      "An unresolved approval mutation requires approval-history review and local recovery closure before another approval can be submitted.",
    );
  }
  if (approval.busy) {
    blockers.push("An approval submission is currently in flight.");
  }

  const currentReview: PinnedReviewSnapshot | null =
    blockers.length === 0 && reviewReadsCurrent() && historyReviewCurrent() && session.principal && lineage && selectedEvaluation && verifiedBindingDigest &&
    isApprovalEnvironment(environment) ? {
      epoch: session.epoch,
      datasetDigest: selectedEvaluation.dataset_digest,
      lineage,
      historyOffset,
      historyIds: historyPage?.items.map(item => item.approval_id) ?? [],
      intent: {
        bindingId: binding.binding_id,
        registeredName: binding.registered_name,
        modelVersion: binding.model_version,
        manifestDigest: binding.manifest_digest,
        bindingDigest: verifiedBindingDigest,
        evaluationId: selectedEvaluation.evaluation_id,
        reportDigest: selectedEvaluation.report_digest,
        policyVersion: selectedEvaluation.policy_version,
        decision: selectedEvaluation.decision,
        environment,
        tenantId: session.principal.tenant_id,
        actorId: session.principal.user_id,
      },
    } : null;
  const reviewIsCurrent = pinnedReview !== null && currentReview !== null &&
    JSON.stringify(pinnedReview) === JSON.stringify(currentReview);
  useEffect(() => {
    if (!reviewIsCurrent) {
      pendingReview.current = null;
      setPinnedReview(null);
    }
  }, [reviewIsCurrent]);

  const handleConfirmApproval = async () => {
    const confirmed = pendingReview.current;
    pendingReview.current = null;
    setPinnedReview(null);
    if (!reviewIsCurrent || !pinnedReview || confirmed !== pinnedReview ||
        !evaluationSelectionCurrent() || !reviewReadsCurrent() || !historyReviewCurrent()) return;
    await approval.submitApproval({
      ...pinnedReview.intent,
      knownPreSubmissionApprovalIds: historyPage?.items.map((item) => item.approval_id) ?? [],
      preSubmissionWasComplete: Boolean(historyPage && historyOffset === 0 && historyNextOffset === null),
    });
  };

  // Creation acknowledgement is independent of the current bounded history page.
  const createdForThisBinding =
    approval.canReadModel && approval.lastCreated?.response.model_binding_id === binding.binding_id
      ? approval.lastCreated
      : null;
  const createdOnPage = historyPage?.items.find(
    (item) => item.approval_id === createdForThisBinding?.response.approval_id,
  );
  const createdReadbackMatches = createdOnPage && createdForThisBinding &&
    matchesApprovalReadback(createdOnPage, createdForThisBinding.response);
  const creationReadbackLabel = createdReadbackMatches ? "Verified in Approval History Readback" :
    createdOnPage ? "Approval History Evidence Mismatch" :
    historyPage || approvalsRead.view.kind === "loading" ? "History Readback Pending / Off Loaded Page" :
    "Approval History Readback Unavailable";

  const selectedOnPage = historyPage?.items.find((item) => item.approval_id === selectedApproval?.approval_id);
  const selectionConflicts = selectedApproval !== null && (
    (selectedOnPage !== undefined && !matchesApprovalReadback(selectedOnPage, selectedApproval)) ||
    (selectedApproval.approval_id === createdForThisBinding?.response.approval_id &&
      !matchesApprovalReadback(selectedApproval, createdForThisBinding.response))
  );
  useEffect(() => {
    if (!selectionConflicts) return;
    // Invalidate the selection even when later pages do not contain the conflicting row.
    setSelectedApproval((current) => current === selectedApproval ? null : current);
  }, [selectedApproval, selectionConflicts]);

  // Use only current authorized history and lineage, including incomplete lineage projections.
  const handoffEvaluation = selectedApproval ? verifiedEvaluationsById.get(selectedApproval.evaluation_id) ?? null : null;
  const handoffVerification = selectedApproval && lineage && historyCurrent() && reviewReadsCurrent()
    ? selectionConflicts
      ? { ok: false as const, reason: "Approval history conflicts with the reviewed immutable approval." }
      : handoffEvaluation && hasDatasetConflict(handoffEvaluation)
      ? { ok: false as const, reason: "The evaluation dataset conflicts with the authorized model lineage. Read matching lineage to continue." }
      : verifyDeploymentHandoffBundle({
        binding,
        bindingDigest: verifiedBindingDigest,
        evaluation: handoffEvaluation,
        approval: selectedApproval,
        lineage,
      })
    : null;

  const unresolvedForThisBinding =
    approval.requiresRecovery && approval.pendingIntent?.bindingId === binding.binding_id;

  return (
    <div style={{ marginTop: 16 }} data-testid="model-approvals-section">
      {/* FE10-T07 Recovery Panel when unresolved approval belongs to this binding */}
      {unresolvedForThisBinding && (
        <ApprovalRecoveryPanel
          runtime={runtime}
          session={session}
          approval={approval}
          onSelectExistingApproval={setSelectedApproval}
        />
      )}

      {/* FE10-T06 Explicit Human Approval Form */}
      <section className="ml-card" style={{ marginTop: 16 }} data-testid="model-approval-form-card">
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
            Human approval for one environment
          </h2>
          <StatusIndicator
            label={approval.canApprove ? "ml:model:approve granted" : "read-only (no ml:model:approve)"}
            tone={approval.canApprove ? "ok" : "neutral"}
          />
        </div>

        <p style={{ margin: "0 0 10px 0", fontSize: 12 }} className="ml-muted">
          Select a passing evaluation and target environment, then review the exact evidence. A separate rollout request is required to deploy the binding.
        </p>

        {!approval.canApprove && (
          <div
            className="ml-notice ml-notice-info"
            role="status"
            style={{ marginBottom: 12 }}
            data-testid="approval-readonly-notice"
          >
            <strong>Read-Only Governance Inspection:</strong> Your current session holds{" "}
            <code>model-registry</code> read access (<code>ml:model:read</code>) without{" "}
            <code>ml:model:approve</code>. Inspection and handoff of existing approvals remain
            available, while creating new approvals is disabled.
          </div>
        )}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
          <div>
            <label
              htmlFor="approval-environment-select"
              style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
            >
              Target Approval Environment (explicit selection required)
            </label>
            <select
              id="approval-environment-select"
              className="ml-input"
              value={environment}
              disabled={!approval.canApprove || approval.busy || approval.requiresRecovery}
              onChange={(event) => {
                pendingReview.current = null;
                const value = event.target.value;
                setEnvironment(isApprovalEnvironment(value) ? value : "");
              }}
              data-testid="approval-environment-select"
            >
              <option value="">-- Select target environment --</option>
              {APPROVAL_ENVIRONMENTS.map((env) => (
                <option key={env} value={env}>
                  {env}
                </option>
              ))}
            </select>
          </div>

          <Button
            variant="primary"
            disabled={!currentReview}
            onClick={() => {
              if (reviewReadsCurrent() && historyReviewCurrent()) {
                pendingReview.current = currentReview;
                setPinnedReview(currentReview);
              }
            }}
            data-testid="approval-review-button"
          >
            {approval.busy ? "Submitting Approval..." : "Review & Approve Binding"}
          </Button>
        </div>

        {blockers.length > 0 && (
          <ul
            style={{ margin: "10px 0 0 0", paddingLeft: 18, fontSize: 12 }}
            className="ml-muted"
            data-testid="approval-precondition-blockers"
          >
            {blockers.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}

        {approval.outcome.kind === "rejected" && (
          <div
            className="ml-notice ml-notice-danger"
            role="alert"
            style={{ marginTop: 12 }}
            data-testid="approval-rejected-error"
          >
            <strong>Approval Rejected:</strong> {approval.outcome.failure.message}
            <DiagnosticReference
              requestId={approval.outcome.failure.requestId}
              code={approval.outcome.failure.code}
              status={approval.outcome.failure.status}
              service="management"
            />
            <div style={{ marginTop: 6 }}>
              <Button size="sm" variant="secondary" onClick={approval.dismissNotice}>
                Dismiss Error
              </Button>
            </div>
          </div>
        )}

        {createdForThisBinding && (
          <div
            className="ml-notice ml-notice-info"
            role="status"
            style={{ marginTop: 12 }}
            data-testid="approval-created-notice"
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
              <StatusIndicator label="HTTP 201 Created · Immutable Approval Recorded" tone="ok" />
              <StatusIndicator
                label={creationReadbackLabel}
                tone={createdReadbackMatches ? "ok" : createdOnPage ? "danger" : "info"}
              />
            </div>
            <p style={{ margin: "4px 0", fontSize: 13 }}>
              Immutable approval <code>{createdForThisBinding.response.approval_id}</code> created
              for environment <code>{createdForThisBinding.response.environment}</code> by approver{" "}
              <code>{createdForThisBinding.response.approver_id}</code>. No deployment or serving
              route was created or modified.
            </p>
            <dl className="ml-dl" style={{ marginTop: 6 }}>
              <dt>Approval ID</dt>
              <dd>
                <code data-testid="created-approval-id">
                  {createdForThisBinding.response.approval_id}
                </code>
              </dd>
              <dt>Environment</dt>
              <dd>
                <code data-testid="created-approval-env">
                  {createdForThisBinding.response.environment}
                </code>
              </dd>
              <dt>Approver ID</dt>
              <dd>
                <code data-testid="created-approver-id">
                  {createdForThisBinding.response.approver_id}
                </code>
              </dd>
              <dt>Evaluation ID</dt>
              <dd>
                <code>{createdForThisBinding.response.evaluation_id}</code>
              </dd>
              <dt>Binding Digest</dt>
              <dd>
                <code>{createdForThisBinding.response.binding_digest}</code>
              </dd>
              <dt>Report Digest</dt>
              <dd>
                <code>{createdForThisBinding.response.report_digest}</code>
              </dd>
            </dl>
            <DiagnosticReference
              requestId={createdForThisBinding.requestId}
              status={201}
              service="management"
            />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <Button size="sm" variant="secondary" onClick={approvalsRead.refresh}>
                Re-read Approval History
              </Button>
              <Button size="sm" variant="secondary" onClick={approval.clearLastCreated}>
                Dismiss Creation Notice
              </Button>
            </div>
          </div>
        )}

        <ConfirmDialog
          open={reviewIsCurrent}
          title="Confirm Immutable Model Approval"
          confirmLabel="Submit Explicit Approval (POST)"
          cancelLabel="Cancel Review"
          description={
            pinnedReview
              ? [
                  `Model: ${pinnedReview.intent.registeredName}@${pinnedReview.intent.modelVersion}`,
                  `Binding ID: ${pinnedReview.intent.bindingId}`,
                  `Manifest Digest: ${pinnedReview.intent.manifestDigest}`,
                  `Binding Digest: ${pinnedReview.intent.bindingDigest}`,
                  `Evaluation ID: ${pinnedReview.intent.evaluationId}`,
                  `Policy: ${pinnedReview.intent.policyVersion} (${pinnedReview.intent.decision})`,
                  `Report Digest: ${pinnedReview.intent.reportDigest}`,
                  `Dataset Digest: ${pinnedReview.datasetDigest}`,
                  `Target Environment: ${pinnedReview.intent.environment}`,
                  "Approval records deployment authorization for the selected environment. Approval does not deploy the model or activate a serving route. Approvals are immutable and non-idempotent.",
                ].join(" | ")
              : ""
          }
          onCancel={() => { pendingReview.current = null; setPinnedReview(null); }}
          onConfirm={() => void handleConfirmApproval()}
        />
      </section>

      {/* Immutable Environment-Specific Approval History */}
      <section className="ml-card" style={{ marginTop: 16 }} data-testid="model-approval-history-card">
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
            Immutable Approval History
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {loadedEnvironments.map((env) => (
              <StatusIndicator
                key={env}
                label={`observed on page: ${env}`}
                tone="ok"
              />
            ))}
            <Button
              size="sm"
              variant="secondary"
              onClick={approvalsRead.refresh}
              data-testid="model-approvals-refresh"
            >
              Refresh Approvals
            </Button>
          </div>
        </div>

        <p style={{ margin: "0 0 10px 0", fontSize: 12 }} className="ml-muted">
          Ordered newest first. Approvals are immutable and environment-specific: a{" "}
          <code>staging</code> approval is not a <code>prod</code> approval, and approvals cannot
          be edited, revoked, or promoted automatically. Select a verified approval to prepare an
          immutable Deployment Workspace handoff.
        </p>

        <DatasetReadState {...approvalsRead} />

        {historyPage && (
          <ResourceTable
            caption="Persisted environment-specific approval records"
            rows={historyPage.items}
            getRowKey={(row) => row.approval_id}
            emptyTitle="No persisted approvals on this page"
            testId="model-approvals-table"
            columns={[
              {
                key: "select",
                header: "Handoff",
                render: (row) => {
                  const isSelected = selectedApproval !== null && matchesApprovalReadback(row, selectedApproval);
                  return (
                    <Button
                      size="sm"
                      variant={isSelected ? "primary" : "secondary"}
                      onClick={() => setSelectedApproval(isSelected ? null : row)}
                      data-testid={`select-approval-${row.approval_id}`}
                    >
                      {isSelected ? "Selected" : "Verify & Handoff"}
                    </Button>
                  );
                },
              },
              {
                key: "approval_id",
                header: "Approval ID",
                render: (row) => <code>{row.approval_id}</code>,
              },
              {
                key: "environment",
                header: "Environment",
                render: (row) => (
                  <StatusIndicator
                    label={row.environment}
                    tone={row.environment === "prod" ? "warn" : "info"}
                  />
                ),
              },
              {
                key: "evaluation_id",
                header: "Evaluation ID",
                render: (row) => <code>{row.evaluation_id}</code>,
              },
              {
                key: "report_digest",
                header: "Report Digest",
                render: (row) => <code style={{ wordBreak: "break-all" }}>{row.report_digest}</code>,
              },
              {
                key: "binding_digest",
                header: "Binding Digest",
                render: (row) => <code style={{ wordBreak: "break-all" }}>{row.binding_digest}</code>,
              },
              {
                key: "created_at",
                header: "Recorded (UTC)",
                render: (row) => utc(row.created_at),
              },
            ]}
            footer={
              <DatasetPageControls
                offset={historyOffset}
                next={historyNextOffset}
                onPage={next => { requestedHistoryOffset.current = next; setHistoryOffset(next); }}
              />
            }
          />
        )}
      </section>

      {/* FE10-T08 Deployment Workspace Handoff */}
      {selectedApproval && handoffVerification && (
        <div style={{ marginTop: 16 }} data-testid="deployment-handoff-section" onClickCapture={event => {
          if (!historyCurrent() || !reviewReadsCurrent()) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}>
          {handoffVerification.ok ? (
            <RoleHandoffCard
              key={JSON.stringify([session.epoch, session.principal?.tenant_id, session.principal?.user_id, handoffVerification.resources, lineage, canOpenDeployment])}
              title="Deployment Workspace handoff"
              targetRoleLabel="Deployment Operator"
              nextStepDescription="Copy these verified immutable references, then paste them in the Deployment Workspace to review the rollout. Management verifies eligibility and controls route activation."
              resources={handoffVerification.resources}
              {...(canOpenDeployment ? {
                destinationUrl: "/studio/deployments/new", destinationLabel: "Open Deployment Workspace",
              } : {})}
              testId="model-deployment-handoff"
            />
          ) : (
            <section
              className="ml-card"
              role="alert"
              data-testid="deployment-handoff-blocked"
            >
              <h3 className="ml-card-title">Deployment Handoff Blocked — Evidence Unverified</h3>
              <p style={{ margin: "0 0 6px 0", fontSize: 13 }}>{handoffVerification.reason}</p>
              <p style={{ margin: 0, fontSize: 12 }} className="ml-muted">
                Load the evaluation page containing <code>{selectedApproval.evaluation_id}</code> in
                Persisted Evaluation Evidence above (never substituting another evaluation) and
                verify the binding digest before copying a deployment handoff.
              </p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
