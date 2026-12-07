/**
 * Compatibility re-export of the authoritative route contract (`shared/navigation/routeContract.ts`).
 *
 * Preserves existing `app/routeRegistry` imports while keeping the authoritative route
 * inventory and matching contract dependency-safe for shared modules.
 */

export {
  buildBreadcrumbs,
  getWorkspaceById,
  IMPLEMENTED_ROUTES,
  matchApplicationRoute,
  matchPathPattern,
  matchReturnToRoute,
  normalizeRoutePath,
  PLANNED_FEATURE_ROUTES,
  RETURN_TO_STATIC_ROUTES,
  ROUTE_PARAM_VALIDATORS,
  WORKSPACES,
  type BreadcrumbItem,
  type CapabilityRequirement,
  type ImplementedRouteDef,
  type ImplementedRouteId,
  type PlannedFeatureRouteDef,
  type RouteMatchResult,
  type WorkspaceDefinition,
  type WorkspaceId,
} from "../shared/navigation/routeContract";
