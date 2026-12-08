/**
 * UX-PR04 — Governed Data Discovery Experience (`/studio/catalog`, route ID `studio-catalog`).
 *
 * Compact two-pane metadata-only Data Catalog Explorer:
 *   Left pane (`CatalogHierarchy`): lazy-loaded Connection -> Catalog -> Schema -> Table tree,
 *   evidence-based single-connection auto-selection, loaded-item filter, parent-scoped Load More.
 *   Right pane (`CatalogTableInspector`): selected table metadata, validated copyable qualified
 *   reference, Column Inspector, Delta version limitation, and independently authorized Approved
 *   Data Sources handoff.
 *
 * Strictly preserves:
 * - Existing ManagementApiClient operations and filtered-offset pagination (`interpretFilteredOffsetPage`).
 * - Special unadvertised-Catalog initial verification when `capabilityAdvertised === false`.
 * - Synchronous render-boundary suppression and Catalog-only protected cache cleanup on 403 or
 *   capability revocation without clearing unrelated Management or Portal queries.
 * - Metadata-only boundary (zero SQL execution, row previews, source registration, or mutations).
 */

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
}

export function CatalogExplorerPage(props: CatalogExplorerPageProps) {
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
    connectionsInitialLoading,
    connectionsFailure,
    connectionsState,
    isAnyFetching,
    refreshAll,
    retryConnections,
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
          onRetry={rootFailureClassified.retryable ? retryConnections : undefined}
          testId="catalog-connections-error"
        />
      );
    }

    if (connectionsState.paginationError && connectionsState.items.length === 0) {
      return (
        <ErrorState
          title="Invalid Catalog Pagination Response"
          message={connectionsState.paginationError}
          onRetry={retryConnections}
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
            aria-busy={isAnyFetching}
            onClick={refreshAll}
            data-testid="catalog-refresh-button"
          >
            {isAnyFetching ? "Refreshing..." : "Refresh"}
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
