/**
 * Prediction Endpoint Detail, Runtime Schema-Driven Editor, Raw JSON Editor,
 * UTF-8 Payload Enforcement, Real Inference Execution, and Provenance Comparison (FE03-T04–T08).
 */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  EndpointDetail,
  GatewayPredictionResult,
} from "../../api/prediction/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  captureEndpointIdentity,
  compareProvenanceWithDiscovery,
  evaluatePredictionSubmissionGuard,
  type PredictionCapabilityGate,
  type ProvenanceComparison,
  type StaleContractState,
} from "../../shared/prediction/provenance";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  appendDraftInstance,
  createPredictionDraftFromExample,
  evaluatePredictionDraft,
  PredictionSchemaCache,
  removeDraftInstance,
  selectEnumOptionByIndex,
  updateDraftFromRawText,
  updateDraftInstanceField,
  type BasicFormScalarField,
  type SharedPredictionDraft,
} from "../../shared/schema/predictionSchema";

export interface PredictionSpikePanelProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string | null;
  readonly advertisedDetailUrl?: string | undefined;
  readonly predictionCapabilityGate: PredictionCapabilityGate;
}

interface ExecutedPredictionState {
  readonly endpointId: string;
  readonly result: GatewayPredictionResult;
  readonly httpStatus: number;
  readonly requestId: string | null;
  readonly provenanceComparison: ProvenanceComparison;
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

export function PredictionSpikePanel(props: PredictionSpikePanelProps) {
  const { runtime, session, endpointId, advertisedDetailUrl, predictionCapabilityGate } = props;
  const principal = session.principal;

  const schemaCacheRef = useRef<PredictionSchemaCache | null>(null);
  if (schemaCacheRef.current === null) {
    schemaCacheRef.current = new PredictionSchemaCache(16);
  }
  useEffect(() => {
    const cache = schemaCacheRef.current;
    return () => {
      cache?.clear();
    };
  }, []);

  const [editorMode, setEditorMode] = useState<"form" | "json">("form");
  const [draft, setDraft] = useState<SharedPredictionDraft | null>(null);
  const [draftKey, setDraftKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ApiFailure | null>(null);
  const [execution, setExecution] = useState<ExecutedPredictionState | null>(null);
  const [staleState, setStaleState] = useState<StaleContractState>("fresh");
  const [staleRefreshError, setStaleRefreshError] = useState<ApiFailure | null>(null);

  const submitSeqRef = useRef(0);
  const submitAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const activeEndpointIdRef = useRef<string | null>(endpointId);
  activeEndpointIdRef.current = endpointId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
      submitAbortRef.current?.abort();
    };
  }, []);

  const detailQuery = useQuery({
    queryKey:
      principal && endpointId
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "prediction",
            "endpoint-detail",
            [endpointId],
          )
        : ["anonymous", "prediction", "endpoint-detail"],
    enabled: Boolean(principal && session.status === "authenticated" && endpointId),
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.getEndpointDetail(endpointId!, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(advertisedDetailUrl ? { advertisedUrl: advertisedDetailUrl } : {}),
          }),
        { service: "prediction", signal },
      ),
  });

  const detail: EndpointDetail | null = detailQuery.data?.data ?? null;

  const prepared = useMemo(() => {
    if (!detail) return null;
    return schemaCacheRef.current!.getOrPrepare(detail);
  }, [detail]);

  // Initialize shared draft from top-level detail.request_example when endpoint/contract changes.
  useEffect(() => {
    if (!detail) {
      setDraft(null);
      setDraftKey(null);
      return;
    }
    const nextKey = `${detail.endpoint_id}:${detail.generation}:${detail.contract_digest ?? "none"}`;
    if (nextKey === draftKey) {
      return;
    }
    setDraftKey(nextKey);
    setSubmitError(null);
    if (detail.contract_status === "complete" && detail.request_example) {
      setDraft(createPredictionDraftFromExample(detail.request_example));
      if (prepared && prepared.supported && prepared.form.supported) {
        setEditorMode("form");
      } else {
        setEditorMode("json");
      }
    } else {
      setDraft(null);
      setEditorMode("json");
    }
  }, [detail, draftKey, prepared]);

  const evaluated = useMemo(() => {
    if (!draft || !prepared) return null;
    return evaluatePredictionDraft(draft, prepared);
  }, [draft, prepared]);

  if (!principal || session.status !== "authenticated" || !endpointId) {
    return null;
  }

  const detailFailure = detailQuery.isError
    ? normalizeApiFailure(detailQuery.error, { service: "prediction", operationKind: "read" })
    : null;

  const currentDetailKey = detail
    ? `${detail.endpoint_id}:${detail.generation}:${detail.contract_digest ?? "none"}`
    : null;

  const submissionGuard = evaluatePredictionSubmissionGuard({
    capabilityGate: predictionCapabilityGate,
    contractComplete: Boolean(
      detail && detail.contract_status === "complete" && detail.contract && detail.request_example,
    ),
    detailKey: currentDetailKey,
    draftKey,
    staleState,
    detailRefreshing: detailQuery.isFetching,
    detailFailed: detailQuery.isError,
    schemaSupported: Boolean(prepared?.supported),
    draftCanSubmit: Boolean(evaluated?.canSubmit),
    hasSerializedBody: evaluated?.serializedBody !== null && evaluated !== null,
    submitting,
  });
  const canSubmit = submissionGuard.allowed;

  const triggerStaleDetailRefresh = async (initiatingEpoch: number, submitSeq: number) => {
    setStaleState("refreshing");
    setStaleRefreshError(null);
    const refreshResult = await detailQuery.refetch();
    if (
      !mountedRef.current ||
      submitSeqRef.current !== submitSeq ||
      activeEndpointIdRef.current !== endpointId ||
      runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
    ) {
      return;
    }
    if (refreshResult.isError || !refreshResult.data) {
      setStaleState("refresh_failed");
      setStaleRefreshError(
        normalizeApiFailure(refreshResult.error ?? new Error("Endpoint detail refresh failed"), {
          service: "prediction",
          operationKind: "read",
        }),
      );
      return;
    }
    setStaleState("awaiting_review");
    setStaleRefreshError(null);
  };

  const handleSubmitPrediction = async () => {
    if (!canSubmit || !detail || !evaluated || !evaluated.canSubmit || evaluated.serializedBody === null) {
      return;
    }
    const initiatingEpoch = runtime.sessionManager.getSnapshot().epoch;
    const targetEndpointId = detail.endpoint_id;
    const capturedIdentity = captureEndpointIdentity(detail);
    const submitSeq = ++submitSeqRef.current;

    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;

    setSubmitting(true);
    setSubmitError(null);

    try {
      // Zero automatic retries on Prediction POST (FE03-T07).
      const res = await runtime.predictionClient.predict(evaluated.serializedBody, {
        advertisedUrl: detail.predict_url,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        submitSeqRef.current !== submitSeq ||
        activeEndpointIdRef.current !== targetEndpointId ||
        runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      const comparison = compareProvenanceWithDiscovery(capturedIdentity, res.data.provenance);
      setExecution({
        endpointId: targetEndpointId,
        result: res.data,
        httpStatus: res.status,
        requestId: res.requestId ?? res.data.request_id,
        provenanceComparison: comparison,
      });
      if (!comparison.matched) {
        // Re-read current endpoint detail via authorized GET without replaying prediction;
        // keep submission blocked until refresh succeeds and user explicitly acknowledges.
        void triggerStaleDetailRefresh(initiatingEpoch, submitSeq);
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        submitSeqRef.current !== submitSeq ||
        activeEndpointIdRef.current !== targetEndpointId ||
        runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      setSubmitError(
        normalizeApiFailure(error, { service: "prediction", operationKind: "mutation" }),
      );
    } finally {
      if (mountedRef.current && submitSeqRef.current === submitSeq) {
        setSubmitting(false);
      }
    }
  };

  const basicForm = prepared?.supported && prepared.form.supported ? prepared.form : null;

  const instancesArray =
    draft &&
    draft.parseError === null &&
    typeof draft.parsedValue === "object" &&
    draft.parsedValue !== null &&
    Array.isArray((draft.parsedValue as Record<string, unknown>)["instances"])
      ? ((draft.parsedValue as Record<string, unknown>)["instances"] as unknown[])
      : [];

  return (
    <section
      data-testid="prediction-spike-panel"
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h2 style={{ marginTop: 0 }}>
        Prediction Endpoint Contract & Execution (<code>{endpointId}</code>)
      </h2>

      {detailQuery.isPending && (
        <p data-testid="endpoint-detail-loading">Loading endpoint contract detail...</p>
      )}

      {detailFailure && (
        <div
          role="alert"
          data-testid="endpoint-detail-error"
          style={{
            padding: 10,
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: 4,
            color: "#991b1b",
          }}
        >
          <strong>
            Endpoint Detail Error (HTTP {detailFailure.status ?? "n/a"}):
          </strong>{" "}
          {detailFailure.message} (Request-ID: <code>{detailFailure.requestId ?? "none"}</code>)
        </div>
      )}

      {detail && (
        <div data-testid="endpoint-detail-view">
          <dl
            style={{
              display: "grid",
              gridTemplateColumns: "190px 1fr",
              rowGap: 4,
              margin: "0 0 12px 0",
              fontSize: 13,
            }}
          >
            <dt>Endpoint ID</dt>
            <dd style={{ margin: 0 }} data-testid="detail-endpoint-id">
              <code>{detail.endpoint_id}</code>
            </dd>
            <dt>Registered Model</dt>
            <dd style={{ margin: 0 }} data-testid="detail-model">
              <code>
                {detail.registered_model}@{detail.model_version}
              </code>
            </dd>
            <dt>Generation / Route Rev</dt>
            <dd style={{ margin: 0 }} data-testid="detail-generation">
              <code>{detail.generation}</code> / <code>{detail.route_revision}</code>
            </dd>
            <dt>Route State / Readiness</dt>
            <dd style={{ margin: 0 }} data-testid="detail-readiness">
              <code>{detail.route_state}</code> / <code>{detail.readiness}</code> (discovery does
              not probe live Serving health)
            </dd>
            <dt>Contract Status</dt>
            <dd style={{ margin: 0 }} data-testid="detail-contract-status">
              <code>{detail.contract_status}</code>
            </dd>
            <dt>Deployment ID</dt>
            <dd style={{ margin: 0 }}>
              <code>{detail.deployment_id}</code>
            </dd>
            <dt>Manifest Digest</dt>
            <dd style={{ margin: 0, wordBreak: "break-all" }}>
              <code>{detail.manifest_digest}</code>
            </dd>
            <dt>Predict URL</dt>
            <dd style={{ margin: 0 }}>
              <code>{detail.predict_url}</code>
            </dd>
            {detail.contract && (
              <>
                <dt>Input / Output Schema</dt>
                <dd style={{ margin: 0 }}>
                  <code>{detail.contract.input_schema_version}</code> /{" "}
                  <code>{detail.contract.output_schema_version}</code> (registry:{" "}
                  <code>{detail.contract.registry_backend}</code>)
                </dd>
                <dt>Output Semantics</dt>
                <dd style={{ margin: 0 }} data-testid="detail-output-semantics">
                  <code>{JSON.stringify(detail.contract.output_semantics)}</code>
                </dd>
              </>
            )}
          </dl>

          {detail.contract_status !== "complete" || !detail.contract || !detail.request_example ? (
            <div
              role="status"
              data-testid="incomplete-contract-notice"
              style={{
                padding: 10,
                backgroundColor: "#fffbeb",
                border: "1px solid #fde68a",
                borderRadius: 4,
                color: "#92400e",
                fontSize: 13,
              }}
            >
              This endpoint has an <strong>incomplete</strong> legacy contract (
              <code>contract_status={detail.contract_status}</code>). Schema-driven prediction
              editing and submission are disabled; ask the model owner to publish a verified
              contract.
            </div>
          ) : (
            <div data-testid="prediction-editor-container">
              <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
                <button
                  type="button"
                  data-testid="mode-form-button"
                  disabled={!prepared?.supported || !prepared.form.supported}
                  onClick={() => setEditorMode("form")}
                  style={{ fontWeight: editorMode === "form" ? 700 : 400 }}
                >
                  Structured Form
                </button>
                <button
                  type="button"
                  data-testid="mode-json-button"
                  onClick={() => setEditorMode("json")}
                  style={{ fontWeight: editorMode === "json" ? 700 : 400 }}
                >
                  Raw JSON Editor
                </button>
                <button
                  type="button"
                  data-testid="reset-example-button"
                  onClick={() => {
                    if (detail.request_example) {
                      setDraft(createPredictionDraftFromExample(detail.request_example));
                    }
                  }}
                >
                  Reset to Example
                </button>
              </div>

              {prepared && !prepared.supported && (
                <div
                  role="alert"
                  data-testid="schema-unsupported-notice"
                  style={{
                    padding: 8,
                    marginBottom: 10,
                    backgroundColor: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#991b1b",
                    fontSize: 13,
                  }}
                >
                  Runtime schema validator rejected this contract ({prepared.code}):{" "}
                  {prepared.reason}
                </div>
              )}

              {prepared?.supported && !prepared.form.supported && (
                <div
                  data-testid="form-unsupported-notice"
                  style={{
                    padding: 8,
                    marginBottom: 10,
                    backgroundColor: "#f8fafc",
                    border: "1px solid #cbd5e1",
                    fontSize: 13,
                  }}
                >
                  Basic structured form is unavailable for this schema ({prepared.form.reason}).
                  Edit the full payload losslessly in the Raw JSON Editor below.
                </div>
              )}

              {editorMode === "form" && basicForm && draft && (
                <div
                  data-testid="structured-form-view"
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: 4,
                    padding: 12,
                    marginBottom: 10,
                  }}
                >
                  {draft.parseError !== null ? (
                    <div
                      role="alert"
                      data-testid="form-blocked-invalid-json"
                      style={{ color: "#991b1b", fontSize: 13 }}
                    >
                      Raw JSON draft is currently invalid ({draft.parseError}). Fix the JSON in the
                      Raw JSON Editor before editing structured fields.
                    </div>
                  ) : (
                    <div>
                      <p style={{ margin: "0 0 8px 0", fontSize: 12, color: "#475569" }}>
                        Bound context: endpoint <code>{detail.endpoint_id}</code>, schema{" "}
                        <code>{prepared?.supported ? (prepared.expectedSchemaVersion ?? "unspecified") : "unspecified"}</code> (read-only).
                      </p>
                      {instancesArray.map((_inst, idx) => (
                        <fieldset
                          key={idx}
                          data-testid={`instance-row-${idx}`}
                          style={{
                            border: "1px solid #cbd5e1",
                            borderRadius: 4,
                            padding: 10,
                            marginBottom: 8,
                          }}
                        >
                          <legend style={{ fontSize: 12 }}>Instance #{idx + 1}</legend>
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns: "150px 1fr",
                              gap: 6,
                              alignItems: "center",
                            }}
                          >
                            {basicForm.itemFields.map((field: BasicFormScalarField) => {
                              const currentVal = readInstanceFieldValue(
                                draft.parsedValue,
                                idx,
                                basicForm.instanceWrapperKey,
                                field.name,
                              );
                              return (
                                <div key={field.name} style={{ display: "contents" }}>
                                  <label htmlFor={`field-${idx}-${field.name}`}>
                                    {field.label}
                                    {field.minimum !== null || field.maximum !== null
                                      ? ` [${field.minimum ?? "-∞"}, ${field.maximum ?? "∞"}]`
                                      : ""}
                                  </label>
                                  {field.type === "boolean" ? (
                                    <input
                                      id={`field-${idx}-${field.name}`}
                                      data-testid={`input-${idx}-${field.name}`}
                                      type="checkbox"
                                      checked={Boolean(currentVal)}
                                      onChange={(e) =>
                                        setDraft(
                                          updateDraftInstanceField(
                                            draft,
                                            idx,
                                            basicForm.instanceWrapperKey,
                                            field.name,
                                            e.target.checked,
                                          ),
                                        )
                                      }
                                    />
                                  ) : field.enumValues ? (
                                    <select
                                      id={`field-${idx}-${field.name}`}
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
                                        if (selected === undefined) {
                                          return;
                                        }
                                        setDraft(
                                          updateDraftInstanceField(
                                            draft,
                                            idx,
                                            basicForm.instanceWrapperKey,
                                            field.name,
                                            selected,
                                          ),
                                        );
                                      }}
                                    >
                                      {!field.enumValues.some((opt) =>
                                        Object.is(opt, currentVal),
                                      ) && (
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
                                      id={`field-${idx}-${field.name}`}
                                      data-testid={`input-${idx}-${field.name}`}
                                      type={
                                        field.type === "number" || field.type === "integer"
                                          ? "number"
                                          : "text"
                                      }
                                      step={field.type === "integer" ? "1" : "any"}
                                      value={
                                        typeof currentVal === "number" ||
                                        typeof currentVal === "string"
                                          ? String(currentVal)
                                          : ""
                                      }
                                      onChange={(e) => {
                                        const raw = e.target.value;
                                        if (field.type === "number" || field.type === "integer") {
                                          if (raw.trim() === "") {
                                            // Keep invalid empty value as string so validator catches it instead of coercing to 0/null.
                                            setDraft(
                                              updateDraftInstanceField(
                                                draft,
                                                idx,
                                                basicForm.instanceWrapperKey,
                                                field.name,
                                                raw,
                                              ),
                                            );
                                            return;
                                          }
                                          const num = Number(raw);
                                          setDraft(
                                            updateDraftInstanceField(
                                              draft,
                                              idx,
                                              basicForm.instanceWrapperKey,
                                              field.name,
                                              Number.isFinite(num) ? num : raw,
                                            ),
                                          );
                                        } else {
                                          setDraft(
                                            updateDraftInstanceField(
                                              draft,
                                              idx,
                                              basicForm.instanceWrapperKey,
                                              field.name,
                                              raw,
                                            ),
                                          );
                                        }
                                      }}
                                    />
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {instancesArray.length > basicForm.minItems && (
                            <button
                              type="button"
                              data-testid={`remove-instance-${idx}`}
                              onClick={() => setDraft(removeDraftInstance(draft, idx))}
                              style={{ marginTop: 6, fontSize: 12 }}
                            >
                              Remove Instance
                            </button>
                          )}
                        </fieldset>
                      ))}
                      {instancesArray.length < basicForm.maxItems &&
                        instancesArray.length > 0 && (
                          <button
                            type="button"
                            data-testid="add-instance-button"
                            onClick={() =>
                              setDraft(appendDraftInstance(draft, instancesArray[0]))
                            }
                            style={{ fontSize: 12 }}
                          >
                            Add Instance
                          </button>
                        )}
                    </div>
                  )}
                </div>
              )}

              {editorMode === "json" && draft && (
                <div style={{ marginBottom: 10 }}>
                  <label
                    htmlFor="raw-prediction-json"
                    style={{ display: "block", fontSize: 12, marginBottom: 4 }}
                  >
                    Shared Request JSON Draft (lossless):
                  </label>
                  <textarea
                    id="raw-prediction-json"
                    data-testid="raw-json-editor"
                    rows={12}
                    value={draft.rawText}
                    onChange={(e) => setDraft(updateDraftFromRawText(e.target.value))}
                    style={{
                      width: "100%",
                      fontFamily: "ui-monospace, SFMono-Regular, monospace",
                      fontSize: 12,
                      boxSizing: "border-box",
                    }}
                  />
                </div>
              )}

              {evaluated && (
                <div style={{ marginBottom: 10, fontSize: 12 }}>
                  <div data-testid="payload-byte-counter">
                    Serialized UTF-8 Payload Size: <code>{evaluated.byteLength}</code> /{" "}
                    <code>{evaluated.maxBodyBytes}</code> bytes{" "}
                    {evaluated.exceedsByteLimit ? "(EXCEEDS LIMIT)" : "(within limit)"}
                  </div>
                  <div data-testid="validation-status">
                    Validation:{" "}
                    <code>
                      {evaluated.canSubmit ? "valid" : "invalid"}
                    </code>
                  </div>
                  {evaluated.validationErrors.length > 0 && (
                    <ul
                      role="alert"
                      data-testid="validation-errors"
                      style={{
                        margin: "6px 0 0 0",
                        paddingLeft: 18,
                        color: "#991b1b",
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
                  data-testid="prediction-capability-blocked-notice"
                  style={{
                    padding: 8,
                    marginBottom: 10,
                    backgroundColor: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#92400e",
                    fontSize: 12,
                  }}
                >
                  {submissionGuard.reason} (Backend authorization remains authoritative.)
                </div>
              )}

              {staleState !== "fresh" && (
                <div
                  role="alert"
                  data-testid="stale-contract-gate-notice"
                  style={{
                    padding: 10,
                    marginBottom: 10,
                    backgroundColor: staleState === "refresh_failed" ? "#fef2f2" : "#fffbeb",
                    border:
                      staleState === "refresh_failed"
                        ? "1px solid #fecaca"
                        : "1px solid #fde68a",
                    borderRadius: 4,
                    color: staleState === "refresh_failed" ? "#991b1b" : "#92400e",
                    fontSize: 13,
                  }}
                >
                  {staleState === "refreshing" && (
                    <span>
                      <strong>Refreshing Endpoint Detail:</strong> Provenance changed during
                      execution; submission is blocked until the updated contract finishes loading.
                    </span>
                  )}
                  {staleState === "refresh_failed" && (
                    <div>
                      <strong>Endpoint Detail Refresh Failed:</strong>{" "}
                      {staleRefreshError?.message ?? "Could not reload endpoint contract."} (HTTP{" "}
                      {staleRefreshError?.status ?? "n/a"}, Request-ID:{" "}
                      <code>{staleRefreshError?.requestId ?? "none"}</code>). Submission remains
                      blocked until refresh succeeds.{" "}
                      <button
                        type="button"
                        data-testid="retry-detail-refresh-button"
                        onClick={() =>
                          void triggerStaleDetailRefresh(
                            runtime.sessionManager.getSnapshot().epoch,
                            submitSeqRef.current,
                          )
                        }
                        style={{ marginLeft: 8 }}
                      >
                        Retry Detail Refresh
                      </button>
                    </div>
                  )}
                  {staleState === "awaiting_review" && (
                    <div>
                      <strong>Updated Contract Ready for Review:</strong> Endpoint detail was
                      reloaded after a route/model change. Inspect the updated metadata and draft
                      before submitting again (no automatic replay).{" "}
                      <button
                        type="button"
                        data-testid="acknowledge-refreshed-contract-button"
                        onClick={() => setStaleState("fresh")}
                        style={{ marginLeft: 8 }}
                      >
                        Acknowledge Refreshed Contract
                      </button>
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                data-testid="submit-prediction-button"
                disabled={!canSubmit}
                onClick={() => void handleSubmitPrediction()}
                style={{
                  padding: "6px 14px",
                  borderRadius: 4,
                  border: "1px solid #1e3a8a",
                  backgroundColor: "#eff6ff",
                  color: "#1e3a8a",
                  cursor: canSubmit ? "pointer" : "not-allowed",
                  opacity: canSubmit ? 1 : 0.6,
                }}
              >
                {submitting ? "Running Prediction..." : "Submit Prediction"}
              </button>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              data-testid="prediction-submit-error"
              style={{
                marginTop: 12,
                padding: 10,
                backgroundColor: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: 4,
                color: "#991b1b",
                fontSize: 13,
              }}
            >
              <strong>
                Prediction Failed ({submitError.outcome}, HTTP {submitError.status ?? "n/a"}):
              </strong>{" "}
              {submitError.message} (Request-ID: <code>{submitError.requestId ?? "none"}</code>).
              Prediction is never automatically retried.
            </div>
          )}

          {execution && execution.endpointId === detail.endpoint_id && (
            <div
              data-testid="prediction-result-panel"
              style={{
                marginTop: 14,
                padding: 12,
                backgroundColor: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: 4,
              }}
            >
              <h3 style={{ marginTop: 0 }}>
                Prediction Result (HTTP <code>{execution.httpStatus}</code>)
              </h3>

              {!execution.provenanceComparison.matched && (
                <div
                  role="alert"
                  data-testid="provenance-mismatch-warning"
                  style={{
                    padding: 8,
                    marginBottom: 10,
                    backgroundColor: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#92400e",
                    fontSize: 13,
                  }}
                >
                  <strong>Route/Model Changed During Execution:</strong> Returned provenance differs
                  from the discovered detail captured before submission (
                  {execution.provenanceComparison.diffs
                    .map((d) => `${d.field}: ${String(d.discovered)} -> ${String(d.executed)}`)
                    .join(", ")}
                  ).{" "}
                  {staleState === "refreshing"
                    ? "Refreshing endpoint detail now..."
                    : staleState === "refresh_failed"
                      ? "Endpoint detail refresh failed; retry refresh before submitting again."
                      : staleState === "awaiting_review"
                        ? "Endpoint detail has been refreshed; acknowledge the updated contract before submitting again."
                        : "Previous result provenance is preserved above for comparison."}
                </div>
              )}

              <dl
                style={{
                  display: "grid",
                  gridTemplateColumns: "190px 1fr",
                  rowGap: 4,
                  margin: "0 0 10px 0",
                  fontSize: 13,
                }}
              >
                <dt>Correlation X-Request-ID</dt>
                <dd style={{ margin: 0 }} data-testid="prediction-request-id">
                  <code>{execution.requestId ?? "none"}</code>
                </dd>
                <dt>Provenance Endpoint</dt>
                <dd style={{ margin: 0 }} data-testid="provenance-endpoint-id">
                  <code>{execution.result.provenance.endpoint_id}</code>
                </dd>
                <dt>Provenance Model</dt>
                <dd style={{ margin: 0 }} data-testid="provenance-model">
                  <code>
                    {execution.result.provenance.registered_model}@
                    {execution.result.provenance.model_version}
                  </code>
                </dd>
                <dt>Provenance Deployment</dt>
                <dd style={{ margin: 0 }} data-testid="provenance-deployment">
                  <code>{execution.result.provenance.deployment_id}</code> (gen{" "}
                  <code>{execution.result.provenance.generation}</code>)
                </dd>
                <dt>Input Schema Version</dt>
                <dd style={{ margin: 0 }}>
                  <code>{execution.result.provenance.input_schema_version}</code>
                </dd>
                <dt>Manifest Digest</dt>
                <dd style={{ margin: 0, wordBreak: "break-all" }}>
                  <code>{execution.result.provenance.manifest_digest}</code>
                </dd>
                <dt>Spec Digest</dt>
                <dd style={{ margin: 0, wordBreak: "break-all" }}>
                  <code>{execution.result.provenance.spec_digest}</code>
                </dd>
                <dt>Pod UID</dt>
                <dd style={{ margin: 0 }}>
                  <code>{execution.result.provenance.pod_uid || "(local process)"}</code>
                </dd>
              </dl>

              <p style={{ margin: "0 0 4px 0", fontSize: 12, color: "#475569" }}>
                Scores are raw model outputs per contract semantics (not calibrated probabilities
                unless explicitly certified by the contract).
              </p>
              <pre
                data-testid="prediction-outputs-json"
                style={{
                  margin: 0,
                  padding: 8,
                  backgroundColor: "#ffffff",
                  border: "1px solid #e2e8f0",
                  overflowX: "auto",
                  fontSize: 12,
                }}
              >
                {JSON.stringify(execution.result.predictions, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
