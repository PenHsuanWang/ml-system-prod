/**
 * Lifecycle Home Experience for Management Studio (UX-PR03, building on FE04-T06).
 *
 * Composes:
 * - Compact Workspace Welcome (`Welcome to Studio`)
 * - Conditional Unverified Navigation Context notice (only when URL context or selected job exists)
 * - Single collapsible 8-stage ML Lifecycle Guide (educational reference, explicit CLI boundary)
 * - Capability-aware Quick Actions (up to 4 navigation-only links; Optional Catalog fallback)
 * - Bounded `Recent activity & resources` preview (`limit=10` existing queries only)
 * - Preserved owner-visible training job observation (`TrainingJobPollingPanel`)
 *
 * Never fabricates global totals, completion percentages, trends, infrastructure health,
 * or a synthetic Project Aggregate.
 */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { TrainingJobSummary } from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { useLocation, useNavigate } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import { Button, StatusIndicator } from "../../shared/ui";
import {
  buildUpdatedJobSelectionUrl,
  parseUnverifiedContextParams,
  type UnverifiedContextParams,
} from "../../shared/workflow/contextHandoff";
import { TrainingJobPollingPanel } from "../integration-spike/TrainingJobPollingPanel";
import { LifecycleGuide } from "./LifecycleGuide";
import { OverviewActivity } from "./OverviewActivity";
import { OverviewQuickActions } from "./OverviewQuickActions";
import "./overview.css";

export interface LifecycleOverviewPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

export type UnverifiedOverviewContext = Omit<
  UnverifiedContextParams,
  "requiresReadbackVerification"
>;

/**
 * Parse and validate URL query parameters on the Overview route via the shared
 * `contextHandoff` parser. Preserved export for FE-PR04 consumers and tests.
 */
export function parseUnverifiedOverviewContext(search: string): UnverifiedOverviewContext {
  const { dataset, job, binding, endpoint, rejectedKeys } = parseUnverifiedContextParams(search);
  return { dataset, job, binding, endpoint, rejectedKeys };
}

export { buildUpdatedJobSelectionUrl };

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

  const unverifiedUrlRefs = [
    urlDataset ? `dataset=${urlDataset}` : null,
    urlJob ? `job=${urlJob}` : null,
    urlBinding ? `binding=${urlBinding}` : null,
    urlEndpoint ? `endpoint=${urlEndpoint}` : null,
  ].filter((v): v is string => v !== null);

  const hasContextToDisplay =
    unverifiedUrlRefs.length > 0 ||
    selectedJobId !== null ||
    parsedContext.rejectedKeys.length > 0;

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

  return (
    <div className="ml-lifecycle-home" data-testid="lifecycle-overview-page">
      <header className="ml-home-welcome" data-testid="overview-welcome-header">
        <div className="ml-home-welcome-copy">
          <div className="ml-home-welcome-eyebrow">Management Studio</div>
          <h1 className="ml-home-welcome-title">Welcome to Studio</h1>
          <p className="ml-home-welcome-subtitle">
            Explore data, develop models, and deliver governed ML services.
          </p>
        </div>
      </header>

      {hasContextToDisplay && (
        <section
          className="ml-home-context-banner"
          aria-label="Unverified navigation reference"
          data-testid="lifecycle-context-card"
        >
          <div className="ml-home-context-row">
            {unverifiedUrlRefs.length > 0 && (
              <>
                <StatusIndicator
                  label="Unverified URL Reference"
                  tone="neutral"
                  testId="unverified-context-badge"
                />
                <code className="ml-home-context-refs" data-testid="unverified-context-refs">
                  {unverifiedUrlRefs.join(" · ")}
                </code>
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
          {unverifiedUrlRefs.length > 0 && (
            <p className="ml-home-context-note">
              Unverified navigation reference only — URL query parameters do not confirm resource
              existence, access, or cross-resource lifecycle lineage.
            </p>
          )}
          {parsedContext.rejectedKeys.length > 0 && (
            <p className="ml-home-context-rejected" data-testid="invalid-context-params-notice">
              Ignored invalid URL parameter(s): <code>{parsedContext.rejectedKeys.join(", ")}</code>
            </p>
          )}
        </section>
      )}

      <LifecycleGuide capabilities={capabilities} />

      <OverviewQuickActions
        capabilities={capabilities}
        permissions={principal.permissions}
      />

      <OverviewActivity
        capabilities={capabilities}
        hasDatasetRead={hasDatasetRead}
        hasPortalAccess={hasPortalAccess}
        datasetsEnabled={datasetsEnabled}
        jobsEnabled={jobsEnabled}
        datasetsPending={datasetsQuery.isPending}
        jobsPending={jobsQuery.isPending}
        endpointsPending={endpointsQuery.isPending}
        datasetsData={datasetsQuery.data?.data}
        jobsData={jobsQuery.data?.data}
        endpointsData={endpointsQuery.data?.data}
        datasetsFailure={datasetsFailure}
        jobsFailure={jobsFailure}
        endpointsFailure={endpointsFailure}
        selectedJobId={selectedJobId}
        onSelectJob={handleSelectJob}
        onRetryCapabilities={capabilities.refetchAll}
        onRetryDatasets={() => void datasetsQuery.refetch()}
        onRetryJobs={() => void jobsQuery.refetch()}
        onRetryEndpoints={() => void endpointsQuery.refetch()}
      />

      {selectedJobId && jobsEnabled && jobsFailure?.status !== 403 && (
        <div data-testid="overview-selected-job-observation">
          <TrainingJobPollingPanel
            key={selectedJobId}
            runtime={runtime}
            session={session}
            jobId={selectedJobId}
            summary={selectedJobSummary}
          />
        </div>
      )}
    </div>
  );
}
