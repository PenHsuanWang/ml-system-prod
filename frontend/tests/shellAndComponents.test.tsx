import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { App } from "../src/app/App";
import type { DualCapabilityState } from "../src/app/routeGuard";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import {
  ConfirmDialog,
  DiagnosticReference,
  FieldPrimitive,
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
} from "../src/shared/ui";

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
        initialPath="/studio/datasets"
        capabilitiesOverride={{
          management: { status: "empty", items: [], requestId: "r-m" },
          prediction: { status: "empty", items: [], requestId: "r-g" },
        }}
      />,
    );
    expect(plannedHtml).toContain('data-testid="planned-feature-state"');
    expect(plannedHtml).toContain("FE-PR08");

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
  });
});
