/**
 * Pure, deterministic default-entry workspace selection policy for post-login landing (UX02-T07).
 *
 * Applies ONLY to genuine default-entry sign-ins (where ReturnTo resolved to `/` with no explicit
 * deep-link destination). Defines a UX preference only; never modifies route authorization or
 * ReturnTo validation, and never treats unknown/unrecognized capabilities as Studio business access.
 */

import { IMPLEMENTED_ROUTES } from "../shared/navigation/routeContract";
import { hasServiceCapability, type DualCapabilityState } from "./routeGuard";

export type DefaultWorkspaceTarget = "/studio" | "/portal" | "/operations";

export type DefaultWorkspaceResolution =
  | { readonly status: "waiting" }
  | {
      readonly status: "resolved";
      readonly target: DefaultWorkspaceTarget;
      readonly reason: string;
    };

/**
 * Recognized Management Studio business capability IDs derived directly from authoritative
 * `IMPLEMENTED_ROUTES` requirements (no duplicate permission table).
 */
export const RECOGNIZED_STUDIO_BUSINESS_CAPABILITIES: ReadonlySet<string> = new Set(
  IMPLEMENTED_ROUTES.filter((route) => route.workspace === "studio")
    .flatMap((route) => route.requiredCapabilities ?? [])
    .filter((req) => req.service === "management")
    .flatMap((req) => req.anyOf),
);

function isSettled(status: DualCapabilityState["management"]["status"]): boolean {
  return status !== "idle" && status !== "loading";
}

function hasRecognizedStudioBusinessCapability(capabilities: DualCapabilityState): boolean {
  if (capabilities.management.status !== "available") {
    return false;
  }
  return capabilities.management.items.some(
    (item) => item.known && RECOGNIZED_STUDIO_BUSINESS_CAPABILITIES.has(item.id),
  );
}

/**
 * Resolve the one-time default landing workspace after a root-entry sign-in:
 * 1. Studio (`/studio`) when any recognized Management Studio business capability is verified.
 * 2. Services (`/portal`) when Management has no verified Studio business capability (or failed)
 *    and Prediction Gateway `prediction-discovery` is verified.
 * 3. Operations (`/operations`) once both services have settled with no verified Studio or
 *    Services business capability.
 */
export function resolveDefaultWorkspaceDestination(
  capabilities: DualCapabilityState,
): DefaultWorkspaceResolution {
  if (hasRecognizedStudioBusinessCapability(capabilities)) {
    return {
      status: "resolved",
      target: "/studio",
      reason: "Recognized Management Studio business capability verified.",
    };
  }

  if (!isSettled(capabilities.management.status)) {
    return { status: "waiting" };
  }

  if (hasServiceCapability(capabilities.prediction, "prediction-discovery")) {
    return {
      status: "resolved",
      target: "/portal",
      reason: "Prediction Gateway endpoint discovery verified.",
    };
  }

  if (!isSettled(capabilities.prediction.status)) {
    return { status: "waiting" };
  }

  return {
    status: "resolved",
    target: "/operations",
    reason:
      "No verified Studio business capability or Prediction discovery; opening Platform Operations diagnostics.",
  };
}
