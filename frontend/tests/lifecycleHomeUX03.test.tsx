/**
 * Deterministic unit and mounted React `<StrictMode>` regression suite for UX-PR03 —
 * Lifecycle Home Experience (`HOME-01` through `HOME-32`).
 *
 * Verifies:
 * - Compact Workspace Welcome, single collapsible 8-stage Lifecycle Guide, explicit Operator CLI
 *   boundary on Publish (no fake mutations/progress meters)
 * - Capability-aware Quick Actions across multi-role & degraded service combinations
 * - Optional Catalog / Approved Sources decision policy (no false "Catalog is disabled" claims,
 *   zero automatic `/catalog/connections` prefetch)
 * - Bounded `Recent activity & resources` previews, exact backend states/readiness, timestamp
 *   honesty, empty-page continuation, partial failure independence, stale-cache & epoch isolation
 * - Owner-visible training job observation, conditional unverified URL context, Back/Forward,
 *   clear-selected-job (zero `/cancel` requests), and bounded request/mutation counts
 */

import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "../src/app/App";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { LIFECYCLE_STAGES } from "../src/features/overview/LifecycleGuide";
import {
  formatOverviewUtcTimestamp,
  selectOverviewQuickActions,
} from "../src/features/overview/overviewActions";
import type {
  CapabilityLoadState,
  ValidatedCapability,
} from "../src/shared/capabilities/capabilities";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import {
  installReactStrictModeDom,
  type TestElement,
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

const EMPTY_CAP: CapabilityLoadState = { status: "empty", items: [], requestId: "req-empty" };

function makeCap(id: string, url: string, method: "GET" | "POST" = "GET"): ValidatedCapability {
  return { id, url, method, description: `Capability ${id}`, known: true, exposedInProxy: true };
}

function makeFailure(overrides: Partial<ApiFailure> = {}): ApiFailure {
  return {
    service: "management",
    status: 503,
    code: "UNAVAILABLE",
    message: "Service or backing dependency is temporarily unavailable.",
    requestId: "req-fail-01",
    retryable: true,
    retryAfterSeconds: null,
    outcome: "unavailable",
    isCursorError: false,
    causeKind: "http_error",
    ...overrides,
  };
}

function jsonRes(body: unknown, status = 200, requestId = "req-ux03-01"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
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

function getReactProps(el: TestElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

async function clickEl(el: TestElement): Promise<void> {
  await act(async () => {
    const props = getReactProps(el);
    if (typeof props["onClick"] === "function" && props["disabled"] !== true) {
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
    await new Promise((r) => setTimeout(r, 15));
  });
}

interface RequestLogEntry {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
}

interface MountedHomeOptions {
  readonly initialPath?: string;
  readonly username?: string;
  readonly permissions?: readonly string[];
  readonly mgmtCaps?: readonly { id: string; url: string; method: string; description: string }[];
  readonly gwCaps?: readonly { id: string; url: string; method: string; description: string }[];
  readonly mgmtCapsStatus?: number;
  readonly gwCapsStatus?: number;
  readonly datasetsHandler?: (call: number) => Response;
  readonly jobsHandler?: (call: number) => Response;
  readonly endpointsHandler?: (call: number) => Response;
  readonly jobDetailHandler?: (jobId: string) => Response;
}

const ALL_MGMT_CAP_ITEMS = [
  { id: "catalog", url: "/mgmt/api/v1/catalog/connections", method: "GET", description: "Catalog" },
  { id: "ingestion-submit", url: "/mgmt/api/v1/ingestion/available-sources", method: "GET", description: "Sources" },
  { id: "snapshot-read", url: "/mgmt/api/v1/ingestion/snapshots", method: "GET", description: "Snapshots" },
  { id: "dataset-build", url: "/mgmt/api/v1/datasets/builders", method: "GET", description: "Builders" },
  { id: "dataset-read", url: "/mgmt/api/v1/datasets", method: "GET", description: "Datasets" },
  { id: "training", url: "/mgmt/api/v1/training/recipes", method: "GET", description: "Training" },
  { id: "model-registry", url: "/mgmt/api/v1/model_registry/bindings", method: "GET", description: "Models" },
  { id: "deployment-read", url: "/mgmt/api/v1/deployments", method: "GET", description: "Deployments" },
  { id: "deployment-submit", url: "/mgmt/api/v1/deployments", method: "POST", description: "Deploy" },
];

const ALL_GW_CAP_ITEMS = [
  { id: "prediction-discovery", url: "/gateway/api/v1/prediction/endpoints", method: "GET", description: "Discover" },
  { id: "prediction", url: "/gateway/api/v1/prediction/predict", method: "POST", description: "Predict" },
];

async function mountAuthenticatedHome(options: MountedHomeOptions = {}) {
  const dom = installReactStrictModeDom();
  const initialUrl = new URL(options.initialPath ?? "/studio", ORIGIN);
  const locationMock = {
    origin: ORIGIN,
    href: initialUrl.href,
    pathname: initialUrl.pathname,
    search: initialUrl.search,
    hash: "",
  };
  vi.stubGlobal("location", locationMock);

  const syncHistory = (rawUrl: string) => {
    const parsed = new URL(rawUrl, ORIGIN);
    locationMock.pathname = parsed.pathname;
    locationMock.search = parsed.search;
    locationMock.href = parsed.href;
  };
  vi.stubGlobal("history", {
    pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) syncHistory(String(url));
    },
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) syncHistory(String(url));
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

  const requests: RequestLogEntry[] = [];
  let datasetsCalls = 0;
  let jobsCalls = 0;
  let endpointsCalls = 0;
  let activeUsername = options.username ?? "scientist_alpha";
  let activePermissions = [...(options.permissions ?? ["ml:catalog:read", "ml:ingest", "ml:dataset:read", "ml:dataset:manage", "ml:train", "ml:model:read", "ml:deploy", "ml:predict"])];

  const fetchImpl: typeof fetch = async (input, init) => {
    const parsed = new URL(String(input), ORIGIN);
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, pathname: parsed.pathname, search: parsed.search });

    if (parsed.pathname === "/mgmt/api/v1/platform/info") {
      return jsonRes(MGMT_INFO);
    }
    if (parsed.pathname === "/gateway/api/v1/platform/info") {
      return jsonRes(GW_INFO);
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/login") {
      return jsonRes({ access_token: `tok-${activeUsername}`, token_type: "bearer", expires_in: 3600 });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/me") {
      return jsonRes({
        user_id: `u-${activeUsername}`,
        tenant_id: "tenant-alpha",
        username: activeUsername,
        permissions: activePermissions,
      });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
      return new Response("", { status: 204, headers: { "X-Request-ID": "req-lo" } });
    }
    if (parsed.pathname === "/mgmt/api/v1/platform/capabilities") {
      if ((options.mgmtCapsStatus ?? 200) !== 200) {
        return jsonRes({ code: "ERR", message: "Management caps error" }, options.mgmtCapsStatus);
      }
      return jsonRes({ items: options.mgmtCaps ?? ALL_MGMT_CAP_ITEMS });
    }
    if (parsed.pathname === "/gateway/api/v1/platform/capabilities") {
      if ((options.gwCapsStatus ?? 200) !== 200) {
        return jsonRes({ code: "ERR", message: "Gateway caps error" }, options.gwCapsStatus);
      }
      return jsonRes({ items: options.gwCaps ?? ALL_GW_CAP_ITEMS });
    }
    if (parsed.pathname === "/mgmt/api/v1/datasets") {
      datasetsCalls += 1;
      if (options.datasetsHandler) {
        return options.datasetsHandler(datasetsCalls);
      }
      return jsonRes({
        items: [
          { dataset_id: "dataset-alpha", version_count: 3, last_published_at: 1700000000 },
          { dataset_id: "dataset-epoch-zero", version_count: 1, last_published_at: 0 },
        ],
        limit: 10,
        offset: 0,
        next_offset: 10,
      });
    }
    if (parsed.pathname === "/mgmt/api/v1/training/jobs") {
      jobsCalls += 1;
      if (options.jobsHandler) {
        return options.jobsHandler(jobsCalls);
      }
      return jsonRes({
        items: [
          {
            job_id: "job-running-01",
            state: "CANCEL_REQUESTED",
            phase: "cancelling",
            revision: 4,
            attempt_id: "att-4",
            spec_digest: "a".repeat(64),
            created_at: 1700001200,
            deadline: 1700004800,
            model_binding_id: null,
            error_code: null,
          },
          {
            job_id: "job-done-02",
            state: "SUCCEEDED",
            phase: "completed",
            revision: 2,
            attempt_id: "att-2",
            spec_digest: "b".repeat(64),
            created_at: 1700000100,
            deadline: 1700003700,
            model_binding_id: "bind-02",
            error_code: null,
          },
        ],
        limit: 10,
        offset: 0,
        next_offset: null,
      });
    }
    if (parsed.pathname.startsWith("/mgmt/api/v1/training/jobs/")) {
      const jobId = parsed.pathname.split("/").pop() ?? "job-running-01";
      if (options.jobDetailHandler) {
        return options.jobDetailHandler(jobId);
      }
      return jsonRes({
        job_id: jobId,
        state: "SUCCEEDED",
        phase: "completed",
        revision: 5,
        attempt_id: "att-5",
        spec_digest: "a".repeat(64),
        created_at: 1700001200,
        deadline: 1700004800,
        model_binding_id: "bind-01",
        error_code: null,
        failure: null,
        retry_of_job_id: null,
        status_url: `/mgmt/api/v1/training/jobs/${jobId}`,
      });
    }
    if (parsed.pathname === "/gateway/api/v1/prediction/endpoints") {
      endpointsCalls += 1;
      if (options.endpointsHandler) {
        return options.endpointsHandler(endpointsCalls);
      }
      return jsonRes({
        items: [
          {
            endpoint_id: "ep-synth-mlp",
            display_name: "Synthetic MLP",
            registered_model: "synth-mlp",
            model_version: "2",
            generation: 1,
            input_schema_version: "1",
            purpose: "demo",
            contract_status: "complete",
            readiness: "unknown",
            detail_url: "/gateway/api/v1/prediction/endpoints/ep-synth-mlp",
            predict_url: "/gateway/api/v1/prediction/predict",
          },
        ],
        next_cursor: null,
        observed_at: 1700002000,
      });
    }
    return jsonRes({ items: [], limit: 10, offset: 0, next_offset: null });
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

  const flush = async (ms = 25) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };

  const submitLogin = async (username = activeUsername) => {
    activeUsername = username;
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
      (props["onSubmit"] as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 35));
    });
  };

  const emitPopState = async (nextUrl: string) => {
    syncHistory(nextUrl);
    await act(async () => {
      for (const cb of winListeners.get("popstate") ?? []) {
        cb();
      }
      await new Promise((r) => setTimeout(r, 25));
    });
  };

  await flush();
  await submitLogin(activeUsername);
  await flush(40);

  return {
    dom,
    runtime,
    locationMock,
    requests,
    setNextIdentity: (username: string, perms: readonly string[]) => {
      activeUsername = username;
      activePermissions = [...perms];
    },
    submitLogin,
    emitPopState,
    flush,
    close: async () => {
      await act(async () => {
        root.unmount();
      });
      dom.teardown();
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UX03-T02 / T03 / T04: Quick Action decision policy, Optional Catalog fallback, and timestamps", () => {
  const fullMgmtCaps: CapabilityLoadState = {
    status: "available",
    items: [
      makeCap("catalog", "/mgmt/api/v1/catalog/connections"),
      makeCap("ingestion-submit", "/mgmt/api/v1/ingestion/available-sources"),
      makeCap("snapshot-read", "/mgmt/api/v1/ingestion/snapshots"),
      makeCap("dataset-build", "/mgmt/api/v1/datasets/builders"),
      makeCap("dataset-read", "/mgmt/api/v1/datasets"),
      makeCap("training", "/mgmt/api/v1/training/recipes"),
      makeCap("model-registry", "/mgmt/api/v1/model_registry/bindings"),
      makeCap("deployment-read", "/mgmt/api/v1/deployments"),
      makeCap("deployment-submit", "/mgmt/api/v1/deployments", "POST"),
    ],
    requestId: "req-full",
  };

  const gwCapsAvailable: CapabilityLoadState = {
    status: "available",
    items: [
      makeCap("prediction-discovery", "/gateway/api/v1/prediction/endpoints"),
      makeCap("prediction", "/gateway/api/v1/prediction/predict", "POST"),
    ],
    requestId: "req-gw",
  };

  it("HOME-03 / HOME-04: defines the exact 8-stage lifecycle order and explicit Operator CLI boundary on Publish", () => {
    expect(LIFECYCLE_STAGES.map((s) => s.label)).toEqual([
      "Discover",
      "Ingest",
      "Prepare",
      "Train",
      "Review",
      "Publish",
      "Deploy",
      "Predict",
    ]);
    const publish = LIFECYCLE_STAGES.find((s) => s.id === "publish")!;
    expect(publish.operatorCliOnly).toBe(true);
    expect(publish.candidateRouteIds).toBeUndefined();
  });

  it("HOME-05..HOME-17: selects truthful capability-aware Quick Actions across all role, Optional Catalog, loading, and degraded-service combinations", () => {
    // HOME-05 & HOME-12: Full-capability Studio -> 4 actions including Explore data (/studio/catalog)
    const full = selectOverviewQuickActions(
      { management: fullMgmtCaps, prediction: gwCapsAvailable },
      ["ml:catalog:read"],
    );
    expect(full.loading).toBe(false);
    expect(full.actions).toHaveLength(4);
    expect(full.actions.map((a) => [a.title, a.to])).toEqual([
      ["Explore data", "/studio/catalog"],
      ["Prepare datasets", "/studio/builders"],
      ["Train a model", "/studio/training/recipes"],
      ["Review models", "/studio/models"],
    ]);

    // HOME-13 & HOME-14: Catalog unadvertised, Approved Sources allowed -> Browse approved sources without "Catalog is disabled"
    const noCatalog = selectOverviewQuickActions(
      {
        management: {
          status: "available",
          items: fullMgmtCaps.items.filter((i) => i.id !== "catalog"),
          requestId: "req-nocat",
        },
        prediction: gwCapsAvailable,
      },
      ["ml:catalog:read", "ml:ingest"],
    );
    expect(noCatalog.actions[0]!.title).toBe("Browse approved sources");
    expect(noCatalog.actions[0]!.to).toBe("/studio/sources");
    expect(noCatalog.actions[0]!.description).toContain("Data Catalog is not currently advertised");
    expect(noCatalog.actions[0]!.description.toLowerCase()).not.toContain("catalog is disabled");

    // HOME-07: Read-only dataset account -> Browse datasets (NOT Prepare datasets / Create dataset)
    const readOnlyDs = selectOverviewQuickActions({
      management: {
        status: "available",
        items: [makeCap("dataset-read", "/mgmt/api/v1/datasets")],
        requestId: "req-ro",
      },
      prediction: EMPTY_CAP,
    });
    expect(readOnlyDs.actions.map((a) => a.title)).toContain("Browse datasets");
    expect(readOnlyDs.actions.map((a) => a.title)).not.toContain("Prepare datasets");
    expect(readOnlyDs.actions.map((a) => a.title)).not.toContain("Train a model");
    expect(readOnlyDs.actions.map((a) => a.title)).toContain("Observe training jobs");

    // HOME-08: Reviewer capability combination -> Review models prominent
    const reviewer = selectOverviewQuickActions({
      management: {
        status: "available",
        items: [makeCap("model-registry", "/mgmt/api/v1/model_registry/bindings")],
        requestId: "req-rev",
      },
      prediction: EMPTY_CAP,
    });
    expect(reviewer.actions[0]!.title).toBe("Review models");
    expect(reviewer.actions[0]!.to).toBe("/studio/models");

    // HOME-09: Deployment Operator -> Manage deployments prominent
    const deployer = selectOverviewQuickActions({
      management: {
        status: "available",
        items: [
          makeCap("deployment-read", "/mgmt/api/v1/deployments"),
          makeCap("deployment-submit", "/mgmt/api/v1/deployments", "POST"),
        ],
        requestId: "req-dep",
      },
      prediction: EMPTY_CAP,
    });
    expect(deployer.actions[0]!.title).toBe("Manage deployments");
    expect(deployer.actions[0]!.to).toBe("/studio/deployments");

    // HOME-10: Prediction-only user -> Browse services + owner-visible Observe training jobs + Platform status (zero unauthorized Management actions)
    const predOnly = selectOverviewQuickActions({
      management: EMPTY_CAP,
      prediction: gwCapsAvailable,
    });
    expect(predOnly.actions.map((a) => a.to)).toEqual([
      "/portal",
      "/studio/training/jobs",
      "/operations",
    ]);
    expect(predOnly.actions[0]!.description).toContain("Open Model Service Portal");

    // HOME-06 & HOME-11: Empty Management + Empty Prediction -> owner-visible jobs + Platform status only
    const emptyBoth = selectOverviewQuickActions({
      management: EMPTY_CAP,
      prediction: EMPTY_CAP,
    });
    expect(emptyBoth.actions.map((a) => a.to)).toEqual(["/studio/training/jobs", "/operations"]);

    // HOME-15: Capability discovery loading -> loading: true (no premature forbidden)
    const loading = selectOverviewQuickActions({
      management: { status: "loading" },
      prediction: { status: "loading" },
    });
    expect(loading.loading).toBe(true);
    expect(loading.actions).toEqual([]);

    // HOME-16: Management unavailable (503), Gateway available -> independent Services + Operations retained
    const mgmtDown = selectOverviewQuickActions({
      management: { status: "unavailable", failure: makeFailure({ service: "management" }) },
      prediction: gwCapsAvailable,
    });
    expect(mgmtDown.actions.map((a) => a.to)).toEqual(["/portal", "/operations"]);
    expect(mgmtDown.contextualNotice).toContain("Management API capability discovery is currently unavailable");

    // HOME-17: Gateway unavailable (503), Management available -> independent Management actions retained
    const gwDown = selectOverviewQuickActions({
      management: fullMgmtCaps,
      prediction: { status: "unavailable", failure: makeFailure({ service: "prediction" }) },
    });
    expect(gwDown.actions.map((a) => a.to)).toEqual([
      "/studio/catalog",
      "/studio/builders",
      "/studio/training/recipes",
      "/studio/models",
    ]);
    expect(gwDown.contextualNotice).toContain("Prediction Gateway capability discovery is currently unavailable");
  });

  it("HOME-26: formats valid timestamps including Unix epoch 0 without fabricating dates for missing/invalid values", () => {
    expect(formatOverviewUtcTimestamp(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(formatOverviewUtcTimestamp(1700000000)).toBe("2023-11-14T22:13:20.000Z");
    expect(formatOverviewUtcTimestamp(null)).toBe("Unavailable");
    expect(formatOverviewUtcTimestamp(undefined)).toBe("Unavailable");
    expect(formatOverviewUtcTimestamp(Number.NaN)).toBe("Unavailable");
    expect(formatOverviewUtcTimestamp("not-a-number")).toBe("Unavailable");
  });
});

describe("UX03 Mounted StrictMode Homepage: Welcome, Guide, Activity, Observation, Context, Isolation & Request Budget", () => {
  it("HOME-01, HOME-02, HOME-04, HOME-18..HOME-20, HOME-30..HOME-32: renders compact homepage, toggles guide, preserves exact resource states/timestamps, maintains observation across UI interactions, and respects request/mutation budget", async () => {
    const app = await mountAuthenticatedHome();
    try {
      // HOME-01: Compact Welcome rendered; redundant Authorized Workspace Entry Points & empty context card removed
      expect(byTestId(app.dom.container, "overview-welcome-header")!.textContent).toContain(
        "Welcome to Studio",
      );
      expect(byTestId(app.dom.container, "overview-entry-points")).toBeUndefined();
      expect(byTestId(app.dom.container, "lifecycle-context-card")).toBeUndefined();

      // HOME-02 & HOME-04: Lifecycle Guide expanded by default, explicit disclaimer & Operator CLI badge, keyboard-accessible toggle
      expect(byTestId(app.dom.container, "lifecycle-guide-disclaimer")!.textContent).toContain(
        "Workflow reference — not live completion status.",
      );
      expect(byTestId(app.dom.container, "lifecycle-publish-cli-badge")!.textContent).toContain(
        "Operator CLI required",
      );
      expect(byTestId(app.dom.container, "lifecycle-stage-link-publish")).toBeUndefined();

      const guideToggle = byTestId(app.dom.container, "lifecycle-guide-toggle")!;
      expect(guideToggle.getAttribute("aria-expanded")).toBe("true");
      await clickEl(guideToggle);
      expect(guideToggle.getAttribute("aria-expanded")).toBe("false");
      expect(byTestId(app.dom.container, "lifecycle-guide-body")).toBeUndefined();
      await clickEl(guideToggle);
      expect(guideToggle.getAttribute("aria-expanded")).toBe("true");
      expect(byTestId(app.dom.container, "lifecycle-guide-body")).toBeDefined();

      // HOME-18: Dataset preview with bounded footer & epoch-0 timestamp preserved
      const dsTable = byTestId(app.dom.container, "datasets-list")!;
      expect(dsTable.textContent).toContain("dataset-alpha");
      expect(dsTable.textContent).toContain("1970-01-01T00:00:00.000Z");
      expect(dsTable.textContent).toContain("Ordered by dataset ID");
      expect(dsTable.textContent).toContain("More pages available");

      // HOME-19: Training jobs preview preserves exact CANCEL_REQUESTED & SUCCEEDED states
      const jobsTable = byTestId(app.dom.container, "jobs-list")!;
      expect(jobsTable.textContent).toContain("job-running-01");
      expect(jobsTable.textContent).toContain("CANCEL_REQUESTED");
      expect(jobsTable.textContent).toContain("SUCCEEDED");

      // HOME-20: Assigned endpoints preview preserves complete contract and unknown readiness
      const epTable = byTestId(app.dom.container, "overview-endpoints-list")!;
      expect(epTable.textContent).toContain("ep-synth-mlp");
      expect(epTable.textContent).toContain("synth-mlp@2");
      expect(epTable.textContent).toContain("complete");
      expect(epTable.textContent).toContain("unknown");

      // HOME-31: Zero automatic `/catalog/connections` prefetch and zero unintended mutation POSTs after login
      expect(
        app.requests.filter((r) => r.pathname.includes("/catalog/connections")),
      ).toHaveLength(0);
      const nonLoginWrites = app.requests.filter(
        (r) => r.method !== "GET" && r.pathname !== "/mgmt/api/v1/identity/login",
      );
      expect(nonLoginWrites).toEqual([]);

      // HOME-32: Select training job -> toggle Lifecycle Guide & switch Activity filters -> observation panel remains mounted without refetching overview lists or issuing /cancel
      await clickEl(byTestId(app.dom.container, "select-job-job-running-01")!);
      await app.flush();
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeDefined();

      const requestsBeforePresentation = app.requests.length;
      await clickEl(byTestId(app.dom.container, "lifecycle-guide-toggle")!);
      await clickEl(byTestId(app.dom.container, "activity-filter-datasets")!);
      expect(byTestId(app.dom.container, "overview-jobs-section")).toBeUndefined();
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeDefined();
      await clickEl(byTestId(app.dom.container, "activity-filter-endpoints")!);
      expect(byTestId(app.dom.container, "overview-endpoints-section")).toBeDefined();
      await clickEl(byTestId(app.dom.container, "activity-filter-all")!);

      // Switching filters & collapsing guide triggered zero new list queries and zero /cancel calls
      const postPresentationListCalls = app.requests
        .slice(requestsBeforePresentation)
        .filter(
          (r) =>
            r.pathname === "/mgmt/api/v1/datasets" ||
            r.pathname === "/mgmt/api/v1/training/jobs" ||
            r.pathname === "/gateway/api/v1/prediction/endpoints" ||
            r.pathname.endsWith("/cancel"),
        );
      expect(postPresentationListCalls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("HOME-21, HOME-22, HOME-23, HOME-24, HOME-25: handles empty page with continuation, partial query failure, 403 stale-cache suppression, and principal/epoch isolation", async () => {
    // HOME-21 & HOME-22: Datasets fails with 503 while Jobs returns empty-with-continuation and Endpoints succeed
    const partial = await mountAuthenticatedHome({
      datasetsHandler: () => jsonRes({ code: "UNAVAILABLE", message: "Datasets unavailable" }, 503),
      jobsHandler: () => jsonRes({ items: [], limit: 10, offset: 0, next_offset: 10 }),
    });
    try {
      await partial.flush(60);
      // Datasets shows unavailable; Jobs shows empty page WITH continuation (never global empty); Endpoints still rendered!
      const jobsSection = byTestId(partial.dom.container, "jobs-list")!;
      expect(jobsSection.textContent).toContain("No training jobs on this page");
      expect(jobsSection.textContent).toContain("More pages available");
      expect(byTestId(partial.dom.container, "overview-endpoints-list")!.textContent).toContain(
        "ep-synth-mlp",
      );
    } finally {
      await partial.close();
    }

    // HOME-23, HOME-24, HOME-25: Principal/epoch switch clears previous-account rows cleanly and 403 suppresses cached rows
    let dsPhase = 1;
    const isolated = await mountAuthenticatedHome({
      username: "user_one",
      datasetsHandler: () => {
        if (dsPhase === 1) {
          return jsonRes({
            items: [{ dataset_id: "secret-tenant-ds", version_count: 1, last_published_at: 1700000000 }],
            limit: 10,
            offset: 0,
            next_offset: null,
          });
        }
        return jsonRes({ code: "FORBIDDEN", message: "Access denied" }, 403);
      },
    });
    try {
      expect(byTestId(isolated.dom.container, "datasets-list")!.textContent).toContain(
        "secret-tenant-ds",
      );
      // Sign out and sign in as second account whose datasets return 403 -> zero leakage of secret-tenant-ds
      dsPhase = 2;
      await clickEl(byTestId(isolated.dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(isolated.dom.container, "sign-out-button")!);
      await isolated.flush();
      isolated.setNextIdentity("user_two", ["ml:dataset:read"]);
      await isolated.submitLogin("user_two");
      await isolated.flush(50);

      expect(isolated.dom.container.textContent).not.toContain("secret-tenant-ds");
      expect(byTestId(isolated.dom.container, "datasets-error")!.textContent).toContain(
        "Datasets Restricted",
      );
    } finally {
      await isolated.close();
    }
  });

  it("HOME-27, HOME-28, HOME-29: renders conditional unverified URL context, clears job while preserving other params with zero /cancel calls, and synchronizes Back/Forward", async () => {
    const app = await mountAuthenticatedHome({
      initialPath: "/studio",
    });
    try {
      // Navigate while authenticated to a URL containing both valid refs and an invalid `binding` param
      await app.emitPopState("/studio?dataset=dataset-alpha&job=job-running-01&binding=../bad");
      await app.flush();

      // HOME-27: Conditional context banner visible with unverified badge, valid refs, and invalid-param notice
      expect(byTestId(app.dom.container, "lifecycle-context-card")).toBeDefined();
      expect(byTestId(app.dom.container, "unverified-context-badge")!.textContent).toContain(
        "Unverified URL Reference",
      );
      expect(byTestId(app.dom.container, "unverified-context-refs")!.textContent).toContain(
        "dataset=dataset-alpha",
      );
      expect(byTestId(app.dom.container, "unverified-context-refs")!.textContent).toContain(
        "job=job-running-01",
      );
      expect(byTestId(app.dom.container, "invalid-context-params-notice")!.textContent).toContain(
        "binding",
      );
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeDefined();

      // HOME-28: Clear Selected Job removes `job`, preserves `dataset=dataset-alpha`, issues zero /cancel calls
      await clickEl(byTestId(app.dom.container, "clear-selected-job-button")!);
      await app.flush();
      expect(app.locationMock.search).toContain("dataset=dataset-alpha");
      expect(app.locationMock.search).not.toContain("job=");
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeUndefined();
      expect(app.requests.filter((r) => r.pathname.endsWith("/cancel"))).toEqual([]);

      // HOME-29: Browser Back/Forward restores job selection and clears it cleanly
      await app.emitPopState("/studio?dataset=dataset-alpha&job=job-done-02");
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeDefined();
      await app.emitPopState("/studio");
      expect(byTestId(app.dom.container, "overview-selected-job-observation")).toBeUndefined();
      expect(byTestId(app.dom.container, "lifecycle-context-card")).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
