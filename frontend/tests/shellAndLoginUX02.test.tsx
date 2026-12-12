/**
 * Focused regression suite for UX-PR02 — Application Shell & Login Experience
 * (SHELL-01..SHELL-16 and LOGIN-01..LOGIN-17).
 *
 * Uses deterministic synthetic capability fixtures and mounted React `<StrictMode>` interactions
 * to verify workspace switching, collapsible sidebar, active route-family highlighting,
 * breadcrumbs, Account Menu focus/keyboard behavior, non-remounting mutation preservation,
 * login states, and one-time capability-aware default workspace landing with strict fencing.
 */

import { StrictMode, act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { App } from "../src/app/App";
import {
  RECOGNIZED_STUDIO_BUSINESS_CAPABILITIES,
  resolveDefaultWorkspaceDestination,
} from "../src/app/defaultWorkspace";
import { evaluateWorkspaceAvailability, type DualCapabilityState } from "../src/app/routeGuard";
import { matchApplicationRoute } from "../src/app/routeRegistry";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { AppShell } from "../src/shared/ui/AppShell";
import {
  buildShellBreadcrumbs,
  buildSidebarNavGroups,
  resolveActiveSidebarMatch,
  WORKSPACE_HEADER_LABELS,
} from "../src/shared/ui/shellNavigation";
import {
  installReactStrictModeDom,
  TestElement,
  TestEvent,
  type TestNode,
} from "./helpers/reactStrictModeDom";

const ORIGIN = "http://127.0.0.1:8080";

const MGMT_INFO = {
  service: "management" as const,
  swagger_url: "/mgmt/docs",
  redoc_url: "/mgmt/redoc",
  openapi_url: "/mgmt/openapi.json",
  capabilities_url: "/mgmt/api/v1/platform/capabilities",
  identity: {
    login_url: "/mgmt/api/v1/identity/login",
    me_url: "/mgmt/api/v1/identity/me",
    logout_url: "/mgmt/api/v1/identity/logout",
  },
  sign_in: "POST /mgmt/api/v1/identity/login",
};

const GW_INFO = {
  service: "prediction-gateway" as const,
  swagger_url: "/gateway/docs",
  redoc_url: "/gateway/redoc",
  openapi_url: "/gateway/openapi.json",
  capabilities_url: "/gateway/api/v1/platform/capabilities",
  identity: MGMT_INFO.identity,
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-ux02-test" },
  });
}

function findNode(root: TestNode, predicate: (el: TestElement) => boolean): TestElement | undefined {
  if (root instanceof TestElement && predicate(root)) {
    return root;
  }
  for (const child of root.childNodes) {
    const match = findNode(child, predicate);
    if (match) return match;
  }
  return undefined;
}

function findAllNodes(root: TestNode, predicate: (el: TestElement) => boolean): TestElement[] {
  const out: TestElement[] = [];
  if (root instanceof TestElement && predicate(root)) {
    out.push(root);
  }
  for (const child of root.childNodes) {
    out.push(...findAllNodes(child, predicate));
  }
  return out;
}

function byTestId(root: TestNode, id: string): TestElement | undefined {
  return findNode(root, (el) => el.getAttribute("data-testid") === id);
}

async function clickNode(el: TestElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(Object.assign(new TestEvent("click", { bubbles: true }), { button: 0 }));
    await Promise.resolve();
  });
}

function makeFullCaps(): DualCapabilityState {
  return {
    management: {
      status: "available",
      requestId: "req-m",
      items: [
        {
          id: "dataset-read",
          method: "GET",
          url: "/mgmt/api/v1/datasets",
          description: "Read datasets",
          known: true,
          exposedInProxy: true,
        },
        {
          id: "dataset-build",
          method: "GET",
          url: "/mgmt/api/v1/datasets/builders",
          description: "Build datasets",
          known: true,
          exposedInProxy: true,
        },
        {
          id: "training",
          method: "GET",
          url: "/mgmt/api/v1/training/recipes",
          description: "Train models",
          known: true,
          exposedInProxy: true,
        },
        {
          id: "model-registry",
          method: "GET",
          url: "/mgmt/api/v1/model_registry/bindings",
          description: "Model registry",
          known: true,
          exposedInProxy: true,
        },
        {
          id: "deployment-read",
          method: "GET",
          url: "/mgmt/api/v1/deployments",
          description: "Read deployments",
          known: true,
          exposedInProxy: true,
        },
      ],
    },
    prediction: {
      status: "available",
      requestId: "req-p",
      items: [
        {
          id: "prediction-discovery",
          method: "GET",
          url: "/gateway/api/v1/prediction/endpoints",
          description: "Discover endpoints",
          known: true,
          exposedInProxy: true,
        },
      ],
    },
  };
}

describe("UX02-T04 / T05 / T07: Pure shell navigation metadata, active route families, breadcrumbs, and default workspace policy", () => {
  it("SHELL-01 / SHELL-05: uses approved concise workspace header labels and exact workflow-oriented Studio sidebar order", () => {
    expect(WORKSPACE_HEADER_LABELS).toEqual({
      studio: "Studio",
      portal: "Services",
      operations: "Operations",
    });

    const studioGroups = buildSidebarNavGroups("studio");
    expect(studioGroups.map((g) => g.name)).toEqual([
      "Workspace",
      "Data",
      "Datasets",
      "Model Development",
      "Model Delivery",
    ]);

    expect(studioGroups[0]!.items.map((i) => [i.route.id, i.label])).toEqual([
      ["studio-overview", "Home"],
    ]);
    expect(studioGroups[1]!.items.map((i) => [i.route.id, i.label])).toEqual([
      ["studio-catalog", "Data Catalog"],
      ["studio-sources", "Data Sources"],
      ["studio-source-manager", "Source Manager"],
      ["studio-ingestion-jobs", "Ingestion Jobs"],
      ["studio-snapshots", "Raw Snapshots"],
    ]);
    // Exact Dataset operational sequence: Dataset Builders -> Build Jobs -> Datasets
    expect(studioGroups[2]!.items.map((i) => [i.route.id, i.label])).toEqual([
      ["studio-builders", "Dataset Builders"],
      ["studio-dataset-builds", "Build Jobs"],
      ["studio-datasets", "Datasets"],
    ]);
    expect(studioGroups[3]!.items.map((i) => [i.route.id, i.label])).toEqual([
      ["studio-training-recipes", "Training Recipes"],
      ["studio-training-jobs", "Training Jobs"],
    ]);
    expect(studioGroups[4]!.items.map((i) => [i.route.id, i.label])).toEqual([
      ["studio-models", "Model Registry"],
      ["studio-deployments", "Deployments"],
    ]);

    const portalGroups = buildSidebarNavGroups("portal");
    expect(portalGroups[0]!.items.map((i) => i.route.id)).toEqual(["portal-catalog"]);

    const opsGroups = buildSidebarNavGroups("operations");
    expect(opsGroups.map((g) => ({ name: g.name, secondary: g.secondary }))).toEqual([
      { name: "Operations", secondary: false },
      { name: "Verification", secondary: true },
    ]);
  });

  it("SHELL-07 / SHELL-08 / SHELL-10: maps every detail route to a single active resource family, highlights nothing on unknown/planned routes, and builds valid breadcrumbs", () => {
    const cases: readonly [string, string, boolean][] = [
      ["/", "studio-overview", true],
      ["/studio", "studio-overview", true],
      ["/studio/ingestion/jobs/job-1", "studio-ingestion-jobs", false],
      ["/studio/snapshots/snap-1", "studio-snapshots", false],
      ["/studio/datasets/ds-alpha/versions", "studio-datasets", false],
      ["/studio/datasets/ds-alpha/versions/v2", "studio-datasets", false],
      ["/studio/builders/ebm-builder/versions/1.0.0", "studio-builders", false],
      ["/studio/dataset-builds/build-1", "studio-dataset-builds", false],
      ["/studio/training/recipes/ebm/versions/1.0.0", "studio-training-recipes", false],
      ["/studio/training/jobs/train-1", "studio-training-jobs", false],
      ["/studio/models/binding-1", "studio-models", false],
      ["/studio/deployments/new", "studio-deployments", false],
      ["/studio/deployments/dep-1", "studio-deployments", false],
      ["/studio/deployments/endpoints/ep-1", "studio-deployments", false],
      ["/portal/endpoints/ep-1", "portal-catalog", false],
      ["/portal/endpoints/ep-1/playground", "portal-catalog", false],
    ];

    for (const [pathname, expectedNavId, expectedExact] of cases) {
      const match = matchApplicationRoute(pathname);
      expect(resolveActiveSidebarMatch(match), pathname).toEqual({
        navRouteId: expectedNavId,
        isExact: expectedExact,
      });
    }

    // Unknown and planned routes never highlight an unrelated sidebar item
    expect(resolveActiveSidebarMatch(matchApplicationRoute("/unknown/path"))).toBeNull();
    expect(resolveActiveSidebarMatch(matchApplicationRoute("/operations/audit"))).toBeNull();

    // Detail breadcrumbs include contract-derived ancestors without truncating IDs
    const dsVersionCrumbs = buildShellBreadcrumbs(
      matchApplicationRoute("/studio/datasets/ds-alpha-long-identifier/versions/v2026"),
    );
    expect(dsVersionCrumbs).toEqual([
      { label: "Management Studio", to: "/studio" },
      { label: "Datasets", to: "/studio/datasets" },
      { label: "ds-alpha-long-identifier", to: "/studio/datasets/ds-alpha-long-identifier/versions" },
      { label: "v2026", to: null },
    ]);

    const deployNewCrumbs = buildShellBreadcrumbs(matchApplicationRoute("/studio/deployments/new"));
    expect(deployNewCrumbs).toEqual([
      { label: "Management Studio", to: "/studio" },
      { label: "Deployments", to: "/studio/deployments" },
      { label: "New Rollout", to: null },
    ]);
  });

  it("SHELL-03 / LOGIN-05 / LOGIN-06 / LOGIN-07: enforces independent capability policy and exact default workspace decision table", () => {
    expect(RECOGNIZED_STUDIO_BUSINESS_CAPABILITIES.has("dataset-read")).toBe(true);
    expect(RECOGNIZED_STUDIO_BUSINESS_CAPABILITIES.has("unknown-extra")).toBe(false);

    const unavailableFailure = {
      service: "management" as const,
      status: 503,
      code: "UNAVAILABLE",
      message: "Service unavailable",
      requestId: "r-503",
      retryable: true,
      retryAfterSeconds: null,
      outcome: "unavailable" as const,
      isCursorError: false,
      causeKind: "http_error" as const,
    };

    const predAvailable = {
      status: "available" as const,
      requestId: "r-p",
      items: [
        {
          id: "prediction-discovery",
          method: "GET" as const,
          url: "/gateway/api/v1/prediction/endpoints",
          description: "Discover",
          known: true,
          exposedInProxy: true,
        },
      ],
    };

    // 1. Studio business capability + loading prediction -> immediate /studio
    expect(
      resolveDefaultWorkspaceDestination({
        management: makeFullCaps().management,
        prediction: { status: "loading" },
      }),
    ).toMatchObject({ status: "resolved", target: "/studio" });

    // 2. Empty Management + verified prediction-discovery -> /portal
    expect(
      resolveDefaultWorkspaceDestination({
        management: { status: "empty", items: [], requestId: "r-m" },
        prediction: predAvailable,
      }),
    ).toMatchObject({ status: "resolved", target: "/portal" });

    // 3. Unavailable Management + verified prediction-discovery -> /portal (independent!)
    const mgmtDownPredUp: DualCapabilityState = {
      management: { status: "unavailable", failure: unavailableFailure },
      prediction: predAvailable,
    };
    expect(resolveDefaultWorkspaceDestination(mgmtDownPredUp)).toMatchObject({
      status: "resolved",
      target: "/portal",
    });
    const avail = evaluateWorkspaceAvailability(mgmtDownPredUp);
    expect(avail.find((a) => a.id === "portal")?.accessible).toBe(true);
    expect(avail.find((a) => a.id === "studio")?.accessible).toBe(false);

    // 4. Unknown Management capability + empty Prediction -> /operations (not /studio!)
    expect(
      resolveDefaultWorkspaceDestination({
        management: {
          status: "available",
          requestId: "r-m",
          items: [
            {
              id: "unrecognized-capability",
              method: "GET",
              url: "/mgmt/api/v1/extra",
              description: "Unknown",
              known: false,
              exposedInProxy: true,
            },
          ],
        },
        prediction: { status: "empty", items: [], requestId: "r-p" },
      }),
    ).toMatchObject({ status: "resolved", target: "/operations" });

    // 5. Still loading relevant capabilities -> waiting
    expect(
      resolveDefaultWorkspaceDestination({
        management: { status: "loading" },
        prediction: predAvailable,
      }),
    ).toEqual({ status: "waiting" });
    expect(
      resolveDefaultWorkspaceDestination({
        management: { status: "empty", items: [], requestId: "r-m" },
        prediction: { status: "loading" },
      }),
    ).toEqual({ status: "waiting" });
  });
});

describe("UX02-T01 / T03 / T04 / T08: Interactive Shell, Collapsible Sidebar, Account Menu, and Mutation Preservation", () => {
  it("SHELL-04 / SHELL-06 / SHELL-11 / SHELL-12 / SHELL-13 / SHELL-14 / SHELL-15 / SHELL-16: supports sidebar collapse, Account Menu keyboard focus/actions, and never remounts feature state", async () => {
    const dom = installReactStrictModeDom();
    vi.stubGlobal("location", new URL("/studio/datasets/ds-1/versions/v1", ORIGIN));

    let mountCount = 0;
    function StatefulFeatureProbe() {
      const [draftCount, setDraftCount] = useState(0);
      useState(() => {
        mountCount += 1;
        return null;
      });
      return (
        <div data-testid="mutation-intent-probe">
          <span data-testid="draft-value">{draftCount}</span>
          <button
            type="button"
            data-testid="increment-draft"
            onClick={() => setDraftCount((c) => c + 1)}
          >
            Mutate Draft
          </button>
        </div>
      );
    }

    const onRefresh = vi.fn();
    const onSignOut = vi.fn();
    const match = matchApplicationRoute("/studio/datasets/ds-1/versions/v1");
    const caps: DualCapabilityState = {
      management: makeFullCaps().management,
      prediction: { status: "empty", items: [], requestId: "r-p" },
    };

    const root = createRoot(dom.container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/datasets/ds-1/versions/v1">
              <AppShell
                activeWorkspace="studio"
                activePathname="/studio/datasets/ds-1/versions/v1"
                activeMatch={match}
                breadcrumbs={buildShellBreadcrumbs(match)}
                session={{
                  status: "authenticated",
                  epoch: 3,
                  expiresAtMs: Date.now() + 600_000,
                  principal: {
                    tenant_id: "tenant-alpha",
                    user_id: "u-1",
                    username: "data_engineer",
                    permissions: ["ml:dataset:read"],
                  },
                  identityLinks: {
                    loginUrl: MGMT_INFO.identity.login_url,
                    meUrl: MGMT_INFO.identity.me_url,
                    logoutUrl: MGMT_INFO.identity.logout_url,
                  },
                  identityDiscoveryError: null,
                  lastInvalidationReason: null,
                  lastLogoutOutcome: null,
                }}
                capabilities={caps}
                restoredRoute="/studio/datasets/ds-1/versions/v1"
                sessionActionError={{
                  service: "management",
                  status: 503,
                  code: "UNAVAILABLE",
                  message: "Identity refresh temporarily unavailable",
                  requestId: "req-refresh-503",
                  retryable: true,
                  retryAfterSeconds: null,
                  outcome: "unavailable",
                  isCursorError: false,
                  causeKind: "http_error",
                }}
                onRefreshSession={onRefresh}
                onSignOut={onSignOut}
              >
                <StatefulFeatureProbe />
              </AppShell>
            </RouterProvider>
          </StrictMode>,
        );
      });

      const initialMountCount = mountCount;
      // Record unresolved local intent inside feature subtree
      await clickNode(byTestId(dom.container, "increment-draft")!);
      expect(byTestId(dom.container, "draft-value")!.textContent).toBe("1");

      // SHELL-04: Restricted portal workspace is aria-disabled span, never link
      const portalTab = byTestId(dom.container, "workspace-tab-portal")!;
      expect(portalTab.tagName).toBe("SPAN");
      expect(portalTab.getAttribute("aria-disabled")).toBe("true");

      // SHELL-07: Exactly ONE active sidebar link (`studio-datasets` with aria-current="location")
      const activeLinks = findAllNodes(
        dom.container,
        (el) => el.getAttribute("data-active") === "true",
      );
      expect(activeLinks.map((el) => el.getAttribute("data-testid"))).toEqual([
        "nav-link-studio-datasets",
      ]);
      expect(activeLinks[0]!.getAttribute("aria-current")).toBe("location");

      // SHELL-06: Collapse sidebar -> icon-only links carry aria-label & data-tooltip
      const toggle = byTestId(dom.container, "sidebar-toggle-button")!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      await clickNode(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(byTestId(dom.container, "app-sidebar")!.getAttribute("data-collapsed")).toBe("true");
      const dsLinkCollapsed = byTestId(dom.container, "nav-link-studio-datasets")!;
      expect(dsLinkCollapsed.getAttribute("aria-label")).toBe("Datasets");
      expect(dsLinkCollapsed.getAttribute("data-tooltip")).toBe("Datasets");

      // SHELL-12 / SHELL-13 / SHELL-14 / SHELL-15: Open Account Menu, verify session error, refresh, sign out, Escape focus return
      const trigger = byTestId(dom.container, "account-menu-trigger")!;
      const triggerFocusSpy = vi.spyOn(trigger, "focus");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      await clickNode(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(byTestId(dom.container, "account-menu-popover")).toBeDefined();
      expect(byTestId(dom.container, "account-session-error")!.textContent).toContain(
        "Identity refresh temporarily unavailable",
      );

      await clickNode(byTestId(dom.container, "refresh-session-button")!);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      await clickNode(byTestId(dom.container, "sign-out-button")!);
      expect(onSignOut).toHaveBeenCalledTimes(1);

      // Escape closes Account Menu and restores focus to trigger
      await act(async () => {
        document.dispatchEvent(
          Object.assign(new TestEvent("keydown", { bubbles: true }), {
            key: "Escape",
          }) as unknown as Event,
        );
      });
      expect(byTestId(dom.container, "account-menu-popover")).toBeUndefined();
      expect(triggerFocusSpy).toHaveBeenCalled();

      // Dismiss restored-route banner locally without remounting feature subtree
      await clickNode(byTestId(dom.container, "dismiss-restored-route-button")!);
      expect(byTestId(dom.container, "restored-route-banner")).toBeUndefined();

      // SHELL-16: Unresolved local state preserved & zero remounts across all shell interactions!
      expect(byTestId(dom.container, "draft-value")!.textContent).toBe("1");
      expect(mountCount).toBe(initialMountCount);
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
      dom.teardown();
    }
  });
});

describe("UX02-T06 / T07: End-to-End Mounted Login & Capability-Aware Post-Login Coordination", () => {
  async function mountApp(options: {
    readonly initialPath: string;
    readonly permissions: readonly string[];
    readonly mgmtCaps?: readonly unknown[];
    readonly gwCaps?: readonly unknown[];
    readonly mgmtInfoMode?: "ok" | "pending" | "unavailable";
    readonly loginStatus?: number;
    readonly delayCaps?: boolean;
  }) {
    const dom = installReactStrictModeDom();
    const historyPaths: string[] = [options.initialPath];
    const requests: { method: string; pathname: string }[] = [];
    const urlObj = new URL(options.initialPath, ORIGIN);
    const locationMock = {
      origin: ORIGIN,
      pathname: urlObj.pathname,
      search: urlObj.search,
      href: urlObj.href,
    };
    vi.stubGlobal("location", locationMock);
    const syncHistoryUrl = (nextUrl: string) => {
      const parsed = new URL(nextUrl, ORIGIN);
      locationMock.pathname = parsed.pathname;
      locationMock.search = parsed.search;
      locationMock.href = parsed.href;
      historyPaths.push(`${parsed.pathname}${parsed.search}`);
    };
    vi.stubGlobal("history", {
      pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
        if (url) syncHistoryUrl(String(url));
      },
      replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
        if (url) syncHistoryUrl(String(url));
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
    const emitPopState = async (nextUrl: string) => {
      syncHistoryUrl(nextUrl);
      await act(async () => {
        for (const cb of winListeners.get("popstate") ?? []) {
          cb();
        }
        await new Promise((r) => setTimeout(r, 15));
      });
    };

    let releaseMgmtCaps: (() => void) | null = null;
    let releaseGwCaps: (() => void) | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input), ORIGIN);
      requests.push({ method: init?.method ?? "GET", pathname });
      if (pathname === "/mgmt/api/v1/platform/info") {
        if (options.mgmtInfoMode === "pending") {
          return new Promise<Response>(() => undefined);
        }
        if (options.mgmtInfoMode === "unavailable") {
          return jsonRes({ code: "UNAVAILABLE", message: "Discovery down" }, 503);
        }
        return jsonRes(MGMT_INFO);
      }
      if (pathname === "/gateway/api/v1/platform/info") {
        return jsonRes(GW_INFO);
      }
      if (pathname === "/mgmt/api/v1/identity/login") {
        if ((options.loginStatus ?? 200) !== 200) {
          return jsonRes(
            { code: "INVALID_CREDENTIALS", message: "Invalid credentials" },
            options.loginStatus ?? 401,
          );
        }
        return jsonRes({ access_token: "tok-ux02", token_type: "bearer", expires_in: 3600 });
      }
      if (pathname === "/mgmt/api/v1/identity/me") {
        return jsonRes({
          user_id: "u-ux02",
          tenant_id: "tenant-alpha",
          username: "ux02_user",
          permissions: options.permissions,
        });
      }
      if (pathname === "/mgmt/api/v1/identity/logout") {
        return new Response("", { status: 204, headers: { "X-Request-ID": "req-lo" } });
      }
      if (pathname === "/mgmt/api/v1/platform/capabilities") {
        if (options.delayCaps) {
          await new Promise<void>((resolve) => {
            releaseMgmtCaps = resolve;
          });
        }
        return jsonRes({ items: options.mgmtCaps ?? [] });
      }
      if (pathname === "/gateway/api/v1/platform/capabilities") {
        if (options.delayCaps) {
          await new Promise<void>((resolve) => {
            releaseGwCaps = resolve;
          });
        }
        return jsonRes({ items: options.gwCaps ?? [] });
      }
      return jsonRes({ items: [], limit: 10, offset: 0, next_offset: null, next_cursor: null, observed_at: 1700000000 });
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

    const flush = async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    };

    const submitLogin = async () => {
      const setControlled = (el: TestElement, value: string) => {
        const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"))!;
        const props = (el as unknown as Record<string, { onChange(e: { target: { value: string } }): void }>)[key]!;
        props.onChange({ target: { value } });
      };
      await act(async () => {
        setControlled(byTestId(dom.container, "tenant-input")!, "tenant-alpha");
        setControlled(byTestId(dom.container, "username-input")!, "ux02_user");
        setControlled(byTestId(dom.container, "password-input")!, "synthetic-secret");
      });
      const form = byTestId(dom.container, "login-form")!;
      const propsKey = Object.keys(form).find((k) => k.startsWith("__reactProps$"))!;
      const formProps = (form as unknown as Record<string, { onSubmit(e: { preventDefault(): void }): void }>)[propsKey]!;
      await act(async () => {
        formProps.onSubmit({ preventDefault() {} });
        await new Promise((r) => setTimeout(r, 25));
      });
    };

    return {
      dom,
      runtime,
      locationMock,
      historyPaths,
      requests,
      emitPopState,
      flush,
      submitLogin,
      releaseCaps: async () => {
        await act(async () => {
          releaseMgmtCaps?.();
          releaseGwCaps?.();
          await new Promise((r) => setTimeout(r, 25));
        });
      },
      close: async () => {
        await act(async () => {
          root.unmount();
          runtime.dispose();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        vi.unstubAllGlobals();
        dom.teardown();
      },
    };
  }

  it("LOGIN-01 / LOGIN-02 / LOGIN-03 / LOGIN-04: verifies discovery pending, discovery unavailable recovery, and sanitized auth error", async () => {
    const pending = await mountApp({ initialPath: "/", permissions: [], mgmtInfoMode: "pending" });
    try {
      expect(byTestId(pending.dom.container, "login-discovery-loading")).toBeDefined();
      expect(byTestId(pending.dom.container, "sign-in-button")!.disabled).toBe(true);
    } finally {
      await pending.close();
    }

    const down = await mountApp({ initialPath: "/", permissions: [], mgmtInfoMode: "unavailable" });
    try {
      await down.flush();
      expect(byTestId(down.dom.container, "login-discovery-unavailable")).toBeDefined();
      expect(byTestId(down.dom.container, "sign-in-button")!.disabled).toBe(true);
    } finally {
      await down.close();
    }

    const badCreds = await mountApp({ initialPath: "/", permissions: [], loginStatus: 401 });
    try {
      await badCreds.flush();
      await badCreds.submitLogin();
      expect(byTestId(badCreds.dom.container, "auth-error")!.textContent).toContain("INVALID_CREDENTIALS");
      expect(byTestId(badCreds.dom.container, "auth-error")!.textContent).toContain("HTTP 401");
      expect(byTestId(badCreds.dom.container, "password-input")!.value).toBe("");
    } finally {
      await badCreds.close();
    }
  });

  it("LOGIN-06 / LOGIN-08 / LOGIN-09 / LOGIN-10 / LOGIN-12 / LOGIN-13 / LOGIN-14 / LOGIN-17: routes prediction-only root login to /portal, respects explicit deep links, cancels on manual nav, never repeats on refetch, and strips context on logout", async () => {
    // Prediction-only root-entry login -> /portal
    const predRoot = await mountApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: [{ id: "prediction-discovery", url: "/gateway/api/v1/prediction/endpoints", method: "GET", description: "Discover" }],
    });
    try {
      await predRoot.flush();
      await predRoot.submitLogin();
      await predRoot.flush();
      expect(predRoot.locationMock.pathname).toBe("/portal");
      expect(byTestId(predRoot.dom.container, "portal-catalog-page")).toBeDefined();
      expect(predRoot.requests.filter(({ method, pathname }) =>
        method === "GET" &&
        pathname.startsWith("/mgmt/api/v1/") &&
        !pathname.startsWith("/mgmt/api/v1/identity/") &&
        !pathname.startsWith("/mgmt/api/v1/platform/"),
      )).toEqual([]);

      // LOGIN-13 & SHELL-02 & SHELL-09: Workspace switch preserves session epoch; Back/Forward updates active nav; refresh does not re-trigger default redirect
      const epochBeforeSwitch = predRoot.runtime.sessionManager.getSnapshot().epoch;
      await clickNode(byTestId(predRoot.dom.container, "workspace-tab-operations")!);
      await predRoot.flush();
      expect(predRoot.locationMock.pathname).toBe("/operations");
      expect(predRoot.runtime.sessionManager.getSnapshot().epoch).toBe(epochBeforeSwitch);

      // Browser Back via popstate updates active navigation to Portal
      await predRoot.emitPopState("/portal");
      expect(
        byTestId(predRoot.dom.container, "nav-link-portal-catalog")!.getAttribute("aria-current"),
      ).toBe("page");
      await predRoot.emitPopState("/operations");
      expect(
        byTestId(predRoot.dom.container, "nav-link-operations-status")!.getAttribute("aria-current"),
      ).toBe("page");

      await clickNode(byTestId(predRoot.dom.container, "account-menu-trigger")!);
      await clickNode(byTestId(predRoot.dom.container, "refresh-session-button")!);
      await predRoot.flush();
      expect(predRoot.locationMock.pathname).toBe("/operations");

      // LOGIN-15: Unexpected 401 session expiry captures current validated path & shows expiry guidance
      await act(async () => {
        predRoot.runtime.sessionManager.invalidateOnUnauthorized(epochBeforeSwitch);
      });
      await predRoot.flush();
      expect(byTestId(predRoot.dom.container, "session-expired-notice")).toBeDefined();
      expect(byTestId(predRoot.dom.container, "pending-return-to")!.textContent).toBe("/operations");
      await predRoot.submitLogin();
      await predRoot.flush();
      expect(predRoot.locationMock.pathname).toBe("/operations");
      expect(byTestId(predRoot.dom.container, "restored-route")!.textContent).toBe("/operations");
    } finally {
      await predRoot.close();
    }

    // LOGIN-08 & LOGIN-09: Valid explicit deep link takes precedence even when unauthorized (remains guarded)
    const explicitDeep = await mountApp({
      initialPath: "/portal",
      permissions: ["ml:dataset:read"],
      mgmtCaps: [{ id: "dataset-read", url: "/mgmt/api/v1/datasets", method: "GET", description: "Datasets" }],
      gwCaps: [],
    });
    try {
      await explicitDeep.flush();
      expect(byTestId(explicitDeep.dom.container, "pending-return-to")!.textContent).toBe("/portal");
      await explicitDeep.submitLogin();
      await explicitDeep.flush();
      expect(explicitDeep.locationMock.pathname).toBe("/portal");
      expect(byTestId(explicitDeep.dom.container, "forbidden-state")).toBeDefined();
    } finally {
      await explicitDeep.close();
    }

    // LOGIN-12: Manual navigation away from '/' while capabilities are loading cancels pending default redirect
    const manualCancel = await mountApp({
      initialPath: "/",
      permissions: ["ml:predict"],
      mgmtCaps: [],
      gwCaps: [{ id: "prediction-discovery", url: "/gateway/api/v1/prediction/endpoints", method: "GET", description: "Discover" }],
      delayCaps: true,
    });
    try {
      await manualCancel.flush();
      await manualCancel.submitLogin();
      expect(byTestId(manualCancel.dom.container, "default-workspace-loading")).toBeDefined();
      // User manually switches to Operations before capabilities resolve
      await clickNode(byTestId(manualCancel.dom.container, "workspace-tab-operations")!);
      await manualCancel.flush();
      expect(manualCancel.locationMock.pathname).toBe("/operations");
      // Now delayed capabilities resolve -> MUST stay on /operations!
      await manualCancel.releaseCaps();
      expect(manualCancel.locationMock.pathname).toBe("/operations");
    } finally {
      await manualCancel.close();
    }

    // LOGIN-10 & LOGIN-14 & LOGIN-17: Unsafe query stripped; explicit logout strips deep resource context; fresh runtime starts anonymous
    const unsafeAndLogout = await mountApp({
      initialPath: "/portal?token=secret",
      permissions: ["ml:dataset:read"],
      mgmtCaps: [{ id: "dataset-read", url: "/mgmt/api/v1/datasets", method: "GET", description: "Datasets" }],
      gwCaps: [],
    });
    try {
      await unsafeAndLogout.flush();
      expect(byTestId(unsafeAndLogout.dom.container, "pending-return-to")).toBeUndefined();
      await unsafeAndLogout.submitLogin();
      await unsafeAndLogout.flush();
      expect(unsafeAndLogout.locationMock.pathname).toBe("/studio");
      expect(unsafeAndLogout.locationMock.search).toBe("");

      // Logout via Account Menu returns to unauthenticated shell
      await clickNode(byTestId(unsafeAndLogout.dom.container, "account-menu-trigger")!);
      await clickNode(byTestId(unsafeAndLogout.dom.container, "sign-out-button")!);
      await unsafeAndLogout.flush();
      expect(byTestId(unsafeAndLogout.dom.container, "unauthenticated-shell")).toBeDefined();
    } finally {
      await unsafeAndLogout.close();
    }
  });
});
