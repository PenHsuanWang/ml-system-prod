/**
 * Lightweight Generic Lifecycle Overview for Management Studio (FE04-T06).
 *
 * Uses only authorized, bounded queries against existing backend APIs (`limit=10`).
 * Never fabricates global totals, completion percentages, trends, infrastructure health,
 * or a synthetic Project Aggregate.
 */

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { TrainingJobSummary } from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink, useLocation } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  ResourceTable,
  StatusIndicator,
  type StatusTone,
} from "../../shared/ui";
import { TrainingJobPollingPanel } from "../integration-spike/TrainingJobPollingPanel";

export interface LifecycleOverviewPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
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

  const searchParams = new URLSearchParams(location.search);
  const urlJob = searchParams.get("job");
  const urlEndpoint = searchParams.get("endpoint");
  const urlBinding = searchParams.get("binding");
  const urlDataset = searchParams.get("dataset");

  const [selectedJobId, setSelectedJobId] = useState<string | null>(urlJob);
  const [selectedJobSummary, setSelectedJobSummary] = useState<TrainingJobSummary | undefined>(
    undefined,
  );

  const isAuthenticated = Boolean(principal && session.status === "authenticated");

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
    enabled: isAuthenticated,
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
    enabled: isAuthenticated,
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
    enabled: isAuthenticated && capabilities.hasCapability("prediction", "prediction-discovery"),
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

  const hasPortalAccess = capabilities.hasCapability("prediction", "prediction-discovery");
  const activeContextParts = [
    urlDataset ? `dataset=${urlDataset}` : null,
    selectedJobId ? `job=${selectedJobId}` : null,
    urlBinding ? `binding=${urlBinding}` : null,
    urlEndpoint ? `endpoint=${urlEndpoint}` : null,
  ].filter(Boolean);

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
        <h2 className="ml-card-title">Selected Resource Context</h2>
        {activeContextParts.length > 0 ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <StatusIndicator label="Context Anchored" tone="info" />
            <code>{activeContextParts.join(" · ")}</code>
            {selectedJobId && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSelectedJobId(null);
                  setSelectedJobSummary(undefined);
                }}
              >
                Clear Selected Job
              </Button>
            )}
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-secondary)" }}>
            No resource context selected. Choose an authorized Dataset, Training Job, or Prediction
            Endpoint below to inspect its authoritative backend state.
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
          {datasetsQuery.isPending && <LoadingState message="Loading authorized datasets..." />}
          {datasetsFailure && (
            <ErrorState
              title={datasetsFailure.status === 403 ? "Restricted" : "Dataset Discovery Error"}
              message={datasetsFailure.message}
              failure={datasetsFailure}
              testId="datasets-error"
            />
          )}
          {datasetsQuery.data && (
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
          )}
        </section>

        <section className="ml-card" data-testid="overview-jobs-section">
          <h2 className="ml-card-title">Training Jobs (Bounded Preview, limit=10)</h2>
          {jobsQuery.isPending && <LoadingState message="Loading authorized training jobs..." />}
          {jobsFailure && (
            <ErrorState
              title={jobsFailure.status === 403 ? "Restricted" : "Training Jobs Error"}
              message={jobsFailure.message}
              failure={jobsFailure}
              testId="jobs-error"
            />
          )}
          {jobsQuery.data && (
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
                      onClick={() => {
                        setSelectedJobId(row.job_id);
                        setSelectedJobSummary(row);
                      }}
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
          )}
        </section>
      </div>

      {selectedJobId && (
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
          {endpointsFailure && (
            <ErrorState
              title="Prediction Endpoint Discovery Error"
              message={endpointsFailure.message}
              failure={endpointsFailure}
              testId="overview-endpoints-error"
            />
          )}
          {endpointsQuery.data && (
            <ResourceTable
              caption="Assigned prediction endpoints"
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
          {!endpointsQuery.isPending && !endpointsFailure && !endpointsQuery.data && (
            <EmptyState title="Endpoint preview unavailable" />
          )}
        </section>
      )}
    </div>
  );
}
