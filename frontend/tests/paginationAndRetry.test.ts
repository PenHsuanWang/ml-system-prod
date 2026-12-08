import { afterEach, describe, expect, it, vi } from "vitest";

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
  CATALOG_REMOTE_ATTEMPT_TIMEOUT_MS,
  CATALOG_REMOTE_MAX_ATTEMPTS,
  CATALOG_REMOTE_MIN_RETRY_REMAINING_MS,
  CATALOG_REMOTE_READ_RETRY_POLICY,
  CATALOG_REMOTE_TOTAL_BUDGET_MS,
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

describe("F04 & F07 targeted retry deadline and filtered pagination ceiling regressions", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("F04: enforces real total deadline on attempt 1, backoff budget exhaustion, Retry-After bounds, retryable=false, and cancellation", async () => {
    vi.useFakeTimers();

    // 1. First attempt exceeding total deadline is aborted and never retried
    let attemptCount1 = 0;
    let attemptSignalAborted = false;
    const p1 = executeReadWithRetry(
      async (_attempt, ctx) => {
        attemptCount1 += 1;
        return new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            attemptSignalAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      { service: "management", maxAttempts: 3, maxTotalElapsedMs: 500 },
    );
    const p1Expect = expect(p1).rejects.toMatchObject({
      kind: "timeout",
      errorCode: "RETRY_DEADLINE_EXCEEDED",
    });
    await vi.advanceTimersByTimeAsync(500);
    await p1Expect;
    expect(attemptCount1).toBe(1);
    expect(attemptSignalAborted).toBe(true);

    // 2. Backoff consuming remaining budget stops before starting another attempt
    let clock = 1_000;
    let attemptCount2 = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          attemptCount2 += 1;
          clock += 450; // Leaves 50ms of 500ms budget; baseDelayMs=200ms exceeds remaining
          throw new TransportError({
            kind: "http_error",
            message: "Unavailable",
            status: 503,
            requestId: "r-budget",
            contentType: "application/json",
            errorCode: "DEPENDENCY_UNAVAILABLE",
            retryable: true,
          });
        },
        {
          service: "management",
          maxAttempts: 3,
          baseDelayMs: 200,
          maxTotalElapsedMs: 500,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(attemptCount2).toBe(1);

    // 3. Cancellation before attempt 1 starts executes 0 attempts
    const preAborted = new AbortController();
    preAborted.abort();
    let attemptCount3 = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          attemptCount3 += 1;
          return "never";
        },
        { service: "management", signal: preAborted.signal },
      ),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(attemptCount3).toBe(0);

    // 4. Cancellation during backoff (e.g. session logout) stops immediately without attempt 2
    const duringBackoff = new AbortController();
    let attemptCount4 = 0;
    const p4 = executeReadWithRetry(
      async () => {
        attemptCount4 += 1;
        throw new TransportError({
          kind: "http_error",
          message: "Unavailable",
          status: 503,
          requestId: "r-cancel",
          contentType: "application/json",
          errorCode: "DEPENDENCY_UNAVAILABLE",
          retryable: true,
        });
      },
      {
        service: "management",
        maxAttempts: 3,
        baseDelayMs: 500,
        maxTotalElapsedMs: 5_000,
        signal: duringBackoff.signal,
      },
    );
    const p4Expect = expect(p4).rejects.toMatchObject({ kind: "aborted" });
    await vi.advanceTimersByTimeAsync(100);
    duringBackoff.abort("logout");
    await p4Expect;
    expect(attemptCount4).toBe(1);

    // 5. Retry-After exceeding allowed budget/maxDelayMs does NOT retry early — stops immediately
    let attemptCount5 = 0;
    let sleptMs = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          attemptCount5 += 1;
          throw new TransportError({
            kind: "http_error",
            message: "Rate limited",
            status: 429,
            requestId: "r-ra",
            contentType: "application/json",
            errorCode: "CAPACITY_EXCEEDED",
            retryable: true,
            retryAfterSeconds: 10, // 10,000ms > maxDelayMs 2,000ms & maxTotalElapsedMs 5,000ms
          });
        },
        {
          service: "management",
          maxAttempts: 3,
          maxDelayMs: 2_000,
          maxTotalElapsedMs: 5_000,
          sleep: async (ms) => {
            sleptMs += ms;
          },
        },
      ),
    ).rejects.toMatchObject({ status: 429 });
    expect(attemptCount5).toBe(1);
    expect(sleptMs).toBe(0);

    // 6. Explicit retryable=false on 503 stops automatic retry on attempt 1
    let attemptCount6 = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          attemptCount6 += 1;
          throw new TransportError({
            kind: "http_error",
            message: "Non-retryable unavailable",
            status: 503,
            requestId: "r-nonretry",
            contentType: "application/json",
            errorCode: "BACKEND_DISABLED",
            retryable: false,
          });
        },
        { service: "management", maxAttempts: 3, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ status: 503, retryable: false });
    expect(attemptCount6).toBe(1);
  });

  it("F07: preserves valid filtered offset page items at ceiling while rejecting contradictory, malformed, and non-progressing offsets", () => {
    // Valid page whose next_offset exceeds legal query ceiling -> preserves items & stops cleanly
    const ceilingPage = interpretFilteredOffsetPage(
      {
        items: ["conn-1", "conn-2"],
        limit: 100,
        has_more: true,
        next_offset: MAX_METADATA_OFFSET + 50,
      },
      MAX_METADATA_OFFSET - 50,
    );
    expect(ceilingPage.items).toEqual(["conn-1", "conn-2"]);
    expect(ceilingPage.continuation).toEqual({ kind: "none", ceilingReached: true });

    // Valid page with next_offset exactly equal to maxOffset still allows one more legal page
    const atBoundary = interpretFilteredOffsetPage(
      {
        items: ["conn-0"],
        limit: 50,
        has_more: true,
        next_offset: MAX_METADATA_OFFSET,
      },
      MAX_METADATA_OFFSET - 50,
    );
    expect(atBoundary.continuation).toEqual({ kind: "offset", nextOffset: MAX_METADATA_OFFSET });

    // Non-progressing offset rejected
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: true, next_offset: 50 }, 50),
    ).toThrow(PaginationContractError);
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: true, next_offset: 25 }, 50),
    ).toThrow(PaginationContractError);

    // Malformed negative / non-integer offset rejected
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: true, next_offset: -1 }, 0),
    ).toThrow(PaginationContractError);
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: true, next_offset: 12.5 }, 0),
    ).toThrow(PaginationContractError);

    // Contradictory continuation metadata rejected
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: true, next_offset: null }, 0),
    ).toThrow(PaginationContractError);
    expect(() =>
      interpretFilteredOffsetPage({ items: ["a"], limit: 50, has_more: false, next_offset: 50 }, 0),
    ).toThrow(PaginationContractError);
  });

  it("IRH03: enforces Catalog remote deadline hierarchy, late-timeout no-retry, Retry-After, and preserves ordinary defaults", async () => {
    expect(CATALOG_REMOTE_TOTAL_BUDGET_MS).toBe(130_000);
    expect(CATALOG_REMOTE_ATTEMPT_TIMEOUT_MS).toBe(110_000);
    expect(CATALOG_REMOTE_MIN_RETRY_REMAINING_MS).toBe(95_000);
    expect(CATALOG_REMOTE_MAX_ATTEMPTS).toBe(2);

    // 1. Ordinary Management read default keeps 8s total budget and attemptTimeoutMs === remainingMs
    let defaultCtx: { remainingMs: number; attemptTimeoutMs: number } | null = null;
    await executeReadWithRetry(
      async (_attempt, ctx) => {
        defaultCtx = { remainingMs: ctx.remainingMs, attemptTimeoutMs: ctx.attemptTimeoutMs };
        return "ok";
      },
      { service: "management", now: () => 1_000 },
    );
    expect(defaultCtx).toEqual({ remainingMs: 8_000, attemptTimeoutMs: 8_000 });

    // 2. Fast transient 429 CAPACITY_EXCEEDED with Retry-After retries once within 130s total budget
    let clock = 10_000;
    const seenContexts: Array<{ attempt: number; remainingMs: number; attemptTimeoutMs: number; deadlineAtMs: number }> = [];
    const sleeps: number[] = [];
    const recovered = await executeReadWithRetry(
      async (attempt, ctx) => {
        seenContexts.push({
          attempt,
          remainingMs: ctx.remainingMs,
          attemptTimeoutMs: ctx.attemptTimeoutMs,
          deadlineAtMs: ctx.deadlineAtMs,
        });
        if (attempt === 1) {
          clock += 250;
          throw new TransportError({
            kind: "http_error",
            message: "Capacity occupied",
            status: 429,
            requestId: "r-429",
            contentType: "application/json",
            errorCode: "CAPACITY_EXCEEDED",
            retryable: true,
            retryAfterSeconds: 2,
          });
        }
        return "catalog-ok";
      },
      {
        service: "management",
        ...CATALOG_REMOTE_READ_RETRY_POLICY,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    expect(recovered).toBe("catalog-ok");
    expect(sleeps).toEqual([2_000]);
    expect(seenContexts).toHaveLength(2);
    expect(seenContexts[0]).toEqual({
      attempt: 1,
      remainingMs: 130_000,
      attemptTimeoutMs: 110_000,
      deadlineAtMs: 140_000,
    });
    // Total deadline NEVER resets across attempts; attempt 2 stays capped at 110s
    expect(seenContexts[1]).toEqual({
      attempt: 2,
      remainingMs: 127_750,
      attemptTimeoutMs: 110_000,
      deadlineAtMs: 140_000,
    });

    // 3. Late 504 CATALOG_TIMEOUT after 90s leaves 40s < 95s -> must NOT auto-retry
    let lateClock = 100_000;
    let lateAttempts = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          lateAttempts += 1;
          lateClock += 90_000;
          throw new TransportError({
            kind: "http_error",
            message: "Catalog timeout",
            status: 504,
            requestId: "r-504",
            contentType: "application/json",
            errorCode: "CATALOG_TIMEOUT",
            retryable: true,
          });
        },
        {
          service: "management",
          ...CATALOG_REMOTE_READ_RETRY_POLICY,
          now: () => lateClock,
          sleep: async () => {
            throw new Error("Should not sleep after late timeout");
          },
        },
      ),
    ).rejects.toMatchObject({ status: 504, errorCode: "CATALOG_TIMEOUT" });
    expect(lateAttempts).toBe(1);

    // 4. Late browser attempt timeout after 110s leaves 20s < 95s -> must NOT auto-retry
    let clientTimeoutClock = 200_000;
    let clientTimeoutAttempts = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          clientTimeoutAttempts += 1;
          clientTimeoutClock += 110_000;
          throw new TransportError({
            kind: "timeout",
            message: "Request timed out after 110000ms",
            status: null,
            requestId: null,
            contentType: null,
            errorCode: null,
          });
        },
        {
          service: "management",
          ...CATALOG_REMOTE_READ_RETRY_POLICY,
          now: () => clientTimeoutClock,
          sleep: async () => {
            throw new Error("Should not sleep after client timeout");
          },
        },
      ),
    ).rejects.toMatchObject({ kind: "timeout" });
    expect(clientTimeoutAttempts).toBe(1);

    // 5. Non-retryable 403 / 503(retryable=false) and user cancellation never retry
    for (const err of [
      new TransportError({
        kind: "http_error",
        message: "Forbidden",
        status: 403,
        requestId: "r-403",
        contentType: "application/json",
        errorCode: "FORBIDDEN",
        retryable: false,
      }),
      new TransportError({
        kind: "http_error",
        message: "Catalog unavailable",
        status: 503,
        requestId: "r-503",
        contentType: "application/json",
        errorCode: "CATALOG_UNAVAILABLE",
        retryable: false,
      }),
    ]) {
      let count = 0;
      await expect(
        executeReadWithRetry(
          async () => {
            count += 1;
            throw err;
          },
          { service: "management", ...CATALOG_REMOTE_READ_RETRY_POLICY, sleep: async () => undefined },
        ),
      ).rejects.toBe(err);
      expect(count).toBe(1);
    }

    const abortController = new AbortController();
    let cancelAttempts = 0;
    await expect(
      executeReadWithRetry(
        async () => {
          cancelAttempts += 1;
          abortController.abort();
          throw new TransportError({
            kind: "aborted",
            message: "Cancelled",
            status: null,
            requestId: null,
            contentType: null,
            errorCode: "REQUEST_ABORTED",
          });
        },
        {
          service: "management",
          ...CATALOG_REMOTE_READ_RETRY_POLICY,
          signal: abortController.signal,
          sleep: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({ kind: "aborted", errorCode: "REQUEST_ABORTED" });
    expect(cancelAttempts).toBe(1);
  });
});
