/** Explicit application composition wiring one shared SessionManager across both typed API clients and TanStack Query. */

import { DEFAULT_PUBLIC_SERVICES_CONFIG, type PublicServicesConfig } from "../api/config";
import { ManagementApiClient } from "../api/management/client";
import { PredictionApiClient } from "../api/prediction/client";
import { SessionManager } from "../shared/auth/sessionManager";
import { SessionQueryCacheManager } from "../shared/query/sessionQueryCache";

export interface FrontendRuntime {
  readonly config: PublicServicesConfig;
  readonly sessionManager: SessionManager;
  readonly queryCache: SessionQueryCacheManager;
  readonly managementClient: ManagementApiClient;
  readonly predictionClient: PredictionApiClient;
  readonly dispose: () => void;
}

export function createFrontendRuntime(
  options: {
    readonly config?: PublicServicesConfig;
    readonly origin?: string;
    readonly fetchImpl?: typeof fetch;
  } = {},
): FrontendRuntime {
  const config = options.config ?? DEFAULT_PUBLIC_SERVICES_CONFIG;
  const sessionManager = new SessionManager({
    config,
    requireDiscoveredIdentity: true,
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const queryCache = new SessionQueryCacheManager(sessionManager);
  const managementClient = new ManagementApiClient({
    config,
    sessionManager,
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const predictionClient = new PredictionApiClient({
    config,
    sessionManager,
    ...(options.origin ? { origin: options.origin } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  return {
    config,
    sessionManager,
    queryCache,
    managementClient,
    predictionClient,
    dispose: () => {
      queryCache.dispose();
      sessionManager.dispose();
    },
  };
}
