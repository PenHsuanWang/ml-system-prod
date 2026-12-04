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
  matchPathPattern,
  PLANNED_FEATURE_ROUTES,
  ROUTE_PARAM_VALIDATORS,
} from "../src/app/routeRegistry";
import { parseInternalLocation } from "../src/app/router";
import {
  ALLOWED_UI_ROUTES,
  capturePendingReturnTo,
  DEFAULT_UI_FALLBACK_ROUTE,
  resolvePostLoginDestination,
  resolvePostLogoutDestination,
  validateReturnTo,
} from "../src/shared/auth/returnTo";
import { buildValidatedHandoffUrl } from "../src/shared/workflow/contextHandoff";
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
    const plannedDeployments = matchApplicationRoute("/operations/audit");
    expect(plannedDeployments.kind).toBe("planned");
    if (plannedDeployments.kind === "planned") {
      expect(plannedDeployments.route.targetWorkPackage).toBe("FE-PR12");
      expect(plannedDeployments.route.owner).toBe("Agent B");
    }

    // Implemented FE-PR10 Model Registry routes match and build breadcrumbs
    const modelsMatch = matchApplicationRoute("/studio/models");
    expect(modelsMatch.kind).toBe("implemented");
    const bindingMatch = matchApplicationRoute("/studio/models/bind-123");
    expect(bindingMatch.kind).toBe("implemented");
    if (bindingMatch.kind === "implemented") {
      expect(bindingMatch.route.id).toBe("studio-model-binding");
      expect(bindingMatch.params["bindingId"]).toBe("bind-123");
      expect(buildBreadcrumbs(bindingMatch).map((b) => b.label)).toEqual([
        "Management Studio",
        "Model Registry",
        "bind-123",
      ]);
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
      "/studio/training/recipes",
      "/studio/training/jobs/job-1",
      "/studio/training/recipes/ebm_poc_replay_v1/versions/1.0.0",
      "/studio?dataset=dataset-demo&binding=bind-1",
      "/portal",
      "/studio/models",
      "/studio/models/bind-123",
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
      "/operations/audit", // planned, not yet implemented
      "/studio/models/bad%2Fbinding",
      "/studio/training/jobs/job%2Fone",
      "/studio/training/recipes/recipe/versions/..",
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
    expect(resolvePostLoginDestination(null, "/operations/audit", undefined, ORIGIN)).toEqual({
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

  it("F08-B: matchPathPattern fails closed on unregistered, empty, malformed, reserved, and duplicate parameter names", () => {
    // Registered parameter validates strictly and stores extracted values on a prototype-free object
    const validMatch = matchPathPattern(
      "/portal/endpoints/:endpointId",
      "/portal/endpoints/synthetic-mlp",
    );
    expect(validMatch).toEqual({ endpointId: "synthetic-mlp" });
    expect(Object.getPrototypeOf(validMatch)).toBeNull();
    expect(ROUTE_PARAM_VALIDATORS.has("endpointId")).toBe(true);
    expect(ROUTE_PARAM_VALIDATORS.has("jobId")).toBe(true);
    expect(ROUTE_PARAM_VALIDATORS.has("snapshotId")).toBe(true);

    // Valid registered FE-PR07 parameters match with null-prototype params and fail closed on invalid segments
    const validJobMatch = matchPathPattern(
      "/studio/ingestion/jobs/:jobId",
      "/studio/ingestion/jobs/job-123",
    );
    expect(validJobMatch).toEqual({ jobId: "job-123" });
    expect(Object.getPrototypeOf(validJobMatch)).toBeNull();
    expect(
      matchPathPattern("/studio/ingestion/jobs/:jobId", "/studio/ingestion/jobs/..invalid"),
    ).toBeNull();

    const validSnapMatch = matchPathPattern(
      "/studio/snapshots/:snapshotId",
      "/studio/snapshots/snap-123",
    );
    expect(validSnapMatch).toEqual({ snapshotId: "snap-123" });
    expect(Object.getPrototypeOf(validSnapMatch)).toBeNull();
    expect(
      matchPathPattern("/studio/snapshots/:snapshotId", "/studio/snapshots/..invalid"),
    ).toBeNull();

    // Invalid value for registered parameter fails closed
    expect(
      matchPathPattern("/portal/endpoints/:endpointId", "/portal/endpoints/UPPER_INVALID"),
    ).toBeNull();
    expect(
      matchPathPattern("/portal/endpoints/:endpointId", "/portal/endpoints/:endpointId"),
    ).toBeNull();

    // Unregistered dynamic parameter names MUST fail closed (never silently accept arbitrary values)
    expect(matchPathPattern("/studio/training/:runId", "/studio/training/run-123")).toBeNull();
    expect(matchPathPattern("/studio/datasets/:datasetId", "/studio/datasets/ds-1")?.["datasetId"]).toBe("ds-1");
    for (const path of ["/studio/datasets/ds-1/versions", "/studio/datasets/ds-1/versions/v1",
      "/studio/builders/ebm-dataset-builder/versions/2.0.0", "/studio/dataset-builds/job-1"]) {
      expect(matchApplicationRoute(path).kind).toBe("implemented");
      expect(validateReturnTo(path, undefined, ORIGIN)).toBe(path);
    }
    const oversized = `/studio/datasets/${"x".repeat(65)}/versions/v1`;
    expect(matchApplicationRoute(oversized).kind).toBe("not_found");
    expect(validateReturnTo(oversized, undefined, ORIGIN)).toBeNull();

    // Empty or malformed parameter tokens fail closed
    expect(matchPathPattern("/portal/:", "/portal/abc")).toBeNull();
    expect(matchPathPattern("/portal/endpoints/:", "/portal/endpoints/abc")).toBeNull();
    expect(matchPathPattern("/portal/foo:bar", "/portal/foo:bar")).toBeNull();
    expect(matchPathPattern("/portal/:123bad", "/portal/abc")).toBeNull();
    expect(matchPathPattern("/portal/:bad-name", "/portal/abc")).toBeNull();

    // Reserved/prototype-polluting parameter names fail closed without throwing
    for (const reserved of [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      expect(() => matchPathPattern(`/portal/:${reserved}`, "/portal/value")).not.toThrow();
      expect(matchPathPattern(`/portal/:${reserved}`, "/portal/value")).toBeNull();
    }

    // Duplicate parameter names in the same pattern fail closed
    expect(
      matchPathPattern("/portal/:endpointId/:endpointId", "/portal/synthetic-mlp/synthetic-mlp"),
    ).toBeNull();
  });

  it("F09: enforces cross-layer consistency across routeRegistry, returnTo, parseInternalLocation, and handoff", () => {
    const samplePathForPattern = (pattern: string): string =>
      pattern.replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (_m, paramName: string) => {
        if (paramName === "endpointId") {
          return "synthetic-mlp";
        }
        if (paramName === "jobId") {
          return "job-123";
        }
        if (paramName === "snapshotId") {
          return "snap-123";
        }
        if (paramName === "datasetId") return "synthetic-dataset";
        if (paramName === "datasetVersion") return "v1";
        if (paramName === "builderId") return "ebm-dataset-builder";
        if (paramName === "builderVersion") return "2.0.0";
        if (paramName === "buildJobId") return "build-123";
        if (paramName === "recipeId") return "ebm_poc_replay_v1";
        if (paramName === "recipeVersion") return "1.0.0";
        if (paramName === "deploymentId") return "deploy-123";
        if (paramName === "trainingJobId") return "train-123";
        if (paramName === "bindingId") return "bind-123";
        throw new Error(
          `Unregistered route parameter ':${paramName}' in pattern '${pattern}' — register a validator in ROUTE_PARAM_VALIDATORS and update the consistency test.`,
        );
      });

    // 1. Every implemented route with allowReturnTo=true must be consistent across all four layers
    const implementedReturnToStaticPaths = new Set<string>();
    for (const route of IMPLEMENTED_ROUTES) {
      const samplePath = samplePathForPattern(route.pathPattern);

      // Route matcher recognizes the sample path as this implemented route
      const matched = matchApplicationRoute(samplePath);
      expect(matched.kind).toBe("implemented");
      if (matched.kind === "implemented") {
        expect(matched.route.id).toBe(route.id);
      }

      // Internal location parser accepts the sample path
      const parsed = parseInternalLocation(samplePath, ORIGIN);
      expect(parsed.rejected).toBe(false);
      expect(parsed.location.fullPath).toBe(samplePath);

      if (route.allowReturnTo) {
        if (!route.pathPattern.includes(":")) {
          implementedReturnToStaticPaths.add(route.pathPattern);
          expect((ALLOWED_UI_ROUTES as readonly string[]).includes(route.pathPattern)).toBe(true);
        }
        expect(validateReturnTo(samplePath, undefined, ORIGIN)).toBe(samplePath);
        expect(buildValidatedHandoffUrl({ destinationPath: samplePath, origin: ORIGIN })).toBe(
          samplePath,
        );
      } else {
        expect((ALLOWED_UI_ROUTES as readonly string[]).includes(route.pathPattern)).toBe(false);
        expect(validateReturnTo(samplePath, undefined, ORIGIN)).toBeNull();
        expect(
          buildValidatedHandoffUrl({ destinationPath: samplePath, origin: ORIGIN }),
        ).toBeNull();
      }
    }

    // 2. Every static ALLOWED_UI_ROUTES entry must map to an implemented route with allowReturnTo=true
    for (const allowedStaticPath of ALLOWED_UI_ROUTES) {
      expect(implementedReturnToStaticPaths.has(allowedStaticPath)).toBe(true);
    }

    // 3. Every planned route is classified as 'planned' in the router AND rejected by returnTo & handoff
    for (const planned of PLANNED_FEATURE_ROUTES) {
      const samplePath = samplePathForPattern(planned.pathPattern);
      const matched = matchApplicationRoute(samplePath);
      expect(matched.kind).toBe("planned");
      if (matched.kind === "planned") {
        expect(matched.route.id).toBe(planned.id);
      }
      expect(validateReturnTo(samplePath, undefined, ORIGIN)).toBeNull();
      expect(buildValidatedHandoffUrl({ destinationPath: samplePath, origin: ORIGIN })).toBeNull();
    }

    // 4. Cross-layer rejection of API prefixes, traversal, unknown routes, and prototype/unsafe queries
    for (const unsafe of [
      "/mgmt/api/v1/datasets",
      "/gateway/api/v1/prediction/endpoints",
      "/api/v1/platform/info",
      "/assets/index.js",
      "/studio/../portal",
      "/portal/%2e%2e/studio",
      "/unknown/path",
      "/portal?token=secret",
      "/?constructor=1",
      "/?__proto__=1",
    ]) {
      expect(validateReturnTo(unsafe, undefined, ORIGIN)).toBeNull();
      expect(buildValidatedHandoffUrl({ destinationPath: unsafe, origin: ORIGIN })).toBeNull();
    }
  });
});
