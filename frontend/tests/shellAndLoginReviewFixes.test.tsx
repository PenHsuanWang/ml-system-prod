/**
 * Deterministic interactive regression suite for UX-PR02 independent review findings
 * UX02-F01, UX02-F02, UX02-F03, UX02-F04, and UX02-F07.
 *
 * Exercises mounted React StrictMode components, real AuthNavigationController, real
 * SessionManager, real CapabilitiesProvider, deferred HTTP promises, and exact invocation counts.
 */

import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "../src/app/App";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import type { SessionSnapshot } from "../src/shared/auth/sessionManager";
import type { CapabilityLoadState, ValidatedCapability } from "../src/shared/capabilities/capabilities";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import { AppShell } from "../src/shared/ui/AppShell";
import {
  installReactStrictModeDom,
  TestElement,
  TestEvent,
  type TestNode,
} from "./helpers/reactStrictModeDom";

const ORIGIN = "https://ml.example.test";

const MGMT_INFO = {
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
};

const GW_INFO = {
  service: "prediction-gateway",
  swagger_url: "/gateway/docs",
  redoc_url: "/gateway/redoc",
  openapi_url: "/gateway/openapi.json",
  capabilities_url: "/gateway/api/v1/platform/capabilities",
  identity: MGMT_INFO.identity,
};

function jsonRes(body: unknown, status = 200, requestId = "req-fix-01"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function makeFailure(overrides: Partial<ApiFailure> = {}): ApiFailure {
  return {
    service: "management",
    status: 503,
    code: "IDENTITY_UNAVAILABLE",
    message: "Service or backing dependency is temporarily unavailable.",
    requestId: "req-err-1",
    retryable: true,
    retryAfterSeconds: null,
    outcome: "unavailable",
    isCursorError: false,
    causeKind: "http_error",
    ...overrides,
  };
}

const EMPTY_CAP: CapabilityLoadState = { status: "empty", items: [], requestId: "req-empty" };

function makeCap(id: string, url: string, method: "GET" | "POST" = "GET"): ValidatedCapability {
  return { id, url, method, description: `Capability ${id}`, known: true, exposedInProxy: true };
}

function makeSession(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    status: "authenticated",
    epoch: 1,
    principal: {
      tenant_id: "tenant-alpha",
      user_id: "u-01",
      username: "alex.chen",
      permissions: ["ml:dataset:read", "ml:train", "ml:predict"],
    },
    identityLinks: {
      loginUrl: MGMT_INFO.identity.login_url,
      meUrl: MGMT_INFO.identity.me_url,
      logoutUrl: MGMT_INFO.identity.logout_url,
    },
    identityDiscoveryError: null,
    expiresAtMs: null,
    lastInvalidationReason: null,
    lastLogoutOutcome: null,
    ...overrides,
  };
}

function walk(node: TestNode, visit: (el: TestElement) => void): void {
  if (node.nodeType === 1) {
    const el = node as TestElement;
    visit(el);
    for (const child of el.childNodes) {
      walk(child, visit);
    }
  }
}

function byTestId(root: TestElement, id: string): TestElement | undefined {
  let found: TestElement | undefined;
  walk(root, (el) => {
    if (!found && el.getAttribute("data-testid") === id) {
      found = el;
    }
  });
  return found;
}

function allByTag(root: TestElement, tag: string): TestElement[] {
  const out: TestElement[] = [];
  walk(root, (el) => {
    if (el.tagName === tag.toUpperCase()) {
      out.push(el);
    }
  });
  return out;
}

function getReactProps(el: TestElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

async function clickEl(el: TestElement): Promise<void> {
  await act(async () => {
    const props = getReactProps(el);
    if (typeof props["onClick"] === "function") {
      if (props["disabled"] === true) {
        return;
      }
      const ev = {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault() {
          ev.defaultPrevented = true;
        },
        currentTarget: el,
        target: el,
      };
      (props["onClick"] as (e: unknown) => void)(ev);
    }
    await new Promise((r) => setTimeout(r, 10));
  });
}

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MountedAppOptions {
  readonly initialPath: string;
  readonly permissions: readonly string[];
  readonly mgmtCaps?: readonly { id: string; url: string; method: string; description: string }[];
  readonly gwCaps?: readonly { id: string; url: string; method: string; description: string }[];
  readonly delayCaps?: boolean;
  readonly onMeRequest?: (callIndex: number) => Promise<Response> | Response;
}

async function mountFullApp(options: MountedAppOptions) {
  const dom = installReactStrictModeDom();
  const initialUrl = new URL(options.initialPath, ORIGIN);
  const locationMock = {
    origin: ORIGIN,
    href: initialUrl.href,
    pathname: initialUrl.pathname,
    search: initialUrl.search,
    hash: "",
  };
  vi.stubGlobal("location", locationMock);

  const historyCalls: { method: "pushState" | "replaceState"; url: string }[] = [];
  const syncHistory = (method: "pushState" | "replaceState", rawUrl: string) => {
    const parsed = new URL(rawUrl, ORIGIN);
    locationMock.pathname = parsed.pathname;
    locationMock.search = parsed.search;
    locationMock.href = parsed.href;
    historyCalls.push({ method, url: `${parsed.pathname}${parsed.search}` });
  };
  vi.stubGlobal("history", {
    pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) syncHistory("pushState", String(url));
    },
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) syncHistory("replaceState", String(url));
    },
  });

  const winListeners = new Map<string, Set<() => void>>();
  const winTarget = globalThis.window as unknown as Record<string, unknown>;
  winTarget["addEventListener"] = (type: string, cb: () => void) => {
    let set = winListeners.get(type);
    if (!set) {
      set = new Set();
      winListeners.set(type, set);
    }
    set.add(cb);
  };
  winTarget["removeEventListener"] = (type: string, cb: () => void) => {
    winListeners.get(type)?.delete(cb);
  };

  let meCount = 0;
  let logoutCount = 0;
  let mgmtCapsDeferred = options.delayCaps ? createDeferred<void>() : null;
  let gwCapsDeferred = options.delayCaps ? createDeferred<void>() : null;

  const fetchImpl: typeof fetch = async (input) => {
    const { pathname } = new URL(String(input), ORIGIN);
    if (pathname === "/mgmt/api/v1/platform/info") {
      return jsonRes(MGMT_INFO);
    }
    if (pathname === "/gateway/api/v1/platform/info") {
      return jsonRes(GW_INFO);
    }
    if (pathname === "/mgmt/api/v1/identity/login") {
      return jsonRes({ access_token: `tok-${Date.now()}`, token_type: "bearer", expires_in: 3600 });
    }
    if (pathname === "/mgmt/api/v1/identity/me") {
      meCount += 1;
      if (options.onMeRequest) {
        return options.onMeRequest(meCount);
      }
      return jsonRes({
        user_id: "u-fix",
        tenant_id: "tenant-alpha",
        username: "fix_user",
        permissions: options.permissions,
      });
    }
    if (pathname === "/mgmt/api/v1/identity/logout") {
      logoutCount += 1;
      return new Response("", { status: 204, headers: { "X-Request-ID": "req-lo" } });
    }
    if (pathname === "/mgmt/api/v1/platform/capabilities") {
      if (mgmtCapsDeferred) {
        await mgmtCapsDeferred.promise;
      }
      return jsonRes({ items: options.mgmtCaps ?? [] });
    }
    if (pathname === "/gateway/api/v1/platform/capabilities") {
      if (gwCapsDeferred) {
        await gwCapsDeferred.promise;
      }
      return jsonRes({ items: options.gwCaps ?? [] });
    }
    return jsonRes({
      items: [],
      limit: 10,
      offset: 0,
      next_offset: null,
      next_cursor: null,
      observed_at: 1700000000,
    });
  };

  const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl });
  const root = createRoot(dom.container as unknown as HTMLElement);
  await act(async () => {
    root.render(
      <StrictMode>
        <App runtime={runtime} />
      </StrictMode>,
    );
  });

  const flush = async (ms = 20) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  const submitLogin = async (username = "fix_user") => {
    const setControlled = (el: TestElement, value: string) => {
      const props = getReactProps(el);
      (props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value } });
    };
    await act(async () => {
      setControlled(byTestId(dom.container, "tenant-input")!, "tenant-alpha");
      setControlled(byTestId(dom.container, "username-input")!, username);
      setControlled(byTestId(dom.container, "password-input")!, "synthetic-secret");
    });
    await act(async () => {
      const form = byTestId(dom.container, "login-form")!;
      const props = getReactProps(form);
      (props["onSubmit"] as (e: { preventDefault(): void }) => void)({
        preventDefault() {},
      });
      await new Promise((r) => setTimeout(r, 25));
    });
  };

  const emitPopState = async (nextUrl: string) => {
    const parsed = new URL(nextUrl, ORIGIN);
    locationMock.pathname = parsed.pathname;
    locationMock.search = parsed.search;
    locationMock.href = parsed.href;
    await act(async () => {
      for (const cb of winListeners.get("popstate") ?? []) {
        cb();
      }
      await new Promise((r) => setTimeout(r, 20));
    });
  };

  const releaseCaps = async () => {
    await act(async () => {
      mgmtCapsDeferred?.resolve();
      gwCapsDeferred?.resolve();
      await new Promise((r) => setTimeout(r, 30));
    });
  };

  const resetDeferredCaps = () => {
    mgmtCapsDeferred = createDeferred<void>();
    gwCapsDeferred = createDeferred<void>();
  };

  const close = async () => {
    await act(async () => {
      root.unmount();
    });
    dom.teardown();
    vi.unstubAllGlobals();
  };

  return {
    dom,
    runtime,
    locationMock,
    historyCalls,
    getMeCount: () => meCount,
    getLogoutCount: () => logoutCount,
    flush,
    submitLogin,
    emitPopState,
    releaseCaps,
    resetDeferredCaps,
    close,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UX02-F01: Session Refresh Retry vs Dismiss semantics", () => {
  it("F01-01..F01-06: separates Retry (invokes refresh once) from Dismiss (zero invocations), blocks concurrent duplicates, clears on success, and updates on second failure", async () => {
    const pendingRetry = createDeferred<Response>();
    let step = 0;
    const app = await mountFullApp({
      initialPath: "/operations",
      permissions: [],
      onMeRequest: (callIndex) => {
        // Call 1 is initial login /identity/me -> succeeds
        if (callIndex === 1) {
          return jsonRes({
            user_id: "u-f01",
            tenant_id: "tenant-alpha",
            username: "f01_user",
            permissions: [],
          });
        }
        // Call 2: first refresh fails with retryable 503
        if (callIndex === 2) {
          return jsonRes(
            { code: "IDENTITY_UNAVAILABLE", message: "First failure", retryable: true },
            503,
            "req-f01-first",
          );
        }
        // Call 3: retry is deferred to test pending deduplication, then fails again with new ID
        if (callIndex === 3) {
          step = 3;
          return pendingRetry.promise;
        }
        // Call 4: second retry succeeds
        return jsonRes({
          user_id: "u-f01",
          tenant_id: "tenant-alpha",
          username: "f01_user",
          permissions: [],
        });
      },
    });

    try {
      await app.flush();
      await app.submitLogin("f01_user");
      await app.flush();
      expect(app.getMeCount()).toBe(1);

      // F01-01: Refresh fails -> error becomes visible outside Account Menu
      await clickEl(byTestId(app.dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(app.dom.container, "refresh-session-button")!);
      await app.flush();
      expect(app.getMeCount()).toBe(2);
      const errBanner = byTestId(app.dom.container, "shell-session-error");
      expect(errBanner).toBeDefined();
      expect(errBanner!.textContent).toContain("req-f01-first");

      // F01-02 & F01-04: Click Retry twice while pending -> exactly 1 additional invocation
      const retryBtn = byTestId(app.dom.container, "shell-session-error-state-retry")!;
      await clickEl(retryBtn);
      expect(step).toBe(3);
      expect(app.getMeCount()).toBe(3);
      // While still pending, clicking Retry again triggers zero additional calls
      await clickEl(byTestId(app.dom.container, "shell-session-error-state-retry") ?? retryBtn);
      expect(app.getMeCount()).toBe(3);

      // F01-06: Pending retry fails again -> updated truthful error remains visible
      await act(async () => {
        pendingRetry.resolve(
          jsonRes(
            { code: "IDENTITY_TIMEOUT", message: "Second failure", retryable: true },
            504,
            "req-f01-second",
          ),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      const updatedBanner = byTestId(app.dom.container, "shell-session-error");
      expect(updatedBanner).toBeDefined();
      expect(updatedBanner!.textContent).toContain("HTTP 504");
      expect(updatedBanner!.textContent).toContain("req-f01-second");

      // F01-03: Click Dismiss -> clears error with ZERO additional refresh invocations
      const meBeforeDismiss = app.getMeCount();
      await clickEl(byTestId(app.dom.container, "shell-session-error-state-dismiss")!);
      expect(byTestId(app.dom.container, "shell-session-error")).toBeUndefined();
      expect(app.getMeCount()).toBe(meBeforeDismiss);
      expect(app.runtime.sessionManager.getSnapshot().status).toBe("authenticated");

      // Trigger one more retry that succeeds -> F01-05
      await clickEl(byTestId(app.dom.container, "refresh-session-button")!);
      await app.flush();
      expect(app.getMeCount()).toBe(4);
      expect(byTestId(app.dom.container, "shell-session-error")).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("F01-07: omits Retry for non-retryable failures and unauthenticated sessions, keeping Dismiss legitimate", async () => {
    const dom = installReactStrictModeDom();
    vi.stubGlobal("location", { origin: ORIGIN, pathname: "/operations", search: "", href: `${ORIGIN}/operations`, hash: "" });
    const root = createRoot(dom.container as unknown as HTMLElement);
    let refreshCount = 0;
    let dismissCount = 0;
    const caps: DualCapabilityState = {
      management: EMPTY_CAP,
      prediction: EMPTY_CAP,
    };

    try {
      // Non-retryable failure (retryable: false) -> Retry omitted, Dismiss retained
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/operations">
              <AppShell
                activeWorkspace="operations"
                activePathname="/operations"
                breadcrumbs={[{ label: "Platform Operations", to: null }]}
                session={makeSession()}
                capabilities={caps}
                restoredRoute={null}
                sessionActionError={makeFailure({ retryable: false, status: 400, code: "BAD_REQUEST" })}
                onDismissSessionError={() => {
                  dismissCount += 1;
                }}
                onRefreshSession={() => {
                  refreshCount += 1;
                }}
                onSignOut={() => undefined}
              >
                <div>Body</div>
              </AppShell>
            </RouterProvider>
          </StrictMode>,
        );
      });
      expect(byTestId(dom.container, "shell-session-error-state-retry")).toBeUndefined();
      const dismissBtn = byTestId(dom.container, "shell-session-error-state-dismiss")!;
      expect(dismissBtn).toBeDefined();
      await clickEl(dismissBtn);
      expect(dismissCount).toBe(1);
      expect(refreshCount).toBe(0);

      // Session no longer authenticated -> Retry omitted even when failure was retryable
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/operations">
              <AppShell
                activeWorkspace="operations"
                activePathname="/operations"
                breadcrumbs={[{ label: "Platform Operations", to: null }]}
                session={makeSession({ status: "anonymous", principal: null })}
                capabilities={caps}
                restoredRoute={null}
                sessionActionError={makeFailure({ retryable: true, status: 503 })}
                onDismissSessionError={() => undefined}
                onRefreshSession={() => {
                  refreshCount += 1;
                }}
                onSignOut={() => undefined}
              >
                <div>Body</div>
              </AppShell>
            </RouterProvider>
          </StrictMode>,
        );
      });
      expect(byTestId(dom.container, "shell-session-error-state-retry")).toBeUndefined();
      expect(refreshCount).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.teardown();
    }
  });
});

describe("UX02-F02: Sidebar capability-state classification", () => {
  async function renderStudioShell(
    capabilities: DualCapabilityState,
    permissions: readonly string[] = [],
  ) {
    const dom = installReactStrictModeDom();
    vi.stubGlobal("location", { origin: ORIGIN, pathname: "/studio", search: "", href: `${ORIGIN}/studio`, hash: "" });
    const root = createRoot(dom.container as unknown as HTMLElement);
    await act(async () => {
      root.render(
        <StrictMode>
          <RouterProvider initialPath="/studio">
            <AppShell
              activeWorkspace="studio"
              activePathname="/studio"
              breadcrumbs={[{ label: "Management Studio", to: null }]}
              session={makeSession({
                principal: {
                  tenant_id: "tenant-alpha",
                  user_id: "u-02",
                  username: "cap_tester",
                  permissions: [...permissions],
                },
              })}
              capabilities={capabilities}
              restoredRoute={null}
              onRefreshSession={() => undefined}
              onSignOut={() => undefined}
            >
              <div>Studio</div>
            </AppShell>
          </RouterProvider>
        </StrictMode>,
      );
    });
    return {
      dom,
      close: async () => {
        await act(async () => {
          root.unmount();
        });
        dom.teardown();
      },
    };
  }

  it("F02-01..F02-09: classifies granted, missing, 403, unavailable, invalid, loading, optional catalog, independent gateway, and collapsed discoverability", async () => {
    // F02-01 & F02-02: dataset-read granted, training missing
    const partial = await renderStudioShell({
      management: {
        status: "available",
        items: [makeCap("dataset-read", "/mgmt/api/v1/datasets")],
        requestId: "req-partial",
      },
      prediction: EMPTY_CAP,
    });
    try {
      expect(byTestId(partial.dom.container, "nav-link-studio-datasets")?.tagName).toBe("A");
      const missingTraining = byTestId(partial.dom.container, "nav-unavailable-studio-training-recipes")!;
      expect(missingTraining.getAttribute("data-access-decision")).toBe("forbidden");
      expect(missingTraining.textContent).toContain("Restricted");
      expect(byTestId(partial.dom.container, "sidebar-unavailable-summary")!.textContent).toContain(
        "Unavailable navigation",
      );
    } finally {
      await partial.close();
    }

    // F02-03: Capability discovery returns 403 -> Restricted with accurate 403 reason
    const denied403 = await renderStudioShell({
      management: { status: "forbidden", failure: makeFailure({ status: 403, code: "FORBIDDEN" }) },
      prediction: EMPTY_CAP,
    });
    try {
      const ds = byTestId(denied403.dom.container, "nav-unavailable-studio-datasets")!;
      expect(ds.getAttribute("data-access-decision")).toBe("forbidden");
      expect(ds.textContent).toContain("Restricted");
      expect(ds.textContent).toContain("denied capability discovery");
    } finally {
      await denied403.close();
    }

    // F02-04 & F02-08 & F02-09: Management unavailable, Prediction available -> Unavailable (NOT Restricted), Services tab enabled, collapsed trigger preserves discoverability
    const mgmtDown = await renderStudioShell({
      management: { status: "unavailable", failure: makeFailure({ status: 503 }) },
      prediction: {
        status: "available",
        items: [makeCap("prediction-discovery", "/gateway/api/v1/prediction/endpoints")],
        requestId: "req-gw-ok",
      },
    });
    try {
      const ds = byTestId(mgmtDown.dom.container, "nav-unavailable-studio-datasets")!;
      expect(ds.getAttribute("data-access-decision")).toBe("unavailable");
      expect(ds.textContent).toContain("Unavailable");
      expect(ds.textContent).not.toContain("Restricted in this account");
      // Independent Services workspace remains an enabled link!
      const portalTab = byTestId(mgmtDown.dom.container, "workspace-tab-portal")!;
      expect(portalTab.tagName).toBe("A");
      expect(portalTab.getAttribute("aria-disabled")).toBeNull();

      // F02-09: Collapse sidebar -> unavailable state & reason remain discoverable and clicking expands + opens disclosure
      await clickEl(byTestId(mgmtDown.dom.container, "sidebar-toggle-button")!);
      const collapsedTrigger = byTestId(
        mgmtDown.dom.container,
        "sidebar-collapsed-unavailable-trigger",
      )!;
      expect(collapsedTrigger).toBeDefined();
      expect(collapsedTrigger.getAttribute("aria-label")).toContain("Unavailable");
      expect(collapsedTrigger.getAttribute("data-tooltip")).toContain("Unavailable");
      await clickEl(collapsedTrigger);
      expect(byTestId(mgmtDown.dom.container, "app-sidebar")!.getAttribute("data-collapsed")).toBe(
        "false",
      );
      expect(
        byTestId(mgmtDown.dom.container, "sidebar-unavailable-disclosure")!.getAttribute("open"),
      ).not.toBeNull();
    } finally {
      await mgmtDown.close();
    }

    // F02-05: Invalid capability response -> Invalid capability response (fail closed)
    const invalidCaps = await renderStudioShell({
      management: {
        status: "invalid",
        failure: makeFailure({ status: 200, code: "INVALID_RESPONSE", retryable: false }),
      },
      prediction: EMPTY_CAP,
    });
    try {
      expect(byTestId(invalidCaps.dom.container, "nav-link-studio-datasets")).toBeUndefined();
      const ds = byTestId(invalidCaps.dom.container, "nav-unavailable-studio-datasets")!;
      expect(ds.getAttribute("data-access-decision")).toBe("invalid");
      expect(ds.textContent).toContain("Invalid capability response");
    } finally {
      await invalidCaps.close();
    }

    // F02-06: Capability discovery loading -> Checking access
    const loadingCaps = await renderStudioShell({
      management: { status: "loading" },
      prediction: { status: "loading" },
    });
    try {
      expect(byTestId(loadingCaps.dom.container, "nav-link-studio-datasets")).toBeUndefined();
      const ds = byTestId(loadingCaps.dom.container, "nav-unavailable-studio-datasets")!;
      expect(ds.getAttribute("data-access-decision")).toBe("loading");
      expect(ds.textContent).toContain("Checking access");
      expect(
        byTestId(loadingCaps.dom.container, "sidebar-unavailable-summary")!.textContent,
      ).toContain("Checking access");
    } finally {
      await loadingCaps.close();
    }

    // F02-07: Optional Catalog unavailable (both unsupported deployment profile AND unadvertised with catalog grant)
    const unsupportedCatalog = await renderStudioShell({
      management: { status: "unsupported", failure: makeFailure({ status: 404 }) },
      prediction: EMPTY_CAP,
    });
    try {
      const cat = byTestId(unsupportedCatalog.dom.container, "nav-unavailable-studio-catalog")!;
      expect(cat.getAttribute("data-access-decision")).toBe("unavailable");
      expect(cat.textContent).toContain("Unavailable");
      expect(cat.textContent).toContain("does not mount this capability");
      expect(cat.textContent).not.toContain("Catalog is disabled");
    } finally {
      await unsupportedCatalog.close();
    }

    const unadvertisedCatalogWithGrant = await renderStudioShell(
      {
        management: {
          status: "available",
          items: [makeCap("dataset-read", "/mgmt/api/v1/datasets")],
          requestId: "req-no-cat",
        },
        prediction: EMPTY_CAP,
      },
      ["ml:catalog:read", "ml:dataset:read"],
    );
    try {
      const cat = byTestId(
        unadvertisedCatalogWithGrant.dom.container,
        "nav-unavailable-studio-catalog",
      )!;
      expect(cat.getAttribute("data-access-decision")).toBe("unavailable");
      expect(cat.textContent).toContain("Unavailable");
      expect(cat.textContent).toContain("Optional Data Catalog capability was not advertised");
      expect(cat.textContent).not.toContain("Restricted");
    } finally {
      await unadvertisedCatalogWithGrant.close();
    }
  });
});

describe("UX02-F03: One-time default workspace fencing and navigation races", () => {
  const STUDIO_CAP = [
    { id: "dataset-read", url: "/mgmt/api/v1/datasets", method: "GET", description: "Datasets" },
  ];
  const PORTAL_CAP = [
    {
      id: "prediction-discovery",
      url: "/gateway/api/v1/prediction/endpoints",
      method: "GET",
      description: "Discover",
    },
  ];

  it("F03-01, F03-02, F03-03, F03-12, F03-13: routes Studio/Portal/Operations with at most 1 replaceState under StrictMode and never repeats on routine refresh", async () => {
    // F03-01 & F03-12 & F03-13: Studio root login -> exactly 1 replaceState('/studio') under StrictMode
    const studio = await mountFullApp({
      initialPath: "/",
      permissions: ["ml:dataset:read"],
      mgmtCaps: STUDIO_CAP,
      gwCaps: [],
    });
    try {
      await studio.flush();
      await studio.submitLogin();
      await studio.flush();
      expect(studio.locationMock.pathname).toBe("/studio");
      const redirectsToStudio = studio.historyCalls.filter(
        (c) => c.method === "replaceState" && c.url === "/studio",
      );
      expect(redirectsToStudio).toHaveLength(1);

      // Routine capability / session refresh does not re-trigger default landing
      await clickEl(byTestId(studio.dom.container, "workspace-tab-operations")!);
      await studio.flush();
      await clickEl(byTestId(studio.dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(studio.dom.container, "refresh-session-button")!);
      await studio.flush();
      expect(studio.locationMock.pathname).toBe("/operations");
    } finally {
      await studio.close();
    }

    // F03-02: Prediction-only root login -> /portal (1 replaceState)
    const portal = await mountFullApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: PORTAL_CAP,
    });
    try {
      await portal.flush();
      await portal.submitLogin();
      await portal.flush();
      expect(portal.locationMock.pathname).toBe("/portal");
      expect(
        portal.historyCalls.filter((c) => c.method === "replaceState" && c.url === "/portal"),
      ).toHaveLength(1);
    } finally {
      await portal.close();
    }

    // F03-03: No business capability after both services settle -> /operations (1 replaceState)
    const ops = await mountFullApp({
      initialPath: "/",
      permissions: [],
      mgmtCaps: [],
      gwCaps: [],
    });
    try {
      await ops.flush();
      await ops.submitLogin();
      await ops.flush();
      expect(ops.locationMock.pathname).toBe("/operations");
      expect(
        ops.historyCalls.filter((c) => c.method === "replaceState" && c.url === "/operations"),
      ).toHaveLength(1);
    } finally {
      await ops.close();
    }
  });

  it("F03-04, F03-05, F03-06, F03-14, F03-15: preserves explicit deep links, unauthorized guards, unsafe ReturnTo sanitization, Back/Forward, and session-expiry ReturnTo", async () => {
    // F03-04: Valid explicit deep link preserved (0 default redirects)
    const deep = await mountFullApp({
      initialPath: "/operations",
      permissions: ["ml:dataset:read"],
      mgmtCaps: STUDIO_CAP,
      gwCaps: [],
    });
    try {
      await deep.flush();
      await deep.submitLogin();
      await deep.flush();
      expect(deep.locationMock.pathname).toBe("/operations");
      expect(deep.historyCalls.filter((c) => c.url === "/studio")).toHaveLength(0);
    } finally {
      await deep.close();
    }

    // F03-05: Valid but unauthorized destination stays guarded by ForbiddenState
    const unauthDeep = await mountFullApp({
      initialPath: "/portal",
      permissions: ["ml:dataset:read"],
      mgmtCaps: STUDIO_CAP,
      gwCaps: [],
    });
    try {
      await unauthDeep.flush();
      await unauthDeep.submitLogin();
      await unauthDeep.flush();
      expect(unauthDeep.locationMock.pathname).toBe("/portal");
      expect(byTestId(unauthDeep.dom.container, "forbidden-state")).toBeDefined();
    } finally {
      await unauthDeep.close();
    }

    // F03-06, F03-14, F03-15: Unsafe ReturnTo -> sanitized default landing -> Back/Forward -> expiry ReturnTo
    const flow = await mountFullApp({
      initialPath: "/portal?token=secret",
      permissions: ["ml:dataset:read"],
      mgmtCaps: STUDIO_CAP,
      gwCaps: [],
    });
    try {
      await flow.flush();
      await flow.submitLogin();
      await flow.flush();
      expect(flow.locationMock.pathname).toBe("/studio");
      expect(flow.locationMock.search).toBe("");

      // Back/Forward semantics (F03-14)
      await clickEl(byTestId(flow.dom.container, "workspace-tab-operations")!);
      await flow.flush();
      expect(flow.locationMock.pathname).toBe("/operations");
      await flow.emitPopState("/studio");
      expect(flow.locationMock.pathname).toBe("/studio");
      await flow.emitPopState("/operations");
      expect(flow.locationMock.pathname).toBe("/operations");

      // Session expiry -> re-authentication preserves ReturnTo (F03-15)
      const epoch = flow.runtime.sessionManager.getSnapshot().epoch;
      await act(async () => {
        flow.runtime.sessionManager.invalidateOnUnauthorized(epoch);
      });
      await flow.flush();
      expect(byTestId(flow.dom.container, "pending-return-to")!.textContent).toBe("/operations");
      await flow.submitLogin();
      await flow.flush();
      expect(flow.locationMock.pathname).toBe("/operations");
      expect(byTestId(flow.dom.container, "restored-route")!.textContent).toBe("/operations");
    } finally {
      await flow.close();
    }
  });

  it("F03-07, F03-08, F03-09, F03-10, F03-11: cancels pending default landing on manual nav, query-only nav, away-and-back, logout, and superseded auth action", async () => {
    // F03-08: Query-only navigation (`/?dataset=dataset-demo`) during capability loading cancels redirect
    const queryNav = await mountFullApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: PORTAL_CAP,
      delayCaps: true,
    });
    try {
      await queryNav.flush();
      await queryNav.submitLogin();
      expect(byTestId(queryNav.dom.container, "default-workspace-loading")).toBeDefined();
      await queryNav.emitPopState("/?dataset=dataset-demo");
      await queryNav.releaseCaps();
      expect(`${queryNav.locationMock.pathname}${queryNav.locationMock.search}`).toBe(
        "/?dataset=dataset-demo",
      );
      expect(queryNav.historyCalls.filter((c) => c.url === "/portal")).toHaveLength(0);
    } finally {
      await queryNav.close();
    }

    // F03-07 & F03-09: Navigate away (/operations) and back (/) before capabilities settle -> intent does NOT revive
    const awayBack = await mountFullApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: PORTAL_CAP,
      delayCaps: true,
    });
    try {
      await awayBack.flush();
      await awayBack.submitLogin();
      expect(byTestId(awayBack.dom.container, "default-workspace-loading")).toBeDefined();
      await clickEl(byTestId(awayBack.dom.container, "workspace-tab-operations")!);
      await awayBack.flush();
      expect(awayBack.locationMock.pathname).toBe("/operations");
      // Return to '/' before capability settlement
      await awayBack.emitPopState("/");
      expect(awayBack.locationMock.pathname).toBe("/");
      await awayBack.releaseCaps();
      // Cancelled intent MUST NOT revive and redirect to /portal
      expect(awayBack.locationMock.pathname).toBe("/");
      expect(awayBack.historyCalls.filter((c) => c.url === "/portal")).toHaveLength(0);
    } finally {
      await awayBack.close();
    }

    // F03-10 & F03-11: Logout before capability response resolves + superseded actionSeq -> zero stale redirects
    const logoutRace = await mountFullApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: PORTAL_CAP,
      delayCaps: true,
    });
    try {
      await logoutRace.flush();
      await logoutRace.submitLogin();
      expect(byTestId(logoutRace.dom.container, "default-workspace-loading")).toBeDefined();
      await clickEl(byTestId(logoutRace.dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(logoutRace.dom.container, "sign-out-button")!);
      await logoutRace.flush();
      expect(byTestId(logoutRace.dom.container, "unauthenticated-shell")).toBeDefined();
      await logoutRace.releaseCaps();
      expect(logoutRace.locationMock.pathname).toBe("/");
      expect(logoutRace.historyCalls.filter((c) => c.url === "/portal")).toHaveLength(0);
    } finally {
      await logoutRace.close();
    }
  });
});

describe("UX02-F04: Restored-route notice lifecycle", () => {
  it("F04-01..F04-06: shows on actual restore, dismisses, ends on leave, does not reappear on return, clears on session transition, and shows for genuinely new restore", async () => {
    const app = await mountFullApp({
      initialPath: "/operations",
      permissions: ["ml:dataset:read"],
      mgmtCaps: [
        { id: "dataset-read", url: "/mgmt/api/v1/datasets", method: "GET", description: "Datasets" },
      ],
      gwCaps: [],
    });

    try {
      await app.flush();
      await app.submitLogin();
      await app.flush();

      // F04-01: Actual route restored -> banner visible
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeDefined();
      expect(byTestId(app.dom.container, "restored-route")!.textContent).toBe("/operations");

      // F04-03: User navigates away -> notice ends immediately
      await clickEl(byTestId(app.dom.container, "workspace-tab-studio")!);
      await app.flush();
      expect(app.locationMock.pathname).toBe("/studio");
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeUndefined();

      // F04-04: User returns to original destination -> old notice does NOT reappear
      await clickEl(byTestId(app.dom.container, "workspace-tab-operations")!);
      await app.flush();
      expect(app.locationMock.pathname).toBe("/operations");
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeUndefined();

      // F04-05 & F04-06: Session expires (401) -> no stale previous notice -> new valid restoration shows new notice
      const prevEpoch = app.runtime.sessionManager.getSnapshot().epoch;
      await act(async () => {
        app.runtime.sessionManager.invalidateOnUnauthorized(prevEpoch);
      });
      await app.flush();
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeUndefined();
      expect(byTestId(app.dom.container, "pending-return-to")!.textContent).toBe("/operations");

      await app.submitLogin();
      await app.flush();
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeDefined();
      expect(byTestId(app.dom.container, "restored-route")!.textContent).toBe("/operations");

      // F04-02: Explicit dismiss removes notice without affecting route
      await clickEl(byTestId(app.dom.container, "dismiss-restored-route-button")!);
      expect(byTestId(app.dom.container, "restored-route-banner")).toBeUndefined();
      expect(app.locationMock.pathname).toBe("/operations");
    } finally {
      await app.close();
    }
  });
});

describe("UX02-F07: Account Menu disclosure accessibility and session-action races", () => {
  it("F07-01..F07-03: uses disclosure semantics without aria-haspopup, restores focus on Escape, and does not conflict with an active modal dialog", async () => {
    const dom = installReactStrictModeDom();
    vi.stubGlobal("location", { origin: ORIGIN, pathname: "/operations", search: "", href: `${ORIGIN}/operations`, hash: "" });
    const root = createRoot(dom.container as unknown as HTMLElement);
    const caps: DualCapabilityState = {
      management: EMPTY_CAP,
      prediction: EMPTY_CAP,
    };

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/operations">
              <AppShell
                activeWorkspace="operations"
                activePathname="/operations"
                breadcrumbs={[{ label: "Platform Operations", to: null }]}
                session={makeSession()}
                capabilities={caps}
                restoredRoute={null}
                onRefreshSession={() => undefined}
                onSignOut={() => undefined}
              >
                <div>Body</div>
              </AppShell>
            </RouterProvider>
          </StrictMode>,
        );
      });

      const trigger = byTestId(dom.container, "account-menu-trigger")!;
      // F07-01: Consistent disclosure attributes (NO mismatched aria-haspopup)
      expect(trigger.getAttribute("aria-haspopup")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      const panelId = trigger.getAttribute("aria-controls");
      expect(panelId).toBeTruthy();

      await clickEl(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const popover = byTestId(dom.container, "account-menu-popover")!;
      expect(popover.getAttribute("id")).toBe(panelId);
      expect(popover.getAttribute("role")).toBe("region");

      // F07-02: Escape dismisses disclosure and restores focus to trigger
      let focusCount = 0;
      (trigger as unknown as { focus(): void }).focus = () => {
        focusCount += 1;
      };
      dom.document.activeElement = byTestId(dom.container, "refresh-session-button")!;
      await act(async () => {
        dom.document.dispatchEvent(
          Object.assign(new TestEvent("keydown", { cancelable: true }), { key: "Escape" }),
        );
      });
      expect(byTestId(dom.container, "account-menu-popover")).toBeUndefined();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(focusCount).toBe(1);

      // F07-03: When an active modal dialog is present, Escape does NOT steal focus or interfere
      await clickEl(trigger);
      expect(byTestId(dom.container, "account-menu-popover")).toBeDefined();
      const docWithQuery = dom.document as unknown as {
        querySelector?: (selector: string) => unknown;
      };
      docWithQuery.querySelector = (selector: string) =>
        selector === '[role="dialog"][aria-modal="true"]' ? { role: "dialog" } : null;
      await act(async () => {
        dom.document.dispatchEvent(
          Object.assign(new TestEvent("keydown", { cancelable: true }), { key: "Escape" }),
        );
      });
      // Disclosure deferred to active modal dialog and did NOT steal focus
      expect(focusCount).toBe(1);
      expect(byTestId(dom.container, "account-menu-popover")).toBeDefined();
      delete docWithQuery.querySelector;
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.teardown();
    }
  });

  it("F07-04..F07-09: deduplicates rapid Refresh clicks, keeps errors discoverable outside AccountMenu, fences stale epoch failures across expiry/re-login, and preserves logout cleanup", async () => {
    const slowEpoch1Refresh = createDeferred<Response>();
    const app = await mountFullApp({
      initialPath: "/operations",
      permissions: [],
      onMeRequest: (callIndex) => {
        // 1: initial login epoch 1
        if (callIndex === 1) {
          return jsonRes({
            user_id: "u-1",
            tenant_id: "tenant-alpha",
            username: "first_user",
            permissions: [],
          });
        }
        // 2: slow in-flight refresh during epoch 1
        if (callIndex === 2) {
          return slowEpoch1Refresh.promise;
        }
        // 3: login epoch 2 (new session)
        return jsonRes({
          user_id: "u-2",
          tenant_id: "tenant-alpha",
          username: "second_user",
          permissions: [],
        });
      },
    });

    try {
      await app.flush();
      await app.submitLogin("first_user");
      await app.flush();
      const epoch1 = app.runtime.sessionManager.getSnapshot().epoch;
      expect(app.getMeCount()).toBe(1);

      // F07-04: Rapid repeated Refresh clicks fire only ONCE (synchronous ref guard)
      await clickEl(byTestId(app.dom.container, "account-menu-trigger")!);
      const refreshBtn = byTestId(app.dom.container, "refresh-session-button")!;
      await act(async () => {
        const props = getReactProps(refreshBtn);
        const onClick = props["onClick"] as () => void;
        onClick();
        onClick();
        onClick();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(app.getMeCount()).toBe(2);

      // F07-07 & F07-08: Session expires during in-flight refresh, user signs into new epoch 2
      await act(async () => {
        app.runtime.sessionManager.invalidateOnUnauthorized(epoch1);
      });
      await app.flush();
      await app.submitLogin("second_user");
      await app.flush();
      expect(app.runtime.sessionManager.getSnapshot().epoch).toBeGreaterThan(epoch1);
      expect(app.getMeCount()).toBe(3);

      // Now old epoch-1 refresh rejects late with 503 -> MUST NOT surface error or affect epoch 2
      await act(async () => {
        slowEpoch1Refresh.resolve(
          jsonRes({ code: "STALE_ERR", message: "Old epoch error" }, 503, "req-stale-epoch1"),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(byTestId(app.dom.container, "shell-session-error")).toBeUndefined();
      expect(byTestId(app.dom.container, "principal-username")!.textContent).toBe("second_user");

      // F07-09: Explicit logout cleans up and returns to unauthenticated shell
      await clickEl(byTestId(app.dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(app.dom.container, "sign-out-button")!);
      await app.flush();
      expect(app.getLogoutCount()).toBe(1);
      expect(byTestId(app.dom.container, "unauthenticated-shell")).toBeDefined();
      expect(allByTag(app.dom.container, "form").length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});
