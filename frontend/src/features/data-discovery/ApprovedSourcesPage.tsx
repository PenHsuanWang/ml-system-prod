/**
 * FE07-T02 & FE07-T03: Approved Data Sources Discovery & Immutable Source Version Inspection
 * (`/studio/sources`), integrated with explicit FE07-T04 Ingestion Submission (hardened for
 * B2-F01 & B2-F02).
 *
 * Uses `GET /mgmt/api/v1/ingestion/available-sources` (`ml:ingest` / `ingestion-submit`), NOT
 * administrative source listing (`ml:source:manage`). Enforces synchronous authorization gating
 * on confirmed 403 / capability loss, preserves distinct temporary-failure labeling without
 * implying verified admission, and retains volatile same-session unresolved submission recovery
 * across source transitions.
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
  ResourceDetailLayout,
  ResourceTable,
  StatusIndicator,
  UnavailableState,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  extractApprovedSourceLimits,
  formatByteCount,
} from "../ingestion/ingestionDomain";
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
  // Volatile session-scoped unresolved admission recovery record (R01-A & R01-B):
  // survives Clear Selection, pagination, and full page navigation within the same session;
  // automatically cleared on logout, epoch rotation, or principal/tenant change.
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

  // Synchronous authoritative visibility gates (B2-F02 + rejected-recovery 403 preservation):
  // If a preserved ambiguous recovery record was rejected with HTTP 403, keep protected source
  // and recovery UI hidden until fresh authoritative authorization succeeds via GET /available-sources.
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

  // When returning to /studio/sources after a prior 403 recovery rejection, lift the recovery
  // authorization gate ONLY after a fresh authoritative GET /available-sources succeeds.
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

  // Reconcile affected protected query cache on confirmed authorization denial without clearing
  // unrelated Management or Prediction Gateway queries. Do not cancel an in-flight re-verification
  // GET /available-sources fetch when remounting solely under a prior recovery 403 gate.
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

  // Authoritative selected source:
  // - Synchronously `null` on confirmed 403 / capability loss (never renders stale source/form).
  // - On healthy read, matched against the current authoritative page, OR against the authorized
  //   same-session unresolved recovery source when resuming recovery across pagination (R01-B).
  // - On temporary failure (503/504/network), retains last authorized observation ONLY with
  //   explicit "unverified" labeling and new submissions disabled.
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
      render: (row) => <code>{row.source_id}</code>,
    },
    {
      key: "version",
      header: "Immutable Version",
      render: (row) => <code>{row.version}</code>,
    },
    {
      key: "adapter_type",
      header: "Adapter",
      render: (row) => <code>{row.adapter_type}</code>,
    },
    {
      key: "schema_version",
      header: "Raw Schema",
      render: (row) => <code>{row.schema_version}</code>,
    },
    {
      key: "data_format",
      header: "Format",
      render: (row) => <code>{row.data_format}</code>,
    },
    {
      key: "action",
      header: "Action",
      render: (row) => {
        const key = sourceRowKey(row);
        const isSelected = selectedSourceKey === key;
        return (
          <Button
            size="sm"
            variant={isSelected ? "primary" : "secondary"}
            onClick={() => handleSelectSource(row)}
            data-testid={`select-source-${row.source_id}-${row.version}`}
          >
            {isSelected ? "Selected" : "Inspect & Ingest"}
          </Button>
        );
      },
    },
  ];

  return (
    <div data-testid="approved-sources-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title="Approved Data Sources"
        subtitle="Discover immutable source versions currently admitted for your account via GET /mgmt/api/v1/ingestion/available-sources. Select an explicit immutable version to inspect its budget and submit an ingestion job."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button
              onClick={() => void handleRefreshSources()}
              disabled={capabilityRevoked}
              data-testid="sources-refresh-button"
            >
              Refresh
            </Button>
            <AppLink to="/studio/ingestion/jobs" className="ml-btn">
              Ingestion Jobs
            </AppLink>
          </div>
        }
      />

      {/* Cross-source unresolved ambiguous admission banner (B2-F01) */}
      {crossSourceUnresolved && (
        <div
          className="ml-notice ml-notice-warn"
          style={{ marginBottom: 16 }}
          role="status"
          data-testid="unresolved-admission-banner"
        >
          <div style={{ marginBottom: 6 }}>
            <strong>Unresolved Ingestion Admission Preserved:</strong>{" "}
            <code>{crossSourceUnresolved.sourceKey}</code> has an uncertain admission outcome under{" "}
            <code>Idempotency-Key</code>{" "}
            <code data-testid="unresolved-banner-key">
              {crossSourceUnresolved.intent.idempotencyKey}
            </code>
            . {crossSourceUnresolved.reason}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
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
              onClick={() => setAbandonBannerDialogOpen(true)}
              data-testid="unresolved-banner-abandon"
            >
              Abandon Recovery (Backend Job May Exist)
            </Button>
          </div>
        </div>
      )}

      {/* Loaded-page filter bar */}
      {!isAuthorizationDenied && (
        <section className="ml-card" style={{ marginBottom: 16 }}>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 12,
              alignItems: "flex-end",
              justifyContent: "space-between",
            }}
          >
            <div style={{ flex: "1 1 260px" }}>
              <label
                htmlFor="sources-loaded-filter"
                style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
              >
                Filter loaded sources (current page only)
              </label>
              <input
                id="sources-loaded-filter"
                className="ml-input"
                placeholder="Filter current page by source_id, version, adapter, or schema..."
                value={pageFilter}
                onChange={(e) => setPageFilter(e.target.value)}
                data-testid="sources-page-filter-input"
              />
            </div>
            <div style={{ fontSize: 12 }} className="ml-muted">
              Client-side filtering applies only to the currently loaded page (no global catalog
              totals are inferred).
            </div>
          </div>
        </section>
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
      ) : sourcesQuery.isPending ? (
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
            onRetry={() => void sourcesQuery.refetch()}
            testId="sources-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Approved Sources"
            message={failure.message}
            failure={failure}
            onRetry={() => void sourcesQuery.refetch()}
            testId="sources-error"
          />
        )
      ) : interpreted && !interpreted.ok ? (
        <ErrorState
          title="Invalid Source Pagination Response"
          message={interpreted.message}
          onRetry={() => {
            setOffset(0);
            void sourcesQuery.refetch();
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
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
              data-testid="sources-pagination"
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                <span>
                  Offset <code>{offset}</code> · Scan Window <code>{limit}</code> · Loaded on page:{" "}
                  <code>{loadedItems.length}</code>
                  {normalizedFilter ? ` (matched: ${visibleRows.length})` : ""}
                </span>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <span>Limit</span>
                  <select
                    className="ml-input"
                    style={{ width: "auto", padding: "2px 6px", fontSize: 12 }}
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
              <div style={{ display: "flex", gap: 6 }}>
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

      {/* FE07-T03: Selected Source Version Inspection + FE07-T04: Explicit Ingestion Submission */}
      {selectedSource && selectedLimits && !isAuthorizationDenied && (
        <div style={{ marginTop: 16 }} data-testid="source-inspection-panel">
          <ResourceDetailLayout
            title={`Source Version Inspection: ${selectedSource.source_id}@${selectedSource.version}`}
            summaryBanner={
              isTemporaryFailure ? (
                <div
                  className="ml-notice ml-notice-warn"
                  style={{ fontSize: 13 }}
                  data-testid="source-unverified-observation-notice"
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                    <StatusIndicator
                      label="Last Authorized Observation · Admission Unverified"
                      tone="warn"
                    />
                  </div>
                  Approved-source discovery is currently unavailable. This metadata reflects your
                  last authorized observation in this session and does not verify current backend
                  admission. New ingestion submissions are disabled until refresh succeeds; existing
                  same-key recovery remains available if an admission was ambiguous.
                </div>
              ) : (
                <div className="ml-notice ml-notice-info" style={{ fontSize: 13 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                    <StatusIndicator label="Explicitly Selected Immutable Version" tone="ok" />
                    <span className="ml-muted">
                      Backend revalidates admission at submission time.
                    </span>
                  </div>
                  <strong>Identity &amp; Provenance Distinctions:</strong>{" "}
                  <code>source_id</code> identifies the source family; <code>version</code> pins an
                  immutable approved source configuration; upstream <code>source_revision</code> is
                  observed during extraction; <code>snapshot_id</code> identifies a published raw
                  snapshot; and <code>manifest_digest</code> cryptographically binds the published
                  raw snapshot manifest.
                </div>
              )
            }
            metadata={[
              {
                label: "Source ID",
                value: <code>{selectedSource.source_id}</code>,
                testId: "inspect-source-id",
              },
              {
                label: "Immutable Version",
                value: <code>{selectedSource.version}</code>,
                testId: "inspect-source-version",
              },
              {
                label: "Adapter Type",
                value: <code>{selectedSource.adapter_type}</code>,
                testId: "inspect-adapter-type",
              },
              {
                label: "Data Format",
                value: <code>{selectedSource.data_format}</code>,
                testId: "inspect-data-format",
              },
              {
                label: "Raw Schema Version",
                value: <code>{selectedSource.schema_version}</code>,
                testId: "inspect-schema-version",
              },
              {
                label: "Approved max_bytes",
                value: <code>{formatByteCount(selectedLimits.max_bytes)}</code>,
                testId: "inspect-limit-max-bytes",
              },
              {
                label: "Approved max_records",
                value: (
                  <code>
                    {selectedLimits.max_records !== null
                      ? selectedLimits.max_records.toLocaleString("en-US")
                      : "unknown"}
                  </code>
                ),
                testId: "inspect-limit-max-records",
              },
              {
                label: "Approved max_line_bytes",
                value: <code>{formatByteCount(selectedLimits.max_line_bytes)}</code>,
                testId: "inspect-limit-max-line-bytes",
              },
              {
                label: "Approved timeout_seconds",
                value: (
                  <code>
                    {selectedLimits.timeout_seconds !== null
                      ? `${selectedLimits.timeout_seconds}s`
                      : "unknown"}
                  </code>
                ),
                testId: "inspect-limit-timeout-seconds",
              },
            ]}
            actions={
              <Button
                size="sm"
                onClick={() => {
                  setSelectedSourceKey(null);
                  setLastAuthorizedSelection(null);
                }}
                data-testid="source-clear-selection"
              >
                Clear Selection
              </Button>
            }
            testId="source-detail-layout"
          >
            <IngestionSubmitForm
              runtime={runtime}
              session={session}
              source={selectedSource}
              allowNewSubmission={!isTemporaryFailure && !isAuthorizationDenied}
              onAuthorizationDenied={handleSubmitAuthorizationDenied}
            />
          </ResourceDetailLayout>
        </div>
      )}

      {/* Governed Source Administration Boundary Notice */}
      <section
        className="ml-card"
        style={{ marginTop: 16 }}
        data-testid="source-admin-boundary-notice"
      >
        <h2 className="ml-card-title">Governed Source Registration Boundary</h2>
        <p className="ml-muted" style={{ fontSize: 13, margin: 0 }}>
          If a required source or immutable source version does not appear in Approved Data Sources,
          source registration, version enrollment, enable/disable controls, connection credentials,
          and discovery policy administration are operator-governed workflows outside Release 1
          FE-PR07 self-service UI. Contact a platform administrator to enroll and approve the
          immutable source version.
        </p>
      </section>

      <ConfirmDialog
        open={abandonBannerDialogOpen}
        title="Abandon Unresolved Admission Recovery?"
        description="A durable ingestion job may already have been admitted on the backend under the preserved Idempotency-Key. Abandoning recovery discards this key without checking or cancelling any backend job. Inspect Ingestion Jobs if you are unsure."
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
