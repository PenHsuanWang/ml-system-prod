/**
 * FE06-T06 — Workload-Aware & Generic Prediction Result + Execution Provenance Presentation.
 *
 * Renders actual HTTP prediction outputs returned by the Gateway:
 * - EBM neural outputs (`mu`, `sigma`, `raw_nn_score`, `score_kind`, expandable `latent` vector)
 * - MLP classification outputs (`class_id`, `label`, `score`, `score_kind`)
 * - Generic key/value fallback for any other approved workload shape
 * - Raw JSON output inspection
 * - Authoritative Execution Provenance kept strictly distinct from discovered metadata
 */

import type { ExecutedPredictionState } from "../../shared/prediction/predictionController";
import type { StaleContractState } from "../../shared/prediction/provenance";
import { DiagnosticReference, StatusIndicator } from "../../shared/ui";
import {
  classifyPredictionRows,
  type EbmPredictionRow,
  type OutputClassificationContext,
} from "./contractAnalysis";

export interface PredictionOutputViewProps {
  readonly execution: ExecutedPredictionState;
  readonly staleState: StaleContractState;
  readonly contractContext?: OutputClassificationContext | undefined;
}

function EbmLatentPreview(props: { readonly row: EbmPredictionRow }) {
  const { row } = props;
  const preview = row.latent.slice(0, 6).map((v) => Number(v.toFixed(4))).join(", ");
  return (
    <details className="ml-portal-details" style={{ marginTop: 4 }} data-testid={`ebm-latent-${row.index}`}>
      <summary>
        <code>latent[{row.latent.length}]</code>{" "}
        <span style={{ color: "var(--ml-ink-muted)", fontWeight: 400 }}>
          [{preview}
          {row.latent.length > 6 ? ", ..." : ""}]
        </span>
      </summary>
      <pre className="ml-portal-code" style={{ marginTop: 6, maxHeight: 180 }}>
        {JSON.stringify(row.latent)}
      </pre>
    </details>
  );
}

export function PredictionOutputView(props: PredictionOutputViewProps) {
  const { execution, staleState, contractContext } = props;
  const { result, httpStatus, requestId, provenanceComparison, discoveredAtSubmit } = execution;
  const provenance = result.provenance;
  const effectiveContext: OutputClassificationContext = {
    outputSchemaVersion: contractContext?.outputSchemaVersion ?? null,
    inputSchemaVersion: contractContext?.inputSchemaVersion ?? provenance.input_schema_version,
    outputSemantics: contractContext?.outputSemantics ?? null,
  };
  const classified = classifyPredictionRows(
    result.predictions as readonly unknown[],
    effectiveContext,
  );

  const hasEbm = classified.some((row) => row.kind === "ebm");
  const hasMlp = classified.some((row) => row.kind === "mlp");

  return (
    <div data-testid="prediction-result-panel">
      <section className="ml-card">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginBottom: 10,
            flexWrap: "wrap",
          }}
        >
          <h3 className="ml-card-title" style={{ margin: 0 }}>
            Prediction Response (HTTP <code>{httpStatus}</code>)
          </h3>
          <StatusIndicator
            label={
              provenanceComparison.matched
                ? "provenance matched discovery"
                : "provenance changed during execution"
            }
            tone={provenanceComparison.matched ? "ok" : "warn"}
          />
        </div>

        <div style={{ marginBottom: 10 }}>
          <span style={{ fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Request ID:{" "}
            <code data-testid="prediction-request-id">{requestId ?? "none"}</code>
          </span>
          <div>
            <DiagnosticReference
              requestId={requestId}
              status={httpStatus}
              service="prediction"
            />
          </div>
        </div>

        {!provenanceComparison.matched && (
          <div
            role="alert"
            className="ml-notice ml-notice-warn"
            data-testid="provenance-mismatch-warning"
          >
            <strong>Route or Model Changed During Execution:</strong> Returned execution provenance
            differs from the endpoint detail captured before submission (
            {provenanceComparison.diffs
              .map((d) => `${d.field}: ${String(d.discovered)} -> ${String(d.executed)}`)
              .join(", ")}
            ).{" "}
            {staleState === "refreshing"
              ? "Refreshing authoritative endpoint detail now..."
              : staleState === "refresh_failed"
                ? "Endpoint detail refresh failed; retry refresh before submitting again."
                : staleState === "awaiting_review"
                  ? "Endpoint detail was reloaded; review and acknowledge the updated contract before submitting again."
                  : "This execution result remains permanently associated with its actual executed provenance below."}
          </div>
        )}

        {hasEbm && (
          <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            EBM neural outputs report <code>mu</code>, <code>sigma</code> (latent-feature standard
            deviation), <code>raw_nn_score</code>, and <code>latent</code>. Scores are uncalibrated
            model outputs per contract semantics (not calibrated probabilities or confidence
            intervals).
          </p>
        )}

        {hasMlp && !hasEbm && (
          <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
            Classification scores are raw uncalibrated model outputs (
            <code>uncalibrated_softmax</code>), not calibrated probabilities unless explicitly
            certified by the contract.
          </p>
        )}

        {classified.length === 0 ? (
          <p style={{ fontSize: 13, color: "var(--ml-ink-muted)" }}>
            Gateway returned an empty predictions array.
          </p>
        ) : (
          <div className="ml-table-wrap" data-testid="prediction-structured-outputs">
            <table className="ml-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Actual Output Values</th>
                </tr>
              </thead>
              <tbody>
                {classified.map((row) => (
                  <tr key={row.index} data-testid={`prediction-row-${row.index}`}>
                    <td>
                      <code>{row.index + 1}</code>
                    </td>
                    <td>
                      {row.kind === "ebm" ? (
                        <div data-testid={`ebm-output-${row.index}`}>
                          <dl className="ml-dl" style={{ gridTemplateColumns: "130px 1fr" }}>
                            <dt>mu</dt>
                            <dd>
                              <code>{row.mu}</code>
                            </dd>
                            <dt>sigma (latent std)</dt>
                            <dd>
                              <code>{row.sigma}</code>
                            </dd>
                            <dt>raw_nn_score</dt>
                            <dd>
                              <code>{row.raw_nn_score}</code>
                            </dd>
                            <dt>score_kind</dt>
                            <dd>
                              {row.score_kind ? (
                                <code>{row.score_kind}</code>
                              ) : (
                                <span style={{ color: "var(--ml-ink-muted)" }}>not reported</span>
                              )}
                            </dd>
                          </dl>
                          <EbmLatentPreview row={row} />
                        </div>
                      ) : row.kind === "mlp" ? (
                        <dl
                          className="ml-dl"
                          style={{ gridTemplateColumns: "130px 1fr" }}
                          data-testid={`mlp-output-${row.index}`}
                        >
                          <dt>label / class_id</dt>
                          <dd>
                            <code>{row.label}</code> (class <code>{row.class_id}</code>)
                          </dd>
                          <dt>score</dt>
                          <dd>
                            <code>{row.score}</code>
                          </dd>
                          <dt>score_kind</dt>
                          <dd>
                            {row.score_kind ? (
                              <code>{row.score_kind}</code>
                            ) : (
                              <span style={{ color: "var(--ml-ink-muted)" }}>not reported</span>
                            )}
                          </dd>
                        </dl>
                      ) : (
                        <dl
                          className="ml-dl"
                          style={{ gridTemplateColumns: "140px 1fr" }}
                          data-testid={`generic-output-${row.index}`}
                        >
                          {row.fields.map(([k, v]) => (
                            <div key={k} style={{ display: "contents" }}>
                              <dt>{k}</dt>
                              <dd>
                                <code>
                                  {typeof v === "object" && v !== null
                                    ? JSON.stringify(v)
                                    : String(v)}
                                </code>
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <details className="ml-portal-details" style={{ marginTop: 10 }}>
          <summary>Raw Response JSON (predictions)</summary>
          <pre
            className="ml-portal-code"
            data-testid="prediction-outputs-json"
            style={{ marginTop: 8 }}
          >
            {JSON.stringify(result.predictions, null, 2)}
          </pre>
        </details>
      </section>

      <section className="ml-card" data-testid="prediction-provenance-panel">
        <h3 className="ml-card-title">Execution Provenance (Authoritative Serving Identity)</h3>
        <p style={{ margin: "0 0 10px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
          Fields below were returned directly by the Prediction Gateway for this execution. They are
          kept separate from pre-submit discovery metadata (discovered generation{" "}
          <code>{discoveredAtSubmit.generation}</code>, model{" "}
          <code>
            {discoveredAtSubmit.registered_model}@{discoveredAtSubmit.model_version}
          </code>
          ) and are never relabeled after subsequent contract refreshes.
        </p>
        <dl className="ml-dl">
          <dt>Request ID</dt>
          <dd>
            <code>{result.request_id}</code>
          </dd>
          <dt>Endpoint ID</dt>
          <dd data-testid="provenance-endpoint-id">
            <code>{provenance.endpoint_id}</code>
          </dd>
          <dt>Deployment ID</dt>
          <dd data-testid="provenance-deployment">
            <code>{provenance.deployment_id}</code> (gen <code>{provenance.generation}</code>)
          </dd>
          <dt>Registered Model</dt>
          <dd data-testid="provenance-model">
            <code>
              {provenance.registered_model}@{provenance.model_version}
            </code>
          </dd>
          <dt>Input Schema Version</dt>
          <dd>
            <code>{provenance.input_schema_version}</code>
          </dd>
          <dt>Spec Digest</dt>
          <dd>
            <code>{provenance.spec_digest}</code>
          </dd>
          <dt>Manifest Digest</dt>
          <dd>
            <code>{provenance.manifest_digest}</code>
          </dd>
          <dt>Pod UID</dt>
          <dd>
            <code>{provenance.pod_uid || "(local process)"}</code>
          </dd>
        </dl>
      </section>
    </div>
  );
}
