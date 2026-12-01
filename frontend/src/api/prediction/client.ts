/** Thin Prediction Gateway client strictly typed from generated prediction.openapi.json. */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../config";
import type { paths as PredictionPaths } from "../generated/prediction";
import {
  fetchJson,
  TransportError,
  type AuthHeaderProvider,
  type JsonResponse,
} from "../transport/httpClient";
import { resolveAdvertisedUrl, resolveOperationUrl } from "../transport/urlResolver";

export type PredictionPlatformInfo =
  PredictionPaths["/api/v1/platform/info"]["get"]["responses"][200]["content"]["application/json"];

export type PredictionLiveProbe =
  PredictionPaths["/health/live"]["get"]["responses"][200]["content"]["application/json"];

export interface PredictionClientOptions {
  readonly config?: PublicServicesConfig;
  readonly origin?: string;
  readonly timeoutMs?: number;
  /** Composition hook for the future FE-PR02 Session Manager; unused on public routes. */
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
  private readonly fetchImpl: typeof fetch | undefined;
  /** Reserved for authenticated Prediction endpoints in FE-PR02/FE-PR03. */
  readonly getAuthHeaders: AuthHeaderProvider | undefined;

  constructor(options: PredictionClientOptions = {}) {
    this.config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
    this.origin = options.origin;
    this.timeoutMs = options.timeoutMs;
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
        rawTextPreview: null,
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
}
