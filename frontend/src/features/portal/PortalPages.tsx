/**
 * Model Service Portal Pages (FE-PR06):
 * - `/portal` — Gateway Service Catalog (`PortalCatalogPage`, FE06-T01)
 * - `/portal/endpoints/:endpointId` — Endpoint Detail with Overview, Technical Contract,
 *   and Integration Guide tabs (`PortalEndpointDetailPage`, FE06-T02 / T03 / T08)
 * - `/portal/endpoints/:endpointId/playground` — Dedicated Schema-Driven Prediction Playground
 *   (`PortalEndpointPlaygroundPage`, FE06-T04 / T05 / T06 / T07)
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { EndpointDetail, EndpointSummary, PredictionProvenance } from "../../api/prediction/client";
import { assertValidEndpointId } from "../../api/transport/urlResolver";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink, useLocation, useNavigate } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  createGatewayCursorState,
  interpretGatewayCursorPage,
  isGatewayInvalidCursorFailure,
  reconcileGatewayCursorScope,
  type GatewayCursorState,
} from "../../shared/pagination/pagination";
import { usePredictionEndpoint } from "../../shared/prediction/predictionController";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  DiagnosticReference,
  EmptyState,
  ErrorState,
  FieldPrimitive,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
} from "../../shared/ui";
import { formatByteLimit, formatUtcTimestamp } from "./contractAnalysis";
import { IntegrationGuidePanel } from "./IntegrationGuidePanel";
import { PredictionOutputView } from "./PredictionOutputView";
import { PredictionPlaygroundPanel } from "./PredictionPlaygroundPanel";
import { TechnicalContractInspector } from "./TechnicalContractInspector";
import "./portal.css";

const ALLOWED_PAGE_SIZES = [25, 50, 100] as const;
type PortalPageSize = (typeof ALLOWED_PAGE_SIZES)[number];

type EndpointDetailTab = "overview" | "contract" | "integration";

function parseDetailTabFromSearch(search: string): EndpointDetailTab {
  if (!search) return "overview";
  const params = new URLSearchParams(search);
  const raw = params.get("tab");
  if (raw === "contract" || raw === "integration" || raw === "overview") {
    return raw;
  }
  return "overview";
}

function matchesLoadedEndpointFilter(ep: EndpointSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [
    ep.endpoint_id,
    ep.display_name,
    ep.purpose ?? "",
    ep.registered_model,
    ep.model_version,
    ep.contract_status,
    ep.input_schema_version ?? "",
  ];
  return haystacks.some((field) => field.toLowerCase().includes(normalizedQuery));
}

function EndpointDetailFailureView(props: {
  readonly endpointId: string;
  readonly failure: ApiFailure;
  readonly onRetry: () => void;
}) {
  const { endpointId, failure, onRetry } = props;

  if (failure.status === 404) {
    return (
      <section className="ml-card" role="alert" data-testid="portal-endpoint-not-found">
        <h2 className="ml-card-title">Endpoint Not Found or Unavailable</h2>
        <p style={{ margin: "0 0 8px 0", color: "var(--ml-ink-secondary)" }}>
          Endpoint <code>{endpointId}</code> is unknown, inactive, or not assigned to your current
          tenant.
        </p>
        <DiagnosticReference
          requestId={failure.requestId}
          code={failure.code}
          status={failure.status}
          service={failure.service}
        />
        <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
          <AppLink to="/portal" className="ml-btn ml-btn-sm">
            Back to Service Catalog
          </AppLink>
          <Button size="sm" onClick={onRetry}>
            Retry Lookup
          </Button>
        </div>
      </section>
    );
  }

  if (failure.status === 403) {
    return (
      <ForbiddenState
        title="Endpoint Access Restricted"
        message={failure.message}
        failure={failure}
        fallbackTo="/portal"
        fallbackLabel="Back to Service Catalog"
        testId="portal-endpoint-forbidden"
      />
    );
  }

  if (failure.outcome === "unavailable") {
    return (
      <UnavailableState
        title="Prediction Gateway Temporarily Unavailable"
        message={failure.message}
        failure={failure}
        onRetry={onRetry}
        testId="portal-endpoint-unavailable"
      />
    );
  }

  return (
    <ErrorState
      title="Endpoint Detail Error"
      message={failure.message}
      failure={failure}
      onRetry={onRetry}
      testId="portal-endpoint-error"
    />
  );
}

function readReviewedGeneration(search: string) {
  const params = new URLSearchParams(search);
  const [deployment] = params.getAll("deployment");
  const [generation] = params.getAll("generation");
  if (params.getAll("deployment").length !== 1 || params.getAll("generation").length !== 1 ||
      !deployment || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(deployment) ||
      !generation || !/^[1-9][0-9]{0,15}$/.test(generation) || !Number.isSafeInteger(Number(generation))) return null;
  return { deployment, generation: Number(generation), search: `deployment=${deployment}&generation=${generation}` };
}

function ReviewedGenerationNotice({ reviewed, actual, matchesDiscovery }: {
  reviewed: NonNullable<ReturnType<typeof readReviewedGeneration>>;
  actual: Pick<PredictionProvenance, "deployment_id" | "generation">;
  matchesDiscovery?: boolean;
}) {
  const prediction = matchesDiscovery !== undefined;
  const sameGeneration = reviewed.deployment === actual.deployment_id && reviewed.generation === actual.generation;
  return <p role={sameGeneration && matchesDiscovery !== false ? "status" : "alert"} data-testid={prediction ? "deployment-prediction-comparison" : "deployment-discovery-comparison"}>
    {prediction ? "Prediction provenance" : "Current Gateway discovery"} · {actual.deployment_id}, generation {actual.generation}.
    {matchesDiscovery === false ? " Prediction provenance and the submit-time discovery differ. Review the recorded identities." :
      sameGeneration ? " Matches the reviewed deployment." : ` The handoff identified ${reviewed.deployment}, generation ${reviewed.generation}. Review the current assignment.`}
  </p>;
}

function EndpointNavigationBar(props: {
  readonly endpointId: string;
  readonly active: EndpointDetailTab | "playground";
  readonly onSelectDetailTab?: (tab: EndpointDetailTab) => void;
}) {
  const { endpointId, active, onSelectDetailTab } = props;
  const detailBase = `/portal/endpoints/${endpointId}`;
  const reviewed = readReviewedGeneration(useLocation().search);

  const renderDetailTab = (tab: EndpointDetailTab, label: string, testId: string) => {
    const isActive = active === tab;
    if (onSelectDetailTab) {
      return (
        <button
          type="button"
          role="tab"
          aria-selected={isActive}
          className="ml-portal-tab"
          data-testid={testId}
          onClick={() => onSelectDetailTab(tab)}
        >
          {label}
        </button>
      );
    }
    const query = new URLSearchParams(reviewed?.search ?? "");
    if (tab !== "overview") query.set("tab", tab);
    const target = query.size ? `${detailBase}?${query}` : detailBase;
    return (
      <AppLink
        to={target}
        className="ml-portal-tab"
        aria-current={isActive ? "page" : undefined}
        data-testid={testId}
      >
        {label}
      </AppLink>
    );
  };

  return (
    <nav
      aria-label="Endpoint sections"
      role={onSelectDetailTab ? "tablist" : undefined}
      className="ml-portal-tabs"
      data-testid="portal-endpoint-tabs"
    >
      {renderDetailTab("overview", "Overview", "portal-tab-overview")}
      {renderDetailTab("contract", "Technical Contract", "portal-tab-contract")}
      <AppLink
        to={`${detailBase}/playground${reviewed ? `?${reviewed.search}` : ""}`}
        className="ml-portal-tab"
        aria-current={active === "playground" ? "page" : undefined}
        data-testid="portal-tab-playground"
      >
        Playground
      </AppLink>
      {renderDetailTab("integration", "Integration Guide", "portal-tab-integration")}
    </nav>
  );
}

function EndpointOverviewTab(props: {
  readonly detail: EndpointDetail;
  readonly canPredict: boolean;
  readonly onOpenContractTab: () => void;
}) {
  const reviewed = readReviewedGeneration(useLocation().search);
  const { detail, canPredict, onOpenContractTab } = props;
  const contractComplete = Boolean(
    detail.contract_status === "complete" && detail.contract && detail.request_example,
  );
  const maxBatch = detail.contract?.limits["max_batch"];
  const maxBodyBytes = detail.contract?.limits["max_body_bytes"];

  return (
    <div data-testid="portal-overview-tab">
      <ResourceDetailLayout
        title={detail.display_name || detail.endpoint_id}
        testId="endpoint-detail-view"
        actions={
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <StatusIndicator label={`route: ${detail.route_state}`} tone="info" testId="detail-route-state" />
            <StatusIndicator
              label={`contract: ${detail.contract_status}`}
              tone={detail.contract_status === "complete" ? "ok" : "warn"}
              testId="detail-contract-status"
            />
            <StatusIndicator
              label={`readiness: ${detail.readiness}`}
              tone="neutral"
              testId="detail-readiness"
            />
          </div>
        }
        summaryBanner={
          <div className="ml-notice" style={{ marginBottom: 0, fontSize: 12 }}>
            Route state (<code>{detail.route_state}</code>), contract status (
            <code>{detail.contract_status}</code>), and runtime readiness (
            <code>{detail.readiness}</code>) are reported separately. Endpoint discovery reads
            authoritative SQL routing metadata and does not probe live Serving health.
          </div>
        }
        metadata={[
          {
            label: "Endpoint ID",
            value: <code>{detail.endpoint_id}</code>,
            testId: "detail-endpoint-id",
          },
          {
            label: "Display Name",
            value: detail.display_name || detail.endpoint_id,
          },
          {
            label: "Purpose",
            value: detail.purpose ?? (
              <span style={{ color: "var(--ml-ink-muted)" }}>Not specified</span>
            ),
          },
          {
            label: "Registered Model",
            value: (
              <code>
                {detail.registered_model}@{detail.model_version}
              </code>
            ),
            testId: "detail-model",
          },
          {
            label: "Deployment ID",
            value: <code>{detail.deployment_id}</code>,
          },
          {
            label: "Model Binding ID",
            value: <code>{detail.model_binding_id}</code>,
          },
          {
            label: "Generation / Route Rev",
            value: (
              <code>
                gen {detail.generation} / rev {detail.route_revision}
              </code>
            ),
            testId: "detail-generation",
          },
          {
            label: "Observed At (UTC)",
            value: <code>{formatUtcTimestamp(detail.observed_at)}</code>,
          },
          {
            label: "Manifest Digest",
            value: <code>{detail.manifest_digest}</code>,
          },
          {
            label: "Contract Digest",
            value: detail.contract_digest ? (
              <code>{detail.contract_digest}</code>
            ) : (
              <span style={{ color: "var(--ml-ink-muted)" }}>unpublished (null)</span>
            ),
          },
          {
            label: "Detail / Predict Paths",
            value: (
              <span>
                <code>{detail.detail_url}</code> · <code>POST {detail.predict_url}</code>
              </span>
            ),
          },
        ]}
      >
        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            paddingTop: 12,
            borderTop: "1px solid var(--ml-border-subtle)",
          }}
        >
          {contractComplete && canPredict ? (
            <AppLink
              to={`/portal/endpoints/${detail.endpoint_id}/playground${reviewed ? `?${reviewed.search}` : ""}`}
              className="ml-btn ml-btn-primary ml-btn-sm"
              data-testid="portal-open-playground-cta"
            >
              Open Prediction Playground
            </AppLink>
          ) : (
            <Button size="sm" disabled data-testid="portal-open-playground-disabled">
              {!contractComplete
                ? "Playground Unavailable (Incomplete Contract)"
                : "Playground Requires Prediction Capability"}
            </Button>
          )}
          <Button size="sm" onClick={onOpenContractTab}>
            Inspect Technical Contract
          </Button>
        </div>
      </ResourceDetailLayout>

      <div className="ml-grid-2">
        <section className="ml-card">
          <h3 className="ml-card-title">Technical Schema & Limits</h3>
          {detail.contract ? (
            <dl className="ml-dl">
              <dt>Input Schema</dt>
              <dd>
                <code>{detail.contract.input_schema_version}</code>
              </dd>
              <dt>Output Schema</dt>
              <dd>
                <code>{detail.contract.output_schema_version}</code>
              </dd>
              <dt>Batch Limit</dt>
              <dd>
                <code>{typeof maxBatch === "number" ? `1 – ${maxBatch}` : "unspecified"}</code>
              </dd>
              <dt>Max Payload</dt>
              <dd>
                <code>{formatByteLimit(maxBodyBytes)}</code>
              </dd>
              <dt>Registry Backend</dt>
              <dd>
                <code>{detail.contract.registry_backend}</code>
              </dd>
            </dl>
          ) : (
            <div className="ml-notice ml-notice-warn" role="status" data-testid="incomplete-contract-notice">
              This endpoint has an <strong>incomplete</strong> legacy contract (
              <code>contract_status={detail.contract_status}</code>). Schema-driven prediction is
              disabled until a verified technical contract is published via CLI.
            </div>
          )}
        </section>

        <section className="ml-card">
          <h3 className="ml-card-title">Reviewed Usage & Applicable Conditions</h3>
          {detail.usage && Object.keys(detail.usage).length > 0 ? (
            <dl className="ml-dl">
              {detail.usage_revision !== null && (
                <>
                  <dt>Usage Revision</dt>
                  <dd>
                    <code>{detail.usage_revision}</code>
                  </dd>
                </>
              )}
              {Object.entries(detail.usage).map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p style={{ margin: 0, fontSize: 13, color: "var(--ml-ink-muted)" }}>
              No reviewed usage notes published (<code>usage=null</code>).
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

export interface PortalCatalogPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

export function PortalCatalogPage(props: PortalCatalogPageProps) {
  const { runtime, session } = props;
  const principal = session.principal;
  const capabilities = useCapabilities();
  const navigate = useNavigate();
  const canPredict = capabilities.hasCapability("prediction", "prediction");

  const [pageSize, setPageSize] = useState<PortalPageSize>(25);
  const [cursorState, setCursorState] = useState<GatewayCursorState>(() =>
    createGatewayCursorState({
      sessionEpoch: session.epoch,
      tenantId: principal?.tenant_id ?? "",
      actorId: principal?.user_id ?? "",
      limit: 25,
    }),
  );
  const [loadedSearch, setLoadedSearch] = useState("");
  const [directId, setDirectId] = useState("");
  const [directIdError, setDirectIdError] = useState<string | null>(null);

  const effectiveCursor = principal
    ? reconcileGatewayCursorScope(cursorState, {
        sessionEpoch: session.epoch,
        tenantId: principal.tenant_id,
        actorId: principal.user_id,
        limit: pageSize,
      })
    : cursorState;

  const isAuthenticated = Boolean(principal && session.status === "authenticated");
  const predStatus = capabilities.prediction.status;
  const hasPredictionDiscovery = capabilities.hasCapability("prediction", "prediction-discovery");
  const endpointsEnabled = isAuthenticated && hasPredictionDiscovery;
  const queryClient = useQueryClient();

  const portalEndpointsPrefix = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "prediction",
            "portal-endpoints",
          )
        : null,
    [principal, session.epoch],
  );
  const settledDiscoveryLost =
    predStatus === "forbidden" ||
    predStatus === "empty" ||
    predStatus === "invalid" ||
    (predStatus === "available" && !hasPredictionDiscovery);

  useEffect(() => {
    if (!settledDiscoveryLost || !portalEndpointsPrefix) {
      return;
    }
    // Evict only this account's portal-endpoints pages on confirmed capability loss so
    // restoring capability within the same session requires an authoritative HTTP GET (R02).
    void queryClient.cancelQueries({ queryKey: portalEndpointsPrefix });
    queryClient.removeQueries({ queryKey: portalEndpointsPrefix });
  }, [settledDiscoveryLost, portalEndpointsPrefix, queryClient]);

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

  const failure = endpointsQuery.isError
    ? normalizeApiFailure(endpointsQuery.error, { service: "prediction", operationKind: "read" })
    : null;

  // Never continue displaying cached protected endpoints after capability loss, authorization denial, or error.
  const interpreted =
    endpointsEnabled && !endpointsQuery.isError ? (endpointsQuery.data?.interpreted ?? null) : null;
  const page = interpreted?.page ?? null;

  const normalizedFilter = loadedSearch.trim().toLowerCase();
  const filteredItems = useMemo(() => {
    if (!page) return [];
    if (!normalizedFilter) return page.items;
    return page.items.filter((ep) => matchesLoadedEndpointFilter(ep, normalizedFilter));
  }, [page, normalizedFilter]);

  if (!principal || !isAuthenticated) {
    return null;
  }

  const resetToFirstPage = () => {
    setCursorState(
      createGatewayCursorState({
        sessionEpoch: session.epoch,
        tenantId: principal.tenant_id,
        actorId: principal.user_id,
        limit: pageSize,
      }),
    );
  };

  const handleDirectLookup = (event: FormEvent) => {
    event.preventDefault();
    const candidate = directId.trim();
    try {
      const safe = assertValidEndpointId(candidate);
      setDirectIdError(null);
      navigate(`/portal/endpoints/${safe}`);
    } catch {
      setDirectIdError(
        "Endpoint ID must match ^[a-z][a-z0-9-]{0,63}$ (lowercase letters, digits, hyphens).",
      );
    }
  };

  const renderEndpointsContent = () => {
    if (predStatus === "idle" || predStatus === "loading") {
      return (
        <LoadingState
          message="Checking Prediction Gateway capabilities..."
          testId="portal-endpoints-loading"
        />
      );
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
          fallbackTo="/operations"
          fallbackLabel="Go to Platform Operations"
          testId="portal-endpoints-restricted"
        />
      );
    }
    if (endpointsQuery.isPending) {
      return (
        <LoadingState
          message="Loading authorized prediction endpoints..."
          testId="portal-endpoints-loading"
        />
      );
    }
    if (failure) {
      if (failure.status === 403) {
        return (
          <ForbiddenState
            title="Endpoint Discovery Restricted"
            message={failure.message}
            failure={failure}
            fallbackTo="/operations"
            fallbackLabel="Go to Platform Operations"
            testId="portal-endpoints-error"
          />
        );
      }
      if (failure.outcome === "unavailable") {
        return (
          <UnavailableState
            title="Prediction Gateway Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void endpointsQuery.refetch()}
            testId="portal-endpoints-unavailable"
          />
        );
      }
      if (isGatewayInvalidCursorFailure(failure)) {
        return (
          <div
            role="alert"
            className="ml-notice ml-notice-warn"
            data-testid="portal-endpoints-cursor-error"
          >
            <strong>Endpoint Cursor Expired or Invalid (HTTP 422):</strong> {failure.message}
            <DiagnosticReference
              requestId={failure.requestId}
              code={failure.code}
              status={failure.status}
              service={failure.service}
            />
            <div style={{ marginTop: 8 }}>
              <Button
                size="sm"
                variant="primary"
                onClick={resetToFirstPage}
                data-testid="portal-cursor-reset-button"
              >
                Restart from First Page
              </Button>
            </div>
          </div>
        );
      }
      return (
        <ErrorState
          title="Endpoint Discovery Error"
          message={failure.message}
          failure={failure}
          onRetry={() => void endpointsQuery.refetch()}
          testId="portal-endpoints-error"
        />
      );
    }
    if (!page) {
      return null;
    }

    const paginationControls = (
      <div
        className="ml-portal-pagination"
        data-testid="portal-catalog-pagination"
        style={{ width: "100%", borderTop: "none", marginTop: 0, paddingTop: 0 }}
      >
        <div>
          <span>
            {normalizedFilter
              ? `Showing ${filteredItems.length} of ${page.items.length} loaded endpoint(s) on this page`
              : `${page.items.length} endpoint(s) loaded on this page (limit ${page.boundedLimit})`}
          </span>
          {page.observedAt !== null && (
            <span style={{ marginLeft: 10 }}>
              Observed: <code>{formatUtcTimestamp(page.observedAt)}</code>
            </span>
          )}
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {effectiveCursor.activeCursor !== null && (
            <Button size="sm" onClick={resetToFirstPage} data-testid="portal-pagination-first">
              First Page
            </Button>
          )}
          {interpreted && page.continuation.kind === "cursor" && (
            <Button
              size="sm"
              onClick={() => setCursorState(interpreted.nextState)}
              data-testid="portal-pagination-next"
            >
              Next Page
            </Button>
          )}
        </div>
      </div>
    );

    if (page.items.length > 0 && filteredItems.length === 0) {
      return (
        <>
          <EmptyState
            title="No loaded endpoints match your filter"
            description={`Filtered 0 of ${page.items.length} endpoint(s) loaded on this page.`}
            testId="portal-filter-empty"
            action={
              <Button size="sm" onClick={() => setLoadedSearch("")}>
                Clear Filter
              </Button>
            }
          />
          <div className="ml-portal-pagination">{paginationControls}</div>
        </>
      );
    }

    return (
      <ResourceTable
        caption="Authorized prediction endpoints"
        testId="portal-endpoints-table"
        rows={filteredItems}
        getRowKey={(ep) => ep.endpoint_id}
        emptyTitle="No active prediction endpoints on this page"
        emptyDescription={
          effectiveCursor.activeCursor !== null
            ? "This cursor page returned zero endpoint records. Use pagination controls below to continue or return to the first page."
            : "No active endpoints are currently assigned to your tenant on Prediction Gateway."
        }
        columns={[
          {
            key: "endpoint",
            header: "Endpoint",
            render: (ep) => (
              <div>
                <AppLink
                  to={`/portal/endpoints/${ep.endpoint_id}`}
                  data-testid={`portal-open-${ep.endpoint_id}`}
                  style={{ fontWeight: 600 }}
                >
                  {ep.display_name || ep.endpoint_id}
                </AppLink>
                <div style={{ fontSize: 12, color: "var(--ml-ink-secondary)" }}>
                  <code>{ep.endpoint_id}</code>
                </div>
                {ep.purpose && (
                  <div style={{ fontSize: 12, color: "var(--ml-ink-muted)", marginTop: 2 }}>
                    {ep.purpose}
                  </div>
                )}
              </div>
            ),
          },
          {
            key: "model",
            header: "Model / Version",
            render: (ep) => (
              <div>
                <code>
                  {ep.registered_model}@{ep.model_version}
                </code>
                <div style={{ fontSize: 12, color: "var(--ml-ink-muted)" }}>
                  schema: <code>{ep.input_schema_version ?? "unspecified"}</code>
                </div>
              </div>
            ),
          },
          {
            key: "generation",
            header: "Generation / Route",
            render: (ep) => (
              <div>
                <code>
                  gen {ep.generation} / rev {ep.route_revision}
                </code>
                <div style={{ marginTop: 3 }}>
                  <StatusIndicator label={ep.route_state} tone="info" />
                </div>
              </div>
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
          {
            key: "actions",
            header: "Actions",
            render: (ep) => (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <AppLink to={`/portal/endpoints/${ep.endpoint_id}`} className="ml-btn ml-btn-sm">
                  Detail
                </AppLink>
                {ep.contract_status === "complete" && canPredict && (
                  <AppLink
                    to={`/portal/endpoints/${ep.endpoint_id}/playground`}
                    className="ml-btn ml-btn-sm"
                    data-testid={`portal-playground-${ep.endpoint_id}`}
                  >
                    Playground
                  </AppLink>
                )}
              </div>
            ),
          },
        ]}
        footer={paginationControls}
      />
    );
  };

  return (
    <div data-testid="portal-catalog-page">
      <PageHeader
        workspaceLabel="Model Service Portal"
        title="Service Catalog"
        subtitle="Authorized Prediction Gateway endpoints for this tenant. Endpoint discovery reports SQL routing state and does not probe live Serving health (readiness remains unknown)."
        actions={
          <Button
            size="sm"
            onClick={() => void endpointsQuery.refetch()}
            disabled={!endpointsEnabled || endpointsQuery.isFetching}
            data-testid="portal-catalog-refresh"
          >
            {endpointsQuery.isFetching ? "Refreshing..." : "Refresh"}
          </Button>
        }
      />

      <section className="ml-card">
        <h2 className="ml-card-title">Assigned Endpoints</h2>
        {hasPredictionDiscovery && (
          <div className="ml-portal-toolbar">
            <div style={{ flex: "1 1 260px", maxWidth: 420 }}>
              <FieldPrimitive
                id="portal-catalog-search-input"
                label="Filter Loaded Endpoints (Current Page Only)"
                hint="Client-side filter over loaded rows on this page; does not search across other pages."
              >
                <input
                  id="portal-catalog-search-input"
                  className="ml-input"
                  type="search"
                  value={loadedSearch}
                  onChange={(e) => setLoadedSearch(e.target.value)}
                  placeholder="Filter by endpoint ID, name, model, or contract..."
                  data-testid="portal-catalog-search"
                />
              </FieldPrimitive>
            </div>

            <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
              <FieldPrimitive id="portal-page-size" label="Page Size">
                <select
                  id="portal-page-size"
                  className="ml-input"
                  value={String(pageSize)}
                  data-testid="portal-page-size-select"
                  onChange={(e) => {
                    const next = Number(e.target.value) as PortalPageSize;
                    if (ALLOWED_PAGE_SIZES.includes(next)) {
                      setPageSize(next);
                    }
                  }}
                >
                  {ALLOWED_PAGE_SIZES.map((sz) => (
                    <option key={sz} value={String(sz)}>
                      {sz} per page
                    </option>
                  ))}
                </select>
              </FieldPrimitive>
            </div>
          </div>
        )}
        {renderEndpointsContent()}
      </section>

      <section className="ml-card">
        <h2 className="ml-card-title">Direct Endpoint Lookup</h2>
        <form onSubmit={handleDirectLookup} style={{ maxWidth: 440 }}>
          <FieldPrimitive
            id="portal-direct-endpoint-id"
            label="Endpoint ID"
            hint="Validates endpoint identifier format and opens /portal/endpoints/:endpointId."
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

function deriveDiscoveryAuthorizedFlag(
  capabilities: ReturnType<typeof useCapabilities>,
): boolean | undefined {
  const status = capabilities.prediction.status;
  if (status === "idle" || status === "loading" || status === "unavailable" || status === "unsupported") {
    return undefined;
  }
  if (status === "forbidden" || status === "empty" || status === "invalid") {
    return false;
  }
  return capabilities.hasCapability("prediction", "prediction-discovery");
}

export interface PortalEndpointDetailPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string;
}

export function PortalEndpointDetailPage(props: PortalEndpointDetailPageProps) {
  const { runtime, session, endpointId } = props;
  const capabilities = useCapabilities();
  const location = useLocation();
  const navigate = useNavigate();
  const reviewed = readReviewedGeneration(location.search);
  const activeTab = parseDetailTabFromSearch(location.search);
  const discoveryAuthorized = deriveDiscoveryAuthorizedFlag(capabilities);

  const engine = usePredictionEndpoint({
    runtime,
    session,
    endpointId,
    predictionCapabilityGate: capabilities.predictionCapabilityGate,
    discoveryAuthorized,
  });

  const handleSelectTab = (tab: EndpointDetailTab) => {
    const query = new URLSearchParams(reviewed?.search ?? "");
    if (tab !== "overview") query.set("tab", tab);
    const target = `/portal/endpoints/${endpointId}${query.size ? `?${query}` : ""}`;
    navigate(target, { replace: false });
  };

  const title = engine.detail?.display_name
    ? `${engine.detail.display_name} (${endpointId})`
    : `Endpoint: ${endpointId}`;

  return (
    <div data-testid="portal-endpoint-detail-page">
      <PageHeader
        workspaceLabel="Model Service Portal"
        title={title}
        subtitle="Authoritative endpoint routing metadata, published technical contract, and sanitized integration guidance."
        actions={
          <>
            <Button
              size="sm"
              onClick={() => void engine.refetchDetail()}
              disabled={discoveryAuthorized === false || engine.detailFetching}
              data-testid="portal-detail-refresh"
            >
              {engine.detailFetching ? "Refreshing..." : "Refresh"}
            </Button>
            <AppLink to="/portal" className="ml-btn ml-btn-sm">
              Back to Service Catalog
            </AppLink>
          </>
        }
      />

      <EndpointNavigationBar
        endpointId={endpointId}
        active={activeTab}
        onSelectDetailTab={handleSelectTab}
      />

      {discoveryAuthorized === false ? (
        <ForbiddenState
          title="Endpoint Detail Restricted"
          message="This account does not hold the Prediction Gateway prediction-discovery capability."
          failure={
            capabilities.prediction.status === "forbidden"
              ? capabilities.prediction.failure
              : undefined
          }
          fallbackTo="/operations"
          fallbackLabel="Go to Platform Operations"
          testId="portal-endpoint-forbidden"
        />
      ) : (
        <>
          {engine.detailPending && (
            <LoadingState
              message={`Loading endpoint detail for ${endpointId}...`}
              testId="portal-endpoint-loading"
            />
          )}

          {engine.detailFailure && (
            <EndpointDetailFailureView
              endpointId={endpointId}
              failure={engine.detailFailure}
              onRetry={() => void engine.refetchDetail()}
            />
          )}

          {engine.detail && !engine.detailFailure && (
            <>
              {reviewed && <ReviewedGenerationNotice reviewed={reviewed} actual={engine.detail} />}
              {activeTab === "overview" && (
                <EndpointOverviewTab
                  detail={engine.detail}
                  canPredict={capabilities.predictionCapabilityGate === "available"}
                  onOpenContractTab={() => handleSelectTab("contract")}
                />
              )}
              {activeTab === "contract" && <TechnicalContractInspector detail={engine.detail} />}
              {activeTab === "integration" && <IntegrationGuidePanel detail={engine.detail} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

export interface PortalEndpointPlaygroundPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string;
}

export function PortalEndpointPlaygroundPage(props: PortalEndpointPlaygroundPageProps) {
  const { runtime, session, endpointId } = props;
  const reviewed = readReviewedGeneration(useLocation().search);
  const capabilities = useCapabilities();
  const discoveryAuthorized = deriveDiscoveryAuthorizedFlag(capabilities);

  const engine = usePredictionEndpoint({
    runtime,
    session,
    endpointId,
    predictionCapabilityGate: capabilities.predictionCapabilityGate,
    discoveryAuthorized,
  });

  const detail = engine.detail;
  const showStaleRefreshRecovery =
    discoveryAuthorized !== false &&
    !detail &&
    engine.state.staleState === "refresh_failed";

  return (
    <div data-testid="portal-endpoint-playground-page">
      <PageHeader
        workspaceLabel="Model Service Portal"
        title={`Prediction Playground: ${detail?.display_name || endpointId}`}
        subtitle="Schema-driven request validation, explicit Prediction Gateway execution, and authoritative response provenance."
        actions={
          <>
            <Button
              size="sm"
              onClick={() => void engine.refetchDetail()}
              disabled={discoveryAuthorized === false || engine.detailFetching}
              data-testid="playground-refresh-contract"
            >
              {engine.detailFetching ? "Refreshing..." : "Refresh Contract"}
            </Button>
            <AppLink to={`/portal/endpoints/${endpointId}${reviewed ? `?${reviewed.search}` : ""}`} className="ml-btn ml-btn-sm">
              Endpoint Detail
            </AppLink>
            <AppLink to="/portal" className="ml-btn ml-btn-sm">
              Service Catalog
            </AppLink>
          </>
        }
      />

      <EndpointNavigationBar endpointId={endpointId} active="playground" />

      {discoveryAuthorized === false ? (
        <ForbiddenState
          title="Prediction Playground Restricted"
          message="This account does not hold the Prediction Gateway prediction-discovery capability."
          failure={
            capabilities.prediction.status === "forbidden"
              ? capabilities.prediction.failure
              : undefined
          }
          fallbackTo="/operations"
          fallbackLabel="Go to Platform Operations"
          testId="portal-endpoint-forbidden"
        />
      ) : (
        <>
          {engine.detailPending && (
            <LoadingState
              message={`Loading endpoint contract for ${endpointId}...`}
              testId="playground-endpoint-loading"
            />
          )}

          {showStaleRefreshRecovery && (
            <section
              role="alert"
              className="ml-notice ml-notice-danger"
              data-testid="stale-contract-gate-notice"
            >
              <strong>Endpoint Detail Refresh Failed After Provenance Change:</strong>{" "}
              {engine.state.staleRefreshError?.message ??
                engine.detailFailure?.message ??
                "Could not reload updated endpoint contract."}
              <DiagnosticReference
                requestId={
                  engine.state.staleRefreshError?.requestId ?? engine.detailFailure?.requestId
                }
                code={engine.state.staleRefreshError?.code ?? engine.detailFailure?.code}
                status={engine.state.staleRefreshError?.status ?? engine.detailFailure?.status}
                service="prediction"
              />
              <div style={{ marginTop: 8 }}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={engine.detailFetching}
                  data-testid="retry-detail-refresh-button"
                  onClick={() => void engine.retryStaleRefresh()}
                >
                  {engine.detailFetching ? "Retrying Refresh..." : "Retry Detail Refresh"}
                </Button>
              </div>
            </section>
          )}

          {engine.detailFailure && !showStaleRefreshRecovery && (
            <EndpointDetailFailureView
              endpointId={endpointId}
              failure={engine.detailFailure}
              onRetry={() => void engine.refetchDetail()}
            />
          )}

          {showStaleRefreshRecovery &&
            engine.state.execution &&
            engine.state.execution.endpointId === endpointId && (
              <PredictionOutputView
                execution={engine.state.execution}
                staleState={engine.state.staleState}
              />
            )}

          {detail && !engine.detailFailure && (
            <>
              <section className="ml-card" data-testid="playground-endpoint-context">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                    marginBottom: 8,
                  }}
                >
                  <strong style={{ fontSize: 14 }}>
                    Endpoint & Contract Context (<code>{detail.endpoint_id}</code>)
                  </strong>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <StatusIndicator label={`route: ${detail.route_state}`} tone="info" />
                    <StatusIndicator
                      label={`contract: ${detail.contract_status}`}
                      tone={detail.contract_status === "complete" ? "ok" : "warn"}
                    />
                    <StatusIndicator label={`readiness: ${detail.readiness}`} tone="neutral" />
                  </div>
                </div>
                <dl className="ml-dl">
                  <dt>Model / Version</dt>
                  <dd data-testid="detail-model">
                    <code>
                      {detail.registered_model}@{detail.model_version}
                    </code>
                  </dd>
                  <dt>Deployment / Gen</dt>
                  <dd data-testid="detail-generation">
                    <code>{detail.deployment_id}</code> (gen <code>{detail.generation}</code> / rev{" "}
                    <code>{detail.route_revision}</code>)
                  </dd>
                  <dt>Contract Identity</dt>
                  <dd>
                    <code>{detail.contract?.input_schema_version ?? "incomplete"}</code> · digest{" "}
                    <code>{detail.contract_digest ?? "null"}</code>
                  </dd>
                  <dt>Observed At (UTC)</dt>
                  <dd>
                    <code>{formatUtcTimestamp(detail.observed_at)}</code>
                  </dd>
                </dl>
              </section>

              {reviewed && <ReviewedGenerationNotice reviewed={reviewed} actual={detail} />}
              {reviewed && engine.state.execution?.endpointId === endpointId &&
                <ReviewedGenerationNotice reviewed={reviewed} actual={engine.state.execution.result.provenance}
                  matchesDiscovery={engine.state.execution.provenanceComparison.matched} />}
              <PredictionPlaygroundPanel
                session={session}
                detail={detail}
                predictionCapabilityGate={capabilities.predictionCapabilityGate}
                engine={engine}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}
