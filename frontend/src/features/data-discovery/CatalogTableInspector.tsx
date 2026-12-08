/**
 * Right Inspector pane for UX-PR04 + PR #77 — Governed Data Discovery Experience.
 *
 * Displays strictly backend-supported table & column metadata with PR #77 remote waiting feedback
 * (elapsed timer, 5s extended-wait notice, Cancel) and calm cancelled states for Columns, plus
 * F02 invalid-pagination recovery and F03 fail-closed copy authority gating.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";

import type { CatalogMetadataItem } from "../../api/management/client";
import { AppLink } from "../../app/router";
import {
  Button,
  EmptyState,
  ErrorState,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  classifyCatalogFailure,
  MAX_ACCUMULATED_PAGES_PER_SCOPE,
} from "./catalogExplorerDomain";
import { CatalogCancelledState, CatalogRemoteLoadingState } from "./CatalogRemoteStates";
import type { CatalogExplorerController } from "./useCatalogExplorer";

export interface CatalogTableInspectorProps {
  readonly controller: CatalogExplorerController;
}

type CopyState = "idle" | "copied" | "failed";

export function CatalogTableInspector(props: CatalogTableInspectorProps) {
  const { controller } = props;
  const {
    selectedTable,
    validatedTableRef,
    observedVersionDiscovery,
    columnsState,
    columnsInvalid,
    cancelledTiers,
    columnsLoadingScopeKey,
    columnsFetching,
    columnsInitialLoading,
    columnsLoadingMore,
    columnsFailure,
    filteredHierarchy,
    hasApprovedSourcesAccess,
    isAccessBlocked,
    loadMoreColumns,
    cancelRemoteTier,
    retryColumns,
    recoverColumns,
  } = controller;

  const colFilterId = useId();
  const [columnFilter, setColumnFilter] = useState<string>("");
  const [copyStatus, setCopyStatus] = useState<CopyState>("idle");
  const copySeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const activeRefKey = validatedTableRef
    ? `${validatedTableRef.connectionRef}::${validatedTableRef.qualifiedName}`
    : "";
  useEffect(() => {
    copySeqRef.current += 1;
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    setCopyStatus("idle");
    setColumnFilter("");
  }, [activeRefKey, isAccessBlocked]);

  const scheduleCopyReset = (seq: number, delayMs: number) => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      if (mountedRef.current && copySeqRef.current === seq) {
        setCopyStatus("idle");
      }
    }, delayMs);
  };

  const handleCopyReference = () => {
    if (!validatedTableRef || isAccessBlocked) {
      return;
    }
    const seq = (copySeqRef.current += 1);
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    const markFailed = () => {
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      setCopyStatus("failed");
      scheduleCopyReset(seq, 2_000);
    };
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      try {
        void Promise.resolve(navigator.clipboard.writeText(validatedTableRef.qualifiedName)).then(
          () => {
            if (!mountedRef.current || copySeqRef.current !== seq) return;
            setCopyStatus("copied");
            scheduleCopyReset(seq, 1_500);
          },
          markFailed,
        );
      } catch {
        markFailed();
      }
    } else {
      markFailed();
    }
  };

  const normalizedColFilter = columnFilter.trim().toLowerCase();
  const visibleColumns = useMemo(() => {
    if (!normalizedColFilter) return columnsState.items;
    return columnsState.items.filter(
      (col) =>
        col.name.toLowerCase().includes(normalizedColFilter) ||
        (col.native_type ?? "").toLowerCase().includes(normalizedColFilter) ||
        (col.ingestion_type ?? "").toLowerCase().includes(normalizedColFilter),
    );
  }, [columnsState.items, normalizedColFilter]);

  const columnTableColumns: readonly ResourceTableColumn<CatalogMetadataItem>[] = useMemo(
    () => [
      {
        key: "name",
        header: "Column",
        render: (row) => <code>{row.name}</code>,
      },
      {
        key: "native_type",
        header: "Native Type",
        render: (row) =>
          row.native_type ? <code>{row.native_type}</code> : <span className="ml-muted">Unknown</span>,
      },
      {
        key: "nullable",
        header: "Nullable",
        render: (row) =>
          row.nullable === null || row.nullable === undefined ? (
            <span className="ml-muted">Unknown</span>
          ) : (
            <code data-testid={`col-nullable-${row.name}`}>{row.nullable ? "true" : "false"}</code>
          ),
      },
      {
        key: "ingestion_type",
        header: "Ingestion Type",
        render: (row) =>
          row.ingestion_type ? (
            <code>{row.ingestion_type}</code>
          ) : (
            <span className="ml-muted">Not mapped</span>
          ),
      },
      {
        key: "supported",
        header: "Ingestion Support",
        render: (row) => {
          if (row.supported === true) {
            return <StatusIndicator label="Supported" tone="ok" testId={`col-support-${row.name}`} />;
          }
          if (row.supported === false) {
            return (
              <StatusIndicator label="Unsupported" tone="warn" testId={`col-support-${row.name}`} />
            );
          }
          return <StatusIndicator label="Unknown" tone="neutral" testId={`col-support-${row.name}`} />;
        },
      },
    ],
    [],
  );

  if (!selectedTable) {
    return (
      <section
        className="ml-catalog-inspector"
        aria-label="Table metadata inspector"
        data-testid="catalog-inspector-pane"
      >
        <div className="ml-catalog-inspector-card" data-testid="catalog-inspector-empty">
          <EmptyState
            title="Select a table to inspect metadata"
            description="Expand an authorized discovery connection, catalog, and schema in the Explorer pane, then choose a table to inspect its type, format, and column ingestion support."
          />
          <div className="ml-catalog-handoff-strip" style={{ marginTop: 12 }}>
            <span>
              Metadata discovery is strictly read-only and separate from ingestion admission.
              {hasApprovedSourcesAccess
                ? " To ingest governed data, browse independently authorized Approved Data Sources."
                : " Ingestion submission requires separate Approved Data Sources authorization."}
            </span>
            {hasApprovedSourcesAccess && (
              <AppLink
                to="/studio/sources"
                className="ml-btn ml-btn-sm"
                data-testid="catalog-inspector-sources-link"
              >
                Browse approved sources
              </AppLink>
            )}
          </div>
        </div>
      </section>
    );
  }

  const classifiedColumnsError = columnsFailure
    ? classifyCatalogFailure(columnsFailure, "descendant")
    : null;

  return (
    <section
      className="ml-catalog-inspector"
      aria-label="Table metadata inspector"
      data-testid="catalog-inspector-pane"
    >
      {filteredHierarchy.selectedTableOutsideFilter && (
        <div
          className="ml-notice ml-notice-info"
          role="status"
          data-testid="catalog-selected-outside-filter"
        >
          The currently selected table is outside the active loaded-item filter. Clear the filter in
          the Explorer pane to view it in the hierarchy.
        </div>
      )}

      {/* Selected Table Identity & Supported Metadata */}
      <div className="ml-catalog-inspector-card" data-testid="catalog-selected-table-meta">
        <div className="ml-catalog-table-head">
          <div className="ml-catalog-table-identity">
            <div className="ml-catalog-table-context">
              <span>
                Connection:{" "}
                <code data-testid="catalog-inspector-connection">{selectedTable.connectionRef}</code>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Catalog: <code>{selectedTable.catalog}</code>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Schema: <code>{selectedTable.schema}</code>
              </span>
            </div>
            <h2 className="ml-catalog-table-title">{selectedTable.item.name}</h2>

            <div className="ml-catalog-ref-box">
              {validatedTableRef ? (
                <>
                  <code className="ml-catalog-ref-code" data-testid="catalog-qualified-ref">
                    {validatedTableRef.qualifiedName}
                  </code>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={handleCopyReference}
                    data-testid="catalog-copy-reference-button"
                  >
                    {copyStatus === "copied" ? "Copied" : "Copy reference"}
                  </Button>
                  <span
                    role="status"
                    aria-live="polite"
                    className={
                      copyStatus === "copied"
                        ? "ml-catalog-copy-feedback ml-catalog-copy-feedback-ok"
                        : copyStatus === "failed"
                          ? "ml-catalog-copy-feedback ml-catalog-copy-feedback-err"
                          : "ml-catalog-copy-feedback"
                    }
                    data-testid="catalog-copy-status"
                  >
                    {copyStatus === "copied"
                      ? "Qualified table reference copied to clipboard."
                      : copyStatus === "failed"
                        ? "Failed to copy reference; clipboard unavailable."
                        : ""}
                  </span>
                </>
              ) : (
                <span className="ml-catalog-invalid-entry" data-testid="catalog-invalid-ref">
                  Table identifier failed validation — copy reference disabled.
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ml-catalog-meta-grid">
          <div className="ml-catalog-meta-item">
            <span className="ml-catalog-meta-label">Table Type</span>
            <span className="ml-catalog-meta-value" data-testid="catalog-meta-table-type">
              {selectedTable.item.table_type ? (
                <code>{selectedTable.item.table_type}</code>
              ) : (
                <span className="ml-muted">Unknown</span>
              )}
            </span>
          </div>
          <div className="ml-catalog-meta-item">
            <span className="ml-catalog-meta-label">Data Format</span>
            <span className="ml-catalog-meta-value" data-testid="catalog-meta-data-format">
              {selectedTable.item.data_format ? (
                <code>{selectedTable.item.data_format}</code>
              ) : (
                <span className="ml-muted">Unknown</span>
              )}
            </span>
          </div>
          <div className="ml-catalog-meta-item">
            <span className="ml-catalog-meta-label">Delta Version Discovery</span>
            <span className="ml-catalog-meta-value" data-testid="catalog-meta-version-discovery">
              <code>{observedVersionDiscovery}</code>
            </span>
          </div>
          <div className="ml-catalog-meta-item">
            <span className="ml-catalog-meta-label">Access Scope</span>
            <span className="ml-catalog-meta-value">Metadata-only (no SQL or row preview)</span>
          </div>
        </div>
      </div>

      {/* Column Metadata Inspector */}
      <div className="ml-catalog-inspector-card" data-testid="catalog-columns-panel">
        <div className="ml-catalog-columns-head">
          <div>
            <h3 className="ml-catalog-columns-title">Columns</h3>
            <span className="ml-catalog-filter-hint">
              Supported column types indicate mapping compatibility only — not ingestion approval.
            </span>
          </div>
          <div className="ml-catalog-columns-tools">
            <label htmlFor={colFilterId} className="ml-catalog-col-filter-label">
              Filter loaded columns
            </label>
            <input
              id={colFilterId}
              type="search"
              className="ml-input ml-catalog-col-filter"
              placeholder="Name or type..."
              aria-label="Filter loaded columns (searches loaded metadata only)"
              value={columnFilter}
              onChange={(e) => setColumnFilter(e.target.value)}
              data-testid="catalog-columns-local-filter"
            />
          </div>
        </div>

        {cancelledTiers.columns &&
        !columnsFetching &&
        columnsState.items.length === 0 ? (
          <CatalogCancelledState
            tierLabel="column"
            onRetry={retryColumns}
            testId="catalog-columns-cancelled"
          />
        ) : columnsInitialLoading ? (
          <CatalogRemoteLoadingState
            message="Loading column metadata..."
            scopeKey={columnsLoadingScopeKey}
            testId="catalog-columns-loading"
            cancelTestId="catalog-columns-cancel"
            extendedWaitTestId="catalog-columns-extended-wait"
            onCancel={() => cancelRemoteTier("columns")}
          />
        ) : columnsFailure && columnsState.items.length === 0 && classifiedColumnsError ? (
          classifiedColumnsError.kind === "aborted" ? (
            <CatalogCancelledState
              tierLabel="column"
              onRetry={retryColumns}
              testId="catalog-columns-cancelled"
            />
          ) : classifiedColumnsError.kind === "unavailable" ||
            classifiedColumnsError.kind === "dependency_unavailable" ||
            classifiedColumnsError.kind === "catalog_unavailable" ||
            classifiedColumnsError.kind === "catalog_timeout" ||
            classifiedColumnsError.kind === "capacity_exceeded" ? (
            <UnavailableState
              title={classifiedColumnsError.title}
              message={classifiedColumnsError.message}
              failure={columnsFailure}
              onRetry={retryColumns}
              testId="catalog-columns-error"
            />
          ) : (
            <ErrorState
              title={classifiedColumnsError.title}
              message={classifiedColumnsError.message}
              failure={columnsFailure}
              onRetry={
                classifiedColumnsError.retryable || classifiedColumnsError.kind === "invalid_response"
                  ? retryColumns
                  : undefined
              }
              testId="catalog-columns-error"
            />
          )
        ) : columnsState.paginationError ? (
          <ErrorState
            title="Invalid Columns Pagination"
            message={columnsState.paginationError}
            onRetry={recoverColumns}
            testId="catalog-columns-pagination-error"
          />
        ) : columnsState.contradictoryMetadataError ? (
          <ErrorState
            title="Contradictory Column Metadata"
            message={columnsState.contradictoryMetadataError}
            onRetry={recoverColumns}
            testId="catalog-columns-contradictory-error"
          />
        ) : (
          <>
            {columnsState.invalidEntryCount > 0 && (
              <div className="ml-catalog-invalid-entry" style={{ marginBottom: 8 }}>
                Skipped {columnsState.invalidEntryCount} malformed column metadata record(s).
              </div>
            )}

            <ResourceTable
              caption="Selected table column metadata"
              columns={columnTableColumns}
              rows={visibleColumns}
              getRowKey={(row) => row.name}
              emptyTitle={
                normalizedColFilter && columnsState.items.length > 0
                  ? "No loaded columns match filter"
                  : columnsState.nextOffset !== null
                    ? "No visible columns on this page"
                    : "No columns returned"
              }
              emptyDescription={
                normalizedColFilter && columnsState.items.length > 0
                  ? columnsState.nextOffset !== null
                    ? "Searches loaded columns only. Clear the filter or load more columns."
                    : "Searches loaded columns only. Clear the filter to inspect all loaded columns."
                  : columnsState.nextOffset !== null
                    ? "Policy filtering returned zero columns on this page; use Load more columns to continue."
                    : "No column metadata was returned for this table."
              }
              testId="catalog-columns-table"
              footer={
                <div className="ml-catalog-table-footer" data-testid="catalog-columns-footer">
                  <span>
                    {columnsState.items.length} loaded
                    {normalizedColFilter ? ` (${visibleColumns.length} matching filter)` : ""}
                    {columnsState.ceilingReached
                      ? " · Maximum offset ceiling (1,000,000) reached"
                      : columnsState.hitLocalPageCap
                        ? ` · Local limit (${MAX_ACCUMULATED_PAGES_PER_SCOPE} pages) reached; more exist`
                        : columnsState.nextOffset !== null
                          ? " · More pages available"
                          : ""}
                  </span>
                  {!columnsInvalid && columnsState.nextOffset !== null && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={columnsLoadingMore}
                      onClick={loadMoreColumns}
                      data-testid="catalog-columns-load-more"
                    >
                      {columnsLoadingMore ? "Loading columns..." : "Load more columns"}
                    </Button>
                  )}
                </div>
              }
            />

            {columnsLoadingMore && (
              <div style={{ marginTop: 10 }}>
                <CatalogRemoteLoadingState
                  compact
                  message="Loading column metadata..."
                  scopeKey={columnsLoadingScopeKey}
                  testId="catalog-columns-loading"
                  cancelTestId="catalog-columns-cancel"
                  extendedWaitTestId="catalog-columns-extended-wait"
                  onCancel={() => cancelRemoteTier("columns")}
                />
              </div>
            )}

            {cancelledTiers.columns && !columnsLoadingMore && columnsState.items.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <CatalogCancelledState
                  tierLabel="column"
                  onRetry={retryColumns}
                  testId="catalog-columns-cancelled"
                  preservedPriorRows
                />
              </div>
            )}

            {columnsFailure && columnsState.items.length > 0 && classifiedColumnsError && (
              <div style={{ marginTop: 10 }}>
                <UnavailableState
                  title={classifiedColumnsError.title}
                  message={`${classifiedColumnsError.message} Previously loaded columns remain visible above.`}
                  failure={columnsFailure}
                  onRetry={retryColumns}
                  testId="catalog-columns-loadmore-error"
                />
              </div>
            )}
          </>
        )}
      </div>

      {/* Governed Handoff & Limitation Strip */}
      <div className="ml-catalog-handoff-strip" data-testid="catalog-handoff-strip">
        <span>
          <strong>Governance boundary:</strong> A copied table reference provides metadata context
          only — it is not an approved ingestion source, fixed Delta version, or access grant.
        </span>
        {hasApprovedSourcesAccess && (
          <AppLink
            to="/studio/sources"
            className="ml-btn ml-btn-sm"
            data-testid="catalog-inspector-sources-link"
          >
            Browse approved sources
          </AppLink>
        )}
      </div>
    </section>
  );
}
