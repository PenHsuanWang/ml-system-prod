/**
 * Lightweight Generic Lifecycle Overview for Management Studio (FE04-T06).
 *
 * Uses only authorized, bounded queries against existing backend APIs (`limit=10`).
 * Never fabricates global totals, completion percentages, trends, infrastructure health,
 * or a synthetic Project Aggregate.
 */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { TrainingJobSummary } from "../../api/management/client";
import { assertValidEndpointId, assertValidJobId } from "../../api/transport/urlResolver";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink, useLocation, useNavigate } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  EmptyState,
  ErrorState,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type StatusTone,
} from "../../shared/ui";
import { TrainingJobPollingPanel } from "../integration-spike/TrainingJobPollingPanel";

export interface LifecycleOverviewPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

const SAFE_RESOURCE_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface UnverifiedOverviewContext {
  readonly dataset: string | null;
  readonly job: string | null;
  readonly binding: string | null;
  readonly endpoint: string | null;
  readonly rejectedKeys: readonly string[];
}

function validateOptionalContextParam(
  raw: string | null,
  validator: (value: string) => boolean,
): { readonly value: string | null; readonly rejected: boolean } {
  if (raw === null || raw === "") {
    return { value: null, rejected: false };
  }
  return validator(raw) ? { value: raw, rejected: false } : { value: null, rejected: true };
}

/**
 * Parse and validate URL query parameters on the Overview route according to existing backend
 * resource identifier contracts. Returned values represent unverified navigation intent only.
 */
export function parseUnverifiedOverviewContext(search: string): UnverifiedOverviewContext {
  const params = new URLSearchParams(search);
  const rejectedKeys: string[] = [];

  const dataset = validateOptionalContextParam(params.get("dataset"), (v) =>
    SAFE_RESOURCE_KEY.test(v),
  );
  if (dataset.rejected) rejectedKeys.push("dataset");

  const job = validateOptionalContextParam(params.get("job"), (v) => {
    try {
      assertValidJobId(v);
      return true;
    } catch {
      return false;
    }
  });
  if (job.rejected) rejectedKeys.push("job");

  const binding = validateOptionalContextParam(params.get("binding"), (v) =>
    SAFE_RESOURCE_KEY.test(v),
  );
  if (binding.rejected) rejectedKeys.push("binding");

  const endpoint = validateOptionalContextParam(params.get("endpoint"), (v) => {
    try {
      assertValidEndpointId(v);
      return true;
    } catch {
      return false;
    }
  });
  if (endpoint.rejected) rejectedKeys.push("endpoint");

  return {
    dataset: dataset.value,
    job: job.value,
    binding: binding.value,
    endpoint: endpoint.value,
    rejectedKeys: Object.freeze(rejectedKeys),
  };
}

/** Build an updated Overview URL with the `job` query parameter synchronized or cleared. */
export function buildUpdatedJobSelectionUrl(
  pathname: string,
  search: string,
  jobId: string | null,
): string {
  const params = new URLSearchParams(search);
  if (jobId === null) {
    params.delete("job");
  } else {
    assertValidJobId(jobId);
    params.set("job", jobId);
  }
  const serialized = params.toString();
  return serialized ? `${pathname}?${serialized}` : pathname;
}

function renderQueryFailure(
  failure: ApiFailure,
  labels: {
    readonly forbiddenTitle: string;
    readonly unavailableTitle: string;
    readonly errorTitle: string;
    readonly testId: string;
  },
  onRetry?: () => void,
) {
  if (failure.status === 403) {
    return (
      <ForbiddenState
        title={labels.forbiddenTitle}
        message={failure.message}
        failure={failure}
        testId={labels.testId}
      />
    );
  }
  if (failure.outcome === "unavailable") {
    return (
      <UnavailableState
        title={labels.unavailableTitle}
        message={failure.message}
        failure={failure}
        onRetry={onRetry}
        testId={labels.testId}
      />
    );
  }
  return (
    <ErrorState
      title={labels.errorTitle}
      message={failure.message}
      failure={failure}
      onRetry={onRetry}
      testId={labels.testId}
    />
  );
}

function jobStateTone(state: string): StatusTone {
  if (state === "SUCCEEDED") return "ok";
  if (state === "FAILED" || state === "CANCELLED") return "danger";
  if (state === "RETRY_WAIT" || state === "NEEDS_RECONCILIATION" || state === "CANCEL_REQUESTED") {
    return "warn";
  }
  return "info";
}

export function LifecycleOverviewPage(props: LifecycleOverviewPageProps) {
  const { runtime, session } = props;
  const principal = session.principal;
  const capabilities = useCapabilities();
  const location = useLocation();
  const navigate = useNavigate();

  const parsedContext = parseUnverifiedOverviewContext(location.search);
  const urlJob = parsedContext.job;
  const urlEndpoint = parsedContext.endpoint;
  const urlBinding = parsedContext.binding;
  const urlDataset = parsedContext.dataset;

  const [selectedJobId, setSelectedJobId] = useState<string | null>(urlJob);
  const [selectedJobSummary, setSelectedJobSummary] = useState<TrainingJobSummary | undefined>(
    undefined,
  );

  // Keep selected job synchronized when URL navigation context changes (e.g. Back/Forward or link).
  useEffect(() => {
    setSelectedJobId(urlJob);
    setSelectedJobSummary((prev) => (prev && prev.job_id === urlJob ? prev : undefined));
  }, [urlJob]);

  const isAuthenticated = Boolean(principal && session.status === "authenticated");
  const mgmtStatus = capabilities.management.status;
  const hasDatasetRead = capabilities.hasCapability("management", "dataset-read");
  const hasPortalAccess = capabilities.hasCapability("prediction", "prediction-discovery");

  // GET /api/v1/datasets requires ml:train or ml:dataset:read -> exact match with `dataset-read`.
  const datasetsEnabled = isAuthenticated && hasDatasetRead;

  // GET /api/v1/training/jobs allows any authenticated job owner (or ml:jobs:read_all), even
  // without `training` (ml:train) capability. Skip only while Management discovery is unresolved
  // or Management itself is forbidden/unavailable/invalid.
  const jobsEnabled =
    isAuthenticated && (mgmtStatus === "available" || mgmtStatus === "empty");

  const datasetsQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "overview-datasets",
          [10],
        )
      : ["anonymous", "overview-datasets"],
    enabled: datasetsEnabled,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listDatasets(
            { limit: 10, offset: 0 },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      ),
  });

  const jobsQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "overview-training-jobs",
          [10],
        )
      : ["anonymous", "overview-training-jobs"],
    enabled: jobsEnabled,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listTrainingJobs(
            { limit: 10, offset: 0 },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      ),
  });

  const endpointsQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "prediction",
          "overview-endpoints",
          [10],
        )
      : ["anonymous", "overview-endpoints"],
    enabled: isAuthenticated && hasPortalAccess,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.listEndpoints(
            { limit: 10 },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "prediction", signal },
      ),
  });

  if (!principal || !isAuthenticated) {
    return null;
  }

  const datasetsFailure = datasetsQuery.isError
    ? normalizeApiFailure(datasetsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const jobsFailure = jobsQuery.isError
    ? normalizeApiFailure(jobsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const endpointsFailure = endpointsQuery.isError
    ? normalizeApiFailure(endpointsQuery.error, { service: "prediction", operationKind: "read" })
    : null;

  const canDisplayDatasets = datasetsEnabled && !datasetsQuery.isError && datasetsQuery.data !== undefined;
  const canDisplayJobs = jobsEnabled && !jobsQuery.isError && jobsQuery.data !== undefined;
  const canDisplayEndpoints =
    hasPortalAccess && !endpointsQuery.isError && endpointsQuery.data !== undefined;

  const unverifiedUrlRefs = [
    urlDataset ? `dataset=${urlDataset}` : null,
    urlJob ? `job=${urlJob}` : null,
    urlBinding ? `binding=${urlBinding}` : null,
    urlEndpoint ? `endpoint=${urlEndpoint}` : null,
  ].filter(Boolean);

  const handleSelectJob = (row: TrainingJobSummary) => {
    setSelectedJobId(row.job_id);
    setSelectedJobSummary(row);
    navigate(buildUpdatedJobSelectionUrl(location.pathname, location.search, row.job_id), {
      replace: true,
    });
  };

  const handleClearSelectedJob = () => {
    setSelectedJobId(null);
    setSelectedJobSummary(undefined);
    if (new URLSearchParams(location.search).has("job")) {
      navigate(buildUpdatedJobSelectionUrl(location.pathname, location.search, null), {
        replace: true,
      });
    }
  };

  const renderDatasetsContent = () => {
    if (mgmtStatus === "idle" || mgmtStatus === "loading") {
      return <LoadingState message="Checking Management dataset capability..." />;
    }
    if (mgmtStatus === "unavailable" || mgmtStatus === "unsupported") {
      return (
        <UnavailableState
          title="Management Capability Unavailable"
          message="Management capability discovery is unavailable; dataset preview is paused."
          failure={capabilities.management.failure}
          onRetry={capabilities.refetchAll}
          testId="datasets-unavailable"
        />
      );
    }
    if (mgmtStatus === "invalid") {
      return (
        <ErrorState
          title="Invalid Management Capability Response"
          message="Management capability discovery returned an invalid response; dataset preview is blocked fail-closed."
          failure={capabilities.management.failure}
          onRetry={capabilities.refetchAll}
          testId="datasets-error"
        />
      );
    }
    if (!hasDatasetRead) {
      return (
        <ForbiddenState
          title="Datasets Restricted"
          message="This account does not advertise the Management dataset-read capability."
          failure={mgmtStatus === "forbidden" ? capabilities.management.failure : undefined}
          testId="datasets-restricted"
        />
      );
    }
    if (datasetsQuery.isPending) {
      return <LoadingState message="Loading authorized datasets..." />;
    }
    if (datasetsFailure) {
      return renderQueryFailure(
        datasetsFailure,
        {
          forbiddenTitle: "Datasets Restricted",
          unavailableTitle: "Dataset Discovery Unavailable",
          errorTitle: "Dataset Discovery Error",
          testId: "datasets-error",
        },
        () => void datasetsQuery.refetch(),
      );
    }
    if (canDisplayDatasets) {
      return (
        <ResourceTable
          caption="Authorized dataset families"
          testId="datasets-list"
          rows={datasetsQuery.data.data.items}
          getRowKey={(row) => row.dataset_id}
          emptyTitle="No dataset families visible"
          emptyDescription="No dataset families are accessible for the current tenant/account."
          columns={[
            {
              key: "dataset_id",
              header: "Dataset ID",
              render: (row) => <code>{row.dataset_id}</code>,
            },
            {
              key: "versions",
              header: "Versions",
              render: (row) => row.version_count,
            },
          ]}
          footer={
            <span>
              Showing {datasetsQuery.data.data.items.length} item(s)
              {datasetsQuery.data.data.next_offset !== null ? " (more pages available)" : ""}
            </span>
          }
        />
      );
    }
    return null;
  };

  const renderJobsContent = () => {
    if (mgmtStatus === "idle" || mgmtStatus === "loading") {
      return <LoadingState message="Checking Management service availability..." />;
    }
    if (mgmtStatus === "forbidden") {
      return (
        <ForbiddenState
          title="Training Jobs Restricted"
          message="Management API denied capability discovery for this account."
          failure={capabilities.management.failure}
          testId="jobs-restricted"
        />
      );
    }
    if (mgmtStatus === "unavailable" || mgmtStatus === "unsupported") {
      return (
        <UnavailableState
          title="Training Jobs Unavailable"
          message="Management API capability discovery is temporarily unavailable."
          failure={capabilities.management.failure}
          onRetry={capabilities.refetchAll}
          testId="jobs-unavailable"
        />
      );
    }
    if (mgmtStatus === "invalid") {
      return (
        <ErrorState
          title="Invalid Management Capability Response"
          message="Management API capability discovery returned an invalid response; job preview is blocked fail-closed."
          failure={capabilities.management.failure}
          onRetry={capabilities.refetchAll}
          testId="jobs-error"
        />
      );
    }
    if (jobsQuery.isPending) {
      return <LoadingState message="Loading visible training jobs..." />;
    }
    if (jobsFailure) {
      return renderQueryFailure(
        jobsFailure,
        {
          forbiddenTitle: "Training Jobs Restricted",
          unavailableTitle: "Training Jobs Unavailable",
          errorTitle: "Training Jobs Error",
          testId: "jobs-error",
        },
        () => void jobsQuery.refetch(),
      );
    }
    if (canDisplayJobs) {
      return (
        <ResourceTable
          caption="Authorized training jobs"
          testId="jobs-list"
          rows={jobsQuery.data.data.items}
          getRowKey={(row) => row.job_id}
          emptyTitle="No training jobs visible"
          emptyDescription="No durable training jobs were returned for the current scope."
          columns={[
            {
              key: "job_id",
              header: "Job ID",
              render: (row) => <code>{row.job_id}</code>,
            },
            {
              key: "state",
              header: "State",
              render: (row) => (
                <StatusIndicator label={row.state} tone={jobStateTone(row.state)} />
              ),
            },
            {
              key: "action",
              header: "Observe",
              render: (row) => (
                <Button
                  size="sm"
                  data-testid={`select-job-${row.job_id}`}
                  onClick={() => handleSelectJob(row)}
                >
                  {selectedJobId === row.job_id ? "Observing" : "Observe"}
                </Button>
              ),
            },
          ]}
          footer={
            <span>
              Showing {jobsQuery.data.data.items.length} item(s)
              {jobsQuery.data.data.next_offset !== null ? " (more pages available)" : ""}
            </span>
          }
        />
      );
    }
    return null;
  };

  return (
    <div data-testid="lifecycle-overview-page">
      <PageHeader
        workspaceLabel="Management Studio"
        title="Lifecycle Overview"
        subtitle="Authorized resource summaries from bounded backend reads. No global counts, completion percentages, or synthetic readiness metrics are fabricated."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            {hasPortalAccess && (
              <AppLink to="/portal" className="ml-btn ml-btn-primary ml-btn-sm">
                Open Model Service Portal
              </AppLink>
            )}
            <AppLink to="/operations" className="ml-btn ml-btn-sm">
              Platform Status
            </AppLink>
          </div>
        }
      />

      <section className="ml-card" data-testid="lifecycle-context-card">
        <h2 className="ml-card-title">Navigation Context (Unverified)</h2>
        {unverifiedUrlRefs.length > 0 || selectedJobId ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {unverifiedUrlRefs.length > 0 && (
                <>
                  <StatusIndicator
                    label="Unverified URL Reference"
                    tone="neutral"
                    testId="unverified-context-badge"
                  />
                  <code data-testid="unverified-context-refs">{unverifiedUrlRefs.join(" · ")}</code>
                </>
              )}
              {selectedJobId && (
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="clear-selected-job-button"
                  onClick={handleClearSelectedJob}
                >
                  Clear Selected Job
                </Button>
              )}
            </div>
            <p style={{ margin: 0, fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              URL query parameters reflect unverified navigation intent only. They do not confirm
              resource existence, access, or cross-resource lifecycle lineage.
            </p>
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-secondary)" }}>
            No navigation context active. Choose an authorized Dataset, Training Job, or Prediction
            Endpoint below to inspect its authoritative backend state.
          </p>
        )}
        {parsedContext.rejectedKeys.length > 0 && (
          <p
            style={{ margin: "8px 0 0 0", fontSize: 12, color: "var(--ml-status-warn-fg)" }}
            data-testid="invalid-context-params-notice"
          >
            Ignored invalid URL parameter(s): <code>{parsedContext.rejectedKeys.join(", ")}</code>
          </p>
        )}
      </section>

      <section className="ml-card" data-testid="overview-entry-points">
        <h2 className="ml-card-title">Authorized Workspace Entry Points</h2>
        <div className="ml-grid-3">
          <div className="ml-notice" style={{ marginBottom: 0 }}>
            <strong>Management Capabilities</strong>
            <div style={{ marginTop: 6 }}>
              <StatusIndicator
                label={capabilities.management.status}
                tone={
                  capabilities.management.status === "available"
                    ? "ok"
                    : capabilities.management.status === "empty"
                      ? "neutral"
                      : capabilities.management.status === "loading"
                        ? "info"
                        : "warn"
                }
              />
            </div>
            <p style={{ margin: "6px 0 0 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              {capabilities.management.status === "available"
                ? `${capabilities.management.items.length} capability entry point(s) advertised.`
                : capabilities.management.status === "empty"
                  ? "No Management business capabilities granted for this account."
                  : "Management capability status reflects live server discovery."}
            </p>
          </div>

          <div className="ml-notice" style={{ marginBottom: 0 }}>
            <strong>Model Service Portal</strong>
            <div style={{ marginTop: 6 }}>
              <StatusIndicator
                label={capabilities.prediction.status}
                tone={
                  capabilities.prediction.status === "available"
                    ? "ok"
                    : capabilities.prediction.status === "loading"
                      ? "info"
                      : "warn"
                }
              />
            </div>
            <p style={{ margin: "6px 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              {hasPortalAccess
                ? "Endpoint discovery is authorized on Prediction Gateway."
                : "Prediction endpoint discovery is not currently advertised."}
            </p>
            {hasPortalAccess && (
              <AppLink to="/portal" className="ml-btn ml-btn-sm">
                Browse Service Catalog
              </AppLink>
            )}
          </div>

          <div className="ml-notice" style={{ marginBottom: 0 }}>
            <strong>M1 Verification Harness</strong>
            <div style={{ marginTop: 6 }}>
              <StatusIndicator label="Preserved" tone="info" />
            </div>
            <p style={{ margin: "6px 0 8px 0", fontSize: 12, color: "var(--ml-ink-secondary)" }}>
              Real HTTP integration spike remains available for M1 regression verification.
            </p>
            <AppLink to="/spike" className="ml-btn ml-btn-sm">
              Open Integration Spike
            </AppLink>
          </div>
        </div>
      </section>

      <div className="ml-grid-2">
        <section className="ml-card" data-testid="overview-datasets-section">
          <h2 className="ml-card-title">Datasets (Bounded Preview, limit=10)</h2>
          {renderDatasetsContent()}
        </section>

        <section className="ml-card" data-testid="overview-jobs-section">
          <h2 className="ml-card-title">Training Jobs (Bounded Preview, limit=10)</h2>
          {renderJobsContent()}
        </section>
      </div>

      {selectedJobId && jobsEnabled && jobsFailure?.status !== 403 && (
        <TrainingJobPollingPanel
          key={selectedJobId}
          runtime={runtime}
          session={session}
          jobId={selectedJobId}
          summary={selectedJobSummary}
        />
      )}

      {hasPortalAccess && (
        <section className="ml-card" data-testid="overview-endpoints-section">
          <h2 className="ml-card-title">Assigned Prediction Endpoints (Bounded Preview, limit=10)</h2>
          {endpointsQuery.isPending && <LoadingState message="Loading prediction endpoints..." />}
          {endpointsFailure &&
            renderQueryFailure(
              endpointsFailure,
              {
                forbiddenTitle: "Prediction Endpoints Restricted",
                unavailableTitle: "Prediction Endpoint Discovery Unavailable",
                errorTitle: "Prediction Endpoint Discovery Error",
                testId: "overview-endpoints-error",
              },
              () => void endpointsQuery.refetch(),
            )}
          {canDisplayEndpoints && (
            <ResourceTable
              caption="Assigned prediction endpoints"
              testId="overview-endpoints-list"
              rows={endpointsQuery.data.data.items}
              getRowKey={(row) => row.endpoint_id}
              emptyTitle="No endpoints assigned"
              emptyDescription="No active prediction endpoints are assigned to this tenant."
              columns={[
                {
                  key: "endpoint_id",
                  header: "Endpoint ID",
                  render: (row) => <code>{row.endpoint_id}</code>,
                },
                {
                  key: "model",
                  header: "Model",
                  render: (row) => (
                    <code>
                      {row.registered_model}@{row.model_version}
                    </code>
                  ),
                },
                {
                  key: "contract",
                  header: "Contract",
                  render: (row) => (
                    <StatusIndicator
                      label={row.contract_status}
                      tone={row.contract_status === "complete" ? "ok" : "warn"}
                    />
                  ),
                },
                {
                  key: "readiness",
                  header: "Readiness",
                  render: (row) => <StatusIndicator label={row.readiness} tone="neutral" />,
                },
                {
                  key: "open",
                  header: "Portal",
                  render: (row) => (
                    <AppLink
                      to={`/portal/endpoints/${row.endpoint_id}`}
                      className="ml-btn ml-btn-sm"
                    >
                      Inspect
                    </AppLink>
                  ),
                },
              ]}
            />
          )}
          {!endpointsQuery.isPending && !endpointsFailure && !canDisplayEndpoints && (
            <EmptyState title="Endpoint preview unavailable" />
          )}
        </section>
      )}
    </div>
  );
}
