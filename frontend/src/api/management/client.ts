/** Thin Management API client strictly typed from generated management.openapi.json. */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../config";
import type {
  components as ManagementComponents,
  paths as ManagementPaths,
} from "../generated/management";
import {
  fetchJson,
  TransportError,
  type AuthHeaderProvider,
  type JsonResponse,
} from "../transport/httpClient";
import {
  assertValidCatalogIdentifier,
  assertValidDatasetKey,
  assertValidEndpointId,
  assertValidJobId,
  assertValidModelName,
  assertValidResourceIdentifier,
  resolveAdvertisedUrl,
  resolveOperationUrl,
  resolveTrustedIngestionJobResultUrl,
  resolveTrustedIngestionJobStatusUrl,
  resolveTrustedTrainingJobStatusUrl,
  UrlResolutionError,
} from "../transport/urlResolver";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import type { SessionManager } from "../../shared/auth/sessionManager";
import {
  validateCapabilitiesResponse,
  type ValidatedCapability,
} from "../../shared/capabilities/capabilities";

const VISIBLE_ASCII_IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;
const SHA256_HEX_DIGEST = /^[0-9a-f]{64}$/;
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

function validateIdempotencyKeyHeader(key: string): string {
  if (typeof key !== "string" || !VISIBLE_ASCII_IDEMPOTENCY_KEY.test(key)) {
    throw new UrlResolutionError(
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key must be 1-128 visible ASCII characters",
    );
  }
  return key;
}

export type ManagementPlatformInfo =
  ManagementPaths["/api/v1/platform/info"]["get"]["responses"][200]["content"]["application/json"];

export type ManagementCapabilitiesResponse =
  ManagementPaths["/api/v1/platform/capabilities"]["get"]["responses"][200]["content"]["application/json"];

export type DatasetFamilyPageResponse =
  ManagementPaths["/api/v1/datasets"]["get"]["responses"][200]["content"]["application/json"];

export type DatasetFamilySummary = DatasetFamilyPageResponse["items"][number];

type DatasetSchemas = ManagementComponents["schemas"];
export type DatasetMetadata = DatasetSchemas["DatasetMetadata"];
export type DatasetLineage = DatasetSchemas["DatasetLineage"];
export type DatasetBuilderSummary = DatasetSchemas["BuilderSummary"];
export type DatasetBuilderDetail = DatasetSchemas["BuilderDetail"];
export type DatasetBuildRequest = DatasetSchemas["BuildRequest"];
export type DatasetBuildJob = DatasetSchemas["BuildJobView"];
export type DatasetBuildResult = DatasetSchemas["BuildResult"];
export type DatasetBuildState = DatasetBuildJob["state"];
export const DATASET_BUILD_STATES = ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"] as const;

export interface DatasetPageParams {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly created_after?: number | undefined;
  readonly created_before?: number | undefined;
}

function datasetPageSearch(params: DatasetPageParams): URLSearchParams {
  const search = new URLSearchParams();
  for (const key of ["limit", "offset", "created_after", "created_before"] as const) {
    const value = params[key];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0) {
      throw new UrlResolutionError("INVALID_COLLECTION_FILTER", "Expected finite nonnegative collection bounds");
    }
    search.set(key, String(value));
  }
  return search;
}

function invalidDatasetResponse(response: JsonResponse<unknown>): never {
  throw new TransportError({
    kind: "invalid_response",
    message: "Dataset operation returned an invalid identity or response",
    status: response.status,
    requestId: response.requestId,
    contentType: response.contentType,
    errorCode: "INVALID_RESPONSE",
  });
}

type TrainingSchemas = ManagementComponents["schemas"];
export type TrainingRecipe = TrainingSchemas["RecipeSummary"];
export type TrainingRecipeDetail = TrainingSchemas["RecipeDetail"];

// Model Registry & Governance (FE-PR10) DTOs strictly typed from generated management.openapi.json
export type ModelBindingSummary = ManagementComponents["schemas"]["BindingSummary"];
export type ModelBindingPageResponse = ManagementComponents["schemas"]["MetadataPage_BindingSummary_"];
export type ModelFamilyResponse = ManagementComponents["schemas"]["ModelFamily"];
export type ModelContractResponse = ManagementComponents["schemas"]["ModelContract"];
export type PublicTechnicalContract = ManagementComponents["schemas"]["PublicTechnicalContract"];
export type ModelLineageResponse = ManagementComponents["schemas"]["ModelLineage"];
export type ModelTrainingOrigin = ManagementComponents["schemas"]["TrainingOrigin"];
export type ModelDatasetOrigin = ManagementComponents["schemas"]["DatasetOrigin"];
export type ModelEvaluationPageResponse = ManagementComponents["schemas"]["MetadataPage_EvaluationRecord_"];
export type DeploymentRecord = ManagementComponents["schemas"]["DeploymentRecord"];
export type DeploymentDetail = ManagementComponents["schemas"]["DeploymentDetailResponse"];
export type ManagementEndpoint = ManagementComponents["schemas"]["EndpointRecord"];
export type DeploymentEvent = ManagementComponents["schemas"]["DeploymentEvent"];
export type DeploymentAccepted = ManagementComponents["schemas"]["DeploymentAcceptedResponse"];
export type DeploymentRequest = ManagementComponents["schemas"]["DeploymentRequest"];

export type ModelApprovalRecord = ManagementComponents["schemas"]["ApprovalRecord"];
export type ModelApprovalPageResponse = ManagementComponents["schemas"]["MetadataPage_ApprovalRecord_"];
export type ModelApprovalRequest = ManagementComponents["schemas"]["ApprovalRequest"];
export type ModelApprovalResponse = ManagementComponents["schemas"]["ApprovalResponse"];
export type ApprovalEnvironment = ModelApprovalRequest["environment"];

export interface ModelBindingPageParams {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly registered_name?: string | undefined;
  readonly model_version?: string | undefined;
}

export interface GovernancePageParams {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

function governancePageSearch(params: GovernancePageParams): URLSearchParams {
  const search = new URLSearchParams();
  if (params.limit !== undefined) {
    if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 100) {
      throw new UrlResolutionError("INVALID_COLLECTION_FILTER", "Pagination limit must be an integer between 1 and 100");
    }
    search.set("limit", String(params.limit));
  }
  if (params.offset !== undefined) {
    if (!Number.isSafeInteger(params.offset) || params.offset < 0 || params.offset > 1_000_000) {
      throw new UrlResolutionError("INVALID_COLLECTION_FILTER", "Pagination offset must be an integer between 0 and 1000000");
    }
    search.set("offset", String(params.offset));
  }
  return search;
}
export type TrainingResourceProfile = TrainingSchemas["ResourceProfile"];
export type TrainingSubmission = TrainingSchemas["SubmitRequest"];
export type TrainingJobSpec = TrainingSchemas["JobSpec"];
export type TrainingAttempt = TrainingSchemas["TrainingAttemptResponse"];
export type TrainingMetrics = TrainingSchemas["JobMetrics"];
export type TrainingBinding = TrainingSchemas["ModelBindingResponse"];
export type TrainingEvaluation = TrainingSchemas["EvaluationRecord"];

function invalidTrainingResponse(response: JsonResponse<unknown>, code = "INVALID_RESPONSE"): never {
  throw new TransportError({
    kind: "invalid_response",
    message: "Training evidence did not match the requested operation",
    status: response.status,
    requestId: response.requestId,
    contentType: response.contentType,
    errorCode: code,
  });
}

export type TrainingJobPageResponse =
  ManagementPaths["/api/v1/training/jobs"]["get"]["responses"][200]["content"]["application/json"];

export type TrainingJobSummary = ManagementComponents["schemas"]["JobSummary"];

export type TrainingJobDetailResponse =
  ManagementPaths["/api/v1/training/jobs/{job_id}"]["get"]["responses"][200]["content"]["application/json"];

export type CatalogConnectionsResponse =
  ManagementPaths["/api/v1/catalog/connections"]["get"]["responses"][200]["content"]["application/json"];

export type CatalogMetadataPageResponse =
  ManagementPaths["/api/v1/catalog/{connection_ref}/catalogs"]["get"]["responses"][200]["content"]["application/json"];

export type CatalogMetadataItem = ManagementComponents["schemas"]["MetadataResponse"];

export type AvailableSourcePageResponse =
  ManagementPaths["/api/v1/ingestion/available-sources"]["get"]["responses"][200]["content"]["application/json"];

export type AvailableSourceItem = ManagementComponents["schemas"]["AvailableSourceResponse"];

export type IngestionSubmitRequestBody = ManagementComponents["schemas"]["IngestionSubmitRequest"];

export type IngestionJobMetadataResponse = ManagementComponents["schemas"]["IngestionJobMetadata"];

export type IngestionJobPageResponse =
  ManagementPaths["/api/v1/ingestion/jobs"]["get"]["responses"][200]["content"]["application/json"];

export type RawSnapshotMetadataResponse = ManagementComponents["schemas"]["RawSnapshotMetadata"];

export type RawSnapshotPageResponse =
  ManagementPaths["/api/v1/ingestion/snapshots"]["get"]["responses"][200]["content"]["application/json"];

export type IngestionJobState =
  | "QUEUED"
  | "ACQUIRING"
  | "VALIDATING"
  | "PUBLISHING"
  | "PUBLISHED"
  | "RETRY_WAIT"
  | "NEEDS_RECONCILIATION"
  | "FAILED"
  | "CANCELLED";

export interface IngestionJobListParams {
  readonly limit?: number;
  readonly offset?: number;
  readonly source_id?: string;
  readonly source_version?: string;
  readonly state?: IngestionJobState;
  readonly created_after?: number;
  readonly created_before?: number;
}

export interface RawSnapshotListParams {
  readonly limit?: number;
  readonly offset?: number;
  readonly source_id?: string;
  readonly source_version?: string;
  readonly created_after?: number;
  readonly created_before?: number;
}

export interface ManagementClientOptions {
  readonly config?: PublicServicesConfig;
  readonly origin?: string;
  readonly timeoutMs?: number;
  /** Shared SessionManager for authenticated Management operations. */
  readonly sessionManager?: SessionManager;
  /** Legacy composition hook preserved for FE-PR01 compatibility; unused on public routes. */
  readonly getAuthHeaders?: AuthHeaderProvider;
  readonly fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function validateManagementLinks(
  info: ManagementPlatformInfo,
  config: PublicServicesConfig,
  origin: string | undefined,
): ManagementPlatformInfo {
  const swaggerUrl = resolveAdvertisedUrl("management", info.swagger_url, config, origin);
  const redocUrl = resolveAdvertisedUrl("management", info.redoc_url, config, origin);
  const openapiUrl = resolveAdvertisedUrl("management", info.openapi_url, config, origin);
  const capabilitiesUrl = resolveAdvertisedUrl(
    "management",
    info.capabilities_url,
    config,
    origin,
  );
  const identity = info.identity
    ? {
        login_url: resolveAdvertisedUrl("management", info.identity.login_url, config, origin),
        me_url: resolveAdvertisedUrl("management", info.identity.me_url, config, origin),
        logout_url: resolveAdvertisedUrl("management", info.identity.logout_url, config, origin),
      }
    : null;

  return {
    ...info,
    swagger_url: swaggerUrl,
    redoc_url: redocUrl,
    openapi_url: openapiUrl,
    capabilities_url: capabilitiesUrl,
    identity,
  };
}

export class ManagementApiClient {
  private readonly config: PublicServicesConfig;
  private readonly origin: string | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly sessionManager: SessionManager | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  readonly getAuthHeaders: AuthHeaderProvider | undefined;

  constructor(options: ManagementClientOptions = {}) {
    this.config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
    this.origin = options.origin;
    this.timeoutMs = options.timeoutMs;
    this.sessionManager = options.sessionManager;
    this.fetchImpl = options.fetchImpl;
    this.getAuthHeaders = options.getAuthHeaders;
  }

  /** Fetch public Management discovery metadata (never attaches credentials). */
  async getPlatformInfo(
    options: RequestOptions = {},
  ): Promise<JsonResponse<ManagementPlatformInfo>> {
    const url = resolveOperationUrl(
      "management",
      "/api/v1/platform/info",
      this.config,
      this.origin,
    );
    const response = await fetchJson<ManagementPlatformInfo>(url, {
      method: "GET",
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 10_000,
      authenticated: false,
      fetchImpl: this.fetchImpl,
    });

    if (
      typeof response.data !== "object" ||
      response.data === null ||
      response.data.service !== this.config.management.expectedRole
    ) {
      const observed =
        typeof response.data === "object" && response.data !== null
          ? String((response.data as { service?: unknown }).service ?? "missing")
          : "non-object";
      throw new TransportError({
        kind: "role_mismatch",
        message: `Expected Management service role '${this.config.management.expectedRole}', observed '${observed}'`,
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "ROLE_MISMATCH",
      });
    }

    return {
      ...response,
      data: validateManagementLinks(response.data, this.config, this.origin),
    };
  }

  /** Fetch and validate authenticated Management capabilities under the shared session. */
  async getCapabilities(
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<readonly ValidatedCapability[]>> {
    const url = options.advertisedUrl
      ? resolveAdvertisedUrl("management", options.advertisedUrl, this.config, this.origin)
      : resolveOperationUrl(
          "management",
          "/api/v1/platform/capabilities",
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<ManagementCapabilitiesResponse>(url, options);
    const validated = validateCapabilitiesResponse(
      "management",
      response.data.items,
      this.config,
      this.origin,
    );
    return { ...response, data: validated };
  }

  async listDatasets(
    params: DatasetPageParams & { readonly dataset_id?: string | undefined } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<DatasetFamilyPageResponse>> {
    const search = datasetPageSearch(params);
    if (params.dataset_id !== undefined) search.set("dataset_id", assertValidDatasetKey(params.dataset_id));
    return this.getManagementResource<DatasetFamilyPageResponse>("/api/v1/datasets", options, search);
  }

  listDatasetVersions(datasetId: string, params: DatasetPageParams = {}, options: RequestOptions = {}) {
    return this.getManagementResource<DatasetSchemas["MetadataPage_DatasetMetadata_"]>(
      `/api/v1/datasets/${assertValidDatasetKey(datasetId)}/versions`, options, datasetPageSearch(params),
    );
  }

  async getDatasetVersion(datasetId: string, version: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<DatasetMetadata>(this.datasetVersionPath(datasetId, version), options);
    if (response.data?.dataset_id !== datasetId || response.data?.version !== version ||
        !SHA256_HEX_DIGEST.test(response.data?.content_digest ?? "") ||
        !["public", "tenant"].includes(response.data.visibility) ||
        !["recorded", "incomplete"].includes(response.data.lineage_status)) {
      invalidDatasetResponse(response);
    }
    return response;
  }

  async getDatasetLineage(datasetId: string, version: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<DatasetLineage>(`${this.datasetVersionPath(datasetId, version)}/lineage`, options);
    const data = response.data;
    if (data?.dataset_id !== datasetId || data?.version !== version ||
        !SHA256_HEX_DIGEST.test(data?.content_digest ?? "") ||
        !["complete", "incomplete", "restricted"].includes(data.status)) {
      invalidDatasetResponse(response);
    }
    // Never retain receipt details for a redacted result, even if an inconsistent server included them.
    return data.status === "complete" ? response : {
      ...response, data: { ...data, receipt: null, receipt_digest: null },
    };
  }

  async listDatasetBuilders(options: RequestOptions = {}) {
    const response = await this.getManagementResource<DatasetBuilderSummary[]>("/api/v1/datasets/builders", options);
    try {
      if (!Array.isArray(response.data)) invalidDatasetResponse(response);
      for (const row of response.data) {
        assertValidResourceIdentifier(row.builder_id, "Builder ID");
        assertValidDatasetKey(row.builder_version);
      }
    } catch {
      invalidDatasetResponse(response);
    }
    return response;
  }

  async getDatasetBuilderVersion(builderId: string, version: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<DatasetBuilderDetail>(
      `/api/v1/datasets/builders/${assertValidResourceIdentifier(builderId)}/versions/${assertValidDatasetKey(version)}`, options,
    );
    const data = response.data;
    if (data?.builder_id !== builderId || data?.builder_version !== version ||
        !Array.isArray(data.feature_shape) || !data.feature_shape.every((size) => Number.isSafeInteger(size) && size > 0) ||
        !data.submit_example || typeof data.submit_example.configuration !== "object" ||
        !Array.isArray(data.input_roles) || data.input_roles.length === 0 ||
        data.input_roles.some((role) => typeof role !== "string" || !role) ||
        new Set(data.input_roles).size !== data.input_roles.length ||
        ![data.max_input_snapshots, data.max_input_records, data.max_input_bytes]
          .every((value) => Number.isSafeInteger(value) && value > 0)) {
      invalidDatasetResponse(response);
    }
    return response;
  }

  async submitDatasetBuild(body: DatasetBuildRequest, key: string, options: RequestOptions = {}) {
    assertValidDatasetKey(body.dataset_id);
    assertValidDatasetKey(body.version);
    const response = await this.authorizedRequest<DatasetBuildJob>(
      resolveOperationUrl("management", "/api/v1/datasets/build-jobs", this.config, this.origin),
      { method: "POST", body: JSON.stringify(body), extraHeaders: { "Idempotency-Key": validateIdempotencyKeyHeader(key) }, ...options },
    );
    if (response.status !== 202) invalidDatasetResponse(response);
    return this.validateDatasetBuildJob(response, { dataset_id: body.dataset_id, version: body.version });
  }

  async listDatasetBuildJobs(
    params: DatasetPageParams & { readonly state?: DatasetBuildState | undefined } = {},
    options: RequestOptions = {},
  ) {
    const search = datasetPageSearch(params);
    if (params.state !== undefined) {
      if (!DATASET_BUILD_STATES.includes(params.state)) {
        throw new UrlResolutionError("INVALID_BUILD_STATE", "Expected a durable dataset build state");
      }
      search.set("state", params.state);
    }
    const response = await this.getManagementResource<DatasetSchemas["MetadataPage_BuildJobView_"]>(
      "/api/v1/datasets/build-jobs", options, search,
    );
    if (!Array.isArray(response.data?.items)) invalidDatasetResponse(response);
    for (const item of response.data.items) this.validateDatasetBuildJob({ ...response, data: item });
    return response;
  }

  async getDatasetBuildJob(jobId: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<DatasetBuildJob>(
      `/api/v1/datasets/build-jobs/${assertValidDatasetKey(jobId)}`, options,
    );
    return this.validateDatasetBuildJob(response, { job_id: jobId });
  }

  async getDatasetBuildResult(job: Pick<DatasetBuildJob, "job_id" | "dataset_id" | "version" | "state">, options: RequestOptions = {}) {
    if (job.state !== "SUCCEEDED") {
      throw new UrlResolutionError("BUILD_NOT_PUBLISHED", "Only a successful build can expose a dataset result");
    }
    const response = await this.getManagementResource<DatasetBuildResult>(
      `/api/v1/datasets/build-jobs/${assertValidDatasetKey(job.job_id)}/result`, options,
    );
    const data = response.data;
    if (data?.job_id !== job.job_id || data?.dataset_id !== job.dataset_id || data?.version !== job.version ||
        !SHA256_HEX_DIGEST.test(data.content_digest) || !SHA256_HEX_DIGEST.test(data.receipt_digest)) {
      invalidDatasetResponse(response);
    }
    this.checkDatasetOperationLink(response, data.dataset_url, this.datasetVersionPath(job.dataset_id, job.version));
    return response;
  }

  private getManagementResource<T>(path: string, options: RequestOptions, search?: URLSearchParams) {
    return this.authorizedGet<T>(resolveOperationUrl(
      "management", search?.size ? `${path}?${search}` : path, this.config, this.origin,
    ), options);
  }

  private datasetVersionPath(datasetId: string, version: string) {
    return `/api/v1/datasets/${assertValidDatasetKey(datasetId)}/versions/${assertValidDatasetKey(version)}`;
  }

  private checkDatasetOperationLink(response: JsonResponse<unknown>, candidate: string, operation: string) {
    const exactPath = `${this.config.management.prefix}${operation}`;
    if (candidate !== exactPath) invalidDatasetResponse(response);
    return resolveAdvertisedUrl("management", candidate, this.config, this.origin);
  }

  private validateDatasetBuildJob(
    response: JsonResponse<DatasetBuildJob>,
    expected: Partial<Pick<DatasetBuildJob, "job_id" | "dataset_id" | "version">> = {},
  ) {
    const data = response.data;
    try {
      assertValidDatasetKey(data.job_id);
      assertValidDatasetKey(data.dataset_id);
      assertValidDatasetKey(data.version);
      const path = `/api/v1/datasets/build-jobs/${data.job_id}`;
      this.checkDatasetOperationLink(response, data.status_url, path);
      this.checkDatasetOperationLink(response, data.result_url, `${path}/result`);
    } catch {
      invalidDatasetResponse(response);
    }
    if (!DATASET_BUILD_STATES.includes(data.state) || !SHA256_HEX_DIGEST.test(data.spec_digest) ||
        (data.error_code !== null && (typeof data.error_code !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/.test(data.error_code))) ||
        !Number.isSafeInteger(data.attempt_count) || data.attempt_count < 0 ||
        ![data.created_at, data.updated_at, data.deadline].every(Number.isFinite) ||
        Object.entries(expected).some(([key, value]) => data[key as keyof typeof expected] !== value)) {
      invalidDatasetResponse(response);
    }
    return response;
  }

  listTrainingJobs(
    params: DatasetPageParams & { readonly state?: TrainingJobDetailResponse["state"] } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<TrainingJobPageResponse>> {
    const search = datasetPageSearch(params);
    if (params.state !== undefined) search.set("state", params.state);
    return this.getManagementResource("/api/v1/training/jobs", options, search);
  }

  listTrainingRecipes(options: RequestOptions = {}) {
    return this.getManagementResource<TrainingRecipe[]>("/api/v1/training/recipes", options);
  }

  async getTrainingRecipe(recipeId: string, version: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<TrainingRecipeDetail>(
      `/api/v1/training/recipes/${assertValidDatasetKey(recipeId)}/versions/${assertValidDatasetKey(version)}`, options,
    );
    const recipe = response.data;
    if (recipe?.recipe?.id !== recipeId || recipe.recipe.version !== version ||
        typeof recipe.architecture !== "string" || typeof recipe.resource_profile_id !== "string" ||
        typeof recipe.input_schema_version !== "string" ||
        !(recipe.dataset_schema_version === null || typeof recipe.dataset_schema_version === "string") ||
        !Array.isArray(recipe.feature_shape) || recipe.feature_shape.some(value => !Number.isSafeInteger(value) || value < 1) ||
        !recipe.spec_schema || typeof recipe.spec_schema !== "object" || !recipe.submit_example?.spec ||
        recipe.submit_example.spec.recipe?.id !== recipeId ||
        recipe.submit_example.spec.recipe.version !== version) {
      invalidTrainingResponse(response);
    }
    return response;
  }

  listTrainingResourceProfiles(options: RequestOptions = {}) {
    return this.getManagementResource<TrainingResourceProfile[]>("/api/v1/training/resource-profiles", options);
  }

  async submitTraining(body: TrainingSubmission, key: string, options: RequestOptions = {}) {
    const response = await this.authorizedRequest<TrainingJobDetailResponse>(
      resolveOperationUrl("management", "/api/v1/training/jobs", this.config, this.origin),
      { method: "POST", body: JSON.stringify(body), extraHeaders: { "Idempotency-Key": validateIdempotencyKeyHeader(key) }, ...options },
    );
    if (response.status !== 202 || response.data?.retry_of_job_id !== (body.retry_of_job_id ?? null) ||
        (body.retry_of_job_id && response.data.job_id === body.retry_of_job_id)) invalidTrainingResponse(response);
    return this.validateTrainingJob(response, undefined, true);
  }

  async getTrainingJob(
    jobId: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<TrainingJobDetailResponse>> {
    const safeJobId = assertValidJobId(jobId);
    const url = options.advertisedUrl
      ? resolveTrustedTrainingJobStatusUrl(options.advertisedUrl, safeJobId, this.config, this.origin)
      : resolveOperationUrl("management", `/api/v1/training/jobs/${safeJobId}`, this.config, this.origin);
    return this.validateTrainingJob(await this.authorizedGet<TrainingJobDetailResponse>(url, options), jobId);
  }

  private validateTrainingJob(response: JsonResponse<TrainingJobDetailResponse>, expected?: string, admission = false) {
    const data = response.data;
    if (expected !== undefined && data?.job_id !== expected) invalidTrainingResponse(response, "JOB_IDENTITY_MISMATCH");
    if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
        typeof data.phase !== "string" || typeof data.state !== "string" ||
        (admission && !["ACCEPTED", "QUEUED", "RUNNING", "RETRY_WAIT", "CANCEL_REQUESTED",
          "NEEDS_RECONCILIATION", "SUCCEEDED", "FAILED", "CANCELLED"].includes(data.state))) {
      invalidTrainingResponse(response);
    }
    try {
      assertValidJobId(data.job_id);
      assertValidJobId(data.attempt_id);
      const statusUrl = resolveTrustedTrainingJobStatusUrl(data.status_url, data.job_id, this.config, this.origin);
      return { ...response, data: { ...data, status_url: statusUrl } };
    } catch {
      invalidTrainingResponse(response);
    }
  }

  async cancelTrainingJob(jobId: string, options: RequestOptions = {}) {
    const response = await this.authorizedRequest<TrainingJobDetailResponse>(
      resolveOperationUrl("management", `/api/v1/training/jobs/${assertValidJobId(jobId)}/cancel`, this.config, this.origin),
      { method: "POST", ...options },
    );
    if (response.status !== 202) invalidTrainingResponse(response);
    return this.validateTrainingJob(response, jobId, true);
  }

  async getTrainingJobSpec(jobId: string, options: RequestOptions = {}) {
    const response = await this.getManagementResource<TrainingJobSpec>(
      `/api/v1/training/jobs/${assertValidJobId(jobId)}/spec`, options,
    );
    const spec = response.data;
    if (spec?.job_id !== jobId || !SHA256_HEX_DIGEST.test(spec.spec_digest) ||
        !SHA256_HEX_DIGEST.test(spec.dataset?.content_digest ?? "") || !spec.recipe || !spec.model || !spec.training ||
        typeof spec.resource_profile_id !== "string" || typeof spec.schema_version !== "string" ||
        typeof spec.evaluation_policy !== "string" || typeof spec.feature_schema_version !== "string" ||
        typeof spec.output_contract_version !== "string") invalidTrainingResponse(response);
    try {
      for (const ref of [spec.recipe, spec.dataset]) {
        assertValidDatasetKey(ref.id);
        assertValidDatasetKey(ref.version);
      }
      if (spec.retry_of_job_id !== null) assertValidJobId(spec.retry_of_job_id);
    } catch {
      invalidTrainingResponse(response);
    }
    return response;
  }

  listTrainingAttempts(jobId: string, options: RequestOptions = {}) {
    return this.getManagementResource<TrainingAttempt[]>(
      `/api/v1/training/jobs/${assertValidJobId(jobId)}/attempts`, options,
    );
  }

  getTrainingMetrics(jobId: string, options: RequestOptions = {}) {
    return this.getManagementResource<TrainingMetrics>(
      `/api/v1/training/jobs/${assertValidJobId(jobId)}/metrics`, options,
    );
  }

  getTrainingBinding(bindingId: string, options: RequestOptions = {}) {
    return this.getManagementResource<TrainingBinding>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}`, options,
    );
  }

  listTrainingEvaluations(bindingId: string, offset: number, options: RequestOptions = {}) {
    return this.getManagementResource<TrainingSchemas["MetadataPage_EvaluationRecord_"]>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}/evaluation-results`,
      options, datasetPageSearch({ offset }),
    );
  }

  listDeployments(
    params: Pick<DatasetPageParams, "limit" | "offset"> & {
      endpoint_id?: string; state?: DeploymentRecord["state"]; environment?: DeploymentRecord["environment"];
    } = {},
    options: RequestOptions = {},
  ) {
    const search = governancePageSearch(params);
    if (params.endpoint_id) search.set("endpoint_id", assertValidEndpointId(params.endpoint_id));
    if (params.state) search.set("state", params.state);
    if (params.environment) search.set("environment", params.environment);
    return this.getManagementResource<ManagementComponents["schemas"]["MetadataPage_DeploymentRecord_"]>(
      "/api/v1/deployments", options, search,
    );
  }

  getDeployment(id: string, options: RequestOptions = {}) {
    return this.getManagementResource<DeploymentDetail>(
      `/api/v1/deployments/${assertValidDatasetKey(id)}`, options,
    );
  }

  listDeploymentEndpoints(offset: number, options: RequestOptions = {}) {
    return this.getManagementResource<ManagementComponents["schemas"]["MetadataPage_EndpointRecord_"]>(
      "/api/v1/deployments/endpoints", options, governancePageSearch({ offset }),
    );
  }

  getDeploymentEndpoint(id: string, options: RequestOptions = {}) {
    return this.getManagementResource<ManagementEndpoint>(
      `/api/v1/deployments/endpoints/${assertValidEndpointId(id)}`, options,
    );
  }

  listDeploymentHistory(id: string, offset: number, options: RequestOptions = {}) {
    return this.getManagementResource<ManagementComponents["schemas"]["MetadataPage_DeploymentRecord_"]>(
      `/api/v1/deployments/endpoints/${assertValidEndpointId(id)}/history`, options, governancePageSearch({ offset }),
    );
  }

  listDeploymentEvents(id: string, offset: number, options: RequestOptions = {}) {
    return this.getManagementResource<ManagementComponents["schemas"]["MetadataPage_DeploymentEvent_"]>(
      `/api/v1/deployments/${assertValidDatasetKey(id)}/events`, options, governancePageSearch({ offset }),
    );
  }

  deploy(body: DeploymentRequest, options: RequestOptions = {}) {
    return this.authorizedRequest<DeploymentAccepted>(
      resolveOperationUrl("management", "/api/v1/deployments", this.config, this.origin),
      { method: "POST", body: JSON.stringify(body), ...options },
    );
  }

  rollbackDeployment(id: string, options: RequestOptions = {}) {
    return this.authorizedRequest<DeploymentAccepted>(
      resolveOperationUrl("management", `/api/v1/deployments/${assertValidDatasetKey(id)}/rollback`, this.config, this.origin),
      { method: "POST", ...options },
    );
  }

  /** List immutable registered model bindings with bounded pagination and exact filters (FE10-T01). */
  listModelBindings(
    params: ModelBindingPageParams = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelBindingPageResponse>> {
    const search = governancePageSearch(params);
    if (params.registered_name !== undefined && params.registered_name !== "") {
      search.set("registered_name", assertValidModelName(params.registered_name));
    }
    if (params.model_version !== undefined && params.model_version !== "") {
      search.set("model_version", assertValidDatasetKey(params.model_version));
    }
    return this.getManagementResource<ModelBindingPageResponse>(
      "/api/v1/model_registry/bindings",
      options,
      search,
    );
  }

  /** Inspect exact model family version count (FE10-T01). */
  getModelFamily(
    name: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelFamilyResponse>> {
    return this.getManagementResource<ModelFamilyResponse>(
      `/api/v1/model_registry/models/${assertValidModelName(name)}`,
      options,
    );
  }

  /** Inspect exact immutable model binding detail (FE10-T02; reuses shared GET binding route). */
  getModelBinding(
    bindingId: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<TrainingBinding>> {
    return this.getTrainingBinding(bindingId, options);
  }

  /** Inspect published technical inference contract and reviewed usage (FE10-T03). */
  getModelContract(
    bindingId: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelContractResponse>> {
    return this.getManagementResource<ModelContractResponse>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}/contract`,
      options,
    );
  }

  /** Inspect authorization-sensitive model lineage (FE10-T04). */
  getModelLineage(
    bindingId: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelLineageResponse>> {
    return this.getManagementResource<ModelLineageResponse>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}/lineage`,
      options,
    );
  }

  /** List paginated persisted evaluation results for a binding, newest first (FE10-T05). */
  listModelEvaluationResults(
    bindingId: string,
    params: GovernancePageParams = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelEvaluationPageResponse>> {
    return this.getManagementResource<ModelEvaluationPageResponse>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}/evaluation-results`,
      options,
      governancePageSearch(params),
    );
  }

  /** List paginated immutable approvals for a binding, newest first (FE10-T07 / Approval History). */
  listModelApprovals(
    bindingId: string,
    params: GovernancePageParams = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelApprovalPageResponse>> {
    return this.getManagementResource<ModelApprovalPageResponse>(
      `/api/v1/model_registry/bindings/${assertValidDatasetKey(bindingId)}/approvals`,
      options,
      governancePageSearch(params),
    );
  }

  /**
   * Explicitly approve a verified model binding for a target environment (FE10-T06 / T07).
   * Non-idempotent: intentionally sends NO `Idempotency-Key` header and requires HTTP 201 Created.
   */
  async approveModelBinding(
    bindingId: string,
    body: ModelApprovalRequest,
    options: RequestOptions = {},
  ): Promise<JsonResponse<ModelApprovalResponse>> {
    const safeBindingId = assertValidDatasetKey(bindingId);
    assertValidDatasetKey(body.evaluation_id);
    if (body.environment !== "dev" && body.environment !== "staging" && body.environment !== "prod") {
      throw new UrlResolutionError("INVALID_APPROVAL_ENVIRONMENT", "Approval environment must be dev, staging, or prod");
    }
    const response = await this.authorizedRequest<ModelApprovalResponse>(
      resolveOperationUrl(
        "management",
        `/api/v1/model_registry/bindings/${safeBindingId}/approvals`,
        this.config,
        this.origin,
      ),
      {
        method: "POST",
        body: JSON.stringify({
          evaluation_id: body.evaluation_id,
          environment: body.environment,
        }),
        ...options,
      },
    );
    if (response.status !== 201) {
      throw new TransportError({
        kind: "invalid_response",
        message: `Expected HTTP 201 Created for model approval, received HTTP ${response.status}.`,
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "UNEXPECTED_APPROVAL_STATUS",
      });
    }
    return response;
  }

  /** List authorized governed Catalog discovery connection references (FE07-T01). */
  async listCatalogConnections(
    params: { readonly limit?: number; readonly offset?: number } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<CatalogConnectionsResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/catalog/connections${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<CatalogConnectionsResponse>(url, options);
  }

  /** List authorized catalogs for a governed discovery connection (FE07-T01). */
  async listCatalogs(
    connectionRef: string,
    params: { readonly limit?: number; readonly offset?: number } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<CatalogMetadataPageResponse>> {
    const safeConn = assertValidResourceIdentifier(connectionRef, "Connection reference");
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/catalog/${safeConn}/catalogs${suffix}`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedGet<CatalogMetadataPageResponse>(url, options);
    return this.validateCatalogMetadataPage(response);
  }

  /** List authorized schemas within a catalog (FE07-T01). */
  async listCatalogSchemas(
    connectionRef: string,
    params: { readonly catalog: string; readonly limit?: number; readonly offset?: number },
    options: RequestOptions = {},
  ): Promise<JsonResponse<CatalogMetadataPageResponse>> {
    const safeConn = assertValidResourceIdentifier(connectionRef, "Connection reference");
    const safeCatalog = assertValidCatalogIdentifier(params.catalog, "Catalog name");
    const search = new URLSearchParams();
    search.set("catalog", safeCatalog);
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const url = resolveOperationUrl(
      "management",
      `/api/v1/catalog/${safeConn}/schemas?${search.toString()}`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedGet<CatalogMetadataPageResponse>(url, options);
    return this.validateCatalogMetadataPage(response);
  }

  /** List authorized tables within a catalog schema (FE07-T01). */
  async listCatalogTables(
    connectionRef: string,
    params: {
      readonly catalog: string;
      readonly schema: string;
      readonly limit?: number;
      readonly offset?: number;
    },
    options: RequestOptions = {},
  ): Promise<JsonResponse<CatalogMetadataPageResponse>> {
    const safeConn = assertValidResourceIdentifier(connectionRef, "Connection reference");
    const safeCatalog = assertValidCatalogIdentifier(params.catalog, "Catalog name");
    const safeSchema = assertValidCatalogIdentifier(params.schema, "Schema name");
    const search = new URLSearchParams();
    search.set("catalog", safeCatalog);
    search.set("schema", safeSchema);
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const url = resolveOperationUrl(
      "management",
      `/api/v1/catalog/${safeConn}/tables?${search.toString()}`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedGet<CatalogMetadataPageResponse>(url, options);
    return this.validateCatalogMetadataPage(response);
  }

  /** List authorized columns and ingestion type support metadata for a table (FE07-T01). */
  async listCatalogColumns(
    connectionRef: string,
    params: {
      readonly catalog: string;
      readonly schema: string;
      readonly table: string;
      readonly limit?: number;
      readonly offset?: number;
    },
    options: RequestOptions = {},
  ): Promise<JsonResponse<CatalogMetadataPageResponse>> {
    const safeConn = assertValidResourceIdentifier(connectionRef, "Connection reference");
    const safeCatalog = assertValidCatalogIdentifier(params.catalog, "Catalog name");
    const safeSchema = assertValidCatalogIdentifier(params.schema, "Schema name");
    const safeTable = assertValidCatalogIdentifier(params.table, "Table name");
    const search = new URLSearchParams();
    search.set("catalog", safeCatalog);
    search.set("schema", safeSchema);
    search.set("table", safeTable);
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const url = resolveOperationUrl(
      "management",
      `/api/v1/catalog/${safeConn}/columns?${search.toString()}`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedGet<CatalogMetadataPageResponse>(url, options);
    return this.validateCatalogMetadataPage(response);
  }

  /** Discover approved immutable ingestion source versions eligible for ml:ingest (FE07-T02). */
  async listAvailableSources(
    params: { readonly limit?: number; readonly offset?: number } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<AvailableSourcePageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/ingestion/available-sources${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<AvailableSourcePageResponse>(url, options);
  }

  /**
   * Explicitly submit a durable ingestion job with a caller-supplied Idempotency-Key (FE07-T04).
   * Never automatically retried; caller owns idempotent recovery on ambiguous outcomes.
   */
  async submitIngestionJob(
    body: IngestionSubmitRequestBody,
    idempotencyKey: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<IngestionJobMetadataResponse>> {
    assertValidResourceIdentifier(body.source_id, "Source ID");
    assertValidResourceIdentifier(body.source_version, "Source version");
    validateIdempotencyKeyHeader(idempotencyKey);
    const url = resolveOperationUrl(
      "management",
      "/api/v1/ingestion/jobs",
      this.config,
      this.origin,
    );
    const response = await this.authorizedRequest<IngestionJobMetadataResponse>(url, {
      method: "POST",
      body: JSON.stringify(body),
      extraHeaders: { "Idempotency-Key": idempotencyKey },
      ...options,
    });
    return this.validateIngestionJobResponse(response, {
      expectedSourceId: body.source_id,
      expectedSourceVersion: body.source_version,
    });
  }

  /** List tenant/owner-scoped ingestion jobs using bounded metadata pagination (FE07-T05). */
  async listIngestionJobs(
    params: IngestionJobListParams = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<IngestionJobPageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    if (params.source_id !== undefined) {
      search.set("source_id", assertValidResourceIdentifier(params.source_id, "Source ID"));
    }
    if (params.source_version !== undefined) {
      search.set(
        "source_version",
        assertValidResourceIdentifier(params.source_version, "Source version"),
      );
    }
    if (params.state !== undefined) search.set("state", params.state);
    if (params.created_after !== undefined) {
      if (!Number.isFinite(params.created_after) || params.created_after < 0) {
        throw new TransportError({
          kind: "invalid_response",
          message: "created_after filter must be a non-negative finite UTC Unix timestamp",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "INVALID_TIME_FILTER",
        });
      }
      search.set("created_after", String(params.created_after));
    }
    if (params.created_before !== undefined) {
      if (!Number.isFinite(params.created_before) || params.created_before < 0) {
        throw new TransportError({
          kind: "invalid_response",
          message: "created_before filter must be a non-negative finite UTC Unix timestamp",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "INVALID_TIME_FILTER",
        });
      }
      search.set("created_before", String(params.created_before));
    }
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/ingestion/jobs${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<IngestionJobPageResponse>(url, options);
  }

  /** Read authoritative status for a single ingestion job (FE07-T05 / FE07-T06). */
  async getIngestionJob(
    jobId: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<IngestionJobMetadataResponse>> {
    const safeJobId = assertValidResourceIdentifier(jobId, "Ingestion job ID");
    const url = options.advertisedUrl
      ? resolveTrustedIngestionJobStatusUrl(
          options.advertisedUrl,
          safeJobId,
          this.config,
          this.origin,
        )
      : resolveOperationUrl(
          "management",
          `/api/v1/ingestion/jobs/${safeJobId}`,
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<IngestionJobMetadataResponse>(url, options);
    return this.validateIngestionJobResponse(response, { expectedJobId: safeJobId });
  }

  /** Read authoritative published snapshot result for a PUBLISHED ingestion job (FE07-T07). */
  async getIngestionJobResult(
    jobId: string,
    options: RequestOptions & {
      readonly advertisedUrl?: string;
      readonly expectedSnapshotId?: string;
      readonly expectedSourceId?: string;
      readonly expectedSourceVersion?: string;
    } = {},
  ): Promise<JsonResponse<RawSnapshotMetadataResponse>> {
    const safeJobId = assertValidResourceIdentifier(jobId, "Ingestion job ID");
    const url = options.advertisedUrl
      ? resolveTrustedIngestionJobResultUrl(
          options.advertisedUrl,
          safeJobId,
          this.config,
          this.origin,
        )
      : resolveOperationUrl(
          "management",
          `/api/v1/ingestion/jobs/${safeJobId}/result`,
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<RawSnapshotMetadataResponse>(url, options);
    return this.validateRawSnapshotResponse(response, {
      expectedJobId: safeJobId,
      ...(options.expectedSnapshotId !== undefined
        ? { expectedSnapshotId: options.expectedSnapshotId }
        : {}),
      ...(options.expectedSourceId !== undefined
        ? { expectedSourceId: options.expectedSourceId }
        : {}),
      ...(options.expectedSourceVersion !== undefined
        ? { expectedSourceVersion: options.expectedSourceVersion }
        : {}),
    });
  }

  /**
   * Request cancellation of an ingestion job (FE07-T06).
   * Requires ml:ingestion:cancel or ml:ingestion:operate. Never automatically retried.
   */
  async cancelIngestionJob(
    jobId: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<IngestionJobMetadataResponse>> {
    const safeJobId = assertValidResourceIdentifier(jobId, "Ingestion job ID");
    const url = resolveOperationUrl(
      "management",
      `/api/v1/ingestion/jobs/${safeJobId}/cancel`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedRequest<IngestionJobMetadataResponse>(url, {
      method: "POST",
      ...options,
    });
    return this.validateIngestionJobResponse(response, { expectedJobId: safeJobId });
  }

  /** List published immutable raw snapshots using bounded metadata pagination (FE07-T07). */
  async listRawSnapshots(
    params: RawSnapshotListParams = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<RawSnapshotPageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    if (params.source_id !== undefined) {
      search.set("source_id", assertValidResourceIdentifier(params.source_id, "Source ID"));
    }
    if (params.source_version !== undefined) {
      search.set(
        "source_version",
        assertValidResourceIdentifier(params.source_version, "Source version"),
      );
    }
    if (params.created_after !== undefined) {
      if (!Number.isFinite(params.created_after) || params.created_after < 0) {
        throw new TransportError({
          kind: "invalid_response",
          message: "created_after filter must be a non-negative finite UTC Unix timestamp",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "INVALID_TIME_FILTER",
        });
      }
      search.set("created_after", String(params.created_after));
    }
    if (params.created_before !== undefined) {
      if (!Number.isFinite(params.created_before) || params.created_before < 0) {
        throw new TransportError({
          kind: "invalid_response",
          message: "created_before filter must be a non-negative finite UTC Unix timestamp",
          status: null,
          requestId: null,
          contentType: null,
          errorCode: "INVALID_TIME_FILTER",
        });
      }
      search.set("created_before", String(params.created_before));
    }
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/ingestion/snapshots${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<RawSnapshotPageResponse>(url, options);
  }

  /** Read authoritative metadata for a single published raw snapshot (FE07-T07). */
  async getRawSnapshot(
    snapshotId: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<RawSnapshotMetadataResponse>> {
    const safeSnapshotId = assertValidResourceIdentifier(snapshotId, "Snapshot ID");
    const url = resolveOperationUrl(
      "management",
      `/api/v1/ingestion/snapshots/${safeSnapshotId}`,
      this.config,
      this.origin,
    );
    const response = await this.authorizedGet<RawSnapshotMetadataResponse>(url, options);
    return this.validateRawSnapshotResponse(response, { expectedSnapshotId: safeSnapshotId });
  }

  private validateCatalogMetadataPage(
    response: JsonResponse<CatalogMetadataPageResponse>,
  ): JsonResponse<CatalogMetadataPageResponse> {
    if (
      typeof response.data !== "object" ||
      response.data === null ||
      !Array.isArray(response.data.items) ||
      response.data.version_discovery !== "unavailable"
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

  private validateIngestionJobResponse(
    response: JsonResponse<IngestionJobMetadataResponse>,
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
        this.config,
        this.origin,
      );
      validatedResultUrl = resolveTrustedIngestionJobResultUrl(
        data.result_url,
        safeJobId,
        this.config,
        this.origin,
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

  private validateRawSnapshotResponse(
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

  private async authorizedGet<T>(
    resolvedUrl: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<T>> {
    return this.authorizedRequest<T>(resolvedUrl, { method: "GET", ...options });
  }

  private async authorizedRequest<T>(
    resolvedUrl: string,
    options: RequestOptions & {
      readonly method: "GET" | "POST";
      readonly body?: string;
      readonly extraHeaders?: Record<string, string>;
    },
  ): Promise<JsonResponse<T>> {
    if (!this.sessionManager) {
      throw new TransportError({
        kind: "http_error",
        message: "Shared SessionManager is required for authenticated Management requests",
        status: 401,
        requestId: null,
        contentType: null,
        errorCode: "NOT_AUTHENTICATED",
      });
    }
    const ctx = this.sessionManager.authorizeRequest("management", resolvedUrl);
    const combined = combineAbortSignals([ctx.signal, options.signal]);
    try {
      const response = await fetchJson<T>(resolvedUrl, {
        method: options.method,
        headers: options.extraHeaders ? { ...options.extraHeaders, ...ctx.headers } : ctx.headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: combined.signal,
        timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 10_000,
        authenticated: false,
        onStatusObserved: ctx.onStatusObserved,
        fetchImpl: this.fetchImpl,
      });
      if (!ctx.isStillCurrent()) {
        throw new TransportError({
          kind: "aborted",
          message: "Response discarded because initiating session ended",
          status: null,
          requestId: response.requestId,
          contentType: null,
          errorCode: "SESSION_SUPERSEDED",
        });
      }
      return response;
    } finally {
      combined.dispose();
    }
  }
}
