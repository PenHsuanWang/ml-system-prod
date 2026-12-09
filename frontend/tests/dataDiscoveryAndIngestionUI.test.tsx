/**
 * FE-PR07 Mounted React 19 <StrictMode> Behavioral Regression Suite
 * covering B2-V04..V34 across Catalog Explorer, Approved Data Sources,
 * Explicit Ingestion Submission (idempotency, duplicate lock, ambiguity recovery,
 * 409 conflict, 400 source rejection, logout abort), Bounded Job Observation &
 * Cancellation, Publication Gate, Published Raw Snapshot Detail & Handoff,
 * Cross-Tenant 404, and Scoped 403 Cache Eviction.
 */

import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import type {
  AvailableSourceItem,
  IngestionJobMetadataResponse,
  RawSnapshotMetadataResponse,
} from "../src/api/management/client";
import { CapabilitiesProvider } from "../src/app/CapabilitiesContext";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime, type FrontendRuntime } from "../src/app/sessionRuntime";
import { ApprovedSourcesPage } from "../src/features/data-discovery/ApprovedSourcesPage";
import { CatalogExplorerPage } from "../src/features/data-discovery/CatalogExplorerPage";
import { IngestionJobDetail } from "../src/features/ingestion/IngestionJobDetail";
import { getIngestionRecoveryStore } from "../src/features/ingestion/ingestionRecoveryStore";
import { RawSnapshotDetail } from "../src/features/snapshots/RawSnapshotDetail";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200, requestId = "req-ui-1"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": requestId },
  });
}

// Minimal zero-dependency DOM shim matching portalStrictModeAndLifecycle.test.tsx
class MiniNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName?: string;
  readonly childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  ownerDocument: MiniDocument | null = null;
  nodeValue: string | null = null;
  private _textContent = "";
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<unknown>>();
  value = "";
  disabled = false;
  type = "";
  selected = false;
  defaultSelected = false;

  get options(): MiniNode[] {
    return this.childNodes.filter((c) => c.nodeName === "option");
  }

  constructor(nodeType: number, nodeName: string, doc: MiniDocument | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    if (nodeType === 1) {
      this.tagName = nodeName.toUpperCase();
    }
    this.ownerDocument = doc;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    if (this.childNodes.length === 0) return this._textContent;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._textContent = v;
    if (this.nodeType === 3) {
      this.nodeValue = v;
    } else {
      this.childNodes.length = 0;
    }
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, before: MiniNode | null): MiniNode {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "value") this.value = String(value);
    if (name === "disabled") this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  addEventListener(type: string, listener: unknown): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: unknown): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event["type"] ?? "");
    const evt: Record<string, unknown> & {
      target: MiniNode;
      currentTarget: MiniNode;
      defaultPrevented: boolean;
      preventDefault: () => void;
      stopPropagation: () => void;
    } = {
      ...event,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    let cursor: MiniNode | null = this;
    while (cursor) {
      evt.currentTarget = cursor;
      const listeners = cursor.listeners.get(type);
      if (listeners) {
        for (const fn of listeners) {
          if (typeof fn === "function") fn(evt);
        }
      }
      cursor = cursor.parentNode;
    }
    return !evt.defaultPrevented;
  }

  focus(): void {}

  querySelectorAll(selector: string): MiniNode[] {
    const results: MiniNode[] = [];
    const visit = (n: MiniNode) => {
      for (const child of n.childNodes) {
        if (child.nodeType === 1) {
          const testIdMatch = /^\[data-testid="([^"]+)"\]$/.exec(selector);
          if (testIdMatch && child.getAttribute("data-testid") === testIdMatch[1]) {
            results.push(child);
          } else if (selector === child.nodeName.toLowerCase()) {
            results.push(child);
          }
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }
}

class MiniDocument extends MiniNode {
  readonly body: MiniNode;
  readonly documentElement: MiniNode;
  readonly defaultView: Record<string, unknown>;
  activeElement: MiniNode | null = null;

  constructor(win: Record<string, unknown>) {
    super(9, "#document", null);
    this.defaultView = win;
    this.documentElement = new MiniNode(1, "html", this);
    this.body = new MiniNode(1, "body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toLowerCase(), this);
  }

  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(1, tag.toLowerCase(), this);
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, "#text", this);
    node.nodeValue = text;
    return node;
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, "#comment", this);
    node.nodeValue = text;
    return node;
  }
}

function findByTestId(root: MiniNode, testId: string): MiniNode | null {
  return root.querySelectorAll(`[data-testid="${testId}"]`)[0] ?? null;
}

function invokeReactProp(node: MiniNode, propName: string, arg?: unknown): void {
  const propKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  if (!propKey) {
    throw new Error(`No React props found on <${node.nodeName} data-testid="${node.getAttribute("data-testid")}">`);
  }
  const props = (node as unknown as Record<string, Record<string, unknown>>)[propKey];
  const fn = props?.[propName];
  if (typeof fn !== "function") {
    throw new Error(`React prop '${propName}' is not a function on node`);
  }
  fn(arg);
}

async function clickNode(node: MiniNode): Promise<void> {
  await act(async () => {
    invokeReactProp(node, "onClick", {
      preventDefault() {},
      stopPropagation() {},
      target: node,
      currentTarget: node,
    });
  });
}

async function changeInput(node: MiniNode, value: string): Promise<void> {
  await act(async () => {
    node.value = value;
    invokeReactProp(node, "onChange", {
      target: { value },
      currentTarget: { value },
    });
  });
}

async function submitForm(formNode: MiniNode): Promise<void> {
  await act(async () => {
    invokeReactProp(formNode, "onSubmit", {
      preventDefault() {},
      stopPropagation() {},
      target: formNode,
      currentTarget: formNode,
    });
  });
}

async function selectCustomLimits(container: MiniNode): Promise<void> {
  await waitForCondition(() => findByTestId(container, "ingestion-limits-mode-custom") !== null);
  await changeInput(findByTestId(container, "ingestion-limits-mode-custom")!, "custom");
  await waitForCondition(() => findByTestId(container, "ingestion-input-max-records") !== null);
}

async function advanceWizardToSubmit(container: MiniNode): Promise<void> {
  await waitForCondition(() => findByTestId(container, "ingestion-step-configure") !== null);
  await clickNode(findByTestId(container, "ingestion-wizard-next")!);
  await waitForCondition(() => findByTestId(container, "ingestion-step-review") !== null);
  await clickNode(findByTestId(container, "ingestion-wizard-next")!);
  await waitForCondition(() => findByTestId(container, "ingestion-step-submit") !== null);
}

interface InstalledDom {
  readonly container: MiniNode;
  readonly restore: () => void;
}

function installMiniDom(): InstalledDom {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g["window"];
  const prevDocument = g["document"];
  const prevActEnv = g["IS_REACT_ACT_ENVIRONMENT"];
  const prevHTMLElement = g["HTMLElement"];
  const prevElement = g["Element"];
  const prevNode = g["Node"];

  class MiniIFrameElement extends MiniNode {}
  const win: Record<string, unknown> = {
    location: new URL(ORIGIN),
    addEventListener() {},
    removeEventListener() {},
    history: { pushState() {}, replaceState() {} },
    navigator: globalThis.navigator,
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniIFrameElement,
    document: null,
  };
  const doc = new MiniDocument(win);
  win["document"] = doc;
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  g["window"] = win;
  g["document"] = doc;
  g["IS_REACT_ACT_ENVIRONMENT"] = true;
  g["HTMLElement"] = MiniNode;
  g["Element"] = MiniNode;
  g["Node"] = MiniNode;

  return {
    container,
    restore() {
      g["window"] = prevWindow;
      g["document"] = prevDocument;
      g["IS_REACT_ACT_ENVIRONMENT"] = prevActEnv;
      g["HTMLElement"] = prevHTMLElement;
      g["Element"] = prevElement;
      g["Node"] = prevNode;
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error("Timed out waiting for condition");
}

function makeDualCapabilities(mgmtIds: readonly string[]): DualCapabilityState {
  return {
    management: {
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
    },
    prediction: { status: "empty", items: [], requestId: "req-gw-empty" },
  };
}

async function createAuthedRuntime(
  handler: (input: string, init?: RequestInit) => Promise<Response> | Response,
  permissions: string[] = ["ml.ingest", "ml.catalog.read", "ml.ingestion.cancel"],
): Promise<FrontendRuntime> {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/platform/info")) {
      return jsonRes({
        service: "management",
        version: "1.0.0",
        swagger_url: "/mgmt/docs",
        redoc_url: "/mgmt/redoc",
        openapi_url: "/mgmt/openapi.json",
        capabilities_url: "/mgmt/api/v1/platform/capabilities",
        identity: {
          login_url: "/mgmt/api/v1/identity/login",
          me_url: "/mgmt/api/v1/identity/me",
          logout_url: "/mgmt/api/v1/identity/logout",
        },
      });
    }
    if (url.endsWith("/identity/login")) {
      return jsonRes({ access_token: "tok-b2-ui", token_type: "bearer", expires_in: 3600 });
    }
    if (url.endsWith("/identity/me")) {
      return jsonRes({
        user_id: "u-producer-1",
        tenant_id: "tenant-ebm",
        username: "producer",
        permissions,
      });
    }
    if (url.endsWith("/identity/logout")) {
      return new Response(null, { status: 204 });
    }
    return handler(url, init);
  };

  const runtime = createFrontendRuntime({
    origin: ORIGIN,
    fetchImpl,
  });
  const info = await runtime.managementClient.getPlatformInfo();
  runtime.sessionManager.applyIdentityDiscovery(info.data);
  await runtime.sessionManager.login({
    tenant_id: "tenant-ebm",
    username: "producer",
    password: "synthetic-password",
  });
  return runtime;
}

const SYNTHETIC_SOURCES: readonly AvailableSourceItem[] = [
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
  {
    source_id: "c2-wafer",
    version: "v1",
    adapter_type: "file",
    data_format: "jsonl",
    schema_version: "raw-json-object-v1",
    limits: {
      max_bytes: 4_194_304,
      max_records: 10_000,
      max_line_bytes: 262_144,
      timeout_seconds: 20,
    },
  },
];

function makeJob(overrides: Partial<IngestionJobMetadataResponse> = {}): IngestionJobMetadataResponse {
  const jobId = overrides.job_id ?? "job-ebm-fdc-01";
  return {
    job_id: jobId,
    state: "QUEUED",
    revision: 1,
    source_id: "c2-fdc",
    source_version: "v1",
    attempt_id: null,
    attempt_count: 0,
    snapshot_id: "snap-pre-01",
    created_at: 1768435200,
    deadline: 1768435800,
    cancel_requested: false,
    error_code: null,
    status_url: `/mgmt/api/v1/ingestion/jobs/${jobId}`,
    result_url: `/mgmt/api/v1/ingestion/jobs/${jobId}/result`,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<RawSnapshotMetadataResponse> = {}): RawSnapshotMetadataResponse {
  return {
    snapshot_id: "snap-pub-01",
    job_id: "job-ebm-fdc-01",
    source_id: "c2-fdc",
    source_version: "v1",
    source_configuration_digest: "1".repeat(64),
    content_digest: "2".repeat(64),
    manifest_digest: "3".repeat(64),
    data_format: "jsonl",
    schema_version: "raw-json-object-v1",
    size_bytes: 8192,
    record_count: 280,
    created_at: 1768435260,
    source_revision: "sha256:synthetic-fdc-rev",
    ...overrides,
  };
}

describe("FE-PR07 Mounted React <StrictMode> Behavioral Suite (B2-V04..V34)", () => {
  let activeDom: InstalledDom | null = null;
  let activeRoot: Root | null = null;
  let activeRuntime: FrontendRuntime | null = null;

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot?.unmount();
      });
      activeRoot = null;
    }
    if (activeRuntime) {
      activeRuntime.dispose();
      activeRuntime = null;
    }
    if (activeDom) {
      activeDom.restore();
      activeDom = null;
    }
  });

  it("B2-V04..V10 & V32: Catalog optional profile 404 vs hierarchy navigation, unsupported columns, empty-page continuation, parent-change fencing, and scoped 403 eviction", async () => {
    activeDom = installMiniDom();

    // Part A: Missing optional Catalog profile (404) renders truthful UnavailableState (B2-V04)
    activeRuntime = await createAuthedRuntime(async (url) => {
      if (url.includes("/api/v1/catalog/connections")) {
        return jsonRes({ detail: "Not Found" }, 404, "req-cat-404");
      }
      return jsonRes({});
    });
    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/catalog">
            <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={activeRuntime!.sessionManager.getSnapshot()}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["ingestion-submit"])}
              >
                <CatalogExplorerPage
                  runtime={activeRuntime!}
                  session={activeRuntime!.sessionManager.getSnapshot()}
                  capabilityAdvertised={false}
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-connections-error") !== null);
    expect(findByTestId(activeDom!.container, "catalog-connections-error")!.textContent).toContain(
      "Optional Catalog Profile Unavailable",
    );

    // Cleanup Part A before Part B
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRuntime.dispose();

    // Part B: Full hierarchy, unsupported column (V07), version_discovery=unavailable (V08),
    // filtered empty page with has_more=true (V09), parent-change late response fencing (V06),
    // and scoped 403 cache eviction preserving unrelated Management queries (V32)
    let releaseSlowCatalogsForConnA: ((res: Response) => void) | null = null;
    let forceForbiddenConnections = false;

    activeRuntime = await createAuthedRuntime(async (url) => {
      if (url.includes("/api/v1/catalog/connections")) {
        if (forceForbiddenConnections) {
          return jsonRes(
            { code: "FORBIDDEN", message: "Discovery access revoked", request_id: "r-403", retryable: false },
            403,
            "r-403",
          );
        }
        return jsonRes({
          items: ["conn-a", "conn-b"],
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      if (url.includes("/api/v1/catalog/conn-a/catalogs")) {
        return await new Promise<Response>((resolve) => {
          releaseSlowCatalogsForConnA = resolve;
        });
      }
      if (url.includes("/api/v1/catalog/conn-b/catalogs")) {
        return jsonRes({
          items: [{ name: "mfg_cat" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/conn-b/schemas")) {
        if (url.includes("offset=0")) {
          // B2-V09: Policy-filtered empty page with has_more=true!
          return jsonRes({
            items: [],
            limit: 50,
            next_offset: 50,
            has_more: true,
            version_discovery: "unavailable",
          });
        }
        return jsonRes({
          items: [{ name: "fab_schema" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/conn-b/tables")) {
        return jsonRes({
          items: [{ name: "sensor_tbl", table_type: "MANAGED", data_format: "DELTA" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/conn-b/columns")) {
        return jsonRes({
          items: [
            {
              name: "lot_id",
              native_type: "STRING",
              nullable: false,
              ingestion_type: "string",
              supported: true,
            },
            {
              name: "raw_struct",
              native_type: "STRUCT<a:INT>",
              nullable: true,
              ingestion_type: null,
              supported: false,
            },
          ],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    const unrelatedKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      session.principal!,
      "management",
      "overview-datasets",
      [10],
    );
    const unrelatedData = { items: [{ dataset_id: "ds-1" }] };

    function UnrelatedObserver(): null {
      useQuery({
        queryKey: unrelatedKey,
        queryFn: async () => unrelatedData,
        staleTime: 60_000,
      });
      return null;
    }

    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/catalog">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["catalog"])}
              >
                <UnrelatedObserver />
                <CatalogExplorerPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-connection-conn-a") !== null);
    // B2-V08: Truthful version_discovery="unavailable" notice
    expect(findByTestId(activeDom!.container, "catalog-version-discovery-notice")!.textContent).toContain(
      'version_discovery = "unavailable"',
    );

    // B2-V06: Click conn-a (slow), then immediately switch to conn-b, then resolve slow conn-a response
    await clickNode(findByTestId(activeDom!.container, "catalog-connection-conn-a")!);
    await waitForCondition(() => releaseSlowCatalogsForConnA !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-connection-conn-b")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-mfg_cat") !== null);

    // Resolve obsolete conn-a response late — must NOT overwrite conn-b's mfg_cat!
    await act(async () => {
      releaseSlowCatalogsForConnA!(
        jsonRes({
          items: [{ name: "stale_conn_a_cat" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        }),
      );
    });
    expect(findByTestId(activeDom!.container, "catalog-item-mfg_cat")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "catalog-item-stale_conn_a_cat")).toBeNull();

    // B2-V09: Select mfg_cat -> empty filtered page with Load More enabled -> advance to fab_schema
    await clickNode(findByTestId(activeDom!.container, "catalog-item-mfg_cat")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schemas-empty") !== null);
    const loadMoreSchemasBtn = findByTestId(activeDom!.container, "catalog-schemas-load-more")!;
    expect(loadMoreSchemasBtn.disabled).toBe(false);
    await clickNode(loadMoreSchemasBtn);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schema-fab_schema") !== null);

    // Select schema -> table -> columns (B2-V05, B2-V07)
    await clickNode(findByTestId(activeDom!.container, "catalog-schema-fab_schema")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-table-select-sensor_tbl") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-table-select-sensor_tbl")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "col-support-raw_struct") !== null);
    expect(findByTestId(activeDom!.container, "col-support-lot_id")!.textContent).toContain("Supported");
    expect(findByTestId(activeDom!.container, "col-support-raw_struct")!.textContent).toContain("Unsupported");

    // B2-V32: Trigger 403 on refresh -> evicts catalog cache while preserving unrelated Management query
    forceForbiddenConnections = true;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-connections-error") !== null);
    expect(findByTestId(activeDom!.container, "catalog-connections-error")!.textContent).toContain(
      "Catalog Discovery Restricted",
    );
    expect(queryClient.getQueryData(unrelatedKey)).toEqual(unrelatedData);
  });

  it("B2-V11..V20, V27, V33: Approved Sources inspection, limit validation, double-submit lock, ambiguous idempotency recovery, 409 conflict, 400 source rejection, 202 admission, and logout abort", async () => {
    activeDom = installMiniDom();
    const submittedKeys: string[] = [];
    const submittedBodies: unknown[] = [];
    let submitMode: "hold" | "timeout503" | "accept202" | "conflict409" | "sourceRejected400" = "hold";
    let releaseHeldSubmit: ((res: Response) => void) | null = null;

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        return jsonRes({
          items: SYNTHETIC_SOURCES,
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        const headers = new Headers(init.headers);
        submittedKeys.push(headers.get("Idempotency-Key") ?? "");
        submittedBodies.push(JSON.parse(String(init.body ?? "{}")));
        if (submitMode === "hold") {
          return await new Promise<Response>((resolve) => {
            releaseHeldSubmit = resolve;
          });
        }
        if (submitMode === "timeout503") {
          return jsonRes(
            { code: "DEPENDENCY_UNAVAILABLE", message: "Upstream timeout", request_id: "r-503", retryable: true },
            503,
            "r-503",
          );
        }
        if (submitMode === "conflict409") {
          return jsonRes(
            { code: "IDEMPOTENCY_CONFLICT", message: "Key reused for different payload", request_id: "r-409", retryable: false },
            409,
            "r-409",
          );
        }
        if (submitMode === "sourceRejected400") {
          return jsonRes(
            { code: "SOURCE_REJECTED", message: "Source version disabled", request_id: "r-400", retryable: false },
            400,
            "r-400",
          );
        }
        return jsonRes(makeJob({ job_id: "job-admitted-202", state: "QUEUED" }), 202, "r-202");
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/sources">
            <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
              >
                <ApprovedSourcesPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // B2-V11 & V12: Discover sources and inspect limits
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "source-inspection-panel") !== null);
    expect(findByTestId(activeDom!.container, "inspect-limit-max-records")!.textContent).toContain("100,000");

    // B2-V14: Enlarged limit disables wizard progression
    await selectCustomLimits(activeDom!.container);
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "999999");
    expect(findByTestId(activeDom!.container, "ingestion-wizard-next")!.disabled).toBe(true);

    // B2-V13: Valid narrowed limit enables wizard progression -> Review -> Submit
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "500");
    expect(findByTestId(activeDom!.container, "ingestion-wizard-next")!.disabled).toBe(false);
    await advanceWizardToSubmit(activeDom!.container);
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(false);

    // B2-V16: Double submit sends ONLY ONE in-flight mutation
    const form = findByTestId(activeDom!.container, "ingestion-submit-form")!;
    const firstKey = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    await submitForm(form);
    await submitForm(form);
    expect(submittedKeys.length).toBe(1);

    // Resolve held submit with 503 (ambiguous outcome -> B2-V17 preserves original key!)
    await act(async () => {
      releaseHeldSubmit!(
        jsonRes(
          { code: "DEPENDENCY_UNAVAILABLE", message: "Gateway timeout", request_id: "r-503-ambig", retryable: true },
          503,
          "r-503-ambig",
        ),
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-ambiguous-recovery") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent).toBe(firstKey);

    // Changing payload while ambiguous blocks reusing the original key
    await clickNode(findByTestId(activeDom!.container, "ingestion-wizard-back")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-input-max-records") !== null);
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "400");
    await clickNode(findByTestId(activeDom!.container, "ingestion-return-to-recovery")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-key-drift-notice") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-retry-same-key-button")!.disabled).toBe(true);

    // Reverting payload via Restore allows exact same-key recovery -> B2-V18 + B2-V20 + B2-V27
    await clickNode(findByTestId(activeDom!.container, "ingestion-restore-preserved-draft")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-retry-same-key-button")!.disabled === false);
    submitMode = "accept202";
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-submit-admitted") !== null);
    expect(submittedKeys).toEqual([firstKey, firstKey]);
    expect(submittedBodies[1]).toEqual({ source_id: "c2-fdc", source_version: "v1", max_records: 500 });
    expect(findByTestId(activeDom!.container, "admitted-job-id")!.textContent).toBe("job-admitted-202");
    expect(findByTestId(activeDom!.container, "ingestion-submit-admitted")!.textContent).toContain(
      "not yet published",
    );

    // Start new distinct submission -> B2-V19 (409 IDEMPOTENCY_CONFLICT)
    await clickNode(findByTestId(activeDom!.container, "ingestion-start-another-button")!);
    await advanceWizardToSubmit(activeDom!.container);
    const secondKey = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    expect(secondKey).not.toBe(firstKey);
    submitMode = "conflict409";
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-idempotency-conflict") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent).toBe(secondKey);

    // Start fresh submission -> B2-V15 (400 SOURCE_REJECTED without substituting another source)
    await clickNode(findByTestId(activeDom!.container, "ingestion-new-key-button")!);
    await advanceWizardToSubmit(activeDom!.container);
    submitMode = "sourceRejected400";
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-submit-error") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-submit-error")!.textContent).toContain(
      "No other source was substituted automatically",
    );
    expect(findByTestId(activeDom!.container, "inspect-source-id")!.textContent).toBe("c2-fdc");

    // B2-V33: Logout during active held submission aborts/fences stale response
    submitMode = "hold";
    releaseHeldSubmit = null;
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => releaseHeldSubmit !== null);
    await act(async () => {
      await activeRuntime!.sessionManager.logout();
    });
    await act(async () => {
      releaseHeldSubmit!(jsonRes(makeJob({ job_id: "job-late-after-logout" }), 202, "r-late"));
    });
    expect(findByTestId(activeDom!.container, "ingestion-submit-admitted")).toBeNull();
  });

  it("B2-V21..V32 & V34: Job bounded observation, Stop Observing without cancel, Cancel 202 readback & 409 reread gate, Publication Gate 409/200, Snapshot Detail handoff, and cross-tenant 404", async () => {
    activeDom = installMiniDom();
    const jobStatesSequence: IngestionJobMetadataResponse[] = [
      makeJob({ state: "QUEUED", revision: 1, attempt_count: 0 }),
      makeJob({ state: "RETRY_WAIT", revision: 2, attempt_count: 1 }),
      makeJob({ state: "NEEDS_RECONCILIATION", revision: 3, attempt_count: 1 }),
      makeJob({ state: "ACQUIRING", revision: 4, attempt_count: 2, cancel_requested: true }),
      makeJob({ state: "PUBLISHED", revision: 5, attempt_count: 2, snapshot_id: "snap-pub-01" }),
    ];
    let jobPollIdx = 0;
    let cancelCallCount = 0;
    let cancelMode: "accept202" | "conflict409" = "accept202";
    let resultMode: "conflict409" | "ok200" = "conflict409";

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.endsWith("/api/v1/ingestion/jobs/job-ebm-fdc-01/cancel") && init?.method === "POST") {
        cancelCallCount += 1;
        if (cancelMode === "conflict409") {
          return jsonRes(
            {
              code: "STALE_REVISION",
              message: "Snapshot publication has begun and must be reconciled",
              request_id: "r-cancel-409",
              retryable: false,
            },
            409,
            "r-cancel-409",
          );
        }
        return jsonRes(
          makeJob({ state: "ACQUIRING", revision: 4, attempt_count: 2, cancel_requested: true }),
          202,
          "r-cancel-202",
        );
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-ebm-fdc-01/result")) {
        if (resultMode === "conflict409") {
          return jsonRes(
            {
              code: "STALE_REVISION",
              message: "Raw snapshot is not durably published",
              request_id: "r-res-409",
              retryable: false,
            },
            409,
            "r-res-409",
          );
        }
        return jsonRes(makeSnapshot(), 200, "r-res-200");
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-ebm-fdc-01")) {
        const current = jobStatesSequence[Math.min(jobPollIdx, jobStatesSequence.length - 1)]!;
        return jsonRes(current, 200, `r-job-${jobPollIdx}`);
      }
      if (url.endsWith("/api/v1/ingestion/snapshots/snap-pub-01")) {
        return jsonRes(makeSnapshot(), 200, "r-snap-200");
      }
      if (url.endsWith("/api/v1/ingestion/snapshots/snap-other-tenant")) {
        return jsonRes(
          { code: "NOT_FOUND", message: "Snapshot not found", request_id: "r-snap-404", retryable: false },
          404,
          "r-snap-404",
        );
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/ingestion/jobs/job-ebm-fdc-01">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["snapshot-read", "ingestion-submit"])}
              >
                <IngestionJobDetail
                  runtime={activeRuntime!}
                  session={session}
                  jobId="job-ebm-fdc-01"
                  pollOptions={{ intervalMs: 30, maxObservationMs: 10_000 }}
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // B2-V34 & V27: Initial QUEUED load shows preallocated snapshot as NOT published
    await waitForCondition(() => findByTestId(activeDom!.container, "job-detail-state-badge") !== null);
    expect(findByTestId(activeDom!.container, "job-detail-state-badge")!.textContent).toContain("QUEUED");
    expect(findByTestId(activeDom!.container, "job-not-published-notice")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "job-detail-snapshot-id")!.textContent).toContain(
      "preallocated — NOT published",
    );

    // B2-V21 & V22: Start observing and advance through RETRY_WAIT and NEEDS_RECONCILIATION (non-terminal)
    jobPollIdx = 1;
    await clickNode(findByTestId(activeDom!.container, "ingestion-start-observing")!);
    await waitForCondition(() =>
      findByTestId(activeDom!.container, "job-detail-state-badge")!.textContent.includes("RETRY_WAIT"),
    );
    expect(findByTestId(activeDom!.container, "job-detail-terminality-badge")!.textContent).toContain(
      "Non-terminal",
    );

    jobPollIdx = 2;
    await waitForCondition(() =>
      findByTestId(activeDom!.container, "job-detail-state-badge")!.textContent.includes("NEEDS_RECONCILIATION"),
    );
    expect(findByTestId(activeDom!.container, "job-detail-terminality-badge")!.textContent).toContain(
      "Non-terminal",
    );

    // B2-V23: Stop Observing MUST NOT call /cancel!
    await clickNode(findByTestId(activeDom!.container, "ingestion-stop-observing")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-observation-stop-reason") !== null);
    expect(cancelCallCount).toBe(0);
    expect(findByTestId(activeDom!.container, "job-observation-stop-reason")!.textContent).toContain(
      "NOT cancelled",
    );

    // B2-V24: Authorized cancellation -> ConfirmDialog -> 202 -> status reread (still ACQUIRING, not false CANCELLED)
    jobPollIdx = 3;
    cancelMode = "accept202";
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-cancel-accepted") !== null);
    expect(cancelCallCount).toBe(1);
    expect(findByTestId(activeDom!.container, "job-cancel-accepted")!.textContent).toContain(
      "Remote worker stop is not confirmed until state reaches CANCELLED",
    );

    // B2-V25: Cancellation 409 conflict blocks immediate retry until authoritative status reread
    cancelMode = "conflict409";
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-cancel-conflict") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-cancel-button")!.disabled).toBe(true);

    // Reread authoritative status transitioning to PUBLISHED -> B2-V26 (stops observing) & B2-V28 (409 result)
    jobPollIdx = 4;
    await clickNode(findByTestId(activeDom!.container, "job-cancel-reread-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-conflict-409") !== null);
    expect(findByTestId(activeDom!.container, "job-detail-terminality-badge")!.textContent).toContain(
      "Terminal",
    );
    expect(findByTestId(activeDom!.container, "job-result-conflict-409")!.textContent).toContain(
      "HTTP 409",
    );

    // B2-V29: Result succeeds (200) -> renders published snapshot metadata and exact digests
    resultMode = "ok200";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-published") !== null);
    expect(findByTestId(activeDom!.container, "result-snapshot-id")!.textContent).toBe("snap-pub-01");
    expect(findByTestId(activeDom!.container, "result-manifest-digest")!.textContent).toBe("3".repeat(64));
    expect(findByTestId(activeDom!.container, "result-content-digest")!.textContent).toBe("2".repeat(64));
    expect(findByTestId(activeDom!.container, "result-source-config-digest")!.textContent).toBe("1".repeat(64));

    // B2-V30 & V34: Render RawSnapshotDetail deep link and verify exact handoff JSON + distinct digests
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/snapshots/snap-pub-01">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["snapshot-read"])}
              >
                <RawSnapshotDetail
                  runtime={activeRuntime!}
                  session={session}
                  snapshotId="snap-pub-01"
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "snapshot-handoff-json") !== null);
    const handoffParsed = JSON.parse(
      findByTestId(activeDom!.container, "snapshot-handoff-json")!.textContent,
    );
    expect(handoffParsed).toEqual({
      snapshot_id: "snap-pub-01",
      manifest_digest: "3".repeat(64),
    });

    // B2-V31: Cross-tenant or invisible snapshot returns 404 Not Found without leaking existence
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/snapshots/snap-other-tenant">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["snapshot-read"])}
              >
                <RawSnapshotDetail
                  runtime={activeRuntime!}
                  session={session}
                  snapshotId="snap-other-tenant"
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "snapshot-detail-not-found") !== null);
    expect(findByTestId(activeDom!.container, "snapshot-detail-not-found")!.textContent).toContain(
      "Published Raw Snapshot Not Found",
    );
  });

  it("B2-F01 & R01-A: enforces single-outstanding-intent (blocks Source B while Source A is unresolved), permits B only after explicit abandonment, and fences late A completion", async () => {
    activeDom = installMiniDom();
    const submitted: Array<{ key: string; body: { source_id: string; source_version: string; max_records?: number } }> = [];
    const resolvers: Array<(res: Response) => void> = [];

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        return jsonRes({ items: SYNTHETIC_SOURCES, limit: 50, next_offset: null, has_more: false });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const key = headers.get("Idempotency-Key") ?? "";
        const body = JSON.parse(String(init.body ?? "{}")) as {
          source_id: string;
          source_version: string;
          max_records?: number;
        };
        submitted.push({ key, body });
        return await new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/sources">
            <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
              >
                <ApprovedSourcesPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);

    // 1. Select A (c2-fdc@v1), narrow max_records=250, advance wizard, and submit A (held in flight)
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await selectCustomLimits(activeDom!.container);
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "250");
    await advanceWizardToSubmit(activeDom!.container);
    const keyA = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toEqual({ key: keyA, body: { source_id: "c2-fdc", source_version: "v1", max_records: 250 } });

    // 2. Return to sources and select source B (c2-wafer@v1) while A is in flight -> A preserved AND B is BLOCKED (R01-A)!
    await clickNode(findByTestId(activeDom!.container, "source-clear-selection")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-wafer-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-wafer-v1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "unresolved-admission-banner") !== null);
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);
    expect(findByTestId(activeDom!.container, "inspect-source-id")!.textContent).toBe("c2-wafer");
    expect(findByTestId(activeDom!.container, "ingestion-blocked-by-other-unresolved")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "ingestion-wizard-next")!.disabled).toBe(true);

    // Attempting to submit B while A is unresolved MUST NOT dispatch or overwrite A
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(1);
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);

    // 3. Explicitly abandon A via ConfirmDialog (acknowledging a backend job may exist) -> unlocks B!
    await clickNode(findByTestId(activeDom!.container, "unresolved-banner-abandon")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "unresolved-admission-banner") === null);
    await advanceWizardToSubmit(activeDom!.container);
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(false);

    // 4. Submit B (held in flight), then resolve stale A late -> A MUST NOT unlock B or mutate B's state!
    const keyB = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    expect(keyB).not.toBe(keyA);
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(2);
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(true);

    // Resolve stale A late
    await act(async () => {
      resolvers[0]!(jsonRes(makeJob({ job_id: "job-late-a", source_id: "c2-fdc" }), 202, "r-late-a"));
    });
    // B MUST STILL BE LOCKED and duplicate submit on B MUST BE IGNORED
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(true);
    expect(findByTestId(activeDom!.container, "ingestion-submit-admitted")).toBeNull();
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(2);

    // 5. Resolve B cleanly -> B admits
    await act(async () => {
      resolvers[1]!(jsonRes(makeJob({ job_id: "job-b-ok", source_id: "c2-wafer" }), 202, "r-b-ok"));
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "admitted-job-id") !== null);
    expect(findByTestId(activeDom!.container, "admitted-job-id")!.textContent).toBe("job-b-ok");
  });

  it("R01-B: preserves unresolved admission across Clear Selection, pagination, and full page navigation away/return, blocks distinct submit, recovers on original key, and clears on logout", async () => {
    activeDom = installMiniDom();
    const submitted: Array<{ key: string; body: { source_id: string; source_version: string; max_records?: number } }> = [];
    const resolvers: Array<(res: Response) => void> = [];

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        if (url.includes("offset=50")) {
          // Page 2 has only c2-wafer@v1 (c2-fdc@v1 is off-page)
          return jsonRes({
            items: [SYNTHETIC_SOURCES[1]],
            limit: 50,
            next_offset: null,
            has_more: false,
          });
        }
        // Page 1 has c2-fdc@v1 with has_more=true
        return jsonRes({
          items: [SYNTHETIC_SOURCES[0]],
          limit: 50,
          next_offset: 50,
          has_more: true,
        });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const key = headers.get("Idempotency-Key") ?? "";
        const body = JSON.parse(String(init.body ?? "{}")) as {
          source_id: string;
          source_version: string;
          max_records?: number;
        };
        submitted.push({ key, body });
        return await new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return jsonRes({});
    });

    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    const renderPage = async (mounted: boolean) => {
      const currentSession = activeRuntime!.sessionManager.getSnapshot();
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath={mounted ? "/studio/sources" : "/studio/ingestion/jobs"}>
              <QueryClientProvider client={queryClient}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={currentSession}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
                >
                  {mounted ? (
                    <ApprovedSourcesPage runtime={activeRuntime!} session={currentSession} />
                  ) : (
                    <div data-testid="navigated-away-page">Navigated away</div>
                  )}
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
    };

    // 1. In-flight submission followed by Back to Sources preserves unresolved admission (R01-B #1)
    await renderPage(true);
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await selectCustomLimits(activeDom!.container);
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "333");
    await advanceWizardToSubmit(activeDom!.container);
    const keyA = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(1);

    await clickNode(findByTestId(activeDom!.container, "source-clear-selection")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "unresolved-admission-banner") !== null);
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);

    // 2. Resume A, start recovery (held in flight), return to list & paginate to Page 2 (R01-B #2)
    await clickNode(findByTestId(activeDom!.container, "unresolved-banner-resume")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-retry-same-key-button") !== null);
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(2);
    expect(submitted[1]).toEqual({ key: keyA, body: { source_id: "c2-fdc", source_version: "v1", max_records: 333 } });

    // Return to list and paginate to Page 2 -> unmounts form for c2-fdc@v1, preserves keyA, and blocks c2-wafer@v1!
    await clickNode(findByTestId(activeDom!.container, "source-clear-selection")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "sources-next-page") !== null);
    await clickNode(findByTestId(activeDom!.container, "sources-next-page")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-wafer-v1") !== null);
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-wafer-v1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-blocked-by-other-unresolved") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-wizard-next")!.disabled).toBe(true);

    // 3. Same-session navigation away (full ApprovedSourcesPage unmount) and return (R01-B #3 & #4)
    await renderPage(false);
    expect(findByTestId(activeDom!.container, "navigated-away-page")).not.toBeNull();

    // Resolve earlier aborted requests late while navigated away -> must NOT corrupt state
    await act(async () => {
      resolvers[0]!(jsonRes(makeJob({ job_id: "job-stale-0" }), 202, "r-stale-0"));
      resolvers[1]!(jsonRes(makeJob({ job_id: "job-stale-1" }), 202, "r-stale-1"));
    });

    await renderPage(true);
    await waitForCondition(() => findByTestId(activeDom!.container, "unresolved-admission-banner") !== null);
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);

    // Click Resume & recover with exact original keyA and payload (max_records=333)
    await clickNode(findByTestId(activeDom!.container, "unresolved-banner-resume")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-retry-same-key-button") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent).toBe(keyA);
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(3);
    expect(submitted[2]).toEqual({ key: keyA, body: { source_id: "c2-fdc", source_version: "v1", max_records: 333 } });
    await act(async () => {
      resolvers[2]!(jsonRes(makeJob({ job_id: "job-recovered-final", source_id: "c2-fdc" }), 202, "r-rec-final"));
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "admitted-job-id") !== null);
    expect(findByTestId(activeDom!.container, "admitted-job-id")!.textContent).toBe("job-recovered-final");
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();

    // 4. Start another submission (held in flight), navigate away, then logout -> clears recovery state (R01-B #7)
    await clickNode(findByTestId(activeDom!.container, "ingestion-start-another-button")!);
    await advanceWizardToSubmit(activeDom!.container);
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    expect(submitted.length).toBe(4);
    await renderPage(false);
    await act(async () => {
      await activeRuntime!.sessionManager.logout();
    });
    await renderPage(true);
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();
  });

  it("Preserves original ambiguous admission when same-key recovery returns 429 or 403, hides recovery UI during 403 until re-authorized, and clears only on 202 recovery or confirmed abandonment", async () => {
    activeDom = installMiniDom();
    let sourcesMode: "ok" | "forbidden403" = "ok";
    const submitOutcomes: Array<"fail503" | "fail429" | "fail403" | "ok202"> = [
      "fail503", // 0: original submission (ambiguous)
      "fail429", // 1: same-key recovery rejected with 429 -> must preserve keyA
      "fail403", // 2: same-key recovery rejected with 403 -> must preserve keyA & hide recovery UI
      "ok202", // 3: authorized same-key recovery succeeds -> clears record
      "fail429", // 4: fresh initial submission rejected with 429 -> definitive initial rejection clears record
      "fail503", // 5: fresh submission becomes ambiguous (keyB)
      "fail429", // 6: same-key recovery for keyB returns 429 -> preserves keyB until confirmed abandonment
    ];
    let submitIndex = 0;
    const submitted: Array<{
      key: string;
      body: { source_id: string; source_version: string; max_records?: number };
    }> = [];

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        if (sourcesMode === "forbidden403") {
          return jsonRes(
            {
              code: "FORBIDDEN",
              message: "ml:ingest permission revoked",
              request_id: "r-src-403",
              retryable: false,
            },
            403,
            "r-src-403",
          );
        }
        return jsonRes({
          items: SYNTHETIC_SOURCES,
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        const headers = new Headers(init.headers);
        const key = headers.get("Idempotency-Key") ?? "";
        const body = JSON.parse(String(init.body ?? "{}")) as {
          source_id: string;
          source_version: string;
          max_records?: number;
        };
        submitted.push({ key, body });
        const outcome = submitOutcomes[submitIndex] ?? "ok202";
        submitIndex += 1;
        if (outcome === "fail503") {
          return jsonRes(
            {
              code: "DEPENDENCY_UNAVAILABLE",
              message: "Admission outcome unknown",
              request_id: `r-sub-503-${submitIndex}`,
              retryable: true,
            },
            503,
            `r-sub-503-${submitIndex}`,
          );
        }
        if (outcome === "fail429") {
          return jsonRes(
            {
              code: "CAPACITY_EXCEEDED",
              message: "Ingestion capacity temporarily saturated",
              request_id: `r-sub-429-${submitIndex}`,
              retryable: true,
            },
            429,
            `r-sub-429-${submitIndex}`,
          );
        }
        if (outcome === "fail403") {
          return jsonRes(
            {
              code: "FORBIDDEN",
              message: "ml:ingest permission required before idempotency lookup",
              request_id: `r-sub-403-${submitIndex}`,
              retryable: false,
            },
            403,
            `r-sub-403-${submitIndex}`,
          );
        }
        return jsonRes(
          makeJob({
            job_id: "job-recovered-after-429-403",
            source_id: body.source_id,
            source_version: body.source_version,
          }),
          202,
          `r-sub-202-${submitIndex}`,
        );
      }
      return jsonRes({});
    });

    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    const recoveryStore = getIngestionRecoveryStore(activeRuntime.sessionManager);
    activeRoot = createRoot(activeDom.container as unknown as Element);

    const renderPage = async (mounted: boolean) => {
      const currentSession = activeRuntime!.sessionManager.getSnapshot();
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath={mounted ? "/studio/sources" : "/studio/ingestion/jobs"}>
              <QueryClientProvider client={queryClient}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={currentSession}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
                >
                  {mounted ? (
                    <ApprovedSourcesPage runtime={activeRuntime!} session={currentSession} />
                  ) : (
                    <div data-testid="navigated-away-page">Navigated away</div>
                  )}
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
    };

    // 1. Original ambiguous submission (503) for c2-fdc@v1 with max_records=444
    await renderPage(true);
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await selectCustomLimits(activeDom!.container);
    await changeInput(findByTestId(activeDom!.container, "ingestion-input-max-records")!, "444");
    await advanceWizardToSubmit(activeDom!.container);
    const keyA = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;

    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-ambiguous-recovery") !== null);
    expect(submitted).toEqual([
      { key: keyA, body: { source_id: "c2-fdc", source_version: "v1", max_records: 444 } },
    ]);
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

    // 2. Same-key recovery rejected with 429 -> MUST preserve original keyA & payload, no auto-retry,
    //    and single-outstanding-intent MUST still block Source B (c2-wafer@v1).
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "ingestion-submit-error")?.textContent.includes(
          "CAPACITY_EXCEEDED",
        ) ?? false,
    );
    expect(submitted.length).toBe(2);
    expect(submitted[1]).toEqual({
      key: keyA,
      body: { source_id: "c2-fdc", source_version: "v1", max_records: 444 },
    });
    expect(findByTestId(activeDom!.container, "ingestion-ambiguous-recovery")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent).toBe(keyA);
    expect(recoveryStore.getSnapshot()?.status).toBe("ambiguous");
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

    await clickNode(findByTestId(activeDom!.container, "source-clear-selection")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-wafer-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-wafer-v1")!);
    await waitForCondition(
      () => findByTestId(activeDom!.container, "ingestion-blocked-by-other-unresolved") !== null,
    );
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);
    expect(findByTestId(activeDom!.container, "ingestion-wizard-next")!.disabled).toBe(true);

    // 3. Resume Source A, same-key recovery returns 403 FORBIDDEN -> MUST preserve keyA in volatile store,
    //    immediately hide protected recovery UI & clear cached sources, and require authorization before retry.
    await clickNode(findByTestId(activeDom!.container, "unresolved-banner-resume")!);
    await waitForCondition(
      () => findByTestId(activeDom!.container, "ingestion-retry-same-key-button") !== null,
    );
    sourcesMode = "forbidden403";
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "sources-error")?.textContent.includes(
          "Approved Source Discovery Restricted",
        ) ?? false,
    );
    expect(submitted.length).toBe(3);
    expect(submitted[2]).toEqual({
      key: keyA,
      body: { source_id: "c2-fdc", source_version: "v1", max_records: 444 },
    });
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();
    expect(findByTestId(activeDom!.container, "source-inspection-panel")).toBeNull();
    expect(findByTestId(activeDom!.container, "ingestion-submit-form")).toBeNull();
    expect(findByTestId(activeDom!.container, "approved-sources-table")).toBeNull();
    // Volatile recovery store still holds the exact original ambiguous intent
    expect(recoveryStore.getSnapshot()?.status).toBe("ambiguous");
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

    // Refresh while still unauthorized keeps recovery hidden and preserves keyA
    await clickNode(findByTestId(activeDom!.container, "sources-refresh-button")!);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "sources-error")?.textContent.includes(
          "r-src-403",
        ) ?? false,
    );
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

    // Navigating away and back while still unauthorized never leaks recovery banner
    await renderPage(false);
    await renderPage(true);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "sources-error")?.textContent.includes(
          "Approved Source Discovery Restricted",
        ) ?? false,
    );
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyA);

    // 4. Restore authorization in same session -> Refresh succeeds -> recovery banner reappears with keyA
    //    -> authorized same-key recovery returns 202 and clears recovery record.
    sourcesMode = "ok";
    await clickNode(findByTestId(activeDom!.container, "sources-refresh-button")!);
    await waitForCondition(
      () => findByTestId(activeDom!.container, "unresolved-admission-banner") !== null,
    );
    expect(findByTestId(activeDom!.container, "unresolved-banner-key")!.textContent).toBe(keyA);

    await clickNode(findByTestId(activeDom!.container, "unresolved-banner-resume")!);
    await waitForCondition(
      () => findByTestId(activeDom!.container, "ingestion-retry-same-key-button") !== null,
    );
    expect(findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent).toBe(keyA);
    expect(findByTestId(activeDom!.container, "ingestion-retry-same-key-button")!.disabled).toBe(false);

    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "admitted-job-id") !== null);
    expect(submitted.length).toBe(4);
    expect(submitted[3]).toEqual({
      key: keyA,
      body: { source_id: "c2-fdc", source_version: "v1", max_records: 444 },
    });
    expect(findByTestId(activeDom!.container, "admitted-job-id")!.textContent).toBe(
      "job-recovered-after-429-403",
    );
    expect(findByTestId(activeDom!.container, "unresolved-admission-banner")).toBeNull();
    expect(recoveryStore.getSnapshot()).toBeNull();

    // 5. Contrast with initial submission failure (429 clears record immediately) vs rejected recovery
    //    followed by explicit confirmed abandonment.
    await clickNode(findByTestId(activeDom!.container, "ingestion-start-another-button")!);
    await advanceWizardToSubmit(activeDom!.container);
    const keyB = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    expect(keyB).not.toBe(keyA);

    // Initial submission returns 429 -> definitive initial rejection clears in-flight record
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-submit-error") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-ambiguous-recovery")).toBeNull();
    expect(recoveryStore.getSnapshot()).toBeNull();

    // Next submission returns 503 (ambiguous, keyB preserved), then recovery returns 429 (still preserved),
    // then explicit confirmed abandonment clears record and generates a distinct new keyC.
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-ambiguous-recovery") !== null);
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyB);

    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "ingestion-submit-error")?.textContent.includes(
          "CAPACITY_EXCEEDED",
        ) ?? false,
    );
    expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(keyB);

    await clickNode(findByTestId(activeDom!.container, "ingestion-abandon-recovery-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-ambiguous-recovery") === null);
    expect(recoveryStore.getSnapshot()).toBeNull();
    await advanceWizardToSubmit(activeDom!.container);
    const keyC = findByTestId(activeDom!.container, "ingestion-idempotency-key")!.textContent;
    expect(keyC).not.toBe(keyB);
  });

  it("B2-F02: hides selected source synchronously on 403, distinguishes temporary 503 with unverified label, requires fresh GET after permission restore, and preserves unrelated queries", async () => {
    activeDom = installMiniDom();
    let mode: "ok" | "temp503" | "forbidden403" | "holdRestore" = "ok";
    let releaseRestored: ((res: Response) => void) | null = null;

    activeRuntime = await createAuthedRuntime(async (url) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        if (mode === "temp503") {
          return jsonRes(
            { code: "DEPENDENCY_UNAVAILABLE", message: "Source store temporarily unavailable", request_id: "r-503", retryable: false },
            503,
            "r-503",
          );
        }
        if (mode === "forbidden403") {
          return jsonRes(
            { code: "FORBIDDEN", message: "ml:ingest revoked", request_id: "r-403", retryable: false },
            403,
            "r-403",
          );
        }
        if (mode === "holdRestore") {
          return await new Promise<Response>((resolve) => {
            releaseRestored = resolve;
          });
        }
        return jsonRes({ items: SYNTHETIC_SOURCES, limit: 50, next_offset: null, has_more: false });
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    const unrelatedKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      session.principal!,
      "management",
      "overview-datasets",
      [10],
    );
    const unrelatedPayload = { items: [{ dataset_id: "ds-preserved" }] };
    function UnrelatedObserver(): null {
      useQuery({ queryKey: unrelatedKey, queryFn: async () => unrelatedPayload, staleTime: 60_000 });
      return null;
    }

    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/sources">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
              >
                <UnrelatedObserver />
                <ApprovedSourcesPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // 1. Authorized discovery and selection -> advance wizard to Step 3
    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "source-inspection-panel") !== null);
    await advanceWizardToSubmit(activeDom!.container);
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(false);

    // 2. Temporary 503 failure while source is selected -> labeled unverified, new submit disabled
    mode = "temp503";
    await clickNode(findByTestId(activeDom!.container, "sources-refresh-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "source-unverified-observation-notice") !== null);
    expect(findByTestId(activeDom!.container, "sources-error")!.textContent).toContain("Temporarily Unavailable");
    expect(findByTestId(activeDom!.container, "ingestion-submit-button")!.disabled).toBe(true);
    expect(queryClient.getQueryData(unrelatedKey)).toEqual(unrelatedPayload);

    // 3. Confirmed 403 denial -> immediately hides inspection panel & submit form, clears available-sources data
    mode = "forbidden403";
    await clickNode(findByTestId(activeDom!.container, "sources-refresh-button")!);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "sources-error")?.textContent.includes(
          "Approved Source Discovery Restricted",
        ) ?? false,
    );
    expect(findByTestId(activeDom!.container, "source-inspection-panel")).toBeNull();
    expect(findByTestId(activeDom!.container, "ingestion-submit-form")).toBeNull();
    expect(
      queryClient.getQueryData(
        buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          session.principal!,
          "management",
          "available-sources",
          [50, 0],
        ),
      ),
    ).toBeUndefined();
    expect(queryClient.getQueryData(unrelatedKey)).toEqual(unrelatedPayload);

    // 4. Same-session permission restoration -> no stale source renders until fresh GET resolves
    mode = "holdRestore";
    await clickNode(findByTestId(activeDom!.container, "sources-refresh-button")!);
    await waitForCondition(() => releaseRestored !== null);
    expect(findByTestId(activeDom!.container, "source-inspection-panel")).toBeNull();
    expect(findByTestId(activeDom!.container, "approved-sources-table")).toBeNull();

    await act(async () => {
      releaseRestored!(jsonRes({ items: SYNTHETIC_SOURCES, limit: 50, next_offset: null, has_more: false }));
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "approved-sources-table") !== null);
    expect(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")).not.toBeNull();
  });

  it("B2-F03 & B2-F04: cancellation 202 followed by 503/403 readback keeps reread gate, switching jobs fences late cancel cleanup, and result 403/invalid digest never builds handoff", async () => {
    activeDom = installMiniDom();
    let jobAGetMode: "ok" | "fail503" | "fail403" | "published" = "ok";
    let resultMode: "badDigest" | "ok" | "fail403" = "badDigest";
    let holdCancelJobA = false;
    let holdCancelJobB = false;
    let releaseCancelA: ((res: Response) => void) | null = null;
    let releaseCancelB: ((res: Response) => void) | null = null;
    let cancelBCount = 0;

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.endsWith("/api/v1/ingestion/jobs/job-a/cancel") && init?.method === "POST") {
        if (holdCancelJobA) {
          return await new Promise<Response>((resolve) => {
            releaseCancelA = resolve;
          });
        }
        return jsonRes(makeJob({ job_id: "job-a", state: "ACQUIRING", cancel_requested: true }), 202, "r-ca-202");
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-b/cancel") && init?.method === "POST") {
        cancelBCount += 1;
        if (holdCancelJobB) {
          return await new Promise<Response>((resolve) => {
            releaseCancelB = resolve;
          });
        }
        return jsonRes(makeJob({ job_id: "job-b", state: "CANCELLED", cancel_requested: true }), 202, "r-cb-202");
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-a/result")) {
        if (resultMode === "badDigest") {
          return jsonRes(makeSnapshot({ job_id: "job-a", snapshot_id: "snap-pub-a", manifest_digest: "NOT-SHA256" }));
        }
        if (resultMode === "fail403") {
          return jsonRes(
            { code: "FORBIDDEN", message: "Result read revoked", request_id: "r-res-403", retryable: false },
            403,
            "r-res-403",
          );
        }
        return jsonRes(makeSnapshot({ job_id: "job-a", snapshot_id: "snap-pub-a" }));
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-a")) {
        if (jobAGetMode === "fail503") {
          return jsonRes(
            { code: "DEPENDENCY_UNAVAILABLE", message: "Status store unavailable", request_id: "r-get-503", retryable: false },
            503,
            "r-get-503",
          );
        }
        if (jobAGetMode === "fail403") {
          return jsonRes(
            { code: "FORBIDDEN", message: "Job read revoked", request_id: "r-get-403", retryable: false },
            403,
            "r-get-403",
          );
        }
        if (jobAGetMode === "published") {
          return jsonRes(makeJob({ job_id: "job-a", state: "PUBLISHED", snapshot_id: "snap-pub-a" }));
        }
        return jsonRes(makeJob({ job_id: "job-a", state: "ACQUIRING", snapshot_id: "snap-pub-a" }));
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-b")) {
        return jsonRes(makeJob({ job_id: "job-b", state: "ACQUIRING", snapshot_id: "snap-pub-b" }));
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    const renderJob = async (targetJobId: string) => {
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath={`/studio/ingestion/jobs/${targetJobId}`}>
              <QueryClientProvider client={queryClient}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["snapshot-read", "ingestion-submit"])}
                >
                  <IngestionJobDetail runtime={activeRuntime!} session={session} jobId={targetJobId} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
    };

    // 1. B2-F03 Case 1: HTTP 202 cancel followed by HTTP 503 status readback retains reread gate!
    await renderJob("job-a");
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-cancel-button") !== null);
    jobAGetMode = "fail503";
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-detail-error") !== null);
    expect(findByTestId(activeDom!.container, "job-cancel-accepted")).toBeNull();

    // 2. B2-F03 Case 3: Subsequent successful authoritative status recovery clears reread gate
    jobAGetMode = "ok";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-cancel-button") !== null);
    expect(findByTestId(activeDom!.container, "ingestion-cancel-button")!.disabled).toBe(false);

    // 3. B2-F03 Case 2: HTTP 202 followed by HTTP 403 readback renders ForbiddenState without false success
    jobAGetMode = "fail403";
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-detail-error") !== null);
    expect(findByTestId(activeDom!.container, "job-detail-error")!.textContent).toContain(
      "Ingestion Job Access Restricted",
    );
    expect(findByTestId(activeDom!.container, "job-cancel-accepted")).toBeNull();

    // 4. B2-F03 Cases 4 & 5: Switching jobs during active cancel & late A completion cannot unlock active B
    jobAGetMode = "ok";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-cancel-button") !== null);
    holdCancelJobA = true;
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => releaseCancelA !== null);

    // Switch to job-b and start cancel on job-b (held)
    await renderJob("job-b");
    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-cancel-button") !== null);
    holdCancelJobB = true;
    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);
    await waitForCondition(() => releaseCancelB !== null);
    expect(cancelBCount).toBe(1);

    // Resolve stale job-a cancel late -> MUST NOT unlock job-b or allow duplicate cancel on job-b!
    await act(async () => {
      releaseCancelA!(
        jsonRes(makeJob({ job_id: "job-a", state: "CANCELLED", cancel_requested: true }), 202, "r-late-ca"),
      );
    });
    expect(findByTestId(activeDom!.container, "ingestion-cancel-button")!.disabled).toBe(true);
    expect(findByTestId(activeDom!.container, "job-cancel-accepted")).toBeNull();

    // Finish job-b cleanly
    await act(async () => {
      releaseCancelB!(
        jsonRes(makeJob({ job_id: "job-b", state: "CANCELLED", cancel_requested: true }), 202, "r-cb-done"),
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "job-cancel-accepted") !== null);

    // 5. B2-F04 UI: Malformed manifest digest blocks handoff; subsequent 403 on result strips cached snapshot
    jobAGetMode = "published";
    resultMode = "badDigest";
    await renderJob("job-a");
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-error") !== null);
    expect(findByTestId(activeDom!.container, "job-result-published")).toBeNull();

    resultMode = "ok";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-published") !== null);

    resultMode = "fail403";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-error") !== null);
    expect(findByTestId(activeDom!.container, "job-result-published")).toBeNull();
    expect(
      queryClient.getQueryData(
        buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          session.principal!,
          "management",
          "ingestion-job-result",
          ["job-a"],
        ),
      ),
    ).toBeUndefined();
  });

  it("AH-PR03: post-admission cancel readback supersedes pre-admission GET, status 403 evicts published result/handoff, and post-admission invalidation/callback failure preserves HTTP 202", async () => {
    activeDom = installMiniDom();

    let statusCallCount = 0;
    let holdNextStatusGet = false;
    let releasePreAdmissionGet: ((res: Response) => void) | null = null;
    let preAdmissionSignalAborted = false;
    let statusMode: "acquiring" | "cancelled" | "published" | "forbidden403" = "acquiring";

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/ingestion/available-sources")) {
        return jsonRes({ items: SYNTHETIC_SOURCES, limit: 50, next_offset: null, has_more: false });
      }
      if (url.endsWith("/api/v1/ingestion/jobs") && init?.method === "POST") {
        return jsonRes(makeJob({ job_id: "job-admit-isolated", state: "QUEUED" }), 202, "r-admit-202");
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-race/cancel") && init?.method === "POST") {
        statusMode = "cancelled";
        return jsonRes(
          makeJob({ job_id: "job-race", state: "CANCELLED", cancel_requested: true }),
          202,
          "r-cancel-race-202",
        );
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-race/result")) {
        return jsonRes(makeSnapshot({ job_id: "job-race", snapshot_id: "snap-race-pub" }), 200, "r-res-race");
      }
      if (url.endsWith("/api/v1/ingestion/jobs/job-race")) {
        statusCallCount += 1;
        if (holdNextStatusGet) {
          holdNextStatusGet = false;
          return await new Promise<Response>((resolve, reject) => {
            releasePreAdmissionGet = resolve;
            init?.signal?.addEventListener(
              "abort",
              () => {
                preAdmissionSignalAborted = true;
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }
        if (statusMode === "forbidden403") {
          return jsonRes(
            { code: "FORBIDDEN", message: "Status revoked", request_id: "r-race-403", retryable: false },
            403,
            "r-race-403",
          );
        }
        if (statusMode === "published") {
          return jsonRes(makeJob({ job_id: "job-race", state: "PUBLISHED", snapshot_id: "snap-race-pub" }));
        }
        if (statusMode === "cancelled") {
          return jsonRes(
            makeJob({ job_id: "job-race", state: "CANCELLED", revision: 3, cancel_requested: true }),
            200,
            "r-race-cancelled",
          );
        }
        return jsonRes(makeJob({ job_id: "job-race", state: "ACQUIRING", revision: 1 }));
      }
      return jsonRes({});
    });

    const session = activeRuntime.sessionManager.getSnapshot();
    const queryClient = activeRuntime.queryCache.getSnapshot().client;
    activeRoot = createRoot(activeDom.container as unknown as Element);

    // 1. Post-admission cancellation readback MUST supersede an in-flight pre-admission poll GET
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/ingestion/jobs/job-race">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["snapshot-read", "ingestion-submit"])}
              >
                <IngestionJobDetail
                  runtime={activeRuntime!}
                  session={session}
                  jobId="job-race"
                  pollOptions={{ intervalMs: 20, maxObservationMs: 10_000 }}
                />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "ingestion-start-observing") !== null);
    // Initial status GET completed under autoObserve=false, and zero automatic polls fire afterward
    const callsAfterInitialLoad = statusCallCount;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(statusCallCount).toBe(callsAfterInitialLoad);

    // Start observing; hold the pre-admission poll GET in flight while confirming cancellation
    holdNextStatusGet = true;
    await clickNode(findByTestId(activeDom!.container, "ingestion-start-observing")!);
    await waitForCondition(() => releasePreAdmissionGet !== null);

    await clickNode(findByTestId(activeDom!.container, "ingestion-cancel-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "confirm-dialog-confirm") !== null);
    await clickNode(findByTestId(activeDom!.container, "confirm-dialog-confirm")!);

    await waitForCondition(() => findByTestId(activeDom!.container, "job-cancel-accepted") !== null);
    expect(preAdmissionSignalAborted).toBe(true);
    expect(statusCallCount).toBeGreaterThanOrEqual(callsAfterInitialLoad + 2);
    expect(findByTestId(activeDom!.container, "job-cancel-accepted")!.textContent).toContain(
      "confirmed state CANCELLED",
    );
    // Late settlement of pre-admission GET cannot overwrite confirmed CANCELLED state
    await act(async () => {
      releasePreAdmissionGet?.(jsonRes(makeJob({ job_id: "job-race", state: "ACQUIRING", revision: 1 })));
    });
    expect(findByTestId(activeDom!.container, "job-detail-state-badge")!.textContent).toContain("CANCELLED");

    // 2. Status-level 403 after PUBLISHED evicts cached result & suppresses publication handoff (AH03-AC12)
    statusMode = "published";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-result-published") !== null);
    const resultKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      session.epoch,
      session.principal!,
      "management",
      "ingestion-job-result",
      ["job-race"],
    );
    expect(queryClient.getQueryData(resultKey)).toBeDefined();

    statusMode = "forbidden403";
    await clickNode(findByTestId(activeDom!.container, "job-detail-refresh")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "job-detail-error") !== null);
    expect(findByTestId(activeDom!.container, "job-result-published")).toBeNull();
    expect(findByTestId(activeDom!.container, "job-result-open-snapshot-link")).toBeNull();
    expect(queryClient.getQueryData(resultKey)).toBeUndefined();

    // 3. IngestionSubmitForm uses single scoped invalidation and preserves HTTP 202 if invalidation fails
    let invalidateCalls = 0;
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((..._args: Parameters<typeof origInvalidate>) => {
      invalidateCalls += 1;
      return Promise.reject(new Error("Simulated local cache invalidation failure"));
    }) as typeof queryClient.invalidateQueries;

    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/sources">
            <QueryClientProvider client={queryClient}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["ingestion-submit", "snapshot-read"])}
              >
                <ApprovedSourcesPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    await waitForCondition(() => findByTestId(activeDom!.container, "select-source-c2-fdc-v1") !== null);
    await clickNode(findByTestId(activeDom!.container, "select-source-c2-fdc-v1")!);
    await advanceWizardToSubmit(activeDom!.container);
    await submitForm(findByTestId(activeDom!.container, "ingestion-submit-form")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "admitted-job-id") !== null);
    expect(findByTestId(activeDom!.container, "admitted-job-id")!.textContent).toBe("job-admit-isolated");
    expect(findByTestId(activeDom!.container, "ingestion-submit-error")).toBeNull();
    // Single authoritative epoch-fenced invalidation call (no duplicate unfenced invalidation)
    expect(invalidateCalls).toBe(1);
  });

  it("IRH03: Catalog Explorer propagates 110s remote timeout vs short connections timeout, renders extended wait/cancel/errors, guards logout, and bounds sequential refresh", async () => {
    activeDom = installMiniDom();
    const observedTimeouts = new Map<string, number | undefined>();
    let releaseCatalogs: ((res: Response) => void) | null = null;
    const catalogsSignalRef: { current: AbortSignal | null } = { current: null };
    let catalogsMode: "hold" | "ok" | "timeout504" | "capacity429" = "hold";
    let inFlightRemote = 0;
    let maxConcurrentRemote = 0;
    let totalRemoteCallsDuringRefresh = 0;
    let countingRefresh = false;

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      if (url.includes("/api/v1/catalog/connections")) {
        return jsonRes({ items: ["wh-cold"], limit: 50, next_offset: null, has_more: false });
      }
      if (url.includes("/api/v1/catalog/wh-cold/catalogs")) {
        catalogsSignalRef.current = init?.signal ?? null;
        if (catalogsMode === "hold") {
          return await new Promise<Response>((resolve, reject) => {
            releaseCatalogs = resolve;
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        if (catalogsMode === "timeout504") {
          return jsonRes(
            { code: "CATALOG_TIMEOUT", message: "Deadline exceeded", request_id: "r-504", retryable: true },
            504,
            "r-504",
          );
        }
        if (catalogsMode === "capacity429") {
          return jsonRes(
            { code: "CAPACITY_EXCEEDED", message: "Slots occupied", request_id: "r-429", retryable: true },
            429,
            "r-429",
          );
        }
        if (countingRefresh) {
          inFlightRemote += 1;
          totalRemoteCallsDuringRefresh += 1;
          maxConcurrentRemote = Math.max(maxConcurrentRemote, inFlightRemote);
          await new Promise((r) => setTimeout(r, 25));
          inFlightRemote -= 1;
        }
        return jsonRes({
          items: [{ name: "cold_cat" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-cold/schemas")) {
        if (countingRefresh) {
          inFlightRemote += 1;
          totalRemoteCallsDuringRefresh += 1;
          maxConcurrentRemote = Math.max(maxConcurrentRemote, inFlightRemote);
          await new Promise((r) => setTimeout(r, 25));
          inFlightRemote -= 1;
        }
        return jsonRes({
          items: [{ name: "cold_schema" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-cold/tables")) {
        if (countingRefresh) {
          inFlightRemote += 1;
          totalRemoteCallsDuringRefresh += 1;
          maxConcurrentRemote = Math.max(maxConcurrentRemote, inFlightRemote);
          await new Promise((r) => setTimeout(r, 25));
          inFlightRemote -= 1;
        }
        return jsonRes({
          items: [{ name: "cold_tbl", table_type: "MANAGED", data_format: "DELTA" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-cold/columns")) {
        if (countingRefresh) {
          inFlightRemote += 1;
          totalRemoteCallsDuringRefresh += 1;
          maxConcurrentRemote = Math.max(maxConcurrentRemote, inFlightRemote);
          await new Promise((r) => setTimeout(r, 25));
          inFlightRemote -= 1;
        }
        return jsonRes({
          items: [{ name: "temp", native_type: "DOUBLE", nullable: true, ingestion_type: "float", supported: true }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      return jsonRes({ code: "NOT_FOUND" }, 404);
    });

    // Spy on ManagementApiClient timeoutMs propagation for connections vs remote metadata endpoints
    const origConn = activeRuntime.managementClient.listCatalogConnections.bind(activeRuntime.managementClient);
    activeRuntime.managementClient.listCatalogConnections = (params, options) => {
      observedTimeouts.set("connections", options?.timeoutMs);
      return origConn(params, options);
    };
    const origCat = activeRuntime.managementClient.listCatalogs.bind(activeRuntime.managementClient);
    activeRuntime.managementClient.listCatalogs = (conn, params, options) => {
      observedTimeouts.set("catalogs", options?.timeoutMs);
      return origCat(conn, params, options);
    };
    const origSch = activeRuntime.managementClient.listCatalogSchemas.bind(activeRuntime.managementClient);
    activeRuntime.managementClient.listCatalogSchemas = (conn, params, options) => {
      observedTimeouts.set("schemas", options?.timeoutMs);
      return origSch(conn, params, options);
    };
    const origTbl = activeRuntime.managementClient.listCatalogTables.bind(activeRuntime.managementClient);
    activeRuntime.managementClient.listCatalogTables = (conn, params, options) => {
      observedTimeouts.set("tables", options?.timeoutMs);
      return origTbl(conn, params, options);
    };
    const origCol = activeRuntime.managementClient.listCatalogColumns.bind(activeRuntime.managementClient);
    activeRuntime.managementClient.listCatalogColumns = (conn, params, options) => {
      observedTimeouts.set("columns", options?.timeoutMs);
      return origCol(conn, params, options);
    };

    const session = activeRuntime.sessionManager.getSnapshot();
    activeRoot = createRoot(activeDom.container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/catalog">
            <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={session}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["catalog"])}
              >
                <CatalogExplorerPage runtime={activeRuntime!} session={session} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });

    // 1. Connections uses short default <= 8s budget
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-connection-wh-cold") !== null);
    expect(observedTimeouts.get("connections")).toBeLessThanOrEqual(8_000);

    // 2. Complete single connection auto-expands -> remote catalogs uses 110s attempt cap + immediate loading feedback + Cancel
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-catalogs-loading") !== null);
    expect(observedTimeouts.get("catalogs")).toBe(110_000);
    expect(findByTestId(activeDom!.container, "catalog-catalogs-loading-elapsed")!.textContent).toContain("130s");
    expect(findByTestId(activeDom!.container, "catalog-catalogs-cancel")).not.toBeNull();

    // Explicit Cancel aborts in-flight signal, shows calm cancelled state (not outage), rejects late response
    await clickNode(findByTestId(activeDom!.container, "catalog-catalogs-cancel")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-catalogs-cancelled") !== null);
    expect(catalogsSignalRef.current?.aborted).toBe(true);
    expect(findByTestId(activeDom!.container, "catalog-catalogs-cancelled")!.textContent).toContain(
      "Metadata Request Cancelled",
    );
    await act(async () => {
      releaseCatalogs?.(
        jsonRes({
          items: [{ name: "stale_after_cancel" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        }),
      );
    });
    expect(findByTestId(activeDom!.container, "catalog-item-stale_after_cancel")).toBeNull();

    // 3. Retry after cancel with 504 -> distinguishable Timeout state; Retry with 429 -> Capacity Busy state
    catalogsMode = "timeout504";
    await clickNode(findByTestId(activeDom!.container, "catalog-catalogs-cancelled-retry")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-catalogs-error") !== null);
    expect(findByTestId(activeDom!.container, "catalog-catalogs-error")!.textContent).toContain(
      "Catalog Metadata Request Timed Out",
    );

    catalogsMode = "capacity429";
    const retryAfterTimeout = findByTestId(activeDom!.container, "catalog-catalogs-error")!
      .querySelectorAll("button")
      .find((btn) => btn.textContent.includes("Retry"))!;
    await clickNode(retryAfterTimeout);
    await waitForCondition(
      () =>
        findByTestId(activeDom!.container, "catalog-catalogs-error")?.textContent.includes(
          "Catalog Discovery Capacity Busy",
        ) === true,
    );

    // 4. Succeed across all 4 remote tiers and verify 110s per-attempt timeout on every remote tier
    catalogsMode = "ok";
    const retryAfterCap = findByTestId(activeDom!.container, "catalog-catalogs-error")!
      .querySelectorAll("button")
      .find((btn) => btn.textContent.includes("Retry"))!;
    await clickNode(retryAfterCap);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-cold_cat") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-item-cold_cat")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schema-cold_schema") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-schema-cold_schema")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-table-select-cold_tbl") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-table-select-cold_tbl")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "col-support-temp") !== null);
    expect(observedTimeouts.get("schemas")).toBe(110_000);
    expect(observedTimeouts.get("tables")).toBe(110_000);
    expect(observedTimeouts.get("columns")).toBe(110_000);

    // 5. Repeated Refresh runs remote tiers sequentially (maxConcurrentRemote === 1) and ignores rapid clicks
    countingRefresh = true;
    const refreshBtn = findByTestId(activeDom!.container, "catalog-refresh-button")!;
    await clickNode(refreshBtn);
    // Second rapid click while refresh is active must not start a parallel storm
    await clickNode(refreshBtn);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-refresh-button")!.disabled === false);
    expect(maxConcurrentRemote).toBe(1);
    expect(totalRemoteCallsDuringRefresh).toBe(4);

    // 6. Logout while pending remote query is in flight aborts request and clears selections
    countingRefresh = false;
    catalogsMode = "hold";
    releaseCatalogs = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => releaseCatalogs !== null);
    const pendingSignal = catalogsSignalRef.current;
    await act(async () => {
      await activeRuntime!.sessionManager.logout();
    });
    const loggedOutSession = activeRuntime!.sessionManager.getSnapshot();
    await act(async () => {
      activeRoot!.render(
        <StrictMode>
          <RouterProvider initialPath="/studio/catalog">
            <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
              <CapabilitiesProvider
                runtime={activeRuntime!}
                session={loggedOutSession}
                mgmtCapabilitiesUrl={undefined}
                gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCapabilities(["catalog"])}
              >
                <CatalogExplorerPage runtime={activeRuntime!} session={loggedOutSession} />
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );
    });
    expect(pendingSignal?.aborted).toBe(true);
    expect(findByTestId(activeDom!.container, "catalog-item-cold_cat")).toBeNull();
  });

  it("IRH03: extended-wait loading notice appears after 5s and elapsed timer cleans up on completion", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      activeDom = installMiniDom();
      let releaseCatalogs: ((res: Response) => void) | null = null;
      activeRuntime = await createAuthedRuntime(async (url) => {
        if (url.includes("/api/v1/catalog/connections")) {
          return jsonRes({ items: ["wh-slow"], limit: 50, next_offset: null, has_more: false });
        }
        if (url.includes("/api/v1/catalog/wh-slow/catalogs")) {
          return await new Promise<Response>((resolve) => {
            releaseCatalogs = resolve;
          });
        }
        return jsonRes({ code: "NOT_FOUND" }, 404);
      });

      const session = activeRuntime.sessionManager.getSnapshot();
      activeRoot = createRoot(activeDom.container as unknown as Element);
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/catalog">
              <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["catalog"])}
                >
                  <CatalogExplorerPage runtime={activeRuntime!} session={session} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      // Complete single connection wh-slow auto-expands immediately into remote catalogs loading
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(findByTestId(activeDom!.container, "catalog-catalogs-loading")).not.toBeNull();
      expect(findByTestId(activeDom!.container, "catalog-catalogs-extended-wait")).toBeNull();

      // Advance 5 seconds -> extended-wait message appears with accurate elapsed seconds
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(findByTestId(activeDom!.container, "catalog-catalogs-loading-elapsed")!.textContent).toContain("5s");
      expect(findByTestId(activeDom!.container, "catalog-catalogs-extended-wait")!.textContent).toContain(
        "The warehouse may be starting or responding slowly. This operation has a bounded waiting period.",
      );

      // Resolve after 45s simulated cold start -> renders metadata and clears interval cleanly
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(findByTestId(activeDom!.container, "catalog-catalogs-loading-elapsed")!.textContent).toContain("45s");
      await act(async () => {
        releaseCatalogs!(
          jsonRes({
            items: [{ name: "warmed_cat" }],
            limit: 50,
            next_offset: null,
            has_more: false,
            version_discovery: "unavailable",
          }),
        );
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(findByTestId(activeDom!.container, "catalog-item-warmed_cat")).not.toBeNull();
      expect(findByTestId(activeDom!.container, "catalog-catalogs-loading")).toBeNull();
      // Every elapsed-time interval created while loading must be cleared on completion
      expect(setIntervalSpy.mock.calls.length).toBeGreaterThan(0);
      expect(clearIntervalSpy.mock.calls.length).toBe(setIntervalSpy.mock.calls.length);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("IRH03-F04: covers all 7 refresh/cancel race conditions and honest remote-query cancellation wording", async () => {
    activeDom = installMiniDom();
    const requestLog: string[] = [];
    let holdCatalogs = false;
    let releaseCatalogs: ((res: Response) => void) | null = null;
    let holdSchemas = false;
    const releaseSchemasRef: { current: ((res: Response) => void) | null } = { current: null };
    const resolvePendingSchemas = (res: Response) => {
      releaseSchemasRef.current?.(res);
    };
    let failSchemasOnce = false;

    activeRuntime = await createAuthedRuntime(async (url, init) => {
      const pathOnly = new URL(url, ORIGIN).pathname + new URL(url, ORIGIN).search;
      requestLog.push(pathOnly);
      if (url.includes("/api/v1/catalog/connections")) {
        return jsonRes({ items: ["wh-1", "wh-2"], limit: 50, next_offset: null, has_more: false });
      }
      if (url.includes("/api/v1/catalog/wh-1/catalogs")) {
        if (holdCatalogs) {
          return await new Promise<Response>((resolve, reject) => {
            releaseCatalogs = resolve;
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        const isPage2 = url.includes("offset=50");
        return jsonRes({
          items: [{ name: isPage2 ? "cat_1_p2" : "cat_1" }],
          limit: 50,
          next_offset: isPage2 ? null : 50,
          has_more: !isPage2,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-2/catalogs")) {
        return jsonRes({
          items: [{ name: "cat_2" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-1/schemas")) {
        if (failSchemasOnce) {
          failSchemasOnce = false;
          return jsonRes(
            { code: "CATALOG_UNAVAILABLE", message: "Transient unavailable", request_id: "r-sch", retryable: false },
            503,
            "r-sch",
          );
        }
        if (holdSchemas) {
          return await new Promise<Response>((resolve, reject) => {
            releaseSchemasRef.current = resolve;
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return jsonRes({
          items: [{ name: "sch_1" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      if (url.includes("/api/v1/catalog/wh-1/tables")) {
        return jsonRes({
          items: [{ name: "tbl_1", table_type: "MANAGED", data_format: "DELTA" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        });
      }
      return jsonRes({ code: "NOT_FOUND" }, 404);
    });

    const renderPage = async () => {
      const snap = activeRuntime!.sessionManager.getSnapshot();
      await act(async () => {
        activeRoot!.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/catalog">
              <QueryClientProvider client={activeRuntime!.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={activeRuntime!}
                  session={snap}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCapabilities(["catalog"])}
                >
                  <CatalogExplorerPage runtime={activeRuntime!} session={snap} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
    };

    activeRoot = createRoot(activeDom.container as unknown as Element);
    await renderPage();
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-connection-wh-1") !== null);

    // Case 1 & 6: Refresh while Catalog query is ALREADY pending joins without duplicate request,
    // and synchronous rapid repeated Refresh clicks do not start duplicate sequences.
    holdCatalogs = true;
    await clickNode(findByTestId(activeDom!.container, "catalog-connection-wh-1")!);
    await waitForCondition(() => releaseCatalogs !== null);
    const beforePendingRefresh = requestLog.filter((u) => u.includes("/wh-1/catalogs")).length;
    expect(beforePendingRefresh).toBe(1);
    const refreshBtn = findByTestId(activeDom!.container, "catalog-refresh-button")!;
    // Fire two clicks synchronously in the same act() tick before React re-renders disabled state
    await act(async () => {
      invokeReactProp(refreshBtn, "onClick", {
        preventDefault() {},
        stopPropagation() {},
        target: refreshBtn,
        currentTarget: refreshBtn,
      });
      invokeReactProp(refreshBtn, "onClick", {
        preventDefault() {},
        stopPropagation() {},
        target: refreshBtn,
        currentTarget: refreshBtn,
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    // Must still have only 1 in-flight /wh-1/catalogs request (joined via cancelRefetch: false)
    expect(requestLog.filter((u) => u.includes("/wh-1/catalogs")).length).toBe(1);
    holdCatalogs = false;
    await act(async () => {
      releaseCatalogs!(
        jsonRes({
          items: [{ name: "cat_1" }],
          limit: 50,
          next_offset: 50,
          has_more: true,
          version_discovery: "unavailable",
        }),
      );
    });
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-cat_1") !== null);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-refresh-button")!.disabled === false);

    // Select cat_1 -> sch_1 -> tbl_1 to establish deep hierarchy
    await clickNode(findByTestId(activeDom!.container, "catalog-item-cat_1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schema-sch_1") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-schema-sch_1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-table-select-tbl_1") !== null);

    // Case 4: Explicit cancellation during sequential refresh stops waiting calmly with honest wording
    // and prevents refresh continuation from advancing to schemas/tables.
    requestLog.length = 0;
    holdCatalogs = true;
    releaseCatalogs = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(
      () =>
        releaseCatalogs !== null &&
        findByTestId(activeDom!.container, "catalog-catalogs-cancel") !== null,
    );
    await clickNode(findByTestId(activeDom!.container, "catalog-catalogs-cancel")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-catalogs-cancelled") !== null);
    const cancelText = findByTestId(activeDom!.container, "catalog-catalogs-cancelled")!.textContent;
    expect(cancelText).toContain("You stopped waiting for this catalog metadata request.");
    expect(cancelText).toContain("Backend execution remains bounded, but the remote warehouse query may not stop immediately.");
    expect(findByTestId(activeDom!.container, "catalog-catalogs-cancelled")!.getAttribute("role")).toBe("status");
    expect(requestLog.some((u) => u.includes("/wh-1/schemas"))).toBe(false);
    expect(requestLog.some((u) => u.includes("/wh-1/tables"))).toBe(false);

    // Case 3: Manual retry during sequential refresh invalidates refresh sequence
    holdCatalogs = false;
    failSchemasOnce = true;
    await clickNode(findByTestId(activeDom!.container, "catalog-catalogs-cancelled-retry")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-cat_1") !== null);
    // Force schemas into error state, then start Refresh (held on catalogs) and click Retry on schemas
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schemas-error") !== null);
    requestLog.length = 0;
    holdCatalogs = true;
    releaseCatalogs = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => releaseCatalogs !== null);
    const schemaRetryBtn = findByTestId(activeDom!.container, "catalog-schemas-error")!
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("Retry"))!;
    await clickNode(schemaRetryBtn);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schema-sch_1") !== null);
    // Releasing the earlier catalogs fetch must NOT continue the invalidated refresh into tables
    holdCatalogs = false;
    await act(async () => {
      releaseCatalogs!(
        jsonRes({
          items: [{ name: "cat_1" }],
          limit: 50,
          next_offset: 50,
          has_more: true,
          version_discovery: "unavailable",
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(requestLog.some((u) => u.includes("/wh-1/tables"))).toBe(false);

    // Case 7: Load More pagination supersedes active sequential refresh while another tier is pending
    requestLog.length = 0;
    holdSchemas = true;
    releaseSchemasRef.current = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => releaseSchemasRef.current !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-catalogs-load-more")!);
    await waitForCondition(
      () =>
        requestLog.some((u) => u.includes("/wh-1/catalogs") && u.includes("offset=50")) &&
        findByTestId(activeDom!.container, "catalog-item-cat_1_p2") !== null,
    );
    holdSchemas = false;
    resolvePendingSchemas(
      jsonRes({
        items: [{ name: "sch_1" }],
        limit: 50,
        next_offset: null,
        has_more: false,
        version_discovery: "unavailable",
      }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    // Because Load More invalidated the Refresh sequence, resolving schemas must NOT continue to tables
    expect(requestLog.some((u) => u.includes("/wh-1/tables"))).toBe(false);
    expect(findByTestId(activeDom!.container, "catalog-item-cat_1")).not.toBeNull();
    expect(findByTestId(activeDom!.container, "catalog-item-cat_1_p2")).not.toBeNull();

    // Case 2: Parent selection change during sequential refresh prevents stale continuation for wh-1
    requestLog.length = 0;
    holdCatalogs = true;
    releaseCatalogs = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => releaseCatalogs !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-connection-wh-2")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-cat_2") !== null);
    holdCatalogs = false;
    await act(async () => {
      releaseCatalogs!(
        jsonRes({
          items: [{ name: "cat_1" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(requestLog.some((u) => u.includes("/wh-1/schemas"))).toBe(false);
    expect(requestLog.some((u) => u.includes("/wh-1/tables"))).toBe(false);
    expect(findByTestId(activeDom!.container, "catalog-item-cat_2")).not.toBeNull();

    // Case 5: Session termination during sequential refresh stops continuation before further tiers
    await clickNode(findByTestId(activeDom!.container, "catalog-connection-wh-1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-item-cat_1") !== null);
    await clickNode(findByTestId(activeDom!.container, "catalog-item-cat_1")!);
    await waitForCondition(() => findByTestId(activeDom!.container, "catalog-schema-sch_1") !== null);
    requestLog.length = 0;
    holdCatalogs = true;
    releaseCatalogs = null;
    await clickNode(findByTestId(activeDom!.container, "catalog-refresh-button")!);
    await waitForCondition(() => releaseCatalogs !== null);
    await act(async () => {
      await activeRuntime!.sessionManager.logout();
    });
    await renderPage();
    holdCatalogs = false;
    await act(async () => {
      releaseCatalogs!(
        jsonRes({
          items: [{ name: "cat_1" }],
          limit: 50,
          next_offset: null,
          has_more: false,
          version_discovery: "unavailable",
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(requestLog.some((u) => u.includes("/wh-1/schemas"))).toBe(false);
    expect(findByTestId(activeDom!.container, "catalog-item-cat_1")).toBeNull();
  });
});
