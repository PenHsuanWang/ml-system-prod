/**
 * Domain-preserving immutable resource references and URL-safe, unverified navigation
 * context handoff helpers (FE05-T04).
 *
 * Preserves exact backend identity fields (snapshot_id + manifest_digest, dataset_id + version,
 * model binding + digests, etc.) without collapsing unrelated resources into a lossy universal
 * type. Treats every URL handoff parameter as unverified navigation intent requiring authorized
 * backend readback and compatibility revalidation before enabling submission.
 */

import type { PublicServicesConfig } from "../../api/config";
import { assertValidEndpointId, assertValidJobId } from "../../api/transport/urlResolver";
import { parseInternalLocation } from "../../app/router";
import { validateReturnTo } from "../auth/returnTo";

export const SAFE_RESOURCE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const SAFE_KEY128_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const SAFE_SHA256_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

// ---------------------------------------------------------------------------
// Domain-Preserving Immutable Resource References (verified against backend DTOs)
// ---------------------------------------------------------------------------

export interface SourceVersionRef {
  readonly kind: "source_version";
  readonly source_id: string;
  readonly source_version: string;
  readonly configuration_digest?: string | undefined;
}

export interface RawSnapshotRef {
  readonly kind: "raw_snapshot";
  readonly snapshot_id: string;
  readonly manifest_digest: string;
  readonly content_digest?: string | undefined;
}

export interface DatasetVersionRef {
  readonly kind: "dataset_version";
  readonly dataset_id: string;
  readonly version: string;
  readonly content_digest?: string | undefined;
}

export interface BuilderVersionRef {
  readonly kind: "builder_version";
  readonly builder_id: string;
  readonly builder_version: string;
}

export interface RecipeVersionRef {
  readonly kind: "recipe_version";
  readonly recipe_id: string;
  readonly recipe_version: string;
}

export interface ModelBindingRef {
  readonly kind: "model_binding";
  readonly binding_id: string;
  readonly registered_name?: string | undefined;
  readonly model_version?: string | undefined;
  readonly manifest_digest?: string | undefined;
  readonly binding_digest?: string | undefined;
}

export interface EvaluationResultRef {
  readonly kind: "evaluation_result";
  readonly evaluation_id: string;
  readonly model_binding_id: string;
  readonly report_digest: string;
}

export interface ApprovalRecordRef {
  readonly kind: "approval_record";
  readonly approval_id: string;
  readonly model_binding_id: string;
  readonly environment: "dev" | "staging" | "prod";
}

export interface PredictionEndpointRef {
  readonly kind: "prediction_endpoint";
  readonly endpoint_id: string;
  readonly generation?: number | undefined;
}

export type ResourceRef =
  | SourceVersionRef
  | RawSnapshotRef
  | DatasetVersionRef
  | BuilderVersionRef
  | RecipeVersionRef
  | ModelBindingRef
  | EvaluationResultRef
  | ApprovalRecordRef
  | PredictionEndpointRef;

/**
 * Validate an immutable resource reference according to backend identifier/digest rules.
 * Rejects reserved mutable alias `"latest"` for pinned dataset versions and validates
 * 64-char hex SHA-256 digests when required.
 */
export function isValidImmutableResourceRef(ref: ResourceRef): boolean {
  switch (ref.kind) {
    case "source_version":
      return (
        SAFE_KEY128_PATTERN.test(ref.source_id) &&
        SAFE_KEY128_PATTERN.test(ref.source_version) &&
        (ref.configuration_digest === undefined ||
          SAFE_SHA256_DIGEST_PATTERN.test(ref.configuration_digest))
      );
    case "raw_snapshot":
      return (
        SAFE_KEY128_PATTERN.test(ref.snapshot_id) &&
        SAFE_SHA256_DIGEST_PATTERN.test(ref.manifest_digest) &&
        (ref.content_digest === undefined || SAFE_SHA256_DIGEST_PATTERN.test(ref.content_digest))
      );
    case "dataset_version":
      return (
        SAFE_RESOURCE_KEY_PATTERN.test(ref.dataset_id) &&
        SAFE_RESOURCE_KEY_PATTERN.test(ref.version) &&
        ref.version !== "latest" &&
        (ref.content_digest === undefined || SAFE_SHA256_DIGEST_PATTERN.test(ref.content_digest))
      );
    case "builder_version":
      return (
        SAFE_KEY128_PATTERN.test(ref.builder_id) &&
        SAFE_RESOURCE_KEY_PATTERN.test(ref.builder_version)
      );
    case "recipe_version":
      return (
        SAFE_KEY128_PATTERN.test(ref.recipe_id) &&
        SAFE_RESOURCE_KEY_PATTERN.test(ref.recipe_version)
      );
    case "model_binding":
      return (
        SAFE_RESOURCE_KEY_PATTERN.test(ref.binding_id) &&
        (ref.manifest_digest === undefined ||
          SAFE_SHA256_DIGEST_PATTERN.test(ref.manifest_digest)) &&
        (ref.binding_digest === undefined || SAFE_SHA256_DIGEST_PATTERN.test(ref.binding_digest))
      );
    case "evaluation_result":
      return (
        SAFE_RESOURCE_KEY_PATTERN.test(ref.evaluation_id) &&
        SAFE_RESOURCE_KEY_PATTERN.test(ref.model_binding_id) &&
        SAFE_SHA256_DIGEST_PATTERN.test(ref.report_digest)
      );
    case "approval_record":
      return (
        SAFE_RESOURCE_KEY_PATTERN.test(ref.approval_id) &&
        SAFE_RESOURCE_KEY_PATTERN.test(ref.model_binding_id) &&
        (ref.environment === "dev" ||
          ref.environment === "staging" ||
          ref.environment === "prod")
      );
    case "prediction_endpoint":
      try {
        assertValidEndpointId(ref.endpoint_id);
        return ref.generation === undefined || (Number.isInteger(ref.generation) && ref.generation >= 1);
      } catch {
        return false;
      }
  }
}

/** Format an immutable resource reference concisely for UI display (zero secret fields). */
export function formatResourceRefSummary(ref: ResourceRef): string {
  switch (ref.kind) {
    case "source_version":
      return `source=${ref.source_id}@${ref.source_version}`;
    case "raw_snapshot":
      return `snapshot=${ref.snapshot_id} (manifest=${ref.manifest_digest.slice(0, 12)}…)`;
    case "dataset_version":
      return `dataset=${ref.dataset_id}@${ref.version}`;
    case "builder_version":
      return `builder=${ref.builder_id}@${ref.builder_version}`;
    case "recipe_version":
      return `recipe=${ref.recipe_id}@${ref.recipe_version}`;
    case "model_binding":
      return `binding=${ref.binding_id}`;
    case "evaluation_result":
      return `evaluation=${ref.evaluation_id} (binding=${ref.model_binding_id})`;
    case "approval_record":
      return `approval=${ref.approval_id} (${ref.environment})`;
    case "prediction_endpoint":
      return ref.generation !== undefined
        ? `endpoint=${ref.endpoint_id} (gen ${ref.generation})`
        : `endpoint=${ref.endpoint_id}`;
  }
}

// ---------------------------------------------------------------------------
// Unverified URL Context Parsing & Validated Context Handoff
// ---------------------------------------------------------------------------

export interface UnverifiedContextParams {
  readonly dataset: string | null;
  readonly job: string | null;
  readonly binding: string | null;
  readonly endpoint: string | null;
  readonly rejectedKeys: readonly string[];
  /** Always true: URL parameters represent unverified navigation intent requiring readback. */
  readonly requiresReadbackVerification: true;
}

function validateOptionalParam(
  raw: string | null,
  validator: (value: string) => boolean,
): { readonly value: string | null; readonly rejected: boolean } {
  if (raw === null || raw === "") {
    return { value: null, rejected: false };
  }
  return validator(raw) ? { value: raw, rejected: false } : { value: null, rejected: true };
}

/**
 * Parse and validate allowlisted non-sensitive URL query parameters (`dataset`, `job`,
 * `binding`, `endpoint`) strictly according to backend identifier contracts.
 * Returned values represent unverified navigation intent only.
 */
export function parseUnverifiedContextParams(search: string): UnverifiedContextParams {
  const params = new URLSearchParams(search);
  const rejectedKeys: string[] = [];

  const dataset = validateOptionalParam(
    params.get("dataset"),
    (v) => SAFE_RESOURCE_KEY_PATTERN.test(v) && v !== "latest",
  );
  if (dataset.rejected) rejectedKeys.push("dataset");

  const job = validateOptionalParam(params.get("job"), (v) => {
    try {
      assertValidJobId(v);
      return true;
    } catch {
      return false;
    }
  });
  if (job.rejected) rejectedKeys.push("job");

  const binding = validateOptionalParam(params.get("binding"), (v) =>
    SAFE_RESOURCE_KEY_PATTERN.test(v),
  );
  if (binding.rejected) rejectedKeys.push("binding");

  const endpoint = validateOptionalParam(params.get("endpoint"), (v) => {
    try {
      assertValidEndpointId(v);
      return true;
    } catch {
      return false;
    }
  });
  if (endpoint.rejected) rejectedKeys.push("endpoint");

  return {
    dataset: dataset.value,
    job: job.value,
    binding: binding.value,
    endpoint: endpoint.value,
    rejectedKeys: Object.freeze(rejectedKeys),
    requiresReadbackVerification: true,
  };
}

/** Build an updated SPA URL synchronizing or clearing the `job` query parameter cleanly. */
export function buildUpdatedJobSelectionUrl(
  pathname: string,
  search: string,
  jobId: string | null,
): string {
  const params = new URLSearchParams(search);
  if (jobId === null) {
    params.delete("job");
  } else {
    assertValidJobId(jobId);
    params.set("job", jobId);
  }
  const serialized = params.toString();
  return serialized ? `${pathname}?${serialized}` : pathname;
}

export interface HandoffQueryParams {
  readonly dataset?: string | undefined;
  readonly job?: string | undefined;
  readonly binding?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly section?: "overview" | "session" | "capabilities" | "resources" | "prediction" | "training" | undefined;
  readonly tab?: "management" | "prediction" | undefined;
}

export interface ContextHandoffDescriptor {
  readonly destinationUrl: string;
  readonly label: string;
  readonly requiresReadbackVerification: true;
  readonly autoExecutes: false;
}

/**
 * Construct a validated same-origin SPA handoff URL against `parseInternalLocation` and
 * `validateReturnTo` allowlists. Returns `null` if the destination or any parameter is
 * unsupported, unsafe, or unimplemented. Never executes the target operation automatically.
 */
export function buildValidatedHandoffUrl(params: {
  readonly destinationPath: string;
  readonly query?: HandoffQueryParams | undefined;
  readonly config?: PublicServicesConfig | undefined;
  readonly origin?: string | undefined;
}): string | null {
  const { destinationPath, query, config, origin } = params;
  const parsedPath = parseInternalLocation(destinationPath, origin);
  if (parsedPath.rejected || parsedPath.location.search !== "") {
    return null;
  }

  const searchParams = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) {
        if (k === "dataset" && v === "latest") {
          return null;
        }
        searchParams.set(k, v);
      }
    }
  }

  const serialized = searchParams.toString();
  const candidate = serialized
    ? `${parsedPath.location.pathname}?${serialized}`
    : parsedPath.location.pathname;

  return validateReturnTo(candidate, config, origin);
}

/**
 * Resolve the readback verification status of a URL-supplied handoff reference against an
 * authoritative backend read result. Detects missing/stale/incompatible resources fail-closed.
 */
export type HandoffVerificationState<TDetail> =
  | { readonly status: "none" }
  | { readonly status: "verifying" }
  | { readonly status: "verified"; readonly detail: TDetail }
  | { readonly status: "stale_or_missing"; readonly reason: string }
  | { readonly status: "incompatible"; readonly reason: string };

export function evaluateHandoffReadback<TDetail>(params: {
  readonly requestedId: string | null;
  readonly isPending: boolean;
  readonly detail: TDetail | null;
  readonly failureStatus: number | null;
  readonly checkCompatible?: ((detail: TDetail) => { readonly compatible: boolean; readonly reason?: string }) | undefined;
}): HandoffVerificationState<TDetail> {
  if (!params.requestedId) {
    return { status: "none" };
  }
  if (params.isPending) {
    return { status: "verifying" };
  }
  if (params.failureStatus === 404 || params.failureStatus === 403) {
    return {
      status: "stale_or_missing",
      reason:
        params.failureStatus === 404
          ? `Referenced resource '${params.requestedId}' was not found or is not visible under current tenant/owner authorization.`
          : `Access denied while verifying referenced resource '${params.requestedId}'.`,
    };
  }
  if (params.detail === null) {
    return {
      status: "stale_or_missing",
      reason: `Referenced resource '${params.requestedId}' could not be confirmed from authoritative backend state.`,
    };
  }
  if (params.checkCompatible) {
    const check = params.checkCompatible(params.detail);
    if (!check.compatible) {
      return {
        status: "incompatible",
        reason:
          check.reason ??
          `Referenced resource '${params.requestedId}' is not eligible for this operation.`,
      };
    }
  }
  return { status: "verified", detail: params.detail };
}
