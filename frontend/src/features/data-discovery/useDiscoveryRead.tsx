import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import type { RequestOptions } from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  buildScopedProtectedQueryKey, purgeProtectedQueryOnAuthLoss, resolveProtectedQueryViewState,
  type ProtectedQueryViewState, type QueryKeyQualifier,
} from "../../shared/query/queryConventions";
import { CATALOG_REMOTE_READ_RETRY_POLICY, executeReadWithRetry } from "../../shared/retry/retryPolicy";
import { Button, ErrorState, ForbiddenState, LoadingState, UnavailableState } from "../../shared/ui";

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
  read: (options: RequestOptions) => Promise<T>, enabled = true, remoteDatabricks = false, paused = false,
) {
  const { runtime, session } = workspace;
  const queryClient = useQueryClient();
  const key = buildScopedProtectedQueryKey(session, { service: "management", resource, qualifiers });
  const authenticated = session.status === "authenticated" && session.principal !== null;
  const requestId = JSON.stringify(key);
  const [cancelledKey, setCancelledKey] = useState<string | null>(null);
  const cancelled = requestId === cancelledKey;
  const abort = () => { void queryClient.cancelQueries({ queryKey: key, exact: true }); };
  const query = useQuery({
    queryKey: key,
    enabled: enabled && authenticated && !cancelled && !paused,
    queryFn: ({ signal }) => remoteDatabricks ? executeReadWithRetry(
      (_attempt, ctx) => read({ signal: ctx.signal, timeoutMs: ctx.attemptTimeoutMs }),
      { service: "management", signal, ...CATALOG_REMOTE_READ_RETRY_POLICY },
    ) : read({ signal, timeoutMs: 35_000 }),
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
    isPending: paused || cancelled || query.isPending || query.isFetching,
    isError: !cancelled && query.isError, failure, data: cancelled ? undefined : query.data,
  });
  useEffect(() => {
    if (view.shouldPurgeCache && query.data !== undefined) {
      if (failure) {
        // Keep the mounted observer's denial. Evicting the whole entry would remount
        // the active query and automatically send another request after 403 or 404.
        runtime.queryCache.runIfEpochCurrent(session.epoch, client => {
          const cached = client.getQueryCache().find({ queryKey: key, exact: true });
          cached?.setState({ data: undefined, dataUpdatedAt: 0 });
        });
      } else {
        purgeProtectedQueryOnAuthLoss({ queryCache: runtime.queryCache, initiatingEpoch: session.epoch, queryKey: key });
      }
    }
  }, [view.shouldPurgeCache, failure, query.data, runtime.queryCache, session.epoch, key]);
  return {
    view, cancelled, abort,
    canCancel: enabled && authenticated && query.isFetching && !cancelled && !paused,
    cancel: () => {
      setCancelledKey(requestId);
      abort();
    },
    refresh: () => {
      if (!enabled || !authenticated || paused) return;
      setCancelledKey(null);
      void query.refetch({ cancelRefetch: false });
    },
  };
}

export function DiscoveryReadState<T>({ view, refresh, cancelled, canCancel, cancel }: {
  view: ProtectedQueryViewState<T>; refresh: () => void;
  cancelled?: boolean; canCancel?: boolean; cancel?: () => void;
}) {
  if (cancelled) return <div role="status">
    <p>Metadata request cancelled. Remote execution may take time to stop.</p>
    <Button size="sm" onClick={refresh}>Retry</Button>
  </div>;
  if ("failure" in view && view.failure?.status === 429) {
    return <UnavailableState title="Discovery capacity busy"
      message="Wait briefly and retry the bounded metadata request." onRetry={refresh} />;
  }
  if ("failure" in view && (view.failure?.status === 504 || view.failure?.causeKind === "timeout")) {
    return <UnavailableState title="Metadata request timed out"
      message="The request exceeded its waiting budget." onRetry={refresh} />;
  }
  switch (view.kind) {
    case "authorized": case "empty": return null;
    case "loading": return <div>
      <LoadingState message="Reading authorized metadata…" />
      {canCancel && <Button size="sm" onClick={cancel}>Cancel</Button>}
    </div>;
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
