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
  matchReturnToRoute,
  PLANNED_FEATURE_ROUTES,
  RETURN_TO_STATIC_ROUTES,
  ROUTE_PARAM_VALIDATORS,
} from "../src/app/routeRegistry";
import { parseInternalLocation } from "../src/app/router";
import { parseInternalLocation as sharedParseInternalLocation } from "../src/shared/navigation/internalLocation";
import {
  IMPLEMENTED_ROUTES as SHARED_IMPLEMENTED_ROUTES,
  matchReturnToRoute as sharedMatchReturnToRoute,
} from "../src/shared/navigation/routeContract";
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

  it("AH-PR02 characterization: preserves independent route inventory, reserved static precedence, and exact ReturnTo trailing-slash policy", () => {
    const expectedImplemented: ReadonlyArray<readonly [string, string, string]> = [
      ["root", "/", "studio"],
      ["studio-overview", "/studio", "studio"],
      ["studio-catalog", "/studio/catalog", "studio"],
      ["studio-sources", "/studio/sources", "studio"],
      ["studio-source-manager", "/studio/source-manager", "studio"],
      ["studio-ingestion-jobs", "/studio/ingestion/jobs", "studio"],
      ["studio-ingestion-job-detail", "/studio/ingestion/jobs/:jobId", "studio"],
      ["studio-snapshots", "/studio/snapshots", "studio"],
      ["studio-snapshot-detail", "/studio/snapshots/:snapshotId", "studio"],
      ["studio-datasets", "/studio/datasets", "studio"],
      ["studio-dataset-versions", "/studio/datasets/:datasetId/versions", "studio"],
      ["studio-dataset-version", "/studio/datasets/:datasetId/versions/:datasetVersion", "studio"],
      ["studio-builders", "/studio/builders", "studio"],
      ["studio-builder-version", "/studio/builders/:builderId/versions/:builderVersion", "studio"],
      ["studio-dataset-builds", "/studio/dataset-builds", "studio"],
      ["studio-dataset-build", "/studio/dataset-builds/:buildJobId", "studio"],
      ["studio-training-recipes", "/studio/training/recipes", "studio"],
      ["studio-training-recipe", "/studio/training/recipes/:recipeId/versions/:recipeVersion", "studio"],
      ["studio-training-jobs", "/studio/training/jobs", "studio"],
      ["studio-training-job", "/studio/training/jobs/:trainingJobId", "studio"],
      ["studio-models", "/studio/models", "studio"],
      ["studio-model-binding", "/studio/models/:bindingId", "studio"],
      ["studio-deployments", "/studio/deployments", "studio"],
      ["studio-deployment-new", "/studio/deployments/new", "studio"],
      ["studio-deployment-endpoints", "/studio/deployments/endpoints", "studio"],
      ["studio-deployment-endpoint", "/studio/deployments/endpoints/:endpointId", "studio"],
      ["studio-deployment", "/studio/deployments/:deploymentId", "studio"],
      ["portal-catalog", "/portal", "portal"],
      ["portal-endpoint-detail", "/portal/endpoints/:endpointId", "portal"],
      ["portal-endpoint-playground", "/portal/endpoints/:endpointId/playground", "portal"],
      ["operations-status", "/operations", "operations"],
      ["diagnostics", "/diagnostics", "operations"],
      ["spike", "/spike", "operations"],
    ];
    expect(IMPLEMENTED_ROUTES.map((r) => [r.id, r.pathPattern, r.workspace])).toEqual(
      expectedImplemented,
    );
    expect(PLANNED_FEATURE_ROUTES.map((r) => [r.id, r.pathPattern, r.workspace])).toEqual([
      ["operations-audit", "/operations/audit", "operations"],
      ["operations-identity", "/operations/identity", "operations"],
    ]);

    // Reserved static deployment routes must take precedence over :deploymentId
    const newRollout = matchApplicationRoute("/studio/deployments/new");
    expect(newRollout.kind).toBe("implemented");
    if (newRollout.kind === "implemented") {
      expect(newRollout.route.id).toBe("studio-deployment-new");
      expect(newRollout.params).toEqual({});
    }
    const endpointsList = matchApplicationRoute("/studio/deployments/endpoints");
    expect(endpointsList.kind).toBe("implemented");
    if (endpointsList.kind === "implemented") {
      expect(endpointsList.route.id).toBe("studio-deployment-endpoints");
      expect(endpointsList.params).toEqual({});
    }
    expect(matchPathPattern("/studio/deployments/:deploymentId", "/studio/deployments/new")).toBeNull();
    expect(
      matchPathPattern("/studio/deployments/:deploymentId", "/studio/deployments/endpoints"),
    ).toBeNull();

    // Exact trailing-slash policy difference: router/matcher normalize one trailing slash,
    // while validateReturnTo strictly rejects trailing slashes on non-root routes.
    expect(matchApplicationRoute("/studio/").kind).toBe("implemented");
    expect(parseInternalLocation("/studio/", ORIGIN)).toEqual({
      location: { pathname: "/studio", search: "", fullPath: "/studio" },
      rejected: false,
    });
    expect(validateReturnTo("/studio/", undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo("/portal/endpoints/synthetic-mlp/", undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo("/", undefined, ORIGIN)).toBe("/");

    // Ordinary internal navigation accepts syntactically safe unknown routes (for NotFoundState),
    // while validateReturnTo rejects them.
    expect(parseInternalLocation("/unknown/route", ORIGIN)).toEqual({
      location: { pathname: "/unknown/route", search: "", fullPath: "/unknown/route" },
      rejected: false,
    });
    expect(validateReturnTo("/unknown/route", undefined, ORIGIN)).toBeNull();

    // Authoritative contract identity & compatibility re-exports
    expect(IMPLEMENTED_ROUTES).toBe(SHARED_IMPLEMENTED_ROUTES);
    expect(ALLOWED_UI_ROUTES).toBe(RETURN_TO_STATIC_ROUTES);
    expect(parseInternalLocation).toBe(sharedParseInternalLocation);
    expect(matchReturnToRoute).toBe(sharedMatchReturnToRoute);
    expect(matchReturnToRoute("/portal/endpoints/synthetic-mlp")?.id).toBe("portal-endpoint-detail");
    expect(matchReturnToRoute("/operations/audit")).toBeNull();
    expect(matchReturnToRoute("/studio/")).toBeNull();
  });

  it("AH-PR02 characterization: preserves parameter length bounds, configured prefixes, query allowlist, and deployment/generation pairing", () => {
    // Max-length parameter boundaries: 64-char keys vs 128-char identifiers
    const ok64 = "a" + "b".repeat(63);
    const bad65 = "a" + "b".repeat(64);
    const ok128 = "a" + "b".repeat(127);
    const bad129 = "a" + "b".repeat(128);

    expect(validateReturnTo(`/portal/endpoints/${ok64}`, undefined, ORIGIN)).toBe(
      `/portal/endpoints/${ok64}`,
    );
    expect(validateReturnTo(`/portal/endpoints/${bad65}`, undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo(`/studio/deployments/${ok64}`, undefined, ORIGIN)).toBe(
      `/studio/deployments/${ok64}`,
    );
    expect(validateReturnTo(`/studio/deployments/${bad65}`, undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo(`/studio/ingestion/jobs/${ok128}`, undefined, ORIGIN)).toBe(
      `/studio/ingestion/jobs/${ok128}`,
    );
    expect(validateReturnTo(`/studio/ingestion/jobs/${bad129}`, undefined, ORIGIN)).toBeNull();
    expect(validateReturnTo(`/studio/snapshots/${ok128}`, undefined, ORIGIN)).toBe(
      `/studio/snapshots/${ok128}`,
    );
    expect(validateReturnTo(`/studio/snapshots/${bad129}`, undefined, ORIGIN)).toBeNull();
    expect(
      validateReturnTo(`/studio/builders/${ok128}/versions/${ok64}`, undefined, ORIGIN),
    ).toBe(`/studio/builders/${ok128}/versions/${ok64}`);
    expect(
      validateReturnTo(`/studio/builders/${bad129}/versions/${ok64}`, undefined, ORIGIN),
    ).toBeNull();

    // Configured service prefixes (non-default PublicServicesConfig)
    const customConfig = {
      management: { key: "management", prefix: "/studio", expectedRole: "management" },
      prediction: { key: "prediction", prefix: "/portal", expectedRole: "prediction-gateway" },
    } as const;
    expect(validateReturnTo("/studio", customConfig, ORIGIN)).toBeNull();
    expect(validateReturnTo("/portal", customConfig, ORIGIN)).toBeNull();
    expect(validateReturnTo("/operations", customConfig, ORIGIN)).toBe("/operations");

    // Unsafe URL patterns including login, schemes, whitespace, malformed percent, backslashes
    for (const unsafe of [
      "javascript:alert(1)",
      "http://example.invalid/",
      "https://example.invalid/",
      "//example.invalid/",
      " /studio",
      "/studio ",
      "/studio\\portal",
      "/studio/%2fportal",
      "/studio/%5cportal",
      "/studio/%252fportal",
      "/studio/%ZZ",
      "/login",
      "/login/callback",
      "/portal#fragment",
    ]) {
      expect(validateReturnTo(unsafe, undefined, ORIGIN)).toBeNull();
    }

    // 512-char ReturnTo length boundary
    const baseQuery = "/studio?source=" + "s".repeat(128) + "&version=" + "v".repeat(128) + "&snapshot=" + "n".repeat(128) + "&connection=";
    const exact512 = baseQuery + "c".repeat(512 - baseQuery.length);
    expect(exact512.length).toBe(512);
    expect(validateReturnTo(exact512, undefined, ORIGIN)).toBe(exact512);
    const over513 = exact512 + "c";
    expect(over513.length).toBe(513);
    expect(validateReturnTo(over513, undefined, ORIGIN)).toBeNull();

    // Allowlisted query parameters + repeated parameter preservation
    expect(
      validateReturnTo(
        "/studio?section=overview&tab=management&endpoint=ep-1&job=j-1&dataset=d-1&binding=b-1&source=s-1&version=v1&snapshot=sn-1&connection=c-1",
        undefined,
        ORIGIN,
      ),
    ).toBe(
      "/studio?section=overview&tab=management&endpoint=ep-1&job=j-1&dataset=d-1&binding=b-1&source=s-1&version=v1&snapshot=sn-1&connection=c-1",
    );
    expect(
      validateReturnTo("/studio?section=overview&section=session", undefined, ORIGIN),
    ).toBe("/studio?section=overview&section=session");

    // deployment & generation pairing: allowed only on portal endpoint detail/playground,
    // both required exactly once, generation must be positive safe integer
    expect(
      validateReturnTo(
        "/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=3",
        undefined,
        ORIGIN,
      ),
    ).toBe("/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=3");
    expect(
      validateReturnTo(
        "/portal/endpoints/synthetic-mlp/playground?deployment=dep-1&generation=9007199254740991",
        undefined,
        ORIGIN,
      ),
    ).toBe(
      "/portal/endpoints/synthetic-mlp/playground?deployment=dep-1&generation=9007199254740991",
    );
    for (const invalidPair of [
      "/portal/endpoints/synthetic-mlp?deployment=dep-1",
      "/portal/endpoints/synthetic-mlp?generation=3",
      "/portal/endpoints/synthetic-mlp?deployment=dep-1&deployment=dep-2&generation=3",
      "/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=3&generation=4",
      "/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=0",
      "/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=-1",
      "/portal/endpoints/synthetic-mlp?deployment=dep-1&generation=9007199254740992",
      "/portal?deployment=dep-1&generation=3",
      "/studio/deployments?deployment=dep-1&generation=3",
    ]) {
      expect(validateReturnTo(invalidPair, undefined, ORIGIN)).toBeNull();
    }

    // Context handoff: rejects unexpected destination query string & mutable dataset=latest;
    // accepts representative cross-stage handoff URLs
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/studio?dataset=d1",
        origin: ORIGIN,
      }),
    ).toBeNull();
    expect(
      buildValidatedHandoffUrl({
        destinationPath: "/studio/training/recipes",
        query: { dataset: "latest" },
        origin: ORIGIN,
      }),
    ).toBeNull();
    for (const handoff of [
      { destinationPath: "/studio/builders", query: { section: "resources" as const }, expected: "/studio/builders?section=resources" },
      { destinationPath: "/studio/training/recipes", query: { dataset: "dataset-demo" }, expected: "/studio/training/recipes?dataset=dataset-demo" },
      { destinationPath: "/studio/models/bind-123", query: { job: "train-1" }, expected: "/studio/models/bind-123?job=train-1" },
      { destinationPath: "/studio/deployments/new", query: { binding: "bind-123" }, expected: "/studio/deployments/new?binding=bind-123" },
      { destinationPath: "/portal/endpoints/synthetic-mlp", query: { tab: "contract" as const }, expected: "/portal/endpoints/synthetic-mlp?tab=contract" },
    ]) {
      expect(
        buildValidatedHandoffUrl({
          destinationPath: handoff.destinationPath,
          query: handoff.query,
          origin: ORIGIN,
        }),
      ).toBe(handoff.expected);
    }
  });
});
