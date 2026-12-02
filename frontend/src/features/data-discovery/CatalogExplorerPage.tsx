/**
 * FE07-T01: Governed Data Catalog Explorer (`/studio/catalog`).
 *
 * Hierarchical, metadata-only exploration:
 *   Discovery Connection -> Catalog -> Schema -> Table -> Columns
 *
 * Enforces:
 * - Bounded filtered-offset pagination (`interpretFilteredOffsetPage`) at every tier, preserving
 *   continuation on policy-filtered empty pages (`has_more === true`) and failing closed on invalid pages.
 * - Truthful `version_discovery = "unavailable"` presentation (no fabricated Delta version selector).
 * - Optional profile distinction (`404` / `503` unconfigured vs `403` unauthorized) without blocking
 *   approved-source ingestion.
 * - Immediate child reset + in-flight query cancellation on parent selection changes.
 * - Scoped protected query cache cleanup on confirmed authorization loss (`403`) without clearing
 *   unrelated Management or Portal queries.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  CatalogConnectionsResponse,
  CatalogMetadataItem,
  CatalogMetadataPageResponse,
} from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretFilteredOffsetPage,
  PaginationContractError,
  type InterpretedPage,
} from "../../shared/pagination/pagination";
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
  type ResourceTableColumn,
} from "../../shared/ui";

export interface CatalogExplorerPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  /**
   * False when Management capability discovery succeeded without advertising `catalog`.
   * The page performs one authoritative `GET /mgmt/api/v1/catalog/connections` read so the
   * backend distinguishes unmounted optional profile (`404`/`503`) from unauthorized user (`403`).
   */
  readonly capabilityAdvertised?: boolean;
}

const DEFAULT_CATALOG_LIMIT = 50;
const CATALOG_LIMIT_OPTIONS = [25, 50, 100] as const;

type InterpretedResult<T> =
  | { readonly ok: true; readonly page: InterpretedPage<T> }
  | { readonly ok: false; readonly message: string };

function interpretCatalogPageSafe<T>(
  raw: {
    readonly items: readonly T[];
    readonly limit: number;
    readonly next_offset: number | null;
    readonly has_more: boolean;
  },
  requestedOffset: number,
): InterpretedResult<T> {
  try {
    return { ok: true, page: interpretFilteredOffsetPage(raw, requestedOffset) };
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof PaginationContractError
          ? error.message
          : "Catalog pagination response violated the bounded filtered-offset contract.",
    };
  }
}

function isCatalogOptionalProfileUnavailable(failure: ApiFailure): boolean {
  return (
    failure.status === 404 ||
    (failure.status === 503 && failure.code === "DEPENDENCY_UNAVAILABLE")
  );
}

function PaginationBar(props: {
  readonly offset: number;
  readonly limit: number;
  readonly onLimitChange?: (nextLimit: number) => void;
  readonly page: InterpretedPage<unknown> | null;
  readonly onFirstPage: () => void;
  readonly onNextPage: (nextOffset: number) => void;
  readonly testIdPrefix: string;
}) {
  const { offset, limit, onLimitChange, page, onFirstPage, onNextPage, testIdPrefix } = props;
  const nextOffset = page?.continuation.kind === "offset" ? page.continuation.nextOffset : null;
  const ceilingReached =
    page?.continuation.kind === "none" && page.continuation.ceilingReached === true;

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
      data-testid={`${testIdPrefix}-pagination`}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
        <span>
          Offset <code>{offset}</code> · Window <code>{limit}</code>
          {page ? ` · Visible on page: ${page.items.length}` : ""}
        </span>
        {onLimitChange && (
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span>Limit</span>
            <select
              className="ml-input"
              style={{ width: "auto", padding: "2px 6px", fontSize: 12 }}
              value={limit}
              onChange={(e) => onLimitChange(Number(e.target.value))}
              data-testid={`${testIdPrefix}-limit-select`}
            >
              {CATALOG_LIMIT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        )}
        {ceilingReached && (
          <span className="ml-muted" data-testid={`${testIdPrefix}-ceiling`}>
            Maximum offset ceiling (1,000,000) reached.
          </span>
        )}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <Button
          size="sm"
          disabled={offset === 0}
          onClick={onFirstPage}
          data-testid={`${testIdPrefix}-first-page`}
        >
          First Page
        </Button>
        <Button
          size="sm"
          disabled={nextOffset === null}
          onClick={() => {
            if (nextOffset !== null) onNextPage(nextOffset);
          }}
          data-testid={`${testIdPrefix}-next-page`}
        >
          Next Page
        </Button>
      </div>
    </div>
  );
}

function renderCatalogError(
  failure: ApiFailure,
  onRetry: () => void,
  testId: string,
) {
  if (failure.status === 403) {
    return (
      <ForbiddenState
        title="Catalog Discovery Restricted"
        message={failure.message}
        failure={failure}
        fallbackTo="/studio/sources"
        fallbackLabel="Open Approved Data Sources"
        testId={testId}
      />
    );
  }
  if (isCatalogOptionalProfileUnavailable(failure)) {
    return (
      <UnavailableState
        title="Optional Catalog Profile Unavailable"
        message="Governed Catalog discovery is not configured or mounted on this deployment profile. Approved-source ingestion remains independently available under Data Sources."
        failure={failure}
        onRetry={onRetry}
        testId={testId}
      />
    );
  }
  if (failure.outcome === "unavailable" || failure.status === 503 || failure.status === 504 || failure.status === 429) {
    return (
      <UnavailableState
        title="Catalog Metadata Temporarily Unavailable"
        message={failure.message}
        failure={failure}
        onRetry={onRetry}
        testId={testId}
      />
    );
  }
  return (
    <ErrorState
      title="Catalog Metadata Request Failed"
      message={failure.message}
      failure={failure}
      onRetry={onRetry}
      testId={testId}
    />
  );
}

export function CatalogExplorerPage(props: CatalogExplorerPageProps) {
  const { runtime, session, capabilityAdvertised = true } = props;
  const capabilities = useCapabilities();
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [limit, setLimit] = useState<number>(DEFAULT_CATALOG_LIMIT);
  const [connOffset, setConnOffset] = useState<number>(0);
  const [selectedConnection, setSelectedConnection] = useState<string | null>(null);

  const [catalogOffset, setCatalogOffset] = useState<number>(0);
  const [selectedCatalog, setSelectedCatalog] = useState<string | null>(null);

  const [schemaOffset, setSchemaOffset] = useState<number>(0);
  const [selectedSchema, setSelectedSchema] = useState<string | null>(null);

  const [tableOffset, setTableOffset] = useState<number>(0);
  const [selectedTable, setSelectedTable] = useState<CatalogMetadataItem | null>(null);

  const [columnOffset, setColumnOffset] = useState<number>(0);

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
          ] as const)
        : null,
    [principal, session.epoch],
  );

  // Scoped cancellation & eviction helper for catalog child tiers or confirmed 403 loss.
  const cancelCatalogTier = useCallback(
    (resource: string) => {
      if (!scopePrefix) return;
      void queryClient.cancelQueries({ queryKey: [...scopePrefix, resource] });
    },
    [queryClient, scopePrefix],
  );

  const clearCatalogProtectedCache = useCallback(() => {
    if (!scopePrefix) return;
    // Strip cached protected data from connections (preserving the 403 error state in UI)
    // and remove all child-tier catalog queries without touching unrelated session queries.
    const connKeyPrefix = [...scopePrefix, "catalog-connections"];
    void queryClient.cancelQueries({ queryKey: connKeyPrefix });
    for (const q of queryClient.getQueryCache().findAll({ queryKey: connKeyPrefix })) {
      if (q.state.data !== undefined) {
        q.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
    for (const resource of [
      "catalog-catalogs",
      "catalog-schemas",
      "catalog-tables",
      "catalog-columns",
    ]) {
      void queryClient.cancelQueries({ queryKey: [...scopePrefix, resource] });
      queryClient.removeQueries({ queryKey: [...scopePrefix, resource] });
    }
  }, [queryClient, scopePrefix]);

  // Reset local selections when session epoch / principal changes.
  useEffect(() => {
    setConnOffset(0);
    setSelectedConnection(null);
    setCatalogOffset(0);
    setSelectedCatalog(null);
    setSchemaOffset(0);
    setSelectedSchema(null);
    setTableOffset(0);
    setSelectedTable(null);
    setColumnOffset(0);
  }, [session.epoch, principal?.tenant_id, principal?.user_id]);

  // Query 1: Connections
  const connectionsQuery = useQuery<{
    readonly raw: CatalogConnectionsResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-connections",
          [limit, connOffset],
        )
      : ["anonymous", "catalog-connections"],
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogConnections(
            { limit, offset: connOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal, maxAttempts: capabilityAdvertised ? 3 : 1 },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  // Query 2: Catalogs
  const catalogsQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-catalogs",
          [selectedConnection, limit, catalogOffset],
        )
      : ["anonymous", "catalog-catalogs"],
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      selectedConnection !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogs(
            selectedConnection!,
            { limit, offset: catalogOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  // Query 3: Schemas
  const schemasQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-schemas",
          [selectedConnection, selectedCatalog, limit, schemaOffset],
        )
      : ["anonymous", "catalog-schemas"],
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      selectedConnection !== null &&
      selectedCatalog !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogSchemas(
            selectedConnection!,
            { catalog: selectedCatalog!, limit, offset: schemaOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  // Query 4: Tables
  const tablesQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-tables",
          [selectedConnection, selectedCatalog, selectedSchema, limit, tableOffset],
        )
      : ["anonymous", "catalog-tables"],
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogTables(
            selectedConnection!,
            {
              catalog: selectedCatalog!,
              schema: selectedSchema!,
              limit,
              offset: tableOffset,
            },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  // Query 5: Columns
  const columnsQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-columns",
          [
            selectedConnection,
            selectedCatalog,
            selectedSchema,
            selectedTable?.name ?? null,
            limit,
            columnOffset,
          ],
        )
      : ["anonymous", "catalog-columns"],
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      selectedTable !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogColumns(
            selectedConnection!,
            {
              catalog: selectedCatalog!,
              schema: selectedSchema!,
              table: selectedTable!.name,
              limit,
              offset: columnOffset,
            },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  const connectionsFailure = connectionsQuery.error
    ? normalizeApiFailure(connectionsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const catalogsFailure = catalogsQuery.error
    ? normalizeApiFailure(catalogsQuery.error, { service: "management", operationKind: "read" })
    : null;
  const schemasFailure = schemasQuery.error
    ? normalizeApiFailure(schemasQuery.error, { service: "management", operationKind: "read" })
    : null;
  const tablesFailure = tablesQuery.error
    ? normalizeApiFailure(tablesQuery.error, { service: "management", operationKind: "read" })
    : null;
  const columnsFailure = columnsQuery.error
    ? normalizeApiFailure(columnsQuery.error, { service: "management", operationKind: "read" })
    : null;

  // Scoped cache eviction on confirmed authorization loss (403) without clearing unrelated queries.
  useEffect(() => {
    const anyForbidden =
      connectionsFailure?.status === 403 ||
      catalogsFailure?.status === 403 ||
      schemasFailure?.status === 403 ||
      tablesFailure?.status === 403 ||
      columnsFailure?.status === 403;
    if (anyForbidden) {
      setSelectedConnection(null);
      setSelectedCatalog(null);
      setSelectedSchema(null);
      setSelectedTable(null);
      clearCatalogProtectedCache();
    }
  }, [
    connectionsFailure?.status,
    catalogsFailure?.status,
    schemasFailure?.status,
    tablesFailure?.status,
    columnsFailure?.status,
    clearCatalogProtectedCache,
  ]);

  const handleSelectConnection = (conn: string) => {
    if (conn === selectedConnection) return;
    cancelCatalogTier("catalog-catalogs");
    cancelCatalogTier("catalog-schemas");
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    setSelectedConnection(conn);
    setCatalogOffset(0);
    setSelectedCatalog(null);
    setSchemaOffset(0);
    setSelectedSchema(null);
    setTableOffset(0);
    setSelectedTable(null);
    setColumnOffset(0);
  };

  const handleSelectCatalog = (cat: string) => {
    if (cat === selectedCatalog) return;
    cancelCatalogTier("catalog-schemas");
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    setSelectedCatalog(cat);
    setSchemaOffset(0);
    setSelectedSchema(null);
    setTableOffset(0);
    setSelectedTable(null);
    setColumnOffset(0);
  };

  const handleSelectSchema = (sch: string) => {
    if (sch === selectedSchema) return;
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    setSelectedSchema(sch);
    setTableOffset(0);
    setSelectedTable(null);
    setColumnOffset(0);
  };

  const handleSelectTable = (table: CatalogMetadataItem) => {
    if (table.name === selectedTable?.name) return;
    cancelCatalogTier("catalog-columns");
    setSelectedTable(table);
    setColumnOffset(0);
  };

  const handleLimitChange = (nextLimit: number) => {
    setLimit(nextLimit);
    setConnOffset(0);
    setCatalogOffset(0);
    setSchemaOffset(0);
    setTableOffset(0);
    setColumnOffset(0);
  };

  const handleRefreshAll = () => {
    void connectionsQuery.refetch();
    if (selectedConnection) void catalogsQuery.refetch();
    if (selectedConnection && selectedCatalog) void schemasQuery.refetch();
    if (selectedConnection && selectedCatalog && selectedSchema) void tablesQuery.refetch();
    if (selectedConnection && selectedCatalog && selectedSchema && selectedTable) {
      void columnsQuery.refetch();
    }
  };

  const connectionsInterpreted =
    connectionsFailure?.status === 403 || !connectionsQuery.data
      ? null
      : interpretCatalogPageSafe(connectionsQuery.data.raw, connOffset);
  const catalogsInterpreted =
    connectionsFailure?.status === 403 || catalogsFailure?.status === 403 || !catalogsQuery.data
      ? null
      : interpretCatalogPageSafe(catalogsQuery.data.raw, catalogOffset);
  const schemasInterpreted =
    connectionsFailure?.status === 403 || schemasFailure?.status === 403 || !schemasQuery.data
      ? null
      : interpretCatalogPageSafe(schemasQuery.data.raw, schemaOffset);
  const tablesInterpreted =
    connectionsFailure?.status === 403 || tablesFailure?.status === 403 || !tablesQuery.data
      ? null
      : interpretCatalogPageSafe(tablesQuery.data.raw, tableOffset);
  const columnsInterpreted =
    connectionsFailure?.status === 403 || columnsFailure?.status === 403 || !columnsQuery.data
      ? null
      : interpretCatalogPageSafe(columnsQuery.data.raw, columnOffset);

  const observedVersionDiscovery =
    columnsQuery.data?.raw.version_discovery ??
    tablesQuery.data?.raw.version_discovery ??
    schemasQuery.data?.raw.version_discovery ??
    catalogsQuery.data?.raw.version_discovery ??
    "unavailable";

  const tableColumns: readonly ResourceTableColumn<CatalogMetadataItem>[] = [
    {
      key: "name",
      header: "Table",
      render: (row) => (
        <button
          type="button"
          className={
            selectedTable?.name === row.name ? "ml-btn ml-btn-primary ml-btn-sm" : "ml-btn ml-btn-sm"
          }
          onClick={() => handleSelectTable(row)}
          data-testid={`catalog-table-select-${row.name}`}
        >
          <code>{row.name}</code>
        </button>
      ),
    },
    {
      key: "table_type",
      header: "Table Type",
      render: (row) => (row.table_type ? <code>{row.table_type}</code> : <span className="ml-muted">unknown</span>),
    },
    {
      key: "data_format",
      header: "Data Format",
      render: (row) => (row.data_format ? <code>{row.data_format}</code> : <span className="ml-muted">unknown</span>),
    },
  ];

  const columnTableColumns: readonly ResourceTableColumn<CatalogMetadataItem>[] = [
    {
      key: "name",
      header: "Column",
      render: (row) => <code>{row.name}</code>,
    },
    {
      key: "native_type",
      header: "Native Type",
      render: (row) => (row.native_type ? <code>{row.native_type}</code> : <span className="ml-muted">unknown</span>),
    },
    {
      key: "nullable",
      header: "Nullable",
      render: (row) =>
        row.nullable === null || row.nullable === undefined ? (
          <span className="ml-muted">unknown</span>
        ) : (
          <code>{String(row.nullable)}</code>
        ),
    },
    {
      key: "ingestion_type",
      header: "Ingestion Type",
      render: (row) =>
        row.ingestion_type ? (
          <code>{row.ingestion_type}</code>
        ) : (
          <span className="ml-muted">unsupported / none</span>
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
          return <StatusIndicator label="Unsupported" tone="warn" testId={`col-support-${row.name}`} />;
        }
        return <StatusIndicator label="Unknown" tone="neutral" testId={`col-support-${row.name}`} />;
      },
    },
  ];

  const hasIngestionSubmit = capabilities.hasCapability("management", "ingestion-submit");

  return (
    <div data-testid="catalog-explorer-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title="Data Catalog"
        subtitle="Governed, metadata-only catalog discovery (Connection → Catalog → Schema → Table → Columns). Read-only metadata inspection does not grant SQL execution, row previews, or ingestion admission."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button onClick={handleRefreshAll} data-testid="catalog-refresh-button">
              Refresh
            </Button>
            {hasIngestionSubmit && (
              <AppLink to="/studio/sources" className="ml-btn ml-btn-primary">
                Approved Data Sources
              </AppLink>
            )}
          </div>
        }
      />

      <div
        className="ml-notice ml-notice-info"
        style={{ marginBottom: 16 }}
        data-testid="catalog-version-discovery-notice"
      >
        <strong>Delta Version Discovery: </strong>
        <code>version_discovery = &quot;{observedVersionDiscovery}&quot;</code>. Governed metadata
        discovery does not enumerate Delta table versions, does not assume the latest table version
        is approved for ingestion, and does not register sources automatically.
      </div>

      {connectionsQuery.isPending ? (
        <LoadingState
          message="Loading authorized discovery connections..."
          testId="catalog-connections-loading"
        />
      ) : connectionsFailure ? (
        renderCatalogError(connectionsFailure, () => void connectionsQuery.refetch(), "catalog-connections-error")
      ) : connectionsInterpreted && !connectionsInterpreted.ok ? (
        <ErrorState
          title="Invalid Catalog Pagination Response"
          message={connectionsInterpreted.message}
          onRetry={() => {
            setConnOffset(0);
            void connectionsQuery.refetch();
          }}
          testId="catalog-connections-pagination-error"
        />
      ) : (
        <>
          {/* Tier selectors: Connection / Catalog / Schema */}
          <section className="ml-card" style={{ marginBottom: 16 }} data-testid="catalog-hierarchy-selectors">
            <h2 className="ml-card-title">Hierarchy Navigation</h2>
            <div className="ml-grid-3">
              {/* Connections */}
              <div data-testid="catalog-connections-panel">
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                  1. Discovery Connection
                </div>
                {connectionsInterpreted && connectionsInterpreted.page.items.length === 0 ? (
                  <EmptyState
                    title="No Authorized Connections on This Page"
                    description={
                      connectionsInterpreted.page.continuation.kind === "offset"
                        ? "Policy filtering yielded zero visible connections on this page; more pages may exist."
                        : "No governed discovery connections are visible for this account."
                    }
                    testId="catalog-connections-empty"
                  />
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {(connectionsInterpreted?.page.items ?? []).map((conn) => (
                      <Button
                        key={conn}
                        size="sm"
                        variant={selectedConnection === conn ? "primary" : "secondary"}
                        onClick={() => handleSelectConnection(conn)}
                        data-testid={`catalog-connection-${conn}`}
                      >
                        <code>{conn}</code>
                      </Button>
                    ))}
                  </div>
                )}
                <div style={{ marginTop: 8 }}>
                  <PaginationBar
                    offset={connOffset}
                    limit={limit}
                    onLimitChange={handleLimitChange}
                    page={connectionsInterpreted?.ok ? connectionsInterpreted.page : null}
                    onFirstPage={() => setConnOffset(0)}
                    onNextPage={(next) => setConnOffset(next)}
                    testIdPrefix="catalog-connections"
                  />
                </div>
              </div>

              {/* Catalogs */}
              <div data-testid="catalog-catalogs-panel">
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                  2. Catalog {selectedConnection ? <code>({selectedConnection})</code> : null}
                </div>
                {!selectedConnection ? (
                  <p className="ml-muted" style={{ fontSize: 13 }}>
                    Select a discovery connection to inspect authorized catalogs.
                  </p>
                ) : catalogsQuery.isPending ? (
                  <LoadingState message="Loading catalogs..." testId="catalog-catalogs-loading" />
                ) : catalogsFailure ? (
                  renderCatalogError(catalogsFailure, () => void catalogsQuery.refetch(), "catalog-catalogs-error")
                ) : catalogsInterpreted && !catalogsInterpreted.ok ? (
                  <ErrorState
                    title="Invalid Catalogs Pagination"
                    message={catalogsInterpreted.message}
                    onRetry={() => {
                      setCatalogOffset(0);
                      void catalogsQuery.refetch();
                    }}
                    testId="catalog-catalogs-pagination-error"
                  />
                ) : (
                  <>
                    {catalogsInterpreted && catalogsInterpreted.page.items.length === 0 ? (
                      <EmptyState
                        title="No Visible Catalogs on This Page"
                        description={
                          catalogsInterpreted.page.continuation.kind === "offset"
                            ? "Policy filtering returned zero rows on this page; continue to Next Page."
                            : "No authorized catalogs were returned for this connection."
                        }
                        testId="catalog-catalogs-empty"
                      />
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {(catalogsInterpreted?.page.items ?? []).map((item) => (
                          <Button
                            key={item.name}
                            size="sm"
                            variant={selectedCatalog === item.name ? "primary" : "secondary"}
                            onClick={() => handleSelectCatalog(item.name)}
                            data-testid={`catalog-item-${item.name}`}
                          >
                            <code>{item.name}</code>
                          </Button>
                        ))}
                      </div>
                    )}
                    <div style={{ marginTop: 8 }}>
                      <PaginationBar
                        offset={catalogOffset}
                        limit={limit}
                        page={catalogsInterpreted?.ok ? catalogsInterpreted.page : null}
                        onFirstPage={() => setCatalogOffset(0)}
                        onNextPage={(next) => setCatalogOffset(next)}
                        testIdPrefix="catalog-catalogs"
                      />
                    </div>
                  </>
                )}
              </div>

              {/* Schemas */}
              <div data-testid="catalog-schemas-panel">
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>
                  3. Schema {selectedCatalog ? <code>({selectedCatalog})</code> : null}
                </div>
                {!selectedCatalog ? (
                  <p className="ml-muted" style={{ fontSize: 13 }}>
                    Select a catalog to inspect authorized schemas.
                  </p>
                ) : schemasQuery.isPending ? (
                  <LoadingState message="Loading schemas..." testId="catalog-schemas-loading" />
                ) : schemasFailure ? (
                  renderCatalogError(schemasFailure, () => void schemasQuery.refetch(), "catalog-schemas-error")
                ) : schemasInterpreted && !schemasInterpreted.ok ? (
                  <ErrorState
                    title="Invalid Schemas Pagination"
                    message={schemasInterpreted.message}
                    onRetry={() => {
                      setSchemaOffset(0);
                      void schemasQuery.refetch();
                    }}
                    testId="catalog-schemas-pagination-error"
                  />
                ) : (
                  <>
                    {schemasInterpreted && schemasInterpreted.page.items.length === 0 ? (
                      <EmptyState
                        title="No Visible Schemas on This Page"
                        description={
                          schemasInterpreted.page.continuation.kind === "offset"
                            ? "Policy filtering returned zero rows on this page; continue to Next Page."
                            : "No authorized schemas were returned for this catalog."
                        }
                        testId="catalog-schemas-empty"
                      />
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        {(schemasInterpreted?.page.items ?? []).map((item) => (
                          <Button
                            key={item.name}
                            size="sm"
                            variant={selectedSchema === item.name ? "primary" : "secondary"}
                            onClick={() => handleSelectSchema(item.name)}
                            data-testid={`catalog-schema-${item.name}`}
                          >
                            <code>{item.name}</code>
                          </Button>
                        ))}
                      </div>
                    )}
                    <div style={{ marginTop: 8 }}>
                      <PaginationBar
                        offset={schemaOffset}
                        limit={limit}
                        page={schemasInterpreted?.ok ? schemasInterpreted.page : null}
                        onFirstPage={() => setSchemaOffset(0)}
                        onNextPage={(next) => setSchemaOffset(next)}
                        testIdPrefix="catalog-schemas"
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          </section>

          {/* Tables & Selected Table Column Metadata */}
          <div className="ml-grid-2">
            <section className="ml-card" data-testid="catalog-tables-panel">
              <h2 className="ml-card-title">
                4. Authorized Tables{" "}
                {selectedCatalog && selectedSchema ? (
                  <code>
                    {selectedCatalog}.{selectedSchema}
                  </code>
                ) : null}
              </h2>
              {!selectedSchema ? (
                <p className="ml-muted" style={{ fontSize: 13 }}>
                  Select a schema to list authorized tables.
                </p>
              ) : tablesQuery.isPending ? (
                <LoadingState message="Loading tables..." testId="catalog-tables-loading" />
              ) : tablesFailure ? (
                renderCatalogError(tablesFailure, () => void tablesQuery.refetch(), "catalog-tables-error")
              ) : tablesInterpreted && !tablesInterpreted.ok ? (
                <ErrorState
                  title="Invalid Tables Pagination"
                  message={tablesInterpreted.message}
                  onRetry={() => {
                    setTableOffset(0);
                    void tablesQuery.refetch();
                  }}
                  testId="catalog-tables-pagination-error"
                />
              ) : (
                <ResourceTable
                  caption="Authorized catalog tables"
                  columns={tableColumns}
                  rows={tablesInterpreted?.page.items ?? []}
                  getRowKey={(row) => row.name}
                  emptyTitle="No Visible Tables on This Page"
                  emptyDescription={
                    tablesInterpreted?.page.continuation.kind === "offset"
                      ? "Policy filtering returned zero rows on this page; use Next Page to continue."
                      : "No authorized tables were returned for this schema."
                  }
                  testId="catalog-tables-table"
                  footer={
                    <PaginationBar
                      offset={tableOffset}
                      limit={limit}
                      page={tablesInterpreted?.ok ? tablesInterpreted.page : null}
                      onFirstPage={() => setTableOffset(0)}
                      onNextPage={(next) => setTableOffset(next)}
                      testIdPrefix="catalog-tables"
                    />
                  }
                />
              )}
            </section>

            <section className="ml-card" data-testid="catalog-columns-panel">
              <h2 className="ml-card-title">5. Selected Table Metadata &amp; Columns</h2>
              {!selectedTable ? (
                <p className="ml-muted" style={{ fontSize: 13 }}>
                  Select a table to inspect its metadata and column ingestion type support.
                </p>
              ) : (
                <>
                  <dl className="ml-dl" style={{ marginBottom: 12 }} data-testid="catalog-selected-table-meta">
                    <dt>Table</dt>
                    <dd>
                      <code>
                        {selectedCatalog}.{selectedSchema}.{selectedTable.name}
                      </code>
                    </dd>
                    <dt>Table Type</dt>
                    <dd>
                      {selectedTable.table_type ? (
                        <code>{selectedTable.table_type}</code>
                      ) : (
                        <span className="ml-muted">unknown</span>
                      )}
                    </dd>
                    <dt>Data Format</dt>
                    <dd>
                      {selectedTable.data_format ? (
                        <code>{selectedTable.data_format}</code>
                      ) : (
                        <span className="ml-muted">unknown</span>
                      )}
                    </dd>
                    <dt>Delta Version Discovery</dt>
                    <dd>
                      <code>{observedVersionDiscovery}</code>
                    </dd>
                  </dl>

                  {columnsQuery.isPending ? (
                    <LoadingState message="Loading column metadata..." testId="catalog-columns-loading" />
                  ) : columnsFailure ? (
                    renderCatalogError(
                      columnsFailure,
                      () => void columnsQuery.refetch(),
                      "catalog-columns-error",
                    )
                  ) : columnsInterpreted && !columnsInterpreted.ok ? (
                    <ErrorState
                      title="Invalid Columns Pagination"
                      message={columnsInterpreted.message}
                      onRetry={() => {
                        setColumnOffset(0);
                        void columnsQuery.refetch();
                      }}
                      testId="catalog-columns-pagination-error"
                    />
                  ) : (
                    <ResourceTable
                      caption="Selected table column metadata"
                      columns={columnTableColumns}
                      rows={columnsInterpreted?.page.items ?? []}
                      getRowKey={(row) => row.name}
                      emptyTitle="No Visible Columns on This Page"
                      emptyDescription={
                        columnsInterpreted?.page.continuation.kind === "offset"
                          ? "Policy filtering returned zero columns on this page; continue to Next Page."
                          : "No column metadata was returned for this table."
                      }
                      testId="catalog-columns-table"
                      footer={
                        <PaginationBar
                          offset={columnOffset}
                          limit={limit}
                          page={columnsInterpreted?.ok ? columnsInterpreted.page : null}
                          onFirstPage={() => setColumnOffset(0)}
                          onNextPage={(next) => setColumnOffset(next)}
                          testIdPrefix="catalog-columns"
                        />
                      }
                    />
                  )}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
