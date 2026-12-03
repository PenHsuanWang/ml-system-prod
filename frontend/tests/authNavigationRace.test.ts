/**
 * F10 behavioral async race verification tests for session-coupled navigation.
 *
 * Exercises the exact AuthNavigationController wired into App.tsx together with a real
 * SessionManager and controlled deferred fetch responses across all six F10 race scenarios.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../src/api/config";
import { AuthNavigationController } from "../src/shared/auth/authNavigation";
import { DEFAULT_UI_FALLBACK_ROUTE } from "../src/shared/auth/returnTo";
import { SessionManager, type ManagementPlatformInfo } from "../src/shared/auth/sessionManager";

const ORIGIN = "http://127.0.0.1:8080";

const MGMT_DISCOVERY: ManagementPlatformInfo = {
  service: "management",
  identity: {
    login_url: "/mgmt/api/v1/identity/login",
    me_url: "/mgmt/api/v1/identity/me",
    logout_url: "/mgmt/api/v1/identity/logout",
  },
  capabilities_url: "/mgmt/api/v1/capabilities",
  openapi_url: "/mgmt/openapi.json",
  swagger_url: "/mgmt/docs",
  redoc_url: "/mgmt/redoc",
  sign_in: "POST /mgmt/api/v1/identity/login",
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req-race-test" },
  });
}

function createHarness(options: {
  initialFullPath: string;
  fetchImpl: typeof fetch;
}) {
  const sessionManager = new SessionManager({
    config: DEFAULT_PUBLIC_SERVICES_CONFIG,
    origin: ORIGIN,
    fetchImpl: options.fetchImpl,
    requireDiscoveredIdentity: true,
  });
  sessionManager.applyIdentityDiscovery(MGMT_DISCOVERY);

  let currentFullPath = options.initialFullPath;
  const navigationLog: Array<{ to: string; replace: boolean }> = [];

  const authNav = new AuthNavigationController({
    initialFullPath: currentFullPath,
    initialAuthStatus: sessionManager.getSnapshot().status,
    config: DEFAULT_PUBLIC_SERVICES_CONFIG,
    origin: ORIGIN,
  });

  // Mirror App.tsx's reactive effect syncing SessionManager status and router location.
  sessionManager.subscribe((snapshot) => {
    authNav.sync(currentFullPath, snapshot.status);
  });

  const navigate = (to: string, opts: { replace?: boolean } = {}) => {
    currentFullPath = to;
    navigationLog.push({ to, replace: Boolean(opts.replace) });
    authNav.sync(currentFullPath, sessionManager.getSnapshot().status);
  };

  /** Simulate a browser Back/Forward (`popstate`) event changing the URL asynchronously. */
  const popStateTo = (fullPath: string, opts: { skipSync?: boolean } = {}) => {
    currentFullPath = fullPath;
    if (!opts.skipSync) {
      authNav.sync(currentFullPath, sessionManager.getSnapshot().status);
    }
  };

  /** Execute the exact App.tsx handleSignIn coordination sequence. */
  const signIn = async (tenantId: string, username: string, password: string) => {
    const actionSeq = authNav.beginSignIn();
    try {
      await sessionManager.login(
        { tenant_id: tenantId, username, password },
        { requireDiscoveredIdentity: true },
      );
      const postLogin = sessionManager.getSnapshot();
      const resolution = authNav.completeSignIn(actionSeq, postLogin.status, currentFullPath);
      if (resolution === null) {
        return { outcome: "fenced" as const, resolution: null };
      }
      if (resolution.shouldNavigate) {
        navigate(resolution.target, { replace: true });
      }
      return { outcome: "completed" as const, resolution };
    } catch (error) {
      if (!authNav.isCurrentAction(actionSeq)) {
        return { outcome: "fenced_error" as const, error };
      }
      return { outcome: "error" as const, error };
    }
  };

  /** Execute the exact App.tsx handleSignOut coordination sequence. */
  const signOut = async () => {
    const qIdx = currentFullPath.indexOf("?");
    const pathname = qIdx === -1 ? currentFullPath : currentFullPath.slice(0, qIdx);
    const plan = authNav.beginSignOut(pathname, currentFullPath);
    if (plan.shouldNavigate) {
      navigate(plan.postLogoutPath, { replace: true });
    }
    await sessionManager.logout();
    return plan;
  };

  return {
    sessionManager,
    authNav,
    navigate,
    popStateTo,
    signIn,
    signOut,
    navigationLog,
    getCurrentFullPath: () => currentFullPath,
  };
}

function makeStandardFetch(opts: {
  onLogin?: (body: { tenant_id: string; username: string }) => Promise<Response> | Response;
  onLogout?: () => Promise<Response> | Response;
} = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/identity/login")) {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        tenant_id: string;
        username: string;
      };
      if (opts.onLogin) {
        return await opts.onLogin(parsed);
      }
      return jsonResponse({
        access_token: `tok-${parsed.username}`,
        token_type: "bearer",
        expires_in: 3600,
      });
    }
    if (url.endsWith("/identity/me")) {
      const authHeader = new Headers(init?.headers).get("Authorization") ?? "";
      const username = authHeader.replace("Bearer tok-", "") || "user_a";
      return jsonResponse({
        user_id: `uid-${username}`,
        tenant_id: "tenant-alpha",
        username,
        permissions: ["prediction:read"],
      });
    }
    if (url.endsWith("/identity/logout")) {
      if (opts.onLogout) {
        return await opts.onLogout();
      }
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected URL in race harness: ${url}`);
  }) as typeof fetch;
}

describe("F10: Session-coupled navigation async race verification", () => {
  it("Scenario 1: explicit logout sanitizes resource paths and respects immediate post-logout navigation", async () => {
    const logoutDeferred = createDeferred<Response>();
    const harness = createHarness({
      initialFullPath: "/portal/endpoints/synthetic-mlp",
      fetchImpl: makeStandardFetch({
        onLogout: () => logoutDeferred.promise,
      }),
    });

    const firstSignIn = await harness.signIn("tenant-alpha", "user_a", "pw");
    expect(firstSignIn.outcome).toBe("completed");
    expect(harness.getCurrentFullPath()).toBe("/portal/endpoints/synthetic-mlp");
    expect(harness.authNav.getSnapshot().restoredRoute).toBe("/portal/endpoints/synthetic-mlp");

    // Start explicit logout -> immediately sanitized to "/" with no restored/pending returnTo
    const signOutPromise = harness.signOut();
    expect(harness.getCurrentFullPath()).toBe("/");
    expect(harness.authNav.getSnapshot()).toEqual({
      pendingReturnTo: null,
      restoredRoute: null,
    });

    // Even if an unbatched intermediate render reports the pre-logout path while signing-out,
    // Account A's resource path must NOT be captured as pendingReturnTo.
    harness.authNav.sync("/portal/endpoints/synthetic-mlp", "signing-out");
    expect(harness.authNav.getSnapshot().pendingReturnTo).toBeNull();
    harness.authNav.sync("/", "signing-out");

    // User immediately navigates to a fresh deep link (/operations) while logout is still in flight
    harness.popStateTo("/operations");
    logoutDeferred.resolve(new Response(null, { status: 204 }));
    await signOutPromise;

    expect(harness.sessionManager.getSnapshot().status).toBe("anonymous");
    expect(harness.authNav.getSnapshot().pendingReturnTo).toBe("/operations");

    // Subsequent login honors the intentional post-logout navigation to /operations
    const secondSignIn = await harness.signIn("tenant-alpha", "user_b", "pw");
    expect(secondSignIn.outcome).toBe("completed");
    expect(harness.getCurrentFullPath()).toBe("/operations");
    expect(harness.authNav.getSnapshot().restoredRoute).toBe("/operations");
  });

  it("Scenario 2A (confirmed race fix): browser Back to an unsafe URL while login is pending replaces it with / after login", async () => {
    const loginDeferred = createDeferred<Response>();
    const harness = createHarness({
      initialFullPath: "/",
      fetchImpl: makeStandardFetch({
        onLogin: () => loginDeferred.promise,
      }),
    });

    const loginPromise = harness.signIn("tenant-alpha", "user_a", "pw");
    expect(harness.sessionManager.getSnapshot().status).toBe("authenticating");

    // While login is in-flight, user presses Browser Back onto an unsafe URL (?token=secret)
    harness.popStateTo("/portal?token=secret");

    loginDeferred.resolve(
      jsonResponse({
        access_token: "tok-user_a",
        token_type: "bearer",
        expires_in: 3600,
      }),
    );

    const result = await loginPromise;
    expect(result.outcome).toBe("completed");
    expect(result.resolution?.replacedUnsafeLocation).toBe(true);
    expect(result.resolution?.target).toBe(DEFAULT_UI_FALLBACK_ROUTE);
    // Unsafe URL MUST NOT remain active in browser History after sign-in completes
    expect(harness.getCurrentFullPath()).toBe("/");
    expect(harness.authNav.getSnapshot().restoredRoute).toBeNull();
  });

  it("Scenario 2B & 2C (confirmed race fix): browser Back during pending login honors live route and catches pre-flush unsafe popstate", async () => {
    // 2B: Started login on deep link, pressed Back to /operations while login was in-flight
    const loginDeferred1 = createDeferred<Response>();
    const harness1 = createHarness({
      initialFullPath: "/portal/endpoints/synthetic-mlp",
      fetchImpl: makeStandardFetch({ onLogin: () => loginDeferred1.promise }),
    });
    expect(harness1.authNav.getSnapshot().pendingReturnTo).toBe("/portal/endpoints/synthetic-mlp");

    const loginPromise1 = harness1.signIn("tenant-alpha", "user_a", "pw");
    harness1.popStateTo("/operations");

    loginDeferred1.resolve(
      jsonResponse({ access_token: "tok-user_a", token_type: "bearer", expires_in: 3600 }),
    );
    const res1 = await loginPromise1;
    expect(res1.outcome).toBe("completed");
    // Must land on live /operations rather than snapping back to stale /portal/endpoints/synthetic-mlp
    expect(harness1.getCurrentFullPath()).toBe("/operations");
    expect(harness1.authNav.getSnapshot().restoredRoute).toBe("/operations");

    // 2C: Late popstate to /?constructor=1 right before React effect flushes (skipSync=true)
    const loginDeferred2 = createDeferred<Response>();
    const harness2 = createHarness({
      initialFullPath: "/",
      fetchImpl: makeStandardFetch({ onLogin: () => loginDeferred2.promise }),
    });
    const loginPromise2 = harness2.signIn("tenant-alpha", "user_a", "pw");
    harness2.popStateTo("/?constructor=1", { skipSync: true });

    loginDeferred2.resolve(
      jsonResponse({ access_token: "tok-user_a", token_type: "bearer", expires_in: 3600 }),
    );
    const res2 = await loginPromise2;
    expect(res2.outcome).toBe("completed");
    expect(res2.resolution?.replacedUnsafeLocation).toBe(true);
    expect(harness2.getCurrentFullPath()).toBe("/");
  });

  it("Scenario 3: unexpected session expiry (401) captures route, then updates when user navigates to a new deep link", async () => {
    const harness = createHarness({
      initialFullPath: "/portal/endpoints/synthetic-mlp",
      fetchImpl: makeStandardFetch(),
    });

    await harness.signIn("tenant-alpha", "user_a", "pw");
    expect(harness.authNav.getSnapshot().restoredRoute).toBe("/portal/endpoints/synthetic-mlp");

    // Trigger genuine 401 session invalidation via SessionManager authorization observer
    const authCtx = harness.sessionManager.authorizeRequest(
      "prediction",
      "/gateway/api/v1/prediction/endpoints",
    );
    authCtx.onStatusObserved(401, new Headers());

    expect(harness.sessionManager.getSnapshot().status).toBe("anonymous");
    expect(harness.sessionManager.getSnapshot().lastInvalidationReason).toBe("unauthorized_401");
    expect(harness.authNav.getSnapshot()).toEqual({
      pendingReturnTo: "/portal/endpoints/synthetic-mlp",
      restoredRoute: null,
    });

    // User navigates to a new valid deep link before re-signing in
    harness.popStateTo("/operations");
    expect(harness.authNav.getSnapshot().pendingReturnTo).toBe("/operations");

    const relogin = await harness.signIn("tenant-alpha", "user_a", "pw");
    expect(relogin.outcome).toBe("completed");
    expect(harness.getCurrentFullPath()).toBe("/operations");
    expect(harness.authNav.getSnapshot().restoredRoute).toBe("/operations");
  });

  it("Scenario 4: consecutive account switches leak zero query params, resource IDs, or restoredRoute banners", async () => {
    const harness = createHarness({
      initialFullPath: "/spike?endpoint=synthetic-mlp",
      fetchImpl: makeStandardFetch(),
    });

    // Account A signs in on /spike?endpoint=synthetic-mlp
    await harness.signIn("tenant-alpha", "user_a", "pw");
    expect(harness.sessionManager.getSnapshot().principal?.username).toBe("user_a");
    expect(harness.getCurrentFullPath()).toBe("/spike?endpoint=synthetic-mlp");

    // Account A signs out -> query parameter stripped, static /spike kept, no pendingReturnTo
    await harness.signOut();
    expect(harness.getCurrentFullPath()).toBe("/spike");
    expect(harness.authNav.getSnapshot()).toEqual({
      pendingReturnTo: null,
      restoredRoute: null,
    });

    // Account B signs in immediately -> stays on clean /spike with zero Account A context
    const bLogin = await harness.signIn("tenant-alpha", "user_b", "pw");
    expect(bLogin.outcome).toBe("completed");
    expect(harness.sessionManager.getSnapshot().principal?.username).toBe("user_b");
    expect(harness.getCurrentFullPath()).toBe("/spike");
    expect(harness.authNav.getSnapshot().restoredRoute).toBeNull();
  });

  it("Scenario 5: delayed authentication responses after a newer logout or login are fenced cleanly", async () => {
    // 5A: Slow Login 1 superseded by explicit logout before Login 1 completes
    const login1Deferred = createDeferred<Response>();
    const harnessA = createHarness({
      initialFullPath: "/operations",
      fetchImpl: makeStandardFetch({
        onLogin: () => login1Deferred.promise,
      }),
    });

    const slowLogin = harnessA.signIn("tenant-alpha", "user_a", "pw");
    expect(harnessA.sessionManager.getSnapshot().status).toBe("authenticating");

    await harnessA.signOut();
    expect(harnessA.sessionManager.getSnapshot().status).toBe("anonymous");

    // Delayed response for Login 1 arrives AFTER logout
    login1Deferred.resolve(
      jsonResponse({ access_token: "tok-user_a", token_type: "bearer", expires_in: 3600 }),
    );
    const slowLoginResult = await slowLogin;
    expect(slowLoginResult.outcome).toBe("fenced_error");
    expect(harnessA.sessionManager.getSnapshot().status).toBe("anonymous");
    expect(harnessA.sessionManager.getSnapshot().principal).toBeNull();

    // 5B: Slow Login 1 (user_a) superseded by fast Login 2 (user_b)
    const userADeferred = createDeferred<Response>();
    const harnessB = createHarness({
      initialFullPath: "/operations",
      fetchImpl: makeStandardFetch({
        onLogin: (body) => {
          if (body.username === "user_a") {
            return userADeferred.promise;
          }
          return jsonResponse({
            access_token: `tok-${body.username}`,
            token_type: "bearer",
            expires_in: 3600,
          });
        },
      }),
    });

    const slowUserA = harnessB.signIn("tenant-alpha", "user_a", "pw");
    const fastUserB = await harnessB.signIn("tenant-alpha", "user_b", "pw");
    expect(fastUserB.outcome).toBe("completed");
    expect(harnessB.sessionManager.getSnapshot().principal?.username).toBe("user_b");

    // Resolve slow User A login late -> must be fenced and NEVER overwrite User B's session or route
    userADeferred.resolve(
      jsonResponse({ access_token: "tok-user_a", token_type: "bearer", expires_in: 3600 }),
    );
    const slowResultA = await slowUserA;
    expect(slowResultA.outcome).toBe("fenced_error");
    expect(harnessB.sessionManager.getSnapshot().principal?.username).toBe("user_b");
    expect(harnessB.getCurrentFullPath()).toBe("/operations");
  });

  it("Scenario 6: rejected, planned, prototype-key, and malformed return-to destinations never throw and always fall back to /", async () => {
    for (const unsafeUrl of [
      "/?constructor=1",
      "/?toString=1",
      "/?__proto__=1",
      "/portal?token=secret",
      "/studio/training/recipes",
      "/portal/endpoints/:endpointId",
      "/portal/endpoints/INVALID_ID",
      "/mgmt/api/v1/datasets",
    ]) {
      const harness = createHarness({
        initialFullPath: unsafeUrl,
        fetchImpl: makeStandardFetch(),
      });
      expect(harness.authNav.getSnapshot().pendingReturnTo).toBeNull();
      const result = await harness.signIn("tenant-alpha", "user_a", "pw");
      expect(result.outcome).toBe("completed");
      expect(result.resolution?.replacedUnsafeLocation).toBe(true);
      expect(harness.getCurrentFullPath()).toBe("/");
      expect(harness.authNav.getSnapshot().restoredRoute).toBeNull();
    }
  });
});
