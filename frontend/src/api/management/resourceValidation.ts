/**
 * Pure post-response runtime trust validators for multi-caller Management API resources.
 *
 * Generated OpenAPI TypeScript types provide compile-time contracts only; these functions
 * enforce runtime identity, digest, state, and trusted advertised-URL boundaries without
 * depending on ManagementApiClient state, SessionManager, or HTTP transport.
 */

import type { PublicServicesConfig } from "../config";
import type {
  components as ManagementComponents,
  paths as ManagementPaths,
} from "../generated/management";
import type { CatalogMetadataPageResponse } from "./catalogTypes";
import { TransportError, type JsonResponse } from "../transport/httpClient";
import {
  assertValidDatasetKey,
  assertValidJobId,
  assertValidResourceIdentifier,
  resolveAdvertisedUrl,
  resolveTrustedIngestionJobResultUrl,
  resolveTrustedIngestionJobStatusUrl,
  resolveTrustedTrainingJobStatusUrl,
  UrlResolutionError,
} from "../transport/urlResolver";

type DatasetBuildJob = ManagementComponents["schemas"]["BuildJobView"];
type TrainingJobDetailResponse =
  ManagementPaths["/api/v1/training/jobs/{job_id}"]["get"]["responses"][200]["content"]["application/json"];
type IngestionJobMetadataResponse = ManagementComponents["schemas"]["IngestionJobMetadata"];
type RawSnapshotMetadataResponse = ManagementComponents["schemas"]["RawSnapshotMetadata"];

export const SHA256_HEX_DIGEST = /^[0-9a-f]{64}$/;
export const DATASET_BUILD_STATES = ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"] as const;

const VALID_INGESTION_STATES: ReadonlySet<string> = new Set([
  "QUEUED",
  "ACQUIRING",
  "VALIDATING",
  "PUBLISHING",
  "PUBLISHED",
  "RETRY_WAIT",
  "NEEDS_RECONCILIATION",
  "FAILED",
  "CANCELLED",
]);

export function invalidDatasetResponse(response: JsonResponse<unknown>): never {
  throw new TransportError({
    kind: "invalid_response",
    message: "Dataset operation returned an invalid identity or response",
    status: response.status,
    requestId: response.requestId,
    contentType: response.contentType,
    errorCode: "INVALID_RESPONSE",
  });
}

export function invalidTrainingResponse(
  response: JsonResponse<unknown>,
  code = "INVALID_RESPONSE",
): never {
  throw new TransportError({
    kind: "invalid_response",
    message: "Training evidence did not match the requested operation",
    status: response.status,
    requestId: response.requestId,
    contentType: response.contentType,
    errorCode: code,
  });
}

export function checkDatasetOperationLink(
  response: JsonResponse<unknown>,
  candidate: string,
  operation: string,
  config: PublicServicesConfig,
  origin: string | undefined,
): string {
  const exactPath = `${config.management.prefix}${operation}`;
  if (candidate !== exactPath) invalidDatasetResponse(response);
  return resolveAdvertisedUrl("management", candidate, config, origin);
}

export function validateDatasetBuildJob(
  response: JsonResponse<DatasetBuildJob>,
  config: PublicServicesConfig,
  origin: string | undefined,
  expected: Partial<Pick<DatasetBuildJob, "job_id" | "dataset_id" | "version">> = {},
): JsonResponse<DatasetBuildJob> {
  const data = response.data;
  try {
    assertValidDatasetKey(data.job_id);
    assertValidDatasetKey(data.dataset_id);
    assertValidDatasetKey(data.version);
    const path = `/api/v1/datasets/build-jobs/${data.job_id}`;
    checkDatasetOperationLink(response, data.status_url, path, config, origin);
    checkDatasetOperationLink(response, data.result_url, `${path}/result`, config, origin);
  } catch {
    invalidDatasetResponse(response);
  }
  if (
    !DATASET_BUILD_STATES.includes(data.state) ||
    !SHA256_HEX_DIGEST.test(data.spec_digest) ||
    (data.error_code !== null &&
      (typeof data.error_code !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/.test(data.error_code))) ||
    !Number.isSafeInteger(data.attempt_count) ||
    data.attempt_count < 0 ||
    ![data.created_at, data.updated_at, data.deadline].every(Number.isFinite) ||
    Object.entries(expected).some(([key, value]) => data[key as keyof typeof expected] !== value)
  ) {
    invalidDatasetResponse(response);
  }
  return response;
}

export function validateTrainingJob(
  response: JsonResponse<TrainingJobDetailResponse>,
  config: PublicServicesConfig,
  origin: string | undefined,
  expected?: string,
  admission = false,
): JsonResponse<TrainingJobDetailResponse> {
  const data = response.data;
  if (expected !== undefined && data?.job_id !== expected) {
    invalidTrainingResponse(response, "JOB_IDENTITY_MISMATCH");
  }
  if (
    !data ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 0 ||
    typeof data.phase !== "string" ||
    typeof data.state !== "string" ||
    (admission &&
      ![
        "ACCEPTED",
        "QUEUED",
        "RUNNING",
        "RETRY_WAIT",
        "CANCEL_REQUESTED",
        "NEEDS_RECONCILIATION",
        "SUCCEEDED",
        "FAILED",
        "CANCELLED",
      ].includes(data.state))
  ) {
    invalidTrainingResponse(response);
  }
  try {
    assertValidJobId(data.job_id);
    assertValidJobId(data.attempt_id);
    const statusUrl = resolveTrustedTrainingJobStatusUrl(data.status_url, data.job_id, config, origin);
    return { ...response, data: { ...data, status_url: statusUrl } };
  } catch {
    invalidTrainingResponse(response);
  }
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isOptionalNullableBoolean(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "boolean";
}

function isValidCatalogMetadataItemShape(item: unknown): boolean {
  if (typeof item !== "object" || item === null) {
    return false;
  }
  const record = item as Record<string, unknown>;
  return (
    typeof record["name"] === "string" &&
    isOptionalNullableString(record["table_type"]) &&
    isOptionalNullableString(record["data_format"]) &&
    isOptionalNullableString(record["native_type"]) &&
    isOptionalNullableBoolean(record["nullable"]) &&
    isOptionalNullableString(record["ingestion_type"]) &&
    isOptionalNullableBoolean(record["supported"])
  );
}

export function validateCatalogMetadataPage(
  response: JsonResponse<CatalogMetadataPageResponse>,
): JsonResponse<CatalogMetadataPageResponse> {
  if (
    typeof response.data !== "object" ||
    response.data === null ||
    !Array.isArray(response.data.items) ||
    response.data.version_discovery !== "unavailable" ||
    !response.data.items.every(isValidCatalogMetadataItemShape)
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Catalog metadata response did not match the governed metadata contract",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "INVALID_CATALOG_METADATA_RESPONSE",
    });
  }
  return response;
}

export function validateIngestionJobResponse(
  response: JsonResponse<IngestionJobMetadataResponse>,
  config: PublicServicesConfig,
  origin: string | undefined,
  expected: {
    readonly expectedJobId?: string;
    readonly expectedSourceId?: string;
    readonly expectedSourceVersion?: string;
  } = {},
): JsonResponse<IngestionJobMetadataResponse> {
  const data = response.data;
  if (
    typeof data !== "object" ||
    data === null ||
    typeof data.job_id !== "string" ||
    data.job_id.length === 0 ||
    typeof data.source_id !== "string" ||
    data.source_id.length === 0 ||
    typeof data.source_version !== "string" ||
    data.source_version.length === 0 ||
    typeof data.snapshot_id !== "string" ||
    data.snapshot_id.length === 0 ||
    typeof data.state !== "string" ||
    !VALID_INGESTION_STATES.has(data.state) ||
    typeof data.revision !== "number" ||
    !Number.isInteger(data.revision) ||
    data.revision < 0 ||
    typeof data.attempt_count !== "number" ||
    !Number.isInteger(data.attempt_count) ||
    data.attempt_count < 0 ||
    typeof data.cancel_requested !== "boolean"
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Ingestion job response did not satisfy required lifecycle and identity fields",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "INVALID_INGESTION_JOB_RESPONSE",
    });
  }
  if (expected.expectedJobId !== undefined && data.job_id !== expected.expectedJobId) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Ingestion job response identity did not match requested job ID",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "JOB_IDENTITY_MISMATCH",
    });
  }
  if (
    (expected.expectedSourceId !== undefined && data.source_id !== expected.expectedSourceId) ||
    (expected.expectedSourceVersion !== undefined &&
      data.source_version !== expected.expectedSourceVersion)
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Admitted ingestion job source identity did not match the submitted source version",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "ADMITTED_SOURCE_MISMATCH",
    });
  }

  // Wrap post-response identifier/URL failures as TransportError(kind: "invalid_response")
  // so mutation callers treat post-admission validation failures as uncertain outcomes
  // (preserving the original Idempotency-Key) rather than pre-dispatch local rejections.
  let validatedStatusUrl: string;
  let validatedResultUrl: string;
  try {
    const safeJobId = assertValidResourceIdentifier(data.job_id, "Ingestion job ID");
    assertValidResourceIdentifier(data.source_id, "Source ID");
    assertValidResourceIdentifier(data.source_version, "Source version");
    assertValidResourceIdentifier(data.snapshot_id, "Snapshot ID");
    validatedStatusUrl = resolveTrustedIngestionJobStatusUrl(
      data.status_url,
      safeJobId,
      config,
      origin,
    );
    validatedResultUrl = resolveTrustedIngestionJobResultUrl(
      data.result_url,
      safeJobId,
      config,
      origin,
    );
  } catch (error) {
    const code = error instanceof UrlResolutionError ? error.code : "UNSAFE_ADMITTED_URL";
    const message =
      error instanceof Error
        ? error.message
        : "Ingestion job response contained an untrusted operation URL";
    throw new TransportError({
      kind: "invalid_response",
      message,
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: code,
    });
  }
  return {
    ...response,
    data: {
      ...data,
      status_url: validatedStatusUrl,
      result_url: validatedResultUrl,
    },
  };
}

export function validateRawSnapshotResponse(
  response: JsonResponse<RawSnapshotMetadataResponse>,
  expected: {
    readonly expectedJobId?: string;
    readonly expectedSnapshotId?: string;
    readonly expectedSourceId?: string;
    readonly expectedSourceVersion?: string;
  },
): JsonResponse<RawSnapshotMetadataResponse> {
  const data = response.data;
  if (
    typeof data !== "object" ||
    data === null ||
    typeof data.snapshot_id !== "string" ||
    data.snapshot_id.length === 0 ||
    typeof data.job_id !== "string" ||
    data.job_id.length === 0 ||
    typeof data.source_id !== "string" ||
    data.source_id.length === 0 ||
    typeof data.source_version !== "string" ||
    data.source_version.length === 0 ||
    typeof data.data_format !== "string" ||
    data.data_format.length === 0 ||
    typeof data.schema_version !== "string" ||
    data.schema_version.length === 0 ||
    typeof data.source_revision !== "string" ||
    data.source_revision.length === 0 ||
    typeof data.size_bytes !== "number" ||
    !Number.isInteger(data.size_bytes) ||
    data.size_bytes < 0 ||
    typeof data.record_count !== "number" ||
    !Number.isInteger(data.record_count) ||
    data.record_count < 0
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Published raw snapshot response lacked required metadata or identity fields",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "INVALID_SNAPSHOT_RESPONSE",
    });
  }
  try {
    assertValidResourceIdentifier(data.snapshot_id, "Snapshot ID");
    assertValidResourceIdentifier(data.job_id, "Job ID");
    assertValidResourceIdentifier(data.source_id, "Source ID");
    assertValidResourceIdentifier(data.source_version, "Source version");
  } catch (error) {
    throw new TransportError({
      kind: "invalid_response",
      message:
        error instanceof Error
          ? error.message
          : "Published raw snapshot contained a malformed resource identifier",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "INVALID_SNAPSHOT_IDENTIFIER",
    });
  }
  if (
    typeof data.manifest_digest !== "string" ||
    !SHA256_HEX_DIGEST.test(data.manifest_digest) ||
    typeof data.content_digest !== "string" ||
    !SHA256_HEX_DIGEST.test(data.content_digest) ||
    typeof data.source_configuration_digest !== "string" ||
    !SHA256_HEX_DIGEST.test(data.source_configuration_digest)
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message:
        "Published raw snapshot integrity digests must be valid 64-character lowercase SHA-256 hex strings",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "MALFORMED_SNAPSHOT_DIGEST",
    });
  }
  if (expected.expectedJobId !== undefined && data.job_id !== expected.expectedJobId) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Published snapshot result job_id did not match requested ingestion job ID",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "SNAPSHOT_JOB_MISMATCH",
    });
  }
  if (
    expected.expectedSnapshotId !== undefined &&
    data.snapshot_id !== expected.expectedSnapshotId
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Raw snapshot response identity did not match expected snapshot ID",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "SNAPSHOT_IDENTITY_MISMATCH",
    });
  }
  if (
    (expected.expectedSourceId !== undefined && data.source_id !== expected.expectedSourceId) ||
    (expected.expectedSourceVersion !== undefined &&
      data.source_version !== expected.expectedSourceVersion)
  ) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Published snapshot result source identity did not match authoritative job source",
      status: response.status,
      requestId: response.requestId,
      contentType: response.contentType,
      errorCode: "SNAPSHOT_SOURCE_MISMATCH",
    });
  }
  return response;
}
