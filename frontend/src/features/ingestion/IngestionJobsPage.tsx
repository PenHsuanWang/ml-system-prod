/**
 * FE07-T05: Bounded Ingestion Job Collection Explorer (`/studio/ingestion/jobs`).
 *
 * Uses `GET /mgmt/api/v1/ingestion/jobs` with `interpretMetadataPage` (default limit=25, max 100,
 * max offset 1,000,000), exact backend filters (`source_id`, `source_version`, `state`,
 * `created_after`, `created_before`), explicit manual Refresh (never background-polls the
 * entire collection), and scoped cache cleanup on confirmed 403 authorization loss.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  IngestionJobListParams,
  IngestionJobMetadataResponse,
  IngestionJobPageResponse,
  IngestionJobState,
} from "../../api/management/client";
import { assertValidResourceIdentifier } from "../../api/transport/urlResolver";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretMetadataPage,
  PaginationContractError,
  type InterpretedPage,
} from "../../shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  ErrorState,
  FieldPrimitive,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  ALL_INGESTION_JOB_STATES,
  formatLocalTimestamp,
  formatUtcTimestamp,
  ingestionStateTone,
  parseUtcTimeWindow,
} from "./ingestionDomain";

export interface IngestionJobsPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

const DEFAULT_JOBS_LIMIT = 25;
const JOBS_LIMIT_OPTIONS = [25, 50, 100] as const;

interface JobFilterDraft {
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly state: string;
  readonly createdAfter: string;
  readonly createdBefore: string;
}

const EMPTY_FILTER_DRAFT: JobFilterDraft = {
  sourceId: "",
  sourceVersion: "",
  state: "",
  createdAfter: "",
  createdBefore: "",
};

export function IngestionJobsPage(props: IngestionJobsPageProps) {
  const { runtime, session } = props;
  const capabilities = useCapabilities();
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [limit, setLimit] = useState<number>(DEFAULT_JOBS_LIMIT);
  const [offset, setOffset] = useState<number>(0);
  const [filterDraft, setFilterDraft] = useState<JobFilterDraft>(EMPTY_FILTER_DRAFT);
  const [appliedFilters, setAppliedFilters] = useState<
    Omit<IngestionJobListParams, "limit" | "offset">
  >({});
  const [filterError, setFilterError] = useState<string | null>(null);

  const scopePrefix = useMemo(
    () =>
      principal
        ? ([
            "protected",
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal.tenant_id,
            principal.user_id,
            "management",
            "ingestion-jobs",
          ] as const)
        : null,
    [principal, session.epoch],
  );

  const clearJobsCache = useCallback(() => {
    if (!scopePrefix) return;
    void queryClient.cancelQueries({ queryKey: [...scopePrefix] });
    for (const q of queryClient.getQueryCache().findAll({ queryKey: [...scopePrefix] })) {
      if (q.state.data !== undefined) {
        q.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [queryClient, scopePrefix]);

  useEffect(() => {
    setOffset(0);
    setFilterDraft(EMPTY_FILTER_DRAFT);
    setAppliedFilters({});
    setFilterError(null);
  }, [session.epoch, principal?.tenant_id, principal?.user_id]);

  const queryParams: IngestionJobListParams = useMemo(
    () => ({
      limit,
      offset,
      ...appliedFilters,
    }),
    [limit, offset, appliedFilters],
  );

  const jobsQuery = useQuery<{
    readonly raw: IngestionJobPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "ingestion-jobs",
          [
            limit,
            offset,
            appliedFilters.source_id ?? null,
            appliedFilters.source_version ?? null,
            appliedFilters.state ?? null,
            appliedFilters.created_after ?? null,
            appliedFilters.created_before ?? null,
          ],
        )
      : ["anonymous", "ingestion-jobs"],
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listIngestionJobs(queryParams, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          }),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  const failure = jobsQuery.error
    ? normalizeApiFailure(jobsQuery.error, { service: "management", operationKind: "read" })
    : null;

  useEffect(() => {
    if (failure?.status === 403) {
      clearJobsCache();
    }
  }, [failure?.status, clearJobsCache]);

  const interpreted:
    | { readonly ok: true; readonly page: InterpretedPage<IngestionJobMetadataResponse> }
    | { readonly ok: false; readonly message: string }
    | null = useMemo(() => {
    if (failure?.status === 403 || !jobsQuery.data) return null;
    try {
      return {
        ok: true,
        page: interpretMetadataPage(jobsQuery.data.raw, offset),
      };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof PaginationContractError
            ? error.message
            : "Ingestion jobs pagination response violated the metadata page contract.",
      };
    }
  }, [jobsQuery.data, offset]);

  const handleApplyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next: {
      source_id?: string;
      source_version?: string;
      state?: IngestionJobState;
      created_after?: number;
      created_before?: number;
    } = {};

    const trimmedSourceId = filterDraft.sourceId.trim();
    if (trimmedSourceId !== "") {
      try {
        next.source_id = assertValidResourceIdentifier(trimmedSourceId, "Source ID");
      } catch (err) {
        setFilterError(err instanceof Error ? err.message : "Invalid source_id filter.");
        return;
      }
    }

    const trimmedVersion = filterDraft.sourceVersion.trim();
    if (trimmedVersion !== "") {
      try {
        next.source_version = assertValidResourceIdentifier(trimmedVersion, "Source version");
      } catch (err) {
        setFilterError(err instanceof Error ? err.message : "Invalid source_version filter.");
        return;
      }
    }

    if (filterDraft.state !== "") {
      next.state = filterDraft.state as IngestionJobState;
    }

    const windowParsed = parseUtcTimeWindow(
      filterDraft.createdAfter,
      filterDraft.createdBefore,
    );
    if (!windowParsed.valid) {
      setFilterError(windowParsed.error ?? "Invalid UTC creation time window.");
      return;
    }
    if (windowParsed.createdAfter !== undefined) {
      next.created_after = windowParsed.createdAfter;
    }
    if (windowParsed.createdBefore !== undefined) {
      next.created_before = windowParsed.createdBefore;
    }

    setFilterError(null);
    setOffset(0);
    setAppliedFilters(next);
  };

  const handleClearFilters = () => {
    setFilterDraft(EMPTY_FILTER_DRAFT);
    setAppliedFilters({});
    setFilterError(null);
    setOffset(0);
  };

  const nextOffset =
    interpreted?.ok && interpreted.page.continuation.kind === "offset"
      ? interpreted.page.continuation.nextOffset
      : null;

  const columns: readonly ResourceTableColumn<IngestionJobMetadataResponse>[] = [
    {
      key: "job_id",
      header: "Job ID",
      render: (row) => (
        <AppLink
          to={`/studio/ingestion/jobs/${row.job_id}`}
          data-testid={`job-link-${row.job_id}`}
        >
          <code>{row.job_id}</code>
        </AppLink>
      ),
    },
    {
      key: "source_id",
      header: "Source",
      render: (row) => <code>{row.source_id}</code>,
    },
    {
      key: "source_version",
      header: "Version",
      render: (row) => <code>{row.source_version}</code>,
    },
    {
      key: "state",
      header: "State",
      render: (row) => (
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <StatusIndicator
            label={row.state}
            tone={ingestionStateTone(row.state)}
            testId={`job-state-${row.job_id}`}
          />
          {row.cancel_requested && row.state !== "CANCELLED" && (
            <StatusIndicator label="Cancel Requested" tone="warn" />
          )}
        </div>
      ),
    },
    {
      key: "attempt_count",
      header: "Attempts",
      render: (row) => <code>{row.attempt_count}</code>,
    },
    {
      key: "created_at",
      header: "Created (UTC)",
      render: (row) => (
        <span title={`Local: ${formatLocalTimestamp(row.created_at)}`}>
          <code>{formatUtcTimestamp(row.created_at)}</code>
        </span>
      ),
    },
  ];

  const canSubmit = capabilities.hasCapability("management", "ingestion-submit");

  return (
    <div data-testid="ingestion-jobs-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title="Ingestion Jobs"
        subtitle="Tenant-scoped and owner-scoped durable ingestion job collection (or same-tenant operator visibility). Open an individual job for bounded status observation, cancellation, and published result retrieval."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button onClick={() => void jobsQuery.refetch()} data-testid="jobs-refresh-button">
              Refresh
            </Button>
            {canSubmit && (
              <AppLink to="/studio/sources" className="ml-btn ml-btn-primary">
                New Ingestion from Approved Sources
              </AppLink>
            )}
          </div>
        }
      />

      {/* Supported backend collection filters */}
      <section className="ml-card" style={{ marginBottom: 16 }}>
        <h2 className="ml-card-title">Collection Filters</h2>
        <form onSubmit={handleApplyFilters} data-testid="jobs-filter-form">
          <div className="ml-grid-3">
            <FieldPrimitive id="jobs-filter-source" label="Source ID (exact)">
              <input
                id="jobs-filter-source"
                className="ml-input"
                value={filterDraft.sourceId}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, sourceId: e.target.value }))
                }
                placeholder="e.g. c2-fdc"
                data-testid="jobs-filter-source-id"
              />
            </FieldPrimitive>
            <FieldPrimitive id="jobs-filter-version" label="Source Version (exact)">
              <input
                id="jobs-filter-version"
                className="ml-input"
                value={filterDraft.sourceVersion}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, sourceVersion: e.target.value }))
                }
                placeholder="e.g. v1"
                data-testid="jobs-filter-source-version"
              />
            </FieldPrimitive>
            <FieldPrimitive id="jobs-filter-state" label="State">
              <select
                id="jobs-filter-state"
                className="ml-input"
                value={filterDraft.state}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, state: e.target.value }))
                }
                data-testid="jobs-filter-state"
              >
                <option value="">All states</option>
                {ALL_INGESTION_JOB_STATES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </FieldPrimitive>
          </div>
          <div className="ml-grid-2" style={{ marginTop: 10 }}>
            <FieldPrimitive
              id="jobs-filter-created-after"
              label="Created After (UTC ISO-8601 or Unix seconds)"
              hint="Strict backend UTC comparison (created_at > created_after)"
            >
              <input
                id="jobs-filter-created-after"
                className="ml-input"
                value={filterDraft.createdAfter}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, createdAfter: e.target.value }))
                }
                placeholder="e.g. 2026-01-15T00:00:00Z or 1768435200"
                data-testid="jobs-filter-created-after"
              />
            </FieldPrimitive>
            <FieldPrimitive
              id="jobs-filter-created-before"
              label="Created Before (UTC ISO-8601 or Unix seconds)"
              hint="Strict backend UTC comparison (created_at < created_before)"
            >
              <input
                id="jobs-filter-created-before"
                className="ml-input"
                value={filterDraft.createdBefore}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, createdBefore: e.target.value }))
                }
                placeholder="e.g. 2026-01-16T00:00:00Z or 1768521600"
                data-testid="jobs-filter-created-before"
              />
            </FieldPrimitive>
          </div>
          {filterError && (
            <div
              className="ml-notice ml-notice-danger"
              style={{ marginTop: 10 }}
              role="alert"
              data-testid="jobs-filter-error"
            >
              {filterError}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <Button type="submit" variant="primary" size="sm" data-testid="jobs-apply-filters">
              Apply Filters
            </Button>
            <Button size="sm" onClick={handleClearFilters} data-testid="jobs-clear-filters">
              Reset Filters
            </Button>
          </div>
        </form>
      </section>

      {jobsQuery.isPending ? (
        <LoadingState message="Loading ingestion jobs..." testId="jobs-loading" />
      ) : failure ? (
        failure.status === 403 ? (
          <ForbiddenState
            title="Ingestion Job Discovery Restricted"
            message={failure.message}
            failure={failure}
            fallbackTo="/studio"
            fallbackLabel="Return to Studio Overview"
            testId="jobs-error"
          />
        ) : failure.outcome === "unavailable" || failure.status === 404 ? (
          <UnavailableState
            title="Ingestion Job Service Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void jobsQuery.refetch()}
            testId="jobs-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Ingestion Jobs"
            message={failure.message}
            failure={failure}
            onRetry={() => void jobsQuery.refetch()}
            testId="jobs-error"
          />
        )
      ) : interpreted && !interpreted.ok ? (
        <ErrorState
          title="Invalid Ingestion Jobs Pagination Response"
          message={interpreted.message}
          onRetry={() => {
            setOffset(0);
            void jobsQuery.refetch();
          }}
          testId="jobs-pagination-error"
        />
      ) : (
        <ResourceTable
          caption="Visible durable ingestion jobs"
          columns={columns}
          rows={interpreted?.page.items ?? []}
          getRowKey={(row) => row.job_id}
          emptyTitle="No Visible Ingestion Jobs"
          emptyDescription="No ingestion jobs matched your current visibility scope and filters."
          testId="ingestion-jobs-table"
          footer={
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
              data-testid="jobs-pagination"
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                <span>
                  Offset <code>{offset}</code> · Page Size <code>{limit}</code> · Returned:{" "}
                  <code>{interpreted?.page.items.length ?? 0}</code>
                </span>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <span>Limit</span>
                  <select
                    className="ml-input"
                    style={{ width: "auto", padding: "2px 6px", fontSize: 12 }}
                    value={limit}
                    onChange={(e) => {
                      setLimit(Number(e.target.value));
                      setOffset(0);
                    }}
                    data-testid="jobs-limit-select"
                  >
                    {JOBS_LIMIT_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <Button
                  size="sm"
                  disabled={offset === 0}
                  onClick={() => setOffset(0)}
                  data-testid="jobs-first-page"
                >
                  First Page
                </Button>
                <Button
                  size="sm"
                  disabled={nextOffset === null}
                  onClick={() => {
                    if (nextOffset !== null) setOffset(nextOffset);
                  }}
                  data-testid="jobs-next-page"
                >
                  Next Page
                </Button>
              </div>
            </div>
          }
        />
      )}
    </div>
  );
}
