/**
 * Domain-preserving immutable resource references, copyable reference serialization,
 * authoritative readback identity verification, and URL-safe unverified navigation
 * context handoff helpers (FE05-T04 / A2-FIX Findings 03 & 06).
 *
 * Preserves exact backend identity fields (snapshot_id + manifest_digest, dataset_id + version,
 * model binding + digests, etc.) without collapsing unrelated resources into a lossy universal
 * type. Treats every URL handoff parameter as unverified navigation intent requiring authorized
 * backend readback, exact identity verification, and compatibility revalidation before enabling
 * submission.
 */

import type { PublicServicesConfig } from "../../api/config";
import { assertValidEndpointId, assertValidJobId } from "../../api/transport/urlResolver";
import { validateReturnTo } from "../auth/returnTo";
import { buildSanitizedDiagnosticSummary } from "../diagnostics/diagnostics";
import type { ApiFailure } from "../errors/apiFailure";
import { parseInternalLocation } from "../navigation/internalLocation";

export const SAFE_RESOURCE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const SAFE_KEY128_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const SAFE_SHA256_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/;
const MAX_COPYABLE_HANDOFF_LENGTH = 1_536;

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
  readonly source_id?: string | undefined;
  readonly source_version?: string | undefined;
  readonly source_configuration_digest?: string | undefined;
}

/**
 * Minimal immutable snapshot identity required by `POST /api/v1/datasets/build-jobs`
 * (`SnapshotInput` excluding the Dataset Engineer-selected `role` field).
 */
export interface BuilderSnapshotInputRef {
  readonly snapshot_id: string;
  readonly manifest_digest: string;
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
 * 64-char hex SHA-256 digests when required or supplied.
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
        (ref.content_digest === undefined || SAFE_SHA256_DIGEST_PATTERN.test(ref.content_digest)) &&
        (ref.source_id === undefined || SAFE_KEY128_PATTERN.test(ref.source_id)) &&
        (ref.source_version === undefined || SAFE_KEY128_PATTERN.test(ref.source_version)) &&
        (ref.source_configuration_digest === undefined ||
          SAFE_SHA256_DIGEST_PATTERN.test(ref.source_configuration_digest))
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
        (ref.registered_name === undefined ||
          SAFE_MODEL_NAME_PATTERN.test(ref.registered_name)) &&
        (ref.model_version === undefined || SAFE_RESOURCE_KEY_PATTERN.test(ref.model_version)) &&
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
        return (
          ref.generation === undefined ||
          (Number.isInteger(ref.generation) && ref.generation >= 1)
        );
      } catch {
        return false;
      }
  }
}

/**
 * Format a compact human-readable display summary for on-screen presentation.
 * Intentionally abbreviates long digests for visual readability; NEVER use this for
 * exact copyable handoff references (use `formatCopyableResourceRef` instead).
 */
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

/**
 * Format a validated, untruncated, copyable immutable resource reference retaining ALL
 * required identity, version, generation, and full 64-char SHA-256 digest fields (Finding 06).
 *
 * Returns `null` if the reference fails `isValidImmutableResourceRef()`.
 */
export function formatCopyableResourceRef(ref: ResourceRef): string | null {
  if (!isValidImmutableResourceRef(ref)) {
    return null;
  }

  switch (ref.kind) {
    case "source_version":
      return [
        "kind=source_version",
        `source_id=${ref.source_id}`,
        `source_version=${ref.source_version}`,
        ref.configuration_digest ? `configuration_digest=${ref.configuration_digest}` : null,
      ]
        .filter(Boolean)
        .join(" ");
    case "raw_snapshot":
      return [
        "kind=raw_snapshot",
        `snapshot_id=${ref.snapshot_id}`,
        `manifest_digest=${ref.manifest_digest}`,
        ref.content_digest ? `content_digest=${ref.content_digest}` : null,
        ref.source_id ? `source_id=${ref.source_id}` : null,
        ref.source_version ? `source_version=${ref.source_version}` : null,
        ref.source_configuration_digest
          ? `source_configuration_digest=${ref.source_configuration_digest}`
          : null,
      ]
        .filter(Boolean)
        .join(" ");
    case "dataset_version":
      return [
        "kind=dataset_version",
        `dataset_id=${ref.dataset_id}`,
        `version=${ref.version}`,
        ref.content_digest ? `content_digest=${ref.content_digest}` : null,
      ]
        .filter(Boolean)
        .join(" ");
    case "builder_version":
      return `kind=builder_version builder_id=${ref.builder_id} builder_version=${ref.builder_version}`;
    case "recipe_version":
      return `kind=recipe_version recipe_id=${ref.recipe_id} recipe_version=${ref.recipe_version}`;
    case "model_binding":
      return [
        "kind=model_binding",
        `binding_id=${ref.binding_id}`,
        ref.registered_name ? `registered_name=${ref.registered_name}` : null,
        ref.model_version ? `model_version=${ref.model_version}` : null,
        ref.manifest_digest ? `manifest_digest=${ref.manifest_digest}` : null,
        ref.binding_digest ? `binding_digest=${ref.binding_digest}` : null,
      ]
        .filter(Boolean)
        .join(" ");
    case "evaluation_result":
      return `kind=evaluation_result evaluation_id=${ref.evaluation_id} model_binding_id=${ref.model_binding_id} report_digest=${ref.report_digest}`;
    case "approval_record":
      return `kind=approval_record approval_id=${ref.approval_id} model_binding_id=${ref.model_binding_id} environment=${ref.environment}`;
    case "prediction_endpoint":
      return [
        "kind=prediction_endpoint",
        `endpoint_id=${ref.endpoint_id}`,
        ref.generation !== undefined ? `generation=${ref.generation}` : null,
      ]
        .filter(Boolean)
        .join(" ");
  }
}

export interface CopyableRoleHandoffResult {
  readonly valid: boolean;
  readonly text: string | null;
  readonly invalidResourceCount: number;
}

/**
 * Build a validated, sanitized, bounded copyable handoff reference string preserving exact
 * untruncated immutable resource references (Finding 06). Never includes credentials,
 * raw request bodies, or internal infrastructure URLs.
 */
export function buildCopyableRoleHandoffText(params: {
  readonly targetRoleLabel: string;
  readonly resources: readonly ResourceRef[];
  readonly destinationUrl?: string | null | undefined;
  readonly operatorCliOnly?: boolean | undefined;
  readonly requestId?: string | null | undefined;
}): CopyableRoleHandoffResult {
  const formattedRefs: string[] = [];
  let invalidResourceCount = 0;

  for (const ref of params.resources) {
    const formatted = formatCopyableResourceRef(ref);
    if (formatted === null) {
      invalidResourceCount += 1;
    } else {
      formattedRefs.push(formatted);
    }
  }

  if (invalidResourceCount > 0) {
    return { valid: false, text: null, invalidResourceCount };
  }

  const sanitizedMeta = buildSanitizedDiagnosticSummary({
    operation: params.targetRoleLabel,
    requestId: params.requestId,
  });
  const safeRole = sanitizedMeta.fields["operation"] ?? "authorized_role";
  const safeDestination =
    !params.operatorCliOnly && params.destinationUrl
      ? validateReturnTo(params.destinationUrl)
      : null;

  const lines = [
    `handoff_role=${safeRole.includes(" ") ? `"${safeRole}"` : safeRole}`,
    ...formattedRefs,
    safeDestination ? `route=${safeDestination}` : null,
    params.operatorCliOnly ? "channel=operator_cli" : null,
    params.requestId ? `request_id=${sanitizedMeta.fields["request_id"]}` : null,
  ].filter((v): v is string => v !== null);

  const joined = lines.join("\n");
  if (joined.length > MAX_COPYABLE_HANDOFF_LENGTH) {
    return { valid: false, text: null, invalidResourceCount: 0 };
  }
  return { valid: true, text: joined, invalidResourceCount: 0 };
}

// ---------------------------------------------------------------------------
// Domain-Preserving Authoritative Readback Identity Verifiers (Finding 03)
// ---------------------------------------------------------------------------

export interface HandoffIdentityCheckResult {
  readonly matched: boolean;
  readonly reason?: string | undefined;
}

/**
 * Project a validated published `RawSnapshotRef` down to the minimal required Dataset Builder
 * input identity (`{ snapshot_id, manifest_digest }`). Explicitly omits optional diagnostic and
 * lineage metadata and never infers input roles (such as `"fdc"` or `"wafer"`).
 */
export function toBuilderSnapshotInputReference(
  ref: RawSnapshotRef,
): BuilderSnapshotInputRef | null {
  if (!isValidImmutableResourceRef(ref)) {
    return null;
  }
  return Object.freeze({
    snapshot_id: ref.snapshot_id,
    manifest_digest: ref.manifest_digest,
  });
}

export function verifyRawSnapshotIdentity(
  expected: RawSnapshotRef,
  actual: {
    readonly snapshot_id: string;
    readonly manifest_digest: string;
    readonly content_digest?: string | null | undefined;
    readonly source_id?: string | null | undefined;
    readonly source_version?: string | null | undefined;
    readonly source_configuration_digest?: string | null | undefined;
  },
): HandoffIdentityCheckResult {
  if (actual.snapshot_id !== expected.snapshot_id) {
    return {
      matched: false,
      reason: `Returned snapshot_id '${actual.snapshot_id}' does not match requested '${expected.snapshot_id}'.`,
    };
  }
  if (actual.manifest_digest !== expected.manifest_digest) {
    return {
      matched: false,
      reason: `Returned manifest_digest for snapshot '${expected.snapshot_id}' does not match the pinned reference.`,
    };
  }
  if (expected.content_digest !== undefined && actual.content_digest !== expected.content_digest) {
    return {
      matched: false,
      reason: `Returned content_digest for snapshot '${expected.snapshot_id}' does not match the pinned reference.`,
    };
  }
  if (expected.source_id !== undefined && actual.source_id !== expected.source_id) {
    return {
      matched: false,
      reason: `Returned source_id '${String(actual.source_id)}' does not match pinned source '${expected.source_id}'.`,
    };
  }
  if (expected.source_version !== undefined && actual.source_version !== expected.source_version) {
    return {
      matched: false,
      reason: `Returned source_version '${String(actual.source_version)}' does not match pinned version '${expected.source_version}'.`,
    };
  }
  if (
    expected.source_configuration_digest !== undefined &&
    actual.source_configuration_digest !== expected.source_configuration_digest
  ) {
    return {
      matched: false,
      reason: `Returned source_configuration_digest for snapshot '${expected.snapshot_id}' does not match the pinned reference.`,
    };
  }
  return { matched: true };
}

export function verifyDatasetVersionIdentity(
  expected: DatasetVersionRef,
  actual: {
    readonly dataset_id: string;
    readonly version: string;
    readonly content_digest?: string | null | undefined;
  },
): HandoffIdentityCheckResult {
  if (actual.dataset_id !== expected.dataset_id) {
    return {
      matched: false,
      reason: `Returned dataset_id '${actual.dataset_id}' does not match requested '${expected.dataset_id}'.`,
    };
  }
  if (actual.version !== expected.version) {
    return {
      matched: false,
      reason: `Returned dataset version '${actual.version}' does not match pinned version '${expected.version}'.`,
    };
  }
  if (expected.content_digest !== undefined && actual.content_digest !== expected.content_digest) {
    return {
      matched: false,
      reason: `Returned content_digest for '${expected.dataset_id}@${expected.version}' does not match the pinned reference.`,
    };
  }
  return { matched: true };
}

export function verifyModelBindingIdentity(
  expected: ModelBindingRef,
  actual: {
    readonly binding_id: string;
    readonly registered_name?: string | null | undefined;
    readonly model_version?: string | null | undefined;
    readonly manifest_digest?: string | null | undefined;
    readonly binding_digest?: string | null | undefined;
  },
): HandoffIdentityCheckResult {
  if (actual.binding_id !== expected.binding_id) {
    return {
      matched: false,
      reason: `Returned binding_id '${actual.binding_id}' does not match requested '${expected.binding_id}'.`,
    };
  }
  if (expected.registered_name !== undefined && actual.registered_name !== expected.registered_name) {
    return {
      matched: false,
      reason: `Returned registered_name does not match pinned binding '${expected.binding_id}'.`,
    };
  }
  if (expected.model_version !== undefined && actual.model_version !== expected.model_version) {
    return {
      matched: false,
      reason: `Returned model_version does not match pinned binding '${expected.binding_id}'.`,
    };
  }
  if (expected.manifest_digest !== undefined && actual.manifest_digest !== expected.manifest_digest) {
    return {
      matched: false,
      reason: `Returned manifest_digest does not match pinned binding '${expected.binding_id}'.`,
    };
  }
  if (expected.binding_digest !== undefined && actual.binding_digest !== expected.binding_digest) {
    return {
      matched: false,
      reason: `Returned binding_digest does not match pinned binding '${expected.binding_id}'.`,
    };
  }
  return { matched: true };
}

export function verifyPredictionEndpointIdentity(
  expected: PredictionEndpointRef,
  actual: {
    readonly endpoint_id: string;
    readonly generation?: number | null | undefined;
  },
): HandoffIdentityCheckResult {
  if (actual.endpoint_id !== expected.endpoint_id) {
    return {
      matched: false,
      reason: `Returned endpoint_id '${actual.endpoint_id}' does not match requested '${expected.endpoint_id}'.`,
    };
  }
  if (expected.generation !== undefined && actual.generation !== expected.generation) {
    return {
      matched: false,
      reason: `Returned endpoint generation '${String(actual.generation)}' does not match pinned generation '${expected.generation}'.`,
    };
  }
  return { matched: true };
}

export function verifySourceVersionIdentity(
  expected: SourceVersionRef,
  actual: {
    readonly source_id: string;
    readonly version: string;
    readonly configuration_digest?: string | null | undefined;
  },
): HandoffIdentityCheckResult {
  if (actual.source_id !== expected.source_id || actual.version !== expected.source_version) {
    return {
      matched: false,
      reason: `Returned source '${actual.source_id}@${actual.version}' does not match pinned '${expected.source_id}@${expected.source_version}'.`,
    };
  }
  if (
    expected.configuration_digest !== undefined &&
    actual.configuration_digest !== expected.configuration_digest
  ) {
    return {
      matched: false,
      reason: `Returned configuration_digest for '${expected.source_id}@${expected.source_version}' does not match the pinned reference.`,
    };
  }
  return { matched: true };
}

export function verifyEvaluationIdentity(
  expected: EvaluationResultRef,
  actual: {
    readonly evaluation_id: string;
    readonly model_binding_id: string;
    readonly report_digest: string;
  },
): HandoffIdentityCheckResult {
  if (
    actual.evaluation_id !== expected.evaluation_id ||
    actual.model_binding_id !== expected.model_binding_id ||
    actual.report_digest !== expected.report_digest
  ) {
    return {
      matched: false,
      reason: `Returned evaluation record does not match pinned evaluation '${expected.evaluation_id}' and report_digest.`,
    };
  }
  return { matched: true };
}

export function verifyApprovalIdentity(
  expected: ApprovalRecordRef,
  actual: {
    readonly approval_id: string;
    readonly model_binding_id: string;
    readonly environment: string;
  },
): HandoffIdentityCheckResult {
  if (
    actual.approval_id !== expected.approval_id ||
    actual.model_binding_id !== expected.model_binding_id ||
    actual.environment !== expected.environment
  ) {
    return {
      matched: false,
      reason: `Returned approval record does not match pinned approval '${expected.approval_id}' for environment '${expected.environment}'.`,
    };
  }
  return { matched: true };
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
  readonly tab?:
    | "management"
    | "prediction"
    | "overview"
    | "contract"
    | "integration"
    | undefined;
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
 * Authoritative readback verification states separating authentication/authorization failure,
 * missing/invisible resource, temporary unavailability, generic error, identity mismatch,
 * and domain compatibility mismatch (Finding 03).
 */
export type HandoffVerificationState<TDetail> =
  | { readonly status: "none" }
  | { readonly status: "verifying" }
  | { readonly status: "verified"; readonly detail: TDetail }
  | { readonly status: "unauthorized"; readonly reason: string }
  | { readonly status: "forbidden"; readonly reason: string }
  | { readonly status: "not_found"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "error"; readonly reason: string }
  | { readonly status: "identity_mismatch"; readonly reason: string }
  | { readonly status: "incompatible"; readonly reason: string };

/**
 * Evaluate authoritative backend readback for a handoff reference (Finding 03).
 *
 * - Evaluates readback errors BEFORE inspecting `detail` so stale cached data can NEVER be
 *   classified as `verified` after a 401, 403, 404, 503, or network failure.
 * - Requires an explicit consumer-supplied `verifyIdentity(detail)` predicate verifying exact
 *   domain identity fields (resource ID, pinned version, generation, manifest/content digest).
 * - Never auto-executes the destination operation.
 */
export function evaluateHandoffReadback<TDetail>(params: {
  readonly requestedId: string | null;
  readonly isPending: boolean;
  readonly detail: TDetail | null | undefined;
  readonly isError?: boolean | undefined;
  readonly failure?: ApiFailure | null | undefined;
  readonly failureStatus?: number | null | undefined;
  readonly verifyIdentity: (detail: TDetail) => HandoffIdentityCheckResult;
  readonly checkCompatible?:
    | ((detail: TDetail) => { readonly compatible: boolean; readonly reason?: string })
    | undefined;
}): HandoffVerificationState<TDetail> {
  if (!params.requestedId) {
    return { status: "none" };
  }
  if (params.isPending) {
    return { status: "verifying" };
  }

  const effectiveStatus = params.failure?.status ?? params.failureStatus ?? null;
  const hasError = Boolean(params.isError) || params.failure !== null && params.failure !== undefined || effectiveStatus !== null;

  if (hasError) {
    if (effectiveStatus === 401) {
      return {
        status: "unauthorized",
        reason:
          params.failure?.message ??
          `Authentication required or session expired while verifying '${params.requestedId}'.`,
      };
    }
    if (effectiveStatus === 403) {
      return {
        status: "forbidden",
        reason:
          params.failure?.message ??
          `Access denied while verifying referenced resource '${params.requestedId}'.`,
      };
    }
    if (effectiveStatus === 404) {
      return {
        status: "not_found",
        reason:
          params.failure?.message ??
          `Referenced resource '${params.requestedId}' was not found or is not visible under current tenant/owner authorization.`,
      };
    }
    if (
      params.failure?.outcome === "unavailable" ||
      effectiveStatus === 429 ||
      effectiveStatus === 502 ||
      effectiveStatus === 503 ||
      effectiveStatus === 504
    ) {
      return {
        status: "unavailable",
        reason:
          params.failure?.message ??
          `Backing service was temporarily unavailable while verifying '${params.requestedId}'.`,
      };
    }
    return {
      status: "error",
      reason:
        params.failure?.message ??
        `Authoritative readback failed while verifying referenced resource '${params.requestedId}'.`,
    };
  }

  if (params.detail === null || params.detail === undefined) {
    return {
      status: "not_found",
      reason: `Referenced resource '${params.requestedId}' could not be confirmed from authoritative backend state.`,
    };
  }

  const identityCheck = params.verifyIdentity(params.detail);
  if (!identityCheck.matched) {
    return {
      status: "identity_mismatch",
      reason:
        identityCheck.reason ??
        `Returned backend resource does not match requested identity '${params.requestedId}'.`,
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
