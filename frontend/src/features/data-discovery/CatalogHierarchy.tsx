/**
 * Left Explorer pane for UX-PR04 — Governed Data Discovery Experience.
 *
 * Implements an active-path lazy hierarchy:
 *   Discovery Connection -> Catalog -> Schema -> Table
 *
 * Uses native HTML disclosure buttons (`aria-expanded`, `aria-controls`) and nested `<ul>` lists
 * (no decorative `role="tree"` or keyboard traps), a local loaded-items-only filter, and
 * parent-scoped Load More controls preserving policy-filtered empty pages and offset ceilings.
 */

import { useId } from "react";

import type { ApiFailure } from "../../shared/errors/apiFailure";
import { Button, ErrorState, LoadingState, UnavailableState } from "../../shared/ui";
import { ShellIcon } from "../../shared/ui/NavIcons";
import {
  classifyCatalogFailure,
  MAX_ACCUMULATED_PAGES_PER_SCOPE,
  type AccumulatedTierState,
} from "./catalogExplorerDomain";
import type { CatalogExplorerController } from "./useCatalogExplorer";

export interface CatalogHierarchyProps {
  readonly controller: CatalogExplorerController;
}

function renderBranchFailure(
  failure: ApiFailure,
  onRetry: () => void,
  testId: string,
) {
  const classified = classifyCatalogFailure(failure, "descendant");
  if (
    classified.kind === "unavailable" ||
    classified.kind === "dependency_unavailable" ||
    classified.kind === "catalog_unavailable" ||
    classified.kind === "catalog_timeout" ||
    classified.kind === "capacity_exceeded"
  ) {
    return (
      <UnavailableState
        title={classified.title}
        message={classified.message}
        failure={failure}
        onRetry={onRetry}
        testId={testId}
      />
    );
  }
  return (
    <ErrorState
      title={classified.title}
      message={classified.message}
      failure={failure}
      onRetry={classified.retryable ? onRetry : undefined}
      testId={testId}
    />
  );
}

function BranchPaginationFooter(props: {
  readonly state: AccumulatedTierState<unknown>;
  readonly itemLabelPlural: string;
  readonly loadingMore: boolean;
  readonly onLoadMore: () => void;
  readonly onRetryPagination: () => void;
  readonly testIdPrefix: string;
}) {
  const {
    state,
    itemLabelPlural,
    loadingMore,
    onLoadMore,
    onRetryPagination,
    testIdPrefix,
  } = props;

  return (
    <>
      {state.invalidEntryCount > 0 && (
        <div className="ml-catalog-invalid-entry" data-testid={`${testIdPrefix}-invalid-entries`}>
          Skipped {state.invalidEntryCount} invalid {itemLabelPlural} entry(ies) that did not match
          authoritative identifier rules.
        </div>
      )}

      {state.paginationError && (
        <ErrorState
          title="Invalid Pagination Response"
          message={state.paginationError}
          onRetry={onRetryPagination}
          testId={`${testIdPrefix}-pagination-error`}
        />
      )}

      {state.contradictoryMetadataError && (
        <ErrorState
          title="Contradictory Metadata Response"
          message={state.contradictoryMetadataError}
          onRetry={onRetryPagination}
          testId={`${testIdPrefix}-contradictory-error`}
        />
      )}

      {state.lastPageEmptyWithContinuation && state.items.length > 0 && (
        <div className="ml-catalog-branch-notice" data-testid={`${testIdPrefix}-empty-continuation`}>
          Policy filtering returned zero visible {itemLabelPlural} on the latest page; additional
          pages may exist.
        </div>
      )}

      {state.ceilingReached && (
        <div className="ml-catalog-branch-notice" data-testid={`${testIdPrefix}-ceiling`}>
          Maximum offset ceiling (1,000,000) reached. Results are bounded, not guaranteed complete.
        </div>
      )}

      {state.hitLocalPageCap && (
        <div className="ml-catalog-branch-notice" data-testid={`${testIdPrefix}-local-cap`}>
          Local display limit reached ({MAX_ACCUMULATED_PAGES_PER_SCOPE} loaded pages). Additional
          unloaded {itemLabelPlural} remain on the server.
        </div>
      )}

      {(state.pagesLoaded > 0 || state.nextOffset !== null) && (
        <div className="ml-catalog-branch-footer" data-testid={`${testIdPrefix}-footer`}>
          <span>
            {state.items.length} loaded
            {state.duplicateCount > 0 ? " (deduplicated)" : ""}
          </span>
          {state.nextOffset !== null && (
            <Button
              size="sm"
              variant="ghost"
              disabled={loadingMore}
              onClick={onLoadMore}
              data-testid={`${testIdPrefix}-load-more`}
            >
              {loadingMore ? `Loading ${itemLabelPlural}...` : `Load more ${itemLabelPlural}`}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

export function CatalogHierarchy(props: CatalogHierarchyProps) {
  const { controller } = props;
  const filterInputId = useId();
  const baseId = useId();

  const {
    connectionsState,
    catalogsState,
    schemasState,
    tablesState,
    expandedConnection,
    selectedConnection,
    expandedCatalog,
    selectedCatalog,
    expandedSchema,
    selectedSchema,
    selectedTable,
    connectionsLoadingMore,
    connectionsFailure,
    catalogsInitialLoading,
    catalogsLoadingMore,
    catalogsFailure,
    schemasInitialLoading,
    schemasLoadingMore,
    schemasFailure,
    tablesInitialLoading,
    tablesLoadingMore,
    tablesFailure,
    filterQuery,
    setFilterQuery,
    filteredHierarchy,
    hasAnyUnloadedContinuation,
    toggleConnection,
    toggleCatalog,
    toggleSchema,
    selectTable,
    loadMoreConnections,
    loadMoreCatalogs,
    loadMoreSchemas,
    loadMoreTables,
    retryConnections,
    retryCatalogs,
    retrySchemas,
    retryTables,
  } = controller;

  const totalLoadedHierarchy =
    connectionsState.items.length +
    catalogsState.items.length +
    schemasState.items.length +
    tablesState.items.length;

  return (
    <aside
      className="ml-catalog-explorer"
      aria-label="Data Catalog Explorer"
      data-testid="catalog-explorer-pane"
    >
      <div className="ml-catalog-explorer-head">
        <div className="ml-catalog-explorer-title-row">
          <h2 className="ml-catalog-explorer-title">Explorer</h2>
          <span className="ml-catalog-explorer-count" data-testid="catalog-loaded-count">
            {connectionsState.items.length} connection
            {connectionsState.items.length === 1 ? "" : "s"} loaded
          </span>
        </div>

        <label htmlFor={filterInputId} className="ml-catalog-filter-label">
          <span>Filter loaded items</span>
          <div className="ml-catalog-filter-row">
            <input
              id={filterInputId}
              type="search"
              className="ml-input ml-catalog-filter-input"
              placeholder="Filter loaded names..."
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              data-testid="catalog-local-filter"
            />
            {filterQuery.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setFilterQuery("")}
                aria-label="Clear loaded items filter"
                data-testid="catalog-local-filter-clear"
              >
                Clear
              </Button>
            )}
          </div>
          <span className="ml-catalog-filter-hint">Searches loaded metadata only.</span>
        </label>
      </div>

      <div className="ml-catalog-explorer-body">
        {filteredHierarchy.isActive && filteredHierarchy.totalMatches === 0 && totalLoadedHierarchy > 0 && (
          <div className="ml-catalog-branch-notice" data-testid="catalog-filter-no-matches">
            <strong>No matches among loaded items.</strong>{" "}
            {hasAnyUnloadedContinuation
              ? "Additional unloaded pages remain — clear the filter or use Load More controls to continue discovery."
              : "Try a different filter term or expand another loaded branch."}
          </div>
        )}

        {connectionsState.pagesLoaded > 0 &&
        connectionsState.items.length === 0 &&
        !connectionsState.paginationError ? (
          <div className="ml-catalog-branch-status" data-testid="catalog-connections-empty">
            <strong>No Authorized Connections on This Page</strong>
            <span>
              {connectionsState.nextOffset !== null
                ? "Policy filtering returned zero visible connections on this page; more pages may exist."
                : "No governed discovery connections are visible for this account."}
            </span>
          </div>
        ) : (
          <ul
            className="ml-catalog-tree-list"
            aria-label="Discovery connections"
            data-testid="catalog-connections-list"
          >
            {filteredHierarchy.connections.map((conn) => {
              const isConnExpanded = expandedConnection === conn;
              const isConnSelected = selectedConnection === conn;
              const connBranchId = `${baseId}-conn-${conn}`;

              return (
                <li key={conn} className="ml-catalog-tree-item">
                  <button
                    type="button"
                    className={
                      isConnSelected
                        ? "ml-catalog-tree-row ml-catalog-tree-row-active"
                        : "ml-catalog-tree-row"
                    }
                    aria-expanded={isConnExpanded}
                    aria-controls={connBranchId}
                    title={`Connection: ${conn}`}
                    onClick={() => toggleConnection(conn)}
                    data-testid={`catalog-connection-${conn}`}
                  >
                    <span
                      className={
                        isConnExpanded
                          ? "ml-catalog-tree-chevron ml-catalog-tree-chevron-open"
                          : "ml-catalog-tree-chevron"
                      }
                      aria-hidden="true"
                    >
                      <ShellIcon name="chevron-down" />
                    </span>
                    <span className="ml-catalog-tree-icon" aria-hidden="true">
                      <ShellIcon name="database" />
                    </span>
                    <span className="ml-catalog-tree-name">{conn}</span>
                    <span className="ml-catalog-tree-kind">Conn</span>
                  </button>

                  {isConnExpanded && isConnSelected && (
                    <div
                      id={connBranchId}
                      className="ml-catalog-tree-nested"
                      data-testid="catalog-catalogs-panel"
                    >
                      {catalogsInitialLoading ? (
                        <LoadingState
                          message="Loading catalogs..."
                          testId="catalog-catalogs-loading"
                        />
                      ) : catalogsFailure && catalogsState.items.length === 0 ? (
                        renderBranchFailure(
                          catalogsFailure,
                          retryCatalogs,
                          "catalog-catalogs-error",
                        )
                      ) : (
                        <>
                          {catalogsState.pagesLoaded > 0 &&
                          catalogsState.items.length === 0 &&
                          !catalogsState.paginationError ? (
                            <div
                              className="ml-catalog-branch-status"
                              data-testid="catalog-catalogs-empty"
                            >
                              <span>
                                {catalogsState.nextOffset !== null
                                  ? "No visible catalogs on this page; more pages may exist."
                                  : "No authorized catalogs returned for this connection."}
                              </span>
                            </div>
                          ) : (
                            <ul
                              className="ml-catalog-tree-list"
                              aria-label={`Catalogs in ${conn}`}
                            >
                              {filteredHierarchy.catalogs.map((cat) => {
                                const isCatExpanded = expandedCatalog === cat.name;
                                const isCatSelected = selectedCatalog === cat.name;
                                const catBranchId = `${connBranchId}-cat-${cat.name}`;

                                return (
                                  <li key={`${conn}::${cat.name}`} className="ml-catalog-tree-item">
                                    <button
                                      type="button"
                                      className={
                                        isCatSelected
                                          ? "ml-catalog-tree-row ml-catalog-tree-row-active"
                                          : "ml-catalog-tree-row"
                                      }
                                      aria-expanded={isCatExpanded}
                                      aria-controls={catBranchId}
                                      title={`Catalog: ${cat.name}`}
                                      onClick={() => toggleCatalog(cat.name)}
                                      data-testid={`catalog-item-${cat.name}`}
                                    >
                                      <span
                                        className={
                                          isCatExpanded
                                            ? "ml-catalog-tree-chevron ml-catalog-tree-chevron-open"
                                            : "ml-catalog-tree-chevron"
                                        }
                                        aria-hidden="true"
                                      >
                                        <ShellIcon name="chevron-down" />
                                      </span>
                                      <span className="ml-catalog-tree-icon" aria-hidden="true">
                                        <ShellIcon name="snapshot" />
                                      </span>
                                      <span className="ml-catalog-tree-name">{cat.name}</span>
                                      <span className="ml-catalog-tree-kind">Cat</span>
                                    </button>

                                    {isCatExpanded && isCatSelected && (
                                      <div
                                        id={catBranchId}
                                        className="ml-catalog-tree-nested"
                                        data-testid="catalog-schemas-panel"
                                      >
                                        {schemasInitialLoading ? (
                                          <LoadingState
                                            message="Loading schemas..."
                                            testId="catalog-schemas-loading"
                                          />
                                        ) : schemasFailure && schemasState.items.length === 0 ? (
                                          renderBranchFailure(
                                            schemasFailure,
                                            retrySchemas,
                                            "catalog-schemas-error",
                                          )
                                        ) : (
                                          <>
                                            {schemasState.pagesLoaded > 0 &&
                                            schemasState.items.length === 0 &&
                                            !schemasState.paginationError ? (
                                              <div
                                                className="ml-catalog-branch-status"
                                                data-testid="catalog-schemas-empty"
                                              >
                                                <span>
                                                  {schemasState.nextOffset !== null
                                                    ? "No visible schemas on this page; continue with Load more schemas."
                                                    : "No authorized schemas returned for this catalog."}
                                                </span>
                                              </div>
                                            ) : (
                                              <ul
                                                className="ml-catalog-tree-list"
                                                aria-label={`Schemas in ${cat.name}`}
                                              >
                                                {filteredHierarchy.schemas.map((sch) => {
                                                  const isSchExpanded = expandedSchema === sch.name;
                                                  const isSchSelected = selectedSchema === sch.name;
                                                  const schBranchId = `${catBranchId}-sch-${sch.name}`;

                                                  return (
                                                    <li
                                                      key={`${conn}::${cat.name}::${sch.name}`}
                                                      className="ml-catalog-tree-item"
                                                    >
                                                      <button
                                                        type="button"
                                                        className={
                                                          isSchSelected
                                                            ? "ml-catalog-tree-row ml-catalog-tree-row-active"
                                                            : "ml-catalog-tree-row"
                                                        }
                                                        aria-expanded={isSchExpanded}
                                                        aria-controls={schBranchId}
                                                        title={`Schema: ${sch.name}`}
                                                        onClick={() => toggleSchema(sch.name)}
                                                        data-testid={`catalog-schema-${sch.name}`}
                                                      >
                                                        <span
                                                          className={
                                                            isSchExpanded
                                                              ? "ml-catalog-tree-chevron ml-catalog-tree-chevron-open"
                                                              : "ml-catalog-tree-chevron"
                                                          }
                                                          aria-hidden="true"
                                                        >
                                                          <ShellIcon name="chevron-down" />
                                                        </span>
                                                        <span
                                                          className="ml-catalog-tree-icon"
                                                          aria-hidden="true"
                                                        >
                                                          <ShellIcon name="dataset" />
                                                        </span>
                                                        <span className="ml-catalog-tree-name">
                                                          {sch.name}
                                                        </span>
                                                        <span className="ml-catalog-tree-kind">
                                                          Sch
                                                        </span>
                                                      </button>

                                                      {isSchExpanded && isSchSelected && (
                                                        <div
                                                          id={schBranchId}
                                                          className="ml-catalog-tree-nested"
                                                          data-testid="catalog-tables-panel"
                                                        >
                                                          {tablesInitialLoading ? (
                                                            <LoadingState
                                                              message="Loading tables..."
                                                              testId="catalog-tables-loading"
                                                            />
                                                          ) : tablesFailure &&
                                                            tablesState.items.length === 0 ? (
                                                            renderBranchFailure(
                                                              tablesFailure,
                                                              retryTables,
                                                              "catalog-tables-error",
                                                            )
                                                          ) : (
                                                            <>
                                                              {tablesState.pagesLoaded > 0 &&
                                                              tablesState.items.length === 0 &&
                                                              !tablesState.paginationError ? (
                                                                <div
                                                                  className="ml-catalog-branch-status"
                                                                  data-testid="catalog-tables-empty"
                                                                >
                                                                  <span>
                                                                    {tablesState.nextOffset !== null
                                                                      ? "No visible tables on this page; continue with Load more tables."
                                                                      : "No authorized tables returned for this schema."}
                                                                  </span>
                                                                </div>
                                                              ) : (
                                                                <ul
                                                                  className="ml-catalog-tree-list"
                                                                  aria-label={`Tables in ${cat.name}.${sch.name}`}
                                                                >
                                                                  {filteredHierarchy.tables.map(
                                                                    (tbl) => {
                                                                      const isTableSelected =
                                                                        selectedTable !== null &&
                                                                        selectedTable.connectionRef ===
                                                                          conn &&
                                                                        selectedTable.catalog ===
                                                                          cat.name &&
                                                                        selectedTable.schema ===
                                                                          sch.name &&
                                                                        selectedTable.item.name ===
                                                                          tbl.name;

                                                                      return (
                                                                        <li
                                                                          key={`${conn}::${cat.name}::${sch.name}::${tbl.name}`}
                                                                          className="ml-catalog-tree-item"
                                                                        >
                                                                          <button
                                                                            type="button"
                                                                            className={
                                                                              isTableSelected
                                                                                ? "ml-catalog-tree-row ml-catalog-tree-row-active"
                                                                                : "ml-catalog-tree-row"
                                                                            }
                                                                            aria-current={
                                                                              isTableSelected
                                                                                ? "true"
                                                                                : undefined
                                                                            }
                                                                            title={`Table: ${cat.name}.${sch.name}.${tbl.name}`}
                                                                            onClick={() =>
                                                                              selectTable(tbl)
                                                                            }
                                                                            data-testid={`catalog-table-select-${tbl.name}`}
                                                                          >
                                                                            <span
                                                                              className="ml-catalog-tree-icon"
                                                                              aria-hidden="true"
                                                                            >
                                                                              <ShellIcon name="builder" />
                                                                            </span>
                                                                            <span className="ml-catalog-tree-name">
                                                                              {tbl.name}
                                                                            </span>
                                                                            {tbl.data_format && (
                                                                              <span className="ml-catalog-tree-kind">
                                                                                {tbl.data_format}
                                                                              </span>
                                                                            )}
                                                                          </button>
                                                                        </li>
                                                                      );
                                                                    },
                                                                  )}
                                                                </ul>
                                                              )}

                                                              {tablesFailure &&
                                                                tablesState.items.length > 0 &&
                                                                renderBranchFailure(
                                                                  tablesFailure,
                                                                  retryTables,
                                                                  "catalog-tables-loadmore-error",
                                                                )}

                                                              <BranchPaginationFooter
                                                                state={tablesState}
                                                                itemLabelPlural="tables"
                                                                loadingMore={tablesLoadingMore}
                                                                onLoadMore={loadMoreTables}
                                                                onRetryPagination={retryTables}
                                                                testIdPrefix="catalog-tables"
                                                              />
                                                            </>
                                                          )}
                                                        </div>
                                                      )}
                                                    </li>
                                                  );
                                                })}
                                              </ul>
                                            )}

                                            {schemasFailure &&
                                              schemasState.items.length > 0 &&
                                              renderBranchFailure(
                                                schemasFailure,
                                                retrySchemas,
                                                "catalog-schemas-loadmore-error",
                                              )}

                                            <BranchPaginationFooter
                                              state={schemasState}
                                              itemLabelPlural="schemas"
                                              loadingMore={schemasLoadingMore}
                                              onLoadMore={loadMoreSchemas}
                                              onRetryPagination={retrySchemas}
                                              testIdPrefix="catalog-schemas"
                                            />
                                          </>
                                        )}
                                      </div>
                                    )}
                                  </li>
                                );
                              })}
                            </ul>
                          )}

                          {catalogsFailure &&
                            catalogsState.items.length > 0 &&
                            renderBranchFailure(
                              catalogsFailure,
                              retryCatalogs,
                              "catalog-catalogs-loadmore-error",
                            )}

                          <BranchPaginationFooter
                            state={catalogsState}
                            itemLabelPlural="catalogs"
                            loadingMore={catalogsLoadingMore}
                            onLoadMore={loadMoreCatalogs}
                            onRetryPagination={retryCatalogs}
                            testIdPrefix="catalog-catalogs"
                          />
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {connectionsFailure &&
          connectionsState.items.length > 0 &&
          renderBranchFailure(
            connectionsFailure,
            retryConnections,
            "catalog-connections-loadmore-error",
          )}

        <BranchPaginationFooter
          state={connectionsState}
          itemLabelPlural="connections"
          loadingMore={connectionsLoadingMore}
          onLoadMore={loadMoreConnections}
          onRetryPagination={retryConnections}
          testIdPrefix="catalog-connections"
        />
      </div>
    </aside>
  );
}
