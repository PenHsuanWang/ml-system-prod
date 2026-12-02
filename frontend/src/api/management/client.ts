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
  assertValidJobId,
  resolveAdvertisedUrl,
  resolveOperationUrl,
  resolveTrustedTrainingJobStatusUrl,
} from "../transport/urlResolver";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import type { SessionManager } from "../../shared/auth/sessionManager";
import {
  validateCapabilitiesResponse,
  type ValidatedCapability,
} from "../../shared/capabilities/capabilities";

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

  private async authorizedGet<T>(
    resolvedUrl: string,
    options: RequestOptions = {},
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
        method: "GET",
        headers: ctx.headers,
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
