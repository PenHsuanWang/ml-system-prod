import { useEffect, useState } from "react";

import type {
  DatasetBuildJob,
  DatasetBuildState,
} from "../../api/management/client";
import { DATASET_BUILD_STATES } from "../../api/management/client";
import {
  normalizeApiFailure,
  type ApiFailure,
} from "../../shared/errors/apiFailure";
import { AppLink } from "../../app/router";
import { DATASET_BUILD_OBSERVATION_POLICY } from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import {
  buildScopedProtectedQueryKey,
  PROTECTED_RESOURCE_SCOPES as scopes,
} from "../../shared/query/queryConventions";
import {
  Button,
  DiagnosticReference,
  ErrorState,
  ForbiddenState,
  PageHeader,
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
  type ResourceTableColumn,
} from "../../shared/ui";
import { DatasetVersionPanel } from "./DatasetsPage";
import {
  DatasetFilters,
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  useDatasetWindow,
  utc,
  workspacePage,
  type DatasetWorkspaceProps,
} from "./workspaceReads";

const fields = [
  ["Job ID", "job_id"],
  ["Dataset ID", "dataset_id"],
  ["Target version", "version"],
  ["State", "state"],
  ["Attempts", "attempt_count"],
  ["Created (UTC)", "created_at"],
  ["Updated (UTC)", "updated_at"],
  ["Deadline (UTC)", "deadline"],
  ["Spec digest", "spec_digest"],
  ["Error code", "error_code"],
] as const;

function fieldValue(job: DatasetBuildJob, field: (typeof fields)[number][1]) {
  switch (field) {
    case "job_id":
      return (
        <AppLink to={`/studio/dataset-builds/${job.job_id}`}>
          {job.job_id}
        </AppLink>
      );
    case "created_at":
    case "updated_at":
    case "deadline":
      return utc(job[field]);
    case "state":
      return (
        <StatusIndicator
          label={job.state}
          tone={
            job.state === "SUCCEEDED"
              ? "ok"
              : job.state === "FAILED"
                ? "danger"
                : "info"
          }
        />
      );
    case "spec_digest":
      return <code className="ml-dataset-evidence">{job.spec_digest}</code>;
    default:
      return job[field] ?? "Unavailable";
  }
}

const jobColumns: readonly ResourceTableColumn<DatasetBuildJob>[] = [
  { key: "job", header: "Job ID", render: (job) => <code>{job.job_id}</code> },
  { key: "target", header: "Target version", render: (job) => `${job.dataset_id}@${job.version}` },
  { key: "state", header: "State", render: (job) => fieldValue(job, "state") },
  { key: "created", header: "Created (UTC)", render: (job) => utc(job.created_at) },
  { key: "attempts", header: "Attempts", render: (job) => job.attempt_count },
  {
    key: "inspect", header: "Action",
    render: (job) => (
      <AppLink to={`/studio/dataset-builds/${job.job_id}`} className="ml-btn ml-btn-sm">
        Inspect {job.job_id}
      </AppLink>
    ),
  },
];

export function DatasetBuildJobsPage(props: DatasetWorkspaceProps) {
  const { applied, offset, setOffset, setFilters } = useDatasetWindow();
  const { view, refresh } = useDatasetRead(
    props,
    {
      ...scopes.datasetBuildJobs,
      qualifiers: [
        offset,
        applied.value ?? null,
        applied.created_after ?? null,
        applied.created_before ?? null,
      ],
    },
    async (options) =>
      workspacePage(
        (
          await props.runtime.managementClient.listDatasetBuildJobs(
            {
              offset,
              created_after: applied.created_after,
              created_before: applied.created_before,
              state: applied.value as DatasetBuildState | undefined,
            },
            options,
          )
        ).data,
        offset,
      ),
  );
  const page = view.data;
  return (
    <>
      <PageHeader
        title="Dataset build jobs"
        subtitle="See your durable builds or jobs visible under same-tenant operator access."
      />
      <DatasetFilters onApply={setFilters}>
        <label>
          State{" "}
          <select className="ml-input" name="value">
            <option value="">Any state</option>
            {DATASET_BUILD_STATES.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
      </DatasetFilters>
      <DatasetReadState view={view} refresh={refresh} optional />
      {page && (
        <ResourceTable
          caption="Dataset build jobs"
          testId="dataset-build-jobs-table"
          rows={page.items}
          getRowKey={(row) => row.job_id}
          emptyTitle="No visible dataset build jobs"
          columns={jobColumns}
          footer={
            <DatasetPageControls
              offset={offset}
              next={
                page.continuation.kind === "offset"
                  ? page.continuation.nextOffset
                  : null
              }
              onPage={setOffset}
            />
          }
        />
      )}
    </>
  );
}

export function DatasetBuildJobPage(
  props: DatasetWorkspaceProps & { jobId: string },
) {
  const { runtime, session, jobId } = props;
  const [freshRead, setFreshRead] = useState(false);
  const [invalidStatus, setInvalidStatus] = useState<ApiFailure | null>(null);
  const observed = useBoundedJobObservation<DatasetBuildJob>({
    session,
    resourceId: jobId,
    resourceKey: scopes.datasetBuildJobDetail.resource,
    service: "management",
    autoStart: false,
    policy: DATASET_BUILD_OBSERVATION_POLICY,
    readStatus: async ({ resourceId, signal, timeoutMs }) => {
      try {
        const response = await runtime.managementClient.getDatasetBuildJob(
          resourceId,
          { signal, timeoutMs },
        );
        if (!signal.aborted) setFreshRead(true);
        return response;
      } catch (error) {
        const failure = normalizeApiFailure(error, {
          service: "management",
          operationKind: "read",
        });
        if (
          !signal.aborted &&
          (failure.causeKind === "invalid_response" ||
            failure.causeKind === "invalid_json")
        ) {
          setInvalidStatus(failure);
        }
        throw error;
      }
    },
  });
  useEffect(() => {
    if (invalidStatus) observed.stop();
  }, [invalidStatus, observed.stop]);
  const job =
    !invalidStatus &&
    freshRead &&
    !observed.suppressProtectedState &&
    !observed.isFetching
      ? observed.detail
      : null;
  useEffect(() => {
    if (!observed.suppressProtectedState) return;
    const key = buildScopedProtectedQueryKey(session, {
      ...scopes.datasetBuildResults,
      qualifiers: [jobId],
    });
    runtime.queryCache.runIfEpochCurrent(session.epoch, (client) =>
      client.removeQueries({ queryKey: key }),
    );
  }, [observed.suppressProtectedState, jobId, runtime.queryCache, session]);
  return (
    <>
      <PageHeader
        title={`Dataset build job: ${jobId}`}
        actions={<AppLink to="/studio/dataset-builds">All build jobs</AppLink>}
      />
      <section className="ml-card">
        <h2 className="ml-card-title">Status observation</h2>
        <p>Stopping observation leaves the backend job running.</p>
        <div className="ml-dataset-actions">
          {observed.observing ? (
            <Button onClick={observed.stop} variant="secondary">
              Stop observing
            </Button>
          ) : (
            <Button
              onClick={() => {
                setInvalidStatus(null);
                observed.resume();
              }}
            >
              {observed.stopReason ? "Resume observation" : "Start observing"}
            </Button>
          )}
          <Button variant="secondary" disabled={observed.isFetching}
            onClick={() => {
              setInvalidStatus(null);
              void observed.refresh();
            }}>
            Refresh status
          </Button>
          {observed.isFetching && (
            <span role="status">Reading build status…</span>
          )}
          {observed.stopReason === "observation_budget_elapsed" && (
            <p role="status">
              Observation budget elapsed. Resume to read the current state.
            </p>
          )}
        </div>
        {invalidStatus ? (
          <ErrorState
            title="Invalid build status response"
            message="Observation stopped. Resume to check the current job state."
            failure={invalidStatus}
          />
        ) : observed.suppressProtectedState ? (
          <ForbiddenState
            title="Job not visible"
            message="Resume to perform a fresh authorized status read."
            failure={observed.failure}
          />
        ) : (
          observed.failure && (
            <ErrorState
              title="Build status unavailable"
              message="Check job access or deployment availability and resume observation."
              failure={observed.failure}
            />
          )
        )}
        {job && observed.lastObservedIso && (
          <DiagnosticReference
            service="management"
            operation="dataset_build.status"
            requestId={observed.requestId}
            observedAtIso={observed.lastObservedIso}
          />
        )}
      </section>
      {job && (
        <ResourceDetailLayout
          title="Durable build metadata"
          testId="dataset-build-job"
          summaryBanner={<p>{job.state === "SUCCEEDED"
            ? "Build succeeded. Publication must be confirmed by result and dataset readback."
            : "A published dataset has not been verified."}</p>}
          metadata={fields.slice(0, 6).map(([label, field]) => ({
            label,
            value: field === "job_id" ? job.job_id : fieldValue(job, field),
            ...(field === "state" ? { testId: "dataset-build-job-state" } : {}),
          }))}
        >
          <details>
            <summary>Execution details</summary>
            <dl className="ml-dataset-facts">
              {fields.slice(6).map(([label, field]) => (
                <div key={field}><dt>{label}</dt><dd>{fieldValue(job, field)}</dd></div>
              ))}
            </dl>
          </details>
        </ResourceDetailLayout>
      )}
      {job?.state === "SUCCEEDED" &&
        observed.resultAvailable &&
        !observed.failure && <BuildResultPanel {...props} job={job} />}
    </>
  );
}

function BuildResultPanel(
  props: DatasetWorkspaceProps & { job: DatasetBuildJob },
) {
  const { job, runtime } = props;
  const { view, refresh } = useDatasetRead(
    props,
    {
      ...scopes.datasetBuildResults,
      qualifiers: [job.job_id, job.dataset_id, job.version, job.spec_digest],
    },
    async (options) =>
      (await runtime.managementClient.getDatasetBuildResult(job, options)).data,
  );
  const result = view.data;
  return (
    <>
      <DatasetReadState view={view} refresh={refresh} />
      {result && (
        <DatasetVersionPanel
          {...props}
          datasetId={result.dataset_id}
          version={result.version}
          result={result}
        />
      )}
    </>
  );
}
