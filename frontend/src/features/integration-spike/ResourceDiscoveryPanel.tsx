/** Minimal authenticated resource discovery panel for FE-PR03 (FE03-T03). */

import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { TrainingJobSummary } from "../../api/management/client";
import type { EndpointSummary } from "../../api/prediction/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  createGatewayCursorState,
  interpretGatewayCursorPage,
  interpretMetadataPage,
  isGatewayInvalidCursorFailure,
  reconcileGatewayCursorScope,
  type GatewayCursorState,
} from "../../shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";

function renderFailureNotice(failure: ApiFailure, testId: string) {
  const label =
    failure.status === 403
      ? "Restricted (HTTP 403)"
      : failure.status === 404
        ? "Not found or unmounted (HTTP 404)"
        : failure.outcome === "unavailable"
          ? "Service unavailable"
          : `Error (HTTP ${failure.status ?? "n/a"})`;
  return (
    <div
      role="alert"
      data-testid={testId}
      style={{
        padding: 8,
        backgroundColor: "#fef2f2",
        border: "1px solid #fecaca",
        borderRadius: 4,
        color: "#991b1b",
        fontSize: 13,
      }}
    >
      <strong>{label}:</strong> {failure.message} (Request-ID:{" "}
      <code>{failure.requestId ?? "none"}</code>)
    </div>
  );
}

export interface ResourceDiscoveryPanelProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly selectedEndpointId: string | null;
  readonly onSelectEndpoint: (endpointId: string, detailUrl?: string) => void;
  readonly selectedJobId: string | null;
  readonly onSelectJob: (jobId: string, summary?: TrainingJobSummary) => void;
}

export function ResourceDiscoveryPanel(props: ResourceDiscoveryPanelProps) {
  const { runtime, session, selectedEndpointId, onSelectEndpoint, selectedJobId, onSelectJob } =
    props;
  const principal = session.principal;
  if (!principal || session.status !== "authenticated") {
    return null;
  }

  const [datasetOffset, setDatasetOffset] = useState(0);
  const [jobOffset, setJobOffset] = useState(0);
  const [endpointLimit] = useState(25);
  const [cursorState, setCursorState] = useState<GatewayCursorState>(() =>
    createGatewayCursorState({
      sessionEpoch: session.epoch,
      tenantId: principal.tenant_id,
      actorId: principal.user_id,
      limit: 25,
    }),
  );
  const [manualEndpointId, setManualEndpointId] = useState("");
  const [manualJobId, setManualJobId] = useState("");

  const effectiveCursorState = reconcileGatewayCursorScope(cursorState, {
    sessionEpoch: session.epoch,
    tenantId: principal.tenant_id,
    actorId: principal.user_id,
    limit: endpointLimit,
  });

  // 1. Datasets list (Management MetadataPage)
  const datasetsQuery = useQuery({
    queryKey: buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "management",
      "datasets",
      [datasetOffset, 25],
    ),
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listDatasets(
            { limit: 25, offset: datasetOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        page: interpretMetadataPage(res.data, datasetOffset),
        requestId: res.requestId,
      };
    },
  });

  // 2. Training Jobs list (Management MetadataPage)
  const jobsQuery = useQuery({
    queryKey: buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "management",
      "training-jobs",
      [jobOffset, 25],
    ),
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listTrainingJobs(
            { limit: 25, offset: jobOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        page: interpretMetadataPage(res.data, jobOffset),
        requestId: res.requestId,
      };
    },
  });

  // 3. Prediction Endpoints list (Gateway opaque cursor page)
  const endpointsQuery = useQuery({
    queryKey: buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      principal,
      "prediction",
      "endpoints",
      [endpointLimit, effectiveCursorState.activeCursor ?? "first"],
    ),
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.listEndpoints(
            {
              limit: endpointLimit,
              ...(effectiveCursorState.activeCursor
                ? { cursor: effectiveCursorState.activeCursor }
                : {}),
            },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "prediction", signal },
      );
      return {
        interpreted: interpretGatewayCursorPage(res.data, effectiveCursorState),
        requestId: res.requestId,
      };
    },
  });

  const handleManualEndpoint = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = manualEndpointId.trim();
    if (trimmed) {
      onSelectEndpoint(trimmed);
    }
  };

  const handleManualJob = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = manualJobId.trim();
    if (trimmed) {
      onSelectJob(trimmed);
    }
  };

  const datasetFailure = datasetsQuery.isError
    ? normalizeApiFailure(datasetsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const jobsFailure = jobsQuery.isError
    ? normalizeApiFailure(jobsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const endpointsFailure = endpointsQuery.isError
    ? normalizeApiFailure(endpointsQuery.error, { service: "prediction", operationKind: "read" })
    : null;
  const cursorExpired = endpointsFailure !== null && isGatewayInvalidCursorFailure(endpointsFailure);

  return (
    <section
      data-testid="resource-discovery-panel"
      style={{
        border: "1px solid #cbd5e1",
        borderRadius: 6,
        padding: 16,
        marginBottom: 16,
        backgroundColor: "#ffffff",
      }}
    >
      <h2 style={{ marginTop: 0 }}>Resource Discovery (FE-PR03 Integration Spike)</h2>

      {/* Prediction Endpoints */}
      <div data-testid="prediction-endpoints-section" style={{ marginBottom: 18 }}>
        <h3 style={{ marginBottom: 6 }}>Prediction Endpoints (Gateway Cursor Page)</h3>
        <p style={{ marginTop: 0, fontSize: 12, color: "#475569" }}>
          Discovery reports SQL route state only; <code>readiness: unknown</code> does not attest
          to live Serving runtime health. Cursor tokens are opaque and reset on scope change.
        </p>

        {endpointsQuery.isPending && (
          <p data-testid="endpoints-status">Loading prediction endpoints...</p>
        )}
        {endpointsFailure && (
          <div>
            {renderFailureNotice(endpointsFailure, "endpoints-error")}
            {cursorExpired && (
              <button
                type="button"
                data-testid="endpoints-restart-cursor"
                onClick={() =>
                  setCursorState(
                    createGatewayCursorState({
                      sessionEpoch: session.epoch,
                      tenantId: principal.tenant_id,
                      actorId: principal.user_id,
                      limit: endpointLimit,
                    }),
                  )
                }
                style={{ marginTop: 6, padding: "4px 10px" }}
              >
                Restart from First Page
              </button>
            )}
          </div>
        )}
        {endpointsQuery.data && (
          <div>
            <p style={{ margin: "4px 0", fontSize: 12 }} data-testid="endpoints-status">
              {endpointsQuery.data.interpreted.page.items.length === 0
                ? "Empty (0 active endpoints visible to this account)."
                : `Showing ${endpointsQuery.data.interpreted.page.items.length} endpoint(s)`}{" "}
              (Request-ID: <code>{endpointsQuery.data.requestId ?? "none"}</code>)
            </p>
            {endpointsQuery.data.interpreted.page.items.length > 0 && (
              <ul
                data-testid="endpoints-list"
                style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13 }}
              >
                {endpointsQuery.data.interpreted.page.items.map((ep: EndpointSummary) => (
                  <li key={ep.endpoint_id} style={{ marginBottom: 6 }}>
                    <code>{ep.endpoint_id}</code> — <strong>{ep.display_name}</strong>
                    {ep.purpose ? ` (${ep.purpose})` : ""} | model:{" "}
                    <code>
                      {ep.registered_model}@{ep.model_version}
                    </code>{" "}
                    | gen: <code>{ep.generation}</code> | rev: <code>{ep.route_revision}</code> |
                    route: <code>{ep.route_state}</code> | readiness: <code>{ep.readiness}</code> |
                    contract: <code>{ep.contract_status}</code>{" "}
                    <button
                      type="button"
                      data-testid={`select-endpoint-${ep.endpoint_id}`}
                      onClick={() => onSelectEndpoint(ep.endpoint_id, ep.detail_url)}
                      style={{
                        marginLeft: 6,
                        padding: "2px 8px",
                        fontWeight: selectedEndpointId === ep.endpoint_id ? 700 : 400,
                      }}
                    >
                      {selectedEndpointId === ep.endpoint_id ? "Selected" : "Inspect Contract"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              {endpointsQuery.data.interpreted.page.continuation.kind === "cursor" && (
                <button
                  type="button"
                  data-testid="endpoints-next-page"
                  onClick={() => setCursorState(endpointsQuery.data.interpreted.nextState)}
                >
                  Next Cursor Page
                </button>
              )}
              {effectiveCursorState.activeCursor !== null && (
                <button
                  type="button"
                  data-testid="endpoints-reset-page"
                  onClick={() =>
                    setCursorState(
                      createGatewayCursorState({
                        sessionEpoch: session.epoch,
                        tenantId: principal.tenant_id,
                        actorId: principal.user_id,
                        limit: endpointLimit,
                      }),
                    )
                  }
                >
                  First Page
                </button>
              )}
            </div>
          </div>
        )}

        <form
          onSubmit={handleManualEndpoint}
          style={{ marginTop: 8, display: "flex", gap: 6, alignItems: "center" }}
        >
          <label htmlFor="manual-endpoint-id" style={{ fontSize: 12 }}>
            Lookup Endpoint ID:
          </label>
          <input
            id="manual-endpoint-id"
            data-testid="manual-endpoint-input"
            type="text"
            value={manualEndpointId}
            onChange={(e) => setManualEndpointId(e.target.value)}
            placeholder="e.g. synthetic-mlp"
            style={{ padding: "3px 6px", fontSize: 12 }}
          />
          <button type="submit" data-testid="manual-endpoint-submit" style={{ fontSize: 12 }}>
            Inspect
          </button>
        </form>
      </div>

      {/* Datasets list */}
      <div data-testid="datasets-section" style={{ marginBottom: 18 }}>
        <h3 style={{ marginBottom: 6 }}>Datasets (Management MetadataPage)</h3>
        {datasetsQuery.isPending && <p data-testid="datasets-status">Loading datasets...</p>}
        {datasetFailure && renderFailureNotice(datasetFailure, "datasets-error")}
        {datasetsQuery.data && (
          <div>
            <p style={{ margin: "4px 0", fontSize: 12 }} data-testid="datasets-status">
              {datasetsQuery.data.page.items.length === 0
                ? "Empty (0 datasets visible)."
                : `Showing ${datasetsQuery.data.page.items.length} dataset family(ies) at offset ${datasetOffset}`}{" "}
              (Request-ID: <code>{datasetsQuery.data.requestId ?? "none"}</code>)
            </p>
            {datasetsQuery.data.page.items.length > 0 && (
              <ul
                data-testid="datasets-list"
                style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13 }}
              >
                {datasetsQuery.data.page.items.map((ds) => (
                  <li key={ds.dataset_id}>
                    <code>{ds.dataset_id}</code> — versions: <code>{ds.version_count}</code>{" "}
                    (last published: <code>{ds.last_published_at}</code>)
                  </li>
                ))}
              </ul>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              {datasetsQuery.data.page.continuation.kind === "offset" && (
                <button
                  type="button"
                  data-testid="datasets-next-page"
                  onClick={() => {
                    const cont = datasetsQuery.data.page.continuation;
                    if (cont.kind === "offset") setDatasetOffset(cont.nextOffset);
                  }}
                >
                  Next Page
                </button>
              )}
              {datasetOffset > 0 && (
                <button
                  type="button"
                  data-testid="datasets-reset-page"
                  onClick={() => setDatasetOffset(0)}
                >
                  First Page
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Training Jobs list */}
      <div data-testid="training-jobs-section">
        <h3 style={{ marginBottom: 6 }}>Training Jobs (Management MetadataPage)</h3>
        {jobsQuery.isPending && <p data-testid="jobs-status">Loading training jobs...</p>}
        {jobsFailure && renderFailureNotice(jobsFailure, "jobs-error")}
        {jobsQuery.data && (
          <div>
            <p style={{ margin: "4px 0", fontSize: 12 }} data-testid="jobs-status">
              {jobsQuery.data.page.items.length === 0
                ? "Empty (0 training jobs visible)."
                : `Showing ${jobsQuery.data.page.items.length} training job(s) at offset ${jobOffset}`}{" "}
              (Request-ID: <code>{jobsQuery.data.requestId ?? "none"}</code>)
            </p>
            {jobsQuery.data.page.items.length > 0 && (
              <ul data-testid="jobs-list" style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13 }}>
                {jobsQuery.data.page.items.map((job) => (
                  <li key={job.job_id} style={{ marginBottom: 4 }}>
                    <code>{job.job_id}</code> | state: <code>{job.state}</code> | phase:{" "}
                    <code>{job.phase}</code> | rev: <code>{job.revision}</code>
                    {job.model_binding_id ? (
                      <>
                        {" "}
                        | binding: <code>{job.model_binding_id}</code>
                      </>
                    ) : null}{" "}
                    <button
                      type="button"
                      data-testid={`select-job-${job.job_id}`}
                      onClick={() => onSelectJob(job.job_id, job)}
                      style={{
                        marginLeft: 6,
                        padding: "2px 8px",
                        fontWeight: selectedJobId === job.job_id ? 700 : 400,
                      }}
                    >
                      {selectedJobId === job.job_id ? "Observing" : "Observe Status"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              {jobsQuery.data.page.continuation.kind === "offset" && (
                <button
                  type="button"
                  data-testid="jobs-next-page"
                  onClick={() => {
                    const cont = jobsQuery.data.page.continuation;
                    if (cont.kind === "offset") setJobOffset(cont.nextOffset);
                  }}
                >
                  Next Page
                </button>
              )}
              {jobOffset > 0 && (
                <button
                  type="button"
                  data-testid="jobs-reset-page"
                  onClick={() => setJobOffset(0)}
                >
                  First Page
                </button>
              )}
            </div>
          </div>
        )}

        <form
          onSubmit={handleManualJob}
          style={{ marginTop: 8, display: "flex", gap: 6, alignItems: "center" }}
        >
          <label htmlFor="manual-job-id" style={{ fontSize: 12 }}>
            Observe Job ID:
          </label>
          <input
            id="manual-job-id"
            data-testid="manual-job-input"
            type="text"
            value={manualJobId}
            onChange={(e) => setManualJobId(e.target.value)}
            placeholder="Training job ID"
            style={{ padding: "3px 6px", fontSize: 12 }}
          />
          <button type="submit" data-testid="manual-job-submit" style={{ fontSize: 12 }}>
            Observe
          </button>
        </form>
      </div>
    </section>
  );
}
