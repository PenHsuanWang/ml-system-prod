import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CONTRACT_BUILD_METADATA } from "../src/api/contractMetadata";
import { TransportError } from "../src/api/transport/httpClient";
import { App } from "../src/app/App";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  buildUpdatedJobSelectionUrl,
  parseUnverifiedOverviewContext,
} from "../src/features/overview/LifecycleOverviewPage";
import { createGatewayCursorState, interpretGatewayCursorPage } from "../src/shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../src/shared/query/sessionQueryCache";
import {
  ConfirmDialog,
  DiagnosticReference,
  FieldPrimitive,
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
} from "../src/shared/ui";
import {
  attachConfirmDialogFocusTrap,
  computeDialogTabTarget,
  type DialogDocumentLike,
  type FocusableElementLike,
  type KeyDownEventLike,
} from "../src/shared/ui/ConfirmDialog";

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
        initialPath="/studio/training/recipes"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(plannedHtml).toContain('data-testid="planned-feature-state"');
    expect(plannedHtml).toContain("FE-PR09");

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
