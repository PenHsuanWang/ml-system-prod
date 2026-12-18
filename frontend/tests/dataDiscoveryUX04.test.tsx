/**
 * Comprehensive unit and mounted React 19 `<StrictMode>` regression suite for
 * UX-PR04 — Governed Data Discovery Experience (`DISC-01` through `DISC-60`).
 *
 * Verifies:
 * - Pure domain contracts: identifier validation, qualified reference building, filtered-offset
 *   accumulation, duplicate/contradictory metadata handling, offset ceiling, single-connection
 *   auto-selection evidence rules, structured ApiFailure classification, and local filtering.
 * - Mounted `<StrictMode>` CatalogExplorerPage & full `<App>`: lazy request budgets, single
 *   connection one-time auto-select & collapse persistence, parent-scoped Load More, empty
 *   intermediate pages, duplicate click fencing, delayed parent-switch & refresh generation
 *   fencing, identical table names under distinct schemas, Table & Column Inspector exact
 *   semantics, race-safe clipboard copy, optional-profile vs ambiguous dependency errors,
 *   independent Approved Sources navigation-only handoff (0 mutations), root/descendant 403
 *   scoped cache cleanup, mid-session capability revocation/restoration, and session/principal
 *   isolation.
 */

import { notifyManager, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import { validateCatalogMetadataPage } from "../src/api/management/resourceValidation";
import { App } from "../src/app/App";
import { CapabilitiesProvider } from "../src/app/CapabilitiesContext";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import { CatalogExplorerPage } from "../src/features/data-discovery/CatalogExplorerPage";
import { getIngestionRecoveryStore } from "../src/features/ingestion/ingestionRecoveryStore";
import {
  appendConnectionsPage,
  appendMetadataPage,
  buildValidatedQualifiedTableRef,
  classifyCatalogFailure,
  createEmptyTierState,
  evaluateSingleConnectionAutoSelect,
  filterLoadedCatalogHierarchy,
} from "../src/features/data-discovery/catalogExplorerDomain";
import type { ApiFailure } from "../src/shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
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

function jsonRes(body: unknown, status = 200, requestId = "req-ux04"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

function makeFailure(overrides: Partial<ApiFailure> = {}): ApiFailure {
  return {
    service: "management",
    status: 503,
    code: "UNAVAILABLE",
    message: "Service unavailable",
    requestId: "req-fail-ux04",
    retryable: true,
    retryAfterSeconds: null,
    outcome: "unavailable",
    isCursorError: false,
    causeKind: "http_error",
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
        stopPropagation() {},
        currentTarget: el,
        target: el,
      };
      (props["onClick"] as (e: unknown) => void)(ev);
    }
    await new Promise((r) => setTimeout(r, 15));
  });
}

async function changeVal(el: TestElement, value: string): Promise<void> {
  await act(async () => {
    const props = getReactProps(el);
    if (typeof props["onChange"] === "function") {
      (props["onChange"] as (e: { target: { value: string }; currentTarget: { value: string } }) => void)({
        target: { value },
        currentTarget: { value },
      });
    }
    await new Promise((r) => setTimeout(r, 10));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error("Timed out waiting for UX-PR04 test condition");
}

function makeDualCaps(mgmtIds: readonly string[], gwIds: readonly string[] = []): DualCapabilityState {
  return {
    management:
      mgmtIds.length > 0
        ? {
            status: "available",
            items: mgmtIds.map((id) => ({
              id,
              method: "GET" as const,
              url: `/mgmt/api/v1/${id}`,
              description: id,
              known: true,
              exposedInProxy: true,
            })),
            requestId: "req-caps",
          }
        : { status: "empty", items: [], requestId: "req-caps-empty" },
    prediction:
      gwIds.length > 0
        ? {
            status: "available",
            items: gwIds.map((id) => ({
              id,
              method: "GET" as const,
              url: `/gateway/api/v1/${id}`,
              description: id,
              known: true,
              exposedInProxy: true,
            })),
            requestId: "req-gw",
          }
        : { status: "empty", items: [], requestId: "req-gw-empty" },
  };
}

interface RequestEntry {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
}

async function disposeMountedCatalog(
  root: ReturnType<typeof createRoot>,
  runtime: ReturnType<typeof createFrontendRuntime>,
  dom: ReturnType<typeof installReactStrictModeDom>,
): Promise<void> {
  await act(async () => {
    root.unmount();
    runtime.dispose();
    // Query observers schedule notifications on a timer. Keep the DOM installed
    // until cancellation and already queued notifications have drained.
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  dom.teardown();
}

async function mountStandaloneCatalog(options: {
  readonly handler: (url: URL, init?: RequestInit) => Promise<Response> | Response;
  readonly mgmtCaps?: readonly string[];
  readonly permissions?: readonly string[];
  readonly capabilityAdvertised?: boolean;
  readonly registerUnrelatedQuery?: boolean;
}) {
  const dom = installReactStrictModeDom();
  const loc = new URL("/studio/catalog", ORIGIN);
  vi.stubGlobal("location", loc);
  const winObj = globalThis.window as unknown as Record<string, unknown>;
  winObj["location"] = loc;
  winObj["addEventListener"] = () => {};
  winObj["removeEventListener"] = () => {};
  const requests: RequestEntry[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const parsed = new URL(String(input), ORIGIN);
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, pathname: parsed.pathname, search: parsed.search });

    if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
    if (parsed.pathname === "/mgmt/api/v1/identity/login") {
      return jsonRes({ access_token: "tok-ux04", token_type: "bearer", expires_in: 3600 });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/me") {
      return jsonRes({
        user_id: "u-disc-1",
        tenant_id: "tenant-alpha",
        username: "analyst_alpha",
        permissions: options.permissions ?? ["ml:catalog:read", "ml:ingest"],
      });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
      return new Response("", { status: 204 });
    }
    return options.handler(parsed, init);
  };

  const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl });
  const info = await runtime.managementClient.getPlatformInfo();
  runtime.sessionManager.applyIdentityDiscovery(info.data);
  await runtime.sessionManager.login({
    tenant_id: "tenant-alpha",
    username: "analyst_alpha",
    password: "synthetic-password",
  });

  const session = runtime.sessionManager.getSnapshot();
  const queryClient = runtime.queryCache.getSnapshot().client;
  const unrelatedKey = buildProtectedQueryKeyFromPrincipal(
    CONTRACT_BUILD_METADATA.deployment_profile,
    session.epoch,
    session.principal!,
    "management",
    "overview-datasets",
    [10],
  );
  const unrelatedData = { items: [{ dataset_id: "ds-preserved" }] };

  function UnrelatedObserver(): null {
    useQuery({
      queryKey: unrelatedKey,
      queryFn: async () => unrelatedData,
      staleTime: 60_000,
    });
    return null;
  }

  const root = createRoot(dom.container as unknown as HTMLElement);
  const renderWith = async (
    nextCaps: DualCapabilityState,
    nextSession = runtime.sessionManager.getSnapshot(),
    nextAdvertised = options.capabilityAdvertised ?? true,
  ) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/catalog">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={runtime}
                session={nextSession}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={nextCaps}
              >
                {options.registerUnrelatedQuery && <UnrelatedObserver />}
                <CatalogExplorerPage
                  runtime={runtime}
                  session={nextSession}
                  capabilityAdvertised={nextAdvertised}
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
  };

  await renderWith(makeDualCaps(options.mgmtCaps ?? ["catalog", "ingestion-submit"]));

  return {
    dom,
    runtime,
    queryClient,
    requests,
    unrelatedKey,
    unrelatedData,
    renderWith,
    close: async () => {
      await disposeMountedCatalog(root, runtime, dom);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UX-PR04 Pure Domain Contracts (DISC-03..DISC-08, DISC-17..DISC-21, DISC-26..DISC-28, DISC-36..DISC-37, DISC-41..DISC-45)", () => {
  it("DISC-03..DISC-08: enforces strict evidence rules for single-connection auto-selection", () => {
    // DISC-04: Complete offset-0 single valid connection -> auto-selects
    const unique = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-primary"], limit: 50, next_offset: null, has_more: false },
      0,
    );
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: unique,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBe("conn-primary");

    // DISC-05: Single item with has_more=true -> NO auto-selection
    const singleWithMore = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-primary"], limit: 50, next_offset: 50, has_more: true },
      0,
    );
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: singleWithMore,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // DISC-06: Empty page with continuation -> NO auto-selection, preserves nextOffset
    const emptyMore = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: [], limit: 50, next_offset: 50, has_more: true },
      0,
    );
    expect(emptyMore.nextOffset).toBe(50);
    expect(emptyMore.lastPageEmptyWithContinuation).toBe(true);
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: emptyMore,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // DISC-03: Multiple connections -> NO auto-selection
    const multi = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-a", "conn-b"], limit: 50, next_offset: null, has_more: false },
      0,
    );
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: multi,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // DISC-07: Malformed connection identity -> excluded AND blocks auto-selection
    const withInvalid = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-primary", "../bad-conn"], limit: 50, next_offset: null, has_more: false },
      0,
    );
    expect(withInvalid.items).toEqual(["conn-primary"]);
    expect(withInvalid.invalidEntryCount).toBe(1);
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: withInvalid,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // DISC-08: Duplicate connection identity -> deduplicated AND blocks auto-selection
    const withDup = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-primary", "conn-primary"], limit: 50, next_offset: null, has_more: false },
      0,
    );
    expect(withDup.items).toEqual(["conn-primary"]);
    expect(withDup.duplicateCount).toBe(1);
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: withDup,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // Offset ceiling -> blocks auto-selection
    const atCeiling = appendConnectionsPage(
      createEmptyTierState("g0"),
      { items: ["conn-primary"], limit: 50, next_offset: 1_000_050, has_more: true },
      0,
    );
    expect(atCeiling.ceilingReached).toBe(true);
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: atCeiling,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();

    // Already attempted or manual interaction -> blocks auto-selection (DISC-09, DISC-10)
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: unique,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: true,
        hasManualInteractionInGeneration: false,
      }),
    ).toBeNull();
    expect(
      evaluateSingleConnectionAutoSelect({
        isAuthenticated: true,
        isAccessBlocked: false,
        connections: unique,
        hasActiveFailure: false,
        alreadyAttemptedForGeneration: false,
        hasManualInteractionInGeneration: true,
      }),
    ).toBeNull();
  });

  it("DISC-17..DISC-21: validates filtered-offset append, empty intermediate page, invalid pagination, contradictory metadata, and offset ceiling", () => {
    // DISC-17 & DISC-18: Offset 0 -> 50 (empty with continuation) -> 100 (appended)
    let state = createEmptyTierState<any>("scope");
    state = appendMetadataPage(
      state,
      {
        items: [{ name: "tbl_a", table_type: "MANAGED", data_format: "DELTA" }],
        limit: 50,
        next_offset: 50,
        has_more: true,
        version_discovery: "unavailable",
      },
      0,
      "tables",
    );
    expect(state.items.map((i) => i.name)).toEqual(["tbl_a"]);
    expect(state.nextOffset).toBe(50);

    state = appendMetadataPage(
      state,
      {
        items: [],
        limit: 50,
        next_offset: 100,
        has_more: true,
        version_discovery: "unavailable",
      },
      50,
      "tables",
    );
    expect(state.lastPageEmptyWithContinuation).toBe(true);
    expect(state.nextOffset).toBe(100);

    state = appendMetadataPage(
      state,
      {
        items: [{ name: "tbl_b", table_type: "EXTERNAL", data_format: "DELTA" }],
        limit: 50,
        next_offset: null,
        has_more: false,
        version_discovery: "unavailable",
      },
      100,
      "tables",
    );
    expect(state.items.map((i) => i.name)).toEqual(["tbl_a", "tbl_b"]);
    expect(state.nextOffset).toBeNull();

    // Contradictory metadata on duplicate name fails closed
    const basePage = appendMetadataPage(
      createEmptyTierState("s-contra"),
      {
        items: [{ name: "tbl_a", table_type: "MANAGED", data_format: "DELTA" }],
        limit: 50,
        next_offset: 50,
        has_more: true,
        version_discovery: "unavailable",
      },
      0,
      "tables",
    );
    const contradicted = appendMetadataPage(
      basePage,
      {
        items: [{ name: "tbl_a", table_type: "EXTERNAL", data_format: "PARQUET" }],
        limit: 50,
        next_offset: null,
        has_more: false,
        version_discovery: "unavailable",
      },
      50,
      "tables",
    );
    expect(contradicted.contradictoryMetadataError).toContain("Contradictory metadata");
    expect(contradicted.items).toHaveLength(1);

    // DISC-19: Non-progressing offset fails closed
    const nonProgressing = appendMetadataPage(
      createEmptyTierState("s-np"),
      {
        items: [{ name: "cat_a" }],
        limit: 50,
        next_offset: 0,
        has_more: true,
        version_discovery: "unavailable",
      },
      0,
      "catalogs",
    );
    expect(nonProgressing.paginationError).toContain("strictly advance");
    expect(nonProgressing.items).toEqual([]);

    // DISC-20: Contradictory continuation fails closed
    const contradictoryHasMore = appendMetadataPage(
      createEmptyTierState("s-cm"),
      {
        items: [{ name: "cat_a" }],
        limit: 50,
        next_offset: null,
        has_more: true,
        version_discovery: "unavailable",
      },
      0,
      "catalogs",
    );
    expect(contradictoryHasMore.paginationError).toContain("has_more=true");

    // DISC-21: Offset ceiling retains current valid items and stops further requests
    const ceiling = appendMetadataPage(
      createEmptyTierState("s-ceil"),
      {
        items: [{ name: "cat_z" }],
        limit: 50,
        next_offset: 1_000_050,
        has_more: true,
        version_discovery: "unavailable",
      },
      0,
      "catalogs",
    );
    expect(ceiling.items.map((i) => i.name)).toEqual(["cat_z"]);
    expect(ceiling.ceilingReached).toBe(true);
    expect(ceiling.nextOffset).toBeNull();
  });

  it("DISC-36, DISC-37, DISC-41..DISC-45: validates qualified table references and structured failure classifications", () => {
    const validRef = buildValidatedQualifiedTableRef(
      {
        connectionRef: "conn-prod-01",
        catalog: "analytics",
        schema: "equipment",
        item: { name: "sensor_events" },
      },
      { connectionRef: "conn-prod-01", catalog: "analytics", schema: "equipment" },
      true,
    );
    expect(validRef?.qualifiedName).toBe("analytics.equipment.sensor_events");
    expect(validRef?.connectionRef).toBe("conn-prod-01");

    // DISC-37: Invalid identifiers, mismatched path, or unauthorized state reject copy reference
    expect(
      buildValidatedQualifiedTableRef(
        {
          connectionRef: "conn-prod-01",
          catalog: "analytics",
          schema: "equipment",
          item: { name: "bad;DROP TABLE" },
        },
        { connectionRef: "conn-prod-01", catalog: "analytics", schema: "equipment" },
        true,
      ),
    ).toBeNull();
    expect(
      buildValidatedQualifiedTableRef(
        {
          connectionRef: "conn-prod-01",
          catalog: "analytics",
          schema: "other_schema",
          item: { name: "sensor_events" },
        },
        { connectionRef: "conn-prod-01", catalog: "analytics", schema: "equipment" },
        true,
      ),
    ).toBeNull();
    expect(
      buildValidatedQualifiedTableRef(
        {
          connectionRef: "conn-prod-01",
          catalog: "analytics",
          schema: "equipment",
          item: { name: "sensor_events" },
        },
        { connectionRef: "conn-prod-01", catalog: "analytics", schema: "equipment" },
        false,
      ),
    ).toBeNull();

    // DISC-41 vs descendant 404
    expect(
      classifyCatalogFailure(makeFailure({ status: 404, code: "NOT_FOUND" }), "connections").kind,
    ).toBe("optional_profile_unavailable");
    expect(
      classifyCatalogFailure(makeFailure({ status: 404, code: "NOT_FOUND" }), "descendant").kind,
    ).toBe("not_found");

    // DISC-42: 503 DEPENDENCY_UNAVAILABLE stays neutral/ambiguous (never claims profile definitely unmounted)
    const dep = classifyCatalogFailure(
      makeFailure({ status: 503, code: "DEPENDENCY_UNAVAILABLE" }),
      "connections",
    );
    expect(dep.kind).toBe("dependency_unavailable");
    expect(dep.message).toContain("does not distinguish");

    // DISC-43, DISC-44, DISC-45
    expect(
      classifyCatalogFailure(makeFailure({ status: 503, code: "CATALOG_UNAVAILABLE" }), "descendant").kind,
    ).toBe("catalog_unavailable");
    expect(
      classifyCatalogFailure(makeFailure({ status: 504, code: "CATALOG_TIMEOUT" }), "descendant").kind,
    ).toBe("catalog_timeout");
    expect(
      classifyCatalogFailure(makeFailure({ status: 429, code: "CAPACITY_EXCEEDED" }), "descendant").kind,
    ).toBe("capacity_exceeded");
  });

  it("DISC-26..DISC-28: filters loaded hierarchy locally preserving ancestors and flags selected table outside filter", () => {
    const res = filterLoadedCatalogHierarchy({
      query: "sensor",
      connections: ["conn-a", "conn-b"],
      selectedConnection: "conn-a",
      catalogs: [{ name: "analytics" }, { name: "finance" }],
      selectedCatalog: "analytics",
      schemas: [{ name: "equipment" }, { name: "billing" }],
      selectedSchema: "equipment",
      tables: [{ name: "sensor_events" }, { name: "lot_summary" }],
      selectedTable: {
        connectionRef: "conn-a",
        catalog: "analytics",
        schema: "equipment",
        item: { name: "lot_summary" },
      },
    });
    expect(res.connections).toEqual(["conn-a"]);
    expect(res.catalogs.map((c) => c.name)).toEqual(["analytics"]);
    expect(res.schemas.map((s) => s.name)).toEqual(["equipment"]);
    expect(res.tables.map((t) => t.name)).toEqual(["sensor_events"]);
    expect(res.selectedTableOutsideFilter).toBe(true);
  });
});

describe("UX-PR04 Mounted <StrictMode> Explorer: Auto-select, Lazy Requests, Races, Inspector, Copy, Auth & Isolation", () => {
  it("DISC-01, DISC-04, DISC-09, DISC-10, DISC-11..DISC-16: auto-selects verified unique connection once, respects manual collapse, and enforces strict lazy loading", async () => {
    const app = await mountStandaloneCatalog({
      handler: (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({
            items: ["conn-unique"],
            limit: 50,
            next_offset: null,
            has_more: false,
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-unique/catalogs") {
          return jsonRes({
            items: [{ name: "analytics" }, { name: "archive" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-unique/schemas") {
          return jsonRes({
            items: [{ name: "equipment" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-unique/tables") {
          return jsonRes({
            items: [{ name: "sensor_events", table_type: "MANAGED", data_format: "DELTA" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-unique/columns") {
          return jsonRes({
            items: [
              {
                name: "event_id",
                native_type: "STRING",
                nullable: false,
                ingestion_type: "string",
                supported: true,
              },
            ],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({});
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-analytics") !== undefined);

      // DISC-01: Two-pane layout rendered
      expect(byTestId(app.dom.container, "catalog-explorer-pane")).toBeDefined();
      expect(byTestId(app.dom.container, "catalog-inspector-pane")).toBeDefined();

      // DISC-04, DISC-09, DISC-11: StrictMode double-mount may issue a cancelled initial mount probe
      // under gcTime:0, while auto-selection triggers exactly 1 catalogs read and 0 descendant reads.
      const catReqs = app.requests.filter((r) => r.pathname.startsWith("/mgmt/api/v1/catalog/"));
      expect(catReqs.filter((r) => r.pathname.endsWith("/connections")).length).toBeGreaterThanOrEqual(1);
      expect(catReqs.filter((r) => r.pathname.endsWith("/connections")).length).toBeLessThanOrEqual(2);
      expect(catReqs.filter((r) => r.pathname.endsWith("/catalogs"))).toHaveLength(1);
      expect(catReqs.filter((r) => r.pathname.endsWith("/schemas"))).toHaveLength(0);
      expect(catReqs.filter((r) => r.pathname.endsWith("/tables"))).toHaveLength(0);
      expect(catReqs.filter((r) => r.pathname.endsWith("/columns"))).toHaveLength(0);

      // DISC-10: User manually collapses auto-selected connection -> stays collapsed (does NOT reopen!)
      await clickEl(byTestId(app.dom.container, "catalog-connection-conn-unique")!);
      expect(byTestId(app.dom.container, "catalog-catalogs-panel")).toBeUndefined();
      // Re-expand -> reuses loaded catalogs without extra network calls!
      await clickEl(byTestId(app.dom.container, "catalog-connection-conn-unique")!);
      expect(byTestId(app.dom.container, "catalog-item-analytics")).toBeDefined();
      expect(
        app.requests.filter((r) => r.pathname.endsWith("/catalogs")),
      ).toHaveLength(1);

      // Explicit step-by-step lazy loading: catalog -> schema -> table -> columns (DISC-13..DISC-16)
      await clickEl(byTestId(app.dom.container, "catalog-item-analytics")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-equipment") !== undefined);
      expect(app.requests.filter((r) => r.pathname.endsWith("/schemas"))).toHaveLength(1);
      expect(app.requests.filter((r) => r.pathname.endsWith("/tables"))).toHaveLength(0);

      await clickEl(byTestId(app.dom.container, "catalog-schema-equipment")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-sensor_events") !== undefined);
      expect(app.requests.filter((r) => r.pathname.endsWith("/tables"))).toHaveLength(1);
      expect(app.requests.filter((r) => r.pathname.endsWith("/columns"))).toHaveLength(0);

      await clickEl(byTestId(app.dom.container, "catalog-table-select-sensor_events")!);
      await waitFor(() => byTestId(app.dom.container, "col-support-event_id") !== undefined);
      expect(app.requests.filter((r) => r.pathname.endsWith("/columns"))).toHaveLength(1);
      // Zero mutations anywhere
      expect(app.requests.filter((r) => r.method !== "GET" && !r.pathname.includes("/login"))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("DISC-05, DISC-22, DISC-23, DISC-24: prevents auto-select on continuation, fences rapid duplicate Load More, ignores late parent-switch and pre-Refresh responses", async () => {
    let releaseSecondPage: ((res: Response) => void) | null = null;
    let releaseStaleRefresh: ((res: Response) => void) | null = null;
    let phase: "initial" | "refresh1" | "refresh2" = "initial";

    const app = await mountStandaloneCatalog({
      handler: async (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          if (url.searchParams.get("offset") === "50") {
            return await new Promise<Response>((resolve) => {
              releaseSecondPage = resolve;
            });
          }
          if (phase === "initial") {
            return jsonRes({
              items: ["conn-first"],
              limit: 50,
              next_offset: 50,
              has_more: true,
            });
          }
          if (phase === "refresh1") {
            return await new Promise<Response>((resolve) => {
              releaseStaleRefresh = resolve;
            });
          }
          return jsonRes({
            items: ["conn-fresh-a", "conn-fresh-b"],
            limit: 50,
            next_offset: null,
            has_more: false,
          });
        }
        return jsonRes({
          items: [],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-connection-conn-first") !== undefined);

      // DISC-05: 1 connection returned with has_more=true -> NO auto-select (0 /catalogs requests)
      expect(byTestId(app.dom.container, "catalog-catalogs-panel")).toBeUndefined();
      expect(app.requests.filter((r) => r.pathname.endsWith("/catalogs"))).toHaveLength(0);

      // DISC-22: Rapid duplicate Load More clicks issue only 1 offset=50 request
      const loadMoreBtn = byTestId(app.dom.container, "catalog-connections-load-more")!;
      await clickEl(loadMoreBtn);
      await waitFor(() => releaseSecondPage !== null);
      await clickEl(loadMoreBtn);
      expect(
        app.requests.filter((r) => r.pathname.endsWith("/connections") && r.search.includes("offset=50")),
      ).toHaveLength(1);

      await act(async () => {
        releaseSecondPage!(
          jsonRes({
            items: ["conn-second"],
            limit: 50,
            next_offset: null,
            has_more: false,
          }),
        );
      });
      await waitFor(() => byTestId(app.dom.container, "catalog-connection-conn-second") !== undefined);

      // DISC-24 + F08: Normal Refresh deduplicates rapid clicks (single-flight mutex) and replaces
      // multi-page accumulated connections cleanly with fresh offset=0 evidence.
      phase = "refresh1";
      const reqsBeforeRefresh = app.requests.filter((r) => r.pathname.endsWith("/connections")).length;
      const refreshBtn = byTestId(app.dom.container, "catalog-refresh-button")!;
      await clickEl(refreshBtn);
      await waitFor(() => releaseStaleRefresh !== null);
      // Duplicate click while Refresh is in flight must NOT start a second concurrent fetch
      await clickEl(refreshBtn);
      expect(
        app.requests.filter((r) => r.pathname.endsWith("/connections")).length - reqsBeforeRefresh,
      ).toBe(1);

      await act(async () => {
        releaseStaleRefresh!(
          jsonRes({
            items: ["conn-fresh-a", "conn-fresh-b"],
            limit: 50,
            next_offset: null,
            has_more: false,
          }),
        );
      });
      await waitFor(() => byTestId(app.dom.container, "catalog-connection-conn-fresh-a") !== undefined);
      // Obsolete multi-page accumulated items replaced cleanly by fresh offset=0 reread
      expect(byTestId(app.dom.container, "catalog-connection-conn-first")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-connection-conn-second")).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("DISC-25..DISC-38: isolates identical table names across schemas, renders exact column semantics, filters locally with 0 calls, and fences race-safe clipboard copy", async () => {
    let releaseSlowColsTableA: ((res: Response) => void) | null = null;
    let releaseClipboardA: (() => void) | null = null;
    let copiedValues: string[] = [];
    let clipboardMode: "slow" | "fail" | "ok" = "ok";

    const mockWriteText = vi.fn((text: string) => {
      copiedValues.push(text);
      if (clipboardMode === "fail") {
        return Promise.reject(new Error("Clipboard denied"));
      }
      if (clipboardMode === "slow") {
        return new Promise<void>((resolve) => {
          releaseClipboardA = resolve;
        });
      }
      return Promise.resolve();
    });
    vi.stubGlobal("navigator", { clipboard: { writeText: mockWriteText } });

    const app = await mountStandaloneCatalog({
      handler: async (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({ items: ["conn-main"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-main/catalogs") {
          return jsonRes({
            items: [{ name: "analytics" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-main/schemas") {
          return jsonRes({
            items: [{ name: "schema_a" }, { name: "schema_b" }],
            limit: 50,
            next_offset: 50,
            has_more: true,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-main/tables") {
          const sch = url.searchParams.get("schema");
          if (sch === "schema_a") {
            return jsonRes({
              items: [{ name: "events", table_type: "MANAGED", data_format: "DELTA" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "events", table_type: null, data_format: null }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-main/columns") {
          const sch = url.searchParams.get("schema");
          if (sch === "schema_a") {
            return await new Promise<Response>((resolve) => {
              releaseSlowColsTableA = resolve;
            });
          }
          return jsonRes({
            items: [
              {
                name: "not_null_col",
                native_type: "BIGINT",
                nullable: false,
                ingestion_type: "int64",
                supported: true,
              },
              {
                name: "unsup_col",
                native_type: "ARRAY<STRING>",
                nullable: true,
                ingestion_type: null,
                supported: false,
              },
              {
                name: "unknown_col",
                native_type: null,
                nullable: null,
                ingestion_type: null,
                supported: null,
              },
            ],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({});
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-analytics") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-item-analytics")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-schema_a") !== undefined);

      // Select schema_a -> events (slow columns), trigger slow clipboard copy, then switch to schema_b -> events!
      await clickEl(byTestId(app.dom.container, "catalog-schema-schema_a")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-events") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-table-select-events")!);
      await waitFor(() => releaseSlowColsTableA !== null);

      expect(byTestId(app.dom.container, "catalog-qualified-ref")!.textContent).toBe(
        "analytics.schema_a.events",
      );

      // DISC-38: Start slow copy for schema_a.events
      clipboardMode = "slow";
      await clickEl(byTestId(app.dom.container, "catalog-copy-reference-button")!);

      // DISC-25 & DISC-30: Switch to schema_b -> events (same table name, different schema!)
      await clickEl(byTestId(app.dom.container, "catalog-schema-schema_b")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-events") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-table-select-events")!);
      await waitFor(() => byTestId(app.dom.container, "col-support-not_null_col") !== undefined);

      // Resolve slow columns and slow clipboard from schema_a late -> neither may pollute schema_b!
      await act(async () => {
        releaseSlowColsTableA!(
          jsonRes({
            items: [{ name: "stale_schema_a_col", native_type: "INT", nullable: true, supported: true }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          }),
        );
        releaseClipboardA?.();
      });

      expect(byTestId(app.dom.container, "catalog-qualified-ref")!.textContent).toBe(
        "analytics.schema_b.events",
      );
      expect(byTestId(app.dom.container, "col-support-stale_schema_a_col")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-copy-status")!.textContent).toBe("");

      // DISC-31..DISC-34: Exact Unknown, Unsupported, nullable=false, missing table_type/data_format
      expect(byTestId(app.dom.container, "catalog-meta-table-type")!.textContent).toBe("Unknown");
      expect(byTestId(app.dom.container, "catalog-meta-data-format")!.textContent).toBe("Unknown");
      expect(byTestId(app.dom.container, "col-nullable-not_null_col")!.textContent).toBe("false");
      expect(byTestId(app.dom.container, "col-support-not_null_col")!.textContent).toContain("Supported");
      expect(byTestId(app.dom.container, "col-support-unsup_col")!.textContent).toContain("Unsupported");
      expect(byTestId(app.dom.container, "col-support-unknown_col")!.textContent).toContain("Unknown");

      // DISC-36: Successful copy writes exact qualified reference (without connectionRef)
      clipboardMode = "ok";
      await clickEl(byTestId(app.dom.container, "catalog-copy-reference-button")!);
      expect(copiedValues[copiedValues.length - 1]).toBe("analytics.schema_b.events");
      expect(byTestId(app.dom.container, "catalog-copy-status")!.textContent).toContain(
        "copied to clipboard",
      );

      // DISC-38: Clipboard rejection displays truthful failure
      clipboardMode = "fail";
      await clickEl(byTestId(app.dom.container, "catalog-copy-reference-button")!);
      expect(byTestId(app.dom.container, "catalog-copy-status")!.textContent).toContain(
        "Failed to copy reference",
      );

      // DISC-26, DISC-27, DISC-28: Local filter issues 0 requests & shows incomplete-search notice
      const reqCountBeforeFilter = app.requests.length;
      await changeVal(byTestId(app.dom.container, "catalog-local-filter")!, "no_such_table_xyz");
      expect(app.requests.length).toBe(reqCountBeforeFilter);
      expect(byTestId(app.dom.container, "catalog-filter-no-matches")!.textContent).toContain(
        "Additional unloaded pages remain",
      );
      expect(byTestId(app.dom.container, "catalog-selected-outside-filter")).toBeDefined();

      // Local column filter also issues 0 requests
      await changeVal(byTestId(app.dom.container, "catalog-columns-local-filter")!, "unsup");
      expect(app.requests.length).toBe(reqCountBeforeFilter);
      expect(byTestId(app.dom.container, "col-support-unsup_col")).toBeDefined();
      expect(byTestId(app.dom.container, "col-support-not_null_col")).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("DISC-42, DISC-47, DISC-49, DISC-53, DISC-57, DISC-58: handles ambiguous dependency failure, catalog-only without Sources link, descendant 403 scoped cache cleanup, and capability revocation/restoration", async () => {
    let returnDescendant403 = false;
    let connectionsReads = 0;

    const app = await mountStandaloneCatalog({
      mgmtCaps: ["catalog"], // NO ingestion-submit -> DISC-49!
      permissions: ["ml:catalog:read"],
      registerUnrelatedQuery: true,
      handler: (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          connectionsReads += 1;
          return jsonRes({ items: ["conn-sec"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-sec/catalogs") {
          if (returnDescendant403) {
            return jsonRes(
              { code: "FORBIDDEN", message: "Policy grant revoked", request_id: "req-d403", retryable: false },
              403,
              "req-d403",
            );
          }
          return jsonRes({
            items: [{ name: "secure_cat" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-secure_cat") !== undefined);

      // DISC-49: No ingestion-submit -> zero Approved Sources links anywhere
      expect(byTestId(app.dom.container, "catalog-header-sources-link")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-inspector-sources-link")).toBeUndefined();

      // DISC-53 & DISC-57: Mid-session capability revocation clears metadata immediately; restoration requires fresh read
      await app.renderWith(makeDualCaps([]));
      expect(byTestId(app.dom.container, "catalog-capability-revoked")).toBeDefined();
      expect(app.dom.container.textContent).not.toContain("secure_cat");
      // Unrelated Management query remains intact (DISC-58)
      expect(app.queryClient.getQueryData(app.unrelatedKey)).toEqual(app.unrelatedData);

      const readsBeforeRestore = connectionsReads;
      await app.renderWith(makeDualCaps(["catalog"]));
      await waitFor(() => connectionsReads > readsBeforeRestore);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-secure_cat") !== undefined);

      // DISC-47 & DISC-58: Descendant 403 triggers Catalog-wide fail-closed cleanup while preserving unrelated query
      returnDescendant403 = true;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-connections-error") !== undefined);
      expect(byTestId(app.dom.container, "catalog-connections-error")!.textContent).toContain(
        "Catalog Discovery Restricted",
      );
      expect(app.dom.container.textContent).not.toContain("secure_cat");
      expect(byTestId(app.dom.container, "catalog-error-sources-link")).toBeUndefined();
      expect(app.queryClient.getQueryData(app.unrelatedKey)).toEqual(app.unrelatedData);
    } finally {
      await app.close();
    }
  });

  it("DISC-48, DISC-50, DISC-52, DISC-54, DISC-55, DISC-60: mounted <App> enforces zero Catalog requests for prediction-only principal, navigation-only Sources handoff, and principal/session isolation", async () => {
    const dom = installReactStrictModeDom();
    const initialUrl = new URL("/studio/catalog", ORIGIN);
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
    const winTarget = globalThis.window as unknown as Record<string, unknown>;
    winTarget["addEventListener"] = () => {};
    winTarget["removeEventListener"] = () => {};

    const requests: RequestEntry[] = [];
    let currentUser: "pred_only" | "unmounted_with_sources" | "cat_user_a" | "cat_user_b" = "pred_only";

    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input), ORIGIN);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ method, pathname: parsed.pathname, search: parsed.search });

      if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
      if (parsed.pathname === "/gateway/api/v1/platform/info") return jsonRes(GW_INFO);
      if (parsed.pathname === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: `tok-${currentUser}`, token_type: "bearer", expires_in: 3600 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
        return new Response("", { status: 204 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/me") {
        if (currentUser === "pred_only") {
          return jsonRes({ user_id: "u-p", tenant_id: "t-a", username: "pred_only", permissions: ["ml:predict"] });
        }
        if (currentUser === "unmounted_with_sources") {
          return jsonRes({
            user_id: "u-s",
            tenant_id: "t-a",
            username: "sources_user",
            permissions: ["ml:catalog:read", "ml:ingest"],
          });
        }
        return jsonRes({
          user_id: `u-${currentUser}`,
          tenant_id: "t-a",
          username: currentUser,
          permissions: ["ml:catalog:read"],
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/platform/capabilities") {
        if (currentUser === "pred_only") return jsonRes({ items: [] });
        if (currentUser === "unmounted_with_sources") {
          return jsonRes({
            items: [
              {
                id: "ingestion-submit",
                url: "/mgmt/api/v1/ingestion/available-sources",
                method: "GET",
                description: "Sources",
              },
            ],
          });
        }
        return jsonRes({
          items: [
            { id: "catalog", url: "/mgmt/api/v1/catalog/connections", method: "GET", description: "Catalog" },
          ],
        });
      }
      if (parsed.pathname === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({
          items:
            currentUser === "pred_only"
              ? [
                  {
                    id: "prediction-discovery",
                    url: "/gateway/api/v1/prediction/endpoints",
                    method: "GET",
                    description: "Discover",
                  },
                ]
              : [],
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/catalog/connections") {
        if (currentUser === "unmounted_with_sources") {
          return jsonRes({ detail: "Not Found" }, 404, "req-unmounted");
        }
        if (currentUser === "cat_user_a") {
          return jsonRes({ items: ["conn-secret-user-a"], limit: 50, next_offset: null, has_more: false });
        }
        return jsonRes({ items: ["conn-user-b"], limit: 50, next_offset: null, has_more: false });
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/available-sources") {
        return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false });
      }
      return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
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

    const loginAs = async (username: string) => {
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
      await changeVal(byTestId(dom.container, "tenant-input")!, "t-a");
      await changeVal(byTestId(dom.container, "username-input")!, username);
      await changeVal(byTestId(dom.container, "password-input")!, "synthetic-secret");
      await act(async () => {
        const props = getReactProps(byTestId(dom.container, "login-form")!);
        (props["onSubmit"] as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
        await new Promise((r) => setTimeout(r, 40));
      });
    };

    const signOut = async () => {
      await clickEl(byTestId(dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(dom.container, "sign-out-button")!);
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
    };

    try {
      // DISC-48: Prediction-only principal on /studio/catalog -> 0 Catalog API requests
      await loginAs("pred_only");
      await waitFor(() => dom.container.textContent.includes("Route Restricted"));
      expect(requests.filter((r) => r.pathname.includes("/catalog/"))).toHaveLength(0);

      // DISC-40, DISC-41, DISC-50, DISC-52: Unadvertised Catalog (404) + Authorized Approved Sources -> click handoff -> /studio/sources with 0 mutations
      await signOut();
      currentUser = "unmounted_with_sources";
      syncHistory("/studio/catalog");
      await loginAs("sources_user");
      await waitFor(() => byTestId(dom.container, "catalog-error-sources-link") !== undefined);
      expect(byTestId(dom.container, "catalog-connections-error")!.textContent).toContain(
        "Optional Catalog Profile Unavailable",
      );
      const reqCountBeforeHandoff = requests.length;
      await clickEl(byTestId(dom.container, "catalog-error-sources-link")!);
      await waitFor(() => locationMock.pathname === "/studio/sources");
      expect(requests.slice(reqCountBeforeHandoff).filter((r) => r.method !== "GET")).toEqual([]);

      // DISC-54 & DISC-55: User A sees conn-secret-user-a -> Sign out -> User B sees only conn-user-b (0 leakage)
      await signOut();
      currentUser = "cat_user_a";
      syncHistory("/studio/catalog");
      await loginAs("cat_user_a");
      await waitFor(() => byTestId(dom.container, "catalog-connection-conn-secret-user-a") !== undefined);

      await signOut();
      currentUser = "cat_user_b";
      syncHistory("/studio/catalog");
      await loginAs("cat_user_b");
      await waitFor(() => byTestId(dom.container, "catalog-connection-conn-user-b") !== undefined);
      expect(dom.container.textContent).not.toContain("conn-secret-user-a");
    } finally {
      await disposeMountedCatalog(root, runtime, dom);
    }
  });
});

describe("UX-PR04-FIX F01–F08 & PR #77 Integration Regressions", () => {
  it("F04: validateCatalogMetadataPage rejects malformed metadata field types while preserving Catalog-enabled/disabled compatibility", () => {
    const valid = validateCatalogMetadataPage({
      status: 200,
      requestId: "req-ok",
      contentType: "application/json",
      data: {
        items: [
          {
            name: "col_a",
            table_type: null,
            data_format: null,
            native_type: "BIGINT",
            nullable: false,
            ingestion_type: "int64",
            supported: true,
          },
          { name: "minimal_item" },
        ],
        limit: 50,
        next_offset: null,
        has_more: false,
        version_discovery: "unavailable",
      },
    });
    expect(valid.data.items).toHaveLength(2);

    const malformedPayloads = [
      [{ name: 42 }],
      [{ name: "col_bad_nullable", nullable: "false" }],
      [{ name: "col_bad_supported", supported: "yes" }],
      [{ name: "tbl_bad_type", table_type: 99 }],
      [{ name: "tbl_bad_format", data_format: true }],
      [{ name: "col_bad_native", native_type: [] }],
      [{ name: "col_bad_ingest", ingestion_type: {} }],
      [null],
    ];
    for (const badItems of malformedPayloads) {
      expect(() =>
        validateCatalogMetadataPage({
          status: 200,
          requestId: "req-bad",
          contentType: "application/json",
          data: {
            items: badItems as never,
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          },
        }),
      ).toThrow(/governed metadata contract/);
    }
  });

  it("F01: fences advertised-to-unadvertised Catalog transition, clearing prior descendants and requiring fresh Connections evidence", async () => {
    let connStatus = 200;
    let connCalls = 0;

    const app = await mountStandaloneCatalog({
      mgmtCaps: ["catalog", "ingestion-submit"],
      permissions: ["ml:catalog:read", "ml:ingest"],
      capabilityAdvertised: true,
      handler: (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          connCalls += 1;
          if (connStatus === 404) {
            return jsonRes({ detail: "Not Found" }, 404, "req-404");
          }
          return jsonRes({ items: ["conn-adv"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-adv/catalogs") {
          return jsonRes({
            items: [{ name: "adv_cat" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-adv_cat") !== undefined);
      const connCallsBeforeTransition = connCalls;

      // Transition from advertised -> unadvertised probe (same mounted component, ml:catalog:read still present)
      connStatus = 404;
      await app.renderWith(makeDualCaps(["ingestion-submit"]), app.runtime.sessionManager.getSnapshot(), false);

      // Prior descendant data cleared immediately and a fresh 1-attempt connections check executes
      expect(byTestId(app.dom.container, "catalog-item-adv_cat")).toBeUndefined();
      await waitFor(() => byTestId(app.dom.container, "catalog-connections-error") !== undefined);
      expect(connCalls).toBeGreaterThan(connCallsBeforeTransition);
      expect(byTestId(app.dom.container, "catalog-connections-error")!.textContent).toContain(
        "Optional Catalog Profile Unavailable",
      );
    } finally {
      await app.close();
    }
  });

  it("F02 & F03: fails closed on invalid Load More pagination (disabling descendants and copy), and recovers cleanly at offset=0 without refetching abandoned offset=50", async () => {
    let returnInvalidPage2 = true;
    const catOffsetsRequested: string[] = [];

    const app = await mountStandaloneCatalog({
      handler: (url) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({ items: ["conn-rec"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rec/catalogs") {
          const offset = url.searchParams.get("offset") ?? "0";
          catOffsetsRequested.push(offset);
          if (offset === "0") {
            return jsonRes({
              items: [{ name: "cat_valid" }],
              limit: 50,
              next_offset: returnInvalidPage2 ? 50 : null,
              has_more: returnInvalidPage2,
              version_discovery: "unavailable",
            });
          }
          // Invalid non-progressing offset=50 -> next_offset=50 with has_more=true!
          return jsonRes({
            items: [{ name: "cat_bad" }],
            limit: 50,
            next_offset: 50,
            has_more: true,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rec/schemas") {
          return jsonRes({
            items: [{ name: "sch_valid" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rec/tables") {
          return jsonRes({
            items: [{ name: "tbl_valid", table_type: "MANAGED", data_format: "DELTA" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rec/columns") {
          return jsonRes({
            items: [{ name: "id", native_type: "INT", nullable: false, ingestion_type: "int64", supported: true }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({});
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_valid") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-item-cat_valid")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_valid") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-schema-sch_valid")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-tbl_valid") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-table-select-tbl_valid")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-copy-reference-button") !== undefined);

      // Trigger invalid pagination on Catalogs Load More (offset=50)
      await clickEl(byTestId(app.dom.container, "catalog-catalogs-load-more")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-catalogs-pagination-error") !== undefined);

      // F03: Descendants, continuation, and copy reference fail closed immediately!
      expect(byTestId(app.dom.container, "catalog-copy-reference-button")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-catalogs-load-more")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-schemas-panel")).toBeUndefined();

      // F02: Click Retry/Recover -> resets cleanly to offset=0 via new tierGen (ZERO extra offset=50 calls!)
      returnInvalidPage2 = false;
      const offset50CountBeforeRecover = catOffsetsRequested.filter((o) => o === "50").length;
      let retryTarget: TestElement | undefined;
      walk(byTestId(app.dom.container, "catalog-catalogs-pagination-error")!, (el) => {
        if (!retryTarget && el.tagName === "BUTTON") retryTarget = el;
      });
      await clickEl(retryTarget!);
      await waitFor(() => byTestId(app.dom.container, "catalog-catalogs-pagination-error") === undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_valid") !== undefined);
      expect(catOffsetsRequested.filter((o) => o === "50")).toHaveLength(offset50CountBeforeRecover);
    } finally {
      await app.close();
    }
  });

  it("F07 & F08: supports Load More cancellation preserving valid prior rows, retries cancelled offset, and stops Sequential Refresh when parent disappears", async () => {
    let releasePage2Schemas: ((res: Response) => void) | null = null;
    let dropCatOnRefresh = false;

    const app = await mountStandaloneCatalog({
      handler: async (url, init) => {
        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({ items: ["conn-f78"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-f78/catalogs") {
          return jsonRes({
            items: dropCatOnRefresh ? [{ name: "cat_replacement" }] : [{ name: "cat_alpha" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-f78/schemas") {
          if (url.searchParams.get("offset") === "50") {
            if (!releasePage2Schemas) {
              return await new Promise<Response>((resolve, reject) => {
                releasePage2Schemas = resolve;
                init?.signal?.addEventListener("abort", () => {
                  const err = new Error("Aborted");
                  err.name = "AbortError";
                  reject(err);
                });
              });
            }
            return jsonRes({
              items: [{ name: "sch_page2" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "sch_page1" }],
            limit: 50,
            next_offset: 50,
            has_more: true,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-f78/tables") {
          return jsonRes({
            items: [{ name: "tbl_1", table_type: "MANAGED", data_format: "DELTA" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
      },
    });
    try {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_alpha") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-item-cat_alpha")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_page1") !== undefined);

      // F07: Click Load More schemas -> Cancel -> valid prior row sch_page1 preserved + calm cancelled banner
      await clickEl(byTestId(app.dom.container, "catalog-schemas-load-more")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schemas-cancel") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-schemas-cancel")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schemas-cancelled") !== undefined);
      expect(byTestId(app.dom.container, "catalog-schema-sch_page1")).toBeDefined();
      expect(byTestId(app.dom.container, "catalog-schemas-cancelled")!.textContent).toContain(
        "Previously loaded rows remain visible.",
      );

      // Retry cancelled Load More targets exact offset=50 and appends sch_page2
      await clickEl(byTestId(app.dom.container, "catalog-schemas-cancelled-retry")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_page2") !== undefined);
      expect(byTestId(app.dom.container, "catalog-schema-sch_page1")).toBeDefined();

      // Select sch_page1 -> tbl_1, then drop cat_alpha on Refresh -> Refresh stops before /schemas or /tables!
      await clickEl(byTestId(app.dom.container, "catalog-schema-sch_page1")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-tbl_1") !== undefined);

      dropCatOnRefresh = true;
      const reqCountBeforeDropRefresh = app.requests.length;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_replacement") !== undefined);
      const postDropReqs = app.requests.slice(reqCountBeforeDropRefresh);
      expect(postDropReqs.some((r) => r.pathname.endsWith("/schemas"))).toBe(false);
      expect(postDropReqs.some((r) => r.pathname.endsWith("/tables"))).toBe(false);
      expect(byTestId(app.dom.container, "catalog-schema-sch_page1")).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe("UX-PR04 Final Review Closure — RF01 & RF02", () => {
  it("RF01-1..5: Sequential Refresh unifies pure domain acceptance (valid parent continues; contradictory duplicate, invalid pagination, malformed metadata, and missing selected parent each stop before the next descendant)", async () => {
    let refreshMode:
      | "valid_v1"
      | "valid_v2"
      | "contradictory_tables"
      | "invalid_schemas_pagination"
      | "malformed_catalogs"
      | "missing_schema" = "valid_v1";

    const requestLog: string[] = [];
    const tierTag = (url: URL): string | null => {
      const off = url.searchParams.get("offset") ?? "0";
      if (url.pathname.endsWith("/catalog/connections")) return `connections:${off}`;
      if (url.pathname.endsWith("/catalogs")) return `catalogs:${off}`;
      if (url.pathname.endsWith("/schemas")) return `schemas:${off}`;
      if (url.pathname.endsWith("/tables")) return `tables:${off}`;
      if (url.pathname.endsWith("/columns")) return `columns:${off}`;
      return null;
    };

    const app = await mountStandaloneCatalog({
      handler: (url) => {
        const tag = tierTag(url);
        if (tag) requestLog.push(tag);

        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({ items: ["conn-rf01"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rf01/catalogs") {
          if (refreshMode === "malformed_catalogs") {
            return jsonRes({
              items: [{ name: "cat_a", nullable: "not-a-boolean" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "cat_a" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rf01/schemas") {
          if (refreshMode === "invalid_schemas_pagination") {
            return jsonRes({
              items: [{ name: "sch_a" }],
              limit: 50,
              next_offset: 0,
              has_more: true,
              version_discovery: "unavailable",
            });
          }
          if (refreshMode === "missing_schema") {
            return jsonRes({
              items: [{ name: "sch_other" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "sch_a" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rf01/tables") {
          if (refreshMode === "contradictory_tables") {
            return jsonRes({
              items: [
                { name: "tbl_a", table_type: "MANAGED", data_format: "DELTA" },
                { name: "tbl_a", table_type: "VIEW", data_format: "PARQUET" },
              ],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "tbl_a", table_type: "MANAGED", data_format: "DELTA" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-rf01/columns") {
          return jsonRes({
            items: [
              {
                name: refreshMode === "valid_v2" ? "col_a_v2" : "col_a",
                native_type: "STRING",
                nullable: false,
                ingestion_type: "string",
                supported: true,
              },
            ],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({});
      },
    });

    const selectFullPath = async () => {
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_a") !== undefined);
      const catEl = byTestId(app.dom.container, "catalog-item-cat_a")!;
      if (catEl.getAttribute("aria-expanded") !== "true") {
        await clickEl(catEl);
      }
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_a") !== undefined);
      const schEl = byTestId(app.dom.container, "catalog-schema-sch_a")!;
      if (schEl.getAttribute("aria-expanded") !== "true") {
        await clickEl(schEl);
      }
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-tbl_a") !== undefined);
      if (!byTestId(app.dom.container, "catalog-copy-reference-button")) {
        await clickEl(byTestId(app.dom.container, "catalog-table-select-tbl_a")!);
        await waitFor(() => byTestId(app.dom.container, "catalog-copy-reference-button") !== undefined);
      }
      await waitFor(() => byTestId(app.dom.container, "catalog-columns-table") !== undefined);
    };

    const clickFirstButtonInside = async (testId: string) => {
      const container = byTestId(app.dom.container, testId)!;
      let btn: TestElement | undefined;
      walk(container, (el) => {
        if (!btn && el.tagName === "BUTTON" && el.textContent.includes("Retry")) btn = el;
      });
      await clickEl(btn!);
    };

    try {
      await selectFullPath();
      expect(byTestId(app.dom.container, "catalog-columns-table")!.textContent).toContain("col_a");

      // RF01-1: Valid current parent continues sequentially across all 5 tiers
      refreshMode = "valid_v2";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() =>
        byTestId(app.dom.container, "catalog-columns-table")?.textContent.includes("col_a_v2") ?? false,
      );
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual([
        "connections:0",
        "catalogs:0",
        "schemas:0",
        "tables:0",
        "columns:0",
      ]);

      // RF01-2: Contradictory duplicate parent metadata in Tables stops BEFORE /columns!
      refreshMode = "contradictory_tables";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-tables-contradictory-error") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual(["connections:0", "catalogs:0", "schemas:0", "tables:0"]);
      expect(byTestId(app.dom.container, "catalog-tables-contradictory-error")!.textContent).toContain(
        "Contradictory metadata",
      );
      expect(byTestId(app.dom.container, "catalog-copy-reference-button")).toBeUndefined();

      // Recover Tables cleanly back to full path
      refreshMode = "valid_v1";
      await clickFirstButtonInside("catalog-tables-contradictory-error");
      await waitFor(() => byTestId(app.dom.container, "catalog-tables-contradictory-error") === undefined);
      await selectFullPath();

      // RF01-3: Invalid pagination in Schemas stops BEFORE /tables and /columns!
      refreshMode = "invalid_schemas_pagination";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schemas-pagination-error") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual(["connections:0", "catalogs:0", "schemas:0"]);
      expect(byTestId(app.dom.container, "catalog-copy-reference-button")).toBeUndefined();

      // Recover Schemas cleanly back to full path
      refreshMode = "valid_v1";
      await clickFirstButtonInside("catalog-schemas-pagination-error");
      await waitFor(() => byTestId(app.dom.container, "catalog-schemas-pagination-error") === undefined);
      await selectFullPath();

      // RF01-4: Malformed metadata in Catalogs (rejected by validateCatalogMetadataPage) stops BEFORE /schemas, /tables, /columns!
      refreshMode = "malformed_catalogs";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-catalogs-error") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual(["connections:0", "catalogs:0"]);
      expect(byTestId(app.dom.container, "catalog-copy-reference-button")).toBeUndefined();

      // Recover Catalogs cleanly back to full path
      refreshMode = "valid_v1";
      await clickFirstButtonInside("catalog-catalogs-error");
      await waitFor(() => byTestId(app.dom.container, "catalog-catalogs-error") === undefined);
      await selectFullPath();

      // RF01-5: Missing selected parent in Schemas stops BEFORE /tables and /columns!
      refreshMode = "missing_schema";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_other") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual(["connections:0", "catalogs:0", "schemas:0"]);
      expect(byTestId(app.dom.container, "catalog-schema-sch_a")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-copy-reference-button")).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("RF01-6..8: Refresh after accumulated multi-page loads replaces obsolete items without old-offset requests, and superseded Refresh cannot append obsolete results or initiate descendants", async () => {
    let phase: "initial_multipage" | "refreshed_fresh" | "superseded_pending" | "superseded_retry_ok" =
      "initial_multipage";
    let releaseSupersededCatalogs: ((res: Response) => void) | null = null;
    const requestLog: string[] = [];

    const app = await mountStandaloneCatalog({
      handler: async (url) => {
        const off = url.searchParams.get("offset") ?? "0";
        if (url.pathname.endsWith("/catalog/connections")) requestLog.push(`connections:${off}`);
        else if (url.pathname.endsWith("/catalogs")) requestLog.push(`catalogs:${off}`);
        else if (url.pathname.endsWith("/schemas")) requestLog.push(`schemas:${off}`);
        else if (url.pathname.endsWith("/tables")) requestLog.push(`tables:${off}`);
        else if (url.pathname.endsWith("/columns")) requestLog.push(`columns:${off}`);

        if (url.pathname === "/mgmt/api/v1/catalog/connections") {
          return jsonRes({ items: ["conn-mp"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-mp/catalogs") {
          if (phase === "superseded_pending") {
            // Deliberately ignore AbortSignal to simulate a late-arriving obsolete response
            return await new Promise<Response>((resolve) => {
              releaseSupersededCatalogs = resolve;
            });
          }
          if (phase === "superseded_retry_ok") {
            return jsonRes({
              items: [{ name: "cat_authoritative" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          if (phase === "refreshed_fresh") {
            return jsonRes({
              items: [{ name: "cat_1" }, { name: "cat_fresh" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          if (off === "0") {
            return jsonRes({
              items: [{ name: "cat_1" }],
              limit: 50,
              next_offset: 50,
              has_more: true,
              version_discovery: "unavailable",
            });
          }
          if (off === "50") {
            return jsonRes({
              items: [{ name: "cat_2" }],
              limit: 50,
              next_offset: 100,
              has_more: true,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "cat_3" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-mp/schemas") {
          if (phase === "refreshed_fresh") {
            return jsonRes({
              items: [{ name: "sch_1" }, { name: "sch_fresh" }],
              limit: 50,
              next_offset: null,
              has_more: false,
              version_discovery: "unavailable",
            });
          }
          if (off === "0") {
            return jsonRes({
              items: [{ name: "sch_1" }],
              limit: 50,
              next_offset: 50,
              has_more: true,
              version_discovery: "unavailable",
            });
          }
          return jsonRes({
            items: [{ name: "sch_2" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-mp/tables") {
          return jsonRes({
            items: [{ name: "tbl_1", table_type: "MANAGED", data_format: "DELTA" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        if (url.pathname === "/mgmt/api/v1/catalog/conn-mp/columns") {
          return jsonRes({
            items: [{ name: "col_1", native_type: "INT", nullable: false, ingestion_type: "int64", supported: true }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({});
      },
    });

    try {
      // Accumulate 3 pages of catalogs (offsets 0, 50, 100) and 2 pages of schemas (offsets 0, 50)
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_1") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-catalogs-load-more")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_2") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-catalogs-load-more")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_3") !== undefined);

      await clickEl(byTestId(app.dom.container, "catalog-item-cat_1")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_1") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-schemas-load-more")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_2") !== undefined);

      await clickEl(byTestId(app.dom.container, "catalog-schema-sch_1")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-table-select-tbl_1") !== undefined);
      await clickEl(byTestId(app.dom.container, "catalog-table-select-tbl_1")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-columns-table") !== undefined);

      // RF01-6 & RF01-7: Refresh at nonzero offsets replaces multi-page evidence cleanly with ZERO old-offset requests
      phase = "refreshed_fresh";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_fresh") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-schema-sch_fresh") !== undefined);
      await waitFor(() => byTestId(app.dom.container, "catalog-refresh-button")?.disabled === false);
      expect(requestLog).toEqual([
        "connections:0",
        "catalogs:0",
        "schemas:0",
        "tables:0",
        "columns:0",
      ]);
      expect(requestLog.some((entry) => entry.endsWith(":50") || entry.endsWith(":100"))).toBe(false);
      expect(byTestId(app.dom.container, "catalog-item-cat_2")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-item-cat_3")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-schema-sch_2")).toBeUndefined();

      // RF01-8: Superseded refresh cannot append obsolete results or initiate descendants
      phase = "superseded_pending";
      requestLog.length = 0;
      await clickEl(byTestId(app.dom.container, "catalog-refresh-button")!);
      await waitFor(() => releaseSupersededCatalogs !== null);

      // Supersede Refresh by cancelling Catalogs, then running an authoritative Retry
      await clickEl(byTestId(app.dom.container, "catalog-catalogs-cancel")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-catalogs-cancelled") !== undefined);

      phase = "superseded_retry_ok";
      await clickEl(byTestId(app.dom.container, "catalog-catalogs-cancelled-retry")!);
      await waitFor(() => byTestId(app.dom.container, "catalog-item-cat_authoritative") !== undefined);

      // Now deliver the obsolete response from the superseded refresh late!
      const reqsBeforeLateResolve = requestLog.length;
      await act(async () => {
        releaseSupersededCatalogs!(
          jsonRes({
            items: [{ name: "cat_1" }, { name: "cat_obsolete_superseded" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(byTestId(app.dom.container, "catalog-item-cat_obsolete_superseded")).toBeUndefined();
      expect(byTestId(app.dom.container, "catalog-item-cat_authoritative")).toBeDefined();
      expect(requestLog.slice(reqsBeforeLateResolve)).toEqual([]);
      expect(requestLog.some((e) => e.startsWith("schemas:") || e.startsWith("tables:") || e.startsWith("columns:"))).toBe(
        false,
      );
    } finally {
      await app.close();
    }
  });

  it("RF02-A: actual mounted <App> fences advertised-to-unadvertised Catalog transitions (pending isolation, late obsolete response rejection, and truthful 404 / 200 / 403 outcomes)", async () => {
    const dom = installReactStrictModeDom();
    const initialUrl = new URL("/studio/catalog", ORIGIN);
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
    const winTarget = globalThis.window as unknown as Record<string, unknown>;
    winTarget["addEventListener"] = () => {};
    winTarget["removeEventListener"] = () => {};

    let catalogAdvertised = true;
    let holdNextConnections = false;
    let releaseHeldConnections: ((res: Response) => void) | null = null;
    let holdNextCatalogs = false;
    let releaseHeldCatalogs: ((res: Response) => void) | null = null;
    let connectionsResult: { status: 200; items: string[] } | { status: 404 } | { status: 403 } = {
      status: 200,
      items: ["conn-app-adv"],
    };
    let catalogName = "cat_secret_adv";
    const requests: RequestEntry[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input), ORIGIN);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ method, pathname: parsed.pathname, search: parsed.search });

      if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
      if (parsed.pathname === "/gateway/api/v1/platform/info") return jsonRes(GW_INFO);
      if (parsed.pathname === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: "tok-rf02", token_type: "bearer", expires_in: 3600 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
        return new Response("", { status: 204 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/me") {
        return jsonRes({
          user_id: "u-rf02",
          tenant_id: "t-a",
          username: "rf02_analyst",
          permissions: ["ml:catalog:read", "ml:ingest"],
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/platform/capabilities") {
        const items = [
          ...(catalogAdvertised
            ? [{ id: "catalog", url: "/mgmt/api/v1/catalog/connections", method: "GET", description: "Catalog" }]
            : []),
          {
            id: "ingestion-submit",
            url: "/mgmt/api/v1/ingestion/available-sources",
            method: "GET",
            description: "Sources",
          },
        ];
        return jsonRes({ items });
      }
      if (parsed.pathname === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({ items: [] });
      }
      if (parsed.pathname === "/mgmt/api/v1/catalog/connections") {
        if (holdNextConnections) {
          holdNextConnections = false;
          return await new Promise<Response>((resolve) => {
            releaseHeldConnections = resolve;
          });
        }
        if (connectionsResult.status === 404) {
          return jsonRes({ detail: "Not Found" }, 404, "req-rf02-404");
        }
        if (connectionsResult.status === 403) {
          return jsonRes(
            { code: "FORBIDDEN", message: "Catalog read revoked", request_id: "req-rf02-403", retryable: false },
            403,
            "req-rf02-403",
          );
        }
        return jsonRes({ items: connectionsResult.items, limit: 50, next_offset: null, has_more: false });
      }
      if (parsed.pathname.endsWith("/catalogs")) {
        if (holdNextCatalogs) {
          holdNextCatalogs = false;
          return await new Promise<Response>((resolve) => {
            releaseHeldCatalogs = resolve;
          });
        }
        return jsonRes({
          items: [{ name: catalogName }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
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

    try {
      // 1. Initial authorized populated Catalog inside real <App>
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
      await changeVal(byTestId(dom.container, "tenant-input")!, "t-a");
      await changeVal(byTestId(dom.container, "username-input")!, "rf02_analyst");
      await changeVal(byTestId(dom.container, "password-input")!, "synthetic-secret");
      await act(async () => {
        const props = getReactProps(byTestId(dom.container, "login-form")!);
        (props["onSubmit"] as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
        await new Promise((r) => setTimeout(r, 40));
      });
      await waitFor(() => byTestId(dom.container, "catalog-item-cat_secret_adv") !== undefined);

      // Start a slow advertised Refresh on catalogs so we have an obsolete in-flight response ready
      holdNextCatalogs = true;
      await clickEl(byTestId(dom.container, "catalog-refresh-button")!);
      await waitFor(() => releaseHeldCatalogs !== null);

      // 2. Remove Catalog advertisement via real Management capabilities refetch while principal retains ml:catalog:read
      catalogAdvertised = false;
      holdNextConnections = true;
      const reqsBeforeTransition = requests.length;
      const sessionSnap = runtime.sessionManager.getSnapshot();
      const capQueryKey = buildProtectedQueryKeyFromPrincipal(
        CONTRACT_BUILD_METADATA.deployment_profile,
        sessionSnap.epoch,
        sessionSnap.principal!,
        "management",
        "capabilities",
      );
      await act(async () => {
        await runtime.queryCache.getSnapshot().client.refetchQueries({ queryKey: capQueryKey, exact: true });
      });

      // Wait until the fresh unadvertised Connections verification is pending
      await waitFor(() => releaseHeldConnections !== null);

      // Prior protected metadata MUST be hidden immediately and ZERO obsolete descendant requests may occur while pending
      expect(byTestId(dom.container, "catalog-item-cat_secret_adv")).toBeUndefined();
      expect(dom.container.textContent).not.toContain("cat_secret_adv");
      const duringPending = requests.slice(reqsBeforeTransition);
      expect(duringPending.filter((r) => r.pathname === "/mgmt/api/v1/catalog/connections")).toHaveLength(1);
      expect(
        duringPending.filter(
          (r) =>
            r.pathname.endsWith("/catalogs") ||
            r.pathname.endsWith("/schemas") ||
            r.pathname.endsWith("/tables") ||
            r.pathname.endsWith("/columns"),
        ),
      ).toHaveLength(0);

      // Deliver the obsolete advertised catalogs response late -> MUST NOT restore previous metadata!
      await act(async () => {
        releaseHeldCatalogs!(
          jsonRes({
            items: [{ name: "cat_secret_adv" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(byTestId(dom.container, "catalog-item-cat_secret_adv")).toBeUndefined();
      expect(dom.container.textContent).not.toContain("cat_secret_adv");

      // 3. Outcome A — Optional-profile 404 handled truthfully with Browse approved sources handoff
      await act(async () => {
        releaseHeldConnections!(jsonRes({ detail: "Not Found" }, 404, "req-rf02-404"));
        await new Promise((r) => setTimeout(r, 30));
      });
      await waitFor(() => byTestId(dom.container, "catalog-connections-error") !== undefined);
      expect(byTestId(dom.container, "catalog-connections-error")!.textContent).toContain(
        "Optional Catalog Profile Unavailable",
      );
      expect(byTestId(dom.container, "catalog-error-sources-link")).toBeDefined();

      // 4. Outcome B — In-place <App> transition (advertised -> unadvertised without intermediate unmount) -> fresh 200 success
      catalogAdvertised = true;
      connectionsResult = { status: 200, items: ["conn-adv-2"] };
      catalogName = "cat_adv_2";
      await act(async () => {
        await runtime.queryCache.getSnapshot().client.refetchQueries({ queryKey: capQueryKey, exact: true });
      });
      await waitFor(() => byTestId(dom.container, "catalog-item-cat_adv_2") !== undefined);

      // Update capabilities in-place (no intermediate loading unmount) so App switches capabilityAdvertised true -> false directly
      releaseHeldConnections = null;
      holdNextConnections = true;
      catalogName = "cat_unadv_fresh";
      const reqsBeforeInPlace = requests.length;
      await act(async () => {
        runtime.queryCache.getSnapshot().client.setQueryData(capQueryKey, {
          status: 200,
          requestId: "req-cap-inplace",
          contentType: "application/json",
          data: [
            {
              id: "ingestion-submit",
              url: "/mgmt/api/v1/ingestion/available-sources",
              method: "GET",
              description: "Sources",
              known: true,
            },
          ],
        });
      });
      await waitFor(() => releaseHeldConnections !== null);
      expect(byTestId(dom.container, "catalog-item-cat_adv_2")).toBeUndefined();
      expect(
        requests
          .slice(reqsBeforeInPlace)
          .filter((r) => r.pathname.endsWith("/catalogs") || r.pathname.endsWith("/schemas")),
      ).toHaveLength(0);

      await act(async () => {
        releaseHeldConnections!(
          jsonRes({ items: ["conn-unadv-fresh"], limit: 50, next_offset: null, has_more: false }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      await waitFor(() => byTestId(dom.container, "catalog-item-cat_unadv_fresh") !== undefined);
      expect(byTestId(dom.container, "catalog-item-cat_adv_2")).toBeUndefined();

      // 5. Outcome C — Advertised -> Unadvertised -> 403 Forbidden handled truthfully
      catalogAdvertised = true;
      connectionsResult = { status: 200, items: ["conn-adv-3"] };
      catalogName = "cat_adv_3";
      await act(async () => {
        await runtime.queryCache.getSnapshot().client.refetchQueries({ queryKey: capQueryKey, exact: true });
      });
      await waitFor(() => byTestId(dom.container, "catalog-item-cat_adv_3") !== undefined);

      catalogAdvertised = false;
      connectionsResult = { status: 403 };
      const reqsBefore403 = requests.length;
      await act(async () => {
        await runtime.queryCache.getSnapshot().client.refetchQueries({ queryKey: capQueryKey, exact: true });
      });
      await waitFor(() => byTestId(dom.container, "catalog-connections-error") !== undefined);
      expect(byTestId(dom.container, "catalog-connections-error")!.textContent).toContain(
        "Catalog Discovery Restricted",
      );
      expect(byTestId(dom.container, "catalog-item-cat_adv_3")).toBeUndefined();
      expect(
        requests
          .slice(reqsBefore403)
          .filter((r) => r.pathname.endsWith("/catalogs") || r.pathname.endsWith("/schemas")),
      ).toHaveLength(0);
    } finally {
      await disposeMountedCatalog(root, runtime, dom);
    }
  });

  it("RF02-B: actual mounted <App> preserves volatile IngestionRecoveryStore unresolved submission across /studio/sources -> /studio/catalog exploration -> Browse approved sources handoff with zero Catalog mutations", async () => {
    const dom = installReactStrictModeDom();
    const initialUrl = new URL("/studio/sources", ORIGIN);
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
    const winTarget = globalThis.window as unknown as Record<string, unknown>;
    winTarget["addEventListener"] = () => {};
    winTarget["removeEventListener"] = () => {};

    const requests: RequestEntry[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input), ORIGIN);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ method, pathname: parsed.pathname, search: parsed.search });

      if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
      if (parsed.pathname === "/gateway/api/v1/platform/info") return jsonRes(GW_INFO);
      if (parsed.pathname === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: "tok-rf02b", token_type: "bearer", expires_in: 3600 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
        return new Response("", { status: 204 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/me") {
        return jsonRes({
          user_id: "u-rf02b",
          tenant_id: "t-a",
          username: "rf02b_eng",
          permissions: ["ml:catalog:read", "ml:ingest"],
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/platform/capabilities") {
        return jsonRes({
          items: [
            { id: "catalog", url: "/mgmt/api/v1/catalog/connections", method: "GET", description: "Catalog" },
            {
              id: "ingestion-submit",
              url: "/mgmt/api/v1/ingestion/available-sources",
              method: "GET",
              description: "Sources",
            },
          ],
        });
      }
      if (parsed.pathname === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({ items: [] });
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/available-sources") {
        return jsonRes({
          items: [
            {
              source_id: "c2-fdc",
              version: "v1",
              adapter_type: "file",
              data_format: "jsonl",
              schema_version: "raw-json-object-v1",
              limits: {
                max_bytes: 16_777_216,
                max_records: 100_000,
                max_line_bytes: 1_048_576,
                timeout_seconds: 30,
              },
            },
          ],
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/jobs" && method === "POST") {
        return jsonRes(
          {
            code: "DEPENDENCY_UNAVAILABLE",
            message: "Admission outcome unknown",
            request_id: "r-rf02b-503",
            retryable: true,
          },
          503,
          "r-rf02b-503",
        );
      }
      if (parsed.pathname === "/mgmt/api/v1/catalog/connections") {
        return jsonRes({ items: ["conn-rec"], limit: 50, next_offset: null, has_more: false });
      }
      if (parsed.pathname === "/mgmt/api/v1/catalog/conn-rec/catalogs") {
        return jsonRes({
          items: [{ name: "cat_rec" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      return jsonRes({ items: [], limit: 50, next_offset: null, has_more: false, version_discovery: "unavailable" });
    };

    const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl });
    const recoveryStore = getIngestionRecoveryStore(runtime.sessionManager);
    const root = createRoot(dom.container as unknown as HTMLElement);
    await act(async () => {
      root.render(
        <StrictMode>
          <App runtime={runtime} />
        </StrictMode>,
      );
    });

    try {
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
      await changeVal(byTestId(dom.container, "tenant-input")!, "t-a");
      await changeVal(byTestId(dom.container, "username-input")!, "rf02b_eng");
      await changeVal(byTestId(dom.container, "password-input")!, "synthetic-secret");
      await act(async () => {
        const props = getReactProps(byTestId(dom.container, "login-form")!);
        (props["onSubmit"] as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1. Trigger an ambiguous ingestion submission on /studio/sources via the UX-PR05 3-step wizard
      await waitFor(() => byTestId(dom.container, "select-source-c2-fdc-v1") !== undefined);
      await clickEl(byTestId(dom.container, "select-source-c2-fdc-v1")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-configure") !== undefined);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      const keyA = byTestId(dom.container, "ingestion-idempotency-key")!.textContent;
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-submit") !== undefined);
      await act(async () => {
        const props = getReactProps(byTestId(dom.container, "ingestion-submit-form")!);
        (props["onSubmit"] as (e: { preventDefault(): void }) => void)({ preventDefault() {} });
        await new Promise((r) => setTimeout(r, 40));
      });
      await waitFor(() => byTestId(dom.container, "ingestion-ambiguous-recovery") !== undefined);
      expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

      // 2. Navigate via sidebar to /studio/catalog and explore metadata -> 0 mutations!
      const reqsBeforeCatalogNav = requests.length;
      await clickEl(byTestId(dom.container, "nav-link-studio-catalog")!);
      await waitFor(() => locationMock.pathname === "/studio/catalog");
      await waitFor(() => byTestId(dom.container, "catalog-item-cat_rec") !== undefined);

      // 3. Navigate back to /studio/sources via Catalog's "Browse approved sources" handoff -> 0 mutations, exact keyA preserved!
      await clickEl(byTestId(dom.container, "catalog-header-sources-link")!);
      await waitFor(() => locationMock.pathname === "/studio/sources");
      await waitFor(() => byTestId(dom.container, "unresolved-admission-banner") !== undefined);

      expect(requests.slice(reqsBeforeCatalogNav).filter((r) => r.method !== "GET")).toEqual([]);
      expect(byTestId(dom.container, "unresolved-banner-key")!.textContent).toBe(keyA);
      expect(recoveryStore.getSnapshot()?.status).toBe("ambiguous");
      expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);
    } finally {
      await disposeMountedCatalog(root, runtime, dom);
    }
  });
});

describe("IDE-PR05-FIX01 operation ownership and current Inspector evidence", () => {
  beforeEach(() => {
    // TanStack schedules observer notifications after transport resolution. Deliver those
    // notifications inside React's test transaction, including between assertion retries.
    notifyManager.setNotifyFunction(callback => { act(callback); });
  });

  afterEach(() => {
    notifyManager.setNotifyFunction(callback => { callback(); });
  });

  const prefix = "/mgmt/api/v1/catalog";
  const objectKey = "equipment/trace +%2Be\u0301 ";
  const otherKey = "equipment/trace other";
  const listing = (objects: { key: string; size: number; etag: string; last_modified: null }[]) =>
    ({ objects, prefixes: [], next_cursor: null, version_discovery: "unavailable" });
  const object = (key: string, size: number, etag = "opaque") => ({ key, size, etag, last_modified: null });
  const page = (names: string[], limit = 50) => ({
    items: names.map(name => ({ name, table_type: "MANAGED" })),
    limit, next_offset: null, has_more: false, version_discovery: "unavailable",
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }

  async function flush(action: () => void = () => {}) {
    await act(async () => {
      action();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });
  }

  async function shown<T>(find: () => T | undefined): Promise<T> {
    return vi.waitFor(async () => {
      await flush();
      const value = find();
      expect(value).toBeDefined();
      return value!;
    });
  }

  function node(root: TestElement, name: string, label: string) {
    let result: TestElement | undefined;
    walk(root, element => {
      if (element.nodeName === name && (element.getAttribute("aria-label") === label ||
        element.textContent === label)) result ??= element;
    });
    return result;
  }

  async function press(root: TestElement, text: string) {
    const button = await shown(() => node(root, "BUTTON", text));
    await flush(() => (getReactProps(button)["onClick"] as () => void)());
  }

  async function submit(root: TestElement, mode: "find" | "verify", value: string) {
    const section = await shown(() => byTestId(root, `explorer-${mode}`));
    let form!: TestElement;
    let input!: TestElement;
    walk(section, element => {
      if (element.nodeName === "FORM") form = element;
      if (element.nodeName === "INPUT") input = element;
    });
    await flush(() => (getReactProps(input)["onChange"] as (event: unknown) => void)({ target: { value } }));
    await flush(() => (getReactProps(form)["onSubmit"] as (event: unknown) => void)({ preventDefault() {} }));
  }

  async function fixture(provider: "databricks" | "oracle" | "s3", handler: (
    path: string, request: URL, signal: AbortSignal | null | undefined,
  ) => Response | Promise<Response> | undefined, allProviders = false) {
    const app = await mountStandaloneCatalog({
      permissions: ["ml:catalog:read"], registerUnrelatedQuery: true,
      handler(url, init) {
        const path = url.pathname.slice(prefix.length);
        const response = handler(path, url, init?.signal);
        if (response) return response;
        if (path === "/native/providers") return jsonRes({
          databricks: allProviders || provider === "databricks", oracle: allProviders || provider === "oracle",
          s3: allProviders || provider === "s3",
        });
        if (path === "/connections") return jsonRes({ ...page([]), items: ["reader"] });
        if (path === "/reader/catalogs") return jsonRes(page(["lab"]));
        if (path === "/reader/schemas") return jsonRes(page(["fdc"]));
        if (path === "/reader/tables") return jsonRes(page(["TRACE_BASE"]));
        if (path === "/native/oracle/connections" || path === "/native/s3/connections") return jsonRes(["reader", "alternate"]);
        if (path.endsWith("/owners")) return jsonRes(page(["LAB"], 25));
        if (path.endsWith("/tables")) return jsonRes(page(["TRACE_BASE"], 25));
        if (path.endsWith("/columns")) return jsonRes(page(["RECORDED_COLUMN"], url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 25));
        if (path.endsWith("/buckets")) return jsonRes(["sample-data"]);
        if (path.endsWith("/prefixes")) return jsonRes(["equipment/"]);
        if (path.endsWith("/objects")) return jsonRes(listing([object(objectKey, 10)]));
        return jsonRes({ code: "NOT_FOUND", message: "Fixture route missing" }, 404);
      },
    });
    return { ...app, root: app.dom.container };
  }

  async function selectScope(app: Awaited<ReturnType<typeof fixture>>, provider: "databricks" | "oracle" | "s3") {
    if (provider === "databricks") {
      await flush(() => (getReactProps(byTestId(app.root, "catalog-item-lab")!)["onClick"] as () => void)());
      const schema = await shown(() => byTestId(app.root, "catalog-schema-fdc"));
      await flush(() => (getReactProps(schema)["onClick"] as () => void)());
      return;
    }
    await press(app.root, "reader");
    if (provider === "oracle") await press(app.root, "LAB");
    else {
      await press(app.root, "sample-data");
      await press(app.root, "equipment/");
    }
  }

  it.each([
    ["databricks", "Find", "/reader/tables"],
    ["databricks", "Verify", "/reader/columns"],
    ["oracle", "Find", "/native/oracle/reader/tables"],
    ["oracle", "Verify", "/native/oracle/reader/tables"],
    ["s3", "Find", "/native/s3/reader/objects"],
    ["s3", "Verify", "/native/s3/reader/objects"],
  ] as const)("aborts %s Browse %s transition and recovers its scope", async (provider, mode, heldPath) => {
    const held = deferred<Response>();
    let signal: AbortSignal | null | undefined;
    let browseRequests = 0;
    const operations: (AbortSignal | null | undefined)[] = [];
    const app = await fixture(provider, (path, url, currentSignal) => {
      if (path === heldPath && (provider !== "databricks" || !url.searchParams.has("table") ||
          url.searchParams.get("table") === "TRACE_BASE")) {
        if (++browseRequests === 1) {
          signal = currentSignal;
          return held.promise;
        }
      }
      if (path.endsWith("/search")) {
        operations.push(currentSignal);
        if (provider === "s3") return jsonRes({ ...listing([object(objectKey, 10)]), limit: 25, has_more: false });
        return jsonRes(page(["TRACE_NEW"], provider === "oracle" ? 25 : 50));
      }
      if (path.endsWith("/table")) {
        operations.push(currentSignal);
        return jsonRes({ ...Object.fromEntries(url.searchParams), status: "found",
          item: { name: "TRACE_NEW", table_type: "MANAGED" }, version_discovery: "unavailable" });
      }
      if (path.endsWith("/object")) {
        operations.push(currentSignal);
        return jsonRes({ ...Object.fromEntries(url.searchParams), status: "found",
          item: object(url.searchParams.get("key")!, 22), version_discovery: "unavailable" });
      }
      return undefined;
    });
    try {
      if (provider === "databricks") await shown(() => byTestId(app.root, "catalog-item-lab"));
      await selectScope(app, provider);
      if (heldPath.endsWith("/columns")) {
        const table = await shown(() => byTestId(app.root, "catalog-table-select-TRACE_BASE"));
        await flush(() => (getReactProps(table)["onClick"] as () => void)());
      }
      await shown(() => signal ?? undefined);
      await press(app.root, mode);
      await submit(app.root, mode === "Find" ? "find" : "verify",
        provider === "s3" ? mode === "Find" ? "trace" : "outside/trace +%2B" : mode === "Find" ? "TRACE" : "TRACE_NEW");
      await shown(() => app.root.textContent.includes(mode === "Find" ? "Search window complete" : "Visible exact resource verified") || undefined);
      expect(operations.filter(operation => !operation?.aborted)).toHaveLength(1);
      const abortedOnTransition = signal?.aborted;
      await flush(() => held.resolve(jsonRes(provider === "s3"
        ? listing([object("equipment/trace obsolete", 99)]) : page(["OBSOLETE"], provider === "oracle" ? 25 : 50))));
      expect(app.root.textContent).not.toContain("OBSOLETE");
      expect(app.root.textContent).not.toContain("trace obsolete");
      expect(browseRequests).toBe(1);
      expect(abortedOnTransition).toBe(true);
      expect(app.queryClient.getQueryData(app.unrelatedKey)).toEqual(app.unrelatedData);
      await press(app.root, "Browse");
      expect(app.root.textContent).not.toContain("Metadata request cancelled.");
      if (provider === "databricks") {
        await shown(() => byTestId(app.root, "catalog-table-select-TRACE_BASE"));
        if (heldPath.endsWith("/columns")) {
          expect(byTestId(app.root, "catalog-columns-table")).toBeUndefined();
          expect(browseRequests).toBe(1);
          return;
        }
      } else {
        await shown(() => node(app.root, "BUTTON", provider === "oracle" ? "TRACE_BASE" : objectKey));
      }
      expect(browseRequests).toBe(2);
    } finally {
      await flush(() => held.resolve(jsonRes({}, 503)));
      await app.close();
    }
  });

  it("invalidates a sequential Databricks Browse refresh before downstream dispatch", async () => {
    const held = deferred<Response>();
    let catalogs = 0;
    let schemas = 0;
    let tables = 0;
    let signal: AbortSignal | null | undefined;
    const app = await fixture("databricks", (path, _url, currentSignal) => {
      if (path === "/reader/catalogs" && ++catalogs === 2) {
        signal = currentSignal;
        return held.promise;
      }
      if (path === "/reader/schemas") schemas++;
      if (path === "/reader/tables") tables++;
      return undefined;
    });
    try {
      await shown(() => byTestId(app.root, "catalog-item-lab"));
      await selectScope(app, "databricks");
      await shown(() => byTestId(app.root, "catalog-table-select-TRACE_BASE"));
      await press(app.root, "Refresh");
      await shown(() => signal ?? undefined);
      await press(app.root, "Find");
      const abortedOnTransition = signal?.aborted;
      await flush(() => held.resolve(jsonRes(page(["lab"]))));
      await vi.waitFor(async () => { await flush(); expect(app.queryClient.isFetching()).toBe(0); });
      expect({ abortedOnTransition, schemas, tables }).toEqual({ abortedOnTransition: true, schemas: 1, tables: 1 });
      expect(app.root.textContent).toContain("lab / fdc");
    } finally {
      await flush(() => held.resolve(jsonRes(page(["lab"]))));
      await app.close();
    }
  });

  it.each(["updated", "removed", "invalid", "401", "403", "404"] as const)(
    "binds the S3 Inspector to %s replacement evidence", async change => {
      let result = jsonRes({ ...listing([object(otherKey, 5), object(objectKey, 10)]), limit: 25, has_more: false });
      const writeText = vi.fn(async (_value: string) => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const searches: (AbortSignal | null | undefined)[] = [];
      const app = await fixture("s3", (path, _url, signal) => {
        if (!path.endsWith("/search")) return undefined;
        searches.push(signal);
        return result.clone();
      });
      try {
        await selectScope(app, "s3");
        await press(app.root, "Find");
        await submit(app.root, "find", "trace");
        await press(app.root, objectKey);
        const inspector = byTestId(app.root, "explorer-inspector")!;
        expect(inspector.textContent).toContain("10 bytes");
        await press(inspector, "Copy reference");
        expect(writeText).toHaveBeenCalledExactlyOnceWith(objectKey);
        const response = (objects: ReturnType<typeof object>[]) =>
          jsonRes({ ...listing(objects), limit: 25, has_more: false });
        result = change === "updated" ? response([object(objectKey, 25, "new-etag")]) :
          change === "removed" ? response([object(otherKey, 6), object("equipment/trace newer", 9)]) :
            change === "invalid" ? response([object(objectKey, 25), object(objectKey, 26)]) :
              jsonRes({ code: "DENIED", message: "Fixture access changed" }, Number(change));
        const revalidate = async () => {
          await act(async () => {
            await app.queryClient.refetchQueries({ predicate: entry => entry.queryKey.includes("explorer-operation") });
            await new Promise<void>(resolve => setTimeout(resolve, 0));
          });
        };
        const requestsBefore = searches.length;
        await revalidate();
        expect(searches).toHaveLength(requestsBefore + 1);
        if (change === "updated") {
          expect(inspector.textContent).toContain("25 bytes");
          expect(inspector.textContent).toContain("new-etag");
          expect(node(app.root, "BUTTON", objectKey)?.getAttribute("aria-pressed")).toBe("true");
        } else {
          expect(inspector.textContent).not.toContain(objectKey);
          expect(node(inspector, "BUTTON", "Copy reference")).toBeUndefined();
        }
        if (change === "removed") {
          result = response([object(objectKey, 30)]);
          await revalidate();
          expect(inspector.textContent).not.toContain(objectKey);
          expect(node(inspector, "BUTTON", "Copy reference")).toBeUndefined();
        }
      } finally {
        await app.close();
      }
    });

  it("refreshes observed Databricks metadata and withdraws removed or revoked table evidence", async () => {
    let observed = "ORIGINAL_COLUMN";
    let policy: "allow" | "filtered" | "deny" = "allow";
    let tableReads = 0;
    let columnReads = 0;
    const app = await fixture("databricks", (path) => {
      if (path === "/reader/tables") {
        tableReads++;
        if (policy === "deny") return jsonRes({ code: "FORBIDDEN", message: "Catalog scope revoked" }, 403);
        return jsonRes(page(policy === "filtered" ? ["TRACE_OTHER"] : ["TRACE_BASE"]));
      }
      if (path === "/reader/columns") {
        columnReads++;
        return jsonRes(page([observed]));
      }
      return undefined;
    });
    async function selectTable() {
      const row = await shown(() => byTestId(app.root, "catalog-table-select-TRACE_BASE"));
      await flush(() => (getReactProps(row)["onClick"] as () => void)());
    }
    async function refresh() {
      await press(app.root, "Refresh");
      await shown(() => byTestId(app.root, "catalog-refresh-button")?.disabled === false || undefined);
    }
    try {
      await shown(() => byTestId(app.root, "catalog-item-lab"));
      await selectScope(app, "databricks");
      await selectTable();
      await shown(() => app.root.textContent.includes("ORIGINAL_COLUMN") || undefined);
      expect(byTestId(app.root, "catalog-copy-reference-button")).toBeDefined();
      observed = "FRESH_COLUMN";
      await press(app.root, "Find");
      await press(app.root, "Browse");
      expect(tableReads).toBe(1);
      expect(columnReads).toBe(1);
      await selectTable();
      await shown(() => app.root.textContent.includes("FRESH_COLUMN") || undefined);
      observed = "REFRESHED_COLUMN";
      await refresh();
      expect(app.root.textContent).toContain("REFRESHED_COLUMN");
      expect(app.root.textContent).not.toContain("ORIGINAL_COLUMN");
      expect(tableReads).toBe(2);
      expect(columnReads).toBe(3);
      policy = "filtered";
      await refresh();
      expect(byTestId(app.root, "catalog-table-select-TRACE_OTHER")).toBeDefined();
      expect(byTestId(app.root, "catalog-copy-reference-button")).toBeUndefined();
      expect(byTestId(app.root, "catalog-columns-table")).toBeUndefined();
      expect(columnReads).toBe(3);
      policy = "deny";
      await refresh();
      expect(byTestId(app.root, "catalog-connections-error")?.textContent).toContain("Restricted");
      expect(byTestId(app.root, "catalog-copy-reference-button")).toBeUndefined();
      expect(tableReads).toBe(4);
      expect(columnReads).toBe(3);
    } finally {
      await app.close();
    }
  });

  it("keeps Oracle Owner evidence and cancels the obsolete Browse column observer", async () => {
    const held = deferred<Response>();
    const columnReads: (AbortSignal | null | undefined)[] = [];
    const app = await fixture("oracle", (path, _url, signal) => {
      if (!path.endsWith("/columns")) return undefined;
      columnReads.push(signal);
      return held.promise;
    });
    try {
      await selectScope(app, "oracle");
      await press(app.root, "TRACE_BASE");
      await shown(() => columnReads.find(signal => !signal?.aborted) ?? undefined);
      await press(app.root, "Find");
      expect(columnReads.every(signal => signal?.aborted)).toBe(true);
      expect(app.root.textContent).toContain("reader · LAB");
      await flush(() => held.resolve(jsonRes(page(["OBSOLETE_COLUMN"], 25))));
      await press(app.root, "Browse");
      await shown(() => node(app.root, "BUTTON", "TRACE_BASE"));
      expect(app.root.textContent).not.toContain("OBSOLETE_COLUMN");
      expect(node(app.root, "BUTTON", "Copy reference")).toBeUndefined();
    } finally {
      await flush(() => held.resolve(jsonRes(page([], 25))));
      await app.close();
    }
  });

  it("does not retry a Databricks Browse failure delivered after a rapid operation transition", async () => {
    const held = deferred<Response>();
    let tables = 0;
    const app = await fixture("databricks", path => {
      if (path === "/reader/tables" && ++tables === 1) return held.promise;
      return undefined;
    });
    try {
      await shown(() => byTestId(app.root, "catalog-item-lab"));
      await selectScope(app, "databricks");
      await press(app.root, "Verify");
      await press(app.root, "Find");
      vi.useFakeTimers();
      try {
        await act(async () => {
          held.resolve(jsonRes({ code: "CATALOG_UNAVAILABLE", retryable: true }, 503));
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(tables).toBe(1);
      } finally {
        vi.useRealTimers();
      }
      await press(app.root, "Browse");
      await shown(() => byTestId(app.root, "catalog-table-select-TRACE_BASE"));
      expect(tables).toBe(2);
    } finally {
      await flush(() => held.resolve(jsonRes(page([]))));
      await app.close();
    }
  });

  it.each(["provider", "connection", "session", "capability", "directory", "operation", "second Verify", "Cancel"] as const)(
    "fences a deferred exact result when changing %s without disturbing other catalog-independent evidence",
    async boundary => {
      const held = deferred<Response>();
      const first: (AbortSignal | null | undefined)[] = [];
      let latest = 0;
      const exactResult = (key: string, etag: string) => jsonRes({
        key, bucket: "sample-data", status: "found", item: object(key, 14, etag), version_discovery: "unavailable",
      });
      const app = await fixture("s3", (path, url, signal) => {
        if (path.endsWith("/prefixes")) return jsonRes(["equipment/", "other/"]);
        if (!path.endsWith("/object")) return undefined;
        const key = url.searchParams.get("key")!;
        if (key === objectKey) {
          first.push(signal);
          return held.promise;
        }
        latest++;
        return exactResult(key, "NEW_EVIDENCE");
      }, boundary === "provider");
      try {
        if (boundary === "provider") {
          const selector = await shown(() => node(app.root, "LABEL", "Discovery providerDatabricksOracleS3 compatible"));
          let select!: TestElement;
          walk(selector, element => { if (element.nodeName === "SELECT") select = element; });
          const change = (value: string) => flush(() => (getReactProps(select)["onChange"] as (event: unknown) => void)({ target: { value } }));
          await change("s3");
          await selectScope(app, "s3");
          await press(app.root, "Verify");
          await submit(app.root, "verify", objectKey);
          await shown(() => first.find(signal => !signal?.aborted) ?? undefined);
          await change("oracle");
          await change("s3");
          await shown(() => node(app.root, "BUTTON", "reader"));
        } else {
          await selectScope(app, "s3");
          await press(app.root, "Verify");
          await submit(app.root, "verify", objectKey);
          await shown(() => first.find(signal => !signal?.aborted) ?? undefined);
          if (boundary === "connection") await press(app.root, "alternate");
          if (boundary === "session") {
            await act(async () => { await app.runtime.sessionManager.logout(); });
            await app.renderWith(makeDualCaps([]));
          }
          if (boundary === "capability") await app.renderWith(makeDualCaps([]), app.runtime.sessionManager.getSnapshot(), false);
          if (boundary === "directory") {
            await press(app.root, "Browse");
            await press(app.root, "other/");
            await press(app.root, "Verify");
          }
          if (boundary === "operation") await press(app.root, "Find");
          if (boundary === "second Verify") {
            await submit(app.root, "verify", otherKey);
            await shown(() => app.root.textContent.includes("NEW_EVIDENCE") || undefined);
          }
          if (boundary === "Cancel") await press(app.root, "Cancel");
        }
        expect(first.every(signal => signal?.aborted)).toBe(true);
        await flush(() => held.resolve(exactResult(objectKey, "OBSOLETE_EVIDENCE")));
        expect(app.root.textContent).not.toContain("OBSOLETE_EVIDENCE");
        if (boundary === "second Verify") {
          expect(latest).toBeGreaterThanOrEqual(1);
          expect(app.root.textContent).toContain("NEW_EVIDENCE");
        } else {
          expect(latest).toBe(0);
          expect(node(app.root, "BUTTON", "Copy reference")).toBeUndefined();
        }
        if (boundary !== "session") expect(app.queryClient.getQueryData(app.unrelatedKey)).toEqual(app.unrelatedData);
      } finally {
        await flush(() => held.resolve(exactResult(objectKey, "OBSOLETE_EVIDENCE")));
        await app.close();
      }
    },
  );

  it.each(["selection", "capability"] as const)("discards clipboard completion after %s changes", async boundary => {
    const clipboard = deferred<void>();
    let rejectCopy!: (error: Error) => void;
    const rejected = new Promise<void>((_resolve, reject) => { rejectCopy = reject; });
    const writeText = vi.fn((_value: string) => boundary === "selection" ? clipboard.promise : rejected);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const app = await fixture("s3", path => path.endsWith("/search")
      ? jsonRes({ ...listing([object(objectKey, 10), object(otherKey, 20)]), limit: 25, has_more: false }) : undefined);
    try {
      await selectScope(app, "s3");
      await press(app.root, "Find");
      await submit(app.root, "find", "trace");
      await press(app.root, objectKey);
      const inspector = byTestId(app.root, "explorer-inspector")!;
      const button = await shown(() => node(inspector, "BUTTON", "Copy reference"));
      const obsoleteCopy = getReactProps(button)["onClick"] as () => void;
      await flush(obsoleteCopy);
      if (boundary === "selection") await press(app.root, otherKey);
      else await app.renderWith(makeDualCaps([]), app.runtime.sessionManager.getSnapshot(), false);
      await flush(obsoleteCopy);
      expect(writeText).toHaveBeenCalledExactlyOnceWith(objectKey);
      await flush(() => {
        if (boundary === "selection") clipboard.resolve();
        else rejectCopy(new Error("Synthetic clipboard rejection"));
      });
      if (boundary === "selection") expect(inspector.textContent).toContain(otherKey);
      else expect(node(app.root, "BUTTON", "Copy reference")).toBeUndefined();
      expect(app.root.textContent).not.toMatch(/Copied reference|Failed to copy reference/);
    } finally {
      await flush(() => clipboard.resolve());
      await app.close();
    }
  });

  it("clears selection on cursor changes and never crosses Browse and Find cursors", async () => {
    const browseCursor = "B".repeat(43);
    const findCursor = "F".repeat(43);
    const seen = { browse: [] as (string | null)[], find: [] as (string | null)[] };
    const app = await fixture("s3", (path, url) => {
      const cursor = url.searchParams.get("cursor");
      if (path.endsWith("/objects")) {
        seen.browse.push(cursor);
        return jsonRes({ ...listing([object(objectKey, 10)]), next_cursor: cursor ? null : browseCursor });
      }
      if (path.endsWith("/search")) {
        seen.find.push(cursor);
        return jsonRes({ ...listing([object(objectKey, 11)]), limit: 25,
          next_cursor: cursor ? null : findCursor, has_more: cursor === null });
      }
      return undefined;
    });
    try {
      await selectScope(app, "s3");
      await press(app.root, "Next objects");
      await shown(() => seen.browse.includes(browseCursor) || undefined);
      await press(app.root, "Find");
      await submit(app.root, "find", "trace");
      await press(app.root, objectKey);
      await press(app.root, "Next results");
      await shown(() => node(app.root, "BUTTON", objectKey));
      expect(node(app.root, "BUTTON", "Copy reference")).toBeUndefined();
      await press(app.root, "Browse");
      await shown(() => node(app.root, "BUTTON", objectKey));
      expect(seen.browse).not.toContain(findCursor);
      expect(seen.find).not.toContain(browseCursor);
      expect(seen.find).toContain(findCursor);
      expect(node(app.root, "BUTTON", "Copy reference")).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
