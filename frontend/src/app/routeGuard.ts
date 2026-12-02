/**
 * Capability-aware navigation and direct-route access evaluation (FE04-T03).
 *
 * Uses independently discovered Management and Prediction Gateway capabilities
 * (`GET /mgmt/api/v1/platform/capabilities` and `GET /gateway/api/v1/platform/capabilities`).
 * Never infers backend permissions from display role names or string-transformed Identity
 * permissions. Frontend guards are UX presentation boundaries; backend authorization remains
 * authoritative on every request.
 */

import type { ServiceKey } from "../api/config";
import type { CapabilityLoadState } from "../shared/capabilities/capabilities";
import type { ApiFailure } from "../shared/errors/apiFailure";
import type { PredictionCapabilityGate } from "../shared/prediction/provenance";
import {
  WORKSPACES,
  type CapabilityRequirement,
  type ImplementedRouteDef,
  type WorkspaceId,
} from "./routeRegistry";

export interface DualCapabilityState {
  readonly management: CapabilityLoadState;
  readonly prediction: CapabilityLoadState;
}

export function hasServiceCapability(state: CapabilityLoadState, capabilityId: string): boolean {
  return state.status === "available" && state.items.some((item) => item.id === capabilityId);
}

export function derivePredictionCapabilityGate(
  state: CapabilityLoadState,
): PredictionCapabilityGate {
  if (state.status === "idle" || state.status === "loading") {
    return "loading";
  }
  if (state.status === "forbidden") {
    return "denied";
  }
  if (
    state.status === "unavailable" ||
    state.status === "unsupported" ||
    state.status === "invalid"
  ) {
    return "unavailable";
  }
  if (state.status === "empty") {
    return "missing";
  }
  return state.items.some((item) => item.id === "prediction") ? "available" : "missing";
}

export type RouteAccessDecision =
  | { readonly decision: "allow" }
  | { readonly decision: "loading"; readonly service: ServiceKey }
  | {
      readonly decision: "forbidden";
      readonly service: ServiceKey;
      readonly requiredCapabilities: readonly string[];
      readonly reason: string;
      readonly failure?: ApiFailure | undefined;
    }
  | {
      readonly decision: "unavailable";
      readonly service: ServiceKey;
      readonly optionalProfile: boolean;
      readonly reason: string;
      readonly failure: ApiFailure;
    }
  | {
      readonly decision: "invalid";
      readonly service: ServiceKey;
      readonly reason: string;
      readonly failure: ApiFailure;
    };

function evaluateRequirement(
  req: CapabilityRequirement,
  state: CapabilityLoadState,
): RouteAccessDecision {
  const serviceLabel = req.service === "management" ? "Management API" : "Prediction Gateway";

  if (state.status === "idle" || state.status === "loading") {
    return { decision: "loading", service: req.service };
  }
  if (state.status === "unavailable" || state.status === "unsupported") {
    return {
      decision: "unavailable",
      service: req.service,
      optionalProfile: Boolean(req.optionalProfile),
      reason:
        state.status === "unsupported"
          ? `${serviceLabel} does not mount this capability on the current deployment profile.`
          : `${serviceLabel} capability discovery is temporarily unavailable.`,
      failure: state.failure,
    };
  }
  if (state.status === "invalid") {
    return {
      decision: "invalid",
      service: req.service,
      reason: `${serviceLabel} returned an invalid capability discovery response; access is blocked fail-closed.`,
      failure: state.failure,
    };
  }
  if (state.status === "forbidden") {
    return {
      decision: "forbidden",
      service: req.service,
      requiredCapabilities: req.anyOf,
      reason: `${serviceLabel} denied capability discovery for the current account.`,
      failure: state.failure,
    };
  }
  if (state.status === "empty") {
    return {
      decision: "forbidden",
      service: req.service,
      requiredCapabilities: req.anyOf,
      reason: `This account has no granted ${serviceLabel} capabilities matching this route (${req.anyOf.join(" or ")}).`,
    };
  }

  const satisfied = req.anyOf.some((capId) => hasServiceCapability(state, capId));
  if (!satisfied) {
    return {
      decision: "forbidden",
      service: req.service,
      requiredCapabilities: req.anyOf,
      reason: `Required ${serviceLabel} capability (${req.anyOf.join(" or ")}) was not advertised for this account.`,
    };
  }

  return { decision: "allow" };
}

/**
 * Evaluate whether an authenticated principal should be granted access to an implemented route
 * based on live independent Management and Prediction Gateway capability discovery.
 */
export function evaluateRouteAccess(
  route: ImplementedRouteDef,
  capabilities: DualCapabilityState,
): RouteAccessDecision {
  const requirements = route.requiredCapabilities;
  if (!requirements || requirements.length === 0) {
    return { decision: "allow" };
  }

  for (const req of requirements) {
    const serviceState = capabilities[req.service];
    const outcome = evaluateRequirement(req, serviceState);
    if (outcome.decision !== "allow") {
      return outcome;
    }
  }
  return { decision: "allow" };
}

export type WorkspaceStatusBadge =
  | "authorized"
  | "loading"
  | "empty"
  | "forbidden"
  | "unavailable"
  | "invalid";

export interface WorkspaceAvailability {
  readonly id: WorkspaceId;
  readonly status: WorkspaceStatusBadge;
  readonly capabilityCount: number;
  readonly accessible: boolean;
  readonly reason: string;
}

/**
 * Compute independent workspace availability without letting a failure or empty list on one
 * service disable authorized navigation in another workspace (e.g. prediction-only users).
 */
export function evaluateWorkspaceAvailability(
  capabilities: DualCapabilityState,
): readonly WorkspaceAvailability[] {
  return WORKSPACES.map((ws) => {
    if (ws.id === "operations") {
      // Platform Operations status/diagnostics stays accessible to any authenticated user
      // to inspect service discovery, health, and capability states.
      const mgmtCount =
        capabilities.management.status === "available" ? capabilities.management.items.length : 0;
      const gwCount =
        capabilities.prediction.status === "available" ? capabilities.prediction.items.length : 0;
      return {
        id: ws.id,
        status: "authorized",
        capabilityCount: mgmtCount + gwCount,
        accessible: true,
        reason: "Platform status and diagnostics are available for this session.",
      };
    }

    const serviceLabel = ws.id === "portal" ? "Prediction Gateway" : "Management API";
    const state = ws.id === "portal" ? capabilities.prediction : capabilities.management;
    if (state.status === "idle" || state.status === "loading") {
      return {
        id: ws.id,
        status: "loading",
        capabilityCount: 0,
        accessible: true,
        reason: `Loading ${serviceLabel} capability discovery.`,
      };
    }
    if (state.status === "available") {
      const hasPortalDiscovery =
        ws.id !== "portal" || hasServiceCapability(state, "prediction-discovery");
      return {
        id: ws.id,
        status: hasPortalDiscovery ? "authorized" : "empty",
        capabilityCount: state.items.length,
        accessible: hasPortalDiscovery,
        reason: hasPortalDiscovery
          ? `${ws.label} is authorized via ${serviceLabel} capability discovery.`
          : `${ws.label} requires the Prediction Gateway prediction-discovery capability.`,
      };
    }
    if (state.status === "empty") {
      return {
        id: ws.id,
        status: "empty",
        capabilityCount: 0,
        // Studio Overview remains reachable (showing truthful empty/restricted notices and
        // owner-based job visibility) while Portal requires prediction-discovery.
        accessible: ws.id === "studio",
        reason:
          ws.id === "studio"
            ? "No Management business capabilities advertised; Studio overview shows restricted notices and owner-visible jobs."
            : "This account has no granted Prediction Gateway capabilities.",
      };
    }
    if (state.status === "forbidden") {
      return {
        id: ws.id,
        status: "forbidden",
        capabilityCount: 0,
        accessible: false,
        reason: `${serviceLabel} denied capability discovery for this account.`,
      };
    }
    if (state.status === "unavailable" || state.status === "unsupported") {
      return {
        id: ws.id,
        status: "unavailable",
        capabilityCount: 0,
        accessible: false,
        reason: `${serviceLabel} capability discovery is temporarily unavailable.`,
      };
    }
    return {
      id: ws.id,
      status: "invalid",
      capabilityCount: 0,
      accessible: false,
      reason: `${serviceLabel} returned an invalid capability discovery response; workspace is blocked fail-closed.`,
    };
  });
}

/**
 * Determine whether a sidebar navigation item should be shown as enabled, hidden, or muted
 * based on current capability discovery without fabricating unauthorized access.
 */
export function canNavigateSidebarRoute(
  route: ImplementedRouteDef,
  capabilities: DualCapabilityState,
): boolean {
  const decision = evaluateRouteAccess(route, capabilities);
  return decision.decision === "allow" || decision.decision === "loading";
}
