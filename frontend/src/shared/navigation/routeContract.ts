/**
 * Single authoritative UI route inventory, parameter validators, and route matching contract.
 *
 * Pure, framework-free module with zero dependencies on React application assembly or features.
 * Clearly separates:
 * - Implemented routes (`IMPLEMENTED_ROUTES`, mounted and navigable)
 * - Planned M3 Agent B routes (`PLANNED_FEATURE_ROUTES`, inventory metadata only)
 * - Workspace boundaries (Management Studio, Model Service Portal, Platform Operations)
 * - Derived ReturnTo eligibility (`matchReturnToRoute`, `RETURN_TO_STATIC_ROUTES`)
 */

import type { ServiceKey } from "../../api/config";
import {
  assertValidDatasetKey,
  assertValidEndpointId,
  assertValidResourceIdentifier,
} from "../../api/transport/urlResolver";

export type WorkspaceId = "studio" | "portal" | "operations";

export interface WorkspaceDefinition {
  readonly id: WorkspaceId;
  readonly label: string;
  readonly shortLabel: string;
  readonly defaultPath: string;
  readonly description: string;
  readonly primaryService: ServiceKey;
}

export const WORKSPACES: readonly WorkspaceDefinition[] = Object.freeze([
  {
    id: "studio",
    label: "Management Studio",
    shortLabel: "Studio",
    defaultPath: "/studio",
    description: "Resource-oriented ML lifecycle discovery, datasets, training, models, and deployments.",
    primaryService: "management",
  },
  {
    id: "portal",
    label: "Model Service Portal",
    shortLabel: "Portal",
    defaultPath: "/portal",
    description: "Authorized Prediction Gateway endpoint catalog, technical contracts, and inference.",
    primaryService: "prediction",
  },
  {
    id: "operations",
    label: "Platform Operations",
    shortLabel: "Operations",
    defaultPath: "/operations",
    description: "Dual-service platform discovery, health observations, capability status, and diagnostics.",
    primaryService: "management",
  },
]);

export function getWorkspaceById(id: WorkspaceId): WorkspaceDefinition {
  return WORKSPACES.find((w) => w.id === id) ?? WORKSPACES[0]!;
}

export interface CapabilityRequirement {
  readonly service: ServiceKey;
  /** Account must hold at least one listed capability ID from the target service. */
  readonly anyOf: readonly string[];
  /** True when the backend capability belongs to an optional mounted profile (e.g. catalog, dataset-build). */
  readonly optionalProfile?: boolean;
}

export type ImplementedRouteId =
  | "root"
  | "studio-overview"
  | "studio-catalog"
  | "studio-sources"
  | "studio-source-manager"
  | "studio-ingestion-jobs"
  | "studio-ingestion-job-detail"
  | "studio-snapshots"
  | "studio-snapshot-detail"
  | "studio-datasets"
  | "studio-dataset-versions"
  | "studio-dataset-version"
  | "studio-builders"
  | "studio-builder-version"
  | "studio-dataset-builds"
  | "studio-dataset-build"
  | "studio-training-recipes"
  | "studio-training-recipe"
  | "studio-training-jobs"
  | "studio-training-job"
  | "studio-models"
  | "studio-model-binding"
  | "studio-deployments"
  | "studio-deployment"
  | "studio-deployment-new"
  | "studio-deployment-endpoints"
  | "studio-deployment-endpoint"
  | "portal-catalog"
  | "portal-endpoint-detail"
  | "portal-endpoint-playground"
  | "operations-status"
  | "diagnostics"
  | "spike";

export interface ImplementedRouteDef {
  readonly id: ImplementedRouteId;
  readonly pathPattern: string;
  readonly workspace: WorkspaceId;
  readonly label: string;
  readonly navGroup: string;
  readonly showInSidebar: boolean;
  readonly summary: string;
  /** Explicit security declaration controlling ReturnTo path eligibility in `shared/auth/returnTo.ts`. */
  readonly allowReturnTo: boolean;
  readonly requiredCapabilities?: readonly CapabilityRequirement[];
}

export interface PlannedFeatureRouteDef {
  readonly id: string;
  readonly pathPattern: string;
  readonly workspace: WorkspaceId;
  readonly label: string;
  readonly navGroup: string;
  readonly targetWorkPackage: string;
  readonly owner: "Agent B";
  readonly requiredCapabilities: readonly CapabilityRequirement[];
  readonly summary: string;
}

/**
 * Implemented FE-PR04 application routes (plus preserved FE-PR03 spike routes).
 * Only routes listed here are mounted as interactive views.
 */
export const IMPLEMENTED_ROUTES: readonly ImplementedRouteDef[] = Object.freeze([
  {
    id: "root",
    pathPattern: "/",
    workspace: "studio",
    label: "Overview",
    navGroup: "Lifecycle",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Generic lifecycle overview and authorized resource entry points.",
  },
  {
    id: "studio-overview",
    pathPattern: "/studio",
    workspace: "studio",
    label: "Overview",
    navGroup: "Lifecycle",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Guided resource overview using bounded authorized backend queries.",
  },
  {
    id: "studio-catalog",
    pathPattern: "/studio/catalog",
    workspace: "studio",
    label: "Data Catalog",
    navGroup: "Data Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Governed catalog metadata discovery.",
    requiredCapabilities: [{ service: "management", anyOf: ["catalog"], optionalProfile: true }],
  },
  {
    id: "studio-sources",
    pathPattern: "/studio/sources",
    workspace: "studio",
    label: "Data Sources",
    navGroup: "Data Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Approved ingestion source versions and explicit ingestion submission.",
    requiredCapabilities: [
      { service: "management", anyOf: ["ingestion-submit"], optionalProfile: true },
    ],
  },
  {
    id: "studio-source-manager",
    pathPattern: "/studio/source-manager",
    workspace: "studio",
    label: "Source Manager",
    navGroup: "Data Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Register and manage approved immutable source versions.",
    requiredCapabilities: [{ service: "management", anyOf: ["source-management"], optionalProfile: true }],
  },
  {
    id: "studio-ingestion-jobs",
    pathPattern: "/studio/ingestion/jobs",
    workspace: "studio",
    label: "Ingestion Jobs",
    navGroup: "Data Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Durable ingestion job submissions, bounded observation, and cancellation.",
    requiredCapabilities: [
      { service: "management", anyOf: ["snapshot-read", "ingestion-submit"], optionalProfile: true },
    ],
  },
  {
    id: "studio-ingestion-job-detail",
    pathPattern: "/studio/ingestion/jobs/:jobId",
    workspace: "studio",
    label: "Ingestion Job Detail",
    navGroup: "Data Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Authoritative ingestion job status, bounded observation, cancellation, and result gate.",
    requiredCapabilities: [
      { service: "management", anyOf: ["snapshot-read", "ingestion-submit"], optionalProfile: true },
    ],
  },
  {
    id: "studio-snapshots",
    pathPattern: "/studio/snapshots",
    workspace: "studio",
    label: "Raw Snapshots",
    navGroup: "Data Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Immutable published raw data snapshots.",
    requiredCapabilities: [
      { service: "management", anyOf: ["snapshot-read"], optionalProfile: true },
    ],
  },
  {
    id: "studio-snapshot-detail",
    pathPattern: "/studio/snapshots/:snapshotId",
    workspace: "studio",
    label: "Raw Snapshot Detail",
    navGroup: "Data Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Published raw snapshot integrity metadata and Dataset Workspace handoff reference.",
    requiredCapabilities: [
      { service: "management", anyOf: ["snapshot-read"], optionalProfile: true },
    ],
  },
  {
    id: "studio-datasets",
    pathPattern: "/studio/datasets",
    workspace: "studio",
    label: "Datasets",
    navGroup: "Dataset Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Discover immutable dataset families.",
    requiredCapabilities: [{ service: "management", anyOf: ["dataset-read"] }],
  },
  {
    id: "studio-dataset-versions",
    pathPattern: "/studio/datasets/:datasetId/versions",
    workspace: "studio",
    label: "Dataset versions",
    navGroup: "Dataset Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Browse accessible immutable versions.",
    requiredCapabilities: [{ service: "management", anyOf: ["dataset-read"] }],
  },
  {
    id: "studio-dataset-version",
    pathPattern: "/studio/datasets/:datasetId/versions/:datasetVersion",
    workspace: "studio",
    label: "Dataset version",
    navGroup: "Dataset Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Inspect exact dataset metadata and lineage.",
    requiredCapabilities: [{ service: "management", anyOf: ["dataset-read"] }],
  },
  {
    id: "studio-builders",
    pathPattern: "/studio/builders",
    workspace: "studio",
    label: "Dataset Builders",
    navGroup: "Dataset Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Choose an approved builder version.",
    requiredCapabilities: [{ service: "management", anyOf: ["dataset-build"], optionalProfile: true }],
  },
  {
    id: "studio-builder-version",
    pathPattern: "/studio/builders/:builderId/versions/:builderVersion",
    workspace: "studio",
    label: "Builder version",
    navGroup: "Dataset Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Configure an explicit dataset build.",
    requiredCapabilities: [{ service: "management", anyOf: ["dataset-build"], optionalProfile: true }],
  },
  {
    id: "studio-dataset-builds",
    pathPattern: "/studio/dataset-builds",
    workspace: "studio",
    label: "Dataset Build Jobs",
    navGroup: "Dataset Engineering",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Discover owner-visible and authorized operator builds.",
  },
  {
    id: "studio-dataset-build",
    pathPattern: "/studio/dataset-builds/:buildJobId",
    workspace: "studio",
    label: "Dataset Build Job",
    navGroup: "Dataset Engineering",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Observe durable state and read a successful publication.",
  },
  {
    id: "studio-training-recipes",
    pathPattern: "/studio/training/recipes",
    workspace: "studio",
    label: "Training Recipes",
    navGroup: "Model Development",
    showInSidebar: true,
    allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["training"] }],
    summary: "Approved training recipes and CPU resource profiles.",
  },
  {
    id: "studio-training-recipe",
    pathPattern: "/studio/training/recipes/:recipeId/versions/:recipeVersion",
    workspace: "studio",
    label: "Training recipe version",
    navGroup: "Model Development",
    showInSidebar: false,
    allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["training"] }],
    summary: "Configure a run against an approved recipe and an immutable dataset.",
  },
  {
    id: "studio-training-jobs",
    pathPattern: "/studio/training/jobs",
    workspace: "studio",
    label: "Training Jobs",
    navGroup: "Model Development",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Discover owner-visible and authorized operator training jobs.",
  },
  {
    id: "studio-training-job",
    pathPattern: "/studio/training/jobs/:trainingJobId",
    workspace: "studio",
    label: "Training job",
    navGroup: "Model Development",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Observe job state, execution evidence, and registered model identity.",
  },
  {
    id: "studio-models",
    pathPattern: "/studio/models",
    workspace: "studio",
    label: "Model Registry",
    navGroup: "Model Governance",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Discover immutable registered model bindings, contracts, lineage, evaluations, and approvals.",
    requiredCapabilities: [{ service: "management", anyOf: ["model-registry"] }],
  },
  {
    id: "studio-model-binding",
    pathPattern: "/studio/models/:bindingId",
    workspace: "studio",
    label: "Model Binding Governance",
    navGroup: "Model Governance",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Inspect immutable model binding identity, published contract, lineage, evaluations, and explicit approvals.",
    requiredCapabilities: [{ service: "management", anyOf: ["model-registry"] }],
  },
  {
    id: "studio-deployments", pathPattern: "/studio/deployments", workspace: "studio",
    label: "Deployments", navGroup: "Model Delivery", showInSidebar: true, allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["deployment-read", "deployment-submit"] }],
    summary: "Fixed-generation deployments, SQL routes, and historical rollback.",
  },
  {
    id: "studio-deployment-new", pathPattern: "/studio/deployments/new", workspace: "studio",
    label: "New rollout", navGroup: "Model Delivery", showInSidebar: false, allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["deployment-submit"] }],
    summary: "Verify approved model evidence and review deployment admission.",
  },
  {
    id: "studio-deployment-endpoints", pathPattern: "/studio/deployments/endpoints", workspace: "studio",
    label: "Logical endpoints", navGroup: "Model Delivery", showInSidebar: false, allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["deployment-read", "deployment-submit"] }],
    summary: "Current SQL route assignments.",
  },
  {
    id: "studio-deployment-endpoint", pathPattern: "/studio/deployments/endpoints/:endpointId", workspace: "studio",
    label: "Logical endpoint", navGroup: "Model Delivery", showInSidebar: false, allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["deployment-read", "deployment-submit"] }],
    summary: "Read a current assignment and its recorded generation history.",
  },
  {
    id: "studio-deployment", pathPattern: "/studio/deployments/:deploymentId", workspace: "studio",
    label: "Deployment generation", navGroup: "Model Delivery", showInSidebar: false, allowReturnTo: true,
    requiredCapabilities: [{ service: "management", anyOf: ["deployment-read", "deployment-submit"] }],
    summary: "Observe SQL state, audit records and prediction provenance.",
  },
  {
    id: "portal-catalog",
    pathPattern: "/portal",
    workspace: "portal",
    label: "Service Catalog",
    navGroup: "Prediction Services",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Discover assigned Prediction Gateway endpoints and contract readiness.",
    requiredCapabilities: [{ service: "prediction", anyOf: ["prediction-discovery"] }],
  },
  {
    id: "portal-endpoint-detail",
    pathPattern: "/portal/endpoints/:endpointId",
    workspace: "portal",
    label: "Endpoint Detail",
    navGroup: "Prediction Services",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Inspect endpoint routing metadata, technical contract, and integration guide.",
    requiredCapabilities: [{ service: "prediction", anyOf: ["prediction-discovery"] }],
  },
  {
    id: "portal-endpoint-playground",
    pathPattern: "/portal/endpoints/:endpointId/playground",
    workspace: "portal",
    label: "Prediction Playground",
    navGroup: "Prediction Services",
    showInSidebar: false,
    allowReturnTo: true,
    summary: "Dedicated schema-driven prediction playground, execution, and provenance.",
    requiredCapabilities: [
      { service: "prediction", anyOf: ["prediction-discovery"] },
      { service: "prediction", anyOf: ["prediction"] },
    ],
  },
  {
    id: "operations-status",
    pathPattern: "/operations",
    workspace: "operations",
    label: "Platform Status",
    navGroup: "Status & Diagnostics",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Dual-service discovery, health probes, independent capabilities, and contract provenance.",
  },
  {
    id: "diagnostics",
    pathPattern: "/diagnostics",
    workspace: "operations",
    label: "Diagnostics",
    navGroup: "Status & Diagnostics",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Session diagnostics, discovery links, and build-input contract metadata.",
  },
  {
    id: "spike",
    pathPattern: "/spike",
    workspace: "operations",
    label: "Integration Spike (M1)",
    navGroup: "Verification Harness",
    showInSidebar: true,
    allowReturnTo: true,
    summary: "Preserved FE-PR03 real-HTTP diagnostic harness for M1 regression coverage.",
  },
]);

/**
 * Planned M3 business feature routes owned by Agent B.
 * Kept strictly separate from IMPLEMENTED_ROUTES so unimplemented features are never
 * presented as working pages or accepted as ReturnTo destinations.
 */
export const PLANNED_FEATURE_ROUTES: readonly PlannedFeatureRouteDef[] = Object.freeze([
  {
    id: "operations-audit",
    pathPattern: "/operations/audit",
    workspace: "operations",
    label: "Audit Events",
    navGroup: "Governance & Admin",
    targetWorkPackage: "FE-PR12",
    owner: "Agent B",
    requiredCapabilities: [{ service: "management", anyOf: ["audit"] }],
    summary: "Subject-scoped persisted audit event query.",
  },
  {
    id: "operations-identity",
    pathPattern: "/operations/identity",
    workspace: "operations",
    label: "Identity Administration",
    navGroup: "Governance & Admin",
    targetWorkPackage: "FE-PR13",
    owner: "Agent B",
    requiredCapabilities: [],
    summary: "Tenant user administration (requires identity.users.* and WP D closure).",
  },
]);

export type RouteMatchResult =
  | {
      readonly kind: "implemented";
      readonly route: ImplementedRouteDef;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "planned";
      readonly route: PlannedFeatureRouteDef;
      readonly params: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "not_found";
      readonly pathname: string;
    };

function splitStrictPathSegments(pathname: string): string[] | null {
  if (!pathname.startsWith("/") || pathname.includes("//")) {
    return null;
  }
  if (pathname === "/") {
    return [];
  }
  const segments = pathname.slice(1).split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return null;
    }
  }
  return segments;
}

const SAFE_ROUTE_PARAM_NAME = /^[a-z][A-Za-z0-9]{0,31}$/;
const RESERVED_ROUTE_PARAM_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

/**
 * Explicit registry of dynamic route parameter validators (Map avoids prototype lookups).
 * Only parameter names justified by actual implemented/planned routes are registered;
 * any unregistered dynamic parameter fails closed.
 */
export const ROUTE_PARAM_VALIDATORS: ReadonlyMap<string, (segment: string) => boolean> = new Map<
  string,
  (segment: string) => boolean
>([
  ...["datasetId", "datasetVersion", "builderVersion", "buildJobId", "recipeId", "recipeVersion", "trainingJobId", "bindingId"].map((name) => [
    name,
    (segment: string): boolean => {
      try {
        assertValidDatasetKey(segment);
        return true;
      } catch {
        return false;
      }
    },
  ] as const),
  ["deploymentId", (segment: string) => {
    if (segment === "endpoints" || segment === "new") return false;
    try {
      assertValidDatasetKey(segment);
      return true;
    } catch {
      return false;
    }
  }],
  ["builderId", (segment: string): boolean => {
    try {
      assertValidResourceIdentifier(segment, "Builder ID");
      return true;
    } catch {
      return false;
    }
  }],
  [
    "endpointId",
    (segment: string): boolean => {
      try {
        assertValidEndpointId(segment);
        return true;
      } catch {
        return false;
      }
    },
  ],
  [
    "jobId",
    (segment: string): boolean => {
      try {
        assertValidResourceIdentifier(segment, "jobId");
        return true;
      } catch {
        return false;
      }
    },
  ],
  [
    "snapshotId",
    (segment: string): boolean => {
      try {
        assertValidResourceIdentifier(segment, "snapshotId");
        return true;
      } catch {
        return false;
      }
    },
  ],
]);

export function matchPathPattern(
  pattern: string,
  pathname: string,
): Readonly<Record<string, string>> | null {
  const hasParams = pattern.includes(":");
  if (!hasParams && pattern === pathname) {
    return Object.freeze({});
  }
  const patternParts = splitStrictPathSegments(pattern);
  const pathParts = splitStrictPathSegments(pathname);
  if (!patternParts || !pathParts || patternParts.length !== pathParts.length) {
    return null;
  }
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  const seenParamNames = new Set<string>();

  for (let i = 0; i < patternParts.length; i += 1) {
    const pSeg = patternParts[i]!;
    const actualSeg = pathParts[i]!;
    if (pSeg.startsWith(":")) {
      const paramName = pSeg.slice(1);
      if (
        !paramName ||
        !SAFE_ROUTE_PARAM_NAME.test(paramName) ||
        RESERVED_ROUTE_PARAM_NAMES.has(paramName) ||
        seenParamNames.has(paramName) ||
        actualSeg.startsWith(":")
      ) {
        return null;
      }
      const validator = ROUTE_PARAM_VALIDATORS.get(paramName);
      if (!validator || !validator(actualSeg)) {
        return null;
      }
      seenParamNames.add(paramName);
      params[paramName] = actualSeg;
    } else if (pSeg.includes(":") || pSeg !== actualSeg) {
      return null;
    }
  }
  return Object.freeze(params);
}

/** Normalize a browser pathname by stripping at most one trailing slash (except root '/'). */
export function normalizeRoutePath(rawPathname: string): string {
  if (!rawPathname || rawPathname === "/") {
    return "/";
  }
  if (rawPathname.includes("//")) {
    return rawPathname;
  }
  return rawPathname.length > 1 && rawPathname.endsWith("/")
    ? rawPathname.slice(0, -1)
    : rawPathname;
}

/** Match a pathname strictly against implemented routes first, then planned M3 routes, else not_found. */
export function matchApplicationRoute(rawPathname: string): RouteMatchResult {
  const pathname = normalizeRoutePath(rawPathname);
  for (const route of IMPLEMENTED_ROUTES) {
    const params = matchPathPattern(route.pathPattern, pathname);
    if (params !== null) {
      return { kind: "implemented", route, params };
    }
  }
  for (const planned of PLANNED_FEATURE_ROUTES) {
    const params = matchPathPattern(planned.pathPattern, pathname);
    if (params !== null) {
      return { kind: "planned", route: planned, params };
    }
  }
  return { kind: "not_found", pathname };
}

/**
 * Derived static UI routes explicitly eligible for ReturnTo and post-logout retention.
 * Computed directly from `IMPLEMENTED_ROUTES` so no duplicate static route list is maintained.
 */
export const RETURN_TO_STATIC_ROUTES: readonly string[] = Object.freeze(
  IMPLEMENTED_ROUTES.filter(
    (route) => route.allowReturnTo && !route.pathPattern.includes(":"),
  ).map((route) => route.pathPattern),
);

/**
 * Match an exact (non-normalized) pathname against `IMPLEMENTED_ROUTES` in authoritative
 * route-precedence order, then enforce its explicit `allowReturnTo` policy.
 * Matching first ensures a higher-precedence route with `allowReturnTo: false` cannot fall
 * through to a broader parameterized pattern, while preserving strict trailing-slash rejection
 * and excluding planned or unknown routes.
 */
export function matchReturnToRoute(exactPathname: string): ImplementedRouteDef | null {
  for (const route of IMPLEMENTED_ROUTES) {
    if (matchPathPattern(route.pathPattern, exactPathname) !== null) {
      return route.allowReturnTo ? route : null;
    }
  }
  return null;
}

export interface BreadcrumbItem {
  readonly label: string;
  readonly to: string | null;
}

export function buildBreadcrumbs(match: RouteMatchResult): readonly BreadcrumbItem[] {
  if (match.kind === "not_found") {
    return Object.freeze([
      { label: "Platform", to: "/studio" },
      { label: "Page Not Found", to: null },
    ]);
  }

  const workspace = getWorkspaceById(match.route.workspace);
  if (match.kind === "planned") {
    return Object.freeze([
      { label: workspace.label, to: workspace.defaultPath },
      { label: match.route.label, to: null },
    ]);
  }

  if (match.route.id === "root" || match.route.id === "studio-overview") {
    return Object.freeze([
      { label: workspace.label, to: null },
      { label: "Overview", to: null },
    ]);
  }

  if (match.route.id === "studio-ingestion-job-detail") {
    const jobId = match.params["jobId"] ?? "unknown";
    return Object.freeze([
      { label: workspace.label, to: "/studio" },
      { label: "Ingestion Jobs", to: "/studio/ingestion/jobs" },
      { label: jobId, to: null },
    ]);
  }

  if (match.route.id === "studio-snapshot-detail") {
    const snapshotId = match.params["snapshotId"] ?? "unknown";
    return Object.freeze([
      { label: workspace.label, to: "/studio" },
      { label: "Raw Snapshots", to: "/studio/snapshots" },
      { label: snapshotId, to: null },
    ]);
  }

  if (match.route.id === "studio-model-binding") {
    const bindingId = match.params["bindingId"] ?? "unknown";
    return Object.freeze([
      { label: workspace.label, to: "/studio" },
      { label: "Model Registry", to: "/studio/models" },
      { label: bindingId, to: null },
    ]);
  }

  if (match.route.id === "portal-catalog") {
    return Object.freeze([
      { label: workspace.label, to: null },
      { label: "Service Catalog", to: null },
    ]);
  }

  if (match.route.id === "portal-endpoint-detail") {
    const endpointId = match.params["endpointId"] ?? "unknown";
    return Object.freeze([
      { label: workspace.label, to: "/portal" },
      { label: "Service Catalog", to: "/portal" },
      { label: endpointId, to: null },
    ]);
  }

  if (match.route.id === "portal-endpoint-playground") {
    const endpointId = match.params["endpointId"] ?? "unknown";
    return Object.freeze([
      { label: workspace.label, to: "/portal" },
      { label: "Service Catalog", to: "/portal" },
      { label: endpointId, to: `/portal/endpoints/${endpointId}` },
      { label: "Playground", to: null },
    ]);
  }

  return Object.freeze([
    { label: workspace.label, to: workspace.defaultPath },
    { label: match.route.label, to: null },
  ]);
}
