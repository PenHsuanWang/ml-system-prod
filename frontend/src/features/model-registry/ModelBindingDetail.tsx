/**
 * FE10-T02: Immutable Model Binding Governance Detail Page (`/studio/models/:bindingId`).
 *
 * - Fetches exact `GET /api/v1/model_registry/bindings/{binding_id}` (`ModelBindingResponse`,
 *   which omits `binding_digest`).
 * - Resolves the authoritative `binding_digest` ONLY from authorized filtered paginated
 *   `GET /api/v1/model_registry/bindings?registered_name=...&model_version=...` matching the
 *   exact `binding_id`, `registered_name`, `model_version`, and `manifest_digest` (never
 *   fabricating a digest or substituting `manifest_digest`, and never assuming `items[0]`
 *   is the matching row).
 * - Fetches authoritative model family version count via `GET /api/v1/model_registry/models/{name}`.
 * - Coordinates FE10-T03 (Contract), FE10-T04 (Lineage), FE10-T05 (Evaluations), FE10-T06/T07
 *   (Approvals & Recovery), and FE10-T08 (Deployment Handoff).
 */

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import type { TrainingEvaluation } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { buildScopedProtectedQueryKey, PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import {
  Button,
  PageHeader,
  ResourceDetailLayout,
  StatusIndicator,
} from "../../shared/ui";
import {
  DatasetReadState,
  useDatasetRead,
  workspacePage,
  type DatasetWorkspaceProps,
} from "../datasets/workspaceReads";
import type { ModelApprovalMutation } from "./approvalMutation";
import { ModelApprovalsPanel } from "./ModelApprovalsPanel";
import { ModelContractPanel } from "./ModelContractPanel";
import { ModelEvaluationsPanel, useModelEvaluations } from "./ModelEvaluationsPanel";
import {
  DEFAULT_GOVERNANCE_PAGE_LIMIT,
  invalidGovernanceEvidence,
  isValidBindingDetail,
  isValidBindingSummaryPage,
  isValidModelFamily,
  resolveVerifiedBindingDigestFromPage,
} from "./modelGovernanceDomain";
import { ModelLineagePanel, useModelLineage } from "./ModelLineagePanel";

const NO_EVALUATIONS: ReadonlyMap<string, TrainingEvaluation> = new Map();

export interface ModelBindingDetailProps extends DatasetWorkspaceProps {
  readonly bindingId: string;
  readonly approval: ModelApprovalMutation;
}

export function ModelBindingDetail(props: ModelBindingDetailProps) {
  const { runtime, session, bindingId, approval } = props;

  const queryClient = useQueryClient();
  const [summaryOffset, setSummaryOffset] = useState(0);
  const [selection, setSelection] = useState<{ id: string; scope: string } | null>(null);
  const [observedEvaluations, setObservedEvaluations] = useState<{
    scope: string;
    byId: ReadonlyMap<string, TrainingEvaluation>;
  } | null>(null);

  useEffect(() => {
    setSummaryOffset(0);
    setSelection(null);
    setObservedEvaluations(null);
  }, [bindingId, session.epoch, session.principal?.tenant_id, session.principal?.user_id]);

  // 1. Exact binding detail (`GET /bindings/{binding_id}` — 4 public fields, no binding_digest)
  const detailScope = { ...scopes.modelBindingDetail, qualifiers: [bindingId] };
  const detailRead = useDatasetRead(
    { runtime, session },
    detailScope,
    async (options) => {
      const response = await runtime.managementClient.getModelBinding(bindingId, options);
      if (!isValidBindingDetail(response.data, bindingId)) {
        invalidGovernanceEvidence(
          response,
          `Binding detail for '${bindingId}' failed identity or manifest_digest validation.`,
        );
      }
      return response.data;
    },
  );

  const binding = detailRead.view.kind === "authorized" ? detailRead.view.data : null;

  // 2. Authoritative Model Family count (`GET /models/{name}`)
  const familyRead = useDatasetRead(
    { runtime, session },
    { ...scopes.modelFamilies, qualifiers: [binding?.registered_name ?? "none"] },
    async (options) => {
      if (!binding) throw new Error("Binding not loaded");
      const response = await runtime.managementClient.getModelFamily(
        binding.registered_name,
        options,
      );
      if (!isValidModelFamily(response.data, binding.registered_name)) {
        invalidGovernanceEvidence(response, "Model family metadata failed validation.");
      }
      return response.data;
    },
    binding !== null,
  );

  // 3. Authoritative binding_digest lookup from filtered bounded `GET /bindings`
  const summaryScope = {
    ...scopes.modelBindings,
    qualifiers: [
      "digest-lookup", binding?.binding_id ?? "none", binding?.registered_name ?? "",
      binding?.model_version ?? "", DEFAULT_GOVERNANCE_PAGE_LIMIT, summaryOffset,
    ],
  };
  const summaryRead = useDatasetRead(
    { runtime, session },
    summaryScope,
    async (options) => {
      if (!binding) throw new Error("Binding not loaded");
      const response = await runtime.managementClient.listModelBindings(
        {
          registered_name: binding.registered_name,
          model_version: binding.model_version,
          limit: DEFAULT_GOVERNANCE_PAGE_LIMIT,
          offset: summaryOffset,
        },
        options,
      );
      const page = workspacePage(response.data, summaryOffset);
      if (!isValidBindingSummaryPage(page.items)) {
        invalidGovernanceEvidence(
          response,
          "Filtered binding summary page failed identity or digest validation.",
        );
      }
      return page;
    },
    binding !== null,
  );

  const summaryPage = summaryRead.view.kind === "authorized" ? summaryRead.view.data : null;
  const summaryNextOffset =
    summaryPage && summaryPage.continuation.kind === "offset"
      ? summaryPage.continuation.nextOffset
      : null;

  const digestResolution =
    binding && summaryPage
      ? resolveVerifiedBindingDigestFromPage(summaryPage.items, binding)
      : null;

  const verifiedBindingDigest =
    digestResolution?.kind === "matched" ? digestResolution.summary.binding_digest : null;
  const bindingDigestError =
    digestResolution?.kind === "inconsistent" ? digestResolution.reason : null;

  const lineageRead = useModelLineage(props, binding, approval.canReadModel);
  const lineage = lineageRead.view.kind === "authorized" ? lineageRead.view.data : null;
  const evaluations = useModelEvaluations(props, binding, approval.canReadModel);
  const evaluationView = evaluations.evalRead.view;
  const evaluationPage = evaluationView.kind === "authorized" ? evaluationView.data : null;
  const evaluationsUnavailable = !evaluationPage && evaluationView.kind !== "loading";
  const evaluationScope = JSON.stringify([
    session.epoch, session.principal?.tenant_id, session.principal?.user_id, bindingId, binding?.manifest_digest,
  ]);

  useEffect(() => {
    if (evaluationPage) {
      setObservedEvaluations((previous) => {
        const byId = new Map(previous?.scope === evaluationScope ? previous.byId : NO_EVALUATIONS);
        for (const item of evaluationPage.items) byId.set(item.evaluation_id, item);
        return { scope: evaluationScope, byId };
      });
    } else if (evaluationsUnavailable) {
      setObservedEvaluations(null);
      setSelection(null);
    }
  }, [evaluationPage, evaluationScope, evaluationsUnavailable]);

  // Valid pagination retains earlier pages. Pending or failed authority hides those records
  // from consumers immediately. A fresh page supersedes any prior observation of the same ID.
  const verifiedEvaluationsById = useMemo(() => {
    if (!evaluationPage) return NO_EVALUATIONS;
    const byId = new Map(observedEvaluations?.scope === evaluationScope ? observedEvaluations.byId : NO_EVALUATIONS);
    for (const item of evaluationPage.items) byId.set(item.evaluation_id, item);
    return byId;
  }, [evaluationPage, evaluationScope, observedEvaluations]);
  const selectedEvaluation = selection?.scope === evaluationScope
    ? verifiedEvaluationsById.get(selection.id) ?? null
    : null;

  // A query can start refreshing before React renders its pending state.
  const reviewReadsCurrent = () => ([
    [detailScope, binding], [summaryScope, summaryPage],
    [lineageRead.scope, lineage], [evaluations.scope, evaluationPage],
  ] as const).every(([scope, data]) => {
    const query = queryClient.getQueryState(buildScopedProtectedQueryKey(session, scope));
    return data !== null && query?.status === "success" && query.fetchStatus === "idle" && query.data === data;
  });

  return (
    <div data-testid="model-binding-detail-page">
      <PageHeader
        workspaceLabel="Management Studio · Model Governance"
        title={binding ? `${binding.registered_name} @ ${binding.model_version}` : `Model Binding ${bindingId}`}
        subtitle="Inspect immutable model identity, published inference contract, authorization-sensitive lineage, persisted evaluations, and explicit environment-specific approvals."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              variant="secondary"
              onClick={() => {
                detailRead.refresh();
                if (binding) {
                  summaryRead.refresh();
                  familyRead.refresh();
                }
              }}
              data-testid="model-binding-refresh"
            >
              Refresh Binding
            </Button>
            <AppLink to="/studio/models" className="ml-btn">
              All Registered Bindings
            </AppLink>
          </div>
        }
      />

      <DatasetReadState {...detailRead} />

      {binding && (
        <>
          <ResourceDetailLayout
            title="Immutable Model Binding Identity"
            testId="model-binding-identity-card"
            actions={
              verifiedBindingDigest ? (
                <StatusIndicator label="binding_digest verified" tone="ok" />
              ) : bindingDigestError ? (
                <StatusIndicator label="binding_digest mismatch" tone="danger" />
              ) : (
                <StatusIndicator label="binding_digest unavailable" tone="warn" />
              )
            }
            metadata={[
              {
                label: "Binding ID",
                value: <code data-testid="binding-detail-id">{binding.binding_id}</code>,
              },
              {
                label: "Registered Name",
                value: <code data-testid="binding-detail-name">{binding.registered_name}</code>,
              },
              {
                label: "Model Version",
                value: <code data-testid="binding-detail-version">{binding.model_version}</code>,
              },
              {
                label: "Family Version Count",
                value:
                  familyRead.view.kind === "authorized" && familyRead.view.data ? (
                    <code data-testid="binding-family-version-count">
                      {familyRead.view.data.version_count}
                    </code>
                  ) : (
                    <span className="ml-muted">unavailable</span>
                  ),
              },
              {
                label: "Manifest Digest (SHA-256)",
                value: (
                  <code
                    style={{ wordBreak: "break-all" }}
                    data-testid="binding-detail-manifest-digest"
                  >
                    {binding.manifest_digest}
                  </code>
                ),
              },
              {
                label: "Binding Digest (from filtered summary)",
                value: verifiedBindingDigest ? (
                  <code
                    style={{ wordBreak: "break-all" }}
                    data-testid="binding-detail-binding-digest"
                  >
                    {verifiedBindingDigest}
                  </code>
                ) : (
                  <span
                    className="ml-muted"
                    data-testid="binding-detail-binding-digest-unavailable"
                  >
                    Not present in binding detail response; exact summary evidence required
                    (never fabricated or substituted with manifest_digest).
                  </span>
                ),
              },
            ]}
          />

          {bindingDigestError && (
            <div
              className="ml-notice ml-notice-danger"
              role="alert"
              style={{ marginTop: 12 }}
              data-testid="binding-digest-inconsistent-error"
            >
              <strong>Binding Digest Evidence Inconsistency:</strong> {bindingDigestError} Actions
              requiring a verified binding digest are blocked.
            </div>
          )}

          {!verifiedBindingDigest && !bindingDigestError && summaryRead.view.kind !== "loading" && (
            <div
              className="ml-notice ml-notice-warn"
              role="status"
              style={{ marginTop: 12 }}
              data-testid="binding-digest-missing-notice"
            >
              <strong>Binding Digest Unavailable:</strong>{" "}
              <code>GET /api/v1/model_registry/bindings/{binding.binding_id}</code> does not return{" "}
              <code>binding_digest</code>, and the exact matching row was not yet verified in the
              filtered binding summary page (offset {summaryOffset}). Actions requiring a verified{" "}
              <code>binding_digest</code> (explicit approval and Deployment Workspace handoff)
              remain blocked.
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                {summaryOffset > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setSummaryOffset((prev) => Math.max(0, prev - DEFAULT_GOVERNANCE_PAGE_LIMIT))
                    }
                  >
                    Previous Summary Page
                  </Button>
                )}
                {summaryNextOffset !== null && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setSummaryOffset(summaryNextOffset)}
                    data-testid="binding-digest-next-page"
                  >
                    Check Next Summary Page
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={summaryRead.refresh}>
                  Retry Summary Lookup
                </Button>
              </div>
            </div>
          )}

          {/* FE10-T03: Published Inference Contract */}
          <ModelContractPanel runtime={runtime} session={session} binding={binding} />

          {/* FE10-T04: Authorization-Sensitive Model Lineage */}
          <ModelLineagePanel lineageRead={lineageRead} />

          {/* FE10-T05: Persisted Evaluation Evidence */}
          <ModelEvaluationsPanel
            evaluations={evaluations}
            lineage={lineage}
            selectedEvaluation={selectedEvaluation}
            onSelectEvaluation={(id) => setSelection(id === null ? null : { id, scope: evaluationScope })}
          />

          {/* FE10-T06, FE10-T07 & FE10-T08: Explicit Approval, Recovery, History & Deployment Handoff */}
          <ModelApprovalsPanel
            runtime={runtime}
            session={session}
            binding={binding}
            verifiedBindingDigest={verifiedBindingDigest}
            bindingDigestError={bindingDigestError}
            lineage={lineage}
            lineagePending={lineageRead.view.kind === "loading"}
            evaluationsUnavailable={evaluationsUnavailable}
            reviewReadsCurrent={reviewReadsCurrent}
            selectedEvaluation={selectedEvaluation}
            verifiedEvaluationsById={verifiedEvaluationsById}
            approval={approval}
          />
        </>
      )}
    </div>
  );
}
