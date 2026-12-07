/**
 * Pure capability-aware Quick Action selection and formatting helpers for Lifecycle Home (UX-PR03).
 *
 * Resolves all destinations strictly from `IMPLEMENTED_ROUTES` and evaluates access exclusively
 * through authoritative `evaluateRouteAccess()` (zero duplicated paths or permission mappings).
 * Never infers user roles or claims optional Data Catalog is disabled solely from missing capability.
 */

import { evaluateRouteAccess, type DualCapabilityState } from "../../app/routeGuard";
import { hasCapabilityGrant } from "../../shared/capabilities/capabilities";
import {
  IMPLEMENTED_ROUTES,
  type ImplementedRouteDef,
  type ImplementedRouteId,
} from "../../shared/navigation/routeContract";
import type { NavIconId } from "../../shared/ui/shellNavigation";

export interface OverviewQuickAction {
  readonly id: string;
  readonly routeId: ImplementedRouteId;
  readonly to: string;
  readonly title: string;
  readonly description: string;
  readonly icon: NavIconId;
  readonly accessNote?: string | undefined;
}

export interface OverviewQuickActionSelection {
  readonly loading: boolean;
  readonly actions: readonly OverviewQuickAction[];
  readonly contextualNotice: string | null;
}

const MAX_QUICK_ACTIONS = 4;

function getRoute(id: ImplementedRouteId): ImplementedRouteDef {
  const found = IMPLEMENTED_ROUTES.find((route) => route.id === id);
  if (!found) {
    throw new Error(`Authoritative route '${id}' is not registered in IMPLEMENTED_ROUTES`);
  }
  return found;
}

function isRouteAllowed(id: ImplementedRouteId, capabilities: DualCapabilityState): boolean {
  return evaluateRouteAccess(getRoute(id), capabilities).decision === "allow";
}

function buildAction(
  id: string,
  routeId: ImplementedRouteId,
  title: string,
  description: string,
  icon: NavIconId,
  accessNote?: string,
): OverviewQuickAction {
  const route = getRoute(routeId);
  return {
    id,
    routeId,
    to: route.pathPattern,
    title,
    description,
    icon,
    ...(accessNote ? { accessNote } : {}),
  };
}

/**
 * Format a Unix-seconds timestamp as an authoritative UTC ISO-8601 string.
 * Preserves valid unusual values (including Unix epoch `0`). Never fabricates dates.
 */
export function formatOverviewUtcTimestamp(unixSeconds: unknown): string {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return "Unavailable";
  }
  const date = new Date(unixSeconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "Unavailable";
}

/**
 * Deterministically select up to four legitimate, navigation-only Quick Actions from live
 * Management and Prediction Gateway capability evidence.
 *
 * Domain priority:
 * 1. Data exploration (Catalog -> Approved Sources fallback -> Ingestion Jobs)
 * 2. Dataset preparation / inspection (Dataset Builders -> read-only Datasets)
 * 3. Model development (Training Recipes -> owner-visible Training Jobs)
 * 4. Governance, delivery, assigned services, and operations
 */
export function selectOverviewQuickActions(
  capabilities: DualCapabilityState,
  permissions: readonly string[] = [],
): OverviewQuickActionSelection {
  const mgmtStatus = capabilities.management.status;
  const predStatus = capabilities.prediction.status;
  const mgmtLoading = mgmtStatus === "idle" || mgmtStatus === "loading";
  const predLoading = predStatus === "idle" || predStatus === "loading";

  if (mgmtLoading && predLoading) {
    return {
      loading: true,
      actions: [],
      contextualNotice: null,
    };
  }

  const mgmtHealthy = mgmtStatus === "available" || mgmtStatus === "empty";
  const mgmtDegraded =
    mgmtStatus === "unavailable" || mgmtStatus === "unsupported" || mgmtStatus === "invalid";
  const predDegraded =
    predStatus === "unavailable" || predStatus === "unsupported" || predStatus === "invalid";

  // Domain 1: Data exploration / Optional Catalog entry & Approved Sources fallback (UX03-T04)
  let domain1: OverviewQuickAction | null = null;
  const catalogDecision = evaluateRouteAccess(getRoute("studio-catalog"), capabilities);
  const sourcesAllowed = isRouteAllowed("studio-sources", capabilities);
  const ingestionJobsAllowed = isRouteAllowed("studio-ingestion-jobs", capabilities);

  if (catalogDecision.decision === "allow") {
    domain1 = buildAction(
      "explore-data",
      "studio-catalog",
      "Explore data",
      "Browse governed catalog tables, schemas, and column metadata.",
      "database",
    );
  } else if (sourcesAllowed) {
    let fallbackDescription = "Inspect approved data sources and ingestion versions.";
    let fallbackNote: string | undefined;
    if (mgmtStatus === "available") {
      fallbackNote = hasCapabilityGrant("catalog", permissions)
        ? "Data Catalog is not currently advertised for this workspace."
        : "Data Catalog is not currently advertised for this account.";
    } else if (catalogDecision.decision === "unavailable" && catalogDecision.optionalProfile) {
      fallbackNote = "Optional Data Catalog profile is not mounted on this deployment.";
    }
    if (fallbackNote) {
      fallbackDescription = `${fallbackNote} Inspect approved sources instead.`;
    }
    domain1 = buildAction(
      "browse-sources",
      "studio-sources",
      "Browse approved sources",
      fallbackDescription,
      "source",
      fallbackNote,
    );
  } else if (ingestionJobsAllowed) {
    domain1 = buildAction(
      "browse-ingestion-jobs",
      "studio-ingestion-jobs",
      "Browse ingestion jobs",
      "Inspect durable ingestion runs and published raw snapshots.",
      "ingestion",
    );
  }

  // Domain 2: Dataset preparation vs. read-only dataset inspection
  let domain2: OverviewQuickAction | null = null;
  if (isRouteAllowed("studio-builders", capabilities)) {
    domain2 = buildAction(
      "prepare-datasets",
      "studio-builders",
      "Prepare datasets",
      "Configure a dataset build from verified raw snapshots.",
      "builder",
    );
  } else if (isRouteAllowed("studio-datasets", capabilities)) {
    domain2 = buildAction(
      "browse-datasets",
      "studio-datasets",
      "Browse datasets",
      "Inspect accessible immutable dataset families and versions.",
      "dataset",
    );
  } else if (
    isRouteAllowed("studio-snapshots", capabilities) &&
    isRouteAllowed("studio-dataset-builds", capabilities)
  ) {
    domain2 = buildAction(
      "browse-build-jobs",
      "studio-dataset-builds",
      "Browse build jobs",
      "Inspect owner-visible dataset build job status.",
      "build-job",
    );
  }

  // Domain 3: Model training vs. owner-visible job observation
  let domain3: OverviewQuickAction | null = null;
  if (isRouteAllowed("studio-training-recipes", capabilities)) {
    domain3 = buildAction(
      "train-model",
      "studio-training-recipes",
      "Train a model",
      "Select an approved training recipe and immutable dataset version.",
      "recipe",
    );
  } else if (mgmtHealthy && isRouteAllowed("studio-training-jobs", capabilities)) {
    domain3 = buildAction(
      "observe-training-jobs",
      "studio-training-jobs",
      "Observe training jobs",
      "Inspect owner-visible training jobs and execution status.",
      "training-job",
    );
  }

  // Domain 4: Governance, delivery, assigned services, and operations
  const deliveryCandidates: OverviewQuickAction[] = [];
  if (isRouteAllowed("studio-models", capabilities)) {
    deliveryCandidates.push(
      buildAction(
        "review-models",
        "studio-models",
        "Review models",
        "Inspect evaluation evidence, contracts, and record approvals.",
        "model",
      ),
    );
  }
  if (isRouteAllowed("studio-deployments", capabilities)) {
    deliveryCandidates.push(
      buildAction(
        "manage-deployments",
        "studio-deployments",
        "Manage deployments",
        "Verify approved bindings and manage fixed-generation rollouts.",
        "deployment",
      ),
    );
  }
  if (isRouteAllowed("portal-catalog", capabilities)) {
    deliveryCandidates.push(
      buildAction(
        "browse-services",
        "portal-catalog",
        "Browse services",
        "Open Model Service Portal endpoints, contracts, and inference.",
        "service",
      ),
    );
  }

  const operationsAction = buildAction(
    "platform-status",
    "operations-status",
    "Platform status",
    "Inspect dual-service discovery, health probes, and capabilities.",
    "status",
  );

  // Assemble up to 4 distinct destinations without fabricating unauthorized entries.
  const selected: OverviewQuickAction[] = [];
  const seenRoutes = new Set<ImplementedRouteId>();
  const addIfNew = (action: OverviewQuickAction | null) => {
    if (!action || selected.length >= MAX_QUICK_ACTIONS || seenRoutes.has(action.routeId)) {
      return;
    }
    seenRoutes.add(action.routeId);
    selected.push(action);
  };

  // Prioritize delivery/governance/service entries first when the user has no upstream build/train
  // actions, while keeping natural lifecycle order when full Studio capabilities are present.
  const hasUpstreamAction = domain1 !== null || domain2 !== null || (domain3 !== null && domain3.routeId === "studio-training-recipes");
  if (hasUpstreamAction) {
    addIfNew(domain1);
    addIfNew(domain2);
    addIfNew(domain3);
    for (const candidate of deliveryCandidates) {
      addIfNew(candidate);
    }
  } else {
    for (const candidate of deliveryCandidates) {
      addIfNew(candidate);
    }
    addIfNew(domain1);
    addIfNew(domain2);
    addIfNew(domain3);
  }

  // Include Platform Status when fewer than 4 actions are present and either no business actions
  // are available, services are degraded, or the account has fewer than 3 task actions.
  if (
    selected.length < MAX_QUICK_ACTIONS &&
    (mgmtDegraded || predDegraded || selected.length <= 2)
  ) {
    addIfNew(operationsAction);
  }

  let contextualNotice: string | null = null;
  if (mgmtDegraded && predDegraded) {
    contextualNotice =
      "Management API and Prediction Gateway capability discovery are currently unavailable. Inspect Platform Status for diagnostics.";
  } else if (mgmtDegraded) {
    contextualNotice =
      "Management API capability discovery is currently unavailable; independently authorized Services and Operations routes remain accessible.";
  } else if (predDegraded) {
    contextualNotice =
      "Prediction Gateway capability discovery is currently unavailable; authorized Management Studio workflows remain accessible.";
  } else if (mgmtLoading || predLoading) {
    contextualNotice = "Checking remaining service capabilities...";
  } else if (
    catalogDecision.decision === "forbidden" &&
    !sourcesAllowed &&
    mgmtStatus === "available" &&
    hasCapabilityGrant("catalog", permissions)
  ) {
    contextualNotice =
      "Data Catalog is not currently advertised for this workspace; direct verification is available on the Data Catalog route.";
  }

  return {
    loading: false,
    actions: selected,
    contextualNotice,
  };
}
