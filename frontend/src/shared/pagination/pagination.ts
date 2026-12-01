/**
 * Pagination adapters preserving all four backend pagination contracts and the bounded
 * legacy Identity Users list without fabricating totals or masking continuation semantics (FE02-T10).
 */

import type { ApiFailure } from "../errors/apiFailure";

export const MAX_METADATA_OFFSET = 1_000_000;
export const MAX_LEGACY_SOURCE_OFFSET = 10_000;
export const MAX_PAGE_LIMIT = 100;
export const GATEWAY_CURSOR_TTL_MS = 900_000; // 15 minutes (backend authoritative)

export type PageContinuation =
  | { readonly kind: "offset"; readonly nextOffset: number }
  | { readonly kind: "cursor"; readonly nextCursor: string; readonly expiresHintAtMs: number }
  | { readonly kind: "unknown"; readonly nextOffset: number }
  | { readonly kind: "none"; readonly ceilingReached?: boolean };

export interface InterpretedPage<T> {
  readonly items: readonly T[];
  readonly continuation: PageContinuation;
  readonly observedAt: number | null;
  readonly boundedLimit: number;
}

export class PaginationContractError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PaginationContractError";
    this.code = code;
  }
}

function assertPositiveLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new PaginationContractError(
      "INVALID_LIMIT",
      `Page limit must be an integer in [1, ${MAX_PAGE_LIMIT}]`,
    );
  }
}

function assertOffsetBounds(offset: number, maxOffset: number, label: string): void {
  if (!Number.isInteger(offset) || offset < 0 || offset > maxOffset) {
    throw new PaginationContractError(
      "INVALID_OFFSET",
      `${label} must be an integer in [0, ${maxOffset}]`,
    );
  }
}

/** 1. Nullable-offset MetadataPage (datasets, training jobs, snapshots, build jobs, registry, deployments). */
export interface MetadataPageDto<T> {
  readonly items: readonly T[];
  readonly limit: number;
  readonly offset: number;
  readonly next_offset: number | null;
}

export function interpretMetadataPage<T>(
  page: MetadataPageDto<T>,
  requestedOffset: number,
  maxOffset: number = MAX_METADATA_OFFSET,
): InterpretedPage<T> {
  assertPositiveLimit(page.limit);
  assertOffsetBounds(requestedOffset, maxOffset, "requested offset");
  assertOffsetBounds(page.offset, maxOffset, "page offset");

  if (page.next_offset === null) {
    return {
      items: page.items,
      continuation: { kind: "none" },
      observedAt: null,
      boundedLimit: page.limit,
    };
  }

  assertOffsetBounds(page.next_offset, maxOffset, "next_offset");
  if (page.next_offset <= requestedOffset || page.next_offset <= page.offset) {
    throw new PaginationContractError(
      "NON_PROGRESSING_OFFSET",
      "MetadataPage next_offset did not strictly advance",
    );
  }

  return {
    items: page.items,
    continuation: { kind: "offset", nextOffset: page.next_offset },
    observedAt: null,
    boundedLimit: page.limit,
  };
}

/** 2. Filtered offset pages (AvailableSourcePage, Catalog metadata & connections pages). */
export interface FilteredOffsetPageDto<T> {
  readonly items: readonly T[];
  readonly limit: number;
  readonly next_offset: number | null;
  readonly has_more: boolean;
}

export function interpretFilteredOffsetPage<T>(
  page: FilteredOffsetPageDto<T>,
  requestedOffset: number,
  maxOffset: number = MAX_METADATA_OFFSET,
): InterpretedPage<T> {
  assertPositiveLimit(page.limit);
  assertOffsetBounds(requestedOffset, maxOffset, "requested offset");

  if (typeof page.has_more !== "boolean") {
    throw new PaginationContractError(
      "CONTRADICTORY_CONTINUATION",
      "Filtered page has_more must be a boolean",
    );
  }
  if (page.has_more && page.next_offset === null) {
    throw new PaginationContractError(
      "CONTRADICTORY_CONTINUATION",
      "Filtered page reported has_more=true with next_offset=null",
    );
  }
  if (!page.has_more && page.next_offset !== null) {
    throw new PaginationContractError(
      "CONTRADICTORY_CONTINUATION",
      "Filtered page reported has_more=false with non-null next_offset",
    );
  }

  if (!page.has_more || page.next_offset === null) {
    return {
      items: page.items,
      continuation: { kind: "none" },
      observedAt: null,
      boundedLimit: page.limit,
    };
  }

  if (!Number.isInteger(page.next_offset) || page.next_offset < 0) {
    throw new PaginationContractError(
      "INVALID_OFFSET",
      "Filtered page next_offset must be a non-negative integer",
    );
  }
  if (page.next_offset <= requestedOffset) {
    throw new PaginationContractError(
      "NON_PROGRESSING_OFFSET",
      "Filtered page next_offset did not strictly advance",
    );
  }
  if (page.next_offset > maxOffset) {
    // Preserve the valid current page items while terminating further requests at the legal ceiling.
    return {
      items: page.items,
      continuation: { kind: "none", ceilingReached: true },
      observedAt: null,
      boundedLimit: page.limit,
    };
  }

  // Empty items with has_more === true is explicitly valid after policy filtering.
  return {
    items: page.items,
    continuation: { kind: "offset", nextOffset: page.next_offset },
    observedAt: null,
    boundedLimit: page.limit,
  };
}

/** 3. Legacy SourcePage (next_offset = offset + limit; SQL paging precedes policy filtering). */
export interface LegacySourcePageDto<T> {
  readonly items: readonly T[];
  readonly limit: number;
  readonly offset: number;
  readonly next_offset: number;
}

export function interpretLegacySourcePage<T>(
  page: LegacySourcePageDto<T>,
  requestedOffset: number,
  maxOffset: number = MAX_LEGACY_SOURCE_OFFSET,
): InterpretedPage<T> {
  assertPositiveLimit(page.limit);
  assertOffsetBounds(requestedOffset, maxOffset, "requested offset");
  assertOffsetBounds(page.offset, maxOffset, "page offset");

  if (!Number.isInteger(page.next_offset) || page.next_offset <= requestedOffset || page.next_offset <= page.offset) {
    throw new PaginationContractError(
      "NON_PROGRESSING_OFFSET",
      "Legacy SourcePage next_offset did not strictly advance",
    );
  }

  if (page.next_offset > maxOffset) {
    return {
      items: page.items,
      continuation: { kind: "none" },
      observedAt: null,
      boundedLimit: page.limit,
    };
  }

  // Explicitly mark continuation as uncertain ("unknown"): an empty page does not prove termination.
  return {
    items: page.items,
    continuation: { kind: "unknown", nextOffset: page.next_offset },
    observedAt: null,
    boundedLimit: page.limit,
  };
}

/** 4. Prediction Gateway opaque HMAC-authenticated cursor page. */
export interface GatewayCursorPageDto<T> {
  readonly observed_at: number;
  readonly items: readonly T[];
  readonly next_cursor: string | null;
}

export interface GatewayCursorScope {
  readonly sessionEpoch: number;
  readonly tenantId: string;
  readonly actorId: string;
  readonly limit: number;
}

export interface GatewayCursorState {
  readonly scope: GatewayCursorScope;
  readonly activeCursor: string | null;
  readonly seenCursors: ReadonlySet<string>;
  readonly expiresHintAtMs: number | null;
}

export function createGatewayCursorState(scope: GatewayCursorScope): GatewayCursorState {
  assertPositiveLimit(scope.limit);
  return {
    scope: Object.freeze({ ...scope }),
    activeCursor: null,
    seenCursors: new Set(),
    expiresHintAtMs: null,
  };
}

/** Reset cursor state automatically whenever session, tenant, actor, or limit changes. */
export function reconcileGatewayCursorScope(
  state: GatewayCursorState,
  nextScope: GatewayCursorScope,
): GatewayCursorState {
  assertPositiveLimit(nextScope.limit);
  if (
    state.scope.sessionEpoch === nextScope.sessionEpoch &&
    state.scope.tenantId === nextScope.tenantId &&
    state.scope.actorId === nextScope.actorId &&
    state.scope.limit === nextScope.limit
  ) {
    return state;
  }
  return createGatewayCursorState(nextScope);
}

export function isGatewayInvalidCursorFailure(failure: ApiFailure): boolean {
  return failure.service === "prediction" && failure.status === 422 && failure.isCursorError;
}

export function interpretGatewayCursorPage<T>(
  page: GatewayCursorPageDto<T>,
  state: GatewayCursorState,
  nowMs: number = Date.now(),
): { readonly page: InterpretedPage<T>; readonly nextState: GatewayCursorState } {
  if (typeof page.observed_at !== "number" || !Number.isFinite(page.observed_at)) {
    throw new PaginationContractError("INVALID_OBSERVED_AT", "Gateway page observed_at must be finite");
  }

  if (page.next_cursor === null) {
    return {
      page: {
        items: page.items,
        continuation: { kind: "none" },
        observedAt: page.observed_at,
        boundedLimit: state.scope.limit,
      },
      nextState: {
        ...state,
        activeCursor: null,
        expiresHintAtMs: null,
      },
    };
  }

  if (typeof page.next_cursor !== "string" || page.next_cursor.length === 0 || page.next_cursor.length > 2048) {
    throw new PaginationContractError("INVALID_CURSOR", "Gateway returned malformed next_cursor");
  }
  if (page.next_cursor === state.activeCursor || state.seenCursors.has(page.next_cursor)) {
    throw new PaginationContractError(
      "NON_PROGRESSING_CURSOR",
      "Gateway returned a repeated cursor token",
    );
  }

  const nextSeen = new Set(state.seenCursors);
  if (state.activeCursor !== null) {
    nextSeen.add(state.activeCursor);
  }
  const expiresHintAtMs = nowMs + GATEWAY_CURSOR_TTL_MS;

  return {
    page: {
      items: page.items,
      continuation: {
        kind: "cursor",
        nextCursor: page.next_cursor,
        expiresHintAtMs,
      },
      observedAt: page.observed_at,
      boundedLimit: state.scope.limit,
    },
    nextState: {
      scope: state.scope,
      activeCursor: page.next_cursor,
      seenCursors: nextSeen,
      expiresHintAtMs,
    },
  };
}

/** 5. Legacy Identity Users list (`GET /api/v1/identity/users?limit=1..100`): bounded array, no cursor/offset. */
export interface BoundedListResult<T> {
  readonly items: readonly T[];
  readonly boundedLimit: number;
  readonly continuation: { readonly kind: "none" };
  readonly isBoundedLegacyList: true;
}

export function interpretBoundedIdentityUsersList<T>(
  items: readonly T[],
  requestedLimit: number,
): BoundedListResult<T> {
  assertPositiveLimit(requestedLimit);
  if (!Array.isArray(items)) {
    throw new PaginationContractError("INVALID_LIST", "Identity users response must be an array");
  }
  return {
    items,
    boundedLimit: requestedLimit,
    continuation: { kind: "none" },
    isBoundedLegacyList: true,
  };
}
