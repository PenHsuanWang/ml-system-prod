/**
 * Reusable protected query key conventions, view-state classification, and targeted
 * session-fenced cache invalidation helpers (FE05-T02).
 *
 * Built strictly on `SessionQueryCacheManager` and `buildProtectedQueryKeyFromPrincipal`
 * without duplicating QueryClient ownership, adding a second retry owner, or introducing
 * a global event bus.
 */

import type { ServiceKey } from "../../api/config";
import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { SessionPrincipal, SessionSnapshot } from "../auth/sessionManager";
import type { ApiFailure } from "../errors/apiFailure";
import {
  buildProtectedQueryKeyFromPrincipal,
  type SessionQueryCacheManager,
} from "./sessionQueryCache";

export type QueryKeyQualifier = string | number | boolean | null;

export interface ProtectedResourceScope {
  readonly service: ServiceKey;
  readonly resource: string;
  readonly qualifiers?: readonly QueryKeyQualifier[] | undefined;
}

/**
 * Standard resource key prefixes for targeted invalidation across ML Platform features.
 * Feature consumers explicitly declare which affected scopes to invalidate after a mutation.
 */
export const PROTECTED_RESOURCE_SCOPES = Object.freeze({
  // Data Discovery & Ingestion (FE-PR07)
  catalogEntries: { service: "management", resource: "catalog-entries" } as const,
  ingestionSources: { service: "management", resource: "ingestion-sources" } as const,
  availableSources: { service: "management", resource: "ingestion-available-sources" } as const,
  ingestionJobs: { service: "management", resource: "ingestion-jobs" } as const,
  ingestionJobDetail: { service: "management", resource: "ingestion-job-detail" } as const,
  rawSnapshots: { service: "management", resource: "raw-snapshots" } as const,
  // Dataset Workspace (FE-PR08)
  datasets: { service: "management", resource: "datasets" } as const,
  datasetVersions: { service: "management", resource: "dataset-versions" } as const,
  datasetMetadata: { service: "management", resource: "dataset-metadata" } as const,
  datasetLineage: { service: "management", resource: "dataset-lineage" } as const,
  datasetBuilderVersion: { service: "management", resource: "dataset-builder-version" } as const,
  datasetBuildResults: { service: "management", resource: "dataset-build-results" } as const,
  datasetBuilders: { service: "management", resource: "dataset-builders" } as const,
  datasetBuildJobs: { service: "management", resource: "dataset-build-jobs" } as const,
  datasetBuildJobDetail: { service: "management", resource: "dataset-build-job-detail" } as const,
  // Training Studio (FE-PR09)
  trainingRecipes: { service: "management", resource: "training-recipes" } as const,
  trainingRecipeDetail: { service: "management", resource: "training-recipe-detail" } as const,
  trainingProfiles: { service: "management", resource: "training-profiles" } as const,
  trainingSpec: { service: "management", resource: "training-job-spec" } as const,
  trainingAttempts: { service: "management", resource: "training-attempts" } as const,
  trainingMetrics: { service: "management", resource: "training-metrics" } as const,
  trainingBinding: { service: "management", resource: "training-binding" } as const,
  trainingEvaluations: { service: "management", resource: "training-evaluations" } as const,
  trainingJobs: { service: "management", resource: "training-jobs" } as const,
  trainingJobDetail: { service: "management", resource: "training-job-detail" } as const,
  // Overview previews (FE-PR04)
  overviewDatasets: { service: "management", resource: "overview-datasets" } as const,
  overviewTrainingJobs: { service: "management", resource: "overview-training-jobs" } as const,
  overviewEndpoints: { service: "prediction", resource: "overview-endpoints" } as const,
  // Model Governance (FE-PR10)
  modelFamilies: { service: "management", resource: "model-families" } as const,
  modelBindings: { service: "management", resource: "model-bindings" } as const,
  modelBindingDetail: { service: "management", resource: "model-binding-detail" } as const,
  modelContract: { service: "management", resource: "model-contract" } as const,
  modelLineage: { service: "management", resource: "model-lineage" } as const,
  modelEvaluations: { service: "management", resource: "model-evaluations" } as const,
  modelApprovals: { service: "management", resource: "model-approvals" } as const,
  // Deployments & Prediction Portal (FE-PR11 / FE-PR06)
  deployments: { service: "management", resource: "deployments" } as const,
  deploymentDetail: { service: "management", resource: "deployment-detail" } as const,
  deploymentStatus: { service: "management", resource: "deployment-status" } as const,
  deploymentHistory: { service: "management", resource: "deployment-history" } as const,
  deploymentEvents: { service: "management", resource: "deployment-events" } as const,
  managementEndpoints: { service: "management", resource: "management-endpoints" } as const,
  portalEndpoints: { service: "prediction", resource: "portal-endpoints" } as const,
  endpointDetail: { service: "prediction", resource: "endpoint-detail" } as const,
});

/**
 * Construct a protected query key bound to deployment profile, session epoch, tenant, principal,
 * service, resource, and optional qualifiers. Returns a safe non-protected sentinel key when
 * unauthenticated so callers can pass it to `useQuery(..., { enabled: false })`.
 */
export function buildScopedProtectedQueryKey(
  session: Pick<SessionSnapshot, "epoch" | "principal">,
  scope: ProtectedResourceScope,
  deploymentProfile: string = CONTRACT_BUILD_METADATA.deployment_profile,
): readonly QueryKeyQualifier[] {
  if (!session.principal) {
    return Object.freeze(["anonymous", scope.service, scope.resource]);
  }
  return buildProtectedQueryKeyFromPrincipal(
    deploymentProfile,
    session.epoch,
    session.principal,
    scope.service,
    scope.resource,
    scope.qualifiers,
  );
}

/**
 * Build a resource-family prefix key (without pagination/filter qualifiers) for targeted
 * prefix invalidation of one resource collection under a specific session epoch and principal.
 */
export function buildProtectedResourcePrefix(
  epoch: number,
  principal: SessionPrincipal,
  service: ServiceKey,
  resource: string,
  deploymentProfile: string = CONTRACT_BUILD_METADATA.deployment_profile,
): readonly QueryKeyQualifier[] {
  return buildProtectedQueryKeyFromPrincipal(
    deploymentProfile,
    epoch,
    principal,
    service,
    resource,
  );
}

export interface ProtectedInvalidationTarget {
  readonly service: ServiceKey;
  readonly resource: string;
  /** When omitted, invalidates all cached pages/variants under this resource prefix. */
  readonly qualifiers?: readonly QueryKeyQualifier[] | undefined;
  /** Set true only when targeting one exact qualified query key. */
  readonly exact?: boolean | undefined;
}

/**
 * Perform targeted, session-fenced cache invalidation for explicitly enumerated resource scopes.
 *
 * - Uses `SessionQueryCacheManager.runIfEpochCurrent(initiatingEpoch, ...)` so a late mutation
 *   callback from an expired or switched session can NEVER invalidate or disturb the active session.
 * - Never invalidates unrelated caches or runs a global `invalidateQueries()`.
 */
export async function invalidateProtectedScopes(params: {
  readonly queryCache: SessionQueryCacheManager;
  readonly initiatingEpoch: number;
  readonly principal: SessionPrincipal;
  readonly targets: readonly ProtectedInvalidationTarget[];
  readonly deploymentProfile?: string | undefined;
}): Promise<boolean> {
  const {
    queryCache,
    initiatingEpoch,
    principal,
    targets,
    deploymentProfile = CONTRACT_BUILD_METADATA.deployment_profile,
  } = params;

  if (targets.length === 0) {
    return !queryCache.isEpochFenced(initiatingEpoch);
  }

  const task = queryCache.runIfEpochCurrent(initiatingEpoch, async (client) => {
    await Promise.all(
      targets.map((target) => {
        const queryKey = buildProtectedQueryKeyFromPrincipal(
          deploymentProfile,
          initiatingEpoch,
          principal,
          target.service,
          target.resource,
          target.qualifiers,
        );
        return client.invalidateQueries({
          queryKey,
          exact: Boolean(target.exact && target.qualifiers && target.qualifiers.length > 0),
        });
      }),
    );
  });

  if (task === undefined) {
    return false;
  }
  await task;
  return true;
}

/**
 * Immediately purge a protected query entry when authorization (401/403) or resource visibility
 * (404) is lost so previously cached protected data cannot remain in memory for that scope.
 */
export function purgeProtectedQueryOnAuthLoss(params: {
  readonly queryCache: SessionQueryCacheManager;
  readonly initiatingEpoch: number;
  readonly queryKey: readonly QueryKeyQualifier[];
}): boolean {
  const executed = params.queryCache.runIfEpochCurrent(params.initiatingEpoch, (client) => {
    client.removeQueries({ queryKey: params.queryKey, exact: true });
    return true;
  });
  return executed === true;
}

export type ProtectedQueryViewState<TData> =
  | { readonly kind: "unauthenticated"; readonly data: null; readonly shouldPurgeCache: false }
  | { readonly kind: "loading"; readonly data: null; readonly shouldPurgeCache: false }
  | {
      readonly kind: "authorized";
      readonly data: TData;
      readonly isRefetching: boolean;
      readonly shouldPurgeCache: false;
    }
  | { readonly kind: "empty"; readonly data: TData; readonly shouldPurgeCache: false }
  | {
      readonly kind: "forbidden";
      readonly data: null;
      readonly failure: ApiFailure | null;
      readonly shouldPurgeCache: boolean;
    }
  | {
      readonly kind: "not_found";
      readonly data: null;
      readonly failure: ApiFailure;
      readonly shouldPurgeCache: true;
    }
  | {
      readonly kind: "unavailable";
      readonly data: null;
      readonly failure: ApiFailure;
      readonly shouldPurgeCache: false;
    }
  | {
      readonly kind: "invalid";
      readonly data: null;
      readonly failure: ApiFailure;
      readonly shouldPurgeCache: false;
    }
  | {
      readonly kind: "error";
      readonly data: null;
      readonly failure: ApiFailure;
      readonly shouldPurgeCache: false;
    };

/**
 * Resolve a consistent, fail-closed UI state from a protected TanStack Query result.
 *
 * - Never turns 403 or 404 into `"empty"`.
 * - Never exposes stale cached protected `data` when `isError` is true or required capability is lost.
 * - Flags `shouldPurgeCache: true` on 401/403/404 or capability loss.
 */
export function resolveProtectedQueryViewState<TData>(params: {
  readonly isAuthenticated: boolean;
  readonly hasCapability?: boolean | undefined;
  readonly isPending: boolean;
  readonly isFetching?: boolean | undefined;
  readonly isError: boolean;
  readonly data: TData | undefined;
  readonly failure: ApiFailure | null;
  readonly isEmpty?: ((data: TData) => boolean) | undefined;
}): ProtectedQueryViewState<TData> {
  if (!params.isAuthenticated) {
    return { kind: "unauthenticated", data: null, shouldPurgeCache: false };
  }
  if (params.hasCapability === false) {
    return { kind: "forbidden", data: null, failure: null, shouldPurgeCache: true };
  }
  if (params.isError && params.failure !== null) {
    const f = params.failure;
    if (f.status === 401 || f.status === 403) {
      return { kind: "forbidden", data: null, failure: f, shouldPurgeCache: true };
    }
    if (f.status === 404) {
      return { kind: "not_found", data: null, failure: f, shouldPurgeCache: true };
    }
    if (f.outcome === "unavailable") {
      return { kind: "unavailable", data: null, failure: f, shouldPurgeCache: false };
    }
    if (f.causeKind === "invalid_json" || f.code === "INVALID_RESPONSE") {
      return { kind: "invalid", data: null, failure: f, shouldPurgeCache: false };
    }
    return { kind: "error", data: null, failure: f, shouldPurgeCache: false };
  }
  if (params.isPending || params.data === undefined) {
    return { kind: "loading", data: null, shouldPurgeCache: false };
  }
  if (params.isEmpty && params.isEmpty(params.data)) {
    return { kind: "empty", data: params.data, shouldPurgeCache: false };
  }
  return {
    kind: "authorized",
    data: params.data,
    isRefetching: Boolean(params.isFetching),
    shouldPurgeCache: false,
  };
}
