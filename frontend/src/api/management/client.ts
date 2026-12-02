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
  assertValidJobId,
  assertValidResourceIdentifier,
  resolveAdvertisedUrl,
  resolveOperationUrl,
  resolveTrustedIngestionJobResultUrl,
  resolveTrustedIngestionJobStatusUrl,
  resolveTrustedTrainingJobStatusUrl,
} from "../transport/urlResolver";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import type { SessionManager } from "../../shared/auth/sessionManager";
import {
  validateCapabilitiesResponse,
  type ValidatedCapability,
} from "../../shared/capabilities/capabilities";

const VISIBLE_ASCII_IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

function validateIdempotencyKeyHeader(key: string): string {
  if (typeof key !== "string" || !VISIBLE_ASCII_IDEMPOTENCY_KEY.test(key)) {
    throw new TransportError({
      kind: "invalid_response",
      message: "Idempotency-Key must be 1-128 visible ASCII characters",
      status: null,
      requestId: null,
      contentType: null,
      errorCode: "INVALID_IDEMPOTENCY_KEY",
    });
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

  /** Representative authenticated nullable-offset MetadataPage read (datasets). */
  async listDatasets(
    params: { readonly limit?: number; readonly offset?: number } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<DatasetFamilyPageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/datasets${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<DatasetFamilyPageResponse>(url, options);
  }

  /** Representative authenticated nullable-offset MetadataPage read (training jobs). */
  async listTrainingJobs(
    params: { readonly limit?: number; readonly offset?: number } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<TrainingJobPageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined) search.set("offset", String(params.offset));
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "management",
      `/api/v1/training/jobs${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<TrainingJobPageResponse>(url, options);
  }

  /**
   * Read authoritative status for a single Training Job (FE03-T09).
   * Validates advertised status_url and confirms matching job_id.
   */
  async getTrainingJob(
    jobId: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<TrainingJobDetailResponse>> {
    const safeJobId = assertValidJobId(jobId);
    const url = options.advertisedUrl
      ? resolveTrustedTrainingJobStatusUrl(
          options.advertisedUrl,
          safeJobId,
          this.config,
          this.origin,
        )
      : resolveOperationUrl(
          "management",
          `/api/v1/training/jobs/${safeJobId}`,
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<TrainingJobDetailResponse>(url, options);
    if (response.data.job_id !== jobId) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Training job response identity did not match requested job ID",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "JOB_IDENTITY_MISMATCH",
      });
    }
    const validatedStatusUrl = resolveTrustedTrainingJobStatusUrl(
      response.data.status_url,
      jobId,
      this.config,
      this.origin,
    );
    return {
      ...response,
      data: {
        ...response.data,
        status_url: validatedStatusUrl,
      },
    };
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
    return this.validateIngestionJobResponse(response);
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
    return this.validateIngestionJobResponse(response, safeJobId);
  }

  /** Read authoritative published snapshot result for a PUBLISHED ingestion job (FE07-T07). */
  async getIngestionJobResult(
    jobId: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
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
    return this.validateRawSnapshotResponse(response, { expectedJobId: safeJobId });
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
    return this.validateIngestionJobResponse(response, safeJobId);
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
    expectedJobId?: string,
  ): JsonResponse<IngestionJobMetadataResponse> {
    if (
      typeof response.data !== "object" ||
      response.data === null ||
      typeof response.data.job_id !== "string" ||
      response.data.job_id.length === 0
    ) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Ingestion job response did not include a valid job identifier",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "INVALID_INGESTION_JOB_RESPONSE",
      });
    }
    if (expectedJobId !== undefined && response.data.job_id !== expectedJobId) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Ingestion job response identity did not match requested job ID",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "JOB_IDENTITY_MISMATCH",
      });
    }
    const safeJobId = assertValidResourceIdentifier(response.data.job_id, "Ingestion job ID");
    const validatedStatusUrl = resolveTrustedIngestionJobStatusUrl(
      response.data.status_url,
      safeJobId,
      this.config,
      this.origin,
    );
    const validatedResultUrl = resolveTrustedIngestionJobResultUrl(
      response.data.result_url,
      safeJobId,
      this.config,
      this.origin,
    );
    return {
      ...response,
      data: {
        ...response.data,
        status_url: validatedStatusUrl,
        result_url: validatedResultUrl,
      },
    };
  }

  private validateRawSnapshotResponse(
    response: JsonResponse<RawSnapshotMetadataResponse>,
    expected: { readonly expectedJobId?: string; readonly expectedSnapshotId?: string },
  ): JsonResponse<RawSnapshotMetadataResponse> {
    if (
      typeof response.data !== "object" ||
      response.data === null ||
      typeof response.data.snapshot_id !== "string" ||
      response.data.snapshot_id.length === 0 ||
      typeof response.data.manifest_digest !== "string" ||
      response.data.manifest_digest.length === 0
    ) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Published raw snapshot response lacked authoritative snapshot_id or manifest_digest",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "INVALID_SNAPSHOT_RESPONSE",
      });
    }
    if (expected.expectedJobId !== undefined && response.data.job_id !== expected.expectedJobId) {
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
      response.data.snapshot_id !== expected.expectedSnapshotId
    ) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Raw snapshot response identity did not match requested snapshot ID",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "SNAPSHOT_IDENTITY_MISMATCH",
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
