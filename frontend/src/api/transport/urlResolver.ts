/** Service-aware URL resolver enforcing same-origin and prefix boundaries. */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  trustedIdentityPaths,
  validatePublicServicesConfig,
  type PublicServicesConfig,
  type ServiceKey,
} from "../config";

export class UrlResolutionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "UrlResolutionError";
    this.code = code;
  }
}

export interface ResolveAdvertisedOptions {
  /** Allow Prediction discovery to reference the exact trusted Management Identity routes. */
  readonly allowTrustedIdentity?: boolean;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function validateOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new UrlResolutionError("INVALID_ORIGIN", "Invalid application origin");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") {
    throw new UrlResolutionError("INVALID_ORIGIN", "Application origin must use http or https");
  }
  return parsed.origin;
}

function decodeOnceStrict(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    throw new UrlResolutionError("MALFORMED_ENCODING", "Malformed percent-encoding in URL path");
  }
}

function rejectUnsafeRawPath(rawInput: string, label: string): { rawPath: string; rawQuery: string } {
  if (typeof rawInput !== "string" || rawInput.length === 0) {
    throw new UrlResolutionError("EMPTY_URL", `${label} must be a non-empty string`);
  }
  if (rawInput.trim() !== rawInput || CONTROL_CHARS.test(rawInput)) {
    throw new UrlResolutionError("INVALID_CHARACTERS", `${label} contains invalid whitespace or control characters`);
  }
  if (rawInput.includes("#")) {
    throw new UrlResolutionError("FRAGMENT_FORBIDDEN", `${label} must not contain URL fragments`);
  }
  if (rawInput.startsWith("//")) {
    throw new UrlResolutionError("PROTOCOL_RELATIVE", `${label} must not be protocol-relative`);
  }
  if (SCHEME_PREFIX.test(rawInput)) {
    throw new UrlResolutionError("ABSOLUTE_URL_FORBIDDEN", `${label} must be an origin-relative path`);
  }
  if (!rawInput.startsWith("/")) {
    throw new UrlResolutionError("RELATIVE_PATH_FORBIDDEN", `${label} must start with '/'`);
  }
  if (rawInput.includes("\\")) {
    throw new UrlResolutionError("BACKSLASH_FORBIDDEN", `${label} must not contain backslashes`);
  }

  const queryIndex = rawInput.indexOf("?");
  const rawPath = queryIndex === -1 ? rawInput : rawInput.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : rawInput.slice(queryIndex);

  if (rawPath.includes("@")) {
    throw new UrlResolutionError("CREDENTIALS_FORBIDDEN", `${label} contains unexpected '@' character`);
  }
  if (ENCODED_SEPARATOR.test(rawPath)) {
    throw new UrlResolutionError("ENCODED_SEPARATOR", `${label} must not contain encoded path separators`);
  }
  if (rawPath.includes("//")) {
    throw new UrlResolutionError("DUPLICATE_SLASH", `${label} must not contain empty path segments`);
  }

  const rawSegments = rawPath.split("/");
  if (rawSegments.some((segment) => segment === "." || segment === "..")) {
    throw new UrlResolutionError("PATH_TRAVERSAL", `${label} must not contain dot segments`);
  }

  const decodedPath = decodeOnceStrict(rawPath);
  if (decodedPath.includes("\\")) {
    throw new UrlResolutionError("BACKSLASH_FORBIDDEN", `${label} decodes to a backslash`);
  }
  const decodedSegments = decodedPath.split("/");
  if (decodedSegments.some((segment) => segment === "." || segment === "..")) {
    throw new UrlResolutionError("ENCODED_TRAVERSAL", `${label} must not contain encoded dot segments`);
  }

  return { rawPath, rawQuery };
}

function parseAndConfirmSameOrigin(candidate: string, origin: string, expectedRawPath: string): string {
  const safeOrigin = validateOrigin(origin);
  let parsed: URL;
  try {
    parsed = new URL(candidate, safeOrigin);
  } catch {
    throw new UrlResolutionError("INVALID_URL", "Candidate URL could not be parsed");
  }
  if (parsed.origin !== safeOrigin) {
    throw new UrlResolutionError("CROSS_ORIGIN", "Cross-origin destination is forbidden");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new UrlResolutionError("CREDENTIALS_FORBIDDEN", "Embedded URL credentials are forbidden");
  }
  if (parsed.hash !== "") {
    throw new UrlResolutionError("FRAGMENT_FORBIDDEN", "URL fragments are forbidden");
  }
  if (parsed.pathname !== expectedRawPath) {
    throw new UrlResolutionError("PATH_NORMALIZATION_DRIFT", "URL path changed during normalization");
  }
  return `${parsed.pathname}${parsed.search}`;
}

export type TrustedIdentityAction = "login" | "me" | "logout";

/**
 * Validate an exact operation-specific Identity destination (login, me, or logout).
 * Rejects arbitrary paths under the Management prefix and forbids query strings.
 */
export function resolveTrustedIdentityActionUrl(
  action: TrustedIdentityAction,
  candidateUrl: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, `Identity ${action} URL`);
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "IDENTITY_QUERY_FORBIDDEN",
      `Identity ${action} URL must not include query parameters`,
    );
  }
  const expectedPath = `${validated.management.prefix}/api/v1/identity/${action}`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_IDENTITY_PATH",
      `Identity ${action} URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

const SAFE_ENDPOINT_ID = /^[a-z][a-z0-9-]{0,63}$/;
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_RESOURCE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_CATALOG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/;

/**
 * Validate a Prediction endpoint identifier before interpolating it into any URL path.
 * Rejects path separators, queries, fragments, traversal, and encoded separators.
 */
export function assertValidEndpointId(endpointId: string): string {
  if (typeof endpointId !== "string" || !SAFE_ENDPOINT_ID.test(endpointId)) {
    throw new UrlResolutionError("INVALID_ENDPOINT_ID", "Endpoint ID does not match expected format");
  }
  return endpointId;
}

/**
 * Validate a Management Training Job identifier before interpolating it into any URL path.
 * Rejects path separators, queries, fragments, traversal, and encoded separators.
 */
export function assertValidJobId(jobId: string): string {
  if (typeof jobId !== "string" || !SAFE_JOB_ID.test(jobId)) {
    throw new UrlResolutionError("INVALID_JOB_ID", "Training job ID does not match expected format");
  }
  return jobId;
}

/**
 * Validate a Management resource identifier (connection_ref, source_id, source_version,
 * ingestion job_id, or snapshot_id) matching backend SourceIdentifier / SourceKey rules.
 */
export function assertValidResourceIdentifier(value: string, label = "Resource identifier"): string {
  if (typeof value !== "string" || !SAFE_RESOURCE_IDENTIFIER.test(value)) {
    throw new UrlResolutionError(
      "INVALID_RESOURCE_IDENTIFIER",
      `${label} does not match expected backend identifier format`,
    );
  }
  return value;
}

/** Dataset IDs, versions, and generated dataset-build job identifiers. */
export function assertValidDatasetKey(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
    throw new UrlResolutionError("INVALID_DATASET_KEY", "Expected a safe dataset identifier of at most 64 characters");
  }
  return value;
}

/** Validate a registered model family name (1..256 safe path-segment characters, no dot traversal). */
export function assertValidModelName(value: string): string {
  if (typeof value !== "string" || !SAFE_MODEL_NAME.test(value)) {
    throw new UrlResolutionError(
      "INVALID_MODEL_NAME",
      "Expected a safe registered model name of 1 to 256 characters",
    );
  }
  return value;
}

/**
 * Validate a Governed Catalog identifier (catalog, schema, or table name) matching backend
 * SchemaQuery / TableQuery / ColumnQuery rules (`^[A-Za-z_][A-Za-z0-9_]{0,127}$`).
 */
export function assertValidCatalogIdentifier(value: string, label = "Catalog identifier"): string {
  if (typeof value !== "string" || !SAFE_CATALOG_IDENTIFIER.test(value)) {
    throw new UrlResolutionError(
      "INVALID_CATALOG_IDENTIFIER",
      `${label} does not match expected backend catalog identifier format`,
    );
  }
  return value;
}

/**
 * Validate an advertised Prediction endpoint detail URL against the exact operation path
 * and expected endpoint identity, rejecting arbitrary paths, queries, or fragments.
 */
export function resolveTrustedEndpointDetailUrl(
  candidateUrl: string,
  expectedEndpointId: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  assertValidEndpointId(expectedEndpointId);
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, "Endpoint detail URL");
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "OPERATION_QUERY_FORBIDDEN",
      "Endpoint detail URL must not include query parameters",
    );
  }
  const expectedPath = `${validated.prediction.prefix}/api/v1/prediction/endpoints/${expectedEndpointId}`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_ENDPOINT_DETAIL_PATH",
      `Endpoint detail URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

/**
 * Validate an advertised Prediction execution URL against the exact POST predict operation path.
 */
export function resolveTrustedPredictUrl(
  candidateUrl: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, "Prediction URL");
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "OPERATION_QUERY_FORBIDDEN",
      "Prediction URL must not include query parameters",
    );
  }
  const expectedPath = `${validated.prediction.prefix}/api/v1/prediction/predict`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_PREDICT_PATH",
      `Prediction URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

/**
 * Validate an advertised Training Job status_url against the exact Management operation path
 * and expected job identity.
 */
export function resolveTrustedTrainingJobStatusUrl(
  candidateUrl: string,
  expectedJobId: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  assertValidJobId(expectedJobId);
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, "Training job status URL");
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "OPERATION_QUERY_FORBIDDEN",
      "Training job status URL must not include query parameters",
    );
  }
  const expectedPath = `${validated.management.prefix}/api/v1/training/jobs/${expectedJobId}`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_TRAINING_STATUS_PATH",
      `Training job status URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

/**
 * Validate an advertised Ingestion Job status_url against the exact Management operation path
 * and expected job identity.
 */
export function resolveTrustedIngestionJobStatusUrl(
  candidateUrl: string,
  expectedJobId: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  assertValidResourceIdentifier(expectedJobId, "Ingestion job ID");
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, "Ingestion job status URL");
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "OPERATION_QUERY_FORBIDDEN",
      "Ingestion job status URL must not include query parameters",
    );
  }
  const expectedPath = `${validated.management.prefix}/api/v1/ingestion/jobs/${expectedJobId}`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_INGESTION_STATUS_PATH",
      `Ingestion job status URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

/**
 * Validate an advertised Ingestion Job result_url against the exact Management operation path
 * and expected job identity.
 */
export function resolveTrustedIngestionJobResultUrl(
  candidateUrl: string,
  expectedJobId: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  assertValidResourceIdentifier(expectedJobId, "Ingestion job ID");
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(candidateUrl, "Ingestion job result URL");
  if (rawQuery !== "") {
    throw new UrlResolutionError(
      "OPERATION_QUERY_FORBIDDEN",
      "Ingestion job result URL must not include query parameters",
    );
  }
  const expectedPath = `${validated.management.prefix}/api/v1/ingestion/jobs/${expectedJobId}/result`;
  if (rawPath !== expectedPath) {
    throw new UrlResolutionError(
      "UNTRUSTED_INGESTION_RESULT_PATH",
      `Ingestion job result URL must equal '${expectedPath}'`,
    );
  }
  return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
}

/**
 * Resolve a generated OpenAPI operation path (e.g. "/api/v1/platform/info")
 * against the target service's configured public prefix (e.g. "/mgmt/api/v1/platform/info").
 */
export function resolveOperationUrl(
  service: ServiceKey,
  operationPath: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
): string {
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(operationPath, "Operation path");

  const ownPrefix = validated[service].prefix;
  const otherPrefix = validated[service === "management" ? "prediction" : "management"].prefix;

  if (matchesPrefix(rawPath, ownPrefix) || matchesPrefix(rawPath, otherPrefix)) {
    throw new UrlResolutionError(
      "UNEXPECTED_PREFIX",
      "Generated operation path must not already include a public service prefix",
    );
  }

  const combinedPath = `${ownPrefix}${rawPath}`;
  return parseAndConfirmSameOrigin(`${combinedPath}${rawQuery}`, origin, combinedPath);
}

/**
 * Validate and resolve a backend-advertised public URL (e.g. "/gateway/openapi.json").
 * Does not prepend the service prefix a second time.
 */
export function resolveAdvertisedUrl(
  service: ServiceKey,
  advertisedUrl: string,
  config: PublicServicesConfig = DEFAULT_PUBLIC_SERVICES_CONFIG,
  origin: string = globalThis.location?.origin ?? "http://localhost",
  options: ResolveAdvertisedOptions = {},
): string {
  const validated = validatePublicServicesConfig(config);
  const { rawPath, rawQuery } = rejectUnsafeRawPath(advertisedUrl, "Advertised URL");

  const ownPrefix = validated[service].prefix;
  const otherService: ServiceKey = service === "management" ? "prediction" : "management";
  const otherPrefix = validated[otherService].prefix;

  if (
    service === "prediction" &&
    options.allowTrustedIdentity === true &&
    rawQuery === "" &&
    trustedIdentityPaths(validated).includes(rawPath)
  ) {
    return parseAndConfirmSameOrigin(rawPath, origin, rawPath);
  }

  if (matchesPrefix(rawPath, otherPrefix)) {
    throw new UrlResolutionError(
      "WRONG_SERVICE_PREFIX",
      `Advertised URL targets '${otherPrefix}' instead of '${ownPrefix}'`,
    );
  }

  if (!matchesPrefix(rawPath, ownPrefix)) {
    throw new UrlResolutionError(
      "MISSING_SERVICE_PREFIX",
      `Advertised URL must remain under '${ownPrefix}/'`,
    );
  }

  if (matchesPrefix(rawPath, `${ownPrefix}${ownPrefix}`)) {
    throw new UrlResolutionError(
      "DUPLICATE_SERVICE_PREFIX",
      `Advertised URL duplicates service prefix '${ownPrefix}'`,
    );
  }

  if (rawPath === ownPrefix) {
    throw new UrlResolutionError(
      "INCOMPLETE_SERVICE_PATH",
      `Advertised URL must specify a resource path under '${ownPrefix}/'`,
    );
  }

  return parseAndConfirmSameOrigin(`${rawPath}${rawQuery}`, origin, rawPath);
}
