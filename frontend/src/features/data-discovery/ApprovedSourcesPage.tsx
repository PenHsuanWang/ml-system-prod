/**
 * UX-PR05 + FE07-T02/T03/T04: Approved Data Sources Resource List & Task-Oriented Ingestion Wizard
 * (`/studio/sources`, route ID `studio-sources`).
 *
 * Uses `GET /mgmt/api/v1/ingestion/available-sources` (`ml:ingest` / `ingestion-submit`), NOT
 * administrative source listing (`ml:source:manage`). Enforces synchronous authorization gating
 * on confirmed 403 / capability loss, preserves distinct temporary-failure labeling without
 * implying verified admission, and retains volatile same-session unresolved submission recovery
 * across source switches, pagination, and route navigation.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  AvailableSourceItem,
  AvailableSourcePageResponse,
} from "../../api/management/client";
import { useCapabilities } from "../../app/CapabilitiesContext";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import {
  interpretFilteredOffsetPage,
  PaginationContractError,
  type InterpretedPage,
} from "../../shared/pagination/pagination";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  ForbiddenState,
  LoadingState,
  PageHeader,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  extractApprovedSourceLimits,
  formatByteCount,
} from "../ingestion/ingestionDomain";
import "../ingestion/ingestionExperience.css";
import { useIngestionRecoveryRecord } from "../ingestion/ingestionRecoveryStore";
import { IngestionSubmitForm } from "../ingestion/IngestionSubmitForm";

export interface ApprovedSourcesPageProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
}

const DEFAULT_SOURCES_LIMIT = 50;
const SOURCES_LIMIT_OPTIONS = [25, 50, 100] as const;

function sourceRowKey(item: Pick<AvailableSourceItem, "source_id" | "version">): string {
  return `${item.source_id}::${item.version}`;
}

export function ApprovedSourcesPage(props: ApprovedSourcesPageProps) {
  const { runtime, session } = props;
  const capabilities = useCapabilities();
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [limit, setLimit] = useState<number>(DEFAULT_SOURCES_LIMIT);
  const [offset, setOffset] = useState<number>(0);
  const [pageFilter, setPageFilter] = useState<string>("");
  const [selectedSourceKey, setSelectedSourceKey] = useState<string | null>(null);
  // Last authorized selected source in this session epoch, retained ONLY during temporary discovery
  // failures with explicit "unverified" labeling; cleared immediately on 403 or session change.
  const [lastAuthorizedSelection, setLastAuthorizedSelection] =
    useState<AvailableSourceItem | null>(null);
  // Volatile session-scoped unresolved admission recovery record (R01-A & R01-B).
  const { store: recoveryStore, record: unresolvedSubmission } = useIngestionRecoveryRecord(
    runtime.sessionManager,
    session,
  );
  const [abandonBannerDialogOpen, setAbandonBannerDialogOpen] = useState<boolean>(false);
  const [submitAuthDeniedFailure, setSubmitAuthDeniedFailure] = useState<ApiFailure | null>(null);
  const [reauthorizedRecoveryRecordId, setReauthorizedRecoveryRecordId] = useState<number | null>(
    null,
  );

  const scopePrefix = useMemo(
    () =>
      principal
        ? ([
            "protected",
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal.tenant_id,
            principal.user_id,
            "management",
            "available-sources",
          ] as const)
        : null,
    [principal, session.epoch],
  );

  const clearAvailableSourcesCache = useCallback(() => {
    if (!scopePrefix) return;
    void queryClient.cancelQueries({ queryKey: [...scopePrefix] });
    for (const q of queryClient.getQueryCache().findAll({ queryKey: [...scopePrefix] })) {
      if (q.state.data !== undefined) {
        q.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [queryClient, scopePrefix]);

  // Strict session/tenant/principal isolation: clear local UI selections.
  useEffect(() => {
    setOffset(0);
    setPageFilter("");
    setSelectedSourceKey(null);
    setLastAuthorizedSelection(null);
    setAbandonBannerDialogOpen(false);
    setSubmitAuthDeniedFailure(null);
    setReauthorizedRecoveryRecordId(null);
  }, [session.epoch, principal?.tenant_id, principal?.user_id]);

  const capabilityRevoked =
    capabilities.management.status === "forbidden" ||
    capabilities.management.status === "empty" ||
    (capabilities.management.status === "available" &&
      !capabilities.hasCapability("management", "ingestion-submit"));

  const sourcesQuery = useQuery<{
    readonly raw: AvailableSourcePageResponse;
    readonly requestId: string | null;
  }>({
    queryKey: principal
      ? buildProtectedQueryKeyFromPrincipal(
          CONTRACT_BUILD_METADATA.deployment_profile,
          session.epoch,
          principal,
          "management",
          "available-sources",
          [limit, offset],
        )
      : ["anonymous", "available-sources"],
    enabled:
      session.status === "authenticated" &&
      principal !== null &&
      !capabilityRevoked,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.listAvailableSources(
            { limit, offset },
            { signal: ctx.signal, timeoutMs: ctx.remainingMs },
          ),
        { service: "management", signal },
      );
      return { raw: res.data, requestId: res.requestId };
    },
  });

  const failure = sourcesQuery.error
    ? normalizeApiFailure(sourcesQuery.error, { service: "management", operationKind: "read" })
    : null;

  // Synchronous authoritative visibility gates (B2-F02 + rejected-recovery 403 preservation).
  const recoveryAuthDenied =
    unresolvedSubmission !== null &&
    unresolvedSubmission.status === "ambiguous" &&
    unresolvedSubmission.failure?.status === 403 &&
    reauthorizedRecoveryRecordId !== unresolvedSubmission.recordId;
  const isAuthorizationDenied =
    capabilityRevoked ||
    failure?.status === 403 ||
    submitAuthDeniedFailure !== null ||
    recoveryAuthDenied;
  const authDeniedFailure: ApiFailure | null =
    failure?.status === 403
      ? failure
      : submitAuthDeniedFailure ??
        (recoveryAuthDenied ? (unresolvedSubmission?.failure ?? null) : null);
  const isTemporaryFailure = !isAuthorizationDenied && failure !== null;

  // Lift recovery authorization gate ONLY after fresh authoritative GET /available-sources succeeds.
  useEffect(() => {
    if (
      submitAuthDeniedFailure === null &&
      recoveryAuthDenied &&
      unresolvedSubmission !== null &&
      sourcesQuery.status === "success" &&
      !sourcesQuery.isFetching &&
      sourcesQuery.data !== undefined &&
      sourcesQuery.dataUpdatedAt > 0
    ) {
      setReauthorizedRecoveryRecordId(unresolvedSubmission.recordId);
    }
  }, [
    submitAuthDeniedFailure,
    recoveryAuthDenied,
    unresolvedSubmission,
    sourcesQuery.status,
    sourcesQuery.isFetching,
    sourcesQuery.data,
    sourcesQuery.dataUpdatedAt,
  ]);

  // Scoped protected query cache reconciliation on confirmed authorization denial.
  const activeAuthDenial =
    capabilityRevoked || failure?.status === 403 || submitAuthDeniedFailure !== null;
  useEffect(() => {
    if (isAuthorizationDenied) {
      setSelectedSourceKey(null);
      setLastAuthorizedSelection(null);
      if (activeAuthDenial) {
        clearAvailableSourcesCache();
      } else if (scopePrefix) {
        for (const q of queryClient.getQueryCache().findAll({ queryKey: [...scopePrefix] })) {
          if (q.state.data !== undefined) {
            q.setState({ data: undefined, dataUpdatedAt: 0 });
          }
        }
      }
    }
  }, [isAuthorizationDenied, activeAuthDenial, clearAvailableSourcesCache, queryClient, scopePrefix]);

  const handleRefreshSources = useCallback(async () => {
    const result = await sourcesQuery.refetch();
    if (!result.isError && !result.error && result.data !== undefined) {
      setSubmitAuthDeniedFailure(null);
      const latestUnresolved = recoveryStore.getSnapshot();
      if (latestUnresolved?.failure?.status === 403) {
        setReauthorizedRecoveryRecordId(latestUnresolved.recordId);
      }
    }
  }, [sourcesQuery, recoveryStore]);

  const handleSubmitAuthorizationDenied = useCallback(
    (denied: ApiFailure) => {
      setSubmitAuthDeniedFailure(denied);
      setSelectedSourceKey(null);
      setLastAuthorizedSelection(null);
      clearAvailableSourcesCache();
    },
    [clearAvailableSourcesCache],
  );

  const interpreted:
    | { readonly ok: true; readonly page: InterpretedPage<AvailableSourceItem> }
    | { readonly ok: false; readonly message: string }
    | null = useMemo(() => {
    if (isAuthorizationDenied || !sourcesQuery.data) return null;
    try {
      return {
        ok: true,
        page: interpretFilteredOffsetPage(sourcesQuery.data.raw, offset),
      };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof PaginationContractError
            ? error.message
            : "Available sources pagination response violated the filtered-offset contract.",
      };
    }
  }, [isAuthorizationDenied, sourcesQuery.data, offset]);

  const loadedItems = !isAuthorizationDenied && interpreted?.ok ? interpreted.page.items : [];
  const normalizedFilter = pageFilter.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    if (!normalizedFilter) return loadedItems;
    return loadedItems.filter(
      (item) =>
        item.source_id.toLowerCase().includes(normalizedFilter) ||
        item.version.toLowerCase().includes(normalizedFilter) ||
        item.adapter_type.toLowerCase().includes(normalizedFilter) ||
        item.data_format.toLowerCase().includes(normalizedFilter) ||
        item.schema_version.toLowerCase().includes(normalizedFilter),
    );
  }, [loadedItems, normalizedFilter]);

  const selectedSourceFromPage = useMemo(() => {
    if (isAuthorizationDenied || isTemporaryFailure || !selectedSourceKey) {
      return null;
    }
    const onPage = loadedItems.find((item) => sourceRowKey(item) === selectedSourceKey) ?? null;
    if (onPage) return onPage;
    if (
      unresolvedSubmission !== null &&
      unresolvedSubmission.status === "ambiguous" &&
      sourceRowKey(unresolvedSubmission.source) === selectedSourceKey
    ) {
      return unresolvedSubmission.source;
    }
    return null;
  }, [
    isAuthorizationDenied,
    isTemporaryFailure,
    loadedItems,
    selectedSourceKey,
    unresolvedSubmission,
  ]);

  useEffect(() => {
    if (selectedSourceFromPage) {
      setLastAuthorizedSelection(selectedSourceFromPage);
    } else if (!isTemporaryFailure) {
      setLastAuthorizedSelection(null);
    }
  }, [selectedSourceFromPage, isTemporaryFailure]);

  const selectedSource: AvailableSourceItem | null = isAuthorizationDenied
    ? null
    : isTemporaryFailure
      ? lastAuthorizedSelection &&
        selectedSourceKey === sourceRowKey(lastAuthorizedSelection)
        ? lastAuthorizedSelection
        : null
      : selectedSourceFromPage;

  const selectedLimits = useMemo(
    () => (selectedSource ? extractApprovedSourceLimits(selectedSource) : null),
    [selectedSource],
  );

  const nextOffset =
    interpreted?.ok && interpreted.page.continuation.kind === "offset"
      ? interpreted.page.continuation.nextOffset
      : null;

  const handleSelectSource = (item: AvailableSourceItem) => {
    setSelectedSourceKey(sourceRowKey(item));
    setLastAuthorizedSelection(item);
  };

  const handleBackToSources = () => {
    setSelectedSourceKey(null);
    setLastAuthorizedSelection(null);
  };

  const handleResumeUnresolved = () => {
    if (!unresolvedSubmission || isAuthorizationDenied) return;
    setSelectedSourceKey(sourceRowKey(unresolvedSubmission.source));
    setLastAuthorizedSelection(unresolvedSubmission.source);
  };

  const crossSourceUnresolved =
    !isAuthorizationDenied &&
    unresolvedSubmission !== null &&
    unresolvedSubmission.status === "ambiguous" &&
    (selectedSource === null ||
      `${selectedSource.source_id}@${selectedSource.version}` !== unresolvedSubmission.sourceKey)
      ? unresolvedSubmission
      : null;

  const columns: readonly ResourceTableColumn<AvailableSourceItem>[] = [
    {
      key: "source_id",
      header: "Source ID",
      render: (row) => <code className="ml-ing-mono-wrap">{row.source_id}</code>,
    },
    {
      key: "version",
      header: "Immutable Version",
      render: (row) => <code className="ml-ing-mono-wrap">{row.version}</code>,
    },
    {
      key: "adapter_type",
      header: "Adapter",
      render: (row) => <code>{row.adapter_type}</code>,
    },
    {
      key: "schema_version",
      header: "Raw Schema",
      render: (row) => <code className="ml-ing-mono-wrap">{row.schema_version}</code>,
    },
    {
      key: "data_format",
      header: "Format",
      render: (row) => <code>{row.data_format}</code>,
    },
    {
      key: "action",
      header: "Action",
      render: (row) => (
        <Button
          size="sm"
          variant="primary"
          onClick={() => handleSelectSource(row)}
          data-testid={`select-source-${row.source_id}-${row.version}`}
        >
          Configure ingestion
        </Button>
      ),
    },
  ];

  const isTaskWizardOpen = selectedSource !== null && selectedLimits !== null && !isAuthorizationDenied;

  return (
    <div data-testid="approved-sources-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title={isTaskWizardOpen ? "Configure Data Ingestion" : "Approved Data Sources"}
        subtitle={
          isTaskWizardOpen
            ? `Review immutable source version ${selectedSource.source_id}@${selectedSource.version} and submit an explicit ingestion job.`
            : "Select an approved source version to configure ingestion."
        }
        actions={
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {isTaskWizardOpen && (
              <Button
                onClick={handleBackToSources}
                data-testid="source-clear-selection"
              >
                Back to approved sources
              </Button>
            )}
            <Button
              onClick={() => void handleRefreshSources()}
              disabled={capabilityRevoked || sourcesQuery.isFetching}
              data-testid="sources-refresh-button"
            >
              {sourcesQuery.isFetching ? "Refreshing..." : "Refresh"}
            </Button>
            <AppLink
              to="/studio/ingestion/jobs"
              className="ml-btn"
              data-testid="sources-jobs-link"
            >
              Ingestion Jobs
            </AppLink>
          </div>
        }
      />

      {/* Prominent cross-source unresolved admission recovery banner (UX05-T07 / B2-F01) */}
      {crossSourceUnresolved && (
        <div
          className="ml-ing-recovery-panel"
          style={{ marginBottom: 16 }}
          role="status"
          data-testid="unresolved-admission-banner"
        >
          <h2 className="ml-ing-recovery-title">Admission not confirmed</h2>
          <p style={{ margin: "0 0 6px 0", fontSize: 13 }}>
            A durable ingestion job for{" "}
            <code className="ml-ing-mono-wrap">{crossSourceUnresolved.sourceKey}</code> may already
            have been admitted under <code>Idempotency-Key</code>{" "}
            <code className="ml-ing-mono-wrap" data-testid="unresolved-banner-key">
              {crossSourceUnresolved.intent.idempotencyKey}
            </code>
            . {crossSourceUnresolved.reason}
          </p>
          <div className="ml-ing-recovery-actions">
            <AppLink
              to="/studio/ingestion/jobs"
              className="ml-btn ml-btn-sm"
              data-testid="unresolved-banner-check-jobs"
            >
              Check existing jobs
            </AppLink>
            <Button
              size="sm"
              variant="primary"
              onClick={handleResumeUnresolved}
              data-testid="unresolved-banner-resume"
            >
              Return to {crossSourceUnresolved.sourceKey} for Same-Key Recovery
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => setAbandonBannerDialogOpen(true)}
              data-testid="unresolved-banner-abandon"
            >
              Abandon recovery
            </Button>
          </div>
        </div>
      )}

      {isAuthorizationDenied ? (
        <ForbiddenState
          title="Approved Source Discovery Restricted"
          message={
            authDeniedFailure?.message ??
            "Required Management capability (ingestion-submit) is not granted for this account."
          }
          failure={authDeniedFailure}
          fallbackTo="/studio"
          fallbackLabel="Return to Studio Overview"
          testId="sources-error"
        />
      ) : isTaskWizardOpen ? (
        /* UX05-T02 / T03: Dedicated Task View for selected immutable source version */
        <div data-testid="source-inspection-panel">
          {failure && (
            <div style={{ marginBottom: 12 }}>
              {failure.outcome === "unavailable" || failure.status === 404 ? (
                <UnavailableState
                  title="Ingestion Source Discovery Temporarily Unavailable"
                  message={failure.message}
                  failure={failure}
                  onRetry={() => void handleRefreshSources()}
                  testId="sources-error"
                />
              ) : (
                <ErrorState
                  title="Failed to Refresh Approved Sources"
                  message={failure.message}
                  failure={failure}
                  onRetry={() => void handleRefreshSources()}
                  testId="sources-error"
                />
              )}
            </div>
          )}

          <section className="ml-ing-source-summary" data-testid="source-detail-layout">
            <div className="ml-ing-source-summary-head">
              <div className="ml-ing-source-identity">
                <h2 className="ml-ing-source-title">
                  <code data-testid="inspect-source-id">{selectedSource.source_id}</code>
                  {" @ "}
                  <code data-testid="inspect-source-version">{selectedSource.version}</code>
                </h2>
                {isTemporaryFailure ? (
                  <StatusIndicator
                    label="Last Authorized Observation · Admission Unverified"
                    tone="warn"
                  />
                ) : (
                  <StatusIndicator label="Approved Immutable Version" tone="ok" />
                )}
              </div>
              <span className="ml-muted" style={{ fontSize: 12 }}>
                Backend revalidates admission at submission time.
              </span>
            </div>

            {isTemporaryFailure && (
              <div
                className="ml-notice ml-notice-warn"
                style={{ fontSize: 13, marginBottom: 12 }}
                role="status"
                data-testid="source-unverified-observation-notice"
              >
                Approved-source discovery is currently unavailable. This metadata reflects your last
                authorized observation in this session and does not verify current backend
                admission. New ingestion submissions are disabled until refresh succeeds; existing
                same-key recovery remains available if an admission was uncertain.
              </div>
            )}

            <div className="ml-ing-meta-strip">
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Adapter</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-adapter-type">{selectedSource.adapter_type}</code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Format</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-data-format">{selectedSource.data_format}</code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Raw Schema</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-schema-version">{selectedSource.schema_version}</code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Approved max_bytes</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-limit-max-bytes">
                    {formatByteCount(selectedLimits.max_bytes)}
                  </code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Approved max_records</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-limit-max-records">
                    {selectedLimits.max_records !== null
                      ? selectedLimits.max_records.toLocaleString("en-US")
                      : "unknown"}
                  </code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Approved max_line_bytes</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-limit-max-line-bytes">
                    {formatByteCount(selectedLimits.max_line_bytes)}
                  </code>
                </span>
              </div>
              <div className="ml-ing-meta-item">
                <span className="ml-ing-meta-label">Approved timeout</span>
                <span className="ml-ing-meta-value">
                  <code data-testid="inspect-limit-timeout-seconds">
                    {selectedLimits.timeout_seconds !== null
                      ? `${selectedLimits.timeout_seconds}s`
                      : "unknown"}
                  </code>
                </span>
              </div>
            </div>

            <details className="ml-ing-provenance-details">
              <summary>Identity &amp; Provenance Distinctions</summary>
              <p style={{ margin: "6px 0 0 0" }}>
                <code>source_id</code> and <code>version</code> identify the immutable approved
                source configuration (not an upstream Delta version); upstream{" "}
                <code>source_revision</code> is observed during extraction;{" "}
                <code>job_id</code> tracks the durable ingestion run;{" "}
                <code>snapshot_id</code> is preallocated and becomes a published raw snapshot only
                when state reaches <code>PUBLISHED</code>, bound by <code>manifest_digest</code>.
              </p>
            </details>
          </section>

          <IngestionSubmitForm
            runtime={runtime}
            session={session}
            source={selectedSource}
            allowNewSubmission={!isTemporaryFailure && !isAuthorizationDenied}
            onAuthorizationDenied={handleSubmitAuthorizationDenied}
          />
        </div>
      ) : (
        /* UX05-T01: Compact Approved Sources Resource List */
        <>
          <div className="ml-ing-toolbar">
            <div className="ml-ing-toolbar-filter">
              <label htmlFor="sources-loaded-filter" className="ml-ing-toolbar-label">
                <span>Filter loaded sources</span>
                <span className="ml-ing-toolbar-scope">Current page only</span>
              </label>
              <input
                id="sources-loaded-filter"
                className="ml-input"
                placeholder="Filter current page by source ID, version, adapter, format, or schema..."
                value={pageFilter}
                onChange={(e) => setPageFilter(e.target.value)}
                data-testid="sources-page-filter-input"
              />
            </div>
          </div>

          {sourcesQuery.isPending ? (
            <LoadingState
              message="Loading approved ingestion source versions..."
              testId="sources-loading"
            />
          ) : failure ? (
            failure.outcome === "unavailable" || failure.status === 404 ? (
              <UnavailableState
                title="Ingestion Source Discovery Temporarily Unavailable"
                message={failure.message}
                failure={failure}
                onRetry={() => void handleRefreshSources()}
                testId="sources-error"
              />
            ) : (
              <ErrorState
                title="Failed to Load Approved Sources"
                message={failure.message}
                failure={failure}
                onRetry={() => void handleRefreshSources()}
                testId="sources-error"
              />
            )
          ) : interpreted && !interpreted.ok ? (
            <ErrorState
              title="Invalid Source Pagination Response"
              message={interpreted.message}
              onRetry={() => {
                setOffset(0);
                void handleRefreshSources();
              }}
              testId="sources-pagination-error"
            />
          ) : (
            <ResourceTable
              caption="Approved immutable ingestion source versions"
              columns={columns}
              rows={visibleRows}
              getRowKey={sourceRowKey}
              emptyTitle={
                normalizedFilter && loadedItems.length > 0
                  ? "No Loaded Sources Match Filter"
                  : "No Approved Sources on This Page"
              }
              emptyDescription={
                normalizedFilter && loadedItems.length > 0
                  ? "Clear the current-page filter or advance to the next page."
                  : nextOffset !== null
                    ? "Policy filtering returned zero eligible sources on this page; use Next Page to continue scanning."
                    : "No admitted ingestion source versions were returned for this account."
              }
              testId="approved-sources-table"
              footer={
                <div className="ml-ing-pagination" data-testid="sources-pagination">
                  <div className="ml-ing-pagination-meta">
                    <span>
                      Offset <code>{offset}</code> · Window <code>{limit}</code> · Loaded:{" "}
                      <code>{loadedItems.length}</code>
                      {normalizedFilter ? ` (matched: ${visibleRows.length})` : ""}
                    </span>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <span>Page size</span>
                      <select
                        className="ml-input ml-ing-limit-select"
                        value={limit}
                        onChange={(e) => {
                          setLimit(Number(e.target.value));
                          setOffset(0);
                          setSelectedSourceKey(null);
                          setLastAuthorizedSelection(null);
                        }}
                        data-testid="sources-limit-select"
                      >
                        {SOURCES_LIMIT_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="ml-ing-pagination-actions">
                    <Button
                      size="sm"
                      disabled={offset === 0}
                      onClick={() => {
                        setOffset(0);
                        setSelectedSourceKey(null);
                        setLastAuthorizedSelection(null);
                      }}
                      data-testid="sources-first-page"
                    >
                      First Page
                    </Button>
                    <Button
                      size="sm"
                      disabled={nextOffset === null}
                      onClick={() => {
                        if (nextOffset !== null) {
                          setOffset(nextOffset);
                          setSelectedSourceKey(null);
                          setLastAuthorizedSelection(null);
                        }
                      }}
                      data-testid="sources-next-page"
                    >
                      Next Page
                    </Button>
                  </div>
                </div>
              }
            />
          )}

          <p className="ml-ing-boundary-note" data-testid="source-admin-boundary-notice">
            <strong>Governed source administration:</strong> Source registration, version approval,
            enable/disable controls, credentials, and policy rules are operator-managed outside this
            workspace.
          </p>
        </>
      )}

      <ConfirmDialog
        open={abandonBannerDialogOpen}
        title="Abandon Unresolved Admission Recovery?"
        description="A durable ingestion job may already exist on the backend under the preserved Idempotency-Key. Abandoning recovery does not cancel any backend job, discards the original key and unresolved recovery identity, and a subsequent new submission may create a separate job. Inspect Ingestion Jobs if you are unsure."
        confirmLabel="Abandon Recovery"
        cancelLabel="Keep Preserved Key"
        destructive
        onConfirm={() => {
          recoveryStore.abandonExplicitly();
          setAbandonBannerDialogOpen(false);
        }}
        onCancel={() => setAbandonBannerDialogOpen(false)}
      />
    </div>
  );
}
