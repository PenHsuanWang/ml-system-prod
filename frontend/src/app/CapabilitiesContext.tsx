/**
 * Epoch-scoped independent Management and Prediction Gateway capability provider (FE04-T03).
 *
 * Queries both services independently under the single shared SessionManager so a
 * prediction-only user or an optional-service outage never disables unrelated authorized workspaces.
 */

import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, type ReactNode } from "react";

import { CONTRACT_BUILD_METADATA } from "../api/contractMetadata";
import type { ServiceKey } from "../api/config";
import type { SessionSnapshot } from "../shared/auth/sessionManager";
import {
  classifyCapabilityFailure,
  hasCapabilityGrant,
  type CapabilityLoadState,
} from "../shared/capabilities/capabilities";
import { normalizeApiFailure } from "../shared/errors/apiFailure";
import type { PredictionCapabilityGate } from "../shared/prediction/provenance";
import { buildProtectedQueryKeyFromPrincipal } from "../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../shared/retry/retryPolicy";
import {
  derivePredictionCapabilityGate,
  hasServiceCapability,
  type DualCapabilityState,
} from "./routeGuard";
import type { FrontendRuntime } from "./sessionRuntime";

export interface CapabilitiesContextValue extends DualCapabilityState {
  readonly predictionCapabilityGate: PredictionCapabilityGate;
  readonly hasCapability: (service: ServiceKey, capabilityId: string) => boolean;
  readonly refetchAll: () => void;
}

const DEFAULT_CAPABILITIES: CapabilitiesContextValue = {
  management: { status: "idle" },
  prediction: { status: "idle" },
  predictionCapabilityGate: "loading",
  hasCapability: () => false,
  refetchAll: () => undefined,
};

const CapabilitiesContext = createContext<CapabilitiesContextValue>(DEFAULT_CAPABILITIES);

export interface CapabilitiesProviderProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly mgmtCapabilitiesUrl: string | undefined;
  readonly gwCapabilitiesUrl: string | undefined;
  /** Optional static override for deterministic SSR/unit tests without network I/O. */
  readonly initialOverride?: DualCapabilityState;
  readonly children: ReactNode;
}

export function CapabilitiesProvider(props: CapabilitiesProviderProps) {
  const { runtime, session, mgmtCapabilitiesUrl, gwCapabilitiesUrl, initialOverride, children } =
    props;

  const isAuthenticated = session.status === "authenticated" && session.principal !== null;
  const principal = session.principal;
  const queryEnabled = isAuthenticated && initialOverride === undefined;

  const mgmtQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "capabilities",
        )
      : ["anonymous", "management", "capabilities"],
    enabled: queryEnabled,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.getCapabilities({
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(mgmtCapabilitiesUrl ? { advertisedUrl: mgmtCapabilitiesUrl } : {}),
          }),
        { service: "management", signal },
      ),
  });

  const gwQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "prediction",
          "capabilities",
        )
      : ["anonymous", "prediction", "capabilities"],
    enabled: queryEnabled,
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.getCapabilities({
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(gwCapabilitiesUrl ? { advertisedUrl: gwCapabilitiesUrl } : {}),
          }),
        { service: "prediction", signal },
      ),
  });

  const toState = (
    service: ServiceKey,
    query: typeof mgmtQuery,
  ): CapabilityLoadState => {
    if (!isAuthenticated) return { status: "idle" };
    if (query.isPending || query.isFetching) return { status: "loading" };
    if (query.isError) {
      const failure = normalizeApiFailure(query.error, { service, operationKind: "read" });
      return classifyCapabilityFailure(failure);
    }
    if (query.data) {
      const items = query.data.data.filter(item => !item.known || hasCapabilityGrant(item.id, principal?.permissions ?? []));
      if (items.length === 0) {
        return { status: "empty", items: [], requestId: query.data.requestId };
      }
      return {
        status: "available",
        items,
        requestId: query.data.requestId,
      };
    }
    return { status: "idle" };
  };

  const management: CapabilityLoadState =
    initialOverride?.management ?? toState("management", mgmtQuery);
  const prediction: CapabilityLoadState =
    initialOverride?.prediction ?? toState("prediction", gwQuery);

  const value = useMemo<CapabilitiesContextValue>(
    () => ({
      management,
      prediction,
      predictionCapabilityGate: derivePredictionCapabilityGate(prediction),
      hasCapability: (service, capabilityId) =>
        hasServiceCapability(service === "management" ? management : prediction, capabilityId),
      refetchAll: () => {
        void mgmtQuery.refetch();
        void gwQuery.refetch();
      },
    }),
    [management, prediction, mgmtQuery, gwQuery],
  );

  return <CapabilitiesContext.Provider value={value}>{children}</CapabilitiesContext.Provider>;
}

export function useCapabilities(): CapabilitiesContextValue {
  return useContext(CapabilitiesContext);
}
