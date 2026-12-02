/**
 * FE07-T02 & FE07-T03: Approved Data Sources Discovery & Immutable Source Version Inspection
 * (`/studio/sources`), integrated with explicit FE07-T04 Ingestion Submission.
 *
 * Uses `GET /mgmt/api/v1/ingestion/available-sources` (`ml:ingest` / `ingestion-submit`), NOT
 * administrative source listing (`ml:source:manage`). Full source registration, editing,
 * enabling/disabling, and credential administration remain operator-controlled / outside B2.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  AvailableSourceItem,
  AvailableSourcePageResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretFilteredOffsetPage,
  PaginationContractError,
  type InterpretedPage,
} from "../../shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  ErrorState,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  extractApprovedSourceLimits,
  formatByteCount,
} from "../ingestion/ingestionDomain";
import { IngestionSubmitForm } from "../ingestion/IngestionSubmitForm";

export interface ApprovedSourcesPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

const DEFAULT_SOURCES_LIMIT = 50;
const SOURCES_LIMIT_OPTIONS = [25, 50, 100] as const;

function sourceRowKey(item: AvailableSourceItem): string {
  return `${item.source_id}::${item.version}`;
}

export function ApprovedSourcesPage(props: ApprovedSourcesPageProps) {
  const { runtime, session } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [limit, setLimit] = useState<number>(DEFAULT_SOURCES_LIMIT);
  const [offset, setOffset] = useState<number>(0);
  const [pageFilter, setPageFilter] = useState<string>("");
  const [selectedSourceKey, setSelectedSourceKey] = useState<string | null>(null);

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
            "available-sources",
          ] as const)
        : null,
    [principal, session.epoch],
  );

  const clearAvailableSourcesCache = useCallback(() => {
    if (!scopePrefix) return;
    void queryClient.cancelQueries({ queryKey: [...scopePrefix] });
    for (const q of queryClient.getQueryCache().findAll({ queryKey: [...scopePrefix] })) {
      if (q.state.data !== undefined) {
        q.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [queryClient, scopePrefix]);

  // Reset selections on session epoch / principal change.
  useEffect(() => {
    setOffset(0);
    setPageFilter("");
    setSelectedSourceKey(null);
  }, [session.epoch, principal?.tenant_id, principal?.user_id]);

  const sourcesQuery = useQuery<{
    readonly raw: AvailableSourcePageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "available-sources",
          [limit, offset],
        )
      : ["anonymous", "available-sources"],
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listAvailableSources(
            { limit, offset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  const failure = sourcesQuery.error
    ? normalizeApiFailure(sourcesQuery.error, { service: "management", operationKind: "read" })
    : null;

  // Scoped cache eviction on confirmed 403 authorization loss without clearing unrelated queries.
  useEffect(() => {
    if (failure?.status === 403) {
      setSelectedSourceKey(null);
      clearAvailableSourcesCache();
    }
  }, [failure?.status, clearAvailableSourcesCache]);

  const interpreted:
    | { readonly ok: true; readonly page: InterpretedPage<AvailableSourceItem> }
    | { readonly ok: false; readonly message: string }
    | null = useMemo(() => {
    if (!sourcesQuery.data) return null;
    try {
      return {
        ok: true,
        page: interpretFilteredOffsetPage(sourcesQuery.data.raw, offset),
      };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof PaginationContractError
            ? error.message
            : "Available sources pagination response violated the filtered-offset contract.",
      };
    }
  }, [sourcesQuery.data, offset]);

  const loadedItems = interpreted?.ok ? interpreted.page.items : [];
  const normalizedFilter = pageFilter.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (!normalizedFilter) return loadedItems;
    return loadedItems.filter(
      (item) =>
        item.source_id.toLowerCase().includes(normalizedFilter) ||
        item.version.toLowerCase().includes(normalizedFilter) ||
        item.adapter_type.toLowerCase().includes(normalizedFilter) ||
        item.data_format.toLowerCase().includes(normalizedFilter) ||
        item.schema_version.toLowerCase().includes(normalizedFilter),
    );
  }, [loadedItems, normalizedFilter]);

  const selectedSource = useMemo(() => {
    if (!selectedSourceKey) return null;
    return loadedItems.find((item) => sourceRowKey(item) === selectedSourceKey) ?? null;
  }, [loadedItems, selectedSourceKey]);

  const selectedLimits = useMemo(
    () => (selectedSource ? extractApprovedSourceLimits(selectedSource) : null),
    [selectedSource],
  );

  const nextOffset =
    interpreted?.ok && interpreted.page.continuation.kind === "offset"
      ? interpreted.page.continuation.nextOffset
      : null;

  const columns: readonly ResourceTableColumn<AvailableSourceItem>[] = [
    {
      key: "source_id",
      header: "Source ID",
      render: (row) => <code>{row.source_id}</code>,
    },
    {
      key: "version",
      header: "Immutable Version",
      render: (row) => <code>{row.version}</code>,
    },
    {
      key: "adapter_type",
      header: "Adapter",
      render: (row) => <code>{row.adapter_type}</code>,
    },
    {
      key: "schema_version",
      header: "Raw Schema",
      render: (row) => <code>{row.schema_version}</code>,
    },
    {
      key: "data_format",
      header: "Format",
      render: (row) => <code>{row.data_format}</code>,
    },
    {
      key: "action",
      header: "Action",
      render: (row) => {
        const key = sourceRowKey(row);
        const isSelected = selectedSourceKey === key;
        return (
          <Button
            size="sm"
            variant={isSelected ? "primary" : "secondary"}
            onClick={() => setSelectedSourceKey(key)}
            data-testid={`select-source-${row.source_id}-${row.version}`}
          >
            {isSelected ? "Selected" : "Inspect & Ingest"}
          </Button>
        );
      },
    },
  ];

  return (
    <div data-testid="approved-sources-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title="Approved Data Sources"
        subtitle="Discover immutable source versions currently admitted for your account via GET /mgmt/api/v1/ingestion/available-sources. Select an explicit immutable version to inspect its budget and submit an ingestion job."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              onClick={() => void sourcesQuery.refetch()}
              data-testid="sources-refresh-button"
            >
              Refresh
            </Button>
            <AppLink to="/studio/ingestion/jobs" className="ml-btn">
              Ingestion Jobs
            </AppLink>
          </div>
        }
      />

      {/* Loaded-page filter bar */}
      <section className="ml-card" style={{ marginBottom: 16 }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 12,
            alignItems: "flex-end",
            justifyContent: "space-between",
          }}
        >
          <div style={{ flex: "1 1 260px" }}>
            <label
              htmlFor="sources-loaded-filter"
              style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
            >
              Filter loaded sources (current page only)
            </label>
            <input
              id="sources-loaded-filter"
              className="ml-input"
              placeholder="Filter current page by source_id, version, adapter, or schema..."
              value={pageFilter}
              onChange={(e) => setPageFilter(e.target.value)}
              data-testid="sources-page-filter-input"
            />
          </div>
          <div style={{ fontSize: 12 }} className="ml-muted">
            Client-side filtering applies only to the currently loaded page (no global catalog
            totals are inferred).
          </div>
        </div>
      </section>

      {sourcesQuery.isPending ? (
        <LoadingState
          message="Loading approved ingestion source versions..."
          testId="sources-loading"
        />
      ) : failure ? (
        failure.status === 403 ? (
          <ForbiddenState
            title="Approved Source Discovery Restricted"
            message={failure.message}
            failure={failure}
            fallbackTo="/studio"
            fallbackLabel="Return to Studio Overview"
            testId="sources-error"
          />
        ) : failure.outcome === "unavailable" || failure.status === 404 ? (
          <UnavailableState
            title="Ingestion Source Discovery Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void sourcesQuery.refetch()}
            testId="sources-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Approved Sources"
            message={failure.message}
            failure={failure}
            onRetry={() => void sourcesQuery.refetch()}
            testId="sources-error"
          />
        )
      ) : interpreted && !interpreted.ok ? (
        <ErrorState
          title="Invalid Source Pagination Response"
          message={interpreted.message}
          onRetry={() => {
            setOffset(0);
            void sourcesQuery.refetch();
          }}
          testId="sources-pagination-error"
        />
      ) : (
        <ResourceTable
          caption="Approved immutable ingestion source versions"
          columns={columns}
          rows={visibleRows}
          getRowKey={sourceRowKey}
          emptyTitle={
            normalizedFilter && loadedItems.length > 0
              ? "No Loaded Sources Match Filter"
              : "No Approved Sources on This Page"
          }
          emptyDescription={
            normalizedFilter && loadedItems.length > 0
              ? "Clear the current-page filter or advance to the next page."
              : nextOffset !== null
                ? "Policy filtering returned zero eligible sources on this page; use Next Page to continue scanning."
                : "No admitted ingestion source versions were returned for this account."
          }
          testId="approved-sources-table"
          footer={
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
              data-testid="sources-pagination"
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                <span>
                  Offset <code>{offset}</code> · Scan Window <code>{limit}</code> · Loaded on page:{" "}
                  <code>{loadedItems.length}</code>
                  {normalizedFilter ? ` (matched: ${visibleRows.length})` : ""}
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
                    data-testid="sources-limit-select"
                  >
                    {SOURCES_LIMIT_OPTIONS.map((opt) => (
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
                  data-testid="sources-first-page"
                >
                  First Page
                </Button>
                <Button
                  size="sm"
                  disabled={nextOffset === null}
                  onClick={() => {
                    if (nextOffset !== null) setOffset(nextOffset);
                  }}
                  data-testid="sources-next-page"
                >
                  Next Page
                </Button>
              </div>
            </div>
          }
        />
      )}

      {/* FE07-T03: Selected Source Version Inspection + FE07-T04: Explicit Ingestion Submission */}
      {selectedSource && selectedLimits && (
        <div style={{ marginTop: 16 }} data-testid="source-inspection-panel">
          <ResourceDetailLayout
            title={`Source Version Inspection: ${selectedSource.source_id}@${selectedSource.version}`}
            summaryBanner={
              <div className="ml-notice ml-notice-info" style={{ fontSize: 13 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                  <StatusIndicator label="Explicitly Selected Immutable Version" tone="ok" />
                  <span className="ml-muted">
                    Backend revalidates admission at submission time.
                  </span>
                </div>
                <strong>Identity &amp; Provenance Distinctions:</strong>{" "}
                <code>source_id</code> identifies the source family; <code>version</code> pins an
                immutable approved source configuration; upstream <code>source_revision</code> is
                observed during extraction; <code>snapshot_id</code> identifies a published raw
                snapshot; and <code>manifest_digest</code> cryptographically binds the published raw
                snapshot manifest.
              </div>
            }
            metadata={[
              { label: "Source ID", value: <code>{selectedSource.source_id}</code>, testId: "inspect-source-id" },
              { label: "Immutable Version", value: <code>{selectedSource.version}</code>, testId: "inspect-source-version" },
              { label: "Adapter Type", value: <code>{selectedSource.adapter_type}</code>, testId: "inspect-adapter-type" },
              { label: "Data Format", value: <code>{selectedSource.data_format}</code>, testId: "inspect-data-format" },
              { label: "Raw Schema Version", value: <code>{selectedSource.schema_version}</code>, testId: "inspect-schema-version" },
              {
                label: "Approved max_bytes",
                value: <code>{formatByteCount(selectedLimits.max_bytes)}</code>,
                testId: "inspect-limit-max-bytes",
              },
              {
                label: "Approved max_records",
                value: (
                  <code>
                    {selectedLimits.max_records !== null
                      ? selectedLimits.max_records.toLocaleString("en-US")
                      : "unknown"}
                  </code>
                ),
                testId: "inspect-limit-max-records",
              },
              {
                label: "Approved max_line_bytes",
                value: <code>{formatByteCount(selectedLimits.max_line_bytes)}</code>,
                testId: "inspect-limit-max-line-bytes",
              },
              {
                label: "Approved timeout_seconds",
                value: (
                  <code>
                    {selectedLimits.timeout_seconds !== null
                      ? `${selectedLimits.timeout_seconds}s`
                      : "unknown"}
                  </code>
                ),
                testId: "inspect-limit-timeout-seconds",
              },
            ]}
            actions={
              <Button
                size="sm"
                onClick={() => setSelectedSourceKey(null)}
                data-testid="source-clear-selection"
              >
                Clear Selection
              </Button>
            }
            testId="source-detail-layout"
          >
            <IngestionSubmitForm
              runtime={runtime}
              session={session}
              source={selectedSource}
            />
          </ResourceDetailLayout>
        </div>
      )}

      {/* Governed Source Administration Boundary Notice */}
      <section
        className="ml-card"
        style={{ marginTop: 16 }}
        data-testid="source-admin-boundary-notice"
      >
        <h2 className="ml-card-title">Governed Source Registration Boundary</h2>
        <p className="ml-muted" style={{ fontSize: 13, margin: 0 }}>
          If a required source or immutable source version does not appear in Approved Data Sources,
          source registration, version enrollment, enable/disable controls, connection credentials,
          and discovery policy administration are operator-governed workflows outside Release 1
          FE-PR07 self-service UI. Contact a platform administrator to enroll and approve the
          immutable source version.
        </p>
      </section>
    </div>
  );
}
