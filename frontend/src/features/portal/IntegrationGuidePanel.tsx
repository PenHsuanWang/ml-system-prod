/**
 * FE06-T08 — Endpoint-Specific Integration Guide.
 *
 * Provides concise, sanitized developer integration instructions grounded strictly in the
 * actual published EndpointDetail and PublicTechnicalContract:
 * - Endpoint identity, HTTP method, trusted same-origin path
 * - Authentication requirements using placeholders only (never embeds real tokens or hostnames)
 * - Copyable curl & fetch examples + synthetic JSON payload
 * - Payload limits, backend error codes, retry limitations, and provenance interpretation
 * - Clear boundary between human self-service interaction, developer guidance, and out-of-scope M2M qualification
 */

import { useLayoutEffect, useRef, useState } from "react";

import type { EndpointDetail } from "../../api/prediction/client";
import { Button, ResourceDetailLayout, StatusIndicator } from "../../shared/ui";
import {
  buildSanitizedIntegrationSnippets,
  formatByteLimit,
} from "./contractAnalysis";

export interface IntegrationGuidePanelProps {
  readonly detail: EndpointDetail;
}

function CopyableCodeBlock(props: {
  readonly title: string;
  readonly code: string;
  readonly copyLabel: string;
  readonly testId: string;
}) {
  const { title, code, copyLabel, testId } = props;
  const [copyStatus, setCopyStatus] = useState<"copied" | "unavailable" | null>(null);
  const copySequence = useRef(0);
  useLayoutEffect(() => {
    setCopyStatus(null);
    return () => { copySequence.current += 1; };
  }, [code]);

  const handleCopy = async () => {
    const sequence = ++copySequence.current;
    setCopyStatus(null);
    let status: "copied" | "unavailable";
    try {
      await navigator.clipboard.writeText(code);
      status = "copied";
    } catch {
      status = "unavailable";
    }
    if (copySequence.current === sequence) setCopyStatus(status);
  };

  return (
    <div style={{ marginBottom: 14 }} data-testid={testId}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          marginBottom: 6,
        }}
      >
        <strong style={{ fontSize: 13 }}>{title}</strong>
        <Button size="sm" onClick={() => void handleCopy()} data-testid={`${testId}-copy`}>
          {copyLabel}
        </Button>
      </div>
      <p role="status" className="ml-portal-copy-feedback" data-testid={`${testId}-copy-status`}>
        {copyStatus === "copied" ? "Example copied." : copyStatus === "unavailable" ? "Copy failed. Select and copy the example manually." : ""}
      </p>
      <pre className="ml-portal-code">{code}</pre>
    </div>
  );
}

const GATEWAY_ERROR_GUIDANCE: readonly (readonly [string, string])[] = [
  ["401 Unauthorized", "Missing, invalid, expired, or revoked Bearer session. Re-authenticate via Management identity login."],
  ["403 Forbidden", "Authenticated principal lacks the ml:predict permission for Prediction Gateway."],
  ["404 Not Found", "Endpoint ID is unknown, inactive, or not assigned to your tenant."],
  ["413 Payload Too Large", "Request body exceeds the 8 MiB Gateway ceiling. Reduce batch size and inspect X-Request-ID header."],
  ["422 Unprocessable Entity", "Payload failed schema validation, value range, batch size, or required signal/pad order checks."],
  ["429 / 503 / 504", "Transient capacity, transport, or serving deadline issue. Apply bounded backoff and contact the owner if failures persist."],
];

export function IntegrationGuidePanel(props: IntegrationGuidePanelProps) {
  const { detail } = props;
  const snippets = buildSanitizedIntegrationSnippets(detail);
  const contract = detail.contract;
  const maxBatch = contract?.limits["max_batch"];
  const maxBodyBytes = contract?.limits["max_body_bytes"] ?? 8_388_608;

  return (
    <div data-testid="integration-guide-panel">
      <ResourceDetailLayout
        title="Endpoint Integration Summary"
        testId="integration-guide-summary"
        actions={
          <StatusIndicator
            label={`contract: ${detail.contract_status}`}
            tone={detail.contract_status === "complete" ? "ok" : "warn"}
          />
        }
        metadata={[
          {
            label: "Endpoint ID",
            value: <code>{detail.endpoint_id}</code>,
          },
          {
            label: "Active Model Revision",
            value: (
              <code>
                {detail.registered_model}@{detail.model_version} (gen {detail.generation})
              </code>
            ),
          },
          {
            label: "HTTP Method & Path",
            value: (
              <code data-testid="integration-predict-path">POST {snippets.predictPath}</code>
            ),
          },
          {
            label: "Authentication",
            value: (
              <span>
                <code>Authorization: Bearer &lt;ACCESS_TOKEN&gt;</code> with{" "}
                <code>ml:predict</code> (obtained via <code>POST /mgmt/api/v1/identity/login</code>)
              </span>
            ),
          },
          {
            label: "Input / Output Schema",
            value: contract ? (
              <code>
                {contract.input_schema_version} / {contract.output_schema_version}
              </code>
            ) : (
              <span style={{ color: "var(--ml-ink-muted)" }}>incomplete contract</span>
            ),
          },
          {
            label: "Payload Limits",
            value: (
              <code>
                {typeof maxBatch === "number" ? `max_batch=${maxBatch}, ` : ""}
                max_body_bytes={formatByteLimit(maxBodyBytes)}
              </code>
            ),
          },
        ]}
      />

      <section className="ml-card">
        <h3 className="ml-card-title">Sanitized HTTP Examples</h3>
        {snippets.canGenerateRunnableExample && snippets.curlExample && snippets.fetchExample ? (
          <>
            <div className="ml-notice ml-notice-info" style={{ fontSize: 12 }}>
              Examples are generated strictly from the published synthetic{" "}
              <code>request_example</code> using explicit placeholders (
              <code>&lt;PLATFORM_ORIGIN&gt;</code>, <code>&lt;ACCESS_TOKEN&gt;</code>) and the
              trusted same-origin Gateway path. Active session credentials and internal Serving
              addresses are never embedded.
            </div>

            <CopyableCodeBlock
              title="curl Example"
              code={snippets.curlExample}
              copyLabel="Copy curl"
              testId="integration-curl-example"
            />

            <CopyableCodeBlock
              title="Browser / Fetch Example"
              code={snippets.fetchExample}
              copyLabel="Copy fetch"
              testId="integration-fetch-example"
            />

            {snippets.requestExampleJson && (
              <details className="ml-portal-details" data-testid="integration-synthetic-payload">
                <summary>
                  Synthetic Request JSON Payload{" "}
                  {snippets.usesFilePayloadReference ? "(save as request.json for curl)" : ""}
                </summary>
                <div style={{ marginTop: 8 }}>
                  <CopyableCodeBlock
                    title="request.json (Synthetic Example)"
                    code={snippets.requestExampleJson}
                    copyLabel="Copy JSON"
                    testId="integration-json-example"
                  />
                </div>
              </details>
            )}
          </>
        ) : (
          <div
            className="ml-notice ml-notice-warn"
            role="status"
            data-testid="integration-incomplete-contract-notice"
          >
            <strong>Runnable Examples Disabled — Incomplete Technical Contract:</strong> This
            endpoint has <code>contract_status={detail.contract_status}</code> without a complete
            published technical contract and synthetic <code>request_example</code>. The Portal does
            not fabricate prediction payloads for incomplete contracts.
            <p style={{ margin: "6px 0 0 0", fontSize: 12 }}>
              Technical Contract publication is an operator-controlled backend CLI operation (
              <code>bootstrap/prediction_contract_cli.py</code>). Ask the model owner to publish a
              verified contract for binding <code>{detail.model_binding_id}</code> before
              integrating callers.
            </p>
          </div>
        )}
      </section>

      <div className="ml-grid-2">
        <section className="ml-card">
          <h3 className="ml-card-title">Error Handling & Retry Limitations</h3>
          <div className="ml-notice ml-notice-warn" style={{ fontSize: 12 }}>
            <strong>No Idempotency or Replay Contract:</strong>{" "}
            <code>POST {snippets.predictPath}</code> has no idempotency-key contract. Retrying a
            prediction can execute inference again and may route to a newer model generation. Never
            issue blind automatic retries.
          </div>
          <div className="ml-table-wrap">
            <table className="ml-table">
              <thead>
                <tr>
                  <th scope="col">HTTP Status</th>
                  <th scope="col">Caller Action</th>
                </tr>
              </thead>
              <tbody>
                {GATEWAY_ERROR_GUIDANCE.map(([status, guidance]) => (
                  <tr key={status}>
                    <td>
                      <code>{status}</code>
                    </td>
                    <td>{guidance}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="ml-card">
          <h3 className="ml-card-title">Provenance & Scope Boundary</h3>
          <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>
            <strong>Provenance Interpretation:</strong> Every successful prediction returns{" "}
            <code>request_id</code> and <code>provenance</code> (<code>endpoint_id</code>,{" "}
            <code>deployment_id</code>, <code>generation</code>, <code>registered_model</code>,{" "}
            <code>model_version</code>, <code>input_schema_version</code>, <code>spec_digest</code>,{" "}
            <code>manifest_digest</code>, and <code>pod_uid</code>). Persist caller-side provenance
            from the actual response rather than assuming pre-submit discovery metadata remained
            unchanged.
          </p>
          <dl className="ml-dl" style={{ gridTemplateColumns: "170px 1fr" }}>
            <dt>Human Self-Service</dt>
            <dd>
              Interactive inspection and single-execution testing in the Model Service Portal under
              a volatile memory-only session (no persistent browser prediction history).
            </dd>
            <dt>Developer Guidance</dt>
            <dd>
              Contract-grounded HTTP paths, schemas, limits, and error semantics for application
              integration tests.
            </dd>
            <dt>Production M2M</dt>
            <dd data-testid="integration-m2m-boundary">
              Formal machine-to-machine production qualification, API key management, and
              caller-owned audit storage are outside Release 1 Model Service Portal scope.
            </dd>
          </dl>
        </section>
      </div>
    </div>
  );
}
