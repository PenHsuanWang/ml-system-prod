/**
 * Capability discovery validation and independent service state interpretation (FE02-T08).
 *
 * Security & contract rules:
 * - Uses generated Capability DTOs without inventing duplicate handwritten shapes.
 * - Validates every advertised capability URL against its service boundary.
 * - Never auto-executes POST capabilities or unknown capability IDs.
 * - Preserves distinction between exposed proxy API routes (/api/v1/*) and intentionally
 *   unexposed operational paths (such as /metrics).
 */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
  type ServiceKey,
} from "../../api/config";
import type { components as ManagementComponents } from "../../api/generated/management";
import { resolveAdvertisedUrl, UrlResolutionError } from "../../api/transport/urlResolver";
import type { ApiFailure } from "../errors/apiFailure";

export type RawCapabilityItem = ManagementComponents["schemas"]["Capability"];

// Entry-point grants in src/api/ml_platform.py. Discovery can still contain the
// previous grants after a principal refresh. The server authorizes each request.
const CAPABILITY_GRANTS = new Map<string, readonly string[]>([
  ["catalog", ["ml:catalog:read"]],
  ["source-management", ["ml:source:manage"]],
  ["ingestion-submit", ["ml:ingest"]],
  ["snapshot-read", ["ml:ingest", "ml:ingestion:read", "ml:ingestion:operate"]],
  ["dataset-build", ["ml:dataset:manage"]],
  ["dataset-read", ["ml:train", "ml:dataset:read"]],
  ["training", ["ml:train"]],
  ["deployment-submit", ["ml:deploy"]],
  ["model-registry", ["ml:model:read"]],
  ["deployment-read", ["ml:deploy", "ml:deployment:read"]],
  ["audit", ["ml:operate"]],
  ["metrics", ["ml:operate"]],
  ["prediction-discovery", ["ml:predict"]],
  ["prediction", ["ml:predict"]],
]);

export const KNOWN_CAPABILITY_IDS = Object.freeze(new Set(CAPABILITY_GRANTS.keys()));

export function hasCapabilityGrant(id: string, permissions: readonly string[]): boolean {
  const grants = CAPABILITY_GRANTS.get(id);
  return !!grants && permissions.some(permission => grants.includes(permission.replaceAll(".", ":")));
}

export interface ValidatedCapability {
  readonly id: string;
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly description: string;
  readonly known: boolean;
  /** True only when the path is under the service's proxied /api/v1/ boundary. */
  readonly exposedInProxy: boolean;
}

export type CapabilityLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "available"; readonly items: readonly ValidatedCapability[]; readonly requestId: string | null }
  | { readonly status: "empty"; readonly items: readonly []; readonly requestId: string | null }
  | { readonly status: "forbidden"; readonly failure: ApiFailure }
  | { readonly status: "unavailable"; readonly failure: ApiFailure }
  | { readonly status: "unsupported"; readonly failure: ApiFailure }
  | { readonly status: "invalid"; readonly failure: ApiFailure };

export function validateCapabilitiesResponse(
  service: ServiceKey,
  rawItems: readonly RawCapabilityItem[],
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): readonly ValidatedCapability[] {
  if (!Array.isArray(rawItems)) {
    throw new UrlResolutionError("INVALID_CAPABILITIES", "Capabilities items must be an array");
  }
  const servicePrefix = config[service].prefix;
  const proxiedApiPrefix = `${servicePrefix}/api/v1/`;

  return Object.freeze(
    rawItems.map((item) => {
      if (
        typeof item !== "object" ||
        item === null ||
        typeof item.id !== "string" ||
        !item.id ||
        (item.method !== "GET" && item.method !== "POST") ||
        typeof item.url !== "string" ||
        typeof item.description !== "string"
      ) {
        throw new UrlResolutionError(
          "INVALID_CAPABILITY_ITEM",
          "Capability entry is missing required fields",
        );
      }

      // Strictly enforce service boundary (no cross-service URLs in capability lists).
      const safeUrl = resolveAdvertisedUrl(service, item.url, config, origin, {
        allowTrustedIdentity: false,
      });

      return Object.freeze({
        id: item.id,
        method: item.method,
        url: safeUrl,
        description: item.description,
        known: KNOWN_CAPABILITY_IDS.has(item.id),
        exposedInProxy: safeUrl.startsWith(proxiedApiPrefix),
      });
    }),
  );
}

/** Map a normalized ApiFailure for a capability query to its distinct UI state. */
export function classifyCapabilityFailure(failure: ApiFailure): CapabilityLoadState {
  if (failure.status === 403) {
    return { status: "forbidden", failure };
  }
  if (failure.status === 404) {
    return { status: "unsupported", failure };
  }
  if (
    failure.status === 503 ||
    failure.status === 504 ||
    failure.status === 502 ||
    failure.status === 429 ||
    failure.outcome === "unavailable"
  ) {
    return { status: "unavailable", failure };
  }
  return { status: "invalid", failure };
}
