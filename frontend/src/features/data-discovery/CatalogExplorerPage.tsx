/**
 * UX-PR04 + PR #77 — Governed Data Discovery Experience (`/studio/catalog`, route ID `studio-catalog`).
 *
 * Compact two-pane metadata-only Data Catalog Explorer integrating PR #77 runtime reliability:
 * - Left pane (`CatalogHierarchy`): lazy-loaded Connection -> Catalog -> Schema -> Table tree,
 *   evidence-based single-connection auto-selection, loaded-item filter, parent-scoped Load More,
 *   and per-tier remote waiting/elapsed/extended-wait/Cancel states.
 * - Right pane (`CatalogTableInspector`): selected table metadata, validated copyable qualified
 *   reference, Column Inspector with remote waiting/Cancel, Delta version limitation, and
 *   independently authorized Approved Data Sources handoff.
 * - Top-level sequential Refresh (`isRefreshing` + synchronous mutex + `cancelRefetch: false`
 *   joining), separated from contract-invalid recovery (`recoverConnections`).
 */

import { useState } from "react";

import { useCapabilities } from "../../app/CapabilitiesContext";
import { evaluateRouteAccess } from "../../app/routeGuard";
import { IMPLEMENTED_ROUTES } from "../../shared/navigation/routeContract";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import {
  Button,
  ErrorState,
  ForbiddenState,
  LoadingState,
  UnavailableState,
} from "../../shared/ui";
import { classifyCatalogFailure } from "./catalogExplorerDomain";
import { CatalogHierarchy } from "./CatalogHierarchy";
import { CatalogTableInspector } from "./CatalogTableInspector";
import { useCatalogExplorer } from "./useCatalogExplorer";
import { NativeCatalogExplorer } from "./NativeCatalogExplorer";
import { DiscoveryModes } from "./DiscoveryModes";
import { PROVIDER_LABELS, type ExplorerMode, type ExplorerProvider } from "./discoveryOperations";
import { DiscoveryReadState, invalidMetadata, useDiscoveryRead } from "./useDiscoveryRead";
import type { CatalogProviders } from "../../api/management/sourceManagementTypes";
import "./catalogExplorer.css";

export interface CatalogExplorerPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  /**
   * False when Management capability discovery succeeded without advertising `catalog`.
   * The page performs one authoritative `GET /mgmt/api/v1/catalog/connections` read so the
   * backend distinguishes unmounted optional profile (`404`) from unauthorized user (`403`)
   * or ambiguous dependency unavailability (`503 DEPENDENCY_UNAVAILABLE`).
   */
  readonly capabilityAdvertised?: boolean;
  /** Management advertises the Native Catalog entry point only when Databricks is off. */
  readonly nativeOnly?: boolean;
}

function DatabricksExplorer(props: CatalogExplorerPageProps) {
  const { runtime, session, capabilityAdvertised = true } = props;

  const [mode, setMode] = useState<ExplorerMode>("browse");
  const controller = useCatalogExplorer({
    runtime,
    session,
    capabilityAdvertised,
    browseActive: mode === "browse",
  });

  const {
    isCapabilityRevoked,
    confirmedForbiddenFailure,
    hasApprovedSourcesAccess,
    isRefreshing,
    connectionsInitialLoading,
    connectionsFailure,
    connectionsState,
    refreshAll,
    retryConnections,
    recoverConnections,
  } = controller;

  const rootFailureClassified =
    connectionsFailure && connectionsState.items.length === 0
      ? classifyCatalogFailure(connectionsFailure, "connections")
      : null;

  const renderRootBody = () => {
    if (confirmedForbiddenFailure) {
      return (
        <ForbiddenState
          title="Catalog Discovery Restricted"
          message={confirmedForbiddenFailure.message}
          failure={confirmedForbiddenFailure}
          {...(hasApprovedSourcesAccess
            ? { fallbackTo: "/studio/sources", fallbackLabel: "Browse approved sources" }
            : {})}
          testId="catalog-connections-error"
        />
      );
    }

    if (isCapabilityRevoked) {
      return (
        <ForbiddenState
          title="Catalog Discovery Unavailable for Current Capabilities"
          message="The Data Catalog capability is no longer advertised for this session. Previously loaded catalog metadata has been cleared."
          {...(hasApprovedSourcesAccess
            ? { fallbackTo: "/studio/sources", fallbackLabel: "Browse approved sources" }
            : {})}
          testId="catalog-capability-revoked"
        />
      );
    }

    if (connectionsInitialLoading) {
      return (
        <LoadingState
          message="Loading authorized discovery connections..."
          testId="catalog-connections-loading"
        />
      );
    }

    if (connectionsFailure && connectionsState.items.length === 0 && rootFailureClassified) {
      if (
        rootFailureClassified.kind === "optional_profile_unavailable" ||
        rootFailureClassified.kind === "dependency_unavailable" ||
        rootFailureClassified.kind === "catalog_unavailable" ||
        rootFailureClassified.kind === "catalog_timeout" ||
        rootFailureClassified.kind === "capacity_exceeded" ||
        rootFailureClassified.kind === "unavailable"
      ) {
        return (
          <div data-testid="catalog-connections-error">
            <UnavailableState
              title={rootFailureClassified.title}
              message={rootFailureClassified.message}
              failure={connectionsFailure}
              onRetry={retryConnections}
            />
            {hasApprovedSourcesAccess && (
              <div className="ml-catalog-handoff-strip" style={{ marginTop: 10 }}>
                <span>
                  Approved-source ingestion is independently governed and remains accessible.
                </span>
                <AppLink
                  to="/studio/sources"
                  className="ml-btn ml-btn-sm ml-btn-primary"
                  data-testid="catalog-error-sources-link"
                >
                  Browse approved sources
                </AppLink>
              </div>
            )}
          </div>
        );
      }

      return (
        <ErrorState
          title={rootFailureClassified.title}
          message={rootFailureClassified.message}
          failure={connectionsFailure}
          onRetry={
            rootFailureClassified.retryable || rootFailureClassified.kind === "invalid_response"
              ? recoverConnections
              : undefined
          }
          testId="catalog-connections-error"
        />
      );
    }

    if (connectionsState.paginationError && connectionsState.items.length === 0) {
      return (
        <ErrorState
          title="Invalid Catalog Pagination Response"
          message={connectionsState.paginationError}
          onRetry={recoverConnections}
          testId="catalog-connections-pagination-error"
        />
      );
    }

    return (
      <div className="ml-catalog-workspace" data-testid="catalog-workspace">
        <CatalogHierarchy controller={controller} />
        <CatalogTableInspector controller={controller} />
      </div>
    );
  };

  const connection = controller.selectedConnection;
  const catalog = controller.catalogsState.items.some(item => item.name === controller.selectedCatalog)
    ? controller.selectedCatalog ?? "" : "";
  const schema = catalog && controller.schemasState.items.some(item => item.name === controller.selectedSchema)
    ? controller.selectedSchema ?? "" : "";
  const scope = capabilityAdvertised && connection && controller.connectionsState.items.includes(connection) && !confirmedForbiddenFailure && !controller.isAccessBlocked &&
    !connectionsFailure && !controller.catalogsFailure && !controller.schemasFailure && !isRefreshing ? {
      provider: "databricks" as const, connection,
      catalog, schema,
    } : null;
  return <>
    {mode === "browse" && <div className="ml-catalog-header-actions">
      <Button size="sm" disabled={isRefreshing} aria-busy={isRefreshing} onClick={() => void refreshAll()}
        data-testid="catalog-refresh-button">{isRefreshing ? "Refreshing..." : "Refresh"}</Button>
    </div>}
    {!capabilityAdvertised || confirmedForbiddenFailure || isCapabilityRevoked
      ? renderRootBody()
      : <DiscoveryModes workspace={props} scope={scope} mode={mode} setMode={nextMode => {
          if (mode === "browse" && nextMode !== "browse") controller.suspendBrowse();
          setMode(nextMode);
        }}
        parentEvidence={(connectionsInitialLoading || !!rootFailureClassified) && renderRootBody()}
        findAvailable={!!(scope?.catalog && scope.schema)} browse={renderRootBody()} />}
  </>;
}

export function CatalogExplorerPage(props: CatalogExplorerPageProps) {
  const principal = props.session.principal;
  return <ProviderCatalog key={JSON.stringify([props.session.epoch, principal])} {...props} />;
}

const APPROVED_SOURCES_ROUTE = IMPLEMENTED_ROUTES.find(route => route.id === "studio-sources")!;
const PROVIDER_ORDER = ["databricks", "oracle", "s3"] as const;

export function defaultDiscoveryProvider(availability: CatalogProviders): ExplorerProvider | undefined {
  return PROVIDER_ORDER.find(provider => availability[provider]);
}

function ProviderCatalog(props: CatalogExplorerPageProps) {
  const [selection, setSelection] = useState<ExplorerProvider>();
  const capabilities = useCapabilities();
  const hasApprovedSourcesAccess = evaluateRouteAccess(APPROVED_SOURCES_ROUTE, capabilities).decision === "allow";
  const advertised = props.capabilityAdvertised !== false;
  const read = useDiscoveryRead(props, "explorer-availability", [], async options => {
    const data = (await props.runtime.managementClient.discoverCatalogProviders(options)).data;
    if (!data || PROVIDER_ORDER.some(provider => typeof data[provider] !== "boolean")) invalidMetadata();
    return data;
  }, advertised);
  const legacy = advertised && !props.nativeOnly && read.view.kind === "not_found";
  const availability = read.view.data ?? (legacy ? { databricks: true, oracle: false, s3: false } : null);
  // A Databricks capability URL is independent evidence when the optional availability probe fails.
  const databricksAvailable = !props.nativeOnly && advertised && !availability &&
    read.view.kind !== "forbidden" && read.view.kind !== "unauthenticated";
  const provider = selection ?? (availability ? defaultDiscoveryProvider(availability) :
    databricksAvailable ? "databricks" : undefined);

  return <div className="ml-catalog-page" data-testid="catalog-explorer-page">
    <header className="ml-catalog-header" data-testid="catalog-page-header">
      <div className="ml-catalog-header-copy">
        <h1 className="ml-catalog-header-title">Data Catalog</h1>
        <p className="ml-catalog-header-subtitle">Explore authorized table and object metadata.</p>
      </div>
      {hasApprovedSourcesAccess && <AppLink to="/studio/sources" className="ml-btn ml-btn-sm ml-btn-primary"
        data-testid="catalog-header-sources-link">Browse approved sources</AppLink>}
    </header>
    <div className="ml-catalog-meta-bar" data-testid="catalog-version-discovery-notice">
      <span><strong>Metadata-only discovery.</strong> Observe visible metadata within the approved scope.</span>
      <span>Version discovery <code>version_discovery = &quot;unavailable&quot;</code></span>
    </div>
    {advertised && <div className="ml-explorer-toolbar">
      <label className="ml-native-field">Discovery provider
        <select value={provider ?? ""} onChange={event => {
          const next = PROVIDER_ORDER.find(value => value === event.target.value);
          if (next) setSelection(next);
        }}>
          {!provider && <option value="">Choose a provider</option>}
          {PROVIDER_ORDER.map(value => <option key={value} value={value}>{PROVIDER_LABELS[value]}</option>)}
        </select>
      </label>
      {provider && availability?.[provider] && <span className="ml-explorer-context">Configured</span>}
    </div>}
    {advertised && !availability && <DiscoveryReadState {...read} />}
    {!advertised ? <DatabricksExplorer key="databricks" {...props} /> :
      availability && !provider ? <UnavailableState title="No configured discovery providers"
        message="This deployment currently has no enabled Catalog discovery provider." /> :
      provider && availability?.[provider] === false ? <UnavailableState title="Provider disabled"
        message="This discovery provider is disabled in the deployment." onRetry={read.refresh} /> :
      provider === "databricks" && (availability?.databricks || databricksAvailable) ?
        <DatabricksExplorer key={provider} {...props} /> :
      (provider === "oracle" || provider === "s3") && availability?.[provider] ?
        <NativeCatalogExplorer key={provider} workspace={props} provider={provider} /> : null}
  </div>;
}
