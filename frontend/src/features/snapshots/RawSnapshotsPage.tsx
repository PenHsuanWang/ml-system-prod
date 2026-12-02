/**
 * FE07-T07: Published Immutable Raw Snapshots Collection (`/studio/snapshots`).
 *
 * Uses `GET /mgmt/api/v1/ingestion/snapshots` with `interpretMetadataPage` (default limit=25,
 * max 100, max offset 1,000,000), exact backend filters (`source_id`, `source_version`,
 * `created_after`, `created_before`), governed publication metadata only (no invented raw
 * payload downloads), and scoped cache cleanup on confirmed 403 authorization loss.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  RawSnapshotListParams,
  RawSnapshotMetadataResponse,
  RawSnapshotPageResponse,
} from "../../api/management/client";
import { assertValidResourceIdentifier } from "../../api/transport/urlResolver";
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
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  formatByteCount,
  formatLocalTimestamp,
  formatUtcTimestamp,
  parseUtcTimeWindow,
} from "../ingestion/ingestionDomain";

export interface RawSnapshotsPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

const DEFAULT_SNAPSHOTS_LIMIT = 25;
const SNAPSHOTS_LIMIT_OPTIONS = [25, 50, 100] as const;

interface SnapshotFilterDraft {
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly createdAfter: string;
  readonly createdBefore: string;
}

const EMPTY_FILTER_DRAFT: SnapshotFilterDraft = {
  sourceId: "",
  sourceVersion: "",
  createdAfter: "",
  createdBefore: "",
};

export function RawSnapshotsPage(props: RawSnapshotsPageProps) {
  const { runtime, session } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [limit, setLimit] = useState<number>(DEFAULT_SNAPSHOTS_LIMIT);
  const [offset, setOffset] = useState<number>(0);
  const [filterDraft, setFilterDraft] = useState<SnapshotFilterDraft>(EMPTY_FILTER_DRAFT);
  const [appliedFilters, setAppliedFilters] = useState<
    Omit<RawSnapshotListParams, "limit" | "offset">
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
            "raw-snapshots",
          ] as const)
        : null,
    [principal, session.epoch],
  );

  const clearSnapshotsCache = useCallback(() => {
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

  const queryParams: RawSnapshotListParams = useMemo(
    () => ({
      limit,
      offset,
      ...appliedFilters,
    }),
    [limit, offset, appliedFilters],
  );

  const snapshotsQuery = useQuery<{
    readonly raw: RawSnapshotPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "raw-snapshots",
          [
            limit,
            offset,
            appliedFilters.source_id ?? null,
            appliedFilters.source_version ?? null,
            appliedFilters.created_after ?? null,
            appliedFilters.created_before ?? null,
          ],
        )
      : ["anonymous", "raw-snapshots"],
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listRawSnapshots(queryParams, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          }),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  const failure = snapshotsQuery.error
    ? normalizeApiFailure(snapshotsQuery.error, { service: "management", operationKind: "read" })
    : null;

  useEffect(() => {
    if (failure?.status === 403) {
      clearSnapshotsCache();
    }
  }, [failure?.status, clearSnapshotsCache]);

  const interpreted:
    | { readonly ok: true; readonly page: InterpretedPage<RawSnapshotMetadataResponse> }
    | { readonly ok: false; readonly message: string }
    | null = useMemo(() => {
    if (failure?.status === 403 || !snapshotsQuery.data) return null;
    try {
      return {
        ok: true,
        page: interpretMetadataPage(snapshotsQuery.data.raw, offset),
      };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof PaginationContractError
            ? error.message
            : "Raw snapshots pagination response violated the metadata page contract.",
      };
    }
  }, [snapshotsQuery.data, offset]);

  const handleApplyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next: {
      source_id?: string;
      source_version?: string;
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

  const columns: readonly ResourceTableColumn<RawSnapshotMetadataResponse>[] = [
    {
      key: "snapshot_id",
      header: "Snapshot ID",
      render: (row) => (
        <AppLink
          to={`/studio/snapshots/${row.snapshot_id}`}
          data-testid={`snapshot-link-${row.snapshot_id}`}
        >
          <code>{row.snapshot_id}</code>
        </AppLink>
      ),
    },
    {
      key: "source",
      header: "Source / Version",
      render: (row) => (
        <code>
          {row.source_id}@{row.source_version}
        </code>
      ),
    },
    {
      key: "format",
      header: "Format / Schema",
      render: (row) => (
        <span>
          <code>{row.data_format}</code> · <code>{row.schema_version}</code>
        </span>
      ),
    },
    {
      key: "records",
      header: "Records / Size",
      render: (row) => (
        <span>
          <code>{row.record_count.toLocaleString("en-US")}</code> ·{" "}
          <code>{formatByteCount(row.size_bytes)}</code>
        </span>
      ),
    },
    {
      key: "manifest_digest",
      header: "Manifest Digest",
      render: (row) => (
        <code title={row.manifest_digest}>
          {row.manifest_digest.length > 16
            ? `${row.manifest_digest.slice(0, 16)}…`
            : row.manifest_digest}
        </code>
      ),
    },
    {
      key: "created_at",
      header: "Published (UTC)",
      render: (row) => (
        <span title={`Local: ${formatLocalTimestamp(row.created_at)}`}>
          <code>{formatUtcTimestamp(row.created_at)}</code>
        </span>
      ),
    },
  ];

  return (
    <div data-testid="raw-snapshots-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title="Published Raw Snapshots"
        subtitle="Immutable published raw snapshot metadata visible within your tenant and ownership scope. Governed publication metadata only; raw payload download is not exposed."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              onClick={() => void snapshotsQuery.refetch()}
              data-testid="snapshots-refresh-button"
            >
              Refresh
            </Button>
            <AppLink to="/studio/ingestion/jobs" className="ml-btn">
              Ingestion Jobs
            </AppLink>
          </div>
        }
      />

      {/* Supported backend filters */}
      <section className="ml-card" style={{ marginBottom: 16 }}>
        <h2 className="ml-card-title">Snapshot Filters</h2>
        <form onSubmit={handleApplyFilters} data-testid="snapshots-filter-form">
          <div className="ml-grid-2">
            <FieldPrimitive id="snapshots-filter-source" label="Source ID (exact)">
              <input
                id="snapshots-filter-source"
                className="ml-input"
                value={filterDraft.sourceId}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, sourceId: e.target.value }))
                }
                placeholder="e.g. c2-fdc"
                data-testid="snapshots-filter-source-id"
              />
            </FieldPrimitive>
            <FieldPrimitive id="snapshots-filter-version" label="Source Version (exact)">
              <input
                id="snapshots-filter-version"
                className="ml-input"
                value={filterDraft.sourceVersion}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, sourceVersion: e.target.value }))
                }
                placeholder="e.g. v1"
                data-testid="snapshots-filter-source-version"
              />
            </FieldPrimitive>
          </div>
          <div className="ml-grid-2" style={{ marginTop: 10 }}>
            <FieldPrimitive
              id="snapshots-filter-created-after"
              label="Created After (UTC ISO-8601 or Unix seconds)"
            >
              <input
                id="snapshots-filter-created-after"
                className="ml-input"
                value={filterDraft.createdAfter}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, createdAfter: e.target.value }))
                }
                placeholder="e.g. 2026-01-15T00:00:00Z"
                data-testid="snapshots-filter-created-after"
              />
            </FieldPrimitive>
            <FieldPrimitive
              id="snapshots-filter-created-before"
              label="Created Before (UTC ISO-8601 or Unix seconds)"
            >
              <input
                id="snapshots-filter-created-before"
                className="ml-input"
                value={filterDraft.createdBefore}
                onChange={(e) =>
                  setFilterDraft((prev) => ({ ...prev, createdBefore: e.target.value }))
                }
                placeholder="e.g. 2026-01-16T00:00:00Z"
                data-testid="snapshots-filter-created-before"
              />
            </FieldPrimitive>
          </div>
          {filterError && (
            <div
              className="ml-notice ml-notice-danger"
              style={{ marginTop: 10 }}
              role="alert"
              data-testid="snapshots-filter-error"
            >
              {filterError}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="snapshots-apply-filters"
            >
              Apply Filters
            </Button>
            <Button
              size="sm"
              onClick={handleClearFilters}
              data-testid="snapshots-clear-filters"
            >
              Reset Filters
            </Button>
          </div>
        </form>
      </section>

      {snapshotsQuery.isPending ? (
        <LoadingState message="Loading published raw snapshots..." testId="snapshots-loading" />
      ) : failure ? (
        failure.status === 403 ? (
          <ForbiddenState
            title="Published Snapshot Discovery Restricted"
            message={failure.message}
            failure={failure}
            fallbackTo="/studio"
            fallbackLabel="Return to Studio Overview"
            testId="snapshots-error"
          />
        ) : failure.outcome === "unavailable" || failure.status === 404 ? (
          <UnavailableState
            title="Raw Snapshot Service Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void snapshotsQuery.refetch()}
            testId="snapshots-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Published Raw Snapshots"
            message={failure.message}
            failure={failure}
            onRetry={() => void snapshotsQuery.refetch()}
            testId="snapshots-error"
          />
        )
      ) : interpreted && !interpreted.ok ? (
        <ErrorState
          title="Invalid Raw Snapshots Pagination Response"
          message={interpreted.message}
          onRetry={() => {
            setOffset(0);
            void snapshotsQuery.refetch();
          }}
          testId="snapshots-pagination-error"
        />
      ) : (
        <ResourceTable
          caption="Published immutable raw snapshots"
          columns={columns}
          rows={interpreted?.page.items ?? []}
          getRowKey={(row) => row.snapshot_id}
          emptyTitle="No Published Raw Snapshots"
          emptyDescription="Only durably PUBLISHED raw snapshots within your visibility scope appear here."
          testId="raw-snapshots-table"
          footer={
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
              data-testid="snapshots-pagination"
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
                    data-testid="snapshots-limit-select"
                  >
                    {SNAPSHOTS_LIMIT_OPTIONS.map((opt) => (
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
                  data-testid="snapshots-first-page"
                >
                  First Page
                </Button>
                <Button
                  size="sm"
                  disabled={nextOffset === null}
                  onClick={() => {
                    if (nextOffset !== null) setOffset(nextOffset);
                  }}
                  data-testid="snapshots-next-page"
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
