/**
 * FE10-T04: Authorization-Sensitive Model Lineage Explorer.
 *
 * Uses `GET /api/v1/model_registry/bindings/{binding_id}/lineage`.
 * - Uses B5's own `"complete" | "incomplete"` status contract (does not import B3's enum).
 * - Displays `run_id` strictly as an authorized identifier without inventing MLflow URLs.
 * - Immediately removes previously visible training or dataset details if a later read
 *   returns `null` (complete -> incomplete transition, B5-V19), without reconstructing
 *   missing lineage from older B3 or B4 local state.
 * - Provides non-mutating upstream links to B4 Training Job Detail and B3 Dataset Version
 *   Detail only when returned and authorized; each destination independently authorizes.
 */

import { useEffect } from "react";

import type { ModelLineageResponse, TrainingBinding } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, StatusIndicator } from "../../shared/ui";
import { DatasetReadState, useDatasetRead, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { invalidGovernanceEvidence, isValidModelLineage } from "./modelGovernanceDomain";

export interface ModelLineagePanelProps extends DatasetWorkspaceProps {
  readonly binding: TrainingBinding;
  /** Emits the latest authoritative lineage (or `null` when unavailable/reloading) for evaluation dataset comparison. */
  readonly onLineageChanged?: (lineage: ModelLineageResponse | null) => void;
}

export function ModelLineagePanel(props: ModelLineagePanelProps) {
  const { runtime, session, binding, onLineageChanged } = props;

  const lineageRead = useDatasetRead(
    { runtime, session },
    { ...scopes.modelLineage, qualifiers: [binding.binding_id, binding.manifest_digest] },
    async (options) => {
      const response = await runtime.managementClient.getModelLineage(binding.binding_id, options);
      if (!isValidModelLineage(response.data, binding.binding_id, binding.manifest_digest)) {
        invalidGovernanceEvidence(
          response,
          `Model lineage for binding '${binding.binding_id}' failed identity or digest verification.`,
        );
      }
      return response.data;
    },
  );

  // Derived purely from the latest authoritative query state; never retains obsolete training/dataset details!
  const lineage = lineageRead.view.kind === "authorized" ? lineageRead.view.data : null;

  useEffect(() => {
    onLineageChanged?.(lineage);
  }, [lineage, onLineageChanged]);

  return (
    <section className="ml-card" style={{ marginTop: 16 }} data-testid="model-lineage-panel">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 10,
        }}
      >
        <h2 className="ml-card-title" style={{ margin: 0 }}>
          Model Lineage (Training &amp; Dataset Provenance)
        </h2>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {lineage && (
            <StatusIndicator
              label={`lineage: ${lineage.status}`}
              tone={lineage.status === "complete" ? "ok" : "warn"}
            />
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={lineageRead.refresh}
            data-testid="model-lineage-refresh"
          >
            Refresh Lineage
          </Button>
        </div>
      </div>

      <DatasetReadState {...lineageRead} />

      {lineage && (
        <>
          <dl className="ml-dl" style={{ marginBottom: 12 }}>
            <dt>Lineage Status</dt>
            <dd>
              <code data-testid="model-lineage-status">{lineage.status}</code>
            </dd>
            <dt>Recorded Run ID</dt>
            <dd>
              <code data-testid="model-lineage-run-id">{lineage.run_id}</code>{" "}
              <span className="ml-muted" style={{ fontSize: 12 }}>
                (returned identifier only; no external MLflow URL is constructed)
              </span>
            </dd>
          </dl>

          {lineage.status === "incomplete" && (
            <div
              className="ml-notice ml-notice-info"
              role="status"
              style={{ marginBottom: 12, fontSize: 13 }}
              data-testid="model-lineage-incomplete-notice"
            >
              <strong>Incomplete Lineage Projection:</strong> Missing training or dataset origin
              details may reflect authorization boundaries (job ownership /{" "}
              <code>ml:jobs:read_all</code> or <code>ml:train</code> /{" "}
              <code>ml:dataset:read</code>) or unavailable provenance records. Incomplete lineage
              does not prove a data integrity defect and is not a universal backend approval
              blocker.
            </div>
          )}

          <div className="ml-grid-2">
            <div className="ml-card" data-testid="model-lineage-training">
              <h3 className="ml-card-title">Training Origin</h3>
              {lineage.training ? (
                <>
                  <dl className="ml-dl">
                    <dt>Training Job ID</dt>
                    <dd>
                      <code data-testid="lineage-training-job-id">{lineage.training.job_id}</code>
                    </dd>
                    <dt>Attempt</dt>
                    <dd>
                      <code>
                        {lineage.training.attempt_id} (#{lineage.training.attempt_number})
                      </code>
                    </dd>
                    <dt>Recipe</dt>
                    <dd>
                      <code>
                        {lineage.training.recipe_id}@{lineage.training.recipe_version}
                      </code>
                    </dd>
                    <dt>Spec Digest</dt>
                    <dd>
                      <code data-testid="lineage-spec-digest">{lineage.training.spec_digest}</code>
                    </dd>
                  </dl>
                  <div style={{ marginTop: 8 }}>
                    <AppLink
                      to={`/studio/training/jobs/${lineage.training.job_id}`}
                      className="ml-btn ml-btn-secondary"
                      data-testid="lineage-open-training-job"
                    >
                      Inspect Training Job
                    </AppLink>
                  </div>
                </>
              ) : (
                <p
                  style={{ margin: 0, fontSize: 13 }}
                  className="ml-muted"
                  data-testid="lineage-training-unavailable"
                >
                  Training origin is not available for the current principal or binding projection.
                </p>
              )}
            </div>

            <div className="ml-card" data-testid="model-lineage-dataset">
              <h3 className="ml-card-title">Dataset Origin</h3>
              {lineage.dataset ? (
                <>
                  <dl className="ml-dl">
                    <dt>Dataset Version</dt>
                    <dd>
                      <code data-testid="lineage-dataset-version">
                        {lineage.dataset.id}@{lineage.dataset.version}
                      </code>
                    </dd>
                    <dt>Content Digest</dt>
                    <dd>
                      <code data-testid="lineage-dataset-digest">
                        {lineage.dataset.content_digest}
                      </code>
                    </dd>
                  </dl>
                  <div style={{ marginTop: 8 }}>
                    <AppLink
                      to={`/studio/datasets/${lineage.dataset.id}/versions/${lineage.dataset.version}`}
                      className="ml-btn ml-btn-secondary"
                      data-testid="lineage-open-dataset-version"
                    >
                      Inspect Dataset Version
                    </AppLink>
                  </div>
                </>
              ) : (
                <p
                  style={{ margin: 0, fontSize: 13 }}
                  className="ml-muted"
                  data-testid="lineage-dataset-unavailable"
                >
                  Dataset origin is not available for the current principal or binding projection.
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
