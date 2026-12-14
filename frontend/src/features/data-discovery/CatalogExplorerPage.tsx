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

  const controller = useCatalogExplorer({
    runtime,
    session,
    capabilityAdvertised,
  });

  const {
    isCapabilityRevoked,
    confirmedForbiddenFailure,
    hasApprovedSourcesAccess,
    observedVersionDiscovery,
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

  return (
    <div className="ml-catalog-page" data-testid="catalog-explorer-page">
      <header className="ml-catalog-header" data-testid="catalog-page-header">
        <div className="ml-catalog-header-copy">
          <div className="ml-catalog-header-eyebrow">Management Studio · Data Engineering</div>
          <h1 className="ml-catalog-header-title">Data Catalog</h1>
          <p className="ml-catalog-header-subtitle">
            Explore permitted data assets and inspect table metadata.
          </p>
        </div>

        <div className="ml-catalog-header-actions">
          <Button
            size="sm"
            variant="secondary"
            disabled={isRefreshing}
            aria-busy={isRefreshing}
            onClick={() => void refreshAll()}
            data-testid="catalog-refresh-button"
          >
            {isRefreshing ? "Refreshing..." : "Refresh"}
          </Button>
          {hasApprovedSourcesAccess && (
            <AppLink
              to="/studio/sources"
              className="ml-btn ml-btn-sm ml-btn-primary"
              data-testid="catalog-header-sources-link"
            >
              Browse approved sources
            </AppLink>
          )}
        </div>
      </header>

      <div className="ml-catalog-meta-bar" data-testid="catalog-version-discovery-notice">
        <span>
          <strong>Metadata-only discovery:</strong> Read-only schema inspection does not execute
          SQL, preview rows, or register ingestion sources.
        </span>
        <span>
          Delta versions: <code>version_discovery = &quot;{observedVersionDiscovery}&quot;</code>
        </span>
      </div>

      {renderRootBody()}
    </div>
  );
}

export function CatalogExplorerPage(props: CatalogExplorerPageProps) {
  const principal = props.session.principal;
  return <ProviderCatalog key={JSON.stringify([props.session.epoch, principal])} {...props} />;
}

function ProviderCatalog(props: CatalogExplorerPageProps) {
  const [provider, setProvider] = useState<"databricks" | "oracle" | "s3">("databricks");
  const advertised = props.capabilityAdvertised !== false;
  return <div className="ml-provider-catalog">
    {advertised && <label className="ml-native-field">
      Discovery provider
      <select value={provider} onChange={event => {
        const value = event.target.value;
        if (value === "databricks" || value === "oracle" || value === "s3") setProvider(value);
      }}>
        <option value="databricks">Databricks</option>
        <option value="oracle">Oracle</option>
        <option value="s3">S3 compatible</option>
      </select>
    </label>}
    {!advertised ? <DatabricksExplorer {...props} />
      : provider !== "databricks" ? <NativeCatalogExplorer key={provider} workspace={props} provider={provider} />
      : props.nativeOnly ? <UnavailableState title="Provider disabled"
        message="Databricks discovery is disabled in this deployment. Select a native provider." />
      : <DatabricksExplorer {...props} />}
  </div>;
}
