/** Thin Management API client strictly typed from generated management.openapi.json. */

import {
  DEFAULT_PUBLIC_SERVICES_CONFIG,
  type PublicServicesConfig,
} from "../config";
import type { paths as ManagementPaths } from "../generated/management";
import {
  fetchJson,
  TransportError,
  type AuthHeaderProvider,
  type JsonResponse,
} from "../transport/httpClient";
import { resolveAdvertisedUrl, resolveOperationUrl } from "../transport/urlResolver";

export type ManagementPlatformInfo =
  ManagementPaths["/api/v1/platform/info"]["get"]["responses"][200]["content"]["application/json"];

export interface ManagementClientOptions {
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
  private readonly fetchImpl: typeof fetch | undefined;
  /** Reserved for authenticated Management endpoints in FE-PR02. */
  readonly getAuthHeaders: AuthHeaderProvider | undefined;

  constructor(options: ManagementClientOptions = {}) {
    this.config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
    this.origin = options.origin;
    this.timeoutMs = options.timeoutMs;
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
        rawTextPreview: null,
      });
    }

    return {
      ...response,
      data: validateManagementLinks(response.data, this.config, this.origin),
    };
  }
}
