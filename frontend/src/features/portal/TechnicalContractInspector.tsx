/**
 * FE06-T03 — Technical Contract Inspector.
 *
 * Displays authoritative published technical contract metadata, limits, units,
 * output semantics, preprocessing requirements, reviewed usage, derived tensor
 * shape summary (when applicable), top-level synthetic request example, and
 * collapsible raw Input/Output JSON Schemas.
 *
 * Incomplete legacy contracts preserve endpoint discovery while disabling
 * schema-driven prediction without synthesizing examples or offering bypasses.
 */

import type { EndpointDetail } from "../../api/prediction/client";
import { ResourceDetailLayout, StatusIndicator } from "../../shared/ui";
import {
  deriveTensorContractSummary,
  formatByteLimit,
  formatTensorAxisSpecs,
} from "./contractAnalysis";

export interface TechnicalContractInspectorProps {
  readonly detail: EndpointDetail;
}

function renderKeyValueTable(
  record: Readonly<Record<string, unknown>>,
  emptyLabel: string,
  testId: string,
) {
  const entries = Object.entries(record);
  if (entries.length === 0) {
    return <span style={{ color: "var(--ml-ink-muted)" }}>{emptyLabel}</span>;
  }
  return (
    <div className="ml-table-wrap" data-testid={testId}>
      <table className="ml-table">
        <thead>
          <tr>
            <th scope="col">Key</th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([key, value]) => (
            <tr key={key}>
              <td>
                <code>{key}</code>
              </td>
              <td>
                {value === null || value === undefined ? (
                  <span style={{ color: "var(--ml-ink-muted)" }}>
                    unspecified (<code>null</code>)
                  </span>
                ) : typeof value === "object" ? (
                  <code style={{ wordBreak: "break-word" }}>{JSON.stringify(value)}</code>
                ) : (
                  <code>{String(value)}</code>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface TechnicalContractBodyProps {
  readonly contract: NonNullable<EndpointDetail["contract"]>;
  readonly requestExample: Record<string, unknown>;
  readonly usage: Record<string, string> | null;
  readonly usageMissingNotice?: string | undefined;
  readonly requestExampleNote?: string | undefined;
}

/**
 * Reusable presentation of published technical contract details (tensor summary,
 * input units, output semantics, preprocessing, reviewed usage, synthetic request example,
 * and collapsible raw Input/Output JSON Schemas). Shared between B1 Portal and B5 Model Registry.
 */
export function TechnicalContractBody(props: TechnicalContractBodyProps) {
  const { contract, requestExample, usage, usageMissingNotice, requestExampleNote } = props;
  const tensorSummary = deriveTensorContractSummary(
    { contract, input_schema_version: contract.input_schema_version, request_example: requestExample },
    requestExample,
  );

  return (
    <>
      {tensorSummary && (
        <section className="ml-card" data-testid="contract-tensor-summary">
          <h3 className="ml-card-title">Tensor Input Contract Summary</h3>
          <p style={{ margin: "0 0 10px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Derived directly from the published runtime <code>input_schema</code> and synthetic{" "}
            <code>request_example</code>. No client-side STFT or waveform preprocessing is
            performed by the browser.
          </p>
          <dl className="ml-dl">
            <dt>{tensorSummary.fixedShape ? "Fixed Per-Sample Shape" : "Variable Array Bounds"}</dt>
            <dd data-testid="tensor-expected-shape">
              <code>{formatTensorAxisSpecs(tensorSummary.axisSpecs)}</code>
              {tensorSummary.fixedShape && tensorSummary.elementsPerSample !== null ? (
                <span>
                  {" "}
                  (<code>{tensorSummary.elementsPerSample.toLocaleString("en-US")}</code> finite
                  numeric values per sample)
                </span>
              ) : (
                <span style={{ color: "var(--ml-ink-secondary)" }}>
                  {" "}
                  (variable dimensions; authoritative validation is enforced by the runtime JSON
                  Schema validator)
                </span>
              )}
            </dd>
            {tensorSummary.signalOrder && (
              <>
                <dt>Required Signal Order</dt>
                <dd data-testid="tensor-signal-order">
                  <code>{tensorSummary.signalOrder.join(", ")}</code>
                </dd>
              </>
            )}
            {tensorSummary.padOrder && (
              <>
                <dt>Required Pad Order</dt>
                <dd data-testid="tensor-pad-order">
                  <code>{tensorSummary.padOrder.join(", ")}</code>
                </dd>
              </>
            )}
            <dt>Batch Range</dt>
            <dd>
              <code>1 – {tensorSummary.maxBatch ?? "unspecified"}</code> instance(s)
            </dd>
          </dl>
        </section>
      )}

      <div className="ml-grid-2">
        <section className="ml-card">
          <h3 className="ml-card-title">Input Units</h3>
          <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Unknown physical units remain explicitly <code>null</code>; units are never fabricated.
          </p>
          {renderKeyValueTable(contract.input_units, "No input units declared.", "contract-input-units")}
        </section>

        <section className="ml-card">
          <h3 className="ml-card-title">Output Semantics</h3>
          <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Exact score and output definitions published with the verified model bundle.
          </p>
          {renderKeyValueTable(
            contract.output_semantics,
            "No output semantics declared.",
            "contract-output-semantics",
          )}
        </section>
      </div>

      <div className="ml-grid-2">
        <section className="ml-card">
          <h3 className="ml-card-title">Preprocessing Requirements</h3>
          {renderKeyValueTable(
            contract.preprocessing,
            "No preprocessing metadata declared.",
            "contract-preprocessing",
          )}
        </section>

        <section className="ml-card">
          <h3 className="ml-card-title">Reviewed Usage & Applicable Conditions</h3>
          {usage ? (
            renderKeyValueTable(usage, "No reviewed usage metadata.", "contract-usage-table")
          ) : (
            <p
              style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-muted)" }}
              data-testid="contract-usage-missing"
            >
              {usageMissingNotice ?? (
                <>
                  No reviewed usage notes returned (<code>usage=null</code>).
                </>
              )}
            </p>
          )}
        </section>
      </div>

      <section className="ml-card">
        <h3 className="ml-card-title">Synthetic Request Example & Raw JSON Schemas</h3>
        <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
          {requestExampleNote ?? (
            <>
              The Playground initializes drafts from the top-level <code>EndpointDetail.request_example</code>{" "}
              without mutating the immutable nested contract template.
            </>
          )}
        </p>

        <details className="ml-portal-details" data-testid="contract-request-example-details">
          <summary>Synthetic Request Example (JSON)</summary>
          <pre className="ml-portal-code" style={{ marginTop: 8 }}>
            {JSON.stringify(requestExample, null, 2)}
          </pre>
        </details>

        <details className="ml-portal-details" data-testid="contract-raw-input-schema">
          <summary>Raw Request JSON Schema (input_schema)</summary>
          <pre className="ml-portal-code" style={{ marginTop: 8 }}>
            {JSON.stringify(contract.input_schema, null, 2)}
          </pre>
        </details>

        <details className="ml-portal-details" data-testid="contract-raw-output-schema">
          <summary>Raw Response JSON Schema (output_schema)</summary>
          <pre className="ml-portal-code" style={{ marginTop: 8 }}>
            {JSON.stringify(contract.output_schema, null, 2)}
          </pre>
        </details>
      </section>
    </>
  );
}

export function TechnicalContractInspector(props: TechnicalContractInspectorProps) {
  const { detail } = props;
  const contract = detail.contract;

  if (detail.contract_status !== "complete" || !contract || !detail.request_example) {
    return (
      <section className="ml-card" data-testid="technical-contract-inspector">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 12,
            flexWrap: "wrap",
          }}
        >
          <h2 className="ml-card-title" style={{ margin: 0 }}>
            Technical Contract
          </h2>
          <StatusIndicator label={`contract: ${detail.contract_status}`} tone="warn" />
        </div>

        <div
          role="status"
          className="ml-notice ml-notice-warn"
          data-testid="incomplete-contract-notice"
        >
          <strong>Incomplete Legacy Contract:</strong> This endpoint is discoverable (
          <code>contract_status={detail.contract_status}</code>), but lacks a complete verified
          technical contract and reviewed usage publication. Schema-driven prediction editing and
          submission are disabled with no validation bypass.
          <p style={{ margin: "6px 0 0 0", fontSize: 12 }}>
            Technical Contract publication is an operator-controlled backend CLI operation (
            <code>bootstrap/prediction_contract_cli.py</code>) and is intentionally not exposed as a
            browser mutation API. Ask the model owner to publish a verified contract for binding{" "}
            <code>{detail.model_binding_id}</code>.
          </p>
        </div>

        <dl className="ml-dl">
          <dt>Endpoint ID</dt>
          <dd>
            <code>{detail.endpoint_id}</code>
          </dd>
          <dt>Model / Version</dt>
          <dd>
            <code>
              {detail.registered_model}@{detail.model_version}
            </code>
          </dd>
          <dt>Input Schema Version</dt>
          <dd>
            {detail.input_schema_version ? (
              <code>{detail.input_schema_version}</code>
            ) : (
              <span style={{ color: "var(--ml-ink-muted)" }}>unspecified (null)</span>
            )}
          </dd>
          <dt>Contract Digest</dt>
          <dd>
            {detail.contract_digest ? (
              <code>{detail.contract_digest}</code>
            ) : (
              <span style={{ color: "var(--ml-ink-muted)" }}>unpublished (null)</span>
            )}
          </dd>
          <dt>Manifest Digest</dt>
          <dd>
            <code>{detail.manifest_digest}</code>
          </dd>
        </dl>
      </section>
    );
  }

  const maxBatch = contract.limits["max_batch"];
  const maxBodyBytes = contract.limits["max_body_bytes"];

  return (
    <div data-testid="technical-contract-inspector">
      <ResourceDetailLayout
        title="Published Technical Contract"
        testId="contract-metadata-card"
        actions={<StatusIndicator label="contract: complete" tone="ok" />}
        metadata={[
          {
            label: "Contract Version",
            value: <code>{contract.contract_version}</code>,
            testId: "contract-version",
          },
          {
            label: "Contract Digest",
            value: <code>{detail.contract_digest ?? "unspecified"}</code>,
            testId: "contract-digest",
          },
          {
            label: "Model Revision",
            value: (
              <code>
                {detail.registered_model}@{detail.model_version} (binding {detail.model_binding_id})
              </code>
            ),
          },
          {
            label: "Manifest Digest",
            value: <code>{detail.manifest_digest}</code>,
          },
          {
            label: "Registry Backend",
            value: <code>{contract.registry_backend}</code>,
          },
          {
            label: "Input Schema Version",
            value: <code>{contract.input_schema_version}</code>,
            testId: "contract-input-schema-version",
          },
          {
            label: "Output Schema Version",
            value: <code>{contract.output_schema_version}</code>,
            testId: "contract-output-schema-version",
          },
          {
            label: "Batch Limit",
            value:
              typeof maxBatch === "number" ? (
                <code>1 – {maxBatch} instance(s)</code>
              ) : (
                <span style={{ color: "var(--ml-ink-muted)" }}>unspecified</span>
              ),
          },
          {
            label: "Payload Limit",
            value: <code>{formatByteLimit(maxBodyBytes)}</code>,
          },
          {
            label: "Usage Revision",
            value:
              detail.usage_revision !== null ? (
                <code>{detail.usage_revision}</code>
              ) : (
                <span style={{ color: "var(--ml-ink-muted)" }}>unspecified (null)</span>
              ),
          },
        ]}
      />

      <TechnicalContractBody
        contract={contract}
        requestExample={detail.request_example}
        usage={detail.usage}
      />
    </div>
  );
}
