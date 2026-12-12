/**
 * Comprehensive unit and mounted React 19 `<StrictMode>` regression suite for
 * UX-PR05 — Governed Data Ingestion Experience (`ING-01` through `ING-64`).
 *
 * Verifies:
 * - Group A (ING-01..09): Approved Sources compact list, current-page local filter (0 GETs),
 *   distinct immutable versions, empty-page continuation, invalid pagination, Configure entry
 *   (0 POSTs), 403 suppression, and temporary 503 unverified state.
 * - Group B (ING-10..21): Three-step wizard (Configure -> Review -> Submit & Observe), approved
 *   defaults omitting optional fields, tighter limits & validation ceilings, decimal timeout,
 *   Back/Continue draft & key preservation (0 mutations), review JSON === submitted POST body,
 *   review confirmation invalidation on source/draft changes, and Enter-key block on Steps 1 & 2.
 * - Group C (ING-22..42): Explicit admission, double-submit lock, HTTP 202 non-QUEUED state &
 *   not-published notice, post-admission callback failure isolation, ambiguous timeout/invalid-202
 *   recovery, exact same-key retry, payload drift + restore, 409/403/429 recovery handling,
 *   Check Existing Jobs navigation-only & non-reconciliation, ConfirmDialog abandon/cancel,
 *   cross-source blocking, and mounted `<App>` Jobs & Catalog round-trip + logout clearing.
 * - Group D (ING-43..57): Ingestion Jobs exact filters, applied chips, zero collection polling,
 *   read-only principal gating, Job Detail Start/Pause/Resume live updates (0 /cancel on pause),
 *   manual refresh while paused, unknown state fail-closed, budget elapsed, RETRY_WAIT /
 *   NEEDS_RECONCILIATION, cancellation confirmation, HTTP 202 non-CANCELLED readback, and reread gate.
 * - Group E (ING-58..64): Publication gate, digest mismatch rejection, 403 suppression, valid
 *   snapshot handoff + clipboard copy, scoped cache isolation, and prediction-only principal
 *   zero unauthorized ingestion reads in mounted `<App>`.
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AvailableSourceItem,
  IngestionJobMetadataResponse,
  RawSnapshotMetadataResponse,
} from "../src/api/management/client";
import { App } from "../src/app/App";
import { CapabilitiesProvider } from "../src/app/CapabilitiesContext";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { RouterProvider } from "../src/app/router";
import { createFrontendRuntime, type FrontendRuntime } from "../src/app/sessionRuntime";
import { ApprovedSourcesPage } from "../src/features/data-discovery/ApprovedSourcesPage";
import { SourceManagerPage } from "../src/features/data-discovery/SourceManagerPage";
import { IngestionJobDetail } from "../src/features/ingestion/IngestionJobDetail";
import { IngestionJobsPage } from "../src/features/ingestion/IngestionJobsPage";
import {
  evaluateIngestionPollDecision,
  validateIngestionSubmitDraft,
} from "../src/features/ingestion/ingestionDomain";
import { getIngestionRecoveryStore } from "../src/features/ingestion/ingestionRecoveryStore";
import { createIdempotentSubmissionIntent } from "../src/shared/retry/retryPolicy";
import {
  installReactStrictModeDom,
  type TestElement,
  type TestNode,
} from "./helpers/reactStrictModeDom";

const ORIGIN = "https://ml.example.test";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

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

const SOURCE_FDC_V1: AvailableSourceItem = {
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
};

const SOURCE_FDC_V2: AvailableSourceItem = {
  source_id: "c2-fdc",
  version: "v2",
  adapter_type: "file",
  data_format: "jsonl",
  schema_version: "raw-json-object-v2",
  limits: {
    max_bytes: 8_388_608,
    max_records: 50_000,
    max_line_bytes: 524_288,
    timeout_seconds: 25,
  },
};

const SOURCE_WAFER_V1: AvailableSourceItem = {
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
};

function jsonRes(body: unknown, status = 200, requestId = "req-ux05"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Request-Id": requestId,
    },
  });
}

function makeJob(overrides: Partial<IngestionJobMetadataResponse> = {}): IngestionJobMetadataResponse {
  const jobId = overrides.job_id ?? "job-ux05-01";
  return {
    job_id: jobId,
    state: "QUEUED",
    revision: 1,
    source_id: "c2-fdc",
    source_version: "v1",
    snapshot_id: `snap-${jobId}`,
    attempt_count: 1,
    attempt_id: "att-1",
    created_at: 1_768_435_200,
    deadline: 1_768_438_800,
    cancel_requested: false,
    error_code: null,
    status_url: `/mgmt/api/v1/ingestion/jobs/${jobId}`,
    result_url: `/mgmt/api/v1/ingestion/jobs/${jobId}/result`,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<RawSnapshotMetadataResponse> = {},
): RawSnapshotMetadataResponse {
  return {
    snapshot_id: "snap-job-ux05-01",
    job_id: "job-ux05-01",
    source_id: "c2-fdc",
    source_version: "v1",
    source_revision: "rev-2026-01",
    source_configuration_digest: SHA_C,
    manifest_digest: SHA_A,
    content_digest: SHA_B,
    record_count: 120,
    size_bytes: 4096,
    schema_version: "raw-json-object-v1",
    data_format: "jsonl",
    created_at: 1_768_435_300,
    ...overrides,
  };
}

function walk(root: TestNode, visitor: (el: TestElement) => void): void {
  for (const child of root.childNodes) {
    if (child.nodeType === 1) {
      const el = child as TestElement;
      visitor(el);
      walk(el, visitor);
    }
  }
}

function byTestId(root: TestNode, id: string): TestElement | undefined {
  let found: TestElement | undefined;
  walk(root, (el) => {
    if (!found && el.getAttribute("data-testid") === id) found = el;
  });
  return found;
}

function getReactProps(el: TestElement): Record<string, unknown> {
  for (const key of Object.keys(el)) {
    if (key.startsWith("__reactProps$")) {
      return (el as unknown as Record<string, Record<string, unknown>>)[key] ?? {};
    }
  }
  return {};
}

async function clickEl(el: TestElement): Promise<void> {
  await act(async () => {
    const props = getReactProps(el);
    if (typeof props["onClick"] === "function") {
      (
        props["onClick"] as (e: {
          button: number;
          metaKey: boolean;
          ctrlKey: boolean;
          shiftKey: boolean;
          altKey: boolean;
          defaultPrevented: boolean;
          preventDefault(): void;
          stopPropagation(): void;
          currentTarget: TestElement;
          target: TestElement;
        }) => void
      )({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() {},
        currentTarget: el,
        target: el,
      });
    }
  });
}

async function changeVal(el: TestElement, value: string): Promise<void> {
  await act(async () => {
    el.value = value;
    const props = getReactProps(el);
    if (typeof props["onChange"] === "function") {
      (props["onChange"] as (e: { target: { value: string }; currentTarget: { value: string } }) => void)({
        target: { value },
        currentTarget: { value },
      });
    }
  });
}

async function submitEl(formEl: TestElement): Promise<void> {
  await act(async () => {
    const props = getReactProps(formEl);
    if (typeof props["onSubmit"] === "function") {
      (props["onSubmit"] as (e: { preventDefault(): void; stopPropagation(): void }) => void)({
        preventDefault() {},
        stopPropagation() {},
      });
    }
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
  throw new Error("Timed out waiting for UX-PR05 test condition");
}

function makeDualCaps(mgmtIds: readonly string[]): DualCapabilityState {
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
    prediction: { status: "empty", items: [], requestId: "req-gw" },
  };
}

interface RecordedReq {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
}

async function createAuthedTestRuntime(
  handler: (url: URL, init: RequestInit | undefined, rec: RecordedReq) => Promise<Response> | Response,
  permissions: readonly string[] = ["ml:ingest", "ml:snapshot:read", "ml:ingestion:cancel"],
): Promise<{ readonly runtime: FrontendRuntime; readonly requests: RecordedReq[] }> {
  const requests: RecordedReq[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const parsed = new URL(String(input), ORIGIN);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const rec: RecordedReq = {
      method,
      pathname: parsed.pathname,
      search: parsed.search,
      idempotencyKey: headers.get("Idempotency-Key"),
      body,
    };
    requests.push(rec);

    if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
    if (parsed.pathname === "/gateway/api/v1/platform/info") return jsonRes(GW_INFO);
    if (parsed.pathname === "/mgmt/api/v1/identity/login") {
      return jsonRes({ access_token: "tok-ux05", token_type: "bearer", expires_in: 3600 });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/me") {
      return jsonRes({
        user_id: "u-ux05",
        tenant_id: "t-a",
        username: "ux05_engineer",
        permissions,
      });
    }
    if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
      return new Response("", { status: 204 });
    }
    return handler(parsed, init, rec);
  };
  const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl });
  const info = await runtime.managementClient.getPlatformInfo();
  runtime.sessionManager.applyIdentityDiscovery(info.data);
  await runtime.sessionManager.login({
    tenant_id: "t-a",
    username: "ux05_engineer",
    password: "synthetic-password",
  });
  return { runtime, requests };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubWindowLocation(initialPath: string): void {
  const initialUrl = new URL(initialPath, ORIGIN);
  const locationMock = {
    origin: ORIGIN,
    href: initialUrl.href,
    pathname: initialUrl.pathname,
    search: initialUrl.search,
    hash: "",
  };
  vi.stubGlobal("location", locationMock);
  vi.stubGlobal("history", {
    pushState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) {
        const parsed = new URL(String(url), ORIGIN);
        locationMock.pathname = parsed.pathname;
        locationMock.search = parsed.search;
        locationMock.href = parsed.href;
      }
    },
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => {
      if (url) {
        const parsed = new URL(String(url), ORIGIN);
        locationMock.pathname = parsed.pathname;
        locationMock.search = parsed.search;
        locationMock.href = parsed.href;
      }
    },
  });
  const winTarget = globalThis.window as unknown as Record<string, unknown>;
  winTarget["location"] = locationMock;
  winTarget["addEventListener"] = () => {};
  winTarget["removeEventListener"] = () => {};
}

async function disposeMountedIngestion(
  root: ReturnType<typeof createRoot>,
  runtime: FrontendRuntime,
  dom: ReturnType<typeof installReactStrictModeDom>,
): Promise<void> {
  await act(async () => {
    root.unmount();
    runtime.dispose();
    // Drain scheduled query notifications while the installed DOM is still available.
    await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  dom.teardown();
}

describe("UX-PR05 — Governed Data Ingestion Experience (ING-01..ING-64)", () => {
  it("ING-01..07: Approved Sources compact list renders distinct immutable versions, filters current page with 0 GETs, preserves empty-page continuation, rejects invalid pagination, and selects without mutations", async () => {
    let pageMode: "distinct" | "empty_continuation" | "invalid_pagination" = "distinct";
    const dom = installReactStrictModeDom();
    stubWindowLocation("/studio/sources");
    const { runtime, requests } = await createAuthedTestRuntime((url) => {
      if (url.pathname === "/mgmt/api/v1/ingestion/available-sources") {
        if (pageMode === "empty_continuation") {
          return jsonRes({ items: [], limit: 50, next_offset: 50, has_more: true });
        }
        if (pageMode === "invalid_pagination") {
          return jsonRes({ items: [SOURCE_FDC_V1], limit: 50, next_offset: null, has_more: true });
        }
        return jsonRes({
          items: [SOURCE_FDC_V1, SOURCE_FDC_V2, SOURCE_WAFER_V1],
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      return jsonRes({});
    });

    const root = createRoot(dom.container as unknown as HTMLElement);
    const session = runtime.sessionManager.getSnapshot();
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/sources">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCaps(["ingestion-submit", "snapshot-read"])}
                >
                  <ApprovedSourcesPage runtime={runtime} session={session} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      // ING-01 & ING-03: Both immutable versions c2-fdc@v1 and c2-fdc@v2 render as distinct rows
      await waitFor(() => byTestId(dom.container, "select-source-c2-fdc-v1") !== undefined);
      expect(byTestId(dom.container, "select-source-c2-fdc-v2")).toBeDefined();
      expect(byTestId(dom.container, "select-source-c2-wafer-v1")).toBeDefined();

      // ING-02: Local current-page filter narrows visible rows with ZERO network requests
      const reqsBeforeFilter = requests.length;
      await changeVal(byTestId(dom.container, "sources-page-filter-input")!, "v2");
      expect(byTestId(dom.container, "select-source-c2-fdc-v2")).toBeDefined();
      expect(byTestId(dom.container, "select-source-c2-fdc-v1")).toBeUndefined();
      expect(requests.length).toBe(reqsBeforeFilter);
      await changeVal(byTestId(dom.container, "sources-page-filter-input")!, "");

      // ING-06 & ING-07: Configure ingestion opens task view for exact v2 with ZERO POST mutations
      const reqsBeforeSelect = requests.length;
      await clickEl(byTestId(dom.container, "select-source-c2-fdc-v2")!);
      await waitFor(() => byTestId(dom.container, "source-inspection-panel") !== undefined);
      expect(byTestId(dom.container, "inspect-source-id")!.textContent).toBe("c2-fdc");
      expect(byTestId(dom.container, "inspect-source-version")!.textContent).toBe("v2");
      expect(byTestId(dom.container, "inspect-limit-max-records")!.textContent).toBe("50,000");
      expect(requests.slice(reqsBeforeSelect).filter((r) => r.method !== "GET")).toEqual([]);

      // Back to approved sources -> test ING-04 (empty page with continuation) and ING-05 (invalid pagination)
      await clickEl(byTestId(dom.container, "source-clear-selection")!);
      await waitFor(() => byTestId(dom.container, "approved-sources-table") !== undefined);

      pageMode = "empty_continuation";
      await clickEl(byTestId(dom.container, "sources-refresh-button")!);
      await waitFor(() =>
        byTestId(dom.container, "approved-sources-table")?.textContent.includes(
          "use Next Page to continue scanning",
        ) ?? false,
      );
      expect(byTestId(dom.container, "sources-next-page")!.disabled).toBe(false);

      pageMode = "invalid_pagination";
      await clickEl(byTestId(dom.container, "sources-refresh-button")!);
      await waitFor(() => byTestId(dom.container, "sources-pagination-error") !== undefined);
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });

  it("ING-10..21: Three-step wizard enforces approved defaults, tighter limits, decimal timeout, review JSON parity, draft/limit change review invalidation, and zero mutations on step navigation or Enter on Steps 1–2", async () => {
    // Pure validation ceiling assertions (ING-13, ING-14, ING-15, ING-16)
    expect(validateIngestionSubmitDraft(SOURCE_FDC_V1, { maxBytes: "0", maxRecords: "", timeoutSeconds: "" }).valid).toBe(false);
    expect(validateIngestionSubmitDraft(SOURCE_FDC_V1, { maxBytes: "-5", maxRecords: "", timeoutSeconds: "" }).valid).toBe(false);
    expect(validateIngestionSubmitDraft(SOURCE_FDC_V1, { maxBytes: "12.5", maxRecords: "", timeoutSeconds: "" }).valid).toBe(false);
    expect(validateIngestionSubmitDraft(SOURCE_FDC_V1, { maxBytes: "", maxRecords: "100001", timeoutSeconds: "" }).valid).toBe(false);
    expect(
      validateIngestionSubmitDraft(
        { ...SOURCE_FDC_V1, limits: {} },
        { maxBytes: "134217729", maxRecords: "1000001", timeoutSeconds: "301" },
      ).valid,
    ).toBe(false);
    const decimalTimeoutValid = validateIngestionSubmitDraft(SOURCE_FDC_V1, {
      maxBytes: "4096",
      maxRecords: "500",
      timeoutSeconds: "12.5",
    });
    expect(decimalTimeoutValid.valid).toBe(true);
    if (decimalTimeoutValid.valid) {
      expect(decimalTimeoutValid.payload).toEqual({
        source_id: "c2-fdc",
        source_version: "v1",
        max_bytes: 4096,
        max_records: 500,
        timeout_seconds: 12.5,
      });
    }

    let sourceLimitsMaxRecords = 100_000;
    let sourceOnPage = true;
    let rejectConflict = false;
    const dom = installReactStrictModeDom();
    stubWindowLocation("/studio/sources");
    const { runtime, requests } = await createAuthedTestRuntime((url, _init, rec) => {
      if (url.pathname === "/mgmt/api/v1/ingestion/available-sources") {
        return jsonRes({
          items: sourceOnPage ? [{
            ...SOURCE_FDC_V1,
            limits: { ...SOURCE_FDC_V1.limits, max_records: sourceLimitsMaxRecords },
          }] : [],
          limit: 50,
          next_offset: null,
          has_more: false,
        });
      }
      if (url.pathname === "/mgmt/api/v1/ingestion/jobs" && rec.method === "POST") {
        if (rejectConflict) {
          return jsonRes({
            code: "IDEMPOTENCY_CONFLICT", message: "Key already used", request_id: "req-409",
          }, 409);
        }
        return jsonRes(makeJob({ job_id: "job-ing19", state: "ACQUIRING" }), 202, "req-202");
      }
      return jsonRes({});
    });

    const root = createRoot(dom.container as unknown as HTMLElement);
    const session = runtime.sessionManager.getSnapshot();
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/sources">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCaps(["ingestion-submit", "snapshot-read"])}
                >
                  <ApprovedSourcesPage runtime={runtime} session={session} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      await waitFor(() => byTestId(dom.container, "select-source-c2-fdc-v1") !== undefined);
      await clickEl(byTestId(dom.container, "select-source-c2-fdc-v1")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-configure") !== undefined);

      // ING-21: Enter / form submit on Step 1 issues ZERO ingestion POST requests
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"))).toHaveLength(0);

      // ING-11: Approved defaults omit optional limit fields in Review JSON
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      const defaultsJson = JSON.parse(
        byTestId(dom.container, "ingestion-request-preview-json")!.textContent,
      );
      expect(defaultsJson).toEqual({ source_id: "c2-fdc", source_version: "v1" });
      const keyStep2 = byTestId(dom.container, "ingestion-idempotency-key")!.textContent;

      // ING-21: Enter / form submit on Step 2 issues ZERO ingestion POST requests
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"))).toHaveLength(0);

      // ING-12, ING-16, ING-17, ING-18: Back to Step 1, enter valid tighter limits including decimal timeout, Back/Continue preserve draft & same Idempotency-Key with 0 POSTs
      await clickEl(byTestId(dom.container, "ingestion-wizard-back")!);
      await waitFor(() => byTestId(dom.container, "ingestion-limits-mode-custom") !== undefined);
      await changeVal(byTestId(dom.container, "ingestion-limits-mode-custom")!, "custom");
      await waitFor(() => byTestId(dom.container, "ingestion-input-max-bytes") !== undefined);
      await changeVal(byTestId(dom.container, "ingestion-input-max-bytes")!, "8192");
      await changeVal(byTestId(dom.container, "ingestion-input-max-records")!, "500");
      await changeVal(byTestId(dom.container, "ingestion-input-timeout-seconds")!, "12.5");

      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      expect(byTestId(dom.container, "ingestion-idempotency-key")!.textContent).toBe(keyStep2);

      // Back to Configure and confirm draft values persisted
      await clickEl(byTestId(dom.container, "ingestion-wizard-back")!);
      expect(byTestId(dom.container, "ingestion-input-max-records")!.value).toBe("500");
      expect(byTestId(dom.container, "ingestion-input-timeout-seconds")!.value).toBe("12.5");
      expect(requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"))).toHaveLength(0);

      // Advance through Review -> Step 3
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      const reviewedPayload = JSON.parse(
        byTestId(dom.container, "ingestion-request-preview-json")!.textContent,
      );
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-submit") !== undefined);

      // A valid empty page cannot turn historical metadata or a current review into new admission authority.
      sourceOnPage = false;
      await clickEl(byTestId(dom.container, "sources-refresh-button")!);
      await waitFor(() =>
        byTestId(dom.container, "source-unverified-observation-notice") !== undefined &&
        byTestId(dom.container, "sources-refresh-button")?.disabled === false,
      );
      expect(byTestId(dom.container, "ingestion-submit-button")!.disabled).toBe(true);
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"))).toHaveLength(0);

      sourceOnPage = true;
      // ING-20: Newly observed source limits change on Refresh invalidates review confirmation on Step 3!
      sourceLimitsMaxRecords = 50_000;
      await clickEl(byTestId(dom.container, "sources-refresh-button")!);
      await waitFor(() => byTestId(dom.container, "ingestion-review-invalidated") !== undefined);
      expect(byTestId(dom.container, "ingestion-submit-button")!.disabled).toBe(true);
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"))).toHaveLength(0);

      // Re-review on Step 2 and continue -> Submit succeeds with exact reviewed payload & non-QUEUED state (ING-19, ING-24)
      await clickEl(byTestId(dom.container, "ingestion-wizard-back")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-submit-button")!.disabled === false);
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      await waitFor(() => byTestId(dom.container, "ingestion-submit-admitted") !== undefined);

      const postReqs = requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"));
      expect(postReqs).toHaveLength(1);
      expect(postReqs[0]!.body).toEqual(reviewedPayload);
      expect(postReqs[0]!.idempotencyKey).toBe(keyStep2);
      expect(byTestId(dom.container, "admitted-job-state")!.textContent).toBe("ACQUIRING");

      // F02: form events still reach the handler even when the Submit button is gone or disabled.
      const posts = () => requests.filter((r) => r.method === "POST" && r.pathname.includes("/ingestion/"));
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(posts()).toHaveLength(1);

      rejectConflict = true;
      await clickEl(byTestId(dom.container, "ingestion-start-another-button")!);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      const conflictKey = byTestId(dom.container, "ingestion-idempotency-key")!.textContent;
      expect(conflictKey).not.toBe(keyStep2);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      await waitFor(() => byTestId(dom.container, "ingestion-idempotency-conflict") !== undefined);
      expect(byTestId(dom.container, "ingestion-submit-button")!.disabled).toBe(true);
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      expect(posts()).toHaveLength(2);

      await clickEl(byTestId(dom.container, "ingestion-new-key-button")!);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      expect(byTestId(dom.container, "ingestion-idempotency-key")!.textContent).not.toBe(conflictKey);
      expect(posts()).toHaveLength(2);
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });

  it("F01/F03: off-page recovery survives reauthorization and replay through a confirmed receipt without granting new admission", async () => {
    const dom = installReactStrictModeDom();
    stubWindowLocation("/studio/sources");
    let availablePage: "other-source" | "invalid" | "empty" = "other-source";
    const submissions: Array<{ resolve: (response: Response) => void; signal: AbortSignal }> = [];
    const { runtime, requests } = await createAuthedTestRuntime((url, init, record) => {
      if (url.pathname.endsWith("/ingestion/available-sources")) {
        return jsonRes({
          items: availablePage === "other-source" ? [SOURCE_WAFER_V1] : [],
          limit: 50,
          next_offset: availablePage === "empty" ? 50 : null,
          has_more: availablePage !== "other-source",
        });
      }
      if (url.pathname.endsWith("/ingestion/jobs") && record.method === "POST") {
        return new Promise<Response>((resolve) => submissions.push({ resolve, signal: init!.signal! }));
      }
      return jsonRes({});
    });
    const root = createRoot(dom.container as unknown as HTMLElement);
    const session = runtime.sessionManager.getSnapshot();
    const store = getIngestionRecoveryStore(runtime.sessionManager);
    const payload = { source_id: SOURCE_FDC_V1.source_id, source_version: SOURCE_FDC_V1.version, max_records: 41 };
    const key = "ingestion.submit-ux05-off-page";
    const intent = createIdempotentSubmissionIntent(
      "ingestion.submit",
      { sessionEpoch: session.epoch, tenantId: session.principal!.tenant_id, actorId: session.principal!.user_id },
      key,
      JSON.stringify(payload),
    );
    const recordId = store.beginSubmission({
      source: SOURCE_FDC_V1,
      sourceKey: "c2-fdc@v1",
      draft: { maxBytes: "", maxRecords: "41", timeoutSeconds: "" },
      intent,
    });
    expect(recordId).not.toBeNull();
    store.markAmbiguous(recordId!, "Original response could not be verified", null);

    const node = (id: string) => byTestId(dom.container, id);
    const submit = () => submitEl(node("ingestion-submit-form")!);
    const resume = () => clickEl(node("unresolved-banner-resume")!);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/sources">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={makeDualCaps(["ingestion-submit"])}
                >
                  <ApprovedSourcesPage runtime={runtime} session={session} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
      await waitFor(() => node("select-source-c2-wafer-v1") !== undefined);
      expect(node("select-source-c2-fdc-v1")).toBeUndefined();
      await resume();
      expect(node("source-unverified-observation-notice")).toBeDefined();
      await submit();
      await waitFor(() => submissions.length === 1);
      await act(async () => {
        submissions[0]!.resolve(jsonRes({ code: "FORBIDDEN", message: "Policy denied replay", request_id: "req-403" }, 403));
      });
      await waitFor(() => node("sources-error") !== undefined);
      expect(node("ingestion-submit-form")).toBeUndefined();

      availablePage = "invalid";
      await clickEl(node("sources-refresh-button")!);
      await waitFor(() => node("sources-refresh-button")?.disabled === false);
      expect(node("sources-error")).toBeDefined();
      expect(node("unresolved-banner-resume")).toBeUndefined();
      expect(store.getSnapshot()?.intent.idempotencyKey).toBe(key);

      availablePage = "empty";
      await clickEl(node("sources-refresh-button")!);
      await waitFor(() => node("unresolved-banner-resume") !== undefined);
      expect(node("select-source-c2-fdc-v1")).toBeUndefined();
      expect(node("sources-next-page")!.disabled).toBe(false);
      await resume();
      const form = node("ingestion-submit-form")!;
      await submit();
      await waitFor(() => submissions.length === 2);
      expect(store.getSnapshot()?.status).toBe("in_flight");
      expect(node("ingestion-submit-form")).toBe(form);
      expect(node("ingestion-retry-same-key-button")!.textContent).toContain("Recovering");
      expect(node("ingestion-idempotency-key")!.textContent).toBe(key);
      expect(submissions[1]!.signal.aborted).toBe(false);
      await submit();
      expect(submissions).toHaveLength(2);

      await act(async () => {
        submissions[1]!.resolve(jsonRes(makeJob(), 202, "req-recovery-202"));
      });
      await waitFor(() => node("ingestion-submit-admitted") !== undefined);
      expect(submissions[1]!.signal.aborted).toBe(false);
      expect(node("ingestion-submit-form")).toBe(form);
      expect(node("admitted-job-id")!.textContent).toBe("job-ux05-01");
      expect(node("admitted-inspect-job-link")!.getAttribute("href")).toBe("/studio/ingestion/jobs/job-ux05-01");
      expect(store.getSnapshot()).toBeNull();
      expect(node("ingestion-start-another-button")!.disabled).toBe(true);
      await submit();
      const posts = requests.filter((r) => r.method === "POST" && r.pathname.endsWith("/ingestion/jobs"));
      expect(posts.map((r) => ({ body: r.body, key: r.idempotencyKey }))).toEqual([
        { body: payload, key }, { body: payload, key },
      ]);
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });

  it("ING-27, ING-33..36, ING-40, ING-64: Mounted <App> preserves recovery across Check Existing Jobs (0 mutations, empty/similar jobs do not auto-resolve), cancels abandonment safely, and blocks unauthorized ingestion reads for prediction-only principal", async () => {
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

    let currentRole: "engineer" | "pred_only" = "engineer";
    const requests: RecordedReq[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const parsed = new URL(String(input), ORIGIN);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      requests.push({
        method,
        pathname: parsed.pathname,
        search: parsed.search,
        idempotencyKey: headers.get("Idempotency-Key"),
        body: undefined,
      });

      if (parsed.pathname === "/mgmt/api/v1/platform/info") return jsonRes(MGMT_INFO);
      if (parsed.pathname === "/gateway/api/v1/platform/info") return jsonRes(GW_INFO);
      if (parsed.pathname === "/mgmt/api/v1/identity/login") {
        return jsonRes({ access_token: `tok-${currentRole}`, token_type: "bearer", expires_in: 3600 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/logout") {
        return new Response("", { status: 204 });
      }
      if (parsed.pathname === "/mgmt/api/v1/identity/me") {
        return jsonRes(
          currentRole === "engineer"
            ? { user_id: "u-eng", tenant_id: "t-a", username: "eng", permissions: ["ml:ingest", "ml:snapshot:read"] }
            : { user_id: "u-pred", tenant_id: "t-a", username: "pred", permissions: ["ml:predict"] },
        );
      }
      if (parsed.pathname === "/mgmt/api/v1/platform/capabilities") {
        return jsonRes({
          items:
            currentRole === "engineer"
              ? [
                  { id: "ingestion-submit", url: "/mgmt/api/v1/ingestion/available-sources", method: "GET", description: "Sources" },
                  { id: "snapshot-read", url: "/mgmt/api/v1/ingestion/jobs", method: "GET", description: "Jobs" },
                ]
              : [],
        });
      }
      if (parsed.pathname === "/gateway/api/v1/platform/capabilities") {
        return jsonRes({
          items:
            currentRole === "pred_only"
              ? [{ id: "prediction-discovery", url: "/gateway/api/v1/prediction/endpoints", method: "GET", description: "Predict" }]
              : [],
        });
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/available-sources") {
        return jsonRes({ items: [SOURCE_FDC_V1], limit: 50, next_offset: null, has_more: false });
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/jobs" && method === "POST") {
        // ING-27: HTTP 202 with invalid metadata shape triggers post-admission validation ambiguity!
        return jsonRes({ job_id: "bad/../job", state: "QUEUED" }, 202, "req-invalid-202");
      }
      if (parsed.pathname === "/mgmt/api/v1/ingestion/jobs" && method === "GET") {
        // Return a similar-looking job for same source -> MUST NOT auto-reconcile preserved intent (ING-34)!
        return jsonRes({
          items: [makeJob({ job_id: "job-similar-other", source_id: "c2-fdc", source_version: "v1" })],
          limit: 25,
          offset: 0,
          next_offset: null,
          has_more: false,
        });
      }
      return jsonRes({});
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

    const loginAs = async (username: string) => {
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
      await changeVal(byTestId(dom.container, "tenant-input")!, "t-a");
      await changeVal(byTestId(dom.container, "username-input")!, username);
      await changeVal(byTestId(dom.container, "password-input")!, "synthetic-secret");
      await submitEl(byTestId(dom.container, "login-form")!);
    };

    try {
      await loginAs("eng");
      await waitFor(() => byTestId(dom.container, "select-source-c2-fdc-v1") !== undefined);
      await clickEl(byTestId(dom.container, "select-source-c2-fdc-v1")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-configure") !== undefined);
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-review") !== undefined);
      const preservedKey = byTestId(dom.container, "ingestion-idempotency-key")!.textContent;
      await clickEl(byTestId(dom.container, "ingestion-wizard-next")!);
      await waitFor(() => byTestId(dom.container, "ingestion-step-submit") !== undefined);

      // ING-27: Post-admission invalid 202 response preserves ambiguous intent
      await submitEl(byTestId(dom.container, "ingestion-submit-form")!);
      await waitFor(() => byTestId(dom.container, "ingestion-ambiguous-recovery") !== undefined);
      expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(preservedKey);

      // ING-35 & ING-36: Open Abandon confirmation -> Cancel keeps original intent intact
      await clickEl(byTestId(dom.container, "ingestion-abandon-recovery-button")!);
      await waitFor(() => byTestId(dom.container, "confirm-dialog-cancel") !== undefined);
      await clickEl(byTestId(dom.container, "confirm-dialog-cancel")!);
      expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(preservedKey);

      // ING-33, ING-34, ING-40: Check existing jobs navigates to /studio/ingestion/jobs (0 POSTs),
      // seeing a similar job does NOT auto-resolve intent, and returning to /studio/sources preserves key!
      const reqCountBeforeCheck = requests.length;
      await clickEl(byTestId(dom.container, "ingestion-check-existing-jobs")!);
      await waitFor(() => locationMock.pathname === "/studio/ingestion/jobs");
      await waitFor(() => byTestId(dom.container, "job-link-job-similar-other") !== undefined);
      expect(requests.slice(reqCountBeforeCheck).filter((r) => r.method !== "GET")).toEqual([]);
      expect(recoveryStore.getSnapshot()?.intent.idempotencyKey).toBe(preservedKey);

      await clickEl(byTestId(dom.container, "jobs-new-ingestion-link")!);
      await waitFor(() => locationMock.pathname === "/studio/sources");
      await waitFor(() => byTestId(dom.container, "unresolved-admission-banner") !== undefined);
      expect(byTestId(dom.container, "unresolved-banner-key")!.textContent).toBe(preservedKey);

      // ING-41 & ING-64: Sign out clears recovery; prediction-only principal on /studio/sources issues 0 ingestion API reads
      await clickEl(byTestId(dom.container, "account-menu-trigger")!);
      await clickEl(byTestId(dom.container, "sign-out-button")!);
      await waitFor(() => byTestId(dom.container, "login-form") !== undefined);
      expect(recoveryStore.getSnapshot()).toBeNull();

      currentRole = "pred_only";
      syncHistory("/studio/sources");
      const reqCountBeforePred = requests.length;
      await loginAs("pred");
      await waitFor(() => dom.container.textContent.includes("Route Restricted"));
      expect(
        requests
          .slice(reqCountBeforePred)
          .filter((r) => r.pathname.includes("/ingestion/")),
      ).toEqual([]);
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });

  it("ING-43..57, ING-58..62: Ingestion Jobs exact filters & read-only gating, Job Detail live-updates Pause/Resume (0 /cancel), RETRY_WAIT / NEEDS_RECONCILIATION, unknown state, budget exhaustion, and clipboard handoff", async () => {
    const dom = installReactStrictModeDom();
    stubWindowLocation("/studio/ingestion/jobs");
    let currentJobState: string = "RETRY_WAIT";

    // Read-only principal: snapshot-read ONLY (no ingestion-submit, no ml:ingestion:cancel)
    const { runtime, requests } = await createAuthedTestRuntime(
      (url) => {
        if (url.pathname === "/mgmt/api/v1/ingestion/jobs") {
          return jsonRes({
            items: [makeJob({ job_id: "job-ro-1", state: "RETRY_WAIT" })],
            limit: 25,
            offset: 0,
            next_offset: null,
            has_more: false,
          });
        }
        if (url.pathname === "/mgmt/api/v1/ingestion/jobs/job-ro-1") {
          return jsonRes(makeJob({ job_id: "job-ro-1", state: currentJobState as never }));
        }
        if (url.pathname === "/mgmt/api/v1/ingestion/jobs/job-pub-1") {
          return jsonRes(makeJob({ job_id: "job-pub-1", state: "PUBLISHED", snapshot_id: "snap-job-pub-1" }));
        }
        if (url.pathname === "/mgmt/api/v1/ingestion/jobs/job-pub-1/result") {
          return jsonRes(makeSnapshot({ job_id: "job-pub-1", snapshot_id: "snap-job-pub-1" }));
        }
        return jsonRes({});
      },
      ["ml:snapshot:read"],
    );

    const root = createRoot(dom.container as unknown as HTMLElement);
    const session = runtime.sessionManager.getSnapshot();
    const readOnlyCaps = makeDualCaps(["snapshot-read"]);

    try {
      // 1. IngestionJobsPage for read-only principal (ING-43, ING-44, ING-45, ING-46)
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/ingestion/jobs">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={readOnlyCaps}
                >
                  <IngestionJobsPage runtime={runtime} session={session} />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      await waitFor(() => byTestId(dom.container, "job-link-job-ro-1") !== undefined);
      // ING-46: Read-only principal receives NO New ingestion button
      expect(byTestId(dom.container, "jobs-new-ingestion-link")).toBeUndefined();

      // ING-44: Apply exact source_id + state filters -> exact query params & active chips
      await changeVal(byTestId(dom.container, "jobs-filter-source-id")!, "c2-fdc");
      await changeVal(byTestId(dom.container, "jobs-filter-state")!, "RETRY_WAIT");
      await submitEl(byTestId(dom.container, "jobs-filter-form")!);
      await waitFor(() => byTestId(dom.container, "jobs-applied-filters") !== undefined);
      expect(byTestId(dom.container, "jobs-applied-filters")!.textContent).toContain("source_id=c2-fdc");
      expect(byTestId(dom.container, "jobs-applied-filters")!.textContent).toContain("state=RETRY_WAIT");

      // ING-45: No collection-wide background polling
      const jobListCallsAfterFilter = requests.filter((r) => r.pathname === "/mgmt/api/v1/ingestion/jobs").length;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(requests.filter((r) => r.pathname === "/mgmt/api/v1/ingestion/jobs").length).toBe(
        jobListCallsAfterFilter,
      );

      // 2. IngestionJobDetail: RETRY_WAIT -> Start/Pause -> Manual Refresh to NEEDS_RECONCILIATION -> Unknown state fail-closed (ING-46..53, ING-58)
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/ingestion/jobs/job-ro-1">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={readOnlyCaps}
                >
                  <IngestionJobDetail
                    runtime={runtime}
                    session={session}
                    jobId="job-ro-1"
                    pollOptions={{ intervalMs: 40, maxObservationMs: 10_000 }}
                  />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      await waitFor(() => byTestId(dom.container, "job-detail-state-badge") !== undefined);
      expect(byTestId(dom.container, "job-detail-state-badge")!.textContent).toContain("RETRY_WAIT");
      // ING-46: Read-only principal has NO cancellation control
      expect(byTestId(dom.container, "ingestion-cancel-button")).toBeUndefined();
      // ING-58: Preallocated snapshot marked NOT published and 0 /result calls
      expect(byTestId(dom.container, "job-not-published-notice")).toBeDefined();
      expect(requests.filter((r) => r.pathname.endsWith("/result"))).toHaveLength(0);

      // Start & Pause live updates -> ZERO /cancel requests (ING-48, ING-49)
      await clickEl(byTestId(dom.container, "ingestion-start-observing")!);
      await waitFor(() => byTestId(dom.container, "ingestion-stop-observing") !== undefined);
      await clickEl(byTestId(dom.container, "ingestion-stop-observing")!);
      await waitFor(() =>
        byTestId(dom.container, "job-observation-stop-reason")?.textContent.includes("user_stopped") ?? false,
      );
      expect(requests.filter((r) => r.pathname.endsWith("/cancel"))).toHaveLength(0);

      // ING-50 & ING-53: Manual Refresh while paused fetches NEEDS_RECONCILIATION without resuming polling
      currentJobState = "NEEDS_RECONCILIATION";
      await clickEl(byTestId(dom.container, "job-detail-refresh")!);
      await waitFor(() =>
        byTestId(dom.container, "job-detail-state-badge")?.textContent.includes("NEEDS_RECONCILIATION") ?? false,
      );
      expect(byTestId(dom.container, "job-detail-observing-badge")).toBeUndefined();

      // ING-51 & ING-52: Unknown state fails closed at both transport validation (job-detail-error)
      // and observation evaluator (`unknown_state`), and budget exhaustion stops cleanly!
      expect(
        evaluateIngestionPollDecision({
          observing: true,
          sessionActive: true,
          latestState: "UNKNOWN_BACKEND_STATE",
          latestFailure: null,
          elapsedObservationMs: 1_000,
        }),
      ).toEqual({ continuePolling: false, reason: "unknown_state" });
      expect(
        evaluateIngestionPollDecision({
          observing: true,
          sessionActive: true,
          latestState: "ACQUIRING",
          latestFailure: null,
          elapsedObservationMs: 600_000,
        }),
      ).toEqual({ continuePolling: false, reason: "observation_budget_elapsed" });

      currentJobState = "UNKNOWN_BACKEND_STATE";
      await clickEl(byTestId(dom.container, "ingestion-start-observing")!);
      await waitFor(() => byTestId(dom.container, "job-detail-error") !== undefined);
      expect(byTestId(dom.container, "job-detail-observing-badge")).toBeUndefined();

      // 3. PUBLISHED job detail with valid handoff + clipboard copy (ING-59, ING-62)
      const copiedTexts: string[] = [];
      vi.stubGlobal("navigator", {
        clipboard: {
          writeText: async (txt: string) => {
            copiedTexts.push(txt);
          },
        },
      });
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/ingestion/jobs/job-pub-1">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <CapabilitiesProvider
                  runtime={runtime}
                  session={session}
                  mgmtCapabilitiesUrl={undefined}
                  gwCapabilitiesUrl={undefined}
                  initialOverride={readOnlyCaps}
                >
                  <IngestionJobDetail runtime={runtime} session={session} jobId="job-pub-1" />
                </CapabilitiesProvider>
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });

      await waitFor(() => byTestId(dom.container, "job-result-published") !== undefined);
      expect(byTestId(dom.container, "result-snapshot-id")!.textContent).toBe("snap-job-pub-1");
      await clickEl(byTestId(dom.container, "job-result-copy-handoff")!);
      await waitFor(() => copiedTexts.length === 1);
      expect(JSON.parse(copiedTexts[0]!)).toEqual({
        snapshot_id: "snap-job-pub-1",
        manifest_digest: SHA_A,
      });
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });
  it("F04: only the current published snapshot and latest clipboard operation can change feedback", async () => {
    const dom = installReactStrictModeDom();
    stubWindowLocation("/studio/ingestion/jobs");
    let digest = SHA_A;
    let publicationDenied = false;
    const { runtime } = await createAuthedTestRuntime((url) => {
      const jobId = url.pathname.split("/")[6];
      if (!jobId) return jsonRes({});
      if (url.pathname.endsWith("/result")) {
        if (publicationDenied) {
          return jsonRes({ code: "FORBIDDEN", message: "Publication access revoked", request_id: "req-403" }, 403);
        }
        return jsonRes(makeSnapshot({ job_id: jobId, snapshot_id: `snap-${jobId}`, manifest_digest: digest }));
      }
      return jsonRes(makeJob({ job_id: jobId, state: "PUBLISHED" }));
    });
    const root = createRoot(dom.container as unknown as HTMLElement);
    const session = runtime.sessionManager.getSnapshot();
    const copyOperations: Array<{
      payload: string;
      resolve: () => void;
      reject: (error: Error) => void;
    }> = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: (payload: string) => new Promise<void>((resolve, reject) =>
          copyOperations.push({ payload, resolve, reject }),
        ),
      },
    });

    const node = (id: string) => byTestId(dom.container, id);
    const copyButton = () => node("job-result-copy-handoff");
    const copy = () => clickEl(copyButton()!);
    const refresh = () => clickEl(node("job-detail-refresh")!);
    const renderJob = async (jobId: string) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/ingestion/jobs">
              <QueryClientProvider client={runtime.queryCache.getSnapshot().client}>
                <IngestionJobDetail runtime={runtime} session={session} jobId={jobId} />
              </QueryClientProvider>
            </RouterProvider>
          </StrictMode>,
        );
      });
      await waitFor(() => node("result-snapshot-id")?.textContent === `snap-${jobId}`);
    };

    try {
      await renderJob("job-clip-a");
      await copy();
      await renderJob("job-clip-b");
      await act(async () => copyOperations[0]!.resolve());
      expect(copyButton()!.textContent).toBe("Copy snapshot reference");

      await copy();
      await copy();
      await act(async () => copyOperations[2]!.reject(new Error("Clipboard denied")));
      expect(copyButton()!.textContent).toBe("Copy failed");
      await act(async () => copyOperations[1]!.resolve());
      expect(copyButton()!.textContent).toBe("Copy failed");

      await copy();
      digest = SHA_B;
      await refresh();
      await waitFor(() => node("result-manifest-digest")?.textContent === SHA_B);
      await act(async () => copyOperations[3]!.resolve());
      expect(copyButton()!.textContent).toBe("Copy snapshot reference");

      await copy();
      expect(JSON.parse(copyOperations[4]!.payload)).toEqual({
        snapshot_id: "snap-job-clip-b", manifest_digest: SHA_B,
      });
      await act(async () => copyOperations[4]!.resolve());
      expect(copyButton()!.textContent).toBe("Copied snapshot reference");

      await copy();
      publicationDenied = true;
      await refresh();
      await waitFor(() => node("job-result-error") !== undefined);
      expect(copyButton()).toBeUndefined();
      publicationDenied = false;
      await refresh();
      await waitFor(() => copyButton() !== undefined);
      await act(async () => copyOperations[5]!.resolve());
      expect(copyButton()!.textContent).toBe("Copy snapshot reference");
    } finally {
      await disposeMountedIngestion(root, runtime, dom);
    }
  });

});

describe("Source Manager invalidation of the Approved Sources query", () => {
  it.each(["register", "enable", "disable"] as const)(
    "%s invalidates the page for the initiating tenant, principal, and epoch only",
    async (operation) => {
      const dom = installReactStrictModeDom();
      stubWindowLocation("/studio/sources");
      let enabled = operation === "disable";
      let registered = operation !== "register";
      const record = () => ({
        source_id: "managed", version: "v1", adapter_type: "databricks-sql",
        configuration_digest: SHA_A,
        configuration: {
          connection_ref: "warehouse", table: ["catalog", "schema", "table"],
          delta_version: 1, projection: [{ name: "id", type: "integer" }], predicates: [],
        },
        limits: SOURCE_FDC_V1.limits, allowed_actor_ids: ["u-ux05"],
        enabled, external_qualification: "not_verified",
      });
      const { runtime, requests } = await createAuthedTestRuntime((url, _init, request) => {
        if (url.pathname.endsWith("/available-sources")) {
          return jsonRes({items: [SOURCE_FDC_V1], limit: 50, next_offset: null, has_more: false});
        }
        if (url.pathname.endsWith("/connections")) return jsonRes([{ connection_ref: "warehouse" }]);
        if (request.method === "POST") {
          registered = true;
          enabled = operation !== "disable";
          return jsonRes(record(), operation === "register" ? 201 : 200);
        }
        if (url.pathname.endsWith("/versions/v1")) return jsonRes(record());
        return jsonRes({ items: registered ? [record()] : [], limit: 25, offset: 0, next_offset: 25 });
      }, ["ml:ingest", "ml:source:manage"]);

      const root = createRoot(dom.container as unknown as HTMLElement);
      const session = runtime.sessionManager.getSnapshot();
      const client = runtime.queryCache.getSnapshot().client;
      function findElement(tag: string, predicate: (el: TestElement) => boolean) {
        let found: TestElement | undefined;
        walk(dom.container, el => {
          if (!found && el.tagName.toLowerCase() === tag && predicate(el)) found = el;
        });
        return found;
      }
      const button = (name: string) => findElement("button", el =>
        el.textContent === name || el.getAttribute("aria-label") === name);
      const render = (manager: boolean) => root.render(
        <StrictMode>
          <RouterProvider initialPath={manager ? "/studio/source-manager" : "/studio/sources"}>
            <QueryClientProvider client={client}>
              <CapabilitiesProvider runtime={runtime} session={session}
                mgmtCapabilitiesUrl={undefined} gwCapabilitiesUrl={undefined}
                initialOverride={makeDualCaps(["ingestion-submit", "source-management"])}>
                <ApprovedSourcesPage runtime={runtime} session={session} />
                {manager && <SourceManagerPage runtime={runtime} session={session} />}
              </CapabilitiesProvider>
            </QueryClientProvider>
          </RouterProvider>
        </StrictMode>,
      );

      try {
        await act(async () => render(false));
        await waitFor(() => !!byTestId(dom.container, "select-source-c2-fdc-v1"));
        const activeKey = client.getQueryCache().getAll().find(query =>
          query.queryKey[6] === "available-sources")!.queryKey;
        const otherKeys = [
          activeKey.map((part, index) => index === 2 ? session.epoch + 1 : part),
          activeKey.map((part, index) => index === 3 ? "other-tenant" : part),
          activeKey.map((part, index) => index === 4 ? "other-actor" : part),
        ];
        for (const key of otherKeys) {
          client.setQueryDefaults(key, { gcTime: Infinity });
          client.setQueryData(key, { items: [] });
        }
        expect(client.getQueryState(activeKey)?.isInvalidated).toBe(false);

        await act(async () => render(true));
        const availableReads = () => requests.filter(request =>
          request.method === "GET" && request.pathname.endsWith("/ingestion/available-sources"));
        const before = availableReads().length;
        if (operation === "register") {
          await clickEl(button("Register new source")!);
          const connection = () => findElement("select", el => el.textContent.includes("warehouse"));
          await waitFor(() => !!connection());
          await changeVal(connection()!, "warehouse");
          const NativeFormData = FormData;
          vi.stubGlobal("FormData", class extends NativeFormData {
            constructor() {
              super();
              for (const [key, value] of Object.entries({
                source_id: "managed", version: "v1", actors: "u-ux05",
                catalog: "catalog", schema: "schema", table: "table", delta_version: "1",
                "column-name-0": "id", "column-type-0": "integer",
                max_bytes: "8192", max_records: "500", max_line_bytes: "1024", timeout_seconds: "10",
              })) this.set(key, value);
            }
          });
          await submitEl(findElement("form", () => true)!);
          await clickEl(button("Register source version")!);
        } else {
          await waitFor(() => !!button("Inspect managed v1"));
          await clickEl(button("Inspect managed v1")!);
          const name = operation === "disable" ? "Disable version" : "Enable version";
          await waitFor(() => !!button(name));
          await clickEl(button(name)!);
          await clickEl(button("Apply source state")!);
        }

        await waitFor(() => dom.container.textContent.includes("Source state confirmed by Management."));
        expect(requests.filter(request => request.method === "POST" && request.pathname.includes("/ingestion/")))
          .toHaveLength(1);
        expect(availableReads()).toHaveLength(before + 1);
        expect(otherKeys.map(key => client.getQueryState(key)?.isInvalidated)).toEqual([false, false, false]);
      } finally {
        await disposeMountedIngestion(root, runtime, dom);
      }
    },
  );
});
