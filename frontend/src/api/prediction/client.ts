/** Thin Prediction Gateway client strictly typed from generated prediction.openapi.json. */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../config";
import type {
  components as PredictionComponents,
  paths as PredictionPaths,
} from "../generated/prediction";
import {
  fetchJson,
  TransportError,
  type AuthHeaderProvider,
  type JsonResponse,
} from "../transport/httpClient";
import {
  assertValidEndpointId,
  resolveAdvertisedUrl,
  resolveOperationUrl,
  resolveTrustedEndpointDetailUrl,
  resolveTrustedPredictUrl,
} from "../transport/urlResolver";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import type { SessionManager } from "../../shared/auth/sessionManager";
import {
  validateCapabilitiesResponse,
  type ValidatedCapability,
} from "../../shared/capabilities/capabilities";

export type PredictionPlatformInfo =
  PredictionPaths["/api/v1/platform/info"]["get"]["responses"][200]["content"]["application/json"];

export type PredictionLiveProbe =
  PredictionPaths["/health/live"]["get"]["responses"][200]["content"]["application/json"];

export type PredictionCapabilitiesResponse =
  PredictionPaths["/api/v1/platform/capabilities"]["get"]["responses"][200]["content"]["application/json"];

export type PredictionEndpointPageResponse =
  PredictionPaths["/api/v1/prediction/endpoints"]["get"]["responses"][200]["content"]["application/json"];

export type EndpointSummary = PredictionComponents["schemas"]["EndpointSummary"];
export type EndpointDetail =
  PredictionPaths["/api/v1/prediction/endpoints/{endpoint_id}"]["get"]["responses"][200]["content"]["application/json"];
export type PublicTechnicalContract = PredictionComponents["schemas"]["PublicTechnicalContract"];
export type GatewayPredictionResult =
  PredictionPaths["/api/v1/prediction/predict"]["post"]["responses"][200]["content"]["application/json"];
export type PredictionProvenance = PredictionComponents["schemas"]["PredictionProvenance"];

export interface PredictionClientOptions {
  readonly config?: PublicServicesConfig;
  readonly origin?: string;
  readonly timeoutMs?: number;
  /** Shared SessionManager for authenticated Prediction Gateway operations. */
  readonly sessionManager?: SessionManager;
  /** Legacy composition hook preserved for FE-PR01 compatibility; unused on public routes. */
  readonly getAuthHeaders?: AuthHeaderProvider;
  readonly fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function validatePredictionLinks(
  info: PredictionPlatformInfo,
  config: PublicServicesConfig,
  origin: string | undefined,
): PredictionPlatformInfo {
  const swaggerUrl = resolveAdvertisedUrl("prediction", info.swagger_url, config, origin);
  const redocUrl = resolveAdvertisedUrl("prediction", info.redoc_url, config, origin);
  const openapiUrl = resolveAdvertisedUrl("prediction", info.openapi_url, config, origin);
  const capabilitiesUrl = resolveAdvertisedUrl(
    "prediction",
    info.capabilities_url,
    config,
    origin,
  );
  const identity = info.identity
    ? {
        login_url: resolveAdvertisedUrl("prediction", info.identity.login_url, config, origin, {
          allowTrustedIdentity: true,
        }),
        me_url: resolveAdvertisedUrl("prediction", info.identity.me_url, config, origin, {
          allowTrustedIdentity: true,
        }),
        logout_url: resolveAdvertisedUrl("prediction", info.identity.logout_url, config, origin, {
          allowTrustedIdentity: true,
        }),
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

export class PredictionApiClient {
  private readonly config: PublicServicesConfig;
  private readonly origin: string | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly sessionManager: SessionManager | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  readonly getAuthHeaders: AuthHeaderProvider | undefined;

  constructor(options: PredictionClientOptions = {}) {
    this.config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
    this.origin = options.origin;
    this.timeoutMs = options.timeoutMs;
    this.sessionManager = options.sessionManager;
    this.fetchImpl = options.fetchImpl;
    this.getAuthHeaders = options.getAuthHeaders;
  }

  /** Fetch public Prediction Gateway discovery metadata (never attaches credentials). */
  async getPlatformInfo(
    options: RequestOptions = {},
  ): Promise<JsonResponse<PredictionPlatformInfo>> {
    const url = resolveOperationUrl(
      "prediction",
      "/api/v1/platform/info",
      this.config,
      this.origin,
    );
    const response = await fetchJson<PredictionPlatformInfo>(url, {
      method: "GET",
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 10_000,
      authenticated: false,
      fetchImpl: this.fetchImpl,
    });

    if (
      typeof response.data !== "object" ||
      response.data === null ||
      response.data.service !== this.config.prediction.expectedRole
    ) {
      const observed =
        typeof response.data === "object" && response.data !== null
          ? String((response.data as { service?: unknown }).service ?? "missing")
          : "non-object";
      throw new TransportError({
        kind: "role_mismatch",
        message: `Expected Prediction Gateway service role '${this.config.prediction.expectedRole}', observed '${observed}'`,
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "ROLE_MISMATCH",
      });
    }

    return {
      ...response,
      data: validatePredictionLinks(response.data, this.config, this.origin),
    };
  }

  /** Optional unauthenticated Gateway liveness probe through the configured prefix. */
  async checkLive(options: RequestOptions = {}): Promise<JsonResponse<PredictionLiveProbe>> {
    const url = resolveOperationUrl("prediction", "/health/live", this.config, this.origin);
    return fetchJson<PredictionLiveProbe>(url, {
      method: "GET",
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 5_000,
      authenticated: false,
      fetchImpl: this.fetchImpl,
    });
  }

  /** Fetch and validate authenticated Prediction Gateway capabilities under the shared session. */
  async getCapabilities(
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<readonly ValidatedCapability[]>> {
    const url = options.advertisedUrl
      ? resolveAdvertisedUrl("prediction", options.advertisedUrl, this.config, this.origin)
      : resolveOperationUrl(
          "prediction",
          "/api/v1/platform/capabilities",
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<PredictionCapabilitiesResponse>(url, options);
    const validated = validateCapabilitiesResponse(
      "prediction",
      response.data.items,
      this.config,
      this.origin,
    );
    return { ...response, data: validated };
  }

  /** Representative authenticated cursor-paginated read (Prediction Gateway endpoints). */
  async listEndpoints(
    params: { readonly limit?: number; readonly cursor?: string | null } = {},
    options: RequestOptions = {},
  ): Promise<JsonResponse<PredictionEndpointPageResponse>> {
    const search = new URLSearchParams();
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.cursor) search.set("cursor", params.cursor);
    const suffix = search.toString() ? `?${search.toString()}` : "";
    const url = resolveOperationUrl(
      "prediction",
      `/api/v1/prediction/endpoints${suffix}`,
      this.config,
      this.origin,
    );
    return this.authorizedGet<PredictionEndpointPageResponse>(url, options);
  }

  /**
   * Fetch authenticated endpoint detail and technical contract (FE03-T04).
   * Validates advertised detail_url, returned endpoint_id, and advertised predict_url.
   */
  async getEndpointDetail(
    endpointId: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<EndpointDetail>> {
    const safeEndpointId = assertValidEndpointId(endpointId);
    const url = options.advertisedUrl
      ? resolveTrustedEndpointDetailUrl(
          options.advertisedUrl,
          safeEndpointId,
          this.config,
          this.origin,
        )
      : resolveOperationUrl(
          "prediction",
          `/api/v1/prediction/endpoints/${safeEndpointId}`,
          this.config,
          this.origin,
        );
    const response = await this.authorizedGet<EndpointDetail>(url, options);
    if (response.data.endpoint_id !== endpointId) {
      throw new TransportError({
        kind: "invalid_response",
        message: "Endpoint detail response identity did not match requested endpoint",
        status: response.status,
        requestId: response.requestId,
        contentType: response.contentType,
        errorCode: "ENDPOINT_IDENTITY_MISMATCH",
      });
    }
    const validatedDetailUrl = resolveTrustedEndpointDetailUrl(
      response.data.detail_url,
      endpointId,
      this.config,
      this.origin,
    );
    const validatedPredictUrl = resolveTrustedPredictUrl(
      response.data.predict_url,
      this.config,
      this.origin,
    );
    return {
      ...response,
      data: {
        ...response.data,
        detail_url: validatedDetailUrl,
        predict_url: validatedPredictUrl,
      },
    };
  }

  /**
   * Execute a real prediction POST using the exact pre-validated, size-measured serialized JSON
   * string (FE03-T07). Never automatically retried.
   */
  async predict(
    serializedBody: string,
    options: RequestOptions & { readonly advertisedUrl?: string } = {},
  ): Promise<JsonResponse<GatewayPredictionResult>> {
    const url = options.advertisedUrl
      ? resolveTrustedPredictUrl(options.advertisedUrl, this.config, this.origin)
      : resolveOperationUrl(
          "prediction",
          "/api/v1/prediction/predict",
          this.config,
          this.origin,
        );
    return this.authorizedPost<GatewayPredictionResult>(url, serializedBody, options);
  }

  private async authorizedGet<T>(
    resolvedUrl: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<T>> {
    return this.authorizedRequest<T>("GET", resolvedUrl, undefined, options);
  }

  private async authorizedPost<T>(
    resolvedUrl: string,
    serializedBody: string,
    options: RequestOptions = {},
  ): Promise<JsonResponse<T>> {
    return this.authorizedRequest<T>("POST", resolvedUrl, serializedBody, {
      ...options,
      timeoutMs: options.timeoutMs ?? this.timeoutMs ?? 60_000,
    });
  }

  private async authorizedRequest<T>(
    method: "GET" | "POST",
    resolvedUrl: string,
    body: string | undefined,
    options: RequestOptions = {},
  ): Promise<JsonResponse<T>> {
    if (!this.sessionManager) {
      throw new TransportError({
        kind: "http_error",
        message: "Shared SessionManager is required for authenticated Prediction requests",
        status: 401,
        requestId: null,
        contentType: null,
        errorCode: "NOT_AUTHENTICATED",
      });
    }
    const ctx = this.sessionManager.authorizeRequest("prediction", resolvedUrl);
    const combined = combineAbortSignals([ctx.signal, options.signal]);
    try {
      const response = await fetchJson<T>(resolvedUrl, {
        method,
        ...(body !== undefined ? { body } : {}),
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
