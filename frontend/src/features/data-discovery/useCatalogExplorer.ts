/**
 * Cohesive active-path orchestration hook for UX-PR04 + PR #77 — Governed Data Discovery Experience.
 *
 * Integrates:
 * - F01: Admission-mode transition fencing (`advertised` <-> `unadvertised_probe` <-> `blocked`)
 *   requiring fresh Connections evidence before re-establishing descendant authority.
 * - F02: Per-tier recovery epochs (never refetching an abandoned old-offset observer) and monotonic
 *   `fetchToken` tracking distinguishing StrictMode duplicates from fresh authoritative rereads.
 * - F03: Fail-closed invalid/contradictory parent evidence gating (disabling obsolete selection,
 *   continuation, dependent queries, and copy authority).
 * - F06: `CATALOG_REMOTE_READ_RETRY_POLICY` with `timeoutMs: ctx.attemptTimeoutMs` (110s attempt /
 *   130s budget / 95s retry guard / max 2 attempts) on all four remote metadata tiers while keeping
 *   Connections on the short default ~8s read budget (and 1-attempt unadvertised verification).
 * - F07: Explicit per-tier remote cancellation (`cancelledTiers`), late-response fencing after
 *   cancel, Load More cancellation preserving valid prior rows, and explicit Retry.
 * - F08: Sequential top-level Refresh (`refreshSeqRef` + synchronous `refreshInFlightRef` mutex +
 *   `cancelRefetch: false` joining + parent membership revalidation + sequence invalidation on any
 *   superseding user/session/error event), cleanly separated from contract-invalid recovery.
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
import {
  CATALOG_REMOTE_READ_RETRY_POLICY,
  executeReadWithRetry,
} from "../../shared/retry/retryPolicy";
import {
  acceptFreshConnectionsPage,
  acceptFreshMetadataPage,
  appendConnectionsPage,
  appendMetadataPage,
  buildValidatedQualifiedTableRef,
  createEmptyTierState,
  DEFAULT_CATALOG_PAGE_LIMIT,
  evaluateSingleConnectionAutoSelect,
  filterLoadedCatalogHierarchy,
  isTierEvidenceInvalid,
  type AccumulatedTierState,
  type LocalHierarchyFilterResult,
  type SelectedCatalogTable,
  type ValidatedQualifiedTableRef,
} from "./catalogExplorerDomain";
import type { RemoteCatalogTier } from "./CatalogRemoteStates";

const APPROVED_SOURCES_ROUTE = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-sources")!;

type CatalogAdmissionMode = "advertised" | "unadvertised_probe" | "blocked";

const INITIAL_CANCELLED_TIERS: Record<RemoteCatalogTier, boolean> = {
  catalogs: false,
  schemas: false,
  tables: false,
  columns: false,
};

interface TierFetchPayload<T> {
  readonly raw: T;
  readonly requestId: string | null;
  readonly requestedOffset: number;
  readonly scopeKey: string;
  readonly fetchToken: number;
}

export interface UseCatalogExplorerParams {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly capabilityAdvertised: boolean;
  readonly browseActive: boolean;
}

export interface CatalogExplorerController {
  readonly generation: number;
  readonly limit: number;
  readonly isAccessBlocked: boolean;
  readonly isCapabilityRevoked: boolean;
  readonly confirmedForbiddenFailure: ApiFailure | null;
  readonly hasApprovedSourcesAccess: boolean;
  readonly observedVersionDiscovery: string;
  readonly suspendBrowse: () => void;
  readonly isRefreshing: boolean;

  // Active path & expansion
  readonly selectedConnection: string | null;
  readonly expandedConnection: string | null;
  readonly selectedCatalog: string | null;
  readonly expandedCatalog: string | null;
  readonly selectedSchema: string | null;
  readonly expandedSchema: string | null;
  readonly selectedTable: SelectedCatalogTable | null;
  readonly validatedTableRef: ValidatedQualifiedTableRef | null;

  // Scope keys for timer reset & identity
  readonly catalogsLoadingScopeKey: string;
  readonly schemasLoadingScopeKey: string;
  readonly tablesLoadingScopeKey: string;
  readonly columnsLoadingScopeKey: string;

  // Accumulated tier states
  readonly connectionsState: AccumulatedTierState<string>;
  readonly catalogsState: AccumulatedTierState<CatalogMetadataItem>;
  readonly schemasState: AccumulatedTierState<CatalogMetadataItem>;
  readonly tablesState: AccumulatedTierState<CatalogMetadataItem>;
  readonly columnsState: AccumulatedTierState<CatalogMetadataItem>;

  // Invalid-evidence fail-closed flags (F03)
  readonly connectionsInvalid: boolean;
  readonly catalogsInvalid: boolean;
  readonly schemasInvalid: boolean;
  readonly tablesInvalid: boolean;
  readonly columnsInvalid: boolean;

  // Explicit per-tier cancellation state (F07)
  readonly cancelledTiers: Readonly<Record<RemoteCatalogTier, boolean>>;

  // Loading & error states per tier
  readonly connectionsInitialLoading: boolean;
  readonly connectionsLoadingMore: boolean;
  readonly connectionsFailure: ApiFailure | null;

  readonly catalogsFetching: boolean;
  readonly catalogsInitialLoading: boolean;
  readonly catalogsLoadingMore: boolean;
  readonly catalogsFailure: ApiFailure | null;

  readonly schemasFetching: boolean;
  readonly schemasInitialLoading: boolean;
  readonly schemasLoadingMore: boolean;
  readonly schemasFailure: ApiFailure | null;

  readonly tablesFetching: boolean;
  readonly tablesInitialLoading: boolean;
  readonly tablesLoadingMore: boolean;
  readonly tablesFailure: ApiFailure | null;

  readonly columnsFetching: boolean;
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
  readonly cancelRemoteTier: (tier: RemoteCatalogTier) => void;
  readonly retryConnections: () => void;
  readonly retryCatalogs: () => void;
  readonly retrySchemas: () => void;
  readonly retryTables: () => void;
  readonly retryColumns: () => void;
  readonly recoverConnections: () => void;
  readonly recoverCatalogs: () => void;
  readonly recoverSchemas: () => void;
  readonly recoverTables: () => void;
  readonly recoverColumns: () => void;
  readonly refreshAll: () => Promise<void>;
}

function isInvalidApiFailure(failure: ApiFailure | null): boolean {
  if (!failure) return false;
  return (
    failure.causeKind === "invalid_response" ||
    failure.code === "INVALID_CATALOG_METADATA_RESPONSE" ||
    failure.code === "INVALID_RESPONSE"
  );
}

export function useCatalogExplorer(params: UseCatalogExplorerParams): CatalogExplorerController {
  const { runtime, session, capabilityAdvertised, browseActive } = params;
  const capabilities = useCapabilities();
  const queryClient = useQueryClient();
  const principal = session.principal;
  const isAuthenticated = session.status === "authenticated" && principal !== null;

  const limit = DEFAULT_CATALOG_PAGE_LIMIT;
  const [generation, setGeneration] = useState<number>(0);

  // Per-tier contract-invalid recovery epochs (F02: never refetch an abandoned old-offset observer)
  const [connTierGen, setConnTierGen] = useState<number>(0);
  const [catTierGen, setCatTierGen] = useState<number>(0);
  const [schTierGen, setSchTierGen] = useState<number>(0);
  const [tblTierGen, setTblTierGen] = useState<number>(0);
  const [colTierGen, setColTierGen] = useState<number>(0);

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

  // Persisted 403 denial banner (survives child query eviction)
  const [forbiddenLockFailure, setForbiddenLockFailure] = useState<ApiFailure | null>(null);

  // Explicit per-tier remote cancellation state (F07)
  const [cancelledTiers, setCancelledTiers] = useState<Record<RemoteCatalogTier, boolean>>(
    INITIAL_CANCELLED_TIERS,
  );
  const cancelledAtTokenRef = useRef<Record<RemoteCatalogTier, number>>({
    catalogs: 0,
    schemas: 0,
    tables: 0,
    columns: 0,
  });

  // Sequential Refresh state and synchronous deduplication mutex (F08)
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const refreshSeqRef = useRef<number>(0);
  const refreshInFlightRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const fetchTokenRef = useRef<number>(0);
  // One-shot handoff ref for fast nonzero-offset Refresh -> offset-0 observer mount (prevents
  // duplicate offset-0 refetches under QueryClient staleTime=0 / gcTime=0 without caching across actions)
  const refreshSeededRef = useRef<{
    connections: TierFetchPayload<CatalogConnectionsResponse> | null;
    catalogs: TierFetchPayload<CatalogMetadataPageResponse> | null;
    schemas: TierFetchPayload<CatalogMetadataPageResponse> | null;
    tables: TierFetchPayload<CatalogMetadataPageResponse> | null;
    columns: TierFetchPayload<CatalogMetadataPageResponse> | null;
  }>({
    connections: null,
    catalogs: null,
    schemas: null,
    tables: null,
    columns: null,
  });

  // One-time auto-selection and manual interaction guards per generation
  const autoSelectedGenRef = useRef<number | null>(null);
  const manualInteractionGenRef = useRef<number | null>(null);

  const clearRefreshSeeded = useCallback(() => {
    refreshSeededRef.current.connections = null;
    refreshSeededRef.current.catalogs = null;
    refreshSeededRef.current.schemas = null;
    refreshSeededRef.current.tables = null;
    refreshSeededRef.current.columns = null;
  }, []);

  const invalidateRefreshSequence = useCallback(() => {
    refreshSeqRef.current += 1;
    refreshInFlightRef.current = false;
    clearRefreshSeeded();
    setIsRefreshing(false);
  }, [clearRefreshSeeded]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshSeqRef.current += 1;
      refreshInFlightRef.current = false;
    };
  }, []);

  const clearCancelledTiers = useCallback((tiers: readonly RemoteCatalogTier[]) => {
    setCancelledTiers((prev) => {
      if (tiers.every((t) => !prev[t])) return prev;
      const next = { ...prev };
      for (const tier of tiers) {
        next[tier] = false;
      }
      return next;
    });
  }, []);

  // F01: Explicit Catalog admission mode separating advertised vs. unadvertised-probe vs. blocked
  const mgmtStatus = capabilities.management.status;
  const liveCatalogAdvertised =
    capabilityAdvertised && capabilities.hasCapability("management", "catalog");
  const hasCatalogGrant = Boolean(principal && hasCapabilityGrant("catalog", principal.permissions));
  const specialUnadvertisedCheckAllowed =
    !capabilityAdvertised && mgmtStatus === "available" && hasCatalogGrant;

  const admissionMode: CatalogAdmissionMode = !isAuthenticated
    ? "blocked"
    : liveCatalogAdvertised
      ? "advertised"
      : specialUnadvertisedCheckAllowed
        ? "unadvertised_probe"
        : mgmtStatus === "idle" || mgmtStatus === "loading"
          ? capabilityAdvertised
            ? "advertised"
            : "blocked"
          : "blocked";

  const admissionModeRef = useRef<CatalogAdmissionMode>(admissionMode);
  const prevAdmissionModeRef = useRef<CatalogAdmissionMode>(admissionMode);
  const isAdmissionTransitioning = prevAdmissionModeRef.current !== admissionMode;
  admissionModeRef.current = admissionMode;

  const isCapabilityRevoked =
    isAuthenticated &&
    mgmtStatus !== "idle" &&
    mgmtStatus !== "loading" &&
    admissionMode === "blocked";

  const queriesPermitted =
    isAuthenticated &&
    !isCapabilityRevoked &&
    !isAdmissionTransitioning &&
    forbiddenLockFailure === null &&
    (admissionMode === "advertised" || admissionMode === "unadvertised_probe");

  const hasApprovedSourcesAccess =
    evaluateRouteAccess(APPROVED_SOURCES_ROUTE, capabilities).decision === "allow";

  // Protected query scope prefix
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

  // Hierarchical scope keys including admission mode & per-tier recovery epochs
  const sessionScopeId = principal
    ? `${session.epoch}:${principal.tenant_id}:${principal.user_id}:${admissionMode}:g${generation}`
    : `anon:g${generation}`;
  const connScopeKey = `${sessionScopeId}:conns:t${connTierGen}`;
  const catScopeKey = `${connScopeKey}:conn=${selectedConnection ?? ""}:t${catTierGen}`;
  const schScopeKey = `${catScopeKey}:cat=${selectedCatalog ?? ""}:t${schTierGen}`;
  const tblScopeKey = `${schScopeKey}:sch=${selectedSchema ?? ""}:t${tblTierGen}`;
  const colScopeKey = `${tblScopeKey}:tbl=${selectedTable?.item.name ?? ""}:t${colTierGen}`;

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

  // Reset all local state cleanly when session epoch, tenant, principal, or auth status transitions
  const currentSessionKey = `${session.epoch}:${principal?.tenant_id ?? ""}:${principal?.user_id ?? ""}:${isAuthenticated ? "1" : "0"}`;
  const prevSessionKeyRef = useRef<string>(currentSessionKey);
  useEffect(() => {
    if (prevSessionKeyRef.current === currentSessionKey) {
      return;
    }
    prevSessionKeyRef.current = currentSessionKey;
    invalidateRefreshSequence();
    clearCatalogProtectedCache(false);
    autoSelectedGenRef.current = null;
    manualInteractionGenRef.current = null;
    setForbiddenLockFailure(null);
    setCancelledTiers(INITIAL_CANCELLED_TIERS);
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
  }, [currentSessionKey, invalidateRefreshSequence, clearCatalogProtectedCache]);

  // F01: Fence ANY admission-mode transition (including advertised -> unadvertised_probe!)
  // Clears all prior connections/descendants/caches and requires fresh Connections evidence.
  useEffect(() => {
    if (prevAdmissionModeRef.current === admissionMode) {
      return;
    }
    prevAdmissionModeRef.current = admissionMode;
    invalidateRefreshSequence();
    clearCatalogProtectedCache(false);
    autoSelectedGenRef.current = null;
    manualInteractionGenRef.current = null;
    setForbiddenLockFailure(null);
    setCancelledTiers(INITIAL_CANCELLED_TIERS);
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
  }, [admissionMode, invalidateRefreshSequence, clearCatalogProtectedCache]);

  // Synchronous F03 invalid-evidence checks on accumulated state (prevents dependent queries)
  const connectionsAccInvalid =
    connectionsAcc.scopeKey === connScopeKey && isTierEvidenceInvalid(connectionsAcc);
  const catalogsAccInvalid =
    catalogsAcc.scopeKey === catScopeKey && isTierEvidenceInvalid(catalogsAcc);
  const schemasAccInvalid =
    schemasAcc.scopeKey === schScopeKey && isTierEvidenceInvalid(schemasAcc);
  const tablesAccInvalid =
    tablesAcc.scopeKey === tblScopeKey && isTierEvidenceInvalid(tablesAcc);
  const columnsAccInvalid =
    columnsAcc.scopeKey === colScopeKey && isTierEvidenceInvalid(columnsAcc);

  // Query 1: Connections (local endpoint — preserves ~8s default budget & 1-attempt unadvertised check)
  const connectionsQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "catalog-connections",
            [admissionMode, limit, connOffset, generation, connTierGen],
          )
        : (["anonymous", "catalog-connections"] as const),
    [principal, session.epoch, admissionMode, limit, connOffset, generation, connTierGen],
  );

  const connectionsQuery = useQuery<TierFetchPayload<CatalogConnectionsResponse>>({
    queryKey: connectionsQueryKey,
    enabled: queriesPermitted,
    queryFn: async ({ signal }) => {
      const seeded = refreshSeededRef.current.connections;
      if (seeded && connOffset === 0 && seeded.scopeKey === connScopeKey) {
        refreshSeededRef.current.connections = null;
        return seeded;
      }
      const token = (fetchTokenRef.current += 1);
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogConnections(
            { limit, offset: connOffset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        {
          service: "management",
          signal,
          maxAttempts: admissionMode === "advertised" ? 3 : 1,
        },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: connOffset,
        scopeKey: connScopeKey,
        fetchToken: token,
      };
    },
  });

  // Query 2: Catalogs (remote — F06: CATALOG_REMOTE_READ_RETRY_POLICY + ctx.attemptTimeoutMs)
  const catalogsQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "catalog-catalogs",
            [admissionMode, selectedConnection, limit, catalogOffset, generation, connTierGen, catTierGen],
          )
        : (["anonymous", "catalog-catalogs"] as const),
    [
      principal,
      session.epoch,
      admissionMode,
      selectedConnection,
      limit,
      catalogOffset,
      generation,
      connTierGen,
      catTierGen,
    ],
  );

  const catalogsQuery = useQuery<TierFetchPayload<CatalogMetadataPageResponse>>({
    queryKey: catalogsQueryKey,
    staleTime: Infinity,
    enabled: browseActive && queriesPermitted && selectedConnection !== null && !connectionsAccInvalid,
    queryFn: async ({ signal }) => {
      const seeded = refreshSeededRef.current.catalogs;
      if (seeded && catalogOffset === 0 && seeded.scopeKey === catScopeKey) {
        refreshSeededRef.current.catalogs = null;
        return seeded;
      }
      const conn = selectedConnection!;
      const token = (fetchTokenRef.current += 1);
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogs(
            conn,
            { limit, offset: catalogOffset },
            { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
          ),
        { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: catalogOffset,
        scopeKey: catScopeKey,
        fetchToken: token,
      };
    },
  });

  // Query 3: Schemas (remote — F06)
  const schemasQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "catalog-schemas",
            [
              admissionMode,
              selectedConnection,
              selectedCatalog,
              limit,
              schemaOffset,
              generation,
              connTierGen,
              catTierGen,
              schTierGen,
            ],
          )
        : (["anonymous", "catalog-schemas"] as const),
    [
      principal,
      session.epoch,
      admissionMode,
      selectedConnection,
      selectedCatalog,
      limit,
      schemaOffset,
      generation,
      connTierGen,
      catTierGen,
      schTierGen,
    ],
  );

  const schemasQuery = useQuery<TierFetchPayload<CatalogMetadataPageResponse>>({
    queryKey: schemasQueryKey,
    staleTime: Infinity,
    enabled:
      browseActive && queriesPermitted &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      !connectionsAccInvalid &&
      !catalogsAccInvalid,
    queryFn: async ({ signal }) => {
      const seeded = refreshSeededRef.current.schemas;
      if (seeded && schemaOffset === 0 && seeded.scopeKey === schScopeKey) {
        refreshSeededRef.current.schemas = null;
        return seeded;
      }
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const token = (fetchTokenRef.current += 1);
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogSchemas(
            conn,
            { catalog: cat, limit, offset: schemaOffset },
            { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
          ),
        { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: schemaOffset,
        scopeKey: schScopeKey,
        fetchToken: token,
      };
    },
  });

  // Query 4: Tables (remote — F06)
  const tablesQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "catalog-tables",
            [
              admissionMode,
              selectedConnection,
              selectedCatalog,
              selectedSchema,
              limit,
              tableOffset,
              generation,
              connTierGen,
              catTierGen,
              schTierGen,
              tblTierGen,
            ],
          )
        : (["anonymous", "catalog-tables"] as const),
    [
      principal,
      session.epoch,
      admissionMode,
      selectedConnection,
      selectedCatalog,
      selectedSchema,
      limit,
      tableOffset,
      generation,
      connTierGen,
      catTierGen,
      schTierGen,
      tblTierGen,
    ],
  );

  const tablesQuery = useQuery<TierFetchPayload<CatalogMetadataPageResponse>>({
    queryKey: tablesQueryKey,
    staleTime: Infinity,
    enabled:
      browseActive && queriesPermitted &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      !connectionsAccInvalid &&
      !catalogsAccInvalid &&
      !schemasAccInvalid,
    queryFn: async ({ signal }) => {
      const seeded = refreshSeededRef.current.tables;
      if (seeded && tableOffset === 0 && seeded.scopeKey === tblScopeKey) {
        refreshSeededRef.current.tables = null;
        return seeded;
      }
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const sch = selectedSchema!;
      const token = (fetchTokenRef.current += 1);
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogTables(
            conn,
            { catalog: cat, schema: sch, limit, offset: tableOffset },
            { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
          ),
        { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: tableOffset,
        scopeKey: tblScopeKey,
        fetchToken: token,
      };
    },
  });

  // Query 5: Columns (remote — F06)
  const columnsQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "catalog-columns",
            [
              admissionMode,
              selectedConnection,
              selectedCatalog,
              selectedSchema,
              selectedTable?.item.name ?? null,
              limit,
              columnOffset,
              generation,
              connTierGen,
              catTierGen,
              schTierGen,
              tblTierGen,
              colTierGen,
            ],
          )
        : (["anonymous", "catalog-columns"] as const),
    [
      principal,
      session.epoch,
      admissionMode,
      selectedConnection,
      selectedCatalog,
      selectedSchema,
      selectedTable?.item.name,
      limit,
      columnOffset,
      generation,
      connTierGen,
      catTierGen,
      schTierGen,
      tblTierGen,
      colTierGen,
    ],
  );

  const columnsQuery = useQuery<TierFetchPayload<CatalogMetadataPageResponse>>({
    queryKey: columnsQueryKey,
    staleTime: Infinity,
    enabled:
      browseActive && queriesPermitted &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      selectedTable !== null &&
      selectedTable.connectionRef === selectedConnection &&
      selectedTable.catalog === selectedCatalog &&
      selectedTable.schema === selectedSchema &&
      !connectionsAccInvalid &&
      !catalogsAccInvalid &&
      !schemasAccInvalid &&
      !tablesAccInvalid,
    queryFn: async ({ signal }) => {
      const seeded = refreshSeededRef.current.columns;
      if (seeded && columnOffset === 0 && seeded.scopeKey === colScopeKey) {
        refreshSeededRef.current.columns = null;
        return seeded;
      }
      const conn = selectedConnection!;
      const cat = selectedCatalog!;
      const sch = selectedSchema!;
      const tbl = selectedTable!.item.name;
      const token = (fetchTokenRef.current += 1);
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listCatalogColumns(
            conn,
            { catalog: cat, schema: sch, table: tbl, limit, offset: columnOffset },
            { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
          ),
        { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
      );
      return {
        raw: res.data,
        requestId: res.requestId,
        requestedOffset: columnOffset,
        scopeKey: colScopeKey,
        fetchToken: token,
      };
    },
  });

  // Normalize query errors (memoized on error identity)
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

  // Full F03 invalid-evidence flags (combining pagination/contradiction errors AND invalid_response ApiFailures)
  const connectionsInvalid = connectionsAccInvalid || isInvalidApiFailure(connectionsFailure);
  const catalogsInvalid = catalogsAccInvalid || isInvalidApiFailure(catalogsFailure);
  const schemasInvalid = schemasAccInvalid || isInvalidApiFailure(schemasFailure);
  const tablesInvalid = tablesAccInvalid || isInvalidApiFailure(tablesFailure);
  const columnsInvalid = columnsAccInvalid || isInvalidApiFailure(columnsFailure);

  // F03: When any parent tier enters an invalid/contradictory state, cancel & clear descendants fail-closed
  useEffect(() => {
    if (connectionsInvalid) {
      invalidateRefreshSequence();
      cancelCatalogTier("catalog-catalogs");
      cancelCatalogTier("catalog-schemas");
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedConnection(null);
      setExpandedConnection(null);
      setSelectedCatalog(null);
      setExpandedCatalog(null);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setSelectedTable(null);
    }
  }, [connectionsInvalid, invalidateRefreshSequence, cancelCatalogTier]);

  useEffect(() => {
    if (catalogsInvalid) {
      invalidateRefreshSequence();
      cancelCatalogTier("catalog-schemas");
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedCatalog(null);
      setExpandedCatalog(null);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setSelectedTable(null);
    }
  }, [catalogsInvalid, invalidateRefreshSequence, cancelCatalogTier]);

  useEffect(() => {
    if (schemasInvalid) {
      invalidateRefreshSequence();
      cancelCatalogTier("catalog-tables");
      cancelCatalogTier("catalog-columns");
      setSelectedSchema(null);
      setExpandedSchema(null);
      setSelectedTable(null);
    }
  }, [schemasInvalid, invalidateRefreshSequence, cancelCatalogTier]);

  useEffect(() => {
    if (tablesInvalid) {
      invalidateRefreshSequence();
      cancelCatalogTier("catalog-columns");
      setSelectedTable(null);
    }
  }, [tablesInvalid, invalidateRefreshSequence, cancelCatalogTier]);

  // Synchronous render-boundary authorization-loss detection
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
  const isAccessBlocked =
    !isAuthenticated ||
    isCapabilityRevoked ||
    isAdmissionTransitioning ||
    confirmedForbiddenFailure !== null;

  // Scoped Catalog-wide cleanup on confirmed 403 without disturbing unrelated session queries
  useEffect(() => {
    if (liveForbiddenFailure && forbiddenLockFailure === null) {
      invalidateRefreshSequence();
      setForbiddenLockFailure(liveForbiddenFailure);
      setCancelledTiers(INITIAL_CANCELLED_TIERS);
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
    invalidateRefreshSequence,
    clearCatalogProtectedCache,
    connScopeKey,
    catScopeKey,
    schScopeKey,
    tblScopeKey,
    colScopeKey,
  ]);

  // Apply query responses strictly when scopeKey matches AND response was not superseded by cancel
  useEffect(() => {
    if (isAccessBlocked || !connectionsQuery.data || connectionsQuery.data.scopeKey !== connScopeKey) {
      return;
    }
    const { raw, requestedOffset, fetchToken } = connectionsQuery.data;
    setConnectionsAcc((prev) => {
      const base = prev.scopeKey === connScopeKey ? prev : createEmptyTierState<string>(connScopeKey);
      return appendConnectionsPage(base, raw, requestedOffset, fetchToken);
    });
  }, [isAccessBlocked, connectionsQuery.data, connScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !catalogsQuery.data || catalogsQuery.data.scopeKey !== catScopeKey) {
      return;
    }
    const { raw, requestedOffset, fetchToken } = catalogsQuery.data;
    if (fetchToken <= cancelledAtTokenRef.current.catalogs) return;
    setCatalogsAcc((prev) => {
      const base =
        prev.scopeKey === catScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(catScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "catalogs", fetchToken);
    });
  }, [isAccessBlocked, catalogsQuery.data, catScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !schemasQuery.data || schemasQuery.data.scopeKey !== schScopeKey) {
      return;
    }
    const { raw, requestedOffset, fetchToken } = schemasQuery.data;
    if (fetchToken <= cancelledAtTokenRef.current.schemas) return;
    setSchemasAcc((prev) => {
      const base =
        prev.scopeKey === schScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(schScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "schemas", fetchToken);
    });
  }, [isAccessBlocked, schemasQuery.data, schScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !tablesQuery.data || tablesQuery.data.scopeKey !== tblScopeKey) {
      return;
    }
    const { raw, requestedOffset, fetchToken } = tablesQuery.data;
    if (fetchToken <= cancelledAtTokenRef.current.tables) return;
    setTablesAcc((prev) => {
      const base =
        prev.scopeKey === tblScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(tblScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "tables", fetchToken);
    });
  }, [isAccessBlocked, tablesQuery.data, tblScopeKey]);

  useEffect(() => {
    if (isAccessBlocked || !columnsQuery.data || columnsQuery.data.scopeKey !== colScopeKey) {
      return;
    }
    const { raw, requestedOffset, fetchToken } = columnsQuery.data;
    if (fetchToken <= cancelledAtTokenRef.current.columns) return;
    setColumnsAcc((prev) => {
      const base =
        prev.scopeKey === colScopeKey ? prev : createEmptyTierState<CatalogMetadataItem>(colScopeKey);
      return appendMetadataPage(base, raw, requestedOffset, "columns", fetchToken);
    });
  }, [isAccessBlocked, columnsQuery.data, colScopeKey]);

  // Synchronous scope-fenced & F03 fail-closed projections
  const effectiveConnections = useMemo(
    () =>
      !isAccessBlocked && connectionsAcc.scopeKey === connScopeKey
        ? connectionsAcc
        : createEmptyTierState<string>(connScopeKey),
    [isAccessBlocked, connectionsAcc, connScopeKey],
  );
  const effectiveCatalogs = useMemo(
    () =>
      !isAccessBlocked &&
      !connectionsInvalid &&
      selectedConnection !== null &&
      catalogsAcc.scopeKey === catScopeKey
        ? catalogsAcc
        : createEmptyTierState<CatalogMetadataItem>(catScopeKey),
    [isAccessBlocked, connectionsInvalid, selectedConnection, catalogsAcc, catScopeKey],
  );
  const effectiveSchemas = useMemo(
    () =>
      !isAccessBlocked &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      schemasAcc.scopeKey === schScopeKey
        ? schemasAcc
        : createEmptyTierState<CatalogMetadataItem>(schScopeKey),
    [
      isAccessBlocked,
      connectionsInvalid,
      catalogsInvalid,
      selectedConnection,
      selectedCatalog,
      schemasAcc,
      schScopeKey,
    ],
  );
  const effectiveTables = useMemo(
    () =>
      !isAccessBlocked &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      !schemasInvalid &&
      selectedConnection !== null &&
      selectedCatalog !== null &&
      selectedSchema !== null &&
      tablesAcc.scopeKey === tblScopeKey
        ? tablesAcc
        : createEmptyTierState<CatalogMetadataItem>(tblScopeKey),
    [
      isAccessBlocked,
      connectionsInvalid,
      catalogsInvalid,
      schemasInvalid,
      selectedConnection,
      selectedCatalog,
      selectedSchema,
      tablesAcc,
      tblScopeKey,
    ],
  );
  const effectiveColumns = useMemo(
    () =>
      !isAccessBlocked &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      !schemasInvalid &&
      !tablesInvalid &&
      selectedTable !== null &&
      columnsAcc.scopeKey === colScopeKey
        ? columnsAcc
        : createEmptyTierState<CatalogMetadataItem>(colScopeKey),
    [
      isAccessBlocked,
      connectionsInvalid,
      catalogsInvalid,
      schemasInvalid,
      tablesInvalid,
      selectedTable,
      columnsAcc,
      colScopeKey,
    ],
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

  // Explicit per-tier remote cancellation (F07)
  const cancelRemoteTier = useCallback(
    (tier: RemoteCatalogTier) => {
      invalidateRefreshSequence();
      cancelledAtTokenRef.current[tier] = fetchTokenRef.current;
      cancelCatalogTier(`catalog-${tier}`);
      setCancelledTiers((prev) => ({ ...prev, [tier]: true }));
    },
    [invalidateRefreshSequence, cancelCatalogTier],
  );

  // Leave admission and validated parent evidence intact. A resumed observer can reuse a
  // completed page, while an interrupted first read still needs its own bounded request.
  const suspendBrowse = () => {
    const refreshing = refreshInFlightRef.current;
    invalidateRefreshSequence();
    if (refreshing) cancelCatalogTier("catalog-connections");
    for (const tier of ["catalogs", "schemas", "tables", "columns"] as const) {
      cancelCatalogTier(`catalog-${tier}`);
    }
    setSelectedTable(null);
    setColumnOffset(0);
  };

  // Explicit user hierarchy interactions (each invalidates any active Refresh sequence)
  const toggleConnection = useCallback(
    (connectionRef: string) => {
      if (connectionsInvalid) return;
      manualInteractionGenRef.current = generation;
      invalidateRefreshSequence();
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
      clearCancelledTiers(["catalogs", "schemas", "tables", "columns"]);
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
    [
      connectionsInvalid,
      generation,
      invalidateRefreshSequence,
      expandedConnection,
      selectedConnection,
      cancelCatalogTier,
      clearCancelledTiers,
    ],
  );

  const toggleCatalog = useCallback(
    (catalogName: string) => {
      if (connectionsInvalid || catalogsInvalid) return;
      invalidateRefreshSequence();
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
      clearCancelledTiers(["schemas", "tables", "columns"]);
      setSelectedCatalog(catalogName);
      setExpandedCatalog(catalogName);
      setSchemaOffset(0);
      setSelectedSchema(null);
      setExpandedSchema(null);
      setTableOffset(0);
      setSelectedTable(null);
      setColumnOffset(0);
    },
    [
      connectionsInvalid,
      catalogsInvalid,
      invalidateRefreshSequence,
      expandedCatalog,
      selectedCatalog,
      cancelCatalogTier,
      clearCancelledTiers,
    ],
  );

  const toggleSchema = useCallback(
    (schemaName: string) => {
      if (connectionsInvalid || catalogsInvalid || schemasInvalid) return;
      invalidateRefreshSequence();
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
      clearCancelledTiers(["tables", "columns"]);
      setSelectedSchema(schemaName);
      setExpandedSchema(schemaName);
      setTableOffset(0);
      setSelectedTable(null);
      setColumnOffset(0);
    },
    [
      connectionsInvalid,
      catalogsInvalid,
      schemasInvalid,
      invalidateRefreshSequence,
      expandedSchema,
      selectedSchema,
      cancelCatalogTier,
      clearCancelledTiers,
    ],
  );

  const selectTable = useCallback(
    (table: CatalogMetadataItem) => {
      if (
        connectionsInvalid ||
        catalogsInvalid ||
        schemasInvalid ||
        tablesInvalid ||
        !selectedConnection ||
        !selectedCatalog ||
        !selectedSchema
      ) {
        return;
      }
      if (
        selectedTable &&
        selectedTable.connectionRef === selectedConnection &&
        selectedTable.catalog === selectedCatalog &&
        selectedTable.schema === selectedSchema &&
        selectedTable.item.name === table.name
      ) {
        return;
      }
      invalidateRefreshSequence();
      cancelCatalogTier("catalog-columns");
      clearCancelledTiers(["columns"]);
      setSelectedTable({
        connectionRef: selectedConnection,
        catalog: selectedCatalog,
        schema: selectedSchema,
        item: table,
      });
      setColumnOffset(0);
    },
    [
      connectionsInvalid,
      catalogsInvalid,
      schemasInvalid,
      tablesInvalid,
      selectedConnection,
      selectedCatalog,
      selectedSchema,
      selectedTable,
      invalidateRefreshSequence,
      cancelCatalogTier,
      clearCancelledTiers,
    ],
  );

  // Duplicate-click-fenced parent-scoped Load More handlers (each invalidates active Refresh)
  const loadMoreConnections = useCallback(() => {
    if (
      connectionsInvalid ||
      connectionsQuery.isFetching ||
      effectiveConnections.nextOffset === null ||
      connOffset === effectiveConnections.nextOffset
    ) {
      return;
    }
    invalidateRefreshSequence();
    setConnOffset(effectiveConnections.nextOffset);
  }, [
    connectionsInvalid,
    connectionsQuery.isFetching,
    effectiveConnections.nextOffset,
    connOffset,
    invalidateRefreshSequence,
  ]);

  const loadMoreCatalogs = useCallback(() => {
    if (
      connectionsInvalid ||
      catalogsInvalid ||
      catalogsQuery.isFetching ||
      effectiveCatalogs.nextOffset === null ||
      catalogOffset === effectiveCatalogs.nextOffset
    ) {
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["catalogs"]);
    setCatalogOffset(effectiveCatalogs.nextOffset);
  }, [
    connectionsInvalid,
    catalogsInvalid,
    catalogsQuery.isFetching,
    effectiveCatalogs.nextOffset,
    catalogOffset,
    invalidateRefreshSequence,
    clearCancelledTiers,
  ]);

  const loadMoreSchemas = useCallback(() => {
    if (
      connectionsInvalid ||
      catalogsInvalid ||
      schemasInvalid ||
      schemasQuery.isFetching ||
      effectiveSchemas.nextOffset === null ||
      schemaOffset === effectiveSchemas.nextOffset
    ) {
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["schemas"]);
    setSchemaOffset(effectiveSchemas.nextOffset);
  }, [
    connectionsInvalid,
    catalogsInvalid,
    schemasInvalid,
    schemasQuery.isFetching,
    effectiveSchemas.nextOffset,
    schemaOffset,
    invalidateRefreshSequence,
    clearCancelledTiers,
  ]);

  const loadMoreTables = useCallback(() => {
    if (
      connectionsInvalid ||
      catalogsInvalid ||
      schemasInvalid ||
      tablesInvalid ||
      tablesQuery.isFetching ||
      effectiveTables.nextOffset === null ||
      tableOffset === effectiveTables.nextOffset
    ) {
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["tables"]);
    setTableOffset(effectiveTables.nextOffset);
  }, [
    connectionsInvalid,
    catalogsInvalid,
    schemasInvalid,
    tablesInvalid,
    tablesQuery.isFetching,
    effectiveTables.nextOffset,
    tableOffset,
    invalidateRefreshSequence,
    clearCancelledTiers,
  ]);

  const loadMoreColumns = useCallback(() => {
    if (
      connectionsInvalid ||
      catalogsInvalid ||
      schemasInvalid ||
      tablesInvalid ||
      columnsInvalid ||
      columnsQuery.isFetching ||
      effectiveColumns.nextOffset === null ||
      columnOffset === effectiveColumns.nextOffset
    ) {
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["columns"]);
    setColumnOffset(effectiveColumns.nextOffset);
  }, [
    connectionsInvalid,
    catalogsInvalid,
    schemasInvalid,
    tablesInvalid,
    columnsInvalid,
    columnsQuery.isFetching,
    effectiveColumns.nextOffset,
    columnOffset,
    invalidateRefreshSequence,
    clearCancelledTiers,
  ]);

  // F02 & F03: Contract-invalid recovery handlers (reset to offset=0 + bump tierGen;
  // NEVER call refetch() on an abandoned old-offset QueryObserver!)
  const recoverConnections = useCallback(() => {
    invalidateRefreshSequence();
    clearCatalogProtectedCache(false);
    autoSelectedGenRef.current = null;
    manualInteractionGenRef.current = null;
    setForbiddenLockFailure(null);
    setCancelledTiers(INITIAL_CANCELLED_TIERS);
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
    setConnTierGen((g) => g + 1);
  }, [invalidateRefreshSequence, clearCatalogProtectedCache]);

  const recoverCatalogs = useCallback(() => {
    invalidateRefreshSequence();
    cancelCatalogTier("catalog-catalogs");
    cancelCatalogTier("catalog-schemas");
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    clearCancelledTiers(["catalogs", "schemas", "tables", "columns"]);
    setSelectedCatalog(null);
    setExpandedCatalog(null);
    setSelectedSchema(null);
    setExpandedSchema(null);
    setSelectedTable(null);
    setCatalogOffset(0);
    setSchemaOffset(0);
    setTableOffset(0);
    setColumnOffset(0);
    setCatTierGen((g) => g + 1);
  }, [invalidateRefreshSequence, cancelCatalogTier, clearCancelledTiers]);

  const recoverSchemas = useCallback(() => {
    invalidateRefreshSequence();
    cancelCatalogTier("catalog-schemas");
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    clearCancelledTiers(["schemas", "tables", "columns"]);
    setSelectedSchema(null);
    setExpandedSchema(null);
    setSelectedTable(null);
    setSchemaOffset(0);
    setTableOffset(0);
    setColumnOffset(0);
    setSchTierGen((g) => g + 1);
  }, [invalidateRefreshSequence, cancelCatalogTier, clearCancelledTiers]);

  const recoverTables = useCallback(() => {
    invalidateRefreshSequence();
    cancelCatalogTier("catalog-tables");
    cancelCatalogTier("catalog-columns");
    clearCancelledTiers(["tables", "columns"]);
    setSelectedTable(null);
    setTableOffset(0);
    setColumnOffset(0);
    setTblTierGen((g) => g + 1);
  }, [invalidateRefreshSequence, cancelCatalogTier, clearCancelledTiers]);

  const recoverColumns = useCallback(() => {
    invalidateRefreshSequence();
    cancelCatalogTier("catalog-columns");
    clearCancelledTiers(["columns"]);
    setColumnOffset(0);
    setColTierGen((g) => g + 1);
  }, [invalidateRefreshSequence, cancelCatalogTier, clearCancelledTiers]);

  // Transient/Cancelled Retry handlers (target intended offset using cancelRefetch: false;
  // contract-invalid states delegate to recover* so abandoned observers are never refetched)
  const retryConnections = useCallback(() => {
    if (forbiddenLockFailure || connectionsInvalid) {
      recoverConnections();
      return;
    }
    invalidateRefreshSequence();
    void connectionsQuery.refetch({ cancelRefetch: false });
  }, [forbiddenLockFailure, connectionsInvalid, recoverConnections, invalidateRefreshSequence, connectionsQuery]);

  const retryCatalogs = useCallback(() => {
    if (catalogsInvalid) {
      recoverCatalogs();
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["catalogs"]);
    void catalogsQuery.refetch({ cancelRefetch: false });
  }, [catalogsInvalid, recoverCatalogs, invalidateRefreshSequence, clearCancelledTiers, catalogsQuery]);

  const retrySchemas = useCallback(() => {
    if (schemasInvalid) {
      recoverSchemas();
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["schemas"]);
    void schemasQuery.refetch({ cancelRefetch: false });
  }, [schemasInvalid, recoverSchemas, invalidateRefreshSequence, clearCancelledTiers, schemasQuery]);

  const retryTables = useCallback(() => {
    if (tablesInvalid) {
      recoverTables();
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["tables"]);
    void tablesQuery.refetch({ cancelRefetch: false });
  }, [tablesInvalid, recoverTables, invalidateRefreshSequence, clearCancelledTiers, tablesQuery]);

  const retryColumns = useCallback(() => {
    if (columnsInvalid) {
      recoverColumns();
      return;
    }
    invalidateRefreshSequence();
    clearCancelledTiers(["columns"]);
    void columnsQuery.refetch({ cancelRefetch: false });
  }, [columnsInvalid, recoverColumns, invalidateRefreshSequence, clearCancelledTiers, columnsQuery]);

  // F08: Sequential capacity-aware Refresh with synchronous mutex, cancelRefetch: false joining,
  // accumulated-page consistency (offset-0 fresh reread when >0), and parent membership revalidation.
  const refreshAll = useCallback(async () => {
    if (!browseActive || refreshInFlightRef.current || !isAuthenticated || !principal || isCapabilityRevoked) {
      return;
    }
    if (forbiddenLockFailure !== null || connectionsInvalid) {
      recoverConnections();
      return;
    }

    const seq = (refreshSeqRef.current += 1);
    const startingEpoch = session.epoch;
    const startingAdmission = admissionModeRef.current;
    const snapConn = selectedConnection;
    const snapCat = selectedCatalog;
    const snapSch = selectedSchema;
    const snapTbl = selectedTable;

    refreshInFlightRef.current = true;
    clearRefreshSeeded();
    setIsRefreshing(true);
    clearCancelledTiers(["catalogs", "schemas", "tables", "columns"]);

    const hasNoObserver = (queryKey: readonly unknown[]): boolean =>
      (queryClient.getQueryCache().find({ queryKey, exact: true })?.getObserversCount() ?? 0) === 0;

    const isStillCurrent = (): boolean => {
      if (!mountedRef.current || refreshSeqRef.current !== seq) return false;
      if (admissionModeRef.current !== startingAdmission) return false;
      const snap = runtime.sessionManager.getSnapshot();
      return snap.status === "authenticated" && snap.epoch === startingEpoch;
    };

    try {
      // 1. Connections (always refreshed first)
      let freshConnsPayload: TierFetchPayload<CatalogConnectionsResponse> | undefined;
      if (connOffset === 0) {
        const connRes = await connectionsQuery.refetch({ cancelRefetch: false });
        if (!isStillCurrent() || connRes.isError || !connRes.data) return;
        freshConnsPayload = connRes.data;
      } else {
        setConnOffset(0);
        const offset0Key = buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          startingEpoch,
          principal,
          "management",
          "catalog-connections",
          [startingAdmission, limit, 0, generation, connTierGen],
        );
        const res = await queryClient.fetchQuery({
          queryKey: offset0Key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const token = (fetchTokenRef.current += 1);
            const r = await executeReadWithRetry(
              (_attempt, ctx) =>
                runtime.managementClient.listCatalogConnections(
                  { limit, offset: 0 },
                  { signal: ctx.signal, timeoutMs: ctx.remainingMs },
                ),
              { service: "management", signal, maxAttempts: startingAdmission === "advertised" ? 3 : 1 },
            );
            return {
              raw: r.data,
              requestId: r.requestId,
              requestedOffset: 0,
              scopeKey: connScopeKey,
              fetchToken: token,
            };
          },
        });
        if (!isStillCurrent()) return;
        if (hasNoObserver(offset0Key)) {
          refreshSeededRef.current.connections = res;
        }
        freshConnsPayload = res;
      }

      // RF01: Unified domain acceptance before progressing to Catalogs
      const acceptedConns = acceptFreshConnectionsPage(
        connScopeKey,
        freshConnsPayload.raw,
        freshConnsPayload.fetchToken,
      );
      setConnectionsAcc((prev) =>
        prev.scopeKey === connScopeKey &&
        prev.lastAppliedFetchToken >= freshConnsPayload.fetchToken
          ? prev
          : acceptedConns,
      );
      if (isTierEvidenceInvalid(acceptedConns)) {
        setSelectedConnection(null);
        setExpandedConnection(null);
        setSelectedCatalog(null);
        setExpandedCatalog(null);
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setCatalogOffset(0);
        setSchemaOffset(0);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      if (!snapConn) return;
      if (!acceptedConns.items.includes(snapConn)) {
        // Selected connection no longer in fresh accepted evidence -> clear descendants and stop (F08/RF01)
        setSelectedConnection(null);
        setExpandedConnection(null);
        setSelectedCatalog(null);
        setExpandedCatalog(null);
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setCatalogOffset(0);
        setSchemaOffset(0);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      // 2. Catalogs (sequential after accepted Connections)
      let freshCatsPayload: TierFetchPayload<CatalogMetadataPageResponse> | undefined;
      if (catalogOffset === 0) {
        const catRes = await catalogsQuery.refetch({ cancelRefetch: false });
        if (!isStillCurrent() || catRes.isError || !catRes.data) return;
        freshCatsPayload = catRes.data;
      } else {
        setCatalogOffset(0);
        const offset0Key = buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          startingEpoch,
          principal,
          "management",
          "catalog-catalogs",
          [startingAdmission, snapConn, limit, 0, generation, connTierGen, catTierGen],
        );
        const res = await queryClient.fetchQuery({
          queryKey: offset0Key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const token = (fetchTokenRef.current += 1);
            const r = await executeReadWithRetry(
              (_attempt, ctx) =>
                runtime.managementClient.listCatalogs(
                  snapConn,
                  { limit, offset: 0 },
                  { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
                ),
              { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
            );
            return {
              raw: r.data,
              requestId: r.requestId,
              requestedOffset: 0,
              scopeKey: catScopeKey,
              fetchToken: token,
            };
          },
        });
        if (!isStillCurrent()) return;
        if (hasNoObserver(offset0Key)) {
          refreshSeededRef.current.catalogs = res;
        }
        freshCatsPayload = res;
      }
      if (freshCatsPayload.fetchToken <= cancelledAtTokenRef.current.catalogs) return;

      // RF01: Unified domain acceptance (pagination, version_discovery, identifiers, contradictory duplicates)
      const acceptedCats = acceptFreshMetadataPage(
        catScopeKey,
        freshCatsPayload.raw,
        "catalogs",
        freshCatsPayload.fetchToken,
      );
      setCatalogsAcc((prev) =>
        prev.scopeKey === catScopeKey &&
        prev.lastAppliedFetchToken >= freshCatsPayload.fetchToken
          ? prev
          : acceptedCats,
      );
      if (isTierEvidenceInvalid(acceptedCats)) {
        setSelectedCatalog(null);
        setExpandedCatalog(null);
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setSchemaOffset(0);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      if (!snapCat) return;
      if (!acceptedCats.items.some((i) => i.name === snapCat)) {
        setSelectedCatalog(null);
        setExpandedCatalog(null);
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setSchemaOffset(0);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      // 3. Schemas (sequential after accepted Catalogs)
      let freshSchPayload: TierFetchPayload<CatalogMetadataPageResponse> | undefined;
      if (schemaOffset === 0) {
        const schRes = await schemasQuery.refetch({ cancelRefetch: false });
        if (!isStillCurrent() || schRes.isError || !schRes.data) return;
        freshSchPayload = schRes.data;
      } else {
        setSchemaOffset(0);
        const offset0Key = buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          startingEpoch,
          principal,
          "management",
          "catalog-schemas",
          [startingAdmission, snapConn, snapCat, limit, 0, generation, connTierGen, catTierGen, schTierGen],
        );
        const res = await queryClient.fetchQuery({
          queryKey: offset0Key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const token = (fetchTokenRef.current += 1);
            const r = await executeReadWithRetry(
              (_attempt, ctx) =>
                runtime.managementClient.listCatalogSchemas(
                  snapConn,
                  { catalog: snapCat, limit, offset: 0 },
                  { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
                ),
              { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
            );
            return {
              raw: r.data,
              requestId: r.requestId,
              requestedOffset: 0,
              scopeKey: schScopeKey,
              fetchToken: token,
            };
          },
        });
        if (!isStillCurrent()) return;
        if (hasNoObserver(offset0Key)) {
          refreshSeededRef.current.schemas = res;
        }
        freshSchPayload = res;
      }
      if (freshSchPayload.fetchToken <= cancelledAtTokenRef.current.schemas) return;

      // RF01: Unified domain acceptance before progressing to Tables
      const acceptedSch = acceptFreshMetadataPage(
        schScopeKey,
        freshSchPayload.raw,
        "schemas",
        freshSchPayload.fetchToken,
      );
      setSchemasAcc((prev) =>
        prev.scopeKey === schScopeKey &&
        prev.lastAppliedFetchToken >= freshSchPayload.fetchToken
          ? prev
          : acceptedSch,
      );
      if (isTierEvidenceInvalid(acceptedSch)) {
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      if (!snapSch) return;
      if (!acceptedSch.items.some((i) => i.name === snapSch)) {
        setSelectedSchema(null);
        setExpandedSchema(null);
        setSelectedTable(null);
        setTableOffset(0);
        setColumnOffset(0);
        return;
      }

      // 4. Tables (sequential after accepted Schemas)
      let freshTblPayload: TierFetchPayload<CatalogMetadataPageResponse> | undefined;
      if (tableOffset === 0) {
        const tblRes = await tablesQuery.refetch({ cancelRefetch: false });
        if (!isStillCurrent() || tblRes.isError || !tblRes.data) return;
        freshTblPayload = tblRes.data;
      } else {
        setTableOffset(0);
        const offset0Key = buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          startingEpoch,
          principal,
          "management",
          "catalog-tables",
          [
            startingAdmission,
            snapConn,
            snapCat,
            snapSch,
            limit,
            0,
            generation,
            connTierGen,
            catTierGen,
            schTierGen,
            tblTierGen,
          ],
        );
        const res = await queryClient.fetchQuery({
          queryKey: offset0Key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const token = (fetchTokenRef.current += 1);
            const r = await executeReadWithRetry(
              (_attempt, ctx) =>
                runtime.managementClient.listCatalogTables(
                  snapConn,
                  { catalog: snapCat, schema: snapSch, limit, offset: 0 },
                  { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
                ),
              { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
            );
            return {
              raw: r.data,
              requestId: r.requestId,
              requestedOffset: 0,
              scopeKey: tblScopeKey,
              fetchToken: token,
            };
          },
        });
        if (!isStillCurrent()) return;
        if (hasNoObserver(offset0Key)) {
          refreshSeededRef.current.tables = res;
        }
        freshTblPayload = res;
      }
      if (freshTblPayload.fetchToken <= cancelledAtTokenRef.current.tables) return;

      // RF01: Unified domain acceptance before progressing to Columns (catches contradictory duplicate tables!)
      const acceptedTbl = acceptFreshMetadataPage(
        tblScopeKey,
        freshTblPayload.raw,
        "tables",
        freshTblPayload.fetchToken,
      );
      setTablesAcc((prev) =>
        prev.scopeKey === tblScopeKey &&
        prev.lastAppliedFetchToken >= freshTblPayload.fetchToken
          ? prev
          : acceptedTbl,
      );
      if (isTierEvidenceInvalid(acceptedTbl)) {
        setSelectedTable(null);
        setColumnOffset(0);
        return;
      }

      if (!snapTbl) return;
      const freshTblItem = acceptedTbl.items.find((i) => i.name === snapTbl.item.name);
      if (!freshTblItem) {
        setSelectedTable(null);
        setColumnOffset(0);
        return;
      }
      setSelectedTable({
        connectionRef: snapConn,
        catalog: snapCat,
        schema: snapSch,
        item: freshTblItem,
      });

      // 5. Columns (sequential after accepted Tables)
      let freshColsPayload: TierFetchPayload<CatalogMetadataPageResponse> | undefined;
      if (columnOffset === 0) {
        const colRes = await columnsQuery.refetch({ cancelRefetch: false });
        if (!isStillCurrent() || colRes.isError || !colRes.data) return;
        freshColsPayload = colRes.data;
      } else {
        setColumnOffset(0);
        const offset0Key = buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          startingEpoch,
          principal,
          "management",
          "catalog-columns",
          [
            startingAdmission,
            snapConn,
            snapCat,
            snapSch,
            snapTbl.item.name,
            limit,
            0,
            generation,
            connTierGen,
            catTierGen,
            schTierGen,
            tblTierGen,
            colTierGen,
          ],
        );
        const res = await queryClient.fetchQuery({
          queryKey: offset0Key,
          staleTime: 0,
          queryFn: async ({ signal }) => {
            const token = (fetchTokenRef.current += 1);
            const r = await executeReadWithRetry(
              (_attempt, ctx) =>
                runtime.managementClient.listCatalogColumns(
                  snapConn,
                  { catalog: snapCat, schema: snapSch, table: snapTbl.item.name, limit, offset: 0 },
                  { signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs },
                ),
              { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
            );
            return {
              raw: r.data,
              requestId: r.requestId,
              requestedOffset: 0,
              scopeKey: colScopeKey,
              fetchToken: token,
            };
          },
        });
        if (!isStillCurrent()) return;
        if (hasNoObserver(offset0Key)) {
          refreshSeededRef.current.columns = res;
        }
        freshColsPayload = res;
      }
      if (freshColsPayload.fetchToken <= cancelledAtTokenRef.current.columns) return;

      const acceptedCols = acceptFreshMetadataPage(
        colScopeKey,
        freshColsPayload.raw,
        "columns",
        freshColsPayload.fetchToken,
      );
      setColumnsAcc((prev) =>
        prev.scopeKey === colScopeKey &&
        prev.lastAppliedFetchToken >= freshColsPayload.fetchToken
          ? prev
          : acceptedCols,
      );
    } catch {
      // Cancelled or failed queries during sequential Refresh are surfaced via query observer
      // states (`cancelledTiers`, `error`) without leaking unhandled promise rejections.
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) {
        refreshInFlightRef.current = false;
        setIsRefreshing(false);
      }
    }
  }, [
    browseActive,
    isAuthenticated,
    principal,
    isCapabilityRevoked,
    forbiddenLockFailure,
    connectionsInvalid,
    recoverConnections,
    session.epoch,
    selectedConnection,
    selectedCatalog,
    selectedSchema,
    selectedTable,
    clearRefreshSeeded,
    clearCancelledTiers,
    runtime,
    connOffset,
    connectionsQuery,
    queryClient,
    limit,
    generation,
    connTierGen,
    connScopeKey,
    catalogOffset,
    catalogsQuery,
    catTierGen,
    catScopeKey,
    schemaOffset,
    schemasQuery,
    schTierGen,
    schScopeKey,
    tableOffset,
    tablesQuery,
    tblTierGen,
    tblScopeKey,
    columnOffset,
    columnsQuery,
    colTierGen,
    colScopeKey,
  ]);

  const anyAncestorInvalid =
    connectionsInvalid || catalogsInvalid || schemasInvalid || tablesInvalid;
  const activeSelectedTable = isAccessBlocked || anyAncestorInvalid ? null : selectedTable;
  const validatedTableRef = useMemo(
    () =>
      buildValidatedQualifiedTableRef(
        activeSelectedTable,
        {
          connectionRef: selectedConnection,
          catalog: selectedCatalog,
          schema: selectedSchema,
        },
        !isAccessBlocked && !anyAncestorInvalid,
      ),
    [
      activeSelectedTable,
      selectedConnection,
      selectedCatalog,
      selectedSchema,
      isAccessBlocked,
      anyAncestorInvalid,
    ],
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
    suspendBrowse,
    isRefreshing,

    selectedConnection: isAccessBlocked || connectionsInvalid ? null : selectedConnection,
    expandedConnection: isAccessBlocked || connectionsInvalid ? null : expandedConnection,
    selectedCatalog: isAccessBlocked || connectionsInvalid || catalogsInvalid ? null : selectedCatalog,
    expandedCatalog: isAccessBlocked || connectionsInvalid || catalogsInvalid ? null : expandedCatalog,
    selectedSchema:
      isAccessBlocked || connectionsInvalid || catalogsInvalid || schemasInvalid
        ? null
        : selectedSchema,
    expandedSchema:
      isAccessBlocked || connectionsInvalid || catalogsInvalid || schemasInvalid
        ? null
        : expandedSchema,
    selectedTable: activeSelectedTable,
    validatedTableRef,

    catalogsLoadingScopeKey: `${catScopeKey}:off=${catalogOffset}`,
    schemasLoadingScopeKey: `${schScopeKey}:off=${schemaOffset}`,
    tablesLoadingScopeKey: `${tblScopeKey}:off=${tableOffset}`,
    columnsLoadingScopeKey: `${colScopeKey}:off=${columnOffset}`,

    connectionsState: effectiveConnections,
    catalogsState: effectiveCatalogs,
    schemasState: effectiveSchemas,
    tablesState: effectiveTables,
    columnsState: effectiveColumns,

    connectionsInvalid,
    catalogsInvalid,
    schemasInvalid,
    tablesInvalid,
    columnsInvalid,

    cancelledTiers,

    connectionsInitialLoading:
      !isAccessBlocked && connectionsQuery.isPending && effectiveConnections.pagesLoaded === 0,
    connectionsLoadingMore:
      !isAccessBlocked && connectionsQuery.isFetching && effectiveConnections.pagesLoaded > 0,
    connectionsFailure,

    catalogsFetching: !isAccessBlocked && selectedConnection !== null && catalogsQuery.isFetching,
    catalogsInitialLoading:
      !isAccessBlocked &&
      selectedConnection !== null &&
      !connectionsInvalid &&
      (catalogsQuery.isPending || catalogsQuery.isFetching) &&
      effectiveCatalogs.pagesLoaded === 0,
    catalogsLoadingMore:
      !isAccessBlocked &&
      selectedConnection !== null &&
      !connectionsInvalid &&
      catalogsQuery.isFetching &&
      effectiveCatalogs.pagesLoaded > 0,
    catalogsFailure,

    schemasFetching: !isAccessBlocked && selectedCatalog !== null && schemasQuery.isFetching,
    schemasInitialLoading:
      !isAccessBlocked &&
      selectedCatalog !== null &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      (schemasQuery.isPending || schemasQuery.isFetching) &&
      effectiveSchemas.pagesLoaded === 0,
    schemasLoadingMore:
      !isAccessBlocked &&
      selectedCatalog !== null &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      schemasQuery.isFetching &&
      effectiveSchemas.pagesLoaded > 0,
    schemasFailure,

    tablesFetching: !isAccessBlocked && selectedSchema !== null && tablesQuery.isFetching,
    tablesInitialLoading:
      !isAccessBlocked &&
      selectedSchema !== null &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      !schemasInvalid &&
      (tablesQuery.isPending || tablesQuery.isFetching) &&
      effectiveTables.pagesLoaded === 0,
    tablesLoadingMore:
      !isAccessBlocked &&
      selectedSchema !== null &&
      !connectionsInvalid &&
      !catalogsInvalid &&
      !schemasInvalid &&
      tablesQuery.isFetching &&
      effectiveTables.pagesLoaded > 0,
    tablesFailure,

    columnsFetching: !isAccessBlocked && activeSelectedTable !== null && columnsQuery.isFetching,
    columnsInitialLoading:
      !isAccessBlocked &&
      activeSelectedTable !== null &&
      !anyAncestorInvalid &&
      (columnsQuery.isPending || columnsQuery.isFetching) &&
      effectiveColumns.pagesLoaded === 0,
    columnsLoadingMore:
      !isAccessBlocked &&
      activeSelectedTable !== null &&
      !anyAncestorInvalid &&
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
    cancelRemoteTier,
    retryConnections,
    retryCatalogs,
    retrySchemas,
    retryTables,
    retryColumns,
    recoverConnections,
    recoverCatalogs,
    recoverSchemas,
    recoverTables,
    recoverColumns,
    refreshAll,
  };
}
