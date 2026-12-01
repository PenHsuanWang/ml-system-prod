import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthClient } from "../auth-client";
import { ManagementApiClient } from "../src/api/management/client";
import { PredictionApiClient } from "../src/api/prediction/client";
import { TransportError } from "../src/api/transport/httpClient";
import { UrlResolutionError } from "../src/api/transport/urlResolver";
import {
  SessionManager,
  validateIdentityDiscovery,
  type ManagementPlatformInfo,
  type PredictionPlatformInfo,
} from "../src/shared/auth/sessionManager";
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
