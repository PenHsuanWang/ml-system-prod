/**
 * Cohesive active-path orchestration hook for UX-PR04 — Governed Data Discovery Experience.
 *
 * Preserves:
 * - Lazy loading (initial connections read only; verified single-connection auto-select may trigger
 *   immediate catalogs read; subsequent levels require explicit user interaction).
 * - Parent-scoped filtered-offset accumulation (`Load More`) using `interpretFilteredOffsetPage`.
 * - Immediate descendant reset + `AbortSignal` cancellation + generation/scope fencing on parent
 *   switches and explicit Refresh.
 * - Synchronous render-time suppression and scoped `catalog-*` protected-cache cleanup on
 *   confirmed HTTP 403 or capability loss (never evicting unrelated Management or Portal queries).
 * - Preserved special one-attempt unadvertised Catalog verification when `capabilityAdvertised === false`.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  CatalogConnectionsResponse,
  CatalogMetadataItem,
  CatalogMetadataPageResponse,
} from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { evaluateRouteAccess } from "../../app/routeGuard";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { hasCapabilityGrant } from "../../shared/capabilities/capabilities";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { IMPLEMENTED_ROUTES } from "../../shared/navigation/routeContract";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  appendConnectionsPage,
  appendMetadataPage,
  buildValidatedQualifiedTableRef,
  createEmptyTierState,
  DEFAULT_CATALOG_PAGE_LIMIT,
  evaluateSingleConnectionAutoSelect,
  filterLoadedCatalogHierarchy,
  type AccumulatedTierState,
  type LocalHierarchyFilterResult,
  type SelectedCatalogTable,
  type ValidatedQualifiedTableRef,
} from "./catalogExplorerDomain";

const APPROVED_SOURCES_ROUTE = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-sources")!;

export interface UseCatalogExplorerParams {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly capabilityAdvertised: boolean;
}

export interface CatalogExplorerController {
  readonly generation: number;
  readonly limit: number;
  readonly isAccessBlocked: boolean;
  readonly isCapabilityRevoked: boolean;
  readonly confirmedForbiddenFailure: ApiFailure | null;
  readonly hasApprovedSourcesAccess: boolean;
  readonly observedVersionDiscovery: string;

  // Active path & expansion
  readonly selectedConnection: string | null;
  readonly expandedConnection: string | null;
  readonly selectedCatalog: string | null;
  readonly expandedCatalog: string | null;
  readonly selectedSchema: string | null;
  readonly expandedSchema: string | null;
  readonly selectedTable: SelectedCatalogTable | null;
  readonly validatedTableRef: ValidatedQualifiedTableRef | null;

  // Accumulated tier states
  readonly connectionsState: AccumulatedTierState<string>;
  readonly catalogsState: AccumulatedTierState<CatalogMetadataItem>;
  readonly schemasState: AccumulatedTierState<CatalogMetadataItem>;
  readonly tablesState: AccumulatedTierState<CatalogMetadataItem>;
  readonly columnsState: AccumulatedTierState<CatalogMetadataItem>;

  // Loading & error states per tier
  readonly connectionsInitialLoading: boolean;
  readonly connectionsLoadingMore: boolean;
  readonly connectionsFailure: ApiFailure | null;

  readonly catalogsInitialLoading: boolean;
  readonly catalogsLoadingMore: boolean;
  readonly catalogsFailure: ApiFailure | null;

  readonly schemasInitialLoading: boolean;
  readonly schemasLoadingMore: boolean;
  readonly schemasFailure: ApiFailure | null;

  readonly tablesInitialLoading: boolean;
  readonly tablesLoadingMore: boolean;
  readonly tablesFailure: ApiFailure | null;

  readonly columnsInitialLoading: boolean;
  readonly columnsLoadingMore: boolean;
  readonly columnsFailure: ApiFailure | null;

  readonly isAnyFetching: boolean;

  // Local loaded-item filter
  readonly filterQuery: string;
  readonly setFilterQuery: (next: string) => void;
  readonly filteredHierarchy: LocalHierarchyFilterResult;
  readonly hasAnyUnloadedContinuation: boolean;

  // User interactions
  readonly toggleConnection: (connectionRef: string) => void;
  readonly toggleCatalog: (catalogName: string) => void;
  readonly toggleSchema: (schemaName: string) => void;
  readonly selectTable: (table: CatalogMetadataItem) => void;
  readonly loadMoreConnections: () => void;
  readonly loadMoreCatalogs: () => void;
  readonly loadMoreSchemas: () => void;
  readonly loadMoreTables: () => void;
  readonly loadMoreColumns: () => void;
  readonly retryConnections: () => void;
  readonly retryCatalogs: () => void;
  readonly retrySchemas: () => void;
  readonly retryTables: () => void;
  readonly retryColumns: () => void;
  readonly refreshAll: () => void;
}

export function useCatalogExplorer(params: UseCatalogExplorerParams): CatalogExplorerController {
  const { runtime, session, capabilityAdvertised } = params;
  const capabilities = useCapabilities();
  const queryClient = useQueryClient();
  const principal = session.principal;
  const isAuthenticated = session.status === "authenticated" && principal !== null;

  const limit = DEFAULT_CATALOG_PAGE_LIMIT;
  const [generation, setGeneration] = useState<number>(0);

  // Active path & explicit expand/collapse state
  const [selectedConnection, setSelectedConnection] = useState<string | null>(null);
  const [expandedConnection, setExpandedConnection] = useState<string | null>(null);

  const [selectedCatalog, setSelectedCatalog] = useState<string | null>(null);
  const [expandedCatalog, setExpandedCatalog] = useState<string | null>(null);

  const [selectedSchema, setSelectedSchema] = useState<string | null>(null);
  const [expandedSchema, setExpandedSchema] = useState<string | null>(null);

  const [selectedTable, setSelectedTable] = useState<SelectedCatalogTable | null>(null);

  // Requested offsets per tier
  const [connOffset, setConnOffset] = useState<number>(0);
  const [catalogOffset, setCatalogOffset] = useState<number>(0);
  const [schemaOffset, setSchemaOffset] = useState<number>(0);
  const [tableOffset, setTableOffset] = useState<number>(0);
  const [columnOffset, setColumnOffset] = useState<number>(0);

  // Local loaded-item filter
  const [filterQuery, setFilterQuery] = useState<string>("");

  // Persisted 403 denial banner (survives child query eviction so user sees truthful denial notice)
  const [forbiddenLockFailure, setForbiddenLockFailure] = useState<ApiFailure | null>(null);

  // One-time auto-selection and manual interaction guards per generation
  const autoSelectedGenRef = useRef<number | null>(null);
  const manualInteractionGenRef = useRef<number | null>(null);

  // Determine whether live capabilities still permit Catalog queries.
  // Preserves special unadvertised-Catalog initial check ONLY when `capabilityAdvertised === false`,
  // Management is `available`, and the principal holds the Catalog grant.
  const mgmtStatus = capabilities.management.status;
  const liveCatalogAdvertised = capabilities.hasCapability("management", "catalog");
  const hasCatalogGrant = Boolean(principal && hasCapabilityGrant("catalog", principal.permissions));
  const specialUnadvertisedCheckAllowed =
    !capabilityAdvertised && mgmtStatus === "available" && hasCatalogGrant;

  const isCapabilityRevoked =
    isAuthenticated &&
    mgmtStatus !== "idle" &&
    mgmtStatus !== "loading" &&
    !liveCatalogAdvertised &&
    !specialUnadvertisedCheckAllowed;

  const queriesPermitted =
    isAuthenticated &&
    !isCapabilityRevoked &&
    forbiddenLockFailure === null &&
    (liveCatalogAdvertised || specialUnadvertisedCheckAllowed);

  const hasApprovedSourcesAccess =
    evaluateRouteAccess(APPROVED_SOURCES_ROUTE, capabilities).decision === "allow";

  // Protected query scope prefix (scoped to profile, epoch, tenant, actor, management)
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

  // Hierarchical scope keys for accumulated page state
  const sessionScopeId = principal
    ? `${session.epoch}:${principal.tenant_id}:${principal.user_id}:g${generation}`
    : `anon:g${generation}`;
  const connScopeKey = `${sessionScopeId}:conns`;
  const catScopeKey = `${sessionScopeId}:conn=${selectedConnection ?? ""}`;
  const schScopeKey = `${catScopeKey}:cat=${selectedCatalog ?? ""}`;
  const tblScopeKey = `${schScopeKey}:sch=${selectedSchema ?? ""}`;
  const colScopeKey = `${tblScopeKey}:tbl=${selectedTable?.item.name ?? ""}`;

  // Accumulated tier states (fenced by exact hierarchical scope key)
  const [connectionsAcc, setConnectionsAcc] = useState<AccumulatedTierState<string>>(() =>
    createEmptyTierState(connScopeKey),
  );
  const [catalogsAcc, setCatalogsAcc] = useState<AccumulatedTierState<CatalogMetadataItem>>(() =>
    createEmptyTierState(catScopeKey),
  );
  const [schemasAcc, setSchemasAcc] = useState<AccumulatedTierState<CatalogMetadataItem>>(() =>
    createEmptyTierState(schScopeKey),
  );
  const [tablesAcc, setTablesAcc] = useState<AccumulatedTierState<CatalogMetadataItem>>(() =>
    createEmptyTierState(tblScopeKey),
  );
  const [columnsAcc, setColumnsAcc] = useState<AccumulatedTierState<CatalogMetadataItem>>(() =>
    createEmptyTierState(colScopeKey),
  );

  const cancelCatalogTier = useCallback(
    (resource: string) => {
      if (!scopePrefix) return;
      void queryClient.cancelQueries({ queryKey: [...scopePrefix, resource] });
    },
    [queryClient, scopePrefix],
  );

  const clearCatalogProtectedCache = useCallback(
    (preserveConnectionsError: boolean) => {
      if (!scopePrefix) return;
      const connKeyPrefix = [...scopePrefix, "catalog-connections"];
      void queryClient.cancelQueries({ queryKey: connKeyPrefix });
      if (preserveConnectionsError) {
        for (const q of queryClient.getQueryCache().findAll({ queryKey: connKeyPrefix })) {
          if (q.state.data !== undefined) {
            q.setState({ data: undefined, dataUpdatedAt: 0 });
          }
        }
      } else {
        queryClient.removeQueries({ queryKey: connKeyPrefix });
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
    },
    [queryClient, scopePrefix],
  );

  // Reset all local state cleanly ONLY when session epoch, tenant, principal, or auth state
  // actually transitions (never on initial mount, preserving 1-read initial lazy load).
  const currentSessionKey = `${session.epoch}:${principal?.tenant_id ?? ""}:${principal?.user_id ?? ""}:${isAuthenticated ? "1" : "0"}`;
  const prevSessionKeyRef = useRef<string>(currentSessionKey);
  useEffect(() => {
    if (prevSessionKeyRef.current === currentSessionKey) {
      return;
    }
    prevSessionKeyRef.current = currentSessionKey;
    autoSelectedGenRef.current = null;
    manualInteractionGenRef.current = null;
    setForbiddenLockFailure(null);
    setFilterQuery("");
    setConnOffset(0);
    setSelectedConnection(null);
    setExpandedConnection(null);
    setCatalogOffset(0);
    setSelectedCatalog(null);
    setExpandedCatalog(null);
    setSchemaOffset(0);
    setSelectedSchema(null);
    setExpandedSchema(null);
    setTableOffset(0);
    setSelectedTable(null);
    setColumnOffset(0);
    setGeneration((g) => g + 1);
  }, [currentSessionKey]);

  // Clear Catalog-specific protected caches & bump generation when capability is revoked mid-session
  const prevRevokedRef = useRef<boolean>(false);
  useEffect(() => {
    if (isCapabilityRevoked && !prevRevokedRef.current) {
      prevRevokedRef.current = true;
      setSelectedConnection(null);
      setExpandedConnection(null);
      setSelectedCatalog(null);
      setExpandedCatalog(null);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setSelectedTable(null);
      setConnOffset(0);
      setCatalogOffset(0);
      setSchemaOffset(0);
      setTableOffset(0);
      setColumnOffset(0);
      clearCatalogProtectedCache(false);
    } else if (!isCapabilityRevoked && prevRevokedRef.current) {
      // Capability restored -> bump generation to require fresh authoritative evidence (DISC-57)
      prevRevokedRef.current = false;
      autoSelectedGenRef.current = null;
      manualInteractionGenRef.current = null;
      setGeneration((g) => g + 1);
    }
  }, [isCapabilityRevoked, clearCatalogProtectedCache]);

  // Query 1: Connections
  const connectionsQuery = useQuery<{
    readonly raw: CatalogConnectionsResponse;
    readonly requestId: string | null;
    readonly requestedOffset: number;
    readonly scopeKey: string;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-connections",
          [limit, connOffset, generation],
        )
      : ["anonymous", "catalog-connections"],
    enabled: queriesPermitted,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogConnections(
            { limit, offset: connOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal, maxAttempts: capabilityAdvertised ? 3 : 1 },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: connOffset,
        scopeKey: connScopeKey,
      };
    },
  });

  // Query 2: Catalogs (lazy: only when a connection is selected)
  const catalogsQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
    readonly requestedOffset: number;
    readonly scopeKey: string;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-catalogs",
          [selectedConnection, limit, catalogOffset, generation],
        )
      : ["anonymous", "catalog-catalogs"],
    enabled: queriesPermitted && selectedConnection !== null,
    queryFn: async ({ signal }) => {
      const conn = selectedConnection!;
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogs(
            conn,
            { limit, offset: catalogOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: catalogOffset,
        scopeKey: catScopeKey,
      };
    },
  });

  // Query 3: Schemas (lazy: only when connection + catalog are selected)
  const schemasQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
    readonly requestedOffset: number;
    readonly scopeKey: string;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-schemas",
          [selectedConnection, selectedCatalog, limit, schemaOffset, generation],
        )
      : ["anonymous", "catalog-schemas"],
    enabled: queriesPermitted && selectedConnection !== null && selectedCatalog !== null,
    queryFn: async ({ signal }) => {
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogSchemas(
            conn,
            { catalog: cat, limit, offset: schemaOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: schemaOffset,
        scopeKey: schScopeKey,
      };
    },
  });

  // Query 4: Tables (lazy: only when connection + catalog + schema are selected)
  const tablesQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
    readonly requestedOffset: number;
    readonly scopeKey: string;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "catalog-tables",
          [selectedConnection, selectedCatalog, selectedSchema, limit, tableOffset, generation],
        )
      : ["anonymous", "catalog-tables"],
    enabled:
      queriesPermitted &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null,
    queryFn: async ({ signal }) => {
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const sch = selectedSchema!;
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogTables(
            conn,
            { catalog: cat, schema: sch, limit, offset: tableOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: tableOffset,
        scopeKey: tblScopeKey,
      };
    },
  });

  // Query 5: Columns (lazy: only when a specific table is selected)
  const columnsQuery = useQuery<{
    readonly raw: CatalogMetadataPageResponse;
    readonly requestId: string | null;
    readonly requestedOffset: number;
    readonly scopeKey: string;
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
            selectedTable?.item.name ?? null,
            limit,
            columnOffset,
            generation,
          ],
        )
      : ["anonymous", "catalog-columns"],
    enabled:
      queriesPermitted &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      selectedTable !== null &&
      selectedTable.connectionRef === selectedConnection &&
      selectedTable.catalog === selectedCatalog &&
      selectedTable.schema === selectedSchema,
    queryFn: async ({ signal }) => {
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const sch = selectedSchema!;
      const tbl = selectedTable!.item.name;
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogColumns(
            conn,
            { catalog: cat, schema: sch, table: tbl, limit, offset: columnOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: columnOffset,
        scopeKey: colScopeKey,
      };
    },
  });

  // Normalize query errors (memoized on error identity to keep downstream effects stable)
  const connectionsFailure = useMemo(
    () =>
      connectionsQuery.error
        ? normalizeApiFailure(connectionsQuery.error, { service: "management", operationKind: "read" })
        : null,
    [connectionsQuery.error],
  );
  const catalogsFailure = useMemo(
    () =>
      catalogsQuery.error
        ? normalizeApiFailure(catalogsQuery.error, { service: "management", operationKind: "read" })
        : null,
    [catalogsQuery.error],
  );
  const schemasFailure = useMemo(
    () =>
      schemasQuery.error
        ? normalizeApiFailure(schemasQuery.error, { service: "management", operationKind: "read" })
        : null,
    [schemasQuery.error],
  );
  const tablesFailure = useMemo(
    () =>
      tablesQuery.error
        ? normalizeApiFailure(tablesQuery.error, { service: "management", operationKind: "read" })
        : null,
    [tablesQuery.error],
  );
  const columnsFailure = useMemo(
    () =>
      columnsQuery.error
        ? normalizeApiFailure(columnsQuery.error, { service: "management", operationKind: "read" })
        : null,
    [columnsQuery.error],
  );

  // Synchronous render-boundary authorization-loss detection (never waits for delayed effect!)
  const liveForbiddenFailure =
    connectionsFailure?.status === 403
      ? connectionsFailure
      : catalogsFailure?.status === 403
        ? catalogsFailure
        : schemasFailure?.status === 403
          ? schemasFailure
          : tablesFailure?.status === 403
            ? tablesFailure
            : columnsFailure?.status === 403
              ? columnsFailure
              : null;
  const confirmedForbiddenFailure = liveForbiddenFailure ?? forbiddenLockFailure;
  const isAccessBlocked = !isAuthenticated || isCapabilityRevoked || confirmedForbiddenFailure !== null;

  // Scoped Catalog-wide cleanup on confirmed 403 without disturbing unrelated session queries
  useEffect(() => {
    if (liveForbiddenFailure && forbiddenLockFailure === null) {
      setForbiddenLockFailure(liveForbiddenFailure);
      setSelectedConnection(null);
      setExpandedConnection(null);
      setSelectedCatalog(null);
      setExpandedCatalog(null);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setSelectedTable(null);
      setConnOffset(0);
      setCatalogOffset(0);
      setSchemaOffset(0);
      setTableOffset(0);
      setColumnOffset(0);
      setConnectionsAcc(createEmptyTierState(connScopeKey));
      setCatalogsAcc(createEmptyTierState(catScopeKey));
      setSchemasAcc(createEmptyTierState(schScopeKey));
      setTablesAcc(createEmptyTierState(tblScopeKey));
      setColumnsAcc(createEmptyTierState(colScopeKey));
      clearCatalogProtectedCache(true);
    }
  }, [
    liveForbiddenFailure,
    forbiddenLockFailure,
    clearCatalogProtectedCache,
    connScopeKey,
    catScopeKey,
    schScopeKey,
    tblScopeKey,
    colScopeKey,
  ]);

  // Append newly arrived pages strictly when their scopeKey matches the active path & generation
  useEffect(() => {
    if (isAccessBlocked || !connectionsQuery.data || connectionsQuery.data.scopeKey !== connScopeKey) {
      return;
    }
    const { raw, requestedOffset } = connectionsQuery.data;
    setConnectionsAcc((prev) => {
      const base = prev.scopeKey === connScopeKey ? prev : createEmptyTierState<string>(connScopeKey);
      return appendConnectionsPage(base, raw, requestedOffset);
    });
  }, [isAccessBlocked, connectionsQuery.data, connScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !catalogsQuery.data || catalogsQuery.data.scopeKey !== catScopeKey) {
      return;
    }
    const { raw, requestedOffset } = catalogsQuery.data;
    setCatalogsAcc((prev) => {
      const base =
        prev.scopeKey === catScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(catScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "catalogs");
    });
  }, [isAccessBlocked, catalogsQuery.data, catScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !schemasQuery.data || schemasQuery.data.scopeKey !== schScopeKey) {
      return;
    }
    const { raw, requestedOffset } = schemasQuery.data;
    setSchemasAcc((prev) => {
      const base =
        prev.scopeKey === schScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(schScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "schemas");
    });
  }, [isAccessBlocked, schemasQuery.data, schScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !tablesQuery.data || tablesQuery.data.scopeKey !== tblScopeKey) {
      return;
    }
    const { raw, requestedOffset } = tablesQuery.data;
    setTablesAcc((prev) => {
      const base =
        prev.scopeKey === tblScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(tblScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "tables");
    });
  }, [isAccessBlocked, tablesQuery.data, tblScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !columnsQuery.data || columnsQuery.data.scopeKey !== colScopeKey) {
      return;
    }
    const { raw, requestedOffset } = columnsQuery.data;
    setColumnsAcc((prev) => {
      const base =
        prev.scopeKey === colScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(colScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "columns");
    });
  }, [isAccessBlocked, columnsQuery.data, colScopeKey]);

  // Synchronous scope-fenced projections: if scopeKey changed or access is blocked, never render stale items!
  const effectiveConnections = useMemo(
    () =>
      !isAccessBlocked && connectionsAcc.scopeKey === connScopeKey
        ? connectionsAcc
        : createEmptyTierState<string>(connScopeKey),
    [isAccessBlocked, connectionsAcc, connScopeKey],
  );
  const effectiveCatalogs = useMemo(
    () =>
      !isAccessBlocked && selectedConnection !== null && catalogsAcc.scopeKey === catScopeKey
        ? catalogsAcc
        : createEmptyTierState<CatalogMetadataItem>(catScopeKey),
    [isAccessBlocked, selectedConnection, catalogsAcc, catScopeKey],
  );
  const effectiveSchemas = useMemo(
    () =>
      !isAccessBlocked &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      schemasAcc.scopeKey === schScopeKey
        ? schemasAcc
        : createEmptyTierState<CatalogMetadataItem>(schScopeKey),
    [isAccessBlocked, selectedConnection, selectedCatalog, schemasAcc, schScopeKey],
  );
  const effectiveTables = useMemo(
    () =>
      !isAccessBlocked &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      tablesAcc.scopeKey === tblScopeKey
        ? tablesAcc
        : createEmptyTierState<CatalogMetadataItem>(tblScopeKey),
    [isAccessBlocked, selectedConnection, selectedCatalog, selectedSchema, tablesAcc, tblScopeKey],
  );
  const effectiveColumns = useMemo(
    () =>
      !isAccessBlocked && selectedTable !== null && columnsAcc.scopeKey === colScopeKey
        ? columnsAcc
        : createEmptyTierState<CatalogMetadataItem>(colScopeKey),
    [isAccessBlocked, selectedTable, columnsAcc, colScopeKey],
  );

  // Evidence-based one-time single-connection auto-selection (UX04-T03)
  useEffect(() => {
    const autoConn = evaluateSingleConnectionAutoSelect({
      isAuthenticated,
      isAccessBlocked,
      connections: effectiveConnections,
      hasActiveFailure: connectionsFailure !== null,
      alreadyAttemptedForGeneration: autoSelectedGenRef.current === generation,
      hasManualInteractionInGeneration: manualInteractionGenRef.current === generation,
    });
    if (autoConn !== null) {
      autoSelectedGenRef.current = generation;
      setSelectedConnection(autoConn);
      setExpandedConnection(autoConn);
      setCatalogOffset(0);
    }
  }, [isAuthenticated, isAccessBlocked, effectiveConnections, connectionsFailure, generation]);

  // Explicit user interactions
  const toggleConnection = useCallback(
    (connectionRef: string) => {
      manualInteractionGenRef.current = generation;
      if (expandedConnection === connectionRef) {
        setExpandedConnection(null);
        return;
      }
      if (selectedConnection === connectionRef) {
        setExpandedConnection(connectionRef);
        return;
      }
      cancelCatalogTier("catalog-catalogs");
      cancelCatalogTier("catalog-schemas");
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedConnection(connectionRef);
      setExpandedConnection(connectionRef);
      setCatalogOffset(0);
      setSelectedCatalog(null);
      setExpandedCatalog(null);
      setSchemaOffset(0);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setTableOffset(0);
      setSelectedTable(null);
      setColumnOffset(0);
    },
    [generation, expandedConnection, selectedConnection, cancelCatalogTier],
  );

  const toggleCatalog = useCallback(
    (catalogName: string) => {
      if (expandedCatalog === catalogName) {
        setExpandedCatalog(null);
        return;
      }
      if (selectedCatalog === catalogName) {
        setExpandedCatalog(catalogName);
        return;
      }
      cancelCatalogTier("catalog-schemas");
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedCatalog(catalogName);
      setExpandedCatalog(catalogName);
      setSchemaOffset(0);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setTableOffset(0);
      setSelectedTable(null);
      setColumnOffset(0);
    },
    [expandedCatalog, selectedCatalog, cancelCatalogTier],
  );

  const toggleSchema = useCallback(
    (schemaName: string) => {
      if (expandedSchema === schemaName) {
        setExpandedSchema(null);
        return;
      }
      if (selectedSchema === schemaName) {
        setExpandedSchema(schemaName);
        return;
      }
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedSchema(schemaName);
      setExpandedSchema(schemaName);
      setTableOffset(0);
      setSelectedTable(null);
      setColumnOffset(0);
    },
    [expandedSchema, selectedSchema, cancelCatalogTier],
  );

  const selectTable = useCallback(
    (table: CatalogMetadataItem) => {
      if (!selectedConnection || !selectedCatalog || !selectedSchema) return;
      if (
        selectedTable &&
        selectedTable.connectionRef === selectedConnection &&
        selectedTable.catalog === selectedCatalog &&
        selectedTable.schema === selectedSchema &&
        selectedTable.item.name === table.name
      ) {
        return;
      }
      cancelCatalogTier("catalog-columns");
      setSelectedTable({
        connectionRef: selectedConnection,
        catalog: selectedCatalog,
        schema: selectedSchema,
        item: table,
      });
      setColumnOffset(0);
    },
    [selectedConnection, selectedCatalog, selectedSchema, selectedTable, cancelCatalogTier],
  );

  // Duplicate-click-fenced parent-scoped Load More handlers (DISC-22)
  const loadMoreConnections = useCallback(() => {
    if (
      connectionsQuery.isFetching ||
      effectiveConnections.nextOffset === null ||
      connOffset === effectiveConnections.nextOffset
    ) {
      return;
    }
    setConnOffset(effectiveConnections.nextOffset);
  }, [connectionsQuery.isFetching, effectiveConnections.nextOffset, connOffset]);

  const loadMoreCatalogs = useCallback(() => {
    if (
      catalogsQuery.isFetching ||
      effectiveCatalogs.nextOffset === null ||
      catalogOffset === effectiveCatalogs.nextOffset
    ) {
      return;
    }
    setCatalogOffset(effectiveCatalogs.nextOffset);
  }, [catalogsQuery.isFetching, effectiveCatalogs.nextOffset, catalogOffset]);

  const loadMoreSchemas = useCallback(() => {
    if (
      schemasQuery.isFetching ||
      effectiveSchemas.nextOffset === null ||
      schemaOffset === effectiveSchemas.nextOffset
    ) {
      return;
    }
    setSchemaOffset(effectiveSchemas.nextOffset);
  }, [schemasQuery.isFetching, effectiveSchemas.nextOffset, schemaOffset]);

  const loadMoreTables = useCallback(() => {
    if (
      tablesQuery.isFetching ||
      effectiveTables.nextOffset === null ||
      tableOffset === effectiveTables.nextOffset
    ) {
      return;
    }
    setTableOffset(effectiveTables.nextOffset);
  }, [tablesQuery.isFetching, effectiveTables.nextOffset, tableOffset]);

  const loadMoreColumns = useCallback(() => {
    if (
      columnsQuery.isFetching ||
      effectiveColumns.nextOffset === null ||
      columnOffset === effectiveColumns.nextOffset
    ) {
      return;
    }
    setColumnOffset(effectiveColumns.nextOffset);
  }, [columnsQuery.isFetching, effectiveColumns.nextOffset, columnOffset]);

  // Deterministic Refresh: cancels active generation, resets local state cleanly, re-reads connections
  const refreshAll = useCallback(() => {
    clearCatalogProtectedCache(false);
    autoSelectedGenRef.current = null;
    manualInteractionGenRef.current = null;
    setForbiddenLockFailure(null);
    setSelectedConnection(null);
    setExpandedConnection(null);
    setSelectedCatalog(null);
    setExpandedCatalog(null);
    setSelectedSchema(null);
    setExpandedSchema(null);
    setSelectedTable(null);
    setConnOffset(0);
    setCatalogOffset(0);
    setSchemaOffset(0);
    setTableOffset(0);
    setColumnOffset(0);
    setGeneration((g) => g + 1);
  }, [clearCatalogProtectedCache]);

  const retryConnections = useCallback(() => {
    if (forbiddenLockFailure) {
      refreshAll();
      return;
    }
    if (effectiveConnections.paginationError || effectiveConnections.contradictoryMetadataError) {
      refreshAll();
      return;
    }
    void connectionsQuery.refetch();
  }, [forbiddenLockFailure, effectiveConnections, refreshAll, connectionsQuery]);

  const retryCatalogs = useCallback(() => {
    if (effectiveCatalogs.paginationError || effectiveCatalogs.contradictoryMetadataError) {
      setCatalogOffset(0);
      setCatalogsAcc(createEmptyTierState(catScopeKey));
    }
    void catalogsQuery.refetch();
  }, [effectiveCatalogs, catScopeKey, catalogsQuery]);

  const retrySchemas = useCallback(() => {
    if (effectiveSchemas.paginationError || effectiveSchemas.contradictoryMetadataError) {
      setSchemaOffset(0);
      setSchemasAcc(createEmptyTierState(schScopeKey));
    }
    void schemasQuery.refetch();
  }, [effectiveSchemas, schScopeKey, schemasQuery]);

  const retryTables = useCallback(() => {
    if (effectiveTables.paginationError || effectiveTables.contradictoryMetadataError) {
      setTableOffset(0);
      setTablesAcc(createEmptyTierState(tblScopeKey));
    }
    void tablesQuery.refetch();
  }, [effectiveTables, tblScopeKey, tablesQuery]);

  const retryColumns = useCallback(() => {
    if (effectiveColumns.paginationError || effectiveColumns.contradictoryMetadataError) {
      setColumnOffset(0);
      setColumnsAcc(createEmptyTierState(colScopeKey));
    }
    void columnsQuery.refetch();
  }, [effectiveColumns, colScopeKey, columnsQuery]);

  const activeSelectedTable = isAccessBlocked ? null : selectedTable;
  const validatedTableRef = useMemo(
    () =>
      buildValidatedQualifiedTableRef(
        activeSelectedTable,
        {
          connectionRef: selectedConnection,
          catalog: selectedCatalog,
          schema: selectedSchema,
        },
        !isAccessBlocked,
      ),
    [activeSelectedTable, selectedConnection, selectedCatalog, selectedSchema, isAccessBlocked],
  );

  const filteredHierarchy = useMemo(
    () =>
      filterLoadedCatalogHierarchy({
        query: filterQuery,
        connections: effectiveConnections.items,
        selectedConnection,
        catalogs: effectiveCatalogs.items,
        selectedCatalog,
        schemas: effectiveSchemas.items,
        selectedSchema,
        tables: effectiveTables.items,
        selectedTable: activeSelectedTable,
      }),
    [
      filterQuery,
      effectiveConnections.items,
      selectedConnection,
      effectiveCatalogs.items,
      selectedCatalog,
      effectiveSchemas.items,
      selectedSchema,
      effectiveTables.items,
      activeSelectedTable,
    ],
  );

  const hasAnyUnloadedContinuation =
    effectiveConnections.nextOffset !== null ||
    effectiveConnections.ceilingReached ||
    effectiveCatalogs.nextOffset !== null ||
    effectiveCatalogs.ceilingReached ||
    effectiveSchemas.nextOffset !== null ||
    effectiveSchemas.ceilingReached ||
    effectiveTables.nextOffset !== null ||
    effectiveTables.ceilingReached;

  const observedVersionDiscovery =
    (!isAccessBlocked &&
      (columnsQuery.data?.raw.version_discovery ??
        tablesQuery.data?.raw.version_discovery ??
        schemasQuery.data?.raw.version_discovery ??
        catalogsQuery.data?.raw.version_discovery)) ||
    "unavailable";

  const isAnyFetching =
    connectionsQuery.isFetching ||
    catalogsQuery.isFetching ||
    schemasQuery.isFetching ||
    tablesQuery.isFetching ||
    columnsQuery.isFetching;

  return {
    generation,
    limit,
    isAccessBlocked,
    isCapabilityRevoked,
    confirmedForbiddenFailure,
    hasApprovedSourcesAccess,
    observedVersionDiscovery,

    selectedConnection: isAccessBlocked ? null : selectedConnection,
    expandedConnection: isAccessBlocked ? null : expandedConnection,
    selectedCatalog: isAccessBlocked ? null : selectedCatalog,
    expandedCatalog: isAccessBlocked ? null : expandedCatalog,
    selectedSchema: isAccessBlocked ? null : selectedSchema,
    expandedSchema: isAccessBlocked ? null : expandedSchema,
    selectedTable: activeSelectedTable,
    validatedTableRef,

    connectionsState: effectiveConnections,
    catalogsState: effectiveCatalogs,
    schemasState: effectiveSchemas,
    tablesState: effectiveTables,
    columnsState: effectiveColumns,

    connectionsInitialLoading:
      !isAccessBlocked && connectionsQuery.isPending && effectiveConnections.pagesLoaded === 0,
    connectionsLoadingMore:
      !isAccessBlocked && connectionsQuery.isFetching && effectiveConnections.pagesLoaded > 0,
    connectionsFailure,

    catalogsInitialLoading:
      !isAccessBlocked &&
      selectedConnection !== null &&
      catalogsQuery.isPending &&
      effectiveCatalogs.pagesLoaded === 0,
    catalogsLoadingMore:
      !isAccessBlocked &&
      selectedConnection !== null &&
      catalogsQuery.isFetching &&
      effectiveCatalogs.pagesLoaded > 0,
    catalogsFailure,

    schemasInitialLoading:
      !isAccessBlocked &&
      selectedCatalog !== null &&
      schemasQuery.isPending &&
      effectiveSchemas.pagesLoaded === 0,
    schemasLoadingMore:
      !isAccessBlocked &&
      selectedCatalog !== null &&
      schemasQuery.isFetching &&
      effectiveSchemas.pagesLoaded > 0,
    schemasFailure,

    tablesInitialLoading:
      !isAccessBlocked &&
      selectedSchema !== null &&
      tablesQuery.isPending &&
      effectiveTables.pagesLoaded === 0,
    tablesLoadingMore:
      !isAccessBlocked &&
      selectedSchema !== null &&
      tablesQuery.isFetching &&
      effectiveTables.pagesLoaded > 0,
    tablesFailure,

    columnsInitialLoading:
      !isAccessBlocked &&
      activeSelectedTable !== null &&
      columnsQuery.isPending &&
      effectiveColumns.pagesLoaded === 0,
    columnsLoadingMore:
      !isAccessBlocked &&
      activeSelectedTable !== null &&
      columnsQuery.isFetching &&
      effectiveColumns.pagesLoaded > 0,
    columnsFailure,

    isAnyFetching,

    filterQuery,
    setFilterQuery,
    filteredHierarchy,
    hasAnyUnloadedContinuation,

    toggleConnection,
    toggleCatalog,
    toggleSchema,
    selectTable,
    loadMoreConnections,
    loadMoreCatalogs,
    loadMoreSchemas,
    loadMoreTables,
    loadMoreColumns,
    retryConnections,
    retryCatalogs,
    retrySchemas,
    retryTables,
    retryColumns,
    refreshAll,
  };
}
