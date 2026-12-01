/**
 * Session-scoped TanStack Query cache manager with epoch-isolated QueryClients (FE02-T07).
 *
 * Security & isolation invariants:
 * - Each session epoch receives a dedicated volatile QueryClient (never persisted).
 * - QueryClient automatic retry is disabled (`retry: false`) so executeReadWithRetry is
 *   the single retry owner.
 * - Ending a session fences the old epoch synchronously, cancels in-flight queries, clears
 *   and unmounts the old QueryClient, and installs a fresh QueryClient so late responses or
 *   mutation callbacks from an obsolete session can never populate or invalidate the new cache.
 */

import { QueryClient } from "@tanstack/react-query";

import type { ServiceKey } from "../../api/config";
import type { SessionManager, SessionPrincipal } from "../auth/sessionManager";

export interface ProtectedQueryKeyParams {
  readonly deploymentProfile: string;
  readonly sessionEpoch: number;
  readonly tenantId: string;
  readonly actorId: string;
  readonly service: ServiceKey;
  readonly resource: string;
  readonly qualifiers?: readonly (string | number | boolean | null)[];
}

/**
 * Construct a deterministic, token-free protected query key scoped to deployment profile,
 * session epoch, tenant, actor, service, and resource.
 */
export function buildProtectedQueryKey(
  params: ProtectedQueryKeyParams,
): readonly (string | number | boolean | null)[] {
  const base: (string | number | boolean | null)[] = [
    "protected",
    params.deploymentProfile,
    params.sessionEpoch,
    params.tenantId,
    params.actorId,
    params.service,
    params.resource,
  ];
  if (params.qualifiers && params.qualifiers.length > 0) {
    base.push(...params.qualifiers);
  }
  return Object.freeze(base);
}

export function buildProtectedQueryKeyFromPrincipal(
  deploymentProfile: string,
  sessionEpoch: number,
  principal: SessionPrincipal,
  service: ServiceKey,
  resource: string,
  qualifiers?: readonly (string | number | boolean | null)[],
): readonly (string | number | boolean | null)[] {
  return buildProtectedQueryKey({
    deploymentProfile,
    sessionEpoch,
    tenantId: principal.tenant_id,
    actorId: principal.user_id,
    service,
    resource,
    ...(qualifiers ? { qualifiers } : {}),
  });
}

function createVolatileQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        staleTime: 0,
        gcTime: 0,
      },
      mutations: {
        retry: false,
        gcTime: 0,
      },
    },
  });
}

export type QueryCacheListener = (client: QueryClient, epoch: number) => void;

export interface QueryCacheSnapshot {
  readonly client: QueryClient;
  readonly epoch: number;
}

export class SessionQueryCacheManager {
  #activeEpoch: number;
  #client: QueryClient;
  #snapshot: QueryCacheSnapshot;
  readonly #fencedEpochs = new Set<number>();
  readonly #listeners = new Set<QueryCacheListener>();
  readonly #unsubscribeEnd: () => void;
  readonly #unsubscribeSnapshot: () => void;

  constructor(sessionManager: SessionManager) {
    this.#activeEpoch = sessionManager.getSnapshot().epoch;
    this.#client = createVolatileQueryClient();
    this.#snapshot = Object.freeze({ client: this.#client, epoch: this.#activeEpoch });

    this.#unsubscribeEnd = sessionManager.onSessionEnd((endingEpoch) => {
      this.fenceAndRotate(endingEpoch, sessionManager.getSnapshot().epoch);
    });

    this.#unsubscribeSnapshot = sessionManager.subscribe((snapshot) => {
      if (snapshot.epoch !== this.#activeEpoch && !this.#fencedEpochs.has(snapshot.epoch)) {
        this.fenceAndRotate(this.#activeEpoch, snapshot.epoch);
      }
    });
  }

  get client(): QueryClient {
    return this.#client;
  }

  get activeEpoch(): number {
    return this.#activeEpoch;
  }

  /** Referentially stable snapshot for atomic React QueryClientProvider epoch binding. */
  getSnapshot(): QueryCacheSnapshot {
    return this.#snapshot;
  }

  isEpochFenced(epoch: number): boolean {
    return this.#fencedEpochs.has(epoch) || epoch !== this.#activeEpoch;
  }

  /**
   * Guard a late async callback (query setter or mutation onSuccess/onSettled) so obsolete
   * sessions can never write into or invalidate a newer session's QueryClient.
   */
  runIfEpochCurrent<T>(epoch: number, callback: (client: QueryClient) => T): T | undefined {
    if (this.isEpochFenced(epoch)) {
      return undefined;
    }
    return callback(this.#client);
  }

  subscribe(listener: QueryCacheListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  fenceAndRotate(endingEpoch: number, nextEpoch: number): void {
    this.#fencedEpochs.add(endingEpoch);
    const oldClient = this.#client;

    // Install a completely fresh QueryClient BEFORE notifying listeners so no stale cache is visible.
    this.#activeEpoch = nextEpoch;
    this.#client = createVolatileQueryClient();
    this.#snapshot = Object.freeze({ client: this.#client, epoch: this.#activeEpoch });

    void oldClient.cancelQueries().finally(() => {
      oldClient.clear();
      oldClient.unmount();
    });

    for (const listener of this.#listeners) {
      listener(this.#client, this.#activeEpoch);
    }
  }

  dispose(): void {
    this.#unsubscribeEnd();
    this.#unsubscribeSnapshot();
    this.#fencedEpochs.add(this.#activeEpoch);
    const oldClient = this.#client;
    void oldClient.cancelQueries().finally(() => {
      oldClient.clear();
      oldClient.unmount();
    });
    this.#listeners.clear();
  }
}
