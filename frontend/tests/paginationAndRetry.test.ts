import { describe, expect, it } from "vitest";

import { fetchJson, TransportError } from "../src/api/transport/httpClient";
import { normalizeApiFailure } from "../src/shared/errors/apiFailure";
import {
  createGatewayCursorState,
  interpretBoundedIdentityUsersList,
  interpretFilteredOffsetPage,
  interpretGatewayCursorPage,
  interpretLegacySourcePage,
  interpretMetadataPage,
  isGatewayInvalidCursorFailure,
  MAX_LEGACY_SOURCE_OFFSET,
  MAX_METADATA_OFFSET,
  PaginationContractError,
  reconcileGatewayCursorScope,
} from "../src/shared/pagination/pagination";
import {
  createIdempotentSubmissionIntent,
  evaluateIdempotentReplay,
  executeReadWithRetry,
  OPERATION_RETRY_POLICIES,
  TRAINING_IDEMPOTENCY_RETENTION_MS,
} from "../src/shared/retry/retryPolicy";

describe("FE02-V28 to V33: Pagination adapters", () => {
  it("interprets MetadataPage progression, terminal page, and non-progress/bounds (FE02-V28 / V32)", () => {
    const p1 = interpretMetadataPage({ items: ["a", "b"], limit: 25, offset: 0, next_offset: 25 }, 0);
    expect(p1.continuation).toEqual({ kind: "offset", nextOffset: 25 });
    expect("total" in p1).toBe(false);

    const terminal = interpretMetadataPage({ items: ["c"], limit: 25, offset: 25, next_offset: null }, 25);
    expect(terminal.continuation).toEqual({ kind: "none" });

    // Non-progressing or decreasing offset rejected
    expect(() =>
      interpretMetadataPage({ items: [], limit: 25, offset: 25, next_offset: 25 }, 25),
    ).toThrow(PaginationContractError);
    expect(() =>
      interpretMetadataPage({ items: [], limit: 25, offset: 25, next_offset: 10 }, 25),
    ).toThrow(PaginationContractError);
    // Offset ceiling enforced
    expect(() =>
      interpretMetadataPage(
        { items: [], limit: 25, offset: MAX_METADATA_OFFSET, next_offset: MAX_METADATA_OFFSET + 25 },
        MAX_METADATA_OFFSET,
      ),
    ).toThrow(PaginationContractError);
  });

  it("interprets filtered offset pages including empty page with has_more=true and rejects contradictions (FE02-V29)", () => {
    const emptyWithMore = interpretFilteredOffsetPage(
      { items: [], limit: 50, next_offset: 50, has_more: true },
      0,
    );
    expect(emptyWithMore.items).toEqual([]);
    expect(emptyWithMore.continuation).toEqual({ kind: "offset", nextOffset: 50 });

    const done = interpretFilteredOffsetPage({ items: ["x"], limit: 50, next_offset: null, has_more: false }, 50);
    expect(done.continuation).toEqual({ kind: "none" });

    // Contradictory metadata rejected
    expect(() =>
      interpretFilteredOffsetPage({ items: [], limit: 50, next_offset: null, has_more: true }, 0),
    ).toThrow(PaginationContractError);
    expect(() =>
      interpretFilteredOffsetPage({ items: [], limit: 50, next_offset: 50, has_more: false }, 0),
    ).toThrow(PaginationContractError);
  });

  it("marks legacy SourcePage continuation as uncertain and stops at offset ceiling (FE02-V30 / V32)", () => {
    const emptyPage = interpretLegacySourcePage({ items: [], limit: 50, offset: 0, next_offset: 50 }, 0);
    expect(emptyPage.continuation).toEqual({ kind: "unknown", nextOffset: 50 });

    const atCeiling = interpretLegacySourcePage(
      { items: [], limit: 50, offset: MAX_LEGACY_SOURCE_OFFSET, next_offset: MAX_LEGACY_SOURCE_OFFSET + 50 },
      MAX_LEGACY_SOURCE_OFFSET,
    );
    expect(atCeiling.continuation).toEqual({ kind: "none" });

    expect(() =>
      interpretLegacySourcePage({ items: [], limit: 50, offset: 50, next_offset: 50 }, 50),
    ).toThrow(PaginationContractError);
  });

  it("handles Prediction Gateway opaque cursor, scope resets, repeated cursor, and 422 cursor expiry (FE02-V31 / V32)", async () => {
    const scope1 = { sessionEpoch: 1, tenantId: "t1", actorId: "u1", limit: 25 };
    const state0 = createGatewayCursorState(scope1);

    const step1 = interpretGatewayCursorPage(
      { observed_at: 1700000000, items: [{ id: "ep-1" }], next_cursor: "opaque-c1" },
      state0,
      1_000_000,
    );
    expect(step1.page.continuation).toEqual({
      kind: "cursor",
      nextCursor: "opaque-c1",
      expiresHintAtMs: 1_900_000,
    });

    // Repeated cursor rejected
    expect(() =>
      interpretGatewayCursorPage(
        { observed_at: 1700000001, items: [], next_cursor: "opaque-c1" },
        step1.nextState,
      ),
    ).toThrow(PaginationContractError);

    // Changing limit, sessionEpoch, or actor resets cursor state cleanly
    expect(reconcileGatewayCursorScope(step1.nextState, { ...scope1, limit: 50 }).activeCursor).toBeNull();
    expect(reconcileGatewayCursorScope(step1.nextState, { ...scope1, sessionEpoch: 2 }).activeCursor).toBeNull();
    expect(reconcileGatewayCursorScope(step1.nextState, { ...scope1, actorId: "u2" }).activeCursor).toBeNull();

    // Distinguish invalid/expired cursor 422 from unrelated 422 validation error
    let cursorErr: unknown;
    try {
      await fetchJson("/gateway/api/v1/prediction/endpoints?cursor=expired", {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: "SCHEMA_MISMATCH",
              message: "Invalid or expired cursor; restart from the first page",
              request_id: "r1",
              retryable: false,
            }),
            { status: 422, headers: { "Content-Type": "application/json", "X-Request-ID": "r1" } },
          ),
      });
    } catch (e) {
      cursorErr = e;
    }
    expect(isGatewayInvalidCursorFailure(normalizeApiFailure(cursorErr, { service: "prediction", operationKind: "read" }))).toBe(true);

    let unrelated422: unknown;
    try {
      await fetchJson("/gateway/api/v1/prediction/endpoints?limit=999", {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              code: "SCHEMA_MISMATCH",
              message: "Page limit must be between 1 and 100",
              request_id: "r2",
              retryable: false,
            }),
            { status: 422, headers: { "Content-Type": "application/json", "X-Request-ID": "r2" } },
          ),
      });
    } catch (e) {
      unrelated422 = e;
    }
    expect(isGatewayInvalidCursorFailure(normalizeApiFailure(unrelated422, { service: "prediction", operationKind: "read" }))).toBe(false);
  });

  it("represents legacy Identity Users list as a bounded array without inventing pagination (FE02-V33)", () => {
    const res = interpretBoundedIdentityUsersList([{ user_id: "u1" }, { user_id: "u2" }], 100);
    expect(res.isBoundedLegacyList).toBe(true);
    expect(res.continuation).toEqual({ kind: "none" });
    expect(res.boundedLimit).toBe(100);
    expect(res.items).toHaveLength(2);
    expect("total" in res).toBe(false);
  });
});

describe("FE02-V34 to V38: Operation-specific retry and mutation recovery policy", () => {
  it("retries bounded read-only transient errors honoring Retry-After and never retries 401/403/422 (FE02-V34)", async () => {
    const delays: number[] = [];
    let attempts = 0;

    const value = await executeReadWithRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TransportError({
            kind: "http_error",
            message: "Rate limited",
            status: 429,
            requestId: "r1",
            contentType: "application/json",
            errorCode: "CAPACITY_EXCEEDED",
            retryable: true,
            retryAfterSeconds: 1,
          });
        }
        if (attempts === 2) {
          throw new TransportError({
            kind: "http_error",
            message: "Unavailable",
            status: 503,
            requestId: "r2",
            contentType: "application/json",
            errorCode: "DEPENDENCY_UNAVAILABLE",
            retryable: true,
          });
        }
        return "ok";
      },
      {
        service: "management",
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 2_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(value).toBe("ok");
    expect(attempts).toBe(3);
    expect(delays).toEqual([1000, 200]);

    // Non-retryable 401/403/422 must fail on attempt 1
    for (const status of [401, 403, 422]) {
      let count = 0;
      await expect(
        executeReadWithRetry(
          async () => {
            count += 1;
            throw new TransportError({
              kind: "http_error",
              message: "err",
              status,
              requestId: null,
              contentType: "application/json",
              errorCode: "ERR",
            });
          },
          { service: "management", maxAttempts: 3, sleep: async () => undefined },
        ),
      ).rejects.toBeInstanceOf(TransportError);
      expect(count).toBe(1);
    }
  });

  it("retains exact idempotency intent and enforces Training 86,400s retention boundary (FE02-V35 / V36)", () => {
    const authA = { sessionEpoch: 1, tenantId: "t1", actorId: "u1" };
    const payload = JSON.stringify({ spec: { recipe: { id: "nn_classifier", version: "1.0.0" } } });
    const createdAt = 1_700_000_000_000;
    const intent = createIdempotentSubmissionIntent(
      "training.submit",
      authA,
      "idem-key-1",
      payload,
      createdAt,
    );

    // Same authority, same payload, within 86,400s -> allowed
    expect(evaluateIdempotentReplay(intent, authA, payload, createdAt + 1000)).toEqual({
      allowed: true,
      idempotencyKey: "idem-key-1",
      canonicalPayload: payload,
    });

    // Mutated payload -> rejected (would cause 409 IDEMPOTENCY_CONFLICT)
    expect(evaluateIdempotentReplay(intent, authA, '{"spec":{}}', createdAt + 1000).allowed).toBe(false);

    // Different session or account -> rejected
    expect(
      evaluateIdempotentReplay(intent, { ...authA, sessionEpoch: 2 }, payload, createdAt + 1000).allowed,
    ).toBe(false);

    // Past 86,400s retention window -> rejected
    expect(
      evaluateIdempotentReplay(intent, authA, payload, createdAt + TRAINING_IDEMPOTENCY_RETENTION_MS).allowed,
    ).toBe(false);
  });

  it("forbids automatic replay for all non-idempotent mutations, source registration, and prediction (FE02-V37 / V38)", () => {
    const neverAutoRetry = [
      "identity.login",
      "identity.register",
      "identity.update_user",
      "identity.logout",
      "training.cancel",
      "ingestion.cancel",
      "source.register",
      "source.register_version",
      "source.toggle",
      "model.approve",
      "deployment.create",
      "deployment.rollback",
      "prediction.predict",
    ] as const;

    for (const op of neverAutoRetry) {
      expect(OPERATION_RETRY_POLICIES[op].allowAutoRetry).toBe(false);
    }
    expect(OPERATION_RETRY_POLICIES["source.register"].usesIdempotencyKey).toBe(false);
    expect(OPERATION_RETRY_POLICIES["prediction.predict"].usesIdempotencyKey).toBe(false);
    expect(OPERATION_RETRY_POLICIES["training.submit"].usesIdempotencyKey).toBe(true);
    expect(OPERATION_RETRY_POLICIES["ingestion.submit"].usesIdempotencyKey).toBe(true);
    expect(OPERATION_RETRY_POLICIES["dataset_build.submit"].usesIdempotencyKey).toBe(true);
  });
});
