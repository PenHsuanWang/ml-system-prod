/**
 * Model Service Portal Shell Pages (`/portal` and `/portal/endpoints/:endpointId`).
 *
 * Thin shell integration over existing PredictionApiClient and FE-PR03 contract/prediction
 * panel. Full Model Service Portal UX and Integration Guide belong to Agent B (FE-PR06).
 */

import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import { assertValidEndpointId } from "../../api/transport/urlResolver";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink, useNavigate } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import {
  createGatewayCursorState,
  interpretGatewayCursorPage,
  isGatewayInvalidCursorFailure,
  reconcileGatewayCursorScope,
  type GatewayCursorState,
} from "../../shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  ErrorState,
  FieldPrimitive,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
} from "../../shared/ui";
import { PredictionSpikePanel } from "../integration-spike/PredictionSpikePanel";

export interface PortalCatalogPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

export function PortalCatalogPage(props: PortalCatalogPageProps) {
  const { runtime, session } = props;
  const principal = session.principal;
  const capabilities = useCapabilities();
  const navigate = useNavigate();

  const [cursorState, setCursorState] = useState<GatewayCursorState>(() =>
    createGatewayCursorState({
      sessionEpoch: session.epoch,
      tenantId: principal?.tenant_id ?? "",
      actorId: principal?.user_id ?? "",
      limit: 25,
    }),
  );
  const [directId, setDirectId] = useState("");
  const [directIdError, setDirectIdError] = useState<string | null>(null);

  const effectiveCursor = principal
    ? reconcileGatewayCursorScope(cursorState, {
        sessionEpoch: session.epoch,
        tenantId: principal.tenant_id,
        actorId: principal.user_id,
        limit: 25,
      })
    : cursorState;

  const isAuthenticated = Boolean(principal && session.status === "authenticated");
  const predStatus = capabilities.prediction.status;
  const hasPredictionDiscovery = capabilities.hasCapability("prediction", "prediction-discovery");
  const endpointsEnabled = isAuthenticated && hasPredictionDiscovery;

  const endpointsQuery = useQuery({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "prediction",
          "portal-endpoints",
          [effectiveCursor.scope.limit, effectiveCursor.activeCursor ?? "page-1"],
        )
      : ["anonymous", "portal-endpoints"],
    enabled: endpointsEnabled,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.listEndpoints(
            {
              limit: effectiveCursor.scope.limit,
              ...(effectiveCursor.activeCursor ? { cursor: effectiveCursor.activeCursor } : {}),
            },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "prediction", signal },
      );
      return {
        interpreted: interpretGatewayCursorPage(res.data, effectiveCursor),
        requestId: res.requestId,
      };
    },
  });

  if (!principal || !isAuthenticated) {
    return null;
  }

  const failure = endpointsQuery.isError
    ? normalizeApiFailure(endpointsQuery.error, { service: "prediction", operationKind: "read" })
    : null;
  const interpreted = !endpointsQuery.isError ? (endpointsQuery.data?.interpreted ?? null) : null;
  const page = interpreted?.page ?? null;

  const handleDirectLookup = (event: FormEvent) => {
    event.preventDefault();
    const candidate = directId.trim();
    try {
      const safe = assertValidEndpointId(candidate);
      setDirectIdError(null);
      navigate(`/portal/endpoints/${safe}`);
    } catch {
      setDirectIdError("Endpoint ID must match ^[a-z][a-z0-9-]{0,63}$ (lowercase, digits, hyphens).");
    }
  };

  const renderEndpointsContent = () => {
    if (predStatus === "idle" || predStatus === "loading") {
      return <LoadingState message="Checking Prediction Gateway capabilities..." />;
    }
    if (predStatus === "unavailable" || predStatus === "unsupported") {
      return (
        <UnavailableState
          title="Prediction Gateway Unavailable"
          message="Prediction Gateway capability discovery is temporarily unavailable."
          failure={capabilities.prediction.failure}
          onRetry={capabilities.refetchAll}
          testId="portal-endpoints-unavailable"
        />
      );
    }
    if (predStatus === "invalid") {
      return (
        <ErrorState
          title="Invalid Prediction Gateway Capability Response"
          message="Prediction Gateway returned an invalid capability discovery response; endpoint catalog is blocked fail-closed."
          failure={capabilities.prediction.failure}
          onRetry={capabilities.refetchAll}
          testId="portal-endpoints-error"
        />
      );
    }
    if (!hasPredictionDiscovery) {
      return (
        <ForbiddenState
          title="Endpoint Catalog Restricted"
          message="This account does not advertise the Prediction Gateway prediction-discovery capability."
          failure={predStatus === "forbidden" ? capabilities.prediction.failure : undefined}
          testId="portal-endpoints-restricted"
        />
      );
    }
    if (endpointsQuery.isPending) {
      return <LoadingState message="Loading assigned prediction endpoints..." />;
    }
    if (failure) {
      if (failure.status === 403) {
        return (
          <ForbiddenState
            title="Endpoint Discovery Restricted"
            message={failure.message}
            failure={failure}
            testId="portal-endpoints-error"
          />
        );
      }
      if (failure.outcome === "unavailable") {
        return (
          <UnavailableState
            title="Endpoint Discovery Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void endpointsQuery.refetch()}
            testId="portal-endpoints-error"
          />
        );
      }
      return (
        <ErrorState
          title={
            isGatewayInvalidCursorFailure(failure)
              ? "Endpoint Cursor Expired"
              : "Endpoint Discovery Error"
          }
          message={failure.message}
          failure={failure}
          onRetry={() => {
            if (isGatewayInvalidCursorFailure(failure)) {
              setCursorState(
                createGatewayCursorState({
                  sessionEpoch: session.epoch,
                  tenantId: principal.tenant_id,
                  actorId: principal.user_id,
                  limit: 25,
                }),
              );
            } else {
              void endpointsQuery.refetch();
            }
          }}
          testId="portal-endpoints-error"
        />
      );
    }
    if (page) {
      return (
        <ResourceTable
          caption="Assigned prediction endpoints"
          testId="portal-endpoints-table"
          rows={page.items}
          getRowKey={(ep) => ep.endpoint_id}
          emptyTitle="No active prediction endpoints"
          emptyDescription="No active endpoints are currently assigned to your tenant on Prediction Gateway."
          columns={[
            {
              key: "endpoint_id",
              header: "Endpoint ID",
              render: (ep) => (
                <AppLink
                  to={`/portal/endpoints/${ep.endpoint_id}`}
                  data-testid={`portal-open-${ep.endpoint_id}`}
                >
                  <code>{ep.endpoint_id}</code>
                </AppLink>
              ),
            },
            {
              key: "model",
              header: "Model Version",
              render: (ep) => (
                <code>
                  {ep.registered_model}@{ep.model_version}
                </code>
              ),
            },
            {
              key: "generation",
              header: "Gen / Route",
              render: (ep) => (
                <code>
                  gen {ep.generation} / rev {ep.route_revision} ({ep.route_state})
                </code>
              ),
            },
            {
              key: "contract",
              header: "Contract",
              render: (ep) => (
                <StatusIndicator
                  label={ep.contract_status}
                  tone={ep.contract_status === "complete" ? "ok" : "warn"}
                />
              ),
            },
            {
              key: "readiness",
              header: "Readiness",
              render: (ep) => <StatusIndicator label={ep.readiness} tone="neutral" />,
            },
          ]}
          footer={
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <span>{page.items.length} endpoint(s) on this page</span>
              {effectiveCursor.activeCursor !== null && (
                <Button
                  size="sm"
                  onClick={() =>
                    setCursorState(
                      createGatewayCursorState({
                        sessionEpoch: session.epoch,
                        tenantId: principal.tenant_id,
                        actorId: principal.user_id,
                        limit: 25,
                      }),
                    )
                  }
                >
                  First Page
                </Button>
              )}
              {interpreted && page.continuation.kind === "cursor" && (
                <Button size="sm" onClick={() => setCursorState(interpreted.nextState)}>
                  Next Page
                </Button>
              )}
            </div>
          }
        />
      );
    }
    return null;
  };

  return (
    <div data-testid="portal-catalog-page">
      <PageHeader
        workspaceLabel="Model Service Portal"
        title="Service Catalog"
        subtitle="Authorized Prediction Gateway endpoints for this tenant. Endpoint discovery reports route metadata and does not probe live Serving health (readiness remains unknown)."
      />

      <section className="ml-card">
        <h2 className="ml-card-title">Assigned Endpoints</h2>
        {renderEndpointsContent()}
      </section>

      <section className="ml-card">
        <h2 className="ml-card-title">Direct Endpoint Lookup</h2>
        <form onSubmit={handleDirectLookup} style={{ maxWidth: 420 }}>
          <FieldPrimitive
            id="portal-direct-endpoint-id"
            label="Endpoint ID"
            hint="Navigates to /portal/endpoints/:endpointId for authorized detail retrieval."
            error={directIdError}
          >
            <input
              id="portal-direct-endpoint-id"
              className="ml-input"
              type="text"
              value={directId}
              onChange={(e) => setDirectId(e.target.value)}
              placeholder="e.g. synthetic-mlp"
              data-testid="portal-direct-endpoint-input"
            />
          </FieldPrimitive>
          <Button type="submit" size="sm" data-testid="portal-direct-endpoint-submit">
            Inspect Endpoint
          </Button>
        </form>
      </section>
    </div>
  );
}

export interface PortalEndpointDetailPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string;
}

export function PortalEndpointDetailPage(props: PortalEndpointDetailPageProps) {
  const { runtime, session, endpointId } = props;
  const capabilities = useCapabilities();

  return (
    <div data-testid="portal-endpoint-detail-page">
      <PageHeader
        workspaceLabel="Model Service Portal"
        title={`Endpoint: ${endpointId}`}
        subtitle="Authoritative technical contract, schema-validated input draft, real inference submission, and response provenance."
        actions={
          <AppLink to="/portal" className="ml-btn ml-btn-sm">
            Back to Service Catalog
          </AppLink>
        }
      />

      <PredictionSpikePanel
        key={endpointId}
        runtime={runtime}
        session={session}
        endpointId={endpointId}
        predictionCapabilityGate={capabilities.predictionCapabilityGate}
      />
    </div>
  );
}
