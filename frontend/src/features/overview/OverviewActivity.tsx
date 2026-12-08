/**
 * Compact bounded `Recent activity & resources` preview for Lifecycle Home (UX03-T05 & UX03-T06).
 *
 * Reuses the three existing bounded overview queries (`limit=10`), preserves owner-visible
 * training jobs, suppresses stale cached rows on authorization/capability loss, distinguishes
 * empty pages with continuation from empty collections, and never fabricates global totals,
 * timestamps, completion percentages, or endpoint readiness.
 */

import { useState } from "react";

import type {
  DatasetFamilyPageResponse,
  TrainingJobPageResponse,
  TrainingJobSummary,
} from "../../api/management/client";
import type { PredictionEndpointPageResponse } from "../../api/prediction/client";
import { assertValidDatasetKey, assertValidEndpointId } from "../../api/transport/urlResolver";
import type { DualCapabilityState } from "../../app/routeGuard";
import { AppLink } from "../../app/router";
import { validateReturnTo } from "../../shared/auth/returnTo";
import type { ApiFailure } from "../../shared/errors/apiFailure";
import { matchApplicationRoute } from "../../shared/navigation/routeContract";
import {
  Button,
  EmptyState,
  ErrorState,
  ForbiddenState,
  LoadingState,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type StatusTone,
} from "../../shared/ui";
import { formatOverviewUtcTimestamp } from "./overviewActions";

export type ActivityCategoryView = "all" | "jobs" | "datasets" | "endpoints";

export interface OverviewActivityProps {
  readonly capabilities: DualCapabilityState;
  readonly hasDatasetRead: boolean;
  readonly hasPortalAccess: boolean;
  readonly datasetsEnabled: boolean;
  readonly jobsEnabled: boolean;
  readonly datasetsPending: boolean;
  readonly jobsPending: boolean;
  readonly endpointsPending: boolean;
  readonly datasetsData: DatasetFamilyPageResponse | undefined;
  readonly jobsData: TrainingJobPageResponse | undefined;
  readonly endpointsData: PredictionEndpointPageResponse | undefined;
  readonly datasetsFailure: ApiFailure | null;
  readonly jobsFailure: ApiFailure | null;
  readonly endpointsFailure: ApiFailure | null;
  readonly selectedJobId: string | null;
  readonly onSelectJob: (row: TrainingJobSummary) => void;
  readonly onRetryCapabilities: () => void;
  readonly onRetryDatasets: () => void;
  readonly onRetryJobs: () => void;
  readonly onRetryEndpoints: () => void;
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

/**
 * Validate a returned dataset identifier via authoritative `assertValidDatasetKey()` before
 * constructing `/studio/datasets/:datasetId/versions`, then confirm the destination matches the
 * exact `studio-dataset-versions` route contract.
 */
export function resolveSafeDatasetVersionsPath(datasetId: string): string | null {
  if (datasetId === "latest") {
    return null;
  }
  let validatedId: string;
  try {
    validatedId = assertValidDatasetKey(datasetId);
  } catch {
    return null;
  }
  const safePath = validateReturnTo(`/studio/datasets/${validatedId}/versions`);
  if (!safePath) {
    return null;
  }
  const matched = matchApplicationRoute(safePath);
  if (
    matched.kind !== "implemented" ||
    matched.route.id !== "studio-dataset-versions" ||
    matched.params["datasetId"] !== validatedId
  ) {
    return null;
  }
  return safePath;
}

/**
 * Validate a returned endpoint identifier via authoritative `assertValidEndpointId()` before
 * constructing `/portal/endpoints/:endpointId`, then confirm the destination matches the exact
 * `portal-endpoint-detail` route contract (preventing injected segments such as `ep-1/playground`).
 */
export function resolveSafeEndpointDetailPath(endpointId: string): string | null {
  let validatedId: string;
  try {
    validatedId = assertValidEndpointId(endpointId);
  } catch {
    return null;
  }
  const safePath = validateReturnTo(`/portal/endpoints/${validatedId}`);
  if (!safePath) {
    return null;
  }
  const matched = matchApplicationRoute(safePath);
  if (
    matched.kind !== "implemented" ||
    matched.route.id !== "portal-endpoint-detail" ||
    matched.params["endpointId"] !== validatedId
  ) {
    return null;
  }
  return safePath;
}

export function OverviewActivity(props: OverviewActivityProps) {
  const {
    capabilities,
    hasDatasetRead,
    hasPortalAccess,
    datasetsEnabled,
    jobsEnabled,
    datasetsPending,
    jobsPending,
    endpointsPending,
    datasetsData,
    jobsData,
    endpointsData,
    datasetsFailure,
    jobsFailure,
    endpointsFailure,
    selectedJobId,
    onSelectJob,
    onRetryCapabilities,
    onRetryDatasets,
    onRetryJobs,
    onRetryEndpoints,
  } = props;

  const [activeView, setActiveView] = useState<ActivityCategoryView>("all");

  const mgmtStatus = capabilities.management.status;
  const predStatus = capabilities.prediction.status;

  const canDisplayDatasets = datasetsEnabled && datasetsFailure === null && datasetsData !== undefined;
  const canDisplayJobs = jobsEnabled && jobsFailure === null && jobsData !== undefined;
  const canDisplayEndpoints =
    hasPortalAccess && endpointsFailure === null && endpointsData !== undefined;

  const showEndpointsCategory =
    hasPortalAccess ||
    predStatus === "unavailable" ||
    predStatus === "unsupported" ||
    predStatus === "invalid";

  const effectiveView: ActivityCategoryView =
    activeView === "endpoints" && !showEndpointsCategory ? "all" : activeView;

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
          message={
            mgmtStatus === "unsupported"
              ? "Management API capability discovery is not supported on this deployment profile."
              : "Management API capability discovery is temporarily unavailable."
          }
          failure={capabilities.management.failure}
          onRetry={onRetryCapabilities}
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
          onRetry={onRetryCapabilities}
          testId="jobs-error"
        />
      );
    }
    if (jobsPending) {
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
        onRetryJobs,
      );
    }
    if (canDisplayJobs) {
      const hasMore = jobsData.next_offset !== null;
      return (
        <ResourceTable
          caption="Authorized training jobs (bounded preview)"
          testId="jobs-list"
          rows={jobsData.items}
          getRowKey={(row) => row.job_id}
          emptyTitle={hasMore ? "No training jobs on this page" : "No training jobs visible"}
          emptyDescription={
            hasMore
              ? "Additional pages are available on the full Training Jobs page."
              : "No durable training jobs were returned in this bounded page for your current scope."
          }
          columns={[
            {
              key: "job_id",
              header: "Job ID",
              render: (row) => <code className="ml-home-id">{row.job_id}</code>,
            },
            {
              key: "state",
              header: "State",
              render: (row) => (
                <StatusIndicator label={row.state} tone={jobStateTone(row.state)} />
              ),
            },
            {
              key: "created_at",
              header: "Created (UTC)",
              render: (row) => (
                <span className="ml-home-timestamp">
                  {formatOverviewUtcTimestamp(row.created_at)}
                </span>
              ),
            },
            {
              key: "action",
              header: "Observe",
              render: (row) => (
                <Button
                  size="sm"
                  data-testid={`select-job-${row.job_id}`}
                  onClick={() => onSelectJob(row)}
                >
                  {selectedJobId === row.job_id ? "Observing" : "Observe"}
                </Button>
              ),
            },
          ]}
          footer={
            <div className="ml-home-table-footer">
              <span>
                Showing {jobsData.items.length} returned item(s)
                {hasMore ? " · More pages available" : ""}
              </span>
              <AppLink to="/studio/training/jobs" className="ml-home-inline-link">
                Browse all visible training jobs
              </AppLink>
            </div>
          }
        />
      );
    }
    return null;
  };

  const renderDatasetsContent = () => {
    if (mgmtStatus === "idle" || mgmtStatus === "loading") {
      return <LoadingState message="Checking Management dataset capability..." />;
    }
    if (mgmtStatus === "unavailable" || mgmtStatus === "unsupported") {
      return (
        <UnavailableState
          title="Management Capability Unavailable"
          message={
            mgmtStatus === "unsupported"
              ? "Management capability discovery is not supported on this deployment profile; dataset preview is paused."
              : "Management capability discovery is unavailable; dataset preview is paused."
          }
          failure={capabilities.management.failure}
          onRetry={onRetryCapabilities}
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
          onRetry={onRetryCapabilities}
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
    if (datasetsPending) {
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
        onRetryDatasets,
      );
    }
    if (canDisplayDatasets) {
      const hasMore = datasetsData.next_offset !== null;
      return (
        <ResourceTable
          caption="Authorized dataset families (bounded preview, ordered by dataset ID)"
          testId="datasets-list"
          rows={datasetsData.items}
          getRowKey={(row) => row.dataset_id}
          emptyTitle={hasMore ? "No dataset families on this page" : "No dataset families visible"}
          emptyDescription={
            hasMore
              ? "Additional pages are available on the full Datasets page."
              : "No dataset families were returned in this bounded page for your current scope."
          }
          columns={[
            {
              key: "dataset_id",
              header: "Dataset ID",
              render: (row) => {
                const safeRoute = resolveSafeDatasetVersionsPath(row.dataset_id);
                return safeRoute ? (
                  <AppLink to={safeRoute} className="ml-home-id-link">
                    <code>{row.dataset_id}</code>
                  </AppLink>
                ) : (
                  <span data-testid="invalid-dataset-link">
                    <code className="ml-home-id">{row.dataset_id}</code>{" "}
                    <span className="ml-muted">(Invalid ID)</span>
                  </span>
                );
              },
            },
            {
              key: "versions",
              header: "Versions",
              render: (row) => row.version_count,
            },
            {
              key: "last_published_at",
              header: "Last Published (UTC)",
              render: (row) => (
                <span className="ml-home-timestamp">
                  {formatOverviewUtcTimestamp(row.last_published_at)}
                </span>
              ),
            },
          ]}
          footer={
            <div className="ml-home-table-footer">
              <span>
                Showing {datasetsData.items.length} returned item(s) · Ordered by dataset ID
                {hasMore ? " · More pages available" : ""}
              </span>
              <AppLink to="/studio/datasets" className="ml-home-inline-link">
                Browse all visible datasets
              </AppLink>
            </div>
          }
        />
      );
    }
    return null;
  };

  const renderEndpointsContent = () => {
    if (predStatus === "idle" || predStatus === "loading") {
      return <LoadingState message="Checking Prediction Gateway capability..." />;
    }
    if (predStatus === "unavailable" || predStatus === "unsupported") {
      return (
        <UnavailableState
          title="Prediction Endpoint Discovery Unavailable"
          message={
            predStatus === "unsupported"
              ? "Prediction Gateway capability discovery is not supported on this deployment profile."
              : "Prediction Gateway capability discovery is temporarily unavailable."
          }
          failure={capabilities.prediction.failure}
          onRetry={onRetryCapabilities}
          testId="overview-endpoints-unavailable"
        />
      );
    }
    if (predStatus === "invalid") {
      return (
        <ErrorState
          title="Invalid Prediction Gateway Capability Response"
          message="Prediction Gateway returned an invalid capability response; endpoint preview is blocked fail-closed."
          failure={capabilities.prediction.failure}
          onRetry={onRetryCapabilities}
          testId="overview-endpoints-error"
        />
      );
    }
    if (!hasPortalAccess) {
      return (
        <ForbiddenState
          title="Prediction Endpoints Restricted"
          message="This account does not advertise the Prediction Gateway discovery capability."
          failure={predStatus === "forbidden" ? capabilities.prediction.failure : undefined}
          testId="overview-endpoints-restricted"
        />
      );
    }
    if (endpointsPending) {
      return <LoadingState message="Loading prediction endpoints..." />;
    }
    if (endpointsFailure) {
      return renderQueryFailure(
        endpointsFailure,
        {
          forbiddenTitle: "Prediction Endpoints Restricted",
          unavailableTitle: "Prediction Endpoint Discovery Unavailable",
          errorTitle: "Prediction Endpoint Discovery Error",
          testId: "overview-endpoints-error",
        },
        onRetryEndpoints,
      );
    }
    if (canDisplayEndpoints) {
      const hasMore = endpointsData.next_cursor !== null;
      return (
        <ResourceTable
          caption="Assigned prediction endpoints (bounded preview)"
          testId="overview-endpoints-list"
          rows={endpointsData.items}
          getRowKey={(row) => row.endpoint_id}
          emptyTitle={hasMore ? "No endpoints on this page" : "No endpoints assigned"}
          emptyDescription={
            hasMore
              ? "Additional pages are available in the Service Catalog."
              : "No active prediction endpoints were returned on this bounded page for your tenant."
          }
          columns={[
            {
              key: "endpoint_id",
              header: "Endpoint ID",
              render: (row) => <code className="ml-home-id">{row.endpoint_id}</code>,
            },
            {
              key: "model",
              header: "Model",
              render: (row) => (
                <code className="ml-home-id">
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
              render: (row) => {
                const safeRoute = resolveSafeEndpointDetailPath(row.endpoint_id);
                return safeRoute ? (
                  <AppLink to={safeRoute} className="ml-btn ml-btn-sm">
                    Inspect
                  </AppLink>
                ) : (
                  <span className="ml-muted" data-testid="invalid-endpoint-link">
                    Invalid ID
                  </span>
                );
              },
            },
          ]}
          footer={
            <div className="ml-home-table-footer">
              <span>
                Showing {endpointsData.items.length} returned item(s) · Observed{" "}
                {formatOverviewUtcTimestamp(endpointsData.observed_at)}
                {hasMore ? " · More pages available" : ""}
              </span>
              <AppLink to="/portal" className="ml-home-inline-link">
                Open Service Catalog
              </AppLink>
            </div>
          }
        />
      );
    }
    return <EmptyState title="Endpoint preview unavailable" />;
  };

  return (
    <section
      className="ml-home-activity"
      aria-label="Recent activity and resource previews"
      data-testid="overview-activity-section"
    >
      <div className="ml-home-activity-header">
        <div>
          <h2 className="ml-home-section-title" data-testid="overview-activity-heading">
            Recent activity &amp; resources
          </h2>
          <p className="ml-home-activity-subtitle">
            Bounded previews (up to 10 returned items per query) — not global tenant totals or live
            usage rankings.
          </p>
        </div>

        <div
          className="ml-home-segmented"
          role="group"
          aria-label="Filter resource preview category"
          data-testid="activity-category-filter"
        >
          <button
            type="button"
            className={
              effectiveView === "all"
                ? "ml-home-segment ml-home-segment-active"
                : "ml-home-segment"
            }
            aria-pressed={effectiveView === "all"}
            data-testid="activity-filter-all"
            onClick={() => setActiveView("all")}
          >
            All
          </button>
          <button
            type="button"
            className={
              effectiveView === "jobs"
                ? "ml-home-segment ml-home-segment-active"
                : "ml-home-segment"
            }
            aria-pressed={effectiveView === "jobs"}
            data-testid="activity-filter-jobs"
            onClick={() => setActiveView("jobs")}
          >
            Training jobs
          </button>
          <button
            type="button"
            className={
              effectiveView === "datasets"
                ? "ml-home-segment ml-home-segment-active"
                : "ml-home-segment"
            }
            aria-pressed={effectiveView === "datasets"}
            data-testid="activity-filter-datasets"
            onClick={() => setActiveView("datasets")}
          >
            Datasets
          </button>
          {showEndpointsCategory && (
            <button
              type="button"
              className={
                effectiveView === "endpoints"
                  ? "ml-home-segment ml-home-segment-active"
                  : "ml-home-segment"
              }
              aria-pressed={effectiveView === "endpoints"}
              data-testid="activity-filter-endpoints"
              onClick={() => setActiveView("endpoints")}
            >
              Assigned endpoints
            </button>
          )}
        </div>
      </div>

      {effectiveView === "all" && (
        <div className="ml-home-activity-grid">
          <section className="ml-card ml-home-preview-card" data-testid="overview-jobs-section">
            <div className="ml-home-preview-head">
              <h3 className="ml-home-preview-title">Training jobs</h3>
              <span className="ml-home-preview-meta">Owner-visible &amp; authorized · limit 10</span>
            </div>
            {renderJobsContent()}
          </section>

          <section className="ml-card ml-home-preview-card" data-testid="overview-datasets-section">
            <div className="ml-home-preview-head">
              <h3 className="ml-home-preview-title">Datasets</h3>
              <span className="ml-home-preview-meta">Ordered by dataset ID · limit 10</span>
            </div>
            {renderDatasetsContent()}
          </section>
        </div>
      )}

      {effectiveView === "jobs" && (
        <section className="ml-card ml-home-preview-card" data-testid="overview-jobs-section">
          <div className="ml-home-preview-head">
            <h3 className="ml-home-preview-title">Training jobs</h3>
            <span className="ml-home-preview-meta">Owner-visible &amp; authorized · limit 10</span>
          </div>
          {renderJobsContent()}
        </section>
      )}

      {effectiveView === "datasets" && (
        <section className="ml-card ml-home-preview-card" data-testid="overview-datasets-section">
          <div className="ml-home-preview-head">
            <h3 className="ml-home-preview-title">Datasets</h3>
            <span className="ml-home-preview-meta">Ordered by dataset ID · limit 10</span>
          </div>
          {renderDatasetsContent()}
        </section>
      )}

      {showEndpointsCategory && (effectiveView === "all" || effectiveView === "endpoints") && (
        <section className="ml-card ml-home-preview-card" data-testid="overview-endpoints-section">
          <div className="ml-home-preview-head">
            <h3 className="ml-home-preview-title">Assigned endpoints</h3>
            <span className="ml-home-preview-meta">
              Assigned routes (not inference usage) · limit 10
            </span>
          </div>
          {renderEndpointsContent()}
        </section>
      )}
    </section>
  );
}
