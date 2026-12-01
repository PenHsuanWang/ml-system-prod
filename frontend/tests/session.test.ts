import http from "node:http";
import type { AddressInfo } from "node:net";
import { QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthClient } from "../auth-client";
import { ManagementApiClient } from "../src/api/management/client";
import { PredictionApiClient } from "../src/api/prediction/client";
import { TransportError } from "../src/api/transport/httpClient";
import { UrlResolutionError } from "../src/api/transport/urlResolver";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  SessionManager,
  validateIdentityDiscovery,
  type ManagementPlatformInfo,
  type PredictionPlatformInfo,
} from "../src/shared/auth/sessionManager";
import { normalizeApiFailure } from "../src/shared/errors/apiFailure";
import {
  buildProtectedQueryKeyFromPrincipal,
  SessionQueryCacheManager,
} from "../src/shared/query/sessionQueryCache";

const ORIGIN = "http://127.0.0.1:8080";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makePrincipal(tenant: string, username: string, permissions: string[] = ["ml.train"]) {
  return {
    user_id: `uid-${tenant}-${username}`,
    tenant_id: tenant,
    username,
    permissions,
  };
}

function makeMgmtInfo(overrides: Partial<ManagementPlatformInfo> = {}): ManagementPlatformInfo {
  return {
    service: "management",
    swagger_url: "/mgmt/docs",
    redoc_url: "/mgmt/redoc",
    openapi_url: "/mgmt/openapi.json",
    capabilities_url: "/mgmt/api/v1/platform/capabilities",
    identity: {
      login_url: "/mgmt/api/v1/identity/login",
      me_url: "/mgmt/api/v1/identity/me",
      logout_url: "/mgmt/api/v1/identity/logout",
    },
    sign_in: "Use POST /api/v1/identity/login",
    ...overrides,
  };
}

function makePredInfo(overrides: Partial<PredictionPlatformInfo> = {}): PredictionPlatformInfo {
  return {
    service: "prediction-gateway",
    swagger_url: "/gateway/docs",
    redoc_url: "/gateway/redoc",
    openapi_url: "/gateway/openapi.json",
    capabilities_url: "/gateway/api/v1/platform/capabilities",
    identity: {
      login_url: "/mgmt/api/v1/identity/login",
      me_url: "/mgmt/api/v1/identity/me",
      logout_url: "/mgmt/api/v1/identity/logout",
    },
    sign_in: "Use POST /api/v1/identity/login",
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("FE02-V01/V02: AuthClient reconciliation & single shared session authority", () => {
  it("preserves standalone legacy AuthClient contracts and rejects unsafe traversal paths (FE02-V01)", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      if (url.endsWith("/api/v1/identity/login")) {
        return jsonRes({ access_token: "legacy-tok", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/api/v1/identity/me")) {
        return jsonRes(makePrincipal("t1", "legacy_admin", ["identity.users.read"]));
      }
      if (url.includes("/api/v1/identity/users?limit=10")) {
        return jsonRes([{ ...makePrincipal("t1", "legacy_admin"), active: true, created_at: "2026-01-01T00:00:00Z" }]);
      }
      if (url.endsWith("/api/v1/export-stream")) {
        return new Response("line1\nline2\n", { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (url.endsWith("/api/v1/identity/logout")) {
        return new Response(null, { status: 204 });
      }
      return jsonRes({ detail: "not found" }, 404);
    };

    const client = new AuthClient("/api/v1", undefined, { fetchImpl: mockFetch });
    const principal = await client.login({ tenant_id: "t1", username: "legacy_admin", password: "synthetic-password-123" });
    expect(principal.username).toBe("legacy_admin");
    expect(client.hasSession).toBe(true);

    const users = await client.listUsers(10);
    expect(users).toHaveLength(1);

    const streamRes = await client.authorizedFetch("/export-stream");
    expect(await streamRes.text()).toBe("line1\nline2\n");

    await expect(client.authorizedFetch("/../escape")).rejects.toThrow(/traversal/);
    await expect(client.authorizedFetch("/%2e%2e/escape")).rejects.toThrow(/traversal/);
    await expect(client.authorizedFetch("/a\\b")).rejects.toThrow(/safe same-origin/);

    await client.logout();
    expect(client.hasSession).toBe(false);
    expect(calls).toContain("POST /api/v1/identity/logout");
  });

  it("shares one volatile token across AuthClient, ManagementApiClient, and PredictionApiClient (FE02-V02)", async () => {
    const authHeadersSeen: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      authHeadersSeen.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      if (url === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: "shared-tok-1", token_type: "bearer", expires_in: 900 });
      }
      if (url === "/mgmt/api/v1/identity/me") {
        return jsonRes(makePrincipal("t1", "shared_user", ["ml.train", "ml.predict"]));
      }
      if (url === "/mgmt/api/v1/platform/capabilities") {
        return jsonRes({ items: [{ id: "training", method: "GET", url: "/mgmt/api/v1/training/recipes", description: "train" }] });
      }
      if (url === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({ items: [{ id: "prediction", method: "POST", url: "/gateway/api/v1/prediction/predict", description: "predict" }] });
      }
      if (url === "/mgmt/api/v1/identity/logout") {
        return new Response(null, { status: 204 });
      }
      return jsonRes({ detail: "unexpected" }, 500);
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const legacyFacade = new AuthClient("/mgmt/api/v1", undefined, { sessionManager: session });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    const gw = new PredictionApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });

    await legacyFacade.login({ tenant_id: "t1", username: "shared_user", password: "synthetic-password-123" });
    expect(session.hasActiveSession()).toBe(true);
    expect(legacyFacade.hasSession).toBe(true);

    const mgmtCaps = await mgmt.getCapabilities();
    const gwCaps = await gw.getCapabilities();
    expect(mgmtCaps.data[0]?.id).toBe("training");
    expect(gwCaps.data[0]?.id).toBe("prediction");
    expect(authHeadersSeen.find((c) => c.url === "/mgmt/api/v1/platform/capabilities")?.auth).toBe("Bearer shared-tok-1");
    expect(authHeadersSeen.find((c) => c.url === "/gateway/api/v1/platform/capabilities")?.auth).toBe("Bearer shared-tok-1");

    await session.logout();
    expect(legacyFacade.hasSession).toBe(false);
    legacyFacade.dispose();
    session.dispose();
  });
});

describe("FE02-V03 to V08: Login, Identity discovery, credential attachment, and logout", () => {
  it("validates discovery agreement and rejects conflicting or untrusted identity links (FE02-V03 / V06)", () => {
    const valid = validateIdentityDiscovery(makeMgmtInfo(), makePredInfo(), undefined, ORIGIN);
    expect(valid.loginUrl).toBe("/mgmt/api/v1/identity/login");

    expect(() =>
      validateIdentityDiscovery(
        makeMgmtInfo(),
        makePredInfo({
          identity: {
            login_url: "/mgmt/api/v1/training/jobs",
            me_url: "/mgmt/api/v1/identity/me",
            logout_url: "/mgmt/api/v1/identity/logout",
          },
        }),
        undefined,
        ORIGIN,
      ),
    ).toThrow(UrlResolutionError);

    expect(() => validateIdentityDiscovery(makeMgmtInfo({ identity: null }), null, undefined, ORIGIN)).toThrow(
      UrlResolutionError,
    );
  });

  it("never leaves partial session on invalid token response or failed /me, and revokes abandoned token (FE02-V04)", async () => {
    const badTokenSession = new SessionManager({
      origin: ORIGIN,
      fetchImpl: async () => jsonRes({ access_token: "", token_type: "bearer", expires_in: 900 }),
    });
    await expect(
      badTokenSession.login({ tenant_id: "t1", username: "u", password: "synthetic-password-123" }),
    ).rejects.toMatchObject({ errorCode: "INVALID_TOKEN_RESPONSE" });
    expect(badTokenSession.getSnapshot().status).toBe("anonymous");

    const calls: string[] = [];
    const failedMeSession = new SessionManager({
      origin: ORIGIN,
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/login")) {
          return jsonRes({ access_token: "abandoned-tok", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/me")) {
          return jsonRes({ error: { code: "http_error", message: "Service unavailable" } }, 503);
        }
        return new Response(null, { status: 204 });
      },
    });
    await expect(
      failedMeSession.login({ tenant_id: "t1", username: "u", password: "synthetic-password-123" }),
    ).rejects.toBeInstanceOf(TransportError);
    expect(failedMeSession.getSnapshot().status).toBe("anonymous");
    expect(failedMeSession.hasActiveSession()).toBe(false);
    expect(calls).toContain("/mgmt/api/v1/identity/logout");
  });

  it("never attaches Authorization to public discovery and blocks untrusted credential targets (FE02-V05 / V06)", async () => {
    let publicInfoAuth: string | null = "unset";
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: "live-tok", token_type: "bearer", expires_in: 900 });
      }
      if (url === "/mgmt/api/v1/identity/me") {
        return jsonRes(makePrincipal("t1", "u1"));
      }
      if (url === "/mgmt/api/v1/platform/info") {
        publicInfoAuth = new Headers(init?.headers).get("Authorization");
        return jsonRes(makeMgmtInfo());
      }
      return jsonRes({}, 404);
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });

    await mgmt.getPlatformInfo();
    expect(publicInfoAuth).toBeNull();

    // Untrusted destinations must be rejected before returning Authorization headers.
    expect(() => session.authorizeRequest("management", "https://evil.example/mgmt/api/v1/datasets")).toThrow(
      UrlResolutionError,
    );
    expect(() => session.authorizeRequest("prediction", "/mgmt/api/v1/training/jobs")).toThrow(
      UrlResolutionError,
    );
    expect(() => session.authorizeRequest("prediction", "/gateway-other/api/v1/prediction/endpoints")).toThrow(
      UrlResolutionError,
    );
    session.dispose();
  });

  it("handles logout 204 without JSON parsing and clears local state on network failure (FE02-V07 / V08)", async () => {
    const sessionOk = new SessionManager({
      origin: ORIGIN,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/login")) return jsonRes({ access_token: "t1", token_type: "bearer", expires_in: 900 });
        if (url.endsWith("/me")) return jsonRes(makePrincipal("ten", "alice"));
        // 204 with empty body and no Content-Type header (would fail if JSON parser ran)
        return new Response(null, { status: 204 });
      },
    });
    await sessionOk.login({ tenant_id: "ten", username: "alice", password: "synthetic-password-123" });
    const outcomeOk = await sessionOk.logout();
    expect(outcomeOk).toBe("revoked");
    expect(sessionOk.getSnapshot().status).toBe("anonymous");
    expect(sessionOk.getSnapshot().lastLogoutOutcome).toBe("revoked");

    const sessionFail = new SessionManager({
      origin: ORIGIN,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/login")) return jsonRes({ access_token: "t2", token_type: "bearer", expires_in: 900 });
        if (url.endsWith("/me")) return jsonRes(makePrincipal("ten", "bob"));
        throw new TypeError("network down");
      },
    });
    await sessionFail.login({ tenant_id: "ten", username: "bob", password: "synthetic-password-123" });
    const outcomeFail = await sessionFail.logout();
    expect(outcomeFail).toBe("local_only_unconfirmed");
    expect(sessionFail.hasActiveSession()).toBe(false);
    expect(sessionFail.getSnapshot().status).toBe("anonymous");
  });
});

describe("FE02-V10 to V19: Single-flight 401, races, expiry, cancellation, and non-401 preservation", () => {
  it("invalidates at most once across three concurrent 401 responses (FE02-V10)", async () => {
    const gates = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
    let capCall = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/login")) return jsonRes({ access_token: "tok", token_type: "bearer", expires_in: 900 });
      if (url.endsWith("/me")) return jsonRes(makePrincipal("t1", "u1"));
      const idx = capCall++;
      return gates[idx]!.promise;
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });

    let invalidationCount = 0;
    session.onSessionEnd((_epoch, reason) => {
      if (reason === "unauthorized_401") invalidationCount += 1;
    });

    const p1 = mgmt.getCapabilities();
    const p2 = mgmt.getCapabilities();
    const p3 = mgmt.getCapabilities();

    gates[0]!.resolve(jsonRes({ detail: "revoked" }, 401));
    gates[1]!.resolve(jsonRes({ detail: "revoked" }, 401));
    gates[2]!.resolve(jsonRes({ detail: "revoked" }, 401));

    await Promise.allSettled([p1, p2, p3]);
    expect(invalidationCount).toBe(1);
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("unauthorized_401");
  });

  it("ignores late 401 and discards late 200 from obsolete session after new login (FE02-V11 / V12)", async () => {
    const late401Gate = deferred<Response>();
    const late200Gate = deferred<Response>();
    let capReqCount = 0;
    let loginCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginCount += 1;
        return jsonRes({ access_token: `tok-${loginCount}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        const auth = new Headers(init?.headers).get("Authorization");
        const user = auth === "Bearer tok-1" ? "alice" : "bob";
        return jsonRes(makePrincipal("t1", user));
      }
      capReqCount += 1;
      if (capReqCount === 1) return late401Gate.promise;
      return late200Gate.promise;
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });

    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });
    const oldEpoch = session.getSnapshot().epoch;
    const oldReq1 = mgmt.getCapabilities();
    const oldReq2 = mgmt.getCapabilities();
    const oldReq1Expect = expect(oldReq1).rejects.toBeInstanceOf(TransportError);
    const oldReq2Expect = expect(oldReq2).rejects.toBeInstanceOf(TransportError);

    // New login supersedes old session
    await session.login({ tenant_id: "t1", username: "bob", password: "synthetic-password-123" });
    expect(session.getSnapshot().principal?.username).toBe("bob");

    // Late 401 from old epoch must NOT invalidate Bob's session
    expect(session.invalidateOnUnauthorized(oldEpoch)).toBe(false);
    late401Gate.resolve(jsonRes({ detail: "expired" }, 401));
    late200Gate.resolve(jsonRes({ items: [{ id: "training", method: "GET", url: "/mgmt/api/v1/training/recipes", description: "stale" }] }));

    await oldReq1Expect;
    await oldReq2Expect;
    expect(session.getSnapshot().status).toBe("authenticated");
    expect(session.getSnapshot().principal?.username).toBe("bob");
  });

  it("prevents overlapping login A from overwriting newer login B (FE02-V13)", async () => {
    const loginAGate = deferred<Response>();
    const loginBGate = deferred<Response>();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        const body = JSON.parse(String(init?.body)) as { username: string };
        return body.username === "alice" ? loginAGate.promise : loginBGate.promise;
      }
      if (url.endsWith("/me")) {
        const auth = new Headers(init?.headers).get("Authorization");
        return jsonRes(makePrincipal("t1", auth === "Bearer tok-a" ? "alice" : "bob"));
      }
      return new Response(null, { status: 204 });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const pA = session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });
    const pB = session.login({ tenant_id: "t1", username: "bob", password: "synthetic-password-123" });

    loginBGate.resolve(jsonRes({ access_token: "tok-b", token_type: "bearer", expires_in: 900 }));
    await pB;
    expect(session.getSnapshot().principal?.username).toBe("bob");

    loginAGate.resolve(jsonRes({ access_token: "tok-a", token_type: "bearer", expires_in: 900 }));
    await expect(pA).rejects.toBeInstanceOf(TransportError);
    expect(session.getSnapshot().principal?.username).toBe("bob");
  });

  it("prevents earlier logout A completion from invalidating newer login B (FE02-V14)", async () => {
    const logoutAGate = deferred<Response>();
    let loginCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginCount += 1;
        return jsonRes({ access_token: `tok-${loginCount}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        const auth = new Headers(init?.headers).get("Authorization");
        return jsonRes(makePrincipal("t1", auth === "Bearer tok-1" ? "alice" : "bob"));
      }
      if (url.endsWith("/logout")) {
        return logoutAGate.promise;
      }
      return jsonRes({}, 404);
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });

    const logoutAPromise = session.logout();
    // Login B succeeds while Logout A is still waiting for HTTP 204
    await session.login({ tenant_id: "t1", username: "bob", password: "synthetic-password-123" });
    expect(session.getSnapshot().status).toBe("authenticated");
    expect(session.getSnapshot().principal?.username).toBe("bob");

    logoutAGate.resolve(new Response(null, { status: 204 }));
    await logoutAPromise;

    expect(session.getSnapshot().status).toBe("authenticated");
    expect(session.getSnapshot().principal?.username).toBe("bob");
  });

  it("still invalidates session when a 401 response body stalls or is malformed (FE02-V15)", async () => {
    const stalled401Stream = new ReadableStream<Uint8Array>({
      start() {
        // Never closes
      },
    });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/login")) return jsonRes({ access_token: "tok", token_type: "bearer", expires_in: 900 });
      if (url.endsWith("/me")) return jsonRes(makePrincipal("t1", "u1"));
      return new Response(stalled401Stream, {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch, timeoutMs: 50 });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch, timeoutMs: 50 });
    await session.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });

    await expect(mgmt.getCapabilities()).rejects.toBeInstanceOf(TransportError);
    // Invalidation happened immediately when 401 headers arrived, even though body stalled!
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("unauthorized_401");
  });

  it("expires session via deterministic clock, aborts active requests, and stops new ones (FE02-V16 / V19)", async () => {
    vi.useFakeTimers();
    let nowMs = 1_700_000_000_000;
    let activeAborted = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) return jsonRes({ access_token: "tok", token_type: "bearer", expires_in: 10 });
      if (url.endsWith("/me")) return jsonRes(makePrincipal("t1", "u1"));
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          activeAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          rej(err);
        });
      });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch, now: () => nowMs });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });

    const inFlight = mgmt.getCapabilities();
    const inFlightExpect = expect(inFlight).rejects.toBeInstanceOf(TransportError);
    nowMs += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);

    await inFlightExpect;
    expect(activeAborted).toBe(true);
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("expired");
    expect(() => session.authorizeRequest("management", "/mgmt/api/v1/platform/capabilities")).toThrow(
      TransportError,
    );
  });

  it("preserves active session on 403, 503, 504, public-discovery 401, and login 401 (FE02-V17 / V18)", async () => {
    let statusToReturn = 403;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        const body = JSON.parse(String(init?.body)) as { password: string };
        if (body.password === "wrong") return jsonRes({ error: { code: "http_error", message: "Invalid" } }, 401);
        return jsonRes({ access_token: "tok", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        if (statusToReturn === 503) return jsonRes({ code: "DEPENDENCY_UNAVAILABLE", message: "down", retryable: true }, 503);
        return jsonRes(makePrincipal("t1", "u1"));
      }
      if (url === "/mgmt/api/v1/platform/info") {
        return jsonRes({ detail: "unexpected public 401" }, 401);
      }
      return jsonRes({ code: "ERR", message: "err", retryable: statusToReturn >= 500 }, statusToReturn);
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });
    await session.login({ tenant_id: "t1", username: "u1", password: "synthetic-password-123" });

    statusToReturn = 403;
    await expect(mgmt.getCapabilities()).rejects.toMatchObject({ status: 403 });
    expect(session.getSnapshot().status).toBe("authenticated");

    statusToReturn = 503;
    await expect(mgmt.getCapabilities()).rejects.toMatchObject({ status: 503 });
    await expect(session.refreshPrincipal()).rejects.toMatchObject({ status: 503 });
    expect(session.getSnapshot().status).toBe("authenticated");

    statusToReturn = 504;
    await expect(mgmt.getCapabilities()).rejects.toMatchObject({ status: 504 });
    expect(session.getSnapshot().status).toBe("authenticated");

    // Public discovery 401 does not invalidate unrelated authenticated session
    await expect(mgmt.getPlatformInfo()).rejects.toMatchObject({ status: 401 });
    expect(session.getSnapshot().status).toBe("authenticated");

    // Failed login 401 does not invalidate unrelated authenticated session
    await expect(
      session.login({ tenant_id: "t1", username: "u1", password: "wrong" }),
    ).rejects.toMatchObject({ status: 401 });
    expect(session.getSnapshot().status).toBe("authenticated");
  });
});

describe("FE02-V21 / V40: Session-scoped TanStack Query isolation and zero credential persistence", () => {
  it("clears cache AND blocks late query/mutation writes from obsolete session epochs (FE02-V21)", async () => {
    let loginCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginCount += 1;
        return jsonRes({ access_token: `tok-${loginCount}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        const auth = new Headers(init?.headers).get("Authorization");
        return jsonRes(makePrincipal(auth === "Bearer tok-1" ? "tenant-a" : "tenant-b", auth === "Bearer tok-1" ? "alice" : "bob"));
      }
      return new Response(null, { status: 204 });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const queryCache = new SessionQueryCacheManager(session);

    const alice = await session.login({ tenant_id: "tenant-a", username: "alice", password: "synthetic-password-123" });
    const aliceEpoch = session.getSnapshot().epoch;
    const aliceKey = buildProtectedQueryKeyFromPrincipal("local-dev", aliceEpoch, alice, "management", "datasets");
    queryCache.client.setQueryData(aliceKey, { secret: "alice-tenant-data" });
    expect(queryCache.client.getQueryData(aliceKey)).toEqual({ secret: "alice-tenant-data" });

    // Switch account to Bob -> Alice's epoch is fenced and a fresh QueryClient is rotated in
    const bob = await session.login({ tenant_id: "tenant-b", username: "bob", password: "synthetic-password-123" });
    const bobEpoch = session.getSnapshot().epoch;
    expect(bobEpoch).toBeGreaterThan(aliceEpoch);
    expect(queryCache.client.getQueryData(aliceKey)).toBeUndefined();
    expect(queryCache.isEpochFenced(aliceEpoch)).toBe(true);

    // Late write / mutation callback from Alice's obsolete epoch MUST be blocked
    const bobKey = buildProtectedQueryKeyFromPrincipal("local-dev", bobEpoch, bob, "management", "datasets");
    queryCache.client.setQueryData(bobKey, { secret: "bob-tenant-data" });

    let lateMutationCallbackRan = false;
    queryCache.runIfEpochCurrent(aliceEpoch, (client) => {
      lateMutationCallbackRan = true;
      client.setQueryData(bobKey, { secret: "poisoned-by-alice" });
    });
    expect(lateMutationCallbackRan).toBe(false);
    expect(queryCache.client.getQueryData(bobKey)).toEqual({ secret: "bob-tenant-data" });

    // Token never appears in snapshot or query keys (FE02-V40)
    expect(JSON.stringify(session.getSnapshot())).not.toContain("tok-");
    expect(JSON.stringify(bobKey)).not.toContain("tok-");

    queryCache.dispose();
    session.dispose();
  });
});

describe("F01–F03 & F05 targeted session, streaming, epoch, and 401 safety regressions", () => {
  it("F01: blocks application login when Identity discovery is absent, failed, or conflicting, while allowing login when optional Gateway is unavailable", async () => {
    let loginPosts = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginPosts += 1;
        return jsonRes({ access_token: "tok-f01", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        return jsonRes(makePrincipal("t1", "alice"));
      }
      return new Response(null, { status: 204 });
    };

    const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl: mockFetch });

    // 1. Absent discovery -> rejected with zero credential submission
    await expect(
      runtime.sessionManager.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" }),
    ).rejects.toMatchObject({ errorCode: "IDENTITY_UNAVAILABLE" });
    expect(loginPosts).toBe(0);

    // 2. Failed Management discovery -> rejected with zero fallback POST
    runtime.sessionManager.markIdentityUnavailable("Management platform discovery failed");
    await expect(
      runtime.sessionManager.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" }),
    ).rejects.toMatchObject({ errorCode: "IDENTITY_UNAVAILABLE" });
    expect(loginPosts).toBe(0);

    // 3. Conflicting Management vs Gateway identity links -> clears links and blocks login
    const mgmtInfo: ManagementPlatformInfo = {
      service: "management",
      swagger_url: "/mgmt/docs",
      redoc_url: "/mgmt/redoc",
      openapi_url: "/mgmt/openapi.json",
      capabilities_url: "/mgmt/api/v1/platform/capabilities",
      identity: {
        login_url: "/mgmt/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "test",
    };
    const conflictingGw: PredictionPlatformInfo = {
      service: "prediction-gateway",
      swagger_url: "/gateway/docs",
      redoc_url: "/gateway/redoc",
      openapi_url: "/gateway/openapi.json",
      capabilities_url: "/gateway/api/v1/platform/capabilities",
      identity: {
        login_url: "/gateway/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "test",
    };
    expect(() => runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, conflictingGw)).toThrow(
      UrlResolutionError,
    );
    await expect(
      runtime.sessionManager.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" }),
    ).rejects.toMatchObject({ errorCode: "IDENTITY_UNAVAILABLE" });
    expect(loginPosts).toBe(0);

    // 4. Even standalone SessionManager refuses fallback once discovery reported an error
    const standalone = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    standalone.markIdentityUnavailable("Identity disabled");
    await expect(
      standalone.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" }),
    ).rejects.toMatchObject({ errorCode: "IDENTITY_UNAVAILABLE" });
    expect(loginPosts).toBe(0);
    standalone.dispose();

    // 5. Valid Management discovery succeeds even when optional Gateway is unavailable (predInfo=null)
    runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, null);
    const principal = await runtime.sessionManager.login({
      tenant_id: "t1",
      username: "alice",
      password: "synthetic-password-123",
    });
    expect(principal.username).toBe("alice");
    expect(loginPosts).toBe(1);
    runtime.dispose();
  });

  it("F01-A: prevents in-flight discovery-required login from publishing after discovery conflicts, revokes abandoned token, and preserves existing sessions", async () => {
    const mgmtInfo: ManagementPlatformInfo = {
      service: "management",
      swagger_url: "/mgmt/docs",
      redoc_url: "/mgmt/redoc",
      openapi_url: "/mgmt/openapi.json",
      capabilities_url: "/mgmt/api/v1/platform/capabilities",
      identity: {
        login_url: "/mgmt/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "test",
    };
    const conflictingGw: PredictionPlatformInfo = {
      service: "prediction-gateway",
      swagger_url: "/gateway/docs",
      redoc_url: "/gateway/redoc",
      openapi_url: "/gateway/openapi.json",
      capabilities_url: "/gateway/api/v1/platform/capabilities",
      identity: {
        login_url: "/gateway/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "test",
    };

    const mePending = deferred<Response>();
    const revokedTokens: string[] = [];
    let meCalled = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        return jsonRes({ access_token: "tok-abandoned-f01a", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        meCalled = true;
        return mePending.promise;
      }
      if (url.endsWith("/logout")) {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth) revokedTokens.push(auth);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    };

    const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl: mockFetch });

    // 1. Management Identity discovery succeeds
    runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, null);

    // 2. Login begins; POST /login returns token and GET /me remains pending
    const loginPromise = runtime.sessionManager.login({
      tenant_id: "t1",
      username: "alice",
      password: "synthetic-password-123",
    });
    const loginExpect = expect(loginPromise).rejects.toMatchObject({
      errorCode: "IDENTITY_UNAVAILABLE",
    });
    await vi.waitFor(() => {
      expect(meCalled).toBe(true);
    });

    // 3. Conflicting Gateway Identity discovery arrives while /me is still pending
    expect(() => runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, conflictingGw)).toThrow(
      UrlResolutionError,
    );

    // 4. Pending /me completes -> must NOT publish an authenticated session
    mePending.resolve(jsonRes(makePrincipal("t1", "alice")));
    await loginExpect;

    expect(runtime.sessionManager.getSnapshot().status).toBe("anonymous");
    expect(runtime.sessionManager.getSnapshot().principal).toBeNull();
    expect(revokedTokens).toEqual(["Bearer tok-abandoned-f01a"]);

    // 5. Also verify an already-established valid session is preserved if a later discovery conflict occurs
    const fastRuntime = createFrontendRuntime({
      origin: ORIGIN,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/login")) {
          return jsonRes({ access_token: "tok-established", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/me")) {
          return jsonRes(makePrincipal("t1", "alice"));
        }
        return new Response(null, { status: 204 });
      },
    });
    fastRuntime.sessionManager.applyIdentityDiscovery(mgmtInfo, null);
    await fastRuntime.sessionManager.login({
      tenant_id: "t1",
      username: "alice",
      password: "synthetic-password-123",
    });
    expect(fastRuntime.sessionManager.getSnapshot().status).toBe("authenticated");
    expect(() => fastRuntime.sessionManager.applyIdentityDiscovery(mgmtInfo, conflictingGw)).toThrow(
      UrlResolutionError,
    );
    expect(fastRuntime.sessionManager.getSnapshot().status).toBe("authenticated");
    expect(fastRuntime.sessionManager.getSnapshot().principal?.username).toBe("alice");

    runtime.dispose();
    fastRuntime.dispose();
  });

  it("F02-A: preserves native Fetch Response metadata, incremental streaming, post-header cancellation on logout/expiry/caller abort, and obsolete response rejection over real HTTP", async () => {
    const activeServerStreams = new Set<http.ServerResponse>();
    let serverCloses = 0;

    const server = http.createServer((req, res) => {
      if (req.url === "/mgmt/api/v1/identity/login" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body) as { username?: string };
          const ttl = parsed.username === "short_lived" ? 0.15 : 900;
          res.writeHead(200, { "Content-Type": "application/json", "X-Request-ID": "req-login" });
          res.end(
            JSON.stringify({
              access_token: `tok-${parsed.username ?? "user"}`,
              token_type: "bearer",
              expires_in: ttl,
            }),
          );
        });
        return;
      }
      if (req.url === "/mgmt/api/v1/identity/me") {
        res.writeHead(200, { "Content-Type": "application/json", "X-Request-ID": "req-me" });
        res.end(JSON.stringify(makePrincipal("t1", "alice")));
        return;
      }
      if (req.url === "/mgmt/api/v1/identity/logout") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/mgmt/api/v1/export") {
        activeServerStreams.add(res);
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Transfer-Encoding": "chunked",
          "X-Stream-Mode": "chunked",
        });
        res.write("chunk-1\n");
        req.on("close", () => {
          serverCloses += 1;
          activeServerStreams.delete(res);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseOrigin = `http://127.0.0.1:${port}`;
    const realOriginFetch: typeof fetch = (input, init) =>
      globalThis.fetch(new URL(String(input), baseOrigin), init);

    try {
      const session = new SessionManager({ origin: baseOrigin, fetchImpl: realOriginFetch });
      const authClient = new AuthClient("/mgmt/api/v1", undefined, { sessionManager: session });

      // 1. Native Response metadata preserved + incremental streaming + session logout cancels stream
      await authClient.login({
        tenant_id: "t1",
        username: "alice",
        password: "synthetic-password-123",
      });
      const res1 = await authClient.authorizedFetch("/export");
      expect(res1.url).toBe(`${baseOrigin}/mgmt/api/v1/export`);
      expect(res1.type).toBe("basic");
      expect(res1.headers.get("X-Stream-Mode")).toBe("chunked");

      const reader1 = res1.body!.getReader();
      const first1 = await reader1.read();
      expect(first1.done).toBe(false);
      expect(new TextDecoder().decode(first1.value)).toBe("chunk-1\n");

      const readAfterLogout = expect(reader1.read()).rejects.toThrow();
      await authClient.logout();
      await readAfterLogout;

      // 2. Caller abort after headers terminates active stream consumption
      await authClient.login({
        tenant_id: "t1",
        username: "alice",
        password: "synthetic-password-123",
      });
      const callerAbort = new AbortController();
      const res2 = await authClient.authorizedFetch("/export", { signal: callerAbort.signal });
      expect(res2.url).toBe(`${baseOrigin}/mgmt/api/v1/export`);
      const reader2 = res2.body!.getReader();
      const first2 = await reader2.read();
      expect(new TextDecoder().decode(first2.value)).toBe("chunk-1\n");

      const readAfterCallerAbort = expect(reader2.read()).rejects.toThrow();
      callerAbort.abort();
      await readAfterCallerAbort;
      await authClient.logout();

      // 3. Session expiration after headers terminates active stream consumption
      await authClient.login({
        tenant_id: "t1",
        username: "short_lived",
        password: "synthetic-password-123",
      });
      const res3 = await authClient.authorizedFetch("/export");
      const reader3 = res3.body!.getReader();
      const first3 = await reader3.read();
      expect(new TextDecoder().decode(first3.value)).toBe("chunk-1\n");

      await expect(reader3.read()).rejects.toThrow();
      expect(session.getSnapshot().lastInvalidationReason).toBe("expired");
      expect(serverCloses).toBeGreaterThanOrEqual(1);

      authClient.dispose();
      session.dispose();

      // 4. Obsolete-session response arriving after logout is never returned to caller
      const delayedObsolete = deferred<Response>();
      const obsoleteSession = new SessionManager({
        origin: ORIGIN,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/login")) {
            return jsonRes({ access_token: "tok-obs-raw", token_type: "bearer", expires_in: 900 });
          }
          if (url.endsWith("/me")) {
            return jsonRes(makePrincipal("t1", "alice"));
          }
          if (url.endsWith("/logout")) {
            return new Response(null, { status: 204 });
          }
          return delayedObsolete.promise;
        },
      });
      await obsoleteSession.login({
        tenant_id: "t1",
        username: "alice",
        password: "synthetic-password-123",
      });
      const pendingRaw = obsoleteSession.authorizedRawFetch("management", "/mgmt/api/v1/export");
      const pendingExpect = expect(pendingRaw).rejects.toMatchObject({
        kind: "aborted",
        errorCode: "SESSION_SUPERSEDED",
      });
      await obsoleteSession.logout();
      let obsoleteBodyCancelled = false;
      delayedObsolete.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              obsoleteBodyCancelled = true;
            },
          }),
          { status: 200, headers: { "X-Request-ID": "req-obsolete" } },
        ),
      );
      await pendingExpect;
      expect(obsoleteBodyCancelled).toBe(true);
      obsoleteSession.dispose();
    } finally {
      for (const s of activeServerStreams) {
        s.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("F03-A: replaces mounted query observers on epoch rotation so delayed Account A responses cannot populate Account B", async () => {
    const delayedAlice = deferred<Response>();
    let loginSeq = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginSeq += 1;
        return jsonRes({ access_token: `tok-obs-${loginSeq}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        const auth = new Headers(init?.headers).get("Authorization");
        return jsonRes(
          makePrincipal(
            auth === "Bearer tok-obs-1" ? "tenant-a" : "tenant-b",
            auth === "Bearer tok-obs-1" ? "alice" : "bob",
          ),
        );
      }
      if (url.endsWith("/logout")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/datasets")) {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer tok-obs-1") {
          return delayedAlice.promise;
        }
        return jsonRes({ items: [{ dataset_id: "bob-ds" }], limit: 25, offset: 0, next_offset: null });
      }
      return new Response(null, { status: 404 });
    };

    const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl: mockFetch });
    runtime.sessionManager.applyIdentityDiscovery({
      service: "management",
      swagger_url: "/mgmt/docs",
      redoc_url: "/mgmt/redoc",
      openapi_url: "/mgmt/openapi.json",
      capabilities_url: "/mgmt/api/v1/platform/capabilities",
      identity: {
        login_url: "/mgmt/api/v1/identity/login",
        me_url: "/mgmt/api/v1/identity/me",
        logout_url: "/mgmt/api/v1/identity/logout",
      },
      sign_in: "test",
    });

    const alice = await runtime.sessionManager.login({
      tenant_id: "tenant-a",
      username: "alice",
      password: "synthetic-password-123",
    });
    const aliceSnap = runtime.queryCache.getSnapshot();
    expect(aliceSnap.epoch).toBe(runtime.sessionManager.getSnapshot().epoch);

    const aliceObserved: unknown[] = [];
    const aliceKey = buildProtectedQueryKeyFromPrincipal("local-dev", aliceSnap.epoch, alice, "management", "datasets");
    const aliceObserver = new QueryObserver(aliceSnap.client, {
      queryKey: aliceKey,
      queryFn: ({ signal }) => runtime.managementClient.listDatasets({}, { signal }),
    });
    const unsubAlice = aliceObserver.subscribe((res) => {
      if (res.data) aliceObserved.push(res.data);
    });

    // Switch accounts to Bob while Alice's request is still pending
    const bob = await runtime.sessionManager.login({
      tenant_id: "tenant-b",
      username: "bob",
      password: "synthetic-password-123",
    });
    // Epoch-keyed boundary unmounts old observer and mounts fresh observer on new QueryClient
    unsubAlice();
    const bobSnap = runtime.queryCache.getSnapshot();
    expect(bobSnap.epoch).toBeGreaterThan(aliceSnap.epoch);
    expect(bobSnap.client).not.toBe(aliceSnap.client);

    const bobObserved = deferred<unknown>();
    const bobKey = buildProtectedQueryKeyFromPrincipal("local-dev", bobSnap.epoch, bob, "management", "datasets");
    const bobObserver = new QueryObserver(bobSnap.client, {
      queryKey: bobKey,
      queryFn: ({ signal }) => runtime.managementClient.listDatasets({}, { signal }),
    });
    const unsubBob = bobObserver.subscribe((res) => {
      if (res.data) bobObserved.resolve(res.data);
    });

    // Resolve Alice's delayed response AFTER Bob is active
    delayedAlice.resolve(
      jsonRes({ items: [{ dataset_id: "alice-secret-ds" }], limit: 25, offset: 0, next_offset: null }),
    );
    const bobData = (await bobObserved.promise) as { data: { items: Array<{ dataset_id: string }> } };

    expect(bobData.data.items).toEqual([{ dataset_id: "bob-ds" }]);
    expect(bobSnap.client.getQueryData(aliceKey)).toBeUndefined();
    expect(aliceObserved).toHaveLength(0);

    unsubBob();
    runtime.dispose();
  });

  it("F03-B & F03-C: validates refreshPrincipal identity, permits permission changes, rejects stale refreshes, and fences async invalidations", async () => {
    let meMode: "initial" | "perm-change" | "wrong-tenant" | "wrong-user" | "delayed-stale" = "initial";
    let delayedStaleMe: Deferred<Response> | null = null;
    let loginCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        loginCount += 1;
        return jsonRes({ access_token: `tok-r-${loginCount}`, token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/logout")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/me")) {
        if (meMode === "initial") {
          const auth = new Headers(init?.headers).get("Authorization");
          return jsonRes(
            auth === "Bearer tok-r-1"
              ? { user_id: "u-alice", tenant_id: "tenant-a", username: "alice", permissions: ["ml.predict"] }
              : { user_id: "u-bob", tenant_id: "tenant-b", username: "bob", permissions: ["ml.train"] },
          );
        }
        if (meMode === "perm-change") {
          return jsonRes({
            user_id: "u-alice",
            tenant_id: "tenant-a",
            username: "alice",
            permissions: ["ml.predict", "ml.dataset.read"],
          });
        }
        if (meMode === "wrong-tenant") {
          return jsonRes({
            user_id: "u-bob",
            tenant_id: "tenant-a",
            username: "bob",
            permissions: ["ml.train"],
          });
        }
        if (meMode === "wrong-user") {
          return jsonRes({
            user_id: "u-impostor",
            tenant_id: "tenant-b",
            username: "impostor",
            permissions: ["ml.admin"],
          });
        }
        delayedStaleMe = deferred<Response>();
        return delayedStaleMe.promise;
      }
      return new Response(null, { status: 404 });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const queryCache = new SessionQueryCacheManager(session);

    await session.login({ tenant_id: "tenant-a", username: "alice", password: "synthetic-password-123" });
    const epoch1 = session.getSnapshot().epoch;

    // Legitimate permission change under same tenant_id + user_id succeeds
    meMode = "perm-change";
    const refreshed = await session.refreshPrincipal();
    expect(refreshed.permissions).toEqual(["ml.predict", "ml.dataset.read"]);
    expect(session.getSnapshot().epoch).toBe(epoch1);

    // Stale refresh cancelled by account switch rejects cleanly and cannot publish obsolete principal
    meMode = "delayed-stale";
    const staleRefresh = session.refreshPrincipal();
    const staleExpect = expect(staleRefresh).rejects.toMatchObject({ kind: "aborted" });
    meMode = "initial";
    await session.login({ tenant_id: "tenant-b", username: "bob", password: "synthetic-password-123" });
    const epoch2 = session.getSnapshot().epoch;
    delayedStaleMe!.resolve(
      jsonRes({ user_id: "u-alice", tenant_id: "tenant-a", username: "alice", permissions: ["ml.predict"] }),
    );
    await staleExpect;
    expect(session.getSnapshot().principal?.user_id).toBe("u-bob");

    // Even if a response finishes reading right as the session ends, refreshPrincipal rejects with SESSION_SUPERSEDED
    const racingSession = new SessionManager({
      origin: ORIGIN,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/login")) {
          return jsonRes({ access_token: "tok-race", token_type: "bearer", expires_in: 900 });
        }
        if (url.endsWith("/logout")) {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/me") && racingSession.getSnapshot().status === "authenticated") {
          const res = jsonRes({
            user_id: "u-race",
            tenant_id: "tenant-r",
            username: "racer",
            permissions: ["ml.predict"],
          });
          // Trigger logout after fetchJson's finally detaches abort listeners, right before refreshPrincipal resumes
          const origText = res.text.bind(res);
          res.text = async () => {
            const txt = await origText();
            queueMicrotask(() => {
              queueMicrotask(() => {
                queueMicrotask(() => {
                  void racingSession.logout();
                });
              });
            });
            return txt;
          };
          return res;
        }
        return jsonRes({
          user_id: "u-race",
          tenant_id: "tenant-r",
          username: "racer",
          permissions: ["ml.predict"],
        });
      },
    });
    await racingSession.login({ tenant_id: "tenant-r", username: "racer", password: "synthetic-password-123" });
    await expect(racingSession.refreshPrincipal()).rejects.toMatchObject({
      kind: "aborted",
      errorCode: "SESSION_SUPERSEDED",
    });
    expect(racingSession.getSnapshot().principal).toBeNull();
    racingSession.dispose();

    // F03-C: Epoch-fenced callback from epoch1 does not touch epoch2's QueryClient
    let invalidatedEpoch2 = false;
    queryCache.runIfEpochCurrent(epoch1, () => {
      invalidatedEpoch2 = true;
    });
    expect(invalidatedEpoch2).toBe(false);
    expect(queryCache.activeEpoch).toBe(epoch2);

    // Tenant mismatch under active session tears down safely instead of silently switching principal
    meMode = "wrong-tenant";
    await expect(session.refreshPrincipal()).rejects.toMatchObject({
      kind: "invalid_response",
      errorCode: "TENANT_MISMATCH",
    });
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("identity_mismatch");

    // Same-tenant user_id mismatch also tears down safely
    meMode = "initial";
    await session.login({ tenant_id: "tenant-b", username: "bob", password: "synthetic-password-123" });
    meMode = "wrong-user";
    await expect(session.refreshPrincipal()).rejects.toMatchObject({
      kind: "invalid_response",
      errorCode: "PRINCIPAL_IDENTITY_MISMATCH",
    });
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("identity_mismatch");

    queryCache.dispose();
    session.dispose();
  });

  it("F05: preserves observed HTTP 401 status and X-Request-ID when early invalidation interrupts a stalled or malformed error body", async () => {
    let bodyMode: "stalled" | "malformed" = "stalled";

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/login")) {
        return jsonRes({ access_token: "tok-401", token_type: "bearer", expires_in: 900 });
      }
      if (url.endsWith("/me")) {
        return jsonRes(makePrincipal("t1", "alice"));
      }
      if (bodyMode === "stalled") {
        const stalled = new ReadableStream<Uint8Array>({
          start() {
            // Never closes or emits
          },
        });
        return new Response(stalled, {
          status: 401,
          headers: { "Content-Type": "application/json", "X-Request-ID": "req-401-stalled" },
        });
      }
      return new Response("{malformed-json", {
        status: 401,
        headers: { "Content-Type": "application/json", "X-Request-ID": "req-401-malformed" },
      });
    };

    const session = new SessionManager({ origin: ORIGIN, fetchImpl: mockFetch });
    const mgmt = new ManagementApiClient({ origin: ORIGIN, sessionManager: session, fetchImpl: mockFetch });

    // Stalled 401 body: immediately invalidates AND preserves status 401 + X-Request-ID
    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });
    let stalledErr: unknown;
    try {
      await mgmt.getCapabilities();
    } catch (e) {
      stalledErr = e;
    }
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(session.getSnapshot().lastInvalidationReason).toBe("unauthorized_401");
    expect(stalledErr).toBeInstanceOf(TransportError);
    expect(stalledErr).toMatchObject({
      kind: "http_error",
      status: 401,
      requestId: "req-401-stalled",
    });
    const normalizedStalled = normalizeApiFailure(stalledErr, { service: "management", operationKind: "read" });
    expect(normalizedStalled.status).toBe(401);
    expect(normalizedStalled.requestId).toBe("req-401-stalled");
    expect(normalizedStalled.causeKind).toBe("http_error");
    expect(normalizedStalled.outcome).toBe("rejected");

    // Malformed 401 body: invalidates AND preserves status 401 + X-Request-ID
    bodyMode = "malformed";
    await session.login({ tenant_id: "t1", username: "alice", password: "synthetic-password-123" });
    let malformedErr: unknown;
    try {
      await mgmt.getCapabilities();
    } catch (e) {
      malformedErr = e;
    }
    expect(session.getSnapshot().status).toBe("anonymous");
    expect(malformedErr).toMatchObject({
      kind: "http_error",
      status: 401,
      requestId: "req-401-malformed",
    });
    const normalizedMalformed = normalizeApiFailure(malformedErr, { service: "management", operationKind: "read" });
    expect(normalizedMalformed.status).toBe(401);
    expect(normalizedMalformed.requestId).toBe("req-401-malformed");

    session.dispose();
  });
});
