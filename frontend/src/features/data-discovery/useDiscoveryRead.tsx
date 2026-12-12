import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import type { RequestOptions } from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  buildScopedProtectedQueryKey, purgeProtectedQueryOnAuthLoss, resolveProtectedQueryViewState,
  type ProtectedQueryViewState, type QueryKeyQualifier,
} from "../../shared/query/queryConventions";
import { ErrorState, ForbiddenState, LoadingState, UnavailableState } from "../../shared/ui";

export interface DiscoveryWorkspace {
  runtime: FrontendRuntime;
  session: SessionSnapshot;
}

export function invalidMetadata(): never {
  throw new TransportError({
    kind: "invalid_response", errorCode: "INVALID_RESPONSE", message: "Invalid metadata response.",
    status: null, requestId: null, contentType: null,
  });
}

export const resourceId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function names(value: string[], validate: (value: string) => boolean) {
  if (!Array.isArray(value) || value.length > 256 || new Set(value).size !== value.length ||
      value.some(item => typeof item !== "string" || !validate(item))) invalidMetadata();
  return value;
}

export function useDiscoveryRead<T>(
  workspace: DiscoveryWorkspace, resource: string, qualifiers: readonly QueryKeyQualifier[],
  read: (options: RequestOptions) => Promise<T>, enabled = true,
) {
  const { runtime, session } = workspace;
  const key = buildScopedProtectedQueryKey(session, { service: "management", resource, qualifiers });
  const authenticated = session.status === "authenticated" && session.principal !== null;
  const query = useQuery({
    queryKey: key,
    enabled: enabled && authenticated,
    queryFn: ({ signal }) => read({ signal, timeoutMs: 35_000 }),
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const failure = query.isError ? normalizeApiFailure(query.error, {
    service: "management", operationKind: "read",
  }) : null;
  const view = resolveProtectedQueryViewState({
    isAuthenticated: authenticated, hasCapability: enabled,
    isPending: query.isPending || query.isFetching, isError: query.isError, failure, data: query.data,
  });
  useEffect(() => {
    if (view.shouldPurgeCache && query.data !== undefined) {
      purgeProtectedQueryOnAuthLoss({ queryCache: runtime.queryCache, initiatingEpoch: session.epoch, queryKey: key });
    }
  }, [view.shouldPurgeCache, query.data, runtime.queryCache, session.epoch, key]);
  return { view, refresh: () => void query.refetch() };
}

export function DiscoveryReadState<T>({ view, refresh }: {
  view: ProtectedQueryViewState<T>; refresh: () => void;
}) {
  switch (view.kind) {
    case "authorized": case "empty": return null;
    case "loading": return <LoadingState message="Reading authorized metadata…" />;
    case "forbidden": case "unauthenticated": return <ForbiddenState title="Access restricted"
      message="Current authorization is required."
      failure={view.kind === "forbidden" ? view.failure : null} />;
    case "not_found": return <UnavailableState title="Provider or resource unavailable" message={view.failure.message}
      failure={view.failure} onRetry={refresh} />;
    case "unavailable": return <UnavailableState title={view.failure?.code === "CATALOG_TIMEOUT"
      ? "Metadata request timed out" : "Metadata unavailable"} message={view.failure.message} failure={view.failure} onRetry={refresh} />;
    default: return <ErrorState title="Metadata could not be read" message={view.failure.message}
      failure={view.failure} onRetry={refresh} />;
  }
}
