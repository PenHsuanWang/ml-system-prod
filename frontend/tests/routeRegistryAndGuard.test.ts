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
import { validateReturnTo } from "../src/shared/auth/returnTo";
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
});
