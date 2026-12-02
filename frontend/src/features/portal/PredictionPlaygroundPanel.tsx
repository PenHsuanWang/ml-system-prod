/**
 * FE06-T04 / T05 / T06 / T07 — Schema-Driven Prediction Playground Panel.
 *
 * Uses the single authoritative `usePredictionEndpoint` hook, `PredictionSchemaCache`,
 * `evaluatePredictionDraft`, and `evaluatePredictionSubmissionGuard`:
 * - Explicit eligibility gate surfacing all preconditions without Raw JSON bypass
 * - Schema-driven structured form (MLP & compatible scalar schemas) + lossless Raw JSON editor (EBM & complex tensors)
 * - Dynamic read-only tensor shape summary derived strictly from the runtime contract/draft
 * - Live exact UTF-8 byte counter and field/schema validation feedback
 * - Explicit Run Prediction action with duplicate-click lock & zero automatic retries
 * - Stale-contract / generation-change warning, authoritative detail refresh, and explicit user review gate
 */

import type { EndpointDetail } from "../../api/prediction/client";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import type { UsePredictionEndpointResult } from "../../shared/prediction/predictionController";
import type { PredictionCapabilityGate } from "../../shared/prediction/provenance";
import {
  selectEnumOptionByIndex,
  type BasicFormScalarField,
} from "../../shared/schema/predictionSchema";
import { Button, ErrorState, StatusIndicator } from "../../shared/ui";
import {
  deriveTensorContractSummary,
  formatByteLimit,
  formatTensorAxisSpecs,
} from "./contractAnalysis";
import { PredictionOutputView } from "./PredictionOutputView";

export interface PredictionPlaygroundPanelProps {
  readonly session: SessionSnapshot;
  readonly detail: EndpointDetail;
  readonly predictionCapabilityGate: PredictionCapabilityGate;
  readonly engine: UsePredictionEndpointResult;
}

function readInstanceFieldValue(
  parsedValue: unknown,
  instanceIndex: number,
  wrapperKey: string | null,
  fieldName: string,
): unknown {
  if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
    return undefined;
  }
  const instances = (parsedValue as Record<string, unknown>)["instances"];
  if (!Array.isArray(instances)) return undefined;
  const item = instances[instanceIndex];
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  const container =
    wrapperKey !== null
      ? (item as Record<string, unknown>)[wrapperKey]
      : (item as Record<string, unknown>);
  if (typeof container !== "object" || container === null || Array.isArray(container)) {
    return undefined;
  }
  return (container as Record<string, unknown>)[fieldName];
}

function findFieldValidationErrors(
  validationErrors: readonly string[],
  instanceIndex: number,
  wrapperKey: string | null,
  fieldName: string,
): readonly string[] {
  const exactPrefix = wrapperKey
    ? `/instances/${instanceIndex}/${wrapperKey}/${fieldName}`
    : `/instances/${instanceIndex}/${fieldName}`;
  return validationErrors.filter(
    (err) => err.startsWith(`${exactPrefix}:`) || err.includes(`'${fieldName}'`),
  );
}

export function PredictionPlaygroundPanel(props: PredictionPlaygroundPanelProps) {
  const { session, detail, predictionCapabilityGate, engine } = props;
  const {
    prepared,
    evaluated,
    state,
    submissionGuard,
    canSubmit,
    detailFetching,
    detailFailure,
  } = engine;

  const basicForm = prepared?.supported && prepared.form.supported ? prepared.form : null;
  const tensorSummary = deriveTensorContractSummary(
    detail,
    state.draft?.parseError === null ? state.draft.parsedValue : detail.request_example,
  );

  const instancesArray =
    state.draft &&
    state.draft.parseError === null &&
    typeof state.draft.parsedValue === "object" &&
    state.draft.parsedValue !== null &&
    Array.isArray((state.draft.parsedValue as Record<string, unknown>)["instances"])
      ? ((state.draft.parsedValue as Record<string, unknown>)["instances"] as unknown[])
      : [];

  const contractComplete = Boolean(
    detail.contract_status === "complete" && detail.contract && detail.request_example,
  );

  const eligibilityChecks: readonly { readonly label: string; readonly ok: boolean }[] = [
    {
      label: "Authenticated session",
      ok: session.status === "authenticated" && session.principal !== null,
    },
    {
      label: `Prediction capability (${predictionCapabilityGate})`,
      ok: predictionCapabilityGate === "available",
    },
    {
      label: `Technical contract (${detail.contract_status})`,
      ok: contractComplete,
    },
    {
      label: "Runtime schema validator",
      ok: Boolean(prepared?.supported),
    },
    {
      label: "Valid request payload & identity",
      ok: Boolean(evaluated?.canSubmit),
    },
    {
      label: "Serialized UTF-8 size limit",
      ok: Boolean(evaluated && !evaluated.exceedsByteLimit),
    },
    {
      label: `Contract freshness (${state.staleState})`,
      ok: state.staleState === "fresh" && !detailFetching && !detailFailure,
    },
  ];

  if (!contractComplete) {
    return (
      <section className="ml-card" data-testid="prediction-playground-panel">
        <div
          role="status"
          className="ml-notice ml-notice-warn"
          data-testid="incomplete-contract-notice"
        >
          <strong>Prediction Disabled — Incomplete Technical Contract:</strong> Endpoint{" "}
          <code>{detail.endpoint_id}</code> has{" "}
          <code>contract_status={detail.contract_status}</code>. Schema-driven editing and
          submission are disabled with no Raw JSON bypass. Ask the model owner to publish a verified
          contract before executing inference.
        </div>
      </section>
    );
  }

  return (
    <div data-testid="prediction-playground-panel">
      <section className="ml-card" data-testid="prediction-eligibility-gate">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <h3 className="ml-card-title" style={{ margin: 0 }}>
            Prediction Eligibility Gate
          </h3>
          <StatusIndicator
            label={canSubmit ? "ready to submit" : "submission blocked"}
            tone={canSubmit ? "ok" : "warn"}
            testId="eligibility-gate-status"
          />
        </div>
        <p style={{ margin: "4px 0 0 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
          Discovery reports <code>readiness={detail.readiness}</code> (does not block submission;
          Prediction Gateway checks live Serving readiness authoritatively on{" "}
          <code>POST {detail.predict_url}</code>).
        </p>
        <ul className="ml-portal-gate-list">
          {eligibilityChecks.map((chk) => (
            <li key={chk.label}>
              <StatusIndicator label={chk.label} tone={chk.ok ? "ok" : "warn"} />
            </li>
          ))}
        </ul>
      </section>

      <div className="ml-portal-playground-grid">
        <section className="ml-card" data-testid="prediction-editor-container">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginBottom: 12,
              flexWrap: "wrap",
            }}
          >
            <h3 className="ml-card-title" style={{ margin: 0 }}>
              Request Editor
            </h3>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <Button
                size="sm"
                variant={state.editorMode === "form" ? "primary" : "secondary"}
                data-testid="mode-form-button"
                disabled={!prepared?.supported || !prepared.form.supported}
                onClick={() => engine.setEditorMode("form")}
              >
                Structured Form
              </Button>
              <Button
                size="sm"
                variant={state.editorMode === "json" ? "primary" : "secondary"}
                data-testid="mode-json-button"
                onClick={() => engine.setEditorMode("json")}
              >
                Raw JSON Editor
              </Button>
              <Button
                size="sm"
                data-testid="reset-example-button"
                onClick={engine.resetToExample}
              >
                Load Synthetic Example
              </Button>
            </div>
          </div>

          {prepared && !prepared.supported && (
            <div
              role="alert"
              className="ml-notice ml-notice-danger"
              data-testid="schema-unsupported-notice"
            >
              <strong>Schema Validation Blocked Fail-Closed ({prepared.code}):</strong>{" "}
              {prepared.reason}
            </div>
          )}

          {prepared?.supported && !prepared.form.supported && (
            <div className="ml-notice ml-notice-info" data-testid="form-unsupported-notice">
              Structured scalar form is unavailable for this schema ({prepared.form.reason}). Edit
              and validate the complete payload losslessly in Raw JSON mode below.
            </div>
          )}

          {tensorSummary && (
            <div
              className="ml-notice"
              style={{ fontSize: 12 }}
              data-testid="playground-tensor-summary"
            >
              <strong>Tensor Payload Summary (Read-Only):</strong>{" "}
              {tensorSummary.fixedShape ? "Fixed schema shape" : "Schema bounds"}{" "}
              <code>{formatTensorAxisSpecs(tensorSummary.axisSpecs)}</code>
              {tensorSummary.fixedShape && tensorSummary.elementsPerSample !== null && (
                <>
                  {" "}
                  (<code>{tensorSummary.elementsPerSample.toLocaleString("en-US")}</code> values)
                </>
              )}
              {tensorSummary.observedInstanceCount !== null && (
                <>
                  {" "}
                  · Draft: <code>{tensorSummary.observedInstanceCount}</code> instance(s)
                  {tensorSummary.observedFirstSample &&
                    (tensorSummary.observedFirstSample.uniform ? (
                      <>
                        {" "}
                        · First-sample observed shape{" "}
                        <code>
                          [{tensorSummary.observedFirstSample.firstPathDimensions.join(", ")}]
                        </code>
                        {tensorSummary.observedFirstSample.truncatedCheck
                          ? " (partial check; full validation enforced by schema validator)"
                          : ""}
                      </>
                    ) : (
                      <>
                        {" "}
                        ·{" "}
                        <strong style={{ color: "var(--ml-status-danger-fg)" }}>
                          Irregular / non-uniform nested array detected in first sample
                        </strong>{" "}
                        (first path{" "}
                        <code>
                          [{tensorSummary.observedFirstSample.firstPathDimensions.join(", ")}]
                        </code>
                        )
                      </>
                    ))}
                </>
              )}
              . Runtime JSON Schema validation remains authoritative for the complete payload.
            </div>
          )}

          {state.editorMode === "form" && basicForm && state.draft && (
            <div data-testid="structured-form-view" style={{ marginBottom: 12 }}>
              {state.draft.parseError !== null ? (
                <div
                  role="alert"
                  className="ml-notice ml-notice-danger"
                  data-testid="form-blocked-invalid-json"
                >
                  Raw JSON draft is currently invalid ({state.draft.parseError}). Switch to Raw JSON
                  Editor or click Load Synthetic Example to recover.
                </div>
              ) : (
                <div>
                  <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
                    Bound contract: endpoint <code>{detail.endpoint_id}</code>, input schema{" "}
                    <code>{prepared?.supported ? (prepared.expectedSchemaVersion ?? "unspecified") : "unspecified"}</code>.
                  </p>
                  {instancesArray.map((_inst, idx) => (
                    <fieldset
                      key={idx}
                      data-testid={`instance-row-${idx}`}
                      style={{
                        border: "1px solid var(--ml-border-subtle)",
                        borderRadius: "var(--ml-radius-sm)",
                        padding: 10,
                        marginBottom: 8,
                      }}
                    >
                      <legend style={{ fontSize: 12, fontWeight: 600 }}>Instance #{idx + 1}</legend>
                      {basicForm.itemFields.map((field: BasicFormScalarField) => {
                        const currentVal = readInstanceFieldValue(
                          state.draft?.parsedValue,
                          idx,
                          basicForm.instanceWrapperKey,
                          field.name,
                        );
                        const fieldErrors = evaluated
                          ? findFieldValidationErrors(
                              evaluated.validationErrors,
                              idx,
                              basicForm.instanceWrapperKey,
                              field.name,
                            )
                          : [];
                        const inputId = `portal-field-${idx}-${field.name}`;
                        return (
                          <div key={field.name} className="ml-field">
                            <label htmlFor={inputId} className="ml-field-label">
                              {field.label}
                              {field.required ? " *" : ""}
                              {field.minimum !== null || field.maximum !== null
                                ? ` [${field.minimum ?? "-∞"}, ${field.maximum ?? "∞"}]`
                                : ""}
                            </label>
                            {field.type === "boolean" ? (
                              <input
                                id={inputId}
                                data-testid={`input-${idx}-${field.name}`}
                                type="checkbox"
                                checked={Boolean(currentVal)}
                                onChange={(e) =>
                                  engine.updateInstanceField(
                                    idx,
                                    basicForm.instanceWrapperKey,
                                    field.name,
                                    e.target.checked,
                                  )
                                }
                              />
                            ) : field.enumValues ? (
                              <select
                                id={inputId}
                                className="ml-input"
                                data-testid={`input-${idx}-${field.name}`}
                                value={(() => {
                                  const matchIdx = field.enumValues.findIndex((opt) =>
                                    Object.is(opt, currentVal),
                                  );
                                  return matchIdx >= 0 ? String(matchIdx) : "";
                                })()}
                                onChange={(e) => {
                                  const selected = selectEnumOptionByIndex(
                                    field.enumValues!,
                                    e.target.value,
                                  );
                                  if (selected === undefined) return;
                                  engine.updateInstanceField(
                                    idx,
                                    basicForm.instanceWrapperKey,
                                    field.name,
                                    selected,
                                  );
                                }}
                              >
                                {!field.enumValues.some((opt) => Object.is(opt, currentVal)) && (
                                  <option value="" disabled>
                                    Select value...
                                  </option>
                                )}
                                {field.enumValues.map((opt, optIdx) => (
                                  <option key={`${optIdx}-${String(opt)}`} value={String(optIdx)}>
                                    {String(opt)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                id={inputId}
                                className="ml-input"
                                data-testid={`input-${idx}-${field.name}`}
                                type={
                                  field.type === "number" || field.type === "integer"
                                    ? "number"
                                    : "text"
                                }
                                step={field.type === "integer" ? "1" : "any"}
                                value={
                                  typeof currentVal === "number" || typeof currentVal === "string"
                                    ? String(currentVal)
                                    : ""
                                }
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  if (field.type === "number" || field.type === "integer") {
                                    if (raw.trim() === "") {
                                      engine.updateInstanceField(
                                        idx,
                                        basicForm.instanceWrapperKey,
                                        field.name,
                                        raw,
                                      );
                                      return;
                                    }
                                    const num = Number(raw);
                                    engine.updateInstanceField(
                                      idx,
                                      basicForm.instanceWrapperKey,
                                      field.name,
                                      Number.isFinite(num) ? num : raw,
                                    );
                                  } else {
                                    engine.updateInstanceField(
                                      idx,
                                      basicForm.instanceWrapperKey,
                                      field.name,
                                      raw,
                                    );
                                  }
                                }}
                              />
                            )}
                            {field.description && (
                              <span className="ml-field-hint">{field.description}</span>
                            )}
                            {fieldErrors.length > 0 && (
                              <span className="ml-field-error" role="alert">
                                {fieldErrors[0]}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {instancesArray.length > basicForm.minItems && (
                        <Button
                          size="sm"
                          data-testid={`remove-instance-${idx}`}
                          onClick={() => engine.removeInstance(idx)}
                        >
                          Remove Instance
                        </Button>
                      )}
                    </fieldset>
                  ))}
                  {instancesArray.length < basicForm.maxItems && instancesArray.length > 0 && (
                    <Button
                      size="sm"
                      data-testid="add-instance-button"
                      onClick={() => engine.appendInstance(instancesArray[0])}
                    >
                      Add Instance
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}

          {state.editorMode === "json" && state.draft && (
            <div className="ml-field">
              <label htmlFor="portal-raw-prediction-json" className="ml-field-label">
                Request JSON Payload (Lossless)
              </label>
              <textarea
                id="portal-raw-prediction-json"
                className="ml-portal-textarea"
                data-testid="raw-json-editor"
                rows={14}
                value={state.draft.rawText}
                onChange={(e) => engine.updateRawText(e.target.value)}
              />
              <span className="ml-field-hint">
                Validated against the published runtime JSON Schema before submission. Payloads are
                transmitted verbatim without truncation.
              </span>
            </div>
          )}

          {evaluated && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--ml-radius-sm)",
                background: "var(--ml-bg-subtle)",
                border: "1px solid var(--ml-border-subtle)",
                fontSize: 12,
                marginBottom: 12,
              }}
            >
              <div data-testid="payload-byte-counter">
                Serialized UTF-8 Size: <code>{evaluated.byteLength.toLocaleString("en-US")}</code> /{" "}
                <code>{formatByteLimit(evaluated.maxBodyBytes)}</code>{" "}
                {evaluated.exceedsByteLimit ? (
                  <strong style={{ color: "var(--ml-status-danger-fg)" }}>(EXCEEDS LIMIT)</strong>
                ) : (
                  <span>(within limit)</span>
                )}
              </div>
              <div data-testid="validation-status" style={{ marginTop: 4 }}>
                Schema Validation: <code>{evaluated.canSubmit ? "valid" : "invalid"}</code>
              </div>
              {evaluated.validationErrors.length > 0 && (
                <ul
                  role="alert"
                  data-testid="validation-errors"
                  style={{
                    margin: "6px 0 0 0",
                    paddingLeft: 18,
                    color: "var(--ml-status-danger-fg)",
                  }}
                >
                  {evaluated.validationErrors.map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {predictionCapabilityGate !== "available" && (
            <div
              role="status"
              className="ml-notice ml-notice-warn"
              data-testid="prediction-capability-blocked-notice"
            >
              {submissionGuard.reason} (Backend authorization remains authoritative.)
            </div>
          )}

          {state.staleState !== "fresh" && (
            <div
              role="alert"
              className={
                state.staleState === "refresh_failed"
                  ? "ml-notice ml-notice-danger"
                  : "ml-notice ml-notice-warn"
              }
              data-testid="stale-contract-gate-notice"
            >
              {state.staleState === "refreshing" && (
                <span>
                  <strong>Refreshing Endpoint Detail:</strong> Provenance changed during execution;
                  submission is blocked until authoritative endpoint detail finishes reloading.
                </span>
              )}
              {state.staleState === "refresh_failed" && (
                <div>
                  <strong>Endpoint Detail Refresh Failed:</strong>{" "}
                  {state.staleRefreshError?.message ?? "Could not reload endpoint contract."} (HTTP{" "}
                  {state.staleRefreshError?.status ?? "n/a"}, Request-ID:{" "}
                  <code>{state.staleRefreshError?.requestId ?? "none"}</code>). Further submission
                  remains blocked.
                  <div style={{ marginTop: 8 }}>
                    <Button
                      size="sm"
                      data-testid="retry-detail-refresh-button"
                      onClick={() => void engine.retryStaleRefresh()}
                    >
                      Retry Detail Refresh
                    </Button>
                  </div>
                </div>
              )}
              {state.staleState === "awaiting_review" && (
                <div>
                  <strong>Refreshed Contract Ready for Review:</strong> Endpoint detail was
                  reloaded after a deployment/model change. Inspect the updated metadata and draft
                  before explicitly submitting again (no automatic replay).
                  <div style={{ marginTop: 8 }}>
                    <Button
                      size="sm"
                      variant="primary"
                      data-testid="acknowledge-refreshed-contract-button"
                      onClick={engine.acknowledgeRefreshedContract}
                    >
                      Acknowledge Refreshed Contract
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {!canSubmit && submissionGuard.reason && state.staleState === "fresh" && predictionCapabilityGate === "available" && (
            <p
              style={{ margin: "0 0 10px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}
              data-testid="submission-guard-reason"
            >
              {submissionGuard.reason}
            </p>
          )}

          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <Button
              variant="primary"
              data-testid="submit-prediction-button"
              disabled={!canSubmit}
              onClick={() => void engine.submitPrediction()}
            >
              {state.submitting ? "Running Prediction..." : "Run Prediction"}
            </Button>
            <span style={{ fontSize: 12, color: "var(--ml-ink-muted)" }}>
              Explicit submission only · Zero automatic retries
            </span>
          </div>
        </section>

        <div>
          {state.submitError && (
            <div style={{ marginBottom: 14 }}>
              <ErrorState
                title={`Prediction Failed (${state.submitError.outcome})`}
                message={`${state.submitError.message} Prediction is never automatically retried.`}
                failure={state.submitError}
                testId="prediction-submit-error"
              />
            </div>
          )}

          {state.execution && state.execution.endpointId === detail.endpoint_id ? (
            <PredictionOutputView
              execution={state.execution}
              staleState={state.staleState}
              contractContext={{
                outputSchemaVersion: detail.contract?.output_schema_version,
                inputSchemaVersion: detail.contract?.input_schema_version,
                outputSemantics: detail.contract?.output_semantics,
              }}
            />
          ) : (
            <section className="ml-card" data-testid="prediction-response-empty">
              <h3 className="ml-card-title">Prediction Response</h3>
              <p style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-secondary)" }}>
                No prediction has been executed for <code>{detail.endpoint_id}</code> in this
                session view. Review or edit the synthetic request payload on the left and click{" "}
                <strong>Run Prediction</strong> to send a real request to{" "}
                <code>POST {detail.predict_url}</code>.
              </p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
