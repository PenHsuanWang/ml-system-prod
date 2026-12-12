/**
 * Presentation-only shell navigation metadata keyed by authoritative route IDs (UX02-T04 / T05).
 *
 * Strictly delegates route paths, capability requirements, workspace membership, and URL matching
 * to `shared/navigation/routeContract.ts`. Never duplicates routes, capability checks, or URL parsers.
 */

import {
  buildBreadcrumbs,
  getWorkspaceById,
  IMPLEMENTED_ROUTES,
  type BreadcrumbItem,
  type ImplementedRouteDef,
  type ImplementedRouteId,
  type RouteMatchResult,
  type WorkspaceId,
} from "../navigation/routeContract";

export type NavIconId =
  | "home"
  | "database"
  | "source"
  | "ingestion"
  | "snapshot"
  | "builder"
  | "build-job"
  | "dataset"
  | "recipe"
  | "training-job"
  | "model"
  | "deployment"
  | "service"
  | "status"
  | "diagnostics"
  | "spike";

export const WORKSPACE_HEADER_LABELS: Readonly<Record<WorkspaceId, string>> = Object.freeze({
  studio: "Studio",
  portal: "Services",
  operations: "Operations",
});

export interface SidebarItemPresentation {
  readonly label: string;
  readonly group: string;
  readonly groupOrder: number;
  readonly order: number;
  readonly icon: NavIconId;
  readonly secondary?: boolean;
}

const SIDEBAR_PRESENTATION: Readonly<Partial<Record<ImplementedRouteId, SidebarItemPresentation>>> =
  Object.freeze({
    // Studio
    "studio-overview": {
      label: "Home",
      group: "Workspace",
      groupOrder: 1,
      order: 1,
      icon: "home",
    },
    "studio-catalog": {
      label: "Data Catalog",
      group: "Data",
      groupOrder: 2,
      order: 1,
      icon: "database",
    },
    "studio-sources": {
      label: "Data Sources",
      group: "Data",
      groupOrder: 2,
      order: 2,
      icon: "source",
    },
    "studio-source-manager": {
      label: "Source Manager",
      group: "Data",
      groupOrder: 2,
      order: 2.5,
      icon: "source",
    },
    "studio-ingestion-jobs": {
      label: "Ingestion Jobs",
      group: "Data",
      groupOrder: 2,
      order: 3,
      icon: "ingestion",
    },
    "studio-snapshots": {
      label: "Raw Snapshots",
      group: "Data",
      groupOrder: 2,
      order: 4,
      icon: "snapshot",
    },
    // Approved Dataset operational sequence: Dataset Builders -> Build Jobs -> Datasets
    "studio-builders": {
      label: "Dataset Builders",
      group: "Datasets",
      groupOrder: 3,
      order: 1,
      icon: "builder",
    },
    "studio-dataset-builds": {
      label: "Build Jobs",
      group: "Datasets",
      groupOrder: 3,
      order: 2,
      icon: "build-job",
    },
    "studio-datasets": {
      label: "Datasets",
      group: "Datasets",
      groupOrder: 3,
      order: 3,
      icon: "dataset",
    },
    "studio-training-recipes": {
      label: "Training Recipes",
      group: "Model Development",
      groupOrder: 4,
      order: 1,
      icon: "recipe",
    },
    "studio-training-jobs": {
      label: "Training Jobs",
      group: "Model Development",
      groupOrder: 4,
      order: 2,
      icon: "training-job",
    },
    "studio-models": {
      label: "Model Registry",
      group: "Model Delivery",
      groupOrder: 5,
      order: 1,
      icon: "model",
    },
    "studio-deployments": {
      label: "Deployments",
      group: "Model Delivery",
      groupOrder: 5,
      order: 2,
      icon: "deployment",
    },

    // Services (Portal)
    "portal-catalog": {
      label: "Service Catalog",
      group: "Services",
      groupOrder: 1,
      order: 1,
      icon: "service",
    },

    // Operations
    "operations-status": {
      label: "Platform Status",
      group: "Operations",
      groupOrder: 1,
      order: 1,
      icon: "status",
    },
    diagnostics: {
      label: "Diagnostics",
      group: "Operations",
      groupOrder: 1,
      order: 2,
      icon: "diagnostics",
    },
    spike: {
      label: "Integration Spike (M1)",
      group: "Verification",
      groupOrder: 2,
      order: 1,
      icon: "spike",
      secondary: true,
    },
  });

export interface SidebarNavItem {
  readonly route: ImplementedRouteDef;
  readonly label: string;
  readonly group: string;
  readonly icon: NavIconId;
  readonly secondary: boolean;
}

export interface SidebarNavGroup {
  readonly name: string;
  readonly secondary: boolean;
  readonly items: readonly SidebarNavItem[];
}

/**
 * Derive ordered sidebar navigation groups directly from the authoritative `IMPLEMENTED_ROUTES`
 * for the active workspace using presentation metadata.
 */
export function buildSidebarNavGroups(workspace: WorkspaceId): readonly SidebarNavGroup[] {
  const routes = IMPLEMENTED_ROUTES.filter(
    (route) => route.workspace === workspace && route.showInSidebar,
  );

  const enriched = routes
    .map((route) => {
      const meta = SIDEBAR_PRESENTATION[route.id];
      return {
        route,
        label: meta?.label ?? route.label,
        group: meta?.group ?? route.navGroup,
        groupOrder: meta?.groupOrder ?? 99,
        order: meta?.order ?? 99,
        icon: meta?.icon ?? "status",
        secondary: Boolean(meta?.secondary),
      };
    })
    .sort((a, b) => a.groupOrder - b.groupOrder || a.order - b.order);

  const groups: SidebarNavGroup[] = [];
  for (const item of enriched) {
    const existing = groups.find((g) => g.name === item.group);
    const navItem: SidebarNavItem = {
      route: item.route,
      label: item.label,
      group: item.group,
      icon: item.icon,
      secondary: item.secondary,
    };
    if (existing) {
      (existing.items as SidebarNavItem[]).push(navItem);
    } else {
      groups.push({ name: item.group, secondary: item.secondary, items: [navItem] });
    }
  }
  return groups;
}

const ROUTE_TO_NAV_FAMILY: Readonly<Record<ImplementedRouteId, ImplementedRouteId>> = Object.freeze({
  root: "studio-overview",
  "studio-overview": "studio-overview",
  "studio-catalog": "studio-catalog",
  "studio-sources": "studio-sources",
  "studio-source-manager": "studio-source-manager",
  "studio-ingestion-jobs": "studio-ingestion-jobs",
  "studio-ingestion-job-detail": "studio-ingestion-jobs",
  "studio-snapshots": "studio-snapshots",
  "studio-snapshot-detail": "studio-snapshots",
  "studio-datasets": "studio-datasets",
  "studio-dataset-versions": "studio-datasets",
  "studio-dataset-version": "studio-datasets",
  "studio-builders": "studio-builders",
  "studio-builder-version": "studio-builders",
  "studio-dataset-builds": "studio-dataset-builds",
  "studio-dataset-build": "studio-dataset-builds",
  "studio-training-recipes": "studio-training-recipes",
  "studio-training-recipe": "studio-training-recipes",
  "studio-training-jobs": "studio-training-jobs",
  "studio-training-job": "studio-training-jobs",
  "studio-models": "studio-models",
  "studio-model-binding": "studio-models",
  "studio-deployments": "studio-deployments",
  "studio-deployment": "studio-deployments",
  "studio-deployment-new": "studio-deployments",
  "studio-deployment-endpoints": "studio-deployments",
  "studio-deployment-endpoint": "studio-deployments",
  "portal-catalog": "portal-catalog",
  "portal-endpoint-detail": "portal-catalog",
  "portal-endpoint-playground": "portal-catalog",
  "operations-status": "operations-status",
  diagnostics: "diagnostics",
  spike: "spike",
});

export interface ActiveSidebarMatch {
  readonly navRouteId: ImplementedRouteId;
  /** True when the matched route is the exact primary page for this sidebar link. */
  readonly isExact: boolean;
}

/**
 * Resolve which single sidebar item (if any) should be marked active based on the authoritative
 * `RouteMatchResult`. Never uses broad pathname prefix matching and never highlights on unknown
 * or planned routes.
 */
export function resolveActiveSidebarMatch(match: RouteMatchResult): ActiveSidebarMatch | null {
  if (match.kind !== "implemented") {
    return null;
  }
  const navRouteId = ROUTE_TO_NAV_FAMILY[match.route.id];
  const isExact =
    match.route.id === navRouteId ||
    (match.route.id === "root" && navRouteId === "studio-overview");
  return { navRouteId, isExact };
}

function getRoutePath(id: ImplementedRouteId): string {
  return IMPLEMENTED_ROUTES.find((r) => r.id === id)?.pathPattern ?? "/";
}

/**
 * Enrich authoritative `buildBreadcrumbs(match)` with verified resource-family parent links on
 * detail routes while preserving immutable resource identifiers and contract-derived destinations.
 */
export function buildShellBreadcrumbs(match: RouteMatchResult): readonly BreadcrumbItem[] {
  if (match.kind !== "implemented") {
    return buildBreadcrumbs(match);
  }

  const workspace = getWorkspaceById(match.route.workspace);
  const studioHome = getRoutePath("studio-overview");

  switch (match.route.id) {
    case "studio-dataset-versions": {
      const datasetId = match.params["datasetId"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Datasets", to: getRoutePath("studio-datasets") },
        { label: datasetId, to: null },
      ]);
    }
    case "studio-dataset-version": {
      const datasetId = match.params["datasetId"] ?? "unknown";
      const datasetVersion = match.params["datasetVersion"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Datasets", to: getRoutePath("studio-datasets") },
        { label: datasetId, to: `/studio/datasets/${datasetId}/versions` },
        { label: datasetVersion, to: null },
      ]);
    }
    case "studio-builder-version": {
      const builderId = match.params["builderId"] ?? "unknown";
      const builderVersion = match.params["builderVersion"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Dataset Builders", to: getRoutePath("studio-builders") },
        { label: `${builderId}@${builderVersion}`, to: null },
      ]);
    }
    case "studio-dataset-build": {
      const buildJobId = match.params["buildJobId"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Build Jobs", to: getRoutePath("studio-dataset-builds") },
        { label: buildJobId, to: null },
      ]);
    }
    case "studio-training-recipe": {
      const recipeId = match.params["recipeId"] ?? "unknown";
      const recipeVersion = match.params["recipeVersion"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Training Recipes", to: getRoutePath("studio-training-recipes") },
        { label: `${recipeId}@${recipeVersion}`, to: null },
      ]);
    }
    case "studio-training-job": {
      const trainingJobId = match.params["trainingJobId"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Training Jobs", to: getRoutePath("studio-training-jobs") },
        { label: trainingJobId, to: null },
      ]);
    }
    case "studio-deployment-new":
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Deployments", to: getRoutePath("studio-deployments") },
        { label: "New Rollout", to: null },
      ]);
    case "studio-deployment-endpoints":
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Deployments", to: getRoutePath("studio-deployments") },
        { label: "Logical Endpoints", to: null },
      ]);
    case "studio-deployment-endpoint": {
      const endpointId = match.params["endpointId"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Deployments", to: getRoutePath("studio-deployments") },
        { label: "Logical Endpoints", to: getRoutePath("studio-deployment-endpoints") },
        { label: endpointId, to: null },
      ]);
    }
    case "studio-deployment": {
      const deploymentId = match.params["deploymentId"] ?? "unknown";
      return Object.freeze([
        { label: workspace.label, to: studioHome },
        { label: "Deployments", to: getRoutePath("studio-deployments") },
        { label: deploymentId, to: null },
      ]);
    }
    default:
      return buildBreadcrumbs(match);
  }
}
