import { describe, expect, it } from "vitest";

import {
  canNavigateSidebarRoute,
  evaluateRouteAccess,
  evaluateWorkspaceAvailability,
  type DualCapabilityState,
} from "../src/app/routeGuard";
import {
  buildBreadcrumbs,
  IMPLEMENTED_ROUTES,
  matchApplicationRoute,
  PLANNED_FEATURE_ROUTES,
} from "../src/app/routeRegistry";
import { parseInternalLocation } from "../src/app/router";
import {
  capturePendingReturnTo,
  DEFAULT_UI_FALLBACK_ROUTE,
  resolvePostLoginDestination,
  resolvePostLogoutDestination,
  validateReturnTo,
} from "../src/shared/auth/returnTo";
import type { CapabilityLoadState } from "../src/shared/capabilities/capabilities";
import type { ApiFailure } from "../src/shared/errors/apiFailure";

const ORIGIN = "http://127.0.0.1:8080";

function makeCap(id: string, service: "management" | "prediction", method: "GET" | "POST" = "GET") {
  const prefix = service === "management" ? "/mgmt" : "/gateway";
  return {
    id,
    method,
    url: `${prefix}/api/v1/${id}`,
    description: `${id} entry point`,
    known: true,
    exposedInProxy: true,
  } as const;
}

function makeFailure(
  service: "management" | "prediction",
  status: number | null,
  outcome: ApiFailure["outcome"] = "unavailable",
): ApiFailure {
  return {
    service,
    status,
    code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE",
    message: status === 403 ? "Denied" : "Unavailable",
    requestId: "req-test-1",
    retryable: status === 503,
    retryAfterSeconds: null,
    outcome,
    isCursorError: false,
    causeKind: "http_error",
  };
}

describe("FE04-T01 / T03 / T05: Route inventory, breadcrumbs, capability guards, and extended returnTo", () => {
  it("separates implemented FE-PR04 routes, planned M3 routes, and unknown routes strictly", () => {
    const studioMatch = matchApplicationRoute("/studio");
    expect(studioMatch.kind).toBe("implemented");
    if (studioMatch.kind === "implemented") {
      expect(studioMatch.route.id).toBe("studio-overview");
      expect(buildBreadcrumbs(studioMatch).map((b) => b.label)).toEqual([
        "Management Studio",
        "Overview",
      ]);
    }

    const portalEpMatch = matchApplicationRoute("/portal/endpoints/synthetic-mlp");
    expect(portalEpMatch.kind).toBe("implemented");
    if (portalEpMatch.kind === "implemented") {
      expect(portalEpMatch.route.id).toBe("portal-endpoint-detail");
      expect(portalEpMatch.params["endpointId"]).toBe("synthetic-mlp");
      expect(buildBreadcrumbs(portalEpMatch).map((b) => b.label)).toEqual([
        "Model Service Portal",
        "Service Catalog",
        "synthetic-mlp",
      ]);
    }

    const portalPlaygroundMatch = matchApplicationRoute("/portal/endpoints/synthetic-ebm/playground");
    expect(portalPlaygroundMatch.kind).toBe("implemented");
    if (portalPlaygroundMatch.kind === "implemented") {
      expect(portalPlaygroundMatch.route.id).toBe("portal-endpoint-playground");
      expect(portalPlaygroundMatch.params["endpointId"]).toBe("synthetic-ebm");
      expect(buildBreadcrumbs(portalPlaygroundMatch).map((b) => b.label)).toEqual([
        "Model Service Portal",
        "Service Catalog",
        "synthetic-ebm",
        "Playground",
      ]);
    }

    // Invalid endpointId segment must fail closed as not_found
    expect(matchApplicationRoute("/portal/endpoints/UPPER_INVALID").kind).toBe("not_found");
    expect(matchApplicationRoute("/portal/endpoints/UPPER_INVALID/playground").kind).toBe("not_found");
    expect(matchApplicationRoute("/portal/endpoints/..").kind).toBe("not_found");

    // Planned M3 routes are explicitly classified as planned (never fake implemented pages)
    const plannedDatasets = matchApplicationRoute("/studio/datasets");
    expect(plannedDatasets.kind).toBe("planned");
    if (plannedDatasets.kind === "planned") {
      expect(plannedDatasets.route.targetWorkPackage).toBe("FE-PR08");
      expect(plannedDatasets.route.owner).toBe("Agent B");
    }

    // Unknown route returns not_found
    expect(matchApplicationRoute("/nonexistent/page").kind).toBe("not_found");

    // Ensure no overlap between implemented and planned path patterns
    const implementedPaths = new Set(IMPLEMENTED_ROUTES.map((r) => r.pathPattern));
    for (const planned of PLANNED_FEATURE_ROUTES) {
      expect(implementedPaths.has(planned.pathPattern)).toBe(false);
    }
  });

  it("evaluates all 8 FE04-T03 capability route-guard scenarios accurately and independently", () => {
    const portalRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "portal-catalog")!;
    const studioRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "studio-overview")!;
    const opsRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "operations-status")!;

    const availableMgmt: CapabilityLoadState = {
      status: "available",
      items: [makeCap("dataset-read", "management"), makeCap("training", "management")],
      requestId: "r-m",
    };
    const availableGw: CapabilityLoadState = {
      status: "available",
      items: [
        makeCap("prediction-discovery", "prediction"),
        makeCap("prediction", "prediction", "POST"),
      ],
      requestId: "r-g",
    };
    const emptyCap: CapabilityLoadState = { status: "empty", items: [], requestId: "r-e" };

    // 1. Authenticated user with Management access (no prediction grant) -> Studio allowed, Portal forbidden
    const mgmtOnly: DualCapabilityState = { management: availableMgmt, prediction: emptyCap };
    expect(evaluateRouteAccess(studioRoute, mgmtOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(opsRoute, mgmtOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(portalRoute, mgmtOnly).decision).toBe("forbidden");
    expect(canNavigateSidebarRoute(portalRoute, mgmtOnly)).toBe(false);

    // 2. Prediction-only user (empty Management capabilities) -> Portal & Operations remain allowed
    const playgroundRoute = IMPLEMENTED_ROUTES.find((r) => r.id === "portal-endpoint-playground")!;
    const predictionOnly: DualCapabilityState = { management: emptyCap, prediction: availableGw };
    expect(evaluateRouteAccess(portalRoute, predictionOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(playgroundRoute, predictionOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(opsRoute, predictionOnly)).toEqual({ decision: "allow" });

    // Discovery-only user (lacks prediction POST grant) -> Catalog allowed, Playground forbidden
    const discoveryOnly: DualCapabilityState = {
      management: emptyCap,
      prediction: {
        status: "available",
        items: [makeCap("prediction-discovery", "prediction")],
        requestId: "r-disc",
      },
    };
    expect(evaluateRouteAccess(portalRoute, discoveryOnly)).toEqual({ decision: "allow" });
    expect(evaluateRouteAccess(playgroundRoute, discoveryOnly).decision).toBe("forbidden");
    const predWorkspaces = evaluateWorkspaceAvailability(predictionOnly);
    expect(predWorkspaces.find((w) => w.id === "portal")?.status).toBe("authorized");
    expect(predWorkspaces.find((w) => w.id === "studio")?.status).toBe("empty");

    // 3. Prediction Gateway returns 403 -> Portal forbidden, Studio unaffected
    const gwForbidden: DualCapabilityState = {
      management: availableMgmt,
      prediction: { status: "forbidden", failure: makeFailure("prediction", 403, "rejected") },
    };
    expect(evaluateRouteAccess(portalRoute, gwForbidden).decision).toBe("forbidden");
    expect(evaluateRouteAccess(studioRoute, gwForbidden).decision).toBe("allow");

    // 4. Optional service unavailable (503) or unsupported (404) -> unavailable (distinct from empty/forbidden)
    const gwUnavailable: DualCapabilityState = {
      management: availableMgmt,
      prediction: { status: "unavailable", failure: makeFailure("prediction", 503, "unavailable") },
    };
    expect(evaluateRouteAccess(portalRoute, gwUnavailable).decision).toBe("unavailable");
    expect(evaluateWorkspaceAvailability(gwUnavailable).find((w) => w.id === "studio")?.status).toBe(
      "authorized",
    );

    // 5. Capability discovery still loading -> loading (never flashes forbidden)
    const loadingCaps: DualCapabilityState = {
      management: { status: "loading" },
      prediction: { status: "loading" },
    };
    expect(evaluateRouteAccess(portalRoute, loadingCaps)).toEqual({
      decision: "loading",
      service: "prediction",
    });

    // 6. Invalid capability discovery response -> fail-closed invalid decision
    const invalidCaps: DualCapabilityState = {
      management: availableMgmt,
      prediction: { status: "invalid", failure: makeFailure("prediction", 200, "unknown") },
    };
    expect(evaluateRouteAccess(portalRoute, invalidCaps).decision).toBe("invalid");
  });

  it("extends safe returnTo to implemented FE-PR04 routes while blocking unsafe targets and planned routes", () => {
    for (const valid of [
      "/studio",
      "/studio?dataset=dataset-demo&binding=bind-1",
      "/portal",
      "/portal/endpoints/synthetic-mlp",
      "/portal/endpoints/synthetic-mlp?tab=contract",
      "/portal/endpoints/synthetic-mlp?tab=integration",
      "/portal/endpoints/synthetic-ebm/playground",
      "/operations",
      "/diagnostics",
      "/spike?endpoint=synthetic-mlp",
    ]) {
      expect(validateReturnTo(valid, undefined, ORIGIN)).toBe(valid);
    }

    for (const rejected of [
      "/studio/datasets", // planned, not yet implemented
      "/portal/endpoints/INVALID_ID",
      "/portal/endpoints/:endpointId",
      "/portal/endpoints/synthetic-mlp/extra",
      "/mgmt/api/v1/datasets",
      "/gateway/api/v1/prediction/endpoints",
      "/api/v1/platform/info",
      "https://evil.example/portal",
      "//evil.example/portal",
      "/portal?token=secret",
      "/portal#fragment",
    ]) {
      expect(validateReturnTo(rejected, undefined, ORIGIN)).toBeNull();
    }
  });

  it("Finding 01: enforces post-login destination validation and replaces unsafe/unsupported active URLs", () => {
    // Unsafe query string on active URL -> pendingReturnTo is null, login MUST replace with '/'
    expect(capturePendingReturnTo("/portal?token=secret", undefined, ORIGIN)).toBeNull();
    expect(resolvePostLoginDestination(null, "/portal?token=secret", undefined, ORIGIN)).toEqual({
      target: DEFAULT_UI_FALLBACK_ROUTE,
      shouldNavigate: true,
      restoredRoute: null,
      replacedUnsafeLocation: true,
    });

    // Unimplemented/planned route on active URL -> login replaces with '/'
    expect(resolvePostLoginDestination(null, "/studio/datasets", undefined, ORIGIN)).toEqual({
      target: DEFAULT_UI_FALLBACK_ROUTE,
      shouldNavigate: true,
      restoredRoute: null,
      replacedUnsafeLocation: true,
    });

    // Unknown route or invalid endpoint ID on active URL -> login replaces with '/'
    expect(
      resolvePostLoginDestination(null, "/portal/endpoints/BAD_ID", undefined, ORIGIN),
    ).toEqual({
      target: DEFAULT_UI_FALLBACK_ROUTE,
      shouldNavigate: true,
      restoredRoute: null,
      replacedUnsafeLocation: true,
    });

    // Valid implemented deep link -> restored cleanly
    const captured = capturePendingReturnTo(
      "/portal/endpoints/synthetic-mlp",
      undefined,
      ORIGIN,
    );
    expect(captured).toBe("/portal/endpoints/synthetic-mlp");
    expect(
      resolvePostLoginDestination(captured, "/portal/endpoints/synthetic-mlp", undefined, ORIGIN),
    ).toEqual({
      target: "/portal/endpoints/synthetic-mlp",
      shouldNavigate: true,
      restoredRoute: "/portal/endpoints/synthetic-mlp",
      replacedUnsafeLocation: false,
    });

    // Explicit logout keeps static workspace entry points (stripping resource queries) and resets resource/unknown paths
    expect(resolvePostLogoutDestination("/spike")).toBe("/spike");
    expect(resolvePostLogoutDestination("/portal/endpoints/synthetic-mlp")).toBe("/");
    expect(resolvePostLogoutDestination("/unknown-shell-route")).toBe("/");
  });

  it("Finding 02: rejects literal parameter placeholders, traversal, double separators, encoded traversal, and API-prefix internal navigation", () => {
    // Literal parameter placeholders must NEVER match parameterized routes
    expect(matchApplicationRoute("/portal/endpoints/:endpointId").kind).toBe("not_found");
    expect(matchApplicationRoute("/portal/endpoints/:endpointId/playground").kind).toBe(
      "not_found",
    );

    // Invalid endpoint IDs and duplicate slashes fail closed in route matching
    for (const invalidMatch of [
      "/portal/endpoints/UPPER_INVALID",
      "/portal/endpoints/-leading-hyphen",
      "/portal//endpoints/synthetic-mlp",
      "/studio//",
      "/portal/endpoints/..",
      "/portal/endpoints/.",
    ]) {
      expect(matchApplicationRoute(invalidMatch).kind).toBe("not_found");
    }

    // Internal router canonicalizer rejects malformed, traversal, encoded, and API/asset targets
    for (const rejectedTarget of [
      "",
      "portal",
      "https://evil.example/portal",
      "//evil.example/portal",
      "/portal//endpoints/synthetic-mlp",
      "/studio/../portal",
      "/studio/./overview",
      "/studio/../mgmt/api/v1/datasets",
      "/portal/%2e%2e/mgmt/api/v1/datasets",
      "/portal/endpoints/a%2fb",
      "/portal/%5cfoo",
      "/portal/%252e%252e",
      "/portal#fragment",
      "/portal\u0000",
      "/mgmt",
      "/mgmt/api/v1/datasets",
      "/MGMT/api/v1/datasets",
      "/gateway/api/v1/prediction/endpoints",
      "/api/v1/platform/info",
      "/assets/app.js",
    ]) {
      const parsed = parseInternalLocation(rejectedTarget, ORIGIN);
      expect(parsed.rejected).toBe(true);
      expect(parsed.location.fullPath).toBe("/");
    }

    // Valid implemented routes canonicalize cleanly without rejection
    for (const [input, expected] of [
      ["/", "/"],
      ["/studio", "/studio"],
      ["/studio/", "/studio"],
      ["/portal", "/portal"],
      ["/portal/endpoints/synthetic-mlp", "/portal/endpoints/synthetic-mlp"],
      ["/operations", "/operations"],
      ["/diagnostics", "/diagnostics"],
      ["/spike?endpoint=synthetic-mlp", "/spike?endpoint=synthetic-mlp"],
    ] as const) {
      const parsed = parseInternalLocation(input, ORIGIN);
      expect(parsed.rejected).toBe(false);
      expect(parsed.location.fullPath).toBe(expected);
    }
  });

  it("Finding 06: workspace availability accessible flags and reasons stay consistent with route guards and service independence", () => {
    const availableMgmt: CapabilityLoadState = {
      status: "available",
      items: [makeCap("dataset-read", "management")],
      requestId: "r-m",
    };
    const availableGw: CapabilityLoadState = {
      status: "available",
      items: [makeCap("prediction-discovery", "prediction")],
      requestId: "r-g",
    };

    // Management-only user: Portal is NOT accessible, Studio and Operations remain accessible
    const mgmtOnlyWs = evaluateWorkspaceAvailability({
      management: availableMgmt,
      prediction: { status: "empty", items: [], requestId: "r-e" },
    });
    expect(mgmtOnlyWs.find((w) => w.id === "studio")?.accessible).toBe(true);
    expect(mgmtOnlyWs.find((w) => w.id === "operations")?.accessible).toBe(true);
    expect(mgmtOnlyWs.find((w) => w.id === "portal")).toMatchObject({
      status: "empty",
      accessible: false,
    });
    expect(mgmtOnlyWs.find((w) => w.id === "portal")?.reason.length).toBeGreaterThan(0);

    // Management unavailable (503) does not disable Prediction Portal or Operations
    const mgmtDownWs = evaluateWorkspaceAvailability({
      management: { status: "unavailable", failure: makeFailure("management", 503, "unavailable") },
      prediction: availableGw,
    });
    expect(mgmtDownWs.find((w) => w.id === "studio")).toMatchObject({
      status: "unavailable",
      accessible: false,
    });
    expect(mgmtDownWs.find((w) => w.id === "portal")).toMatchObject({
      status: "authorized",
      accessible: true,
    });
    expect(mgmtDownWs.find((w) => w.id === "operations")).toMatchObject({
      status: "authorized",
      accessible: true,
    });
  });
});
