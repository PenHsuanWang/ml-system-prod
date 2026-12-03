/**
 * FE10-T05: Persisted Evaluation Evidence Explorer.
 *
 * Uses `GET /api/v1/model_registry/bindings/{binding_id}/evaluation-results` (paginated,
 * newest recorded SQL evidence first).
 * - Displays actual allowlisted metric projection without fabricating zeros for `null`
 *   values, without hashing displayed metrics against `report_digest`, and without
 *   recomputing policy decisions in the browser.
 * - Preserves unknown or non-passing decision values verbatim; only `APPROVED_BY_POLICY`
 *   is approval-eligible.
 * - Compares `evaluation.dataset_digest` against authorized dataset lineage when available,
 *   labeling the comparison as `unavailable` when lineage is incomplete.
 * - Requires explicit evaluation selection (never auto-selects the newest passing result
 *   and never hides historical rejected results).
 */

import { useEffect, useState } from "react";

import type {
  ModelLineageResponse,
  TrainingBinding,
  TrainingEvaluation,
} from "../../api/management/client";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, ResourceTable, StatusIndicator } from "../../shared/ui";
import {
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  utc,
  workspacePage,
  type DatasetWorkspaceProps,
} from "../datasets/workspaceReads";
import {
  APPROVED_POLICY_DECISION,
  compareEvaluationDatasetWithLineage,
  DEFAULT_GOVERNANCE_PAGE_LIMIT,
  formatEvaluationMetricValue,
  invalidGovernanceEvidence,
  isApprovalEligibleDecision,
  isValidEvaluationPage,
} from "./modelGovernanceDomain";

export interface ModelEvaluationsPanelProps extends DatasetWorkspaceProps {
  readonly binding: TrainingBinding;
  readonly lineage: ModelLineageResponse | null;
  readonly selectedEvaluation: TrainingEvaluation | null;
  readonly onSelectEvaluation: (evaluation: TrainingEvaluation | null) => void;
  /** Emits verified evaluations observed on authorized pages for approval-history cross-checks. */
  readonly onVerifiedEvaluationsObserved?: (items: readonly TrainingEvaluation[]) => void;
}

export function ModelEvaluationsPanel(props: ModelEvaluationsPanelProps) {
  const {
    runtime,
    session,
    binding,
    lineage,
    selectedEvaluation,
    onSelectEvaluation,
    onVerifiedEvaluationsObserved,
  } = props;
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    setOffset(0);
  }, [binding.binding_id, binding.manifest_digest]);

  const evalRead = useDatasetRead(
    { runtime, session },
    {
      ...scopes.modelEvaluations,
      qualifiers: [
        binding.binding_id,
        binding.manifest_digest,
        DEFAULT_GOVERNANCE_PAGE_LIMIT,
        offset,
      ],
    },
    async (options) => {
      const response = await runtime.managementClient.listModelEvaluationResults(
        binding.binding_id,
        { limit: DEFAULT_GOVERNANCE_PAGE_LIMIT, offset },
        options,
      );
      const page = workspacePage(response.data, offset);
      if (!isValidEvaluationPage(page.items, binding)) {
        invalidGovernanceEvidence(
          response,
          `Persisted evaluation results for binding '${binding.binding_id}' failed identity, digest, or metric validation.`,
        );
      }
      return page;
    },
  );

  const page = evalRead.view.kind === "authorized" ? evalRead.view.data : null;

  useEffect(() => {
    if (page && page.items.length > 0) {
      onVerifiedEvaluationsObserved?.(page.items);
    }
  }, [page, onVerifiedEvaluationsObserved]);

  // If authorization is lost or read fails, clear selected evaluation so stale unverified evidence cannot be approved.
  useEffect(() => {
    if (evalRead.view.kind === "forbidden" || evalRead.view.kind === "unauthenticated") {
      onSelectEvaluation(null);
    }
  }, [evalRead.view.kind, onSelectEvaluation]);

  const nextOffset =
    page && page.continuation.kind === "offset" ? page.continuation.nextOffset : null;

  return (
    <section className="ml-card" style={{ marginTop: 16 }} data-testid="model-evaluations-panel">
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
          Persisted Evaluation Evidence
        </h2>
        <Button
          size="sm"
          variant="secondary"
          onClick={evalRead.refresh}
          data-testid="model-evaluations-refresh"
        >
          Refresh Evaluations
        </Button>
      </div>

      <p style={{ margin: "0 0 10px 0", fontSize: 12 }} className="ml-muted">
        Ordered newest recorded SQL evidence first. Displayed <code>metrics</code> are an
        allowlisted public projection and do not establish independent browser verification of the
        complete original report identified by <code>report_digest</code>. Policy pass (
        <code>{APPROVED_POLICY_DECISION}</code>) is distinct from human approval. Select an exact
        evaluation explicitly below (newest results are never auto-selected, and historical
        rejected results remain visible).
      </p>

      <DatasetReadState {...evalRead} />

      {page && (
        <ResourceTable
          caption="Persisted evaluation results for this model binding"
          rows={page.items}
          getRowKey={(row) => row.evaluation_id}
          emptyTitle="No persisted evaluation results on this page"
          testId="model-evaluations-table"
          columns={[
            {
              key: "select",
              header: "Select",
              render: (row) => {
                const isSelected = selectedEvaluation?.evaluation_id === row.evaluation_id;
                return (
                  <Button
                    size="sm"
                    variant={isSelected ? "primary" : "secondary"}
                    onClick={() => onSelectEvaluation(isSelected ? null : row)}
                    data-testid={`select-evaluation-${row.evaluation_id}`}
                  >
                    {isSelected ? "Selected" : "Select"}
                  </Button>
                );
              },
            },
            {
              key: "evaluation_id",
              header: "Evaluation ID",
              render: (row) => <code>{row.evaluation_id}</code>,
            },
            {
              key: "decision",
              header: "Policy Decision",
              render: (row) => (
                <StatusIndicator
                  label={row.decision}
                  tone={isApprovalEligibleDecision(row.decision) ? "ok" : "warn"}
                />
              ),
            },
            {
              key: "policy_evaluator",
              header: "Policy / Evaluator",
              render: (row) => (
                <code>
                  {row.policy_version} / {row.evaluator_version}
                </code>
              ),
            },
            {
              key: "dataset_digest",
              header: "Dataset Digest & Lineage Check",
              render: (row) => {
                const cmp = compareEvaluationDatasetWithLineage(row, lineage);
                return (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <code style={{ wordBreak: "break-all" }}>{row.dataset_digest}</code>
                    <span
                      style={{ fontSize: 11 }}
                      data-testid={`evaluation-dataset-cmp-${row.evaluation_id}`}
                    >
                      {cmp === "matched" && (
                        <StatusIndicator label="Matches dataset lineage" tone="ok" />
                      )}
                      {cmp === "mismatch" && (
                        <StatusIndicator
                          label="MISMATCH with dataset lineage (blocks approval)"
                          tone="danger"
                        />
                      )}
                      {cmp === "unavailable" && (
                        <StatusIndicator label="Dataset lineage comparison unavailable" tone="neutral" />
                      )}
                    </span>
                  </div>
                );
              },
            },
            {
              key: "report_digest",
              header: "Report Digest",
              render: (row) => <code style={{ wordBreak: "break-all" }}>{row.report_digest}</code>,
            },
            {
              key: "metrics",
              header: "Metric Projection",
              render: (row) => {
                const entries = Object.entries(row.metrics);
                if (entries.length === 0) {
                  return <span className="ml-muted">No allowlisted metrics</span>;
                }
                return (
                  <dl
                    className="ml-dl"
                    style={{ margin: 0, fontSize: 12 }}
                    data-testid={`evaluation-metrics-${row.evaluation_id}`}
                  >
                    {entries.map(([key, value]) => (
                      <div key={key} style={{ display: "flex", gap: 6 }}>
                        <dt style={{ margin: 0, fontWeight: 600 }}>
                          <code>{key}</code>:
                        </dt>
                        <dd style={{ margin: 0 }}>
                          <code>{formatEvaluationMetricValue(value)}</code>
                        </dd>
                      </div>
                    ))}
                  </dl>
                );
              },
            },
            {
              key: "created_at",
              header: "Recorded (UTC)",
              render: (row) => utc(row.created_at),
            },
          ]}
          footer={
            <DatasetPageControls offset={offset} next={nextOffset} onPage={setOffset} />
          }
        />
      )}

      {selectedEvaluation && (
        <div
          className="ml-notice ml-notice-info"
          style={{ marginTop: 12, fontSize: 13 }}
          data-testid="selected-evaluation-summary"
        >
          <strong>Pinned Evaluation Selection:</strong>{" "}
          <code>{selectedEvaluation.evaluation_id}</code> · decision{" "}
          <code>{selectedEvaluation.decision}</code> · policy{" "}
          <code>{selectedEvaluation.policy_version}</code> · report_digest{" "}
          <code>{selectedEvaluation.report_digest}</code> · dataset_digest{" "}
          <code>{selectedEvaluation.dataset_digest}</code>.{" "}
          {!isApprovalEligibleDecision(selectedEvaluation.decision) && (
            <strong>
              Only <code>{APPROVED_POLICY_DECISION}</code> is eligible for human approval.
            </strong>
          )}
        </div>
      )}
    </section>
  );
}
