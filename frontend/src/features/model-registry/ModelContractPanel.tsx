/**
 * FE10-T03: Published Inference Contract Inspector.
 *
 * Uses `GET /api/v1/model_registry/bindings/{binding_id}/contract`.
 * Reuses B1's `TechnicalContractBody` & `formatByteLimit` so there is no second schema
 * renderer, while faithfully distinguishing:
 * - Complete contract + reviewed usage (`status === "complete"`),
 * - Partial contract: verified technical contract + `contract_digest` with missing/incomplete
 *   reviewed usage (`status === "incomplete"` & `contract !== null`),
 * - Absent technical contract (`status === "incomplete"` & `contract === null`).
 *
 * Strictly enforces "Registry is not serving": `request_example` is read-only and never
 * executable against an invented serving endpoint.
 */

import type { TrainingBinding } from "../../api/management/client";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, ResourceDetailLayout, StatusIndicator } from "../../shared/ui";
import { DatasetReadState, useDatasetRead, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { formatByteLimit } from "../portal/contractAnalysis";
import { TechnicalContractBody } from "../portal/TechnicalContractInspector";
import { invalidGovernanceEvidence, isValidModelContract } from "./modelGovernanceDomain";

export interface ModelContractPanelProps extends DatasetWorkspaceProps {
  readonly binding: TrainingBinding;
}

export function ModelContractPanel(props: ModelContractPanelProps) {
  const { runtime, session, binding } = props;

  const contractRead = useDatasetRead(
    { runtime, session },
    { ...scopes.modelContract, qualifiers: [binding.binding_id, binding.manifest_digest] },
    async (options) => {
      const response = await runtime.managementClient.getModelContract(binding.binding_id, options);
      if (!isValidModelContract(response.data, binding.binding_id, binding.manifest_digest)) {
        invalidGovernanceEvidence(
          response,
          `Published contract for binding '${binding.binding_id}' failed identity or digest verification.`,
        );
      }
      return response.data;
    },
  );

  const data = contractRead.view.data;

  return (
    <section className="ml-card" style={{ marginTop: 16 }} data-testid="model-contract-panel">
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
          Published Inference Contract &amp; Reviewed Usage
        </h2>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {data && (
            <StatusIndicator
              label={
                data.status === "complete"
                  ? "contract: complete"
                  : data.contract !== null
                    ? "contract: incomplete (usage review missing)"
                    : "contract: incomplete (technical contract absent)"
              }
              tone={data.status === "complete" ? "ok" : "warn"}
            />
          )}
          <Button
            size="sm"
            variant="secondary"
            onClick={contractRead.refresh}
            data-testid="model-contract-refresh"
          >
            Refresh Contract
          </Button>
        </div>
      </div>

      <p style={{ margin: "0 0 12px 0", fontSize: 12 }} className="ml-muted">
        Model Registry displays immutable contract templates only — it is not a serving runtime
        and does not execute predictions. Active endpoint invocation belongs to the Model Service
        Portal.
      </p>

      <DatasetReadState {...contractRead} />

      {data && data.contract === null && (
        <div
          className="ml-notice ml-notice-warn"
          role="status"
          data-testid="model-contract-absent-notice"
        >
          <strong>Technical Contract Not Published (<code>status=incomplete</code>):</strong> No
          verified technical contract or <code>contract_digest</code> is currently recorded for
          binding <code>{data.binding_id}</code>. An incomplete contract does not automatically
          mean the binding is corrupt, nor does it establish deployment eligibility. Contract
          publication is an operator-controlled CLI workflow (
          <code>bootstrap/prediction_contract_cli.py</code>).
        </div>
      )}

      {data && data.contract !== null && (
        <>
          {data.status === "incomplete" && (
            <div
              className="ml-notice ml-notice-warn"
              role="status"
              style={{ marginBottom: 12 }}
              data-testid="model-contract-partial-usage-notice"
            >
              <strong>Partial Contract (<code>status=incomplete</code>):</strong> A digest-verified
              technical contract is present (<code>contract_digest={data.contract_digest}</code>),
              but reviewed usage is absent or unverified (<code>usage=null</code>,{" "}
              <code>usage_revision=null</code>). Verified technical metadata is preserved below;
              reviewed usage is never fabricated, and overall status remains{" "}
              <code>incomplete</code>.
            </div>
          )}

          <ResourceDetailLayout
            title="Technical Contract Metadata"
            testId="model-contract-metadata"
            metadata={[
              {
                label: "Overall Status",
                value: <code data-testid="model-contract-status">{data.status}</code>,
              },
              {
                label: "Contract Version",
                value: <code>{data.contract.contract_version}</code>,
              },
              {
                label: "Contract Digest",
                value: <code data-testid="model-contract-digest">{data.contract_digest}</code>,
              },
              {
                label: "Manifest Digest",
                value: <code>{data.manifest_digest}</code>,
              },
              {
                label: "Registry Backend",
                value: <code>{data.contract.registry_backend}</code>,
              },
              {
                label: "Input Schema Version",
                value: (
                  <code data-testid="model-contract-input-schema-version">
                    {data.contract.input_schema_version}
                  </code>
                ),
              },
              {
                label: "Output Schema Version",
                value: (
                  <code data-testid="model-contract-output-schema-version">
                    {data.contract.output_schema_version}
                  </code>
                ),
              },
              {
                label: "Batch Limit",
                value:
                  typeof data.contract.limits["max_batch"] === "number" ? (
                    <code>1 – {data.contract.limits["max_batch"]} instance(s)</code>
                  ) : (
                    <span className="ml-muted">unspecified</span>
                  ),
              },
              {
                label: "Payload Limit",
                value: <code>{formatByteLimit(data.contract.limits["max_body_bytes"])}</code>,
              },
              {
                label: "Usage Revision",
                value:
                  data.usage_revision !== null ? (
                    <code data-testid="model-contract-usage-revision">{data.usage_revision}</code>
                  ) : (
                    <span className="ml-muted" data-testid="model-contract-usage-revision">
                      unspecified (null)
                    </span>
                  ),
              },
            ]}
          />

          <TechnicalContractBody
            contract={data.contract}
            requestExample={data.contract.request_example}
            usage={data.usage}
            usageMissingNotice="Reviewed usage is not published or could not be verified (usage=null, usage_revision=null). No usage text is fabricated."
            requestExampleNote="Immutable synthetic request template from the published technical contract. Read-only in Model Registry; not executable against any serving URL."
          />
        </>
      )}
    </section>
  );
}
