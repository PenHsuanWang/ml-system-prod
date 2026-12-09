import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import type {
  DatasetPageParams,
  RequestOptions,
} from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretMetadataPage,
  type MetadataPageDto,
} from "../../shared/pagination/pagination";
import {
  buildScopedProtectedQueryKey,
  purgeProtectedQueryOnAuthLoss,
  resolveProtectedQueryViewState,
  type ProtectedResourceScope,
  type ProtectedQueryViewState,
} from "../../shared/query/queryConventions";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  ErrorState,
  ForbiddenState,
  LoadingState,
  UnavailableState,
} from "../../shared/ui";

export interface DatasetWorkspaceProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

export function useDatasetRead<T>(
  { runtime, session }: DatasetWorkspaceProps,
  scope: ProtectedResourceScope,
  read: (options: RequestOptions) => Promise<T>,
  enabled = true,
) {
  const key = buildScopedProtectedQueryKey(session, scope);
  const authenticated =
    session.status === "authenticated" && session.principal !== null;
  const query = useQuery({
    queryKey: key,
    enabled: enabled && authenticated,
    queryFn: ({ signal }) =>
      executeReadWithRetry(
        (_attempt, attempt) =>
          read({
            signal: attempt.signal,
            timeoutMs: Math.min(10000, attempt.remainingMs),
          }),
        { service: scope.service, signal },
      ),
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const failure = query.isError
    ? normalizeApiFailure(query.error, {
        service: scope.service,
        operationKind: "read",
      })
    : null;
  const view = resolveProtectedQueryViewState({
    isAuthenticated: authenticated,
    hasCapability: enabled,
    // Never paint a previously cached view before an authoritative refetch after navigation.
    isPending: query.isPending || query.isFetching,
    isError: query.isError,
    failure,
    data: query.data,
  });
  useEffect(() => {
    // Keep an initial denial visible. Evict only when this scope holds protected data.
    if (view.shouldPurgeCache && query.data !== undefined) {
      purgeProtectedQueryOnAuthLoss({
        queryCache: runtime.queryCache,
        initiatingEpoch: session.epoch,
        queryKey: key,
      });
    }
  }, [view.shouldPurgeCache, query.data, runtime.queryCache, session.epoch, key]);
  return { view, refresh: () => void query.refetch() };
}

export function DatasetReadState<T>({
  view,
  refresh,
  optional = false,
}: {
  view: ProtectedQueryViewState<T>;
  refresh: () => void;
  optional?: boolean;
}) {
  switch (view.kind) {
    case "authorized":
    case "empty":
      return null;
    case "loading":
      return <LoadingState message="Reading authorized metadata…" />;
    case "unauthenticated":
    case "forbidden":
      return (
        <ForbiddenState
          title="Access restricted"
          message="This resource needs current authorization."
          failure={view.kind === "forbidden" ? view.failure : null}
        />
      );
    case "unavailable":
      return (
        <UnavailableState
          title={
            optional
              ? "Dataset Build unavailable"
              : "Service temporarily unavailable"
          }
          message="Check the deployment profile or try the read again."
          failure={view.failure}
          onRetry={refresh}
        />
      );
    case "not_found":
      return (
        <ErrorState
          title="Not found or not visible"
          message="No authorized resource was returned."
          failure={view.failure}
          onRetry={refresh}
        />
      );
    default:
      return (
        <ErrorState
          title={view.kind === "invalid" ? "Invalid response" : "Read failed"}
          message="Metadata could not be verified."
          failure={view.failure}
          onRetry={refresh}
        />
      );
  }
}

export function workspacePage<T>(data: MetadataPageDto<T>, offset: number) {
  try {
    if (
      data?.offset === offset &&
      Array.isArray(data.items) &&
      data.items.length <= data.limit
    ) {
      return interpretMetadataPage(data, offset);
    }
  } catch {
    // Report invalid offsets and continuation through the same protected view state.
  }
  throw new TransportError({
    kind: "invalid_response",
    message: "Invalid collection page",
    errorCode: "INVALID_RESPONSE",
    status: null,
    requestId: null,
    contentType: null,
  });
}

export function utc(seconds: number) {
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "Unavailable";
}

type Filters = DatasetPageParams & { readonly value?: string };

export function useDatasetWindow() {
  const [applied, setApplied] = useState<Filters>({});
  const [offset, setOffset] = useState(0);
  const setFilters = (next: Filters) => {
    setOffset(0);
    setApplied(next);
  };
  return { applied, offset, setOffset, setFilters };
}

export function DatasetFilters({
  children,
  onApply,
}: {
  children?: ReactNode;
  onApply: (filters: Filters) => void;
}) {
  const [error, setError] = useState("");
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parse = (name: string) =>
      data.get(name) ? Date.parse(`${data.get(name)}Z`) / 1000 : undefined;
    const after = parse("after");
    const before = parse("before");
    if (
      [after, before].some(
        (value) =>
          value !== undefined && (!Number.isFinite(value) || value < 0),
      ) ||
      (after !== undefined && before !== undefined && after >= before)
    ) {
      setError("Enter valid UTC bounds, with the start before the end.");
      return;
    }
    setError("");
    const value = data.get("value");
    onApply({
      ...(after !== undefined ? { created_after: after } : {}),
      ...(before !== undefined ? { created_before: before } : {}),
      ...(typeof value === "string" && value ? { value } : {}),
    });
  }
  return (
    <form className="ml-card" onSubmit={apply}>
      <div className="ml-dataset-actions">
        {children}
        <label>
          Created after (UTC){" "}
          <input className="ml-input" type="datetime-local" name="after" />
        </label>
        <label>
          Created before (UTC){" "}
          <input className="ml-input" type="datetime-local" name="before" />
        </label>
        <Button type="submit" variant="secondary">
          Apply filters
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function DatasetPageControls({
  offset,
  next,
  onPage,
}: {
  offset: number;
  next: number | null;
  onPage: (offset: number) => void;
}) {
  return (
    <div className="ml-dataset-actions">
      <span>Offset {offset}</span>
      <Button size="sm" onClick={() => onPage(0)} disabled={offset === 0}>
        First page
      </Button>
      <Button
        size="sm"
        onClick={() => {
          if (next !== null) onPage(next);
        }}
        disabled={next === null}
      >
        Next page
      </Button>
    </div>
  );
}
