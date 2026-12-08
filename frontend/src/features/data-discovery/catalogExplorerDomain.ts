/**
 * Pure domain helpers for UX-PR04 + PR #77 — Governed Data Discovery Experience (`/studio/catalog`).
 *
 * Encapsulates:
 * - Authoritative identifier validation reusing `assertValidResourceIdentifier()` and
 *   `assertValidCatalogIdentifier()` (no second URL or schema validator).
 * - Filtered-offset page interpretation reusing `interpretFilteredOffsetPage()` with
 *   parent-scoped accumulation, fresh-reread replacement (`fetchToken`), duplicate handling,
 *   contradictory-metadata fail-closed checks, and documented frontend safety cap.
 * - Evidence-based single-connection auto-selection predicate (complete offset-0 evidence only).
 * - Structured `ApiFailure` classification aligned with PR #77 timeout/capacity/cancellation
 *   contracts and UX-PR04 optional-profile vs. ambiguous dependency distinctions.
 * - Pure local loaded-item filtering preserving ancestor hierarchy context.
 */

import type {
  CatalogConnectionsResponse,
  CatalogMetadataItem,
  CatalogMetadataPageResponse,
} from "../../api/management/client";
import {
  assertValidCatalogIdentifier,
  assertValidResourceIdentifier,
} from "../../api/transport/urlResolver";
import type { ApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretFilteredOffsetPage,
  PaginationContractError,
  type InterpretedPage,
} from "../../shared/pagination/pagination";

export const DEFAULT_CATALOG_PAGE_LIMIT = 50;
/**
 * Local memory safety bound per parent scope (50 pages = up to 2,500 items at default limit 50).
 * Always presented distinctly from authoritative backend completion (`has_more === false`).
 */
export const MAX_ACCUMULATED_PAGES_PER_SCOPE = 50;

export type CatalogTier = "connections" | "catalogs" | "schemas" | "tables" | "columns";

export type CatalogErrorKind =
  | "forbidden"
  | "aborted"
  | "optional_profile_unavailable"
  | "not_found"
  | "dependency_unavailable"
  | "catalog_unavailable"
  | "catalog_timeout"
  | "capacity_exceeded"
  | "invalid_response"
  | "unavailable"
  | "error";

export interface ClassifiedCatalogError {
  readonly kind: CatalogErrorKind;
  readonly title: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface ValidatedQualifiedTableRef {
  readonly connectionRef: string;
  readonly catalog: string;
  readonly schema: string;
  readonly table: string;
  /** Qualified SQL table identifier (`catalog.schema.table`). Never includes `connectionRef`. */
  readonly qualifiedName: string;
}

export interface SelectedCatalogTable {
  readonly connectionRef: string;
  readonly catalog: string;
  readonly schema: string;
  readonly item: CatalogMetadataItem;
}

export interface AccumulatedTierState<T> {
  readonly scopeKey: string;
  readonly items: readonly T[];
  readonly invalidEntryCount: number;
  readonly duplicateCount: number;
  readonly appliedOffsets: readonly number[];
  readonly lastAppliedFetchToken: number;
  readonly loadedFromOffsetZero: boolean;
  readonly nextOffset: number | null;
  readonly ceilingReached: boolean;
  readonly hitLocalPageCap: boolean;
  readonly lastPageEmptyWithContinuation: boolean;
  readonly pagesLoaded: number;
  readonly paginationError: string | null;
  readonly contradictoryMetadataError: string | null;
}

export function createEmptyTierState<T>(scopeKey: string): AccumulatedTierState<T> {
  return {
    scopeKey,
    items: [],
    invalidEntryCount: 0,
    duplicateCount: 0,
    appliedOffsets: [],
    lastAppliedFetchToken: 0,
    loadedFromOffsetZero: false,
    nextOffset: null,
    ceilingReached: false,
    hitLocalPageCap: false,
    lastPageEmptyWithContinuation: false,
    pagesLoaded: 0,
    paginationError: null,
    contradictoryMetadataError: null,
  };
}

export function isTierEvidenceInvalid<T>(state: AccumulatedTierState<T>): boolean {
  return state.paginationError !== null || state.contradictoryMetadataError !== null;
}

export function isValidConnectionRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertValidResourceIdentifier(value, "Connection reference");
    return true;
  } catch {
    return false;
  }
}

export function isValidCatalogIdentifierName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertValidCatalogIdentifier(value, "Catalog identifier");
    return true;
  } catch {
    return false;
  }
}

export function isValidColumnIdentifierName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

/**
 * Validate complete hierarchical identity before constructing a copyable qualified table reference.
 * Connection reference is validated and exposed separately; `qualifiedName` strictly contains
 * `<catalog>.<schema>.<table>` only.
 */
export function buildValidatedQualifiedTableRef(
  selected: SelectedCatalogTable | null,
  activePath: {
    readonly connectionRef: string | null;
    readonly catalog: string | null;
    readonly schema: string | null;
  },
  authorized: boolean,
): ValidatedQualifiedTableRef | null {
  if (!authorized || !selected) {
    return null;
  }
  if (
    selected.connectionRef !== activePath.connectionRef ||
    selected.catalog !== activePath.catalog ||
    selected.schema !== activePath.schema
  ) {
    return null;
  }
  try {
    const connectionRef = assertValidResourceIdentifier(
      selected.connectionRef,
      "Connection reference",
    );
    const catalog = assertValidCatalogIdentifier(selected.catalog, "Catalog name");
    const schema = assertValidCatalogIdentifier(selected.schema, "Schema name");
    const table = assertValidCatalogIdentifier(selected.item.name, "Table name");
    return {
      connectionRef,
      catalog,
      schema,
      table,
      qualifiedName: `${catalog}.${schema}.${table}`,
    };
  } catch {
    return null;
  }
}

export type InterpretedCatalogPageResult<T> =
  | { readonly ok: true; readonly page: InterpretedPage<T> }
  | { readonly ok: false; readonly message: string };

export function interpretCatalogPageContract<T>(
  raw: {
    readonly items: readonly T[];
    readonly limit: number;
    readonly next_offset: number | null;
    readonly has_more: boolean;
  } | null | undefined,
  requestedOffset: number,
): InterpretedCatalogPageResult<T> {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.items)) {
    return {
      ok: false,
      message: "Catalog pagination response was malformed or missing its items array.",
    };
  }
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

function isSameCatalogMetadataItem(a: CatalogMetadataItem, b: CatalogMetadataItem): boolean {
  return (
    a.name === b.name &&
    (a.table_type ?? null) === (b.table_type ?? null) &&
    (a.data_format ?? null) === (b.data_format ?? null) &&
    (a.native_type ?? null) === (b.native_type ?? null) &&
    (a.nullable ?? null) === (b.nullable ?? null) &&
    (a.ingestion_type ?? null) === (b.ingestion_type ?? null) &&
    (a.supported ?? null) === (b.supported ?? null)
  );
}

/**
 * Append or freshly replace a validated connections page in the scoped accumulator (F02/F08).
 *
 * - Same `fetchToken`: idempotent no-op (prevents duplicate React StrictMode effect delivery).
 * - New `fetchToken` at `requestedOffset === 0`: replaces accumulated state with fresh evidence
 *   (so Sequential Refresh rereads never silently retain obsolete connections).
 * - New `fetchToken` at `requestedOffset > 0`: appends contiguously from `current.nextOffset`.
 * - Invalid pagination fails closed and clears continuation.
 */
export function appendConnectionsPage(
  current: AccumulatedTierState<string>,
  raw: CatalogConnectionsResponse,
  requestedOffset: number,
  fetchToken = current.lastAppliedFetchToken + 1,
): AccumulatedTierState<string> {
  if (fetchToken <= current.lastAppliedFetchToken) {
    return current;
  }

  const isFreshOffsetZeroReread = requestedOffset === 0 && current.pagesLoaded > 0;
  const base = isFreshOffsetZeroReread ? createEmptyTierState<string>(current.scopeKey) : current;

  if (!isFreshOffsetZeroReread && base.appliedOffsets.includes(requestedOffset)) {
    return current;
  }
  const expectedOffset = base.pagesLoaded === 0 ? 0 : base.nextOffset;
  if (expectedOffset === null || requestedOffset !== expectedOffset) {
    return current;
  }

  const interpreted = interpretCatalogPageContract(raw, requestedOffset);
  if (!interpreted.ok) {
    return {
      ...base,
      lastAppliedFetchToken: fetchToken,
      nextOffset: null,
      paginationError: interpreted.message,
    };
  }

  const nextItems = [...base.items];
  const seen = new Set(base.items);
  let invalidEntryCount = base.invalidEntryCount;
  let duplicateCount = base.duplicateCount;

  for (const candidate of interpreted.page.items) {
    if (!isValidConnectionRef(candidate)) {
      invalidEntryCount += 1;
      continue;
    }
    if (seen.has(candidate)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(candidate);
    nextItems.push(candidate);
  }

  const nextPagesLoaded = base.pagesLoaded + 1;
  const rawNextOffset =
    interpreted.page.continuation.kind === "offset"
      ? interpreted.page.continuation.nextOffset
      : null;
  const ceilingReached =
    interpreted.page.continuation.kind === "none" &&
    interpreted.page.continuation.ceilingReached === true;
  const hitLocalPageCap = rawNextOffset !== null && nextPagesLoaded >= MAX_ACCUMULATED_PAGES_PER_SCOPE;

  return {
    scopeKey: base.scopeKey,
    items: nextItems,
    invalidEntryCount,
    duplicateCount,
    appliedOffsets: [...base.appliedOffsets, requestedOffset],
    lastAppliedFetchToken: fetchToken,
    loadedFromOffsetZero: base.loadedFromOffsetZero || requestedOffset === 0,
    nextOffset: hitLocalPageCap ? null : rawNextOffset,
    ceilingReached,
    hitLocalPageCap,
    lastPageEmptyWithContinuation:
      interpreted.page.items.length === 0 && rawNextOffset !== null && !hitLocalPageCap,
    pagesLoaded: nextPagesLoaded,
    paginationError: null,
    contradictoryMetadataError: null,
  };
}

/**
 * Append or freshly replace a validated metadata page (catalogs, schemas, tables, or columns)
 * in its parent-scoped accumulator (F02/F03/F08).
 *
 * Deduplicates identical shifted items and fails closed on contradictory metadata or invalid
 * pagination (clearing continuation so dependent reads and copy authority fail closed).
 */
export function appendMetadataPage(
  current: AccumulatedTierState<CatalogMetadataItem>,
  raw: CatalogMetadataPageResponse,
  requestedOffset: number,
  tier: Exclude<CatalogTier, "connections">,
  fetchToken = current.lastAppliedFetchToken + 1,
): AccumulatedTierState<CatalogMetadataItem> {
  if (fetchToken <= current.lastAppliedFetchToken) {
    return current;
  }

  const isFreshOffsetZeroReread = requestedOffset === 0 && current.pagesLoaded > 0;
  const base = isFreshOffsetZeroReread
    ? createEmptyTierState<CatalogMetadataItem>(current.scopeKey)
    : current;

  if (!isFreshOffsetZeroReread && base.appliedOffsets.includes(requestedOffset)) {
    return current;
  }
  const expectedOffset = base.pagesLoaded === 0 ? 0 : base.nextOffset;
  if (expectedOffset === null || requestedOffset !== expectedOffset) {
    return current;
  }

  if (!raw || typeof raw !== "object" || raw.version_discovery !== "unavailable") {
    return {
      ...base,
      lastAppliedFetchToken: fetchToken,
      nextOffset: null,
      paginationError: "Catalog metadata response did not report version_discovery='unavailable'.",
    };
  }

  const interpreted = interpretCatalogPageContract(raw, requestedOffset);
  if (!interpreted.ok) {
    return {
      ...base,
      lastAppliedFetchToken: fetchToken,
      nextOffset: null,
      paginationError: interpreted.message,
    };
  }

  const nextItems = [...base.items];
  const byName = new Map<string, CatalogMetadataItem>();
  for (const existing of base.items) {
    byName.set(existing.name, existing);
  }
  let invalidEntryCount = base.invalidEntryCount;
  let duplicateCount = base.duplicateCount;

  const isValidName =
    tier === "columns" ? isValidColumnIdentifierName : isValidCatalogIdentifierName;

  for (const item of interpreted.page.items) {
    if (!item || typeof item !== "object" || !isValidName(item.name)) {
      invalidEntryCount += 1;
      continue;
    }
    const existing = byName.get(item.name);
    if (existing) {
      if (!isSameCatalogMetadataItem(existing, item)) {
        return {
          ...base,
          lastAppliedFetchToken: fetchToken,
          nextOffset: null,
          contradictoryMetadataError: `Contradictory metadata returned for duplicate identifier '${item.name}'; page append blocked fail-closed.`,
        };
      }
      duplicateCount += 1;
      continue;
    }
    byName.set(item.name, item);
    nextItems.push(item);
  }

  const nextPagesLoaded = base.pagesLoaded + 1;
  const rawNextOffset =
    interpreted.page.continuation.kind === "offset"
      ? interpreted.page.continuation.nextOffset
      : null;
  const ceilingReached =
    interpreted.page.continuation.kind === "none" &&
    interpreted.page.continuation.ceilingReached === true;
  const hitLocalPageCap = rawNextOffset !== null && nextPagesLoaded >= MAX_ACCUMULATED_PAGES_PER_SCOPE;

  return {
    scopeKey: base.scopeKey,
    items: nextItems,
    invalidEntryCount,
    duplicateCount,
    appliedOffsets: [...base.appliedOffsets, requestedOffset],
    lastAppliedFetchToken: fetchToken,
    loadedFromOffsetZero: base.loadedFromOffsetZero || requestedOffset === 0,
    nextOffset: hitLocalPageCap ? null : rawNextOffset,
    ceilingReached,
    hitLocalPageCap,
    lastPageEmptyWithContinuation:
      interpreted.page.items.length === 0 && rawNextOffset !== null && !hitLocalPageCap,
    pagesLoaded: nextPagesLoaded,
    paginationError: null,
    contradictoryMetadataError: null,
  };
}

/**
 * Evaluate a fresh offset-0 connections page using the exact same pure domain acceptance
 * rules as the normal accumulator (RF01: single acceptance truth for Refresh and normal loads).
 */
export function acceptFreshConnectionsPage(
  scopeKey: string,
  raw: CatalogConnectionsResponse,
  fetchToken: number,
): AccumulatedTierState<string> {
  return appendConnectionsPage(createEmptyTierState<string>(scopeKey), raw, 0, fetchToken);
}

/**
 * Evaluate a fresh offset-0 metadata page using the exact same pure domain acceptance rules
 * as the normal accumulator (RF01: validates version_discovery, pagination contract, identifiers,
 * duplicate identity, and contradictory duplicate metadata before Refresh progresses).
 */
export function acceptFreshMetadataPage(
  scopeKey: string,
  raw: CatalogMetadataPageResponse,
  tier: Exclude<CatalogTier, "connections">,
  fetchToken: number,
): AccumulatedTierState<CatalogMetadataItem> {
  return appendMetadataPage(
    createEmptyTierState<CatalogMetadataItem>(scopeKey),
    raw,
    0,
    tier,
    fetchToken,
  );
}

/**
 * Evidence-based single-connection auto-selection predicate (UX04-T03).
 */
export function evaluateSingleConnectionAutoSelect(params: {
  readonly isAuthenticated: boolean;
  readonly isAccessBlocked: boolean;
  readonly connections: AccumulatedTierState<string>;
  readonly hasActiveFailure: boolean;
  readonly alreadyAttemptedForGeneration: boolean;
  readonly hasManualInteractionInGeneration: boolean;
}): string | null {
  const {
    isAuthenticated,
    isAccessBlocked,
    connections,
    hasActiveFailure,
    alreadyAttemptedForGeneration,
    hasManualInteractionInGeneration,
  } = params;

  if (!isAuthenticated || isAccessBlocked) return null;
  if (alreadyAttemptedForGeneration || hasManualInteractionInGeneration) return null;
  if (hasActiveFailure) return null;
  if (connections.pagesLoaded === 0 || !connections.loadedFromOffsetZero) return null;
  if (isTierEvidenceInvalid(connections)) return null;
  if (connections.invalidEntryCount > 0 || connections.duplicateCount > 0) return null;
  if (connections.ceilingReached || connections.hitLocalPageCap || connections.nextOffset !== null) {
    return null;
  }
  if (connections.items.length !== 1) return null;

  const sole = connections.items[0];
  return isValidConnectionRef(sole) ? sole : null;
}

/**
 * Classify a normalized `ApiFailure` strictly from structured HTTP status, error code, causeKind,
 * and tier (never parsing human-readable error strings).
 *
 * Preserves PR #77 exact timeout/capacity/aborted semantics AND UX-PR04 optional-profile vs.
 * ambiguous dependency distinctions.
 */
export function classifyCatalogFailure(
  failure: ApiFailure,
  tier: "connections" | "descendant",
): ClassifiedCatalogError {
  if (failure.status === 403) {
    return {
      kind: "forbidden",
      title: "Catalog Discovery Restricted",
      message: failure.message,
      retryable: false,
    };
  }
  if (failure.causeKind === "aborted") {
    return {
      kind: "aborted",
      title: "Metadata Request Cancelled",
      message: "You stopped waiting for this catalog metadata request.",
      retryable: true,
    };
  }
  if (failure.status === 404 && tier === "connections") {
    return {
      kind: "optional_profile_unavailable",
      title: "Optional Catalog Profile Unavailable",
      message:
        "The governed Data Catalog route is not mounted on this deployment profile. Metadata discovery is unavailable for this deployment.",
      retryable: false,
    };
  }
  if (failure.status === 404 && tier === "descendant") {
    return {
      kind: "not_found",
      title: "Metadata Scope Not Found",
      message:
        "The requested metadata path was not found or is no longer visible under this connection.",
      retryable: false,
    };
  }
  if (failure.status === 429 || failure.code === "CAPACITY_EXCEEDED") {
    return {
      kind: "capacity_exceeded",
      title: "Catalog Discovery Capacity Busy",
      message:
        "Bounded concurrent catalog discovery slots are currently occupied. Wait briefly and retry.",
      retryable: true,
    };
  }
  if (
    failure.status === 504 ||
    failure.code === "CATALOG_TIMEOUT" ||
    failure.causeKind === "timeout"
  ) {
    return {
      kind: "catalog_timeout",
      title: "Catalog Metadata Request Timed Out",
      message:
        "The metadata request exceeded its bounded waiting period before the warehouse responded. Retry manually when ready.",
      retryable: true,
    };
  }
  if (failure.code === "CATALOG_UNAVAILABLE") {
    return {
      kind: "catalog_unavailable",
      title: "External Metadata Service Unavailable",
      message:
        "The external metadata service or discovery connection failed to respond. Retry or verify connection availability.",
      retryable: true,
    };
  }
  if (failure.status === 503 && failure.code === "DEPENDENCY_UNAVAILABLE") {
    return {
      kind: "dependency_unavailable",
      title: "Catalog Dependency Unavailable",
      message:
        "Catalog discovery or a required platform dependency is currently unavailable. This response does not distinguish between unconfigured Catalog and temporary dependency outage.",
      retryable: true,
    };
  }
  if (
    failure.causeKind === "invalid_response" ||
    failure.code === "INVALID_CATALOG_METADATA_RESPONSE" ||
    failure.code === "INVALID_RESPONSE"
  ) {
    return {
      kind: "invalid_response",
      title: "Invalid Catalog Metadata Response",
      message: failure.message,
      retryable: false,
    };
  }
  if (failure.outcome === "unavailable" || failure.status === 503) {
    return {
      kind: "unavailable",
      title: "Catalog Metadata Temporarily Unavailable",
      message: failure.message,
      retryable: true,
    };
  }
  return {
    kind: "error",
    title: "Catalog Metadata Request Failed",
    message: failure.message,
    retryable: Boolean(failure.retryable),
  };
}

export interface LocalHierarchyFilterInput {
  readonly query: string;
  readonly connections: readonly string[];
  readonly selectedConnection: string | null;
  readonly catalogs: readonly CatalogMetadataItem[];
  readonly selectedCatalog: string | null;
  readonly schemas: readonly CatalogMetadataItem[];
  readonly selectedSchema: string | null;
  readonly tables: readonly CatalogMetadataItem[];
  readonly selectedTable: SelectedCatalogTable | null;
}

export interface LocalHierarchyFilterResult {
  readonly normalizedQuery: string;
  readonly isActive: boolean;
  readonly connections: readonly string[];
  readonly catalogs: readonly CatalogMetadataItem[];
  readonly schemas: readonly CatalogMetadataItem[];
  readonly tables: readonly CatalogMetadataItem[];
  readonly totalMatches: number;
  readonly selectedTableOutsideFilter: boolean;
}

/**
 * Pure case-insensitive local filter over ALREADY-LOADED hierarchy items (UX04-T05).
 */
export function filterLoadedCatalogHierarchy(
  input: LocalHierarchyFilterInput,
): LocalHierarchyFilterResult {
  const normalizedQuery = input.query.trim().toLowerCase();
  if (!normalizedQuery) {
    return {
      normalizedQuery: "",
      isActive: false,
      connections: input.connections,
      catalogs: input.catalogs,
      schemas: input.schemas,
      tables: input.tables,
      totalMatches:
        input.connections.length +
        input.catalogs.length +
        input.schemas.length +
        input.tables.length,
      selectedTableOutsideFilter: false,
    };
  }

  const matches = (name: string) => name.toLowerCase().includes(normalizedQuery);

  const matchedTables = input.tables.filter((t) => matches(t.name));
  const anyTableMatched = matchedTables.length > 0;

  const matchedSchemas = input.schemas.filter(
    (s) => matches(s.name) || (s.name === input.selectedSchema && anyTableMatched),
  );
  const anySchemaMatched = matchedSchemas.length > 0;

  const matchedCatalogs = input.catalogs.filter(
    (c) => matches(c.name) || (c.name === input.selectedCatalog && anySchemaMatched),
  );
  const anyCatalogMatched = matchedCatalogs.length > 0;

  const matchedConnections = input.connections.filter(
    (conn) => matches(conn) || (conn === input.selectedConnection && anyCatalogMatched),
  );

  const selectedTableOutsideFilter = Boolean(
    input.selectedTable &&
      !matches(input.selectedTable.item.name) &&
      !matches(input.selectedTable.schema) &&
      !matches(input.selectedTable.catalog) &&
      !matches(input.selectedTable.connectionRef),
  );

  const totalMatches =
    matchedConnections.length +
    matchedCatalogs.length +
    matchedSchemas.length +
    matchedTables.length;

  return {
    normalizedQuery,
    isActive: true,
    connections: matchedConnections,
    catalogs: matchedCatalogs,
    schemas: matchedSchemas,
    tables: matchedTables,
    totalMatches,
    selectedTableOutsideFilter,
  };
}
