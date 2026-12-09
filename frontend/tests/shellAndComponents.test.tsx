import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { chromium } from "@playwright/test";
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import { TransportError } from "../src/api/transport/httpClient";
import { App } from "../src/app/App";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { AppLink, RouterProvider } from "../src/app/router";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  buildUpdatedJobSelectionUrl,
  parseUnverifiedOverviewContext,
} from "../src/features/overview/LifecycleOverviewPage";
import { createGatewayCursorState, interpretGatewayCursorPage } from "../src/shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import {
  Button,
  ConfirmDialog,
  DiagnosticReference,
  EmptyState,
  ErrorState,
  FieldPrimitive,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  PlannedFeatureNotice,
  ResourceDetailLayout,
  ResourceTable,
  RoleHandoffCard,
  StatusIndicator,
  UnavailableState,
} from "../src/shared/ui";
import {
  attachConfirmDialogFocusTrap,
  computeDialogTabTarget,
  type DialogDocumentLike,
  type FocusableElementLike,
  type KeyDownEventLike,
} from "../src/shared/ui/ConfirmDialog";
import {
  installReactStrictModeDom,
  TestElement,
  TestEvent,
  type TestNode,
} from "./helpers/reactStrictModeDom";

const ORIGIN = "http://127.0.0.1:8080";

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-ssr-1" },
  });
}

async function createAuthenticatedRuntime(permissions: readonly string[]) {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/identity/login")) {
      return jsonRes({ access_token: "tok-shell-test", token_type: "bearer", expires_in: 900 });
    }
    if (url.endsWith("/identity/me")) {
      return jsonRes({
        user_id: "u-shell-1",
        tenant_id: "tenant-alpha",
        username: "synthetic_user",
        permissions,
      });
    }
    return jsonRes({});
  };

  const runtime = createFrontendRuntime({ origin: ORIGIN, fetchImpl: mockFetch });
  runtime.sessionManager.applyIdentityDiscovery(
    {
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
      sign_in: "Use POST /mgmt/api/v1/identity/login",
    },
    null,
  );
  await runtime.sessionManager.login(
    {
      tenant_id: "tenant-alpha",
      username: "synthetic_user",
      password: "synthetic-password-123",
    },
    { requireDiscoveredIdentity: true },
  );
  return runtime;
}

describe("FE04-T02 / T04 / T07: Application Shell SSR rendering, capability route guards, and accessible UI primitives", () => {
  it("renders unauthenticated sign-in shell with pending returnTo and zero protected shell markup", () => {
    const runtime = createFrontendRuntime({ origin: ORIGIN });
    const html = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal/endpoints/synthetic-mlp" />,
    );
    expect(html).toContain('data-testid="unauthenticated-shell"');
    expect(html).toContain('data-testid="login-form"');
    expect(html).toContain("/portal/endpoints/synthetic-mlp");
    expect(html).not.toContain('data-testid="app-shell"');
    expect(html).not.toContain('data-testid="portal-endpoint-detail-page"');
    runtime.dispose();
  });

  it("renders authenticated Application Shell for prediction-only user accessing /portal with empty Management capabilities", async () => {
    const runtime = await createAuthenticatedRuntime(["ml.predict"]);
    const caps: DualCapabilityState = {
      management: { status: "empty", items: [], requestId: "r-m" },
      prediction: {
        status: "available",
        items: [
          {
            id: "prediction-discovery",
            method: "GET",
            url: "/gateway/api/v1/prediction/endpoints",
            description: "Discover endpoints",
            known: true,
            exposedInProxy: true,
          },
          {
            id: "prediction",
            method: "POST",
            url: "/gateway/api/v1/prediction/predict",
            description: "Predict",
            known: true,
            exposedInProxy: true,
          },
        ],
        requestId: "r-g",
      },
    };

    const html = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={caps} />,
    );
    expect(html).toContain('data-testid="app-shell"');
    expect(html).toContain("Skip to main content");
    expect(html).toContain('data-testid="workspace-switcher"');
    expect(html).toContain('data-testid="app-sidebar"');
    expect(html).toContain('data-testid="app-breadcrumb"');
    expect(html).toContain('data-testid="portal-catalog-page"');
    expect(html).toContain("tenant-alpha");
    expect(html).toContain("synthetic_user");
    expect(html).not.toContain("tok-shell-test");
    runtime.dispose();
  });

  it("blocks direct access to restricted /portal for Management-only user, and distinguishes unavailable/invalid/planned/not-found routes", async () => {
    const runtime = await createAuthenticatedRuntime(["ml.train", "ml.dataset.read"]);

    // Forbidden on /portal when prediction capabilities are empty
    const forbiddenHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/portal"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(forbiddenHtml).toContain('data-testid="forbidden-state"');
    expect(forbiddenHtml).toContain('role="alert"');
    expect(forbiddenHtml).not.toContain('data-testid="portal-catalog-page"');

    // Unavailable when Prediction Gateway returns 503
    const unavailableHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/portal"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: {
            status: "unavailable",
            failure: {
              service: "prediction",
              status: 503,
              code: "UNAVAILABLE",
              message: "Gateway unavailable",
              requestId: "req-503",
              retryable: true,
              retryAfterSeconds: null,
              outcome: "unavailable",
              isCursorError: false,
              causeKind: "http_error",
            },
          },
        }}
      />,
    );
    expect(unavailableHtml).toContain('data-testid="unavailable-state"');
    expect(unavailableHtml).toContain("req-503");

    // Planned M3 route renders honest not-yet-implemented notice (never fake UI)
    const plannedHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/operations/audit"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(plannedHtml).toContain('data-testid="planned-feature-state"');
    expect(plannedHtml).toContain("FE-PR12");

    // Unknown route renders meaningful 404 not-found state
    const notFoundHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/no-such-route"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(notFoundHtml).toContain('data-testid="not-found-state"');
    expect(notFoundHtml).toContain("/no-such-route");

    // Operations route renders status & build-input contract metadata
    const opsHtml = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/operations"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(opsHtml).toContain('data-testid="platform-operations-page"');
    expect(opsHtml).toContain('data-testid="contract-build-metadata"');

    runtime.dispose();
  });

  it("renders accessible shared UI primitives with non-color status labels, table scopes, dialog ARIA, and sanitized diagnostics", () => {
    const html = renderToStaticMarkup(
      <div>
        <StatusIndicator label="readiness: unknown" tone="neutral" testId="ind-1" />
        <ResourceTable
          caption="Synthetic Resources"
          rows={[{ id: "res-1", state: "ACTIVE" }]}
          getRowKey={(r) => r.id}
          columns={[
            { key: "id", header: "ID", render: (r) => r.id },
            { key: "state", header: "State", render: (r) => r.state },
          ]}
        />
        <ResourceDetailLayout
          title="Resource Detail"
          metadata={[{ label: "Resource ID", value: "res-1" }]}
        />
        <FieldPrimitive id="f1" label="Endpoint" required error="Invalid ID">
          <input id="f1" />
        </FieldPrimitive>
        <DiagnosticReference requestId="req-abc-123" status={503} code="UNAVAILABLE" service="prediction" />
        <ConfirmDialog
          open
          title="Confirm Action"
          description="Explicit user action required."
          onConfirm={() => undefined}
          onCancel={() => undefined}
        />
      </div>,
    );

    expect(html).toContain("readiness: unknown");
    expect(html).toContain('scope="col"');
    expect(html).toContain("Synthetic Resources");
    expect(html).toContain('for="f1"');
    expect(html).toContain("Invalid ID");
    expect(html).toContain("request_id=req-abc-123");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('tabindex="-1"');
  });

  it("Finding 03: gates Overview datasets by capability, preserves owner-based job access, and suppresses stale cached data on 403 or capability loss", async () => {
    const runtime = await createAuthenticatedRuntime(["ml.train", "ml.dataset.read", "ml.predict"]);
    const snapshot = runtime.sessionManager.getSnapshot();
    const principal = snapshot.principal!;
    const queryClient = runtime.queryCache.getSnapshot().client;

    const datasetReadCaps: DualCapabilityState = {
      management: {
        status: "available",
        items: [
          {
            id: "dataset-read",
            method: "GET",
            url: "/mgmt/api/v1/datasets",
            description: "Read datasets",
            known: true,
            exposedInProxy: true,
          },
        ],
        requestId: "r-m",
      },
      prediction: {
        status: "available",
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
        requestId: "r-g",
      },
    };

    // 1. Seed successful cached protected data for datasets, jobs, and portal endpoints
    const datasetsKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      snapshot.epoch,
      principal,
      "management",
      "overview-datasets",
      [10],
    );
    const jobsKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      snapshot.epoch,
      principal,
      "management",
      "overview-training-jobs",
      [10],
    );
    const portalKey = buildProtectedQueryKeyFromPrincipal(
      CONTRACT_BUILD_METADATA.deployment_profile,
      snapshot.epoch,
      principal,
      "prediction",
      "portal-endpoints",
      [25, "page-1"],
    );

    queryClient.setQueryData(datasetsKey, {
      status: 200,
      requestId: "req-ds-ok",
      data: {
        items: [{ dataset_id: "dataset-secret-alpha", version_count: 2 }],
        limit: 10,
        offset: 0,
        next_offset: null,
      },
    });
    queryClient.setQueryData(jobsKey, {
      status: 200,
      requestId: "req-job-ok",
      data: {
        items: [
          {
            job_id: "job-owner-visible-1",
            state: "RUNNING",
            phase: "training",
            revision: 2,
            attempt_id: "att-1",
            spec_digest: "sha256:abc",
            created_at: 1700000000,
            deadline: 1700003600,
            model_binding_id: null,
            error_code: null,
          },
        ],
        limit: 10,
        offset: 0,
        next_offset: null,
      },
    });
    const cursorScope = createGatewayCursorState({
      sessionEpoch: snapshot.epoch,
      tenantId: principal.tenant_id,
      actorId: principal.user_id,
      limit: 25,
    });
    queryClient.setQueryData(portalKey, {
      interpreted: interpretGatewayCursorPage(
        {
          items: [
            {
              endpoint_id: "secret-endpoint-alpha",
              registered_model: "mlp-model",
              model_version: "v1",
              generation: 1,
              route_revision: 1,
              route_state: "active",
              contract_status: "complete",
              readiness: "unknown",
              detail_url: "/gateway/api/v1/prediction/endpoints/secret-endpoint-alpha",
              predict_url: "/gateway/api/v1/prediction/predict",
            },
          ],
          next_cursor: null,
          observed_at: 1700000000,
        },
        cursorScope,
      ),
      requestId: "req-ep-ok",
    });

    // Baseline: cached data renders while authorized
    const okOverviewHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/studio" capabilitiesOverride={datasetReadCaps} />,
    );
    expect(okOverviewHtml).toContain("dataset-secret-alpha");
    expect(okOverviewHtml).toContain("job-owner-visible-1");

    // 2. Prediction-only / capability loss: Management capabilities become empty
    // Datasets MUST show restricted notice (no stale dataset-secret-alpha), while owner-based jobs stay visible!
    const predOnlyCaps: DualCapabilityState = {
      management: { status: "empty", items: [], requestId: "r-m-empty" },
      prediction: datasetReadCaps.prediction,
    };
    const lostCapOverviewHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/studio" capabilitiesOverride={predOnlyCaps} />,
    );
    expect(lostCapOverviewHtml).toContain('data-testid="datasets-restricted"');
    expect(lostCapOverviewHtml).not.toContain("dataset-secret-alpha");
    expect(lostCapOverviewHtml).toContain("job-owner-visible-1");
    expect(lostCapOverviewHtml).toContain("Open Model Service Portal");

    // 3. Authorization failure (403) AFTER a successful read MUST NOT render stale cached data or empty state
    const make403 = (service: "management" | "prediction") =>
      new TransportError({
        kind: "http_error",
        status: 403,
        errorCode: "FORBIDDEN",
        message: "Access denied after permission revocation",
        requestId: `req-403-${service}`,
        contentType: "application/json",
      });

    await queryClient
      .fetchQuery({
        queryKey: datasetsKey,
        queryFn: async () => {
          throw make403("management");
        },
      })
      .catch(() => undefined);
    await queryClient
      .fetchQuery({
        queryKey: jobsKey,
        queryFn: async () => {
          throw make403("management");
        },
      })
      .catch(() => undefined);
    await queryClient
      .fetchQuery({
        queryKey: portalKey,
        queryFn: async () => {
          throw make403("prediction");
        },
      })
      .catch(() => undefined);

    const revokedOverviewHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/studio" capabilitiesOverride={datasetReadCaps} />,
    );
    expect(revokedOverviewHtml).toContain('data-testid="datasets-error"');
    expect(revokedOverviewHtml).toContain("Datasets Restricted");
    expect(revokedOverviewHtml).toContain('data-testid="jobs-error"');
    expect(revokedOverviewHtml).toContain("Training Jobs Restricted");
    expect(revokedOverviewHtml).not.toContain("dataset-secret-alpha");
    expect(revokedOverviewHtml).not.toContain("job-owner-visible-1");
    expect(revokedOverviewHtml).not.toContain("No dataset families visible");
    expect(revokedOverviewHtml).not.toContain("No training jobs visible");

    const revokedPortalHtml = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/portal" capabilitiesOverride={datasetReadCaps} />,
    );
    expect(revokedPortalHtml).toContain('data-testid="portal-endpoints-error"');
    expect(revokedPortalHtml).toContain("Endpoint Discovery Restricted");
    expect(revokedPortalHtml).not.toContain("secret-endpoint-alpha");
    expect(revokedPortalHtml).not.toContain('data-testid="portal-endpoints-table"');
    expect(revokedPortalHtml).not.toContain("No active prediction endpoints");

    runtime.dispose();
  });

  it("Finding 04: validates Overview URL context params strictly and labels URL refs as unverified navigation intent", async () => {
    const parsed = parseUnverifiedOverviewContext(
      "?dataset=dataset-demo&job=job-123&binding=../evil&endpoint=UPPER_BAD",
    );
    expect(parsed).toEqual({
      dataset: "dataset-demo",
      job: "job-123",
      binding: null,
      endpoint: null,
      rejectedKeys: ["binding", "endpoint"],
    });

    expect(buildUpdatedJobSelectionUrl("/studio", "?dataset=ds-1", "job-9")).toBe(
      "/studio?dataset=ds-1&job=job-9",
    );
    expect(buildUpdatedJobSelectionUrl("/studio", "?dataset=ds-1&job=job-9", null)).toBe(
      "/studio?dataset=ds-1",
    );
    expect(buildUpdatedJobSelectionUrl("/studio", "?job=job-9", null)).toBe("/studio");

    const runtime = await createAuthenticatedRuntime(["ml.train"]);
    const html = renderToStaticMarkup(
      <App
        runtime={runtime}
        initialPath="/studio?dataset=dataset-demo&endpoint=BAD_ID"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(html).toContain("Unverified URL Reference");
    expect(html).not.toContain("Context Anchored");
    expect(html).toContain('data-testid="invalid-context-params-notice"');
    expect(html).toContain("endpoint");
    expect(html).not.toContain("BAD_ID");
    runtime.dispose();
  });

  it("Finding 05: preserves supplied pagination footer controls when ResourceTable has zero rows", () => {
    const html = renderToStaticMarkup(
      <ResourceTable
        caption="Assigned prediction endpoints"
        testId="empty-paginated-table"
        rows={[]}
        getRowKey={(r: { id: string }) => r.id}
        emptyTitle="No endpoints on this page"
        columns={[{ key: "id", header: "ID", render: (r) => r.id }]}
        footer={
          <div>
            <button type="button">First Page</button>
            <button type="button">Next Page</button>
          </div>
        }
      />,
    );
    expect(html).toContain('data-testid="empty-paginated-table"');
    expect(html).toContain("No endpoints on this page");
    expect(html).toContain('data-testid="empty-paginated-table-footer"');
    expect(html).toContain("First Page");
    expect(html).toContain("Next Page");
  });

  it("Finding 06: renders inaccessible workspaces in AppShell switcher as aria-disabled indicators instead of active links", async () => {
    const runtime = await createAuthenticatedRuntime(["ml.train"]);
    const mgmtOnlyCaps: DualCapabilityState = {
      management: {
        status: "available",
        items: [
          {
            id: "dataset-read",
            method: "GET",
            url: "/mgmt/api/v1/datasets",
            description: "Datasets",
            known: true,
            exposedInProxy: true,
          },
        ],
        requestId: "r-m",
      },
      prediction: { status: "empty", items: [], requestId: "r-g" },
    };

    const html = renderToStaticMarkup(
      <App runtime={runtime} initialPath="/studio" capabilitiesOverride={mgmtOnlyCaps} />,
    );
    // Portal tab is non-accessible -> span with aria-disabled="true", not <a href="/portal">
    expect(html).toMatch(
      /<span[^>]*aria-disabled="true"[^>]*data-testid="workspace-tab-portal"[^>]*data-workspace-status="empty"/,
    );
    expect(html).not.toMatch(/<a[^>]*data-testid="workspace-tab-portal"/);
    // Studio and Operations remain active navigation links
    expect(html).toMatch(/<a[^>]*data-testid="workspace-tab-studio"/);
    expect(html).toMatch(/<a[^>]*data-testid="workspace-tab-operations"/);
    runtime.dispose();
  });

  it("Finding 07: contains Tab/Shift+Tab focus inside ConfirmDialog, guards busy state without focus resets, and restores focus on close", () => {
    const createEl = (name: string, disabled = false) => {
      const el: FocusableElementLike & { name: string; disabled: boolean; isConnected: boolean; focusCount: number } = {
        name,
        disabled,
        isConnected: true,
        focusCount: 0,
        focus() {
          el.focusCount += 1;
          doc.activeElement = el;
        },
      };
      return el;
    };

    const openerBtn = createEl("opener");
    const cancelBtn = createEl("cancel");
    const confirmBtn = createEl("confirm");
    const outsideEl = createEl("outside");
    let keydownListener: ((event: KeyDownEventLike) => void) | null = null;

    const doc: DialogDocumentLike & { activeElement: unknown } = {
      activeElement: openerBtn,
      addEventListener: (_type, listener) => {
        keydownListener = listener;
      },
      removeEventListener: (_type, listener) => {
        if (keydownListener === listener) {
          keydownListener = null;
        }
      },
    };

    const dialogEl = Object.assign(createEl("dialog"), {
      querySelectorAll: () => [cancelBtn, confirmBtn],
    });

    let busy = false;
    const cancelV1 = vi.fn();
    const cancelV2 = vi.fn();
    let currentOnCancel = cancelV1;

    const detach = attachConfirmDialogFocusTrap({
      doc,
      dialogEl,
      initialFocusEl: cancelBtn,
      isBusy: () => busy,
      getOnCancel: () => currentOnCancel,
    });

    // Initial focus moves to Cancel button
    expect(doc.activeElement).toBe(cancelBtn);
    expect(cancelBtn.focusCount).toBe(1);

    // Shift+Tab from first button wraps to Confirm button
    const shiftTabEvt = { key: "Tab", shiftKey: true, preventDefault: vi.fn() };
    keydownListener!(shiftTabEvt);
    expect(shiftTabEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(confirmBtn);

    // Tab from last button wraps back to Cancel button
    const tabWrapEvt = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    keydownListener!(tabWrapEvt);
    expect(tabWrapEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(cancelBtn);

    // Stray focus outside dialog is pulled inside on Tab
    doc.activeElement = outsideEl;
    const strayTabEvt = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    keydownListener!(strayTabEvt);
    expect(strayTabEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(cancelBtn);

    // Updating busy & onCancel identity does NOT reset focus or restore opener mid-open
    doc.activeElement = confirmBtn;
    busy = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    currentOnCancel = cancelV2;
    expect(openerBtn.focusCount).toBe(0);

    // While busy: Escape cannot dismiss, and Tab keeps focus on dialog container
    const busyEscEvt = { key: "Escape", shiftKey: false, preventDefault: vi.fn() };
    keydownListener!(busyEscEvt);
    expect(busyEscEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(cancelV1).not.toHaveBeenCalled();
    expect(cancelV2).not.toHaveBeenCalled();

    const busyTabEvt = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    keydownListener!(busyTabEvt);
    expect(busyTabEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(dialogEl);

    // Once not busy, Escape calls the LATEST onCancel callback (cancelV2, not stale cancelV1)
    busy = false;
    cancelBtn.disabled = false;
    confirmBtn.disabled = false;
    const escEvt = { key: "Escape", shiftKey: false, preventDefault: vi.fn() };
    keydownListener!(escEvt);
    expect(cancelV1).not.toHaveBeenCalled();
    expect(cancelV2).toHaveBeenCalledTimes(1);

    // Pure helper edge cases
    expect(computeDialogTabTarget([cancelBtn, confirmBtn], cancelBtn, false)).toBeNull();
    expect(computeDialogTabTarget([], cancelBtn, false)).toBeNull();

    // Closing dialog detaches listener and restores focus to original opener
    detach();
    expect(keydownListener).toBeNull();
    expect(doc.activeElement).toBe(openerBtn);
    expect(openerBtn.focusCount).toBe(1);
  });
});

describe("UX-PR01: Design System 2.0 tokens and shared presentation regressions (DS-01..DS-14)", () => {
  it("DS-01 / DS-02 / DS-03: preserves Button variants, sizes, disabled state, default button type, and link-styled button semantics", () => {
    const html = renderToStaticMarkup(
      <RouterProvider initialPath="/studio">
        <div>
          <Button variant="primary">Primary Action</Button>
          <Button variant="secondary">Secondary Action</Button>
          <Button variant="danger" size="sm">
            Delete
          </Button>
          <Button variant="ghost" disabled>
            Disabled Ghost
          </Button>
          <AppLink to="/portal" className="ml-btn ml-btn-primary">
            Open Portal Link
          </AppLink>
        </div>
      </RouterProvider>,
    );

    expect(html).toContain('type="button" class="ml-btn ml-btn-primary"');
    expect(html).toContain('type="button" class="ml-btn"');
    expect(html).toContain('type="button" class="ml-btn ml-btn-danger ml-btn-sm"');
    expect(html).toContain('type="button" class="ml-btn ml-btn-ghost" disabled=""');
    expect(html).toContain('href="/portal"');
    expect(html).toContain('class="ml-btn ml-btn-primary"');
  });

  it("DS-04 / DS-07 / DS-08 / DS-12: renders accessible form fields, distinct shared state views with decorative icons, status tones, and long identifiers", () => {
    const longDigest = "a".repeat(64);
    const html = renderToStaticMarkup(
      <RouterProvider initialPath="/studio">
        <div>
          <PageHeader
            workspaceLabel="Management Studio"
            title="Synthetic Resources"
            subtitle="Authoritative governance table"
            actions={<Button variant="primary">Primary</Button>}
          />
          <FieldPrimitive id="field-invalid" label="Dataset ID" required hint="Immutable key" error="Required field">
            <input id="field-invalid" className="ml-input" aria-invalid="true" disabled />
          </FieldPrimitive>
          <StatusIndicator label="SUCCEEDED" tone="ok" />
          <StatusIndicator label="RUNNING" tone="info" />
          <StatusIndicator label="RETRY_WAIT" tone="warn" />
          <StatusIndicator label="FAILED" tone="danger" />
          <StatusIndicator label="readiness: unknown" tone="neutral" />
          <LoadingState message="Loading synthetic jobs..." />
          <EmptyState title="No approved sources" description="No sources are assigned to this principal." />
          <ErrorState message="Backend request failed." />
          <ForbiddenState message="Missing capability." />
          <UnavailableState message="Optional module disabled." />
          <NotFoundState pathname="/missing-path" />
          <PlannedFeatureNotice
            label="Audit Log"
            pathPattern="/operations/audit"
            targetWorkPackage="FE-PR12"
            summary="Reserved route."
          />
          <ResourceDetailLayout
            title="Immutable Resource"
            metadata={[{ label: "Manifest Digest", value: <code>{longDigest}</code> }]}
          />
        </div>
      </RouterProvider>,
    );

    expect(html).toContain('class="ml-page-title"');
    expect(html).toContain('class="ml-field ml-field-invalid"');
    expect(html).toContain('class="ml-field-required"');
    expect(html).toContain('role="alert" class="ml-field-error"');
    expect(html).toContain("SUCCEEDED");
    expect(html).toContain("RUNNING");
    expect(html).toContain("RETRY_WAIT");
    expect(html).toContain("FAILED");
    expect(html).toContain("readiness: unknown");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-testid="loading-state"');
    expect(html).toContain('data-testid="empty-state"');
    expect(html).not.toContain(">Retry<");
    expect(html).toContain('data-testid="error-state"');
    expect(html).toContain('data-testid="forbidden-state"');
    expect(html).toContain('data-testid="unavailable-state"');
    expect(html).toContain('data-testid="not-found-state"');
    expect(html).toContain('data-testid="planned-feature-state"');
    expect(html).toContain(longDigest);
  });

  it("DS-10 / DS-11: RoleHandoffCard preserves validated navigation, rejects unsafe destinations, and never exposes a fake browser action for CLI-only steps", () => {
    const validRef = {
      kind: "model_binding" as const,
      binding_id: "binding-synth-01",
      manifest_digest: "b".repeat(64),
    };
    const invalidRef = {
      kind: "model_binding" as const,
      binding_id: "binding-synth-01",
      manifest_digest: "not-a-sha256",
    };

    const html = renderToStaticMarkup(
      <RouterProvider initialPath="/studio/models/binding-synth-01">
        <div>
          <RoleHandoffCard
            title="Deployment Handoff"
            targetRoleLabel="Deployment Operator"
            nextStepDescription="Open deployment creation with verified approval."
            resources={[validRef]}
            destinationUrl="/studio/deployments/new?binding=binding-synth-01"
            testId="handoff-safe"
          />
          <RoleHandoffCard
            title="Unsafe Destination Handoff"
            targetRoleLabel="Operator"
            nextStepDescription="Unsafe URL must be stripped."
            resources={[invalidRef]}
            destinationUrl="https://evil.example/phish"
            testId="handoff-unsafe"
          />
          <RoleHandoffCard
            title="Technical Contract Publication"
            targetRoleLabel="Platform Operator"
            nextStepDescription="Publish prediction contract via CLI."
            resources={[validRef]}
            destinationUrl="/studio/deployments/new"
            operatorCliOnly
            testId="handoff-cli"
          />
        </div>
      </RouterProvider>,
    );

    expect(html).toContain('data-testid="handoff-safe-link"');
    expect(html).not.toContain('data-testid="handoff-unsafe-link"');
    expect(html).toContain('data-testid="handoff-unsafe-invalid-ref-notice"');
    expect(html).toContain('data-testid="handoff-cli-operator-cli-notice"');
    expect(html).not.toContain('data-testid="handoff-cli-link"');
  });

  it("DS-14: enforces bright light-theme tokens, separates Primary Action from Success, and defines visible focus rings", () => {
    const tokensCss = readFileSync(
      path.resolve(process.cwd(), "src/shared/styles/tokens.css"),
      "utf-8",
    );
    const shellCss = readFileSync(
      path.resolve(process.cwd(), "src/shared/styles/shell.css"),
      "utf-8",
    );

    expect(tokensCss).toContain("color-scheme: light;");
    expect(tokensCss).toContain("--ml-bg-canvas: #f8fafc;");
    expect(tokensCss).toContain("--ml-bg-surface: #ffffff;");
    expect(tokensCss).toContain("--ml-action-primary: #2563eb;");
    expect(tokensCss).toContain("--ml-status-ok-fg: #15803d;");
    expect(tokensCss).toContain("--ml-status-danger-fg: #b91c1c;");
    expect(tokensCss).toContain("--ml-status-neutral-fg: #475569;");
    expect(tokensCss).toContain("--ml-border-control: #7b8a9e;");
    expect(tokensCss).toContain(":focus-visible");
    expect(shellCss).toContain("background: var(--ml-action-primary);");
    expect(shellCss).not.toContain("var(--ml-accent-sage)");
    expect(shellCss).not.toContain("#faf9f6");
  });

  it("UX01-F01 / UX01-F02: verifies actual browser-computed typography scale, primary action fill, and light color-scheme in Chromium", async () => {
    const candidates = [
      process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"],
      (() => {
        try {
          return chromium.executablePath();
        } catch {
          return undefined;
        }
      })(),
      process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : undefined,
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ].filter((value): value is string => Boolean(value));

    const executablePath = candidates.find((candidate) => existsSync(candidate));
    if (!executablePath) {
      if (process.env["REQUIRE_BROWSER_COMPUTED_STYLE_CHECK"] === "1") {
        throw new Error("No Chromium executable available for UX01-F02 computed-style check.");
      }
      return;
    }

    const tokensCss = readFileSync(
      path.resolve(process.cwd(), "src/shared/styles/tokens.css"),
      "utf-8",
    );
    const shellCss = readFileSync(
      path.resolve(process.cwd(), "src/shared/styles/shell.css"),
      "utf-8",
    );
    const markup = renderToStaticMarkup(
      <RouterProvider initialPath="/studio">
        <main className="ml-main">
          <PageHeader
            workspaceLabel="Management Studio"
            title="Synthetic Resources"
            subtitle="Authoritative governance table"
            actions={<Button variant="primary">Primary Action</Button>}
          />
          <h2 className="ml-section-title">Section Heading</h2>
          <section className="ml-card">
            <h3 className="ml-card-title">Card Heading</h3>
            <FieldPrimitive id="computed-field" label="Dataset ID" hint="Technical caption metadata">
              <input id="computed-field" className="ml-input" defaultValue="synth-dataset-v1" />
            </FieldPrimitive>
            <ResourceTable
              caption="Synthetic Resources"
              rows={[{ id: "synth-01", state: "SUCCEEDED" }]}
              getRowKey={(r) => r.id}
              columns={[
                { key: "id", header: "ID", render: (r) => r.id },
                { key: "state", header: "State", render: (r) => <StatusIndicator label={r.state} tone="ok" /> },
              ]}
            />
          </section>
        </main>
      </RouterProvider>,
    );

    const browser = await chromium.launch({ headless: true, executablePath });
    try {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "dark",
      });
      const page = await context.newPage();
      await page.setContent(
        `<!doctype html><html lang="en"><head><meta charset="utf-8" /><style>${tokensCss}\n${shellCss}</style></head><body>${markup}</body></html>`,
      );

      const computed = await page.evaluate(() => {
        const fontSize = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) throw new Error(`Missing element for selector: ${selector}`);
          return getComputedStyle(el).fontSize;
        };
        const primaryBtn = document.querySelector(".ml-btn-primary");
        if (!primaryBtn) throw new Error("Missing .ml-btn-primary element");
        return {
          rootFontSize: fontSize("html"),
          bodyFontSize: fontSize("body"),
          pageTitleFontSize: fontSize(".ml-page-title"),
          sectionTitleFontSize: fontSize(".ml-section-title"),
          cardTitleFontSize: fontSize(".ml-card-title"),
          tableCellFontSize: fontSize(".ml-table td"),
          formLabelFontSize: fontSize(".ml-field-label"),
          captionFontSize: fontSize(".ml-field-hint"),
          primaryActionBg: getComputedStyle(primaryBtn).backgroundColor,
          colorScheme: getComputedStyle(document.documentElement).colorScheme,
        };
      });

      expect(computed).toEqual({
        rootFontSize: "16px",
        bodyFontSize: "14px",
        pageTitleFontSize: "28px",
        sectionTitleFontSize: "18px",
        cardTitleFontSize: "16px",
        tableCellFontSize: "13px",
        formLabelFontSize: "13px",
        captionFontSize: "12px",
        primaryActionBg: "rgb(37, 99, 235)",
        colorScheme: "light",
      });

      await page.setViewportSize({ width: 600, height: 900 });
      await page.setContent(`<!doctype html><html lang="en"><head><style>${tokensCss}\n${shellCss}</style></head>
        <body><div class="ml-shell"><div class="ml-body">
          <aside class="ml-sidebar ml-sidebar-collapsed"><div class="ml-sidebar-scroll">Navigation</div></aside>
          <main class="ml-main"><button>Review historical rollback</button></main>
        </div></div></body></html>`);
      const sidebar = page.locator(".ml-sidebar");
      expect(await sidebar.evaluate(element => element.getBoundingClientRect().width)).toBe(600);
      await page.setViewportSize({ width: 1440, height: 900 });
      const expandedViewport = await sidebar.evaluate(element => {
        // Inspect the first transition frame even if the browser advanced during the resize.
        const computed = getComputedStyle(element);
        void computed.width;
        for (const animation of element.getAnimations()) animation.currentTime = 0;
        return {
          sidebar: element.getBoundingClientRect().width,
          expectedSidebar: Number.parseFloat(computed.getPropertyValue("--ml-sidebar-collapsed-width")),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(expandedViewport.sidebar).toBe(expandedViewport.expectedSidebar);
      expect(expandedViewport.overflow).toBe(0);

      await context.close();
    } finally {
      await browser.close();
    }
  }, 20_000);

  it("UX01-F03: verifies clipboard success, rejection, missing API, invalid-ref guard, race/timer isolation, and live-region accessibility", async () => {
    vi.useFakeTimers();
    const dom = installReactStrictModeDom();
    vi.stubGlobal("location", new URL("/studio/models/binding-clip-01", ORIGIN));
    const findByTestId = (rootNode: TestNode, testId: string): TestElement | undefined => {
      if (rootNode instanceof TestElement && rootNode.getAttribute("data-testid") === testId) {
        return rootNode;
      }
      for (const child of rootNode.childNodes) {
        const match = findByTestId(child, testId);
        if (match) return match;
      }
      return undefined;
    };
    const clickEl = async (el: TestElement) => {
      await act(async () => {
        el.dispatchEvent(Object.assign(new TestEvent("click", { bubbles: true }), { button: 0 }));
        await Promise.resolve();
      });
    };

    const validRef = {
      kind: "model_binding" as const,
      binding_id: "binding-clip-01",
      manifest_digest: "c".repeat(64),
    };
    const invalidRef = {
      kind: "model_binding" as const,
      binding_id: "binding-clip-01",
      manifest_digest: "invalid-digest",
    };

    const root = createRoot(dom.container as unknown as HTMLElement);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <RouterProvider initialPath="/studio/models/binding-clip-01">
              <div>
                <RoleHandoffCard
                  title="Valid Handoff"
                  targetRoleLabel="Deployment Operator"
                  nextStepDescription="Proceed to deployment."
                  resources={[validRef]}
                  destinationUrl="/studio/deployments/new"
                  testId="clip-handoff"
                />
                <RoleHandoffCard
                  title="Invalid Handoff"
                  targetRoleLabel="Deployment Operator"
                  nextStepDescription="Invalid digest cannot be copied."
                  resources={[invalidRef]}
                  testId="clip-invalid-handoff"
                />
                <DiagnosticReference
                  requestId="req-clip-123"
                  status={503}
                  code="UNAVAILABLE"
                  service="management"
                />
              </div>
            </RouterProvider>
          </StrictMode>,
        );
      });

      const handoffBtn = findByTestId(dom.container, "clip-handoff-copy")!;
      const handoffStatus = findByTestId(dom.container, "clip-handoff-copy-status")!;
      const invalidBtn = findByTestId(dom.container, "clip-invalid-handoff-copy")!;
      const diagBtn = findByTestId(dom.container, "diagnostic-reference-copy")!;
      const diagStatus = findByTestId(dom.container, "diagnostic-reference-copy-status")!;

      // Accessible live regions exist on both components
      expect(handoffStatus.getAttribute("role")).toBe("status");
      expect(handoffStatus.getAttribute("aria-live")).toBe("polite");
      expect(diagStatus.getAttribute("role")).toBe("status");
      expect(diagStatus.getAttribute("aria-live")).toBe("polite");

      // 1. Missing Clipboard API displays failure feedback
      vi.stubGlobal("navigator", {});
      await clickEl(handoffBtn);
      expect(handoffBtn.textContent).toBe("Clipboard Unavailable");
      expect(handoffStatus.textContent).toContain("Failed to copy handoff reference");

      await clickEl(diagBtn);
      expect(diagBtn.textContent).toBe("Copy Failed");
      expect(diagStatus.textContent).toContain("Failed to copy diagnostic reference");

      // 2. Invalid immutable handoff references remain non-copyable
      const writeSpy = vi.fn<(_text: string) => Promise<void>>().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText: writeSpy } });
      expect(invalidBtn.disabled).toBe(true);
      await clickEl(invalidBtn);
      expect(writeSpy).not.toHaveBeenCalled();

      // 3. Successful clipboard write displays success feedback & resets cleanly
      await clickEl(handoffBtn);
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(handoffBtn.textContent).toBe("Copied Handoff Reference");
      expect(handoffStatus.textContent).toContain("copied to clipboard");

      await clickEl(diagBtn);
      expect(diagBtn.textContent).toBe("Copied");
      expect(diagStatus.textContent).toContain("copied to clipboard");

      // 4. Timer isolation: a newer copy attempt cancels the previous reset timer
      await act(async () => {
        vi.advanceTimersByTime(1_000);
      });
      writeSpy.mockRejectedValueOnce(new Error("permission denied"));
      await clickEl(handoffBtn);
      expect(handoffBtn.textContent).toBe("Clipboard Unavailable");
      // Advance past the first operation's 1500ms mark — must NOT clear the newer 2000ms failure
      await act(async () => {
        vi.advanceTimersByTime(700);
      });
      expect(handoffBtn.textContent).toBe("Clipboard Unavailable");
      await act(async () => {
        vi.advanceTimersByTime(1_400);
      });
      expect(handoffBtn.textContent).toBe("Copy Sanitized Reference");

      // 5. Promise race isolation: slow first write settling late cannot overwrite newer result
      let rejectSlowFirst!: (err: Error) => void;
      const slowFirst = new Promise<void>((_resolve, reject) => {
        rejectSlowFirst = reject;
      });
      let resolveFastSecond!: () => void;
      const fastSecond = new Promise<void>((resolve) => {
        resolveFastSecond = resolve;
      });

      writeSpy.mockReturnValueOnce(slowFirst).mockReturnValueOnce(fastSecond);
      await clickEl(diagBtn); // op #1 (slow)
      await clickEl(diagBtn); // op #2 (latest)

      await act(async () => {
        resolveFastSecond();
        await Promise.resolve();
      });
      expect(diagBtn.textContent).toBe("Copied");

      await act(async () => {
        rejectSlowFirst(new Error("late stale failure"));
        await Promise.resolve();
      });
      // Stale op #1 rejection must NOT overwrite op #2 success
      expect(diagBtn.textContent).toBe("Copied");
      expect(diagStatus.textContent).toContain("copied to clipboard");
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
      vi.useRealTimers();
      dom.teardown();
    }
  });
});
