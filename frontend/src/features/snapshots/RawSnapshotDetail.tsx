/**
 * FE07-T07 & FE07-T08: Published Raw Snapshot Detail & Dataset Workspace Handoff
 * (`/studio/snapshots/:snapshotId`).
 *
 * Displays exact authoritative publication identity, artifact metadata, and strictly separated
 * cryptographic integrity digests (`source_configuration_digest`, `content_digest`,
 * `manifest_digest`). Provides copyable `{ snapshot_id, manifest_digest }` handoff for future
 * Dataset Workspace (FE-PR08 / B3) without inventing raw payload downloads or enabled actions
 * targeting unimplemented routes.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type { RawSnapshotMetadataResponse } from "../../api/management/client";
import { AppLink } from "../../app/router";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../../shared/auth/sessionManager";
import { normalizeApiFailure } from "../../shared/errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../../shared/query/sessionQueryCache";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import {
  Button,
  DiagnosticReference,
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  ResourceDetailLayout,
  StatusIndicator,
  UnavailableState,
} from "../../shared/ui";
import {
  formatByteCount,
  formatLocalTimestamp,
  formatUtcTimestamp,
} from "../ingestion/ingestionDomain";
import {
  buildPublishedSnapshotHandoff,
  serializeSnapshotReferenceJson,
} from "./snapshotHandoff";

export interface RawSnapshotDetailProps {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly snapshotId: string;
}

export function RawSnapshotDetail(props: RawSnapshotDetailProps) {
  const { runtime, session, snapshotId } = props;
  const queryClient = useQueryClient();
  const principal = session.principal;

  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "fallback">("idle");

  const snapshotQueryKey = useMemo(
    () =>
      principal
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "management",
            "raw-snapshot-detail",
            [snapshotId],
          )
        : (["anonymous", "raw-snapshot-detail", snapshotId] as const),
    [principal, session.epoch, snapshotId],
  );

  useEffect(() => {
    setCopyStatus("idle");
  }, [snapshotId, session.epoch]);

  const snapshotQuery = useQuery<{
    readonly snapshot: RawSnapshotMetadataResponse;
    readonly requestId: string | null;
  }>({
    queryKey: snapshotQueryKey,
    enabled: session.status === "authenticated" && principal !== null,
    queryFn: async ({ signal }) => {
      const res = await executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.managementClient.getRawSnapshot(snapshotId, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
          }),
        { service: "management", signal },
      );
      return {
        snapshot: res.data,
        requestId: res.requestId,
      };
    },
  });

  const failure = snapshotQuery.error
    ? normalizeApiFailure(snapshotQuery.error, { service: "management", operationKind: "read" })
    : null;

  // Scoped cache cleanup on confirmed 403/404 without clearing unrelated session queries.
  useEffect(() => {
    if (failure?.status === 403 || failure?.status === 404) {
      void queryClient.cancelQueries({ queryKey: snapshotQueryKey, exact: true });
      const cached = queryClient.getQueryCache().find({ queryKey: snapshotQueryKey, exact: true });
      if (cached && cached.state.data !== undefined) {
        cached.setState({ data: undefined, dataUpdatedAt: 0 });
      }
    }
  }, [failure?.status, queryClient, snapshotQueryKey]);

  const snapshot =
    failure?.status === 403 || failure?.status === 404
      ? null
      : (snapshotQuery.data?.snapshot ?? null);

  const handoff = useMemo(() => {
    if (!snapshot) return null;
    try {
      return buildPublishedSnapshotHandoff(snapshot);
    } catch {
      return null;
    }
  }, [snapshot]);

  const handoffJson = handoff ? serializeSnapshotReferenceJson(handoff) : null;

  const handleCopyReference = async () => {
    if (!handoffJson) return;
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(handoffJson);
        setCopyStatus("copied");
      } else {
        setCopyStatus("fallback");
      }
    } catch {
      setCopyStatus("fallback");
    }
  };

  return (
    <div data-testid="raw-snapshot-detail-page">
      <PageHeader
        workspaceLabel="Management Studio · Data Engineering"
        title={`Raw Snapshot: ${snapshotId}`}
        subtitle="Authoritative immutable raw snapshot publication metadata, cryptographic digests, and Dataset Workspace handoff reference."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <AppLink to="/studio/snapshots" className="ml-btn">
              Back to Raw Snapshots
            </AppLink>
            <Button
              onClick={() => void snapshotQuery.refetch()}
              data-testid="snapshot-detail-refresh"
            >
              Refresh
            </Button>
          </div>
        }
      />

      {snapshotQuery.isPending ? (
        <LoadingState
          message={`Loading published raw snapshot ${snapshotId}...`}
          testId="snapshot-detail-loading"
        />
      ) : failure ? (
        failure.status === 403 ? (
          <ForbiddenState
            title="Raw Snapshot Access Restricted"
            message={failure.message}
            failure={failure}
            fallbackTo="/studio/snapshots"
            fallbackLabel="Return to Raw Snapshots"
            testId="snapshot-detail-error"
          />
        ) : failure.status === 404 ? (
          <NotFoundState
            pathname={`/studio/snapshots/${snapshotId}`}
            title="Published Raw Snapshot Not Found"
            message="The requested raw snapshot was not found or is not durably published within your visibility scope."
            testId="snapshot-detail-not-found"
          />
        ) : failure.outcome === "unavailable" ? (
          <UnavailableState
            title="Raw Snapshot Service Temporarily Unavailable"
            message={failure.message}
            failure={failure}
            onRetry={() => void snapshotQuery.refetch()}
            testId="snapshot-detail-error"
          />
        ) : (
          <ErrorState
            title="Failed to Load Raw Snapshot"
            message={failure.message}
            failure={failure}
            onRetry={() => void snapshotQuery.refetch()}
            testId="snapshot-detail-error"
          />
        )
      ) : snapshot && handoff && handoffJson ? (
        <>
          <ResourceDetailLayout
            title={`Published Snapshot ${snapshot.snapshot_id}`}
            summaryBanner={
              <div className="ml-notice ml-notice-info" style={{ fontSize: 13 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                  <StatusIndicator label="Immutable Published Raw Snapshot" tone="ok" />
                  <span className="ml-muted">Governed Metadata Only</span>
                </div>
                The Management API exposes governed publication metadata and integrity digests, not
                unrestricted raw artifact payload downloads or row previews.
              </div>
            }
            metadata={[
              {
                label: "Snapshot ID",
                value: <code data-testid="snapshot-detail-id">{snapshot.snapshot_id}</code>,
              },
              {
                label: "Producing Ingestion Job ID",
                value: (
                  <AppLink
                    to={`/studio/ingestion/jobs/${snapshot.job_id}`}
                    data-testid="snapshot-producing-job-link"
                  >
                    <code>{snapshot.job_id}</code>
                  </AppLink>
                ),
              },
              {
                label: "Approved Source / Version",
                value: (
                  <code>
                    {snapshot.source_id}@{snapshot.source_version}
                  </code>
                ),
              },
              {
                label: "Upstream Source Revision",
                value: <code data-testid="snapshot-source-revision">{snapshot.source_revision}</code>,
              },
              {
                label: "Raw Schema Version",
                value: <code>{snapshot.schema_version}</code>,
              },
              {
                label: "Data Format",
                value: <code>{snapshot.data_format}</code>,
              },
              {
                label: "Record Count",
                value: (
                  <code data-testid="snapshot-record-count">
                    {snapshot.record_count.toLocaleString("en-US")}
                  </code>
                ),
              },
              {
                label: "Size",
                value: <code data-testid="snapshot-size-bytes">{formatByteCount(snapshot.size_bytes)}</code>,
              },
              {
                label: "Published At",
                value: (
                  <span>
                    <code>{formatUtcTimestamp(snapshot.created_at)}</code>{" "}
                    <span className="ml-muted">
                      (Local: {formatLocalTimestamp(snapshot.created_at)})
                    </span>
                  </span>
                ),
              },
            ]}
            actions={
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void handleCopyReference()}
                  data-testid="copy-snapshot-reference"
                >
                  {copyStatus === "copied" ? "Copied Snapshot Reference" : "Copy Snapshot Reference"}
                </Button>
                <AppLink
                  to={`/studio/ingestion/jobs/${snapshot.job_id}`}
                  className="ml-btn ml-btn-sm"
                  data-testid="inspect-producing-job-button"
                >
                  Inspect Producing Job
                </AppLink>
              </div>
            }
            testId="snapshot-detail-layout"
          >
            <DiagnosticReference
              requestId={snapshotQuery.data?.requestId}
              status={200}
              service="management"
            />
          </ResourceDetailLayout>

          {/* Strictly separated cryptographic integrity digests */}
          <section
            className="ml-card"
            style={{ marginTop: 16 }}
            data-testid="snapshot-integrity-section"
          >
            <h2 className="ml-card-title">Cryptographic Integrity Digests</h2>
            <p className="ml-muted" style={{ fontSize: 13, marginTop: 0 }}>
              Each digest serves a distinct verification role and is never substituted for another.
              Downstream Dataset Builds bind to the publication <code>manifest_digest</code>.
            </p>
            <dl className="ml-dl">
              <dt>Source Configuration Digest</dt>
              <dd>
                <code data-testid="snapshot-source-config-digest">
                  {snapshot.source_configuration_digest}
                </code>
              </dd>
              <dt>Content Digest</dt>
              <dd>
                <code data-testid="snapshot-content-digest">{snapshot.content_digest}</code>
              </dd>
              <dt>Manifest Digest (Dataset Build Binding)</dt>
              <dd>
                <code data-testid="snapshot-manifest-digest">{snapshot.manifest_digest}</code>
              </dd>
            </dl>
          </section>

          {/* FE07-T08: Dataset Workspace Handoff (B3 / FE-PR08 boundary) */}
          <section
            className="ml-card"
            style={{ marginTop: 16 }}
            data-testid="snapshot-handoff-card"
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
                marginBottom: 8,
              }}
            >
              <h2 className="ml-card-title" style={{ margin: 0 }}>
                Dataset Workspace Handoff Reference
              </h2>
              <StatusIndicator label="Next Stage: FE-PR08 (Planned)" tone="neutral" />
            </div>
            <p className="ml-muted" style={{ fontSize: 13, marginTop: 0 }}>
              Use this exact <code>snapshot_id</code> and <code>manifest_digest</code> pair as an
              immutable raw snapshot input in a future approved Dataset Builder (FE-PR08 / B3). No
              dataset build job is submitted automatically and no workload-specific role is
              assigned here.
            </p>
            <pre
              style={{
                padding: 10,
                background: "var(--ml-bg-subtle)",
                border: "1px solid var(--ml-border-subtle)",
                borderRadius: "var(--ml-radius-sm)",
                fontSize: 12,
                overflowX: "auto",
              }}
              data-testid="snapshot-handoff-json"
            >
              {handoffJson}
            </pre>
            {copyStatus === "fallback" && (
              <p className="ml-muted" style={{ fontSize: 12, marginBottom: 0 }}>
                Clipboard API unavailable in this browser context; select and copy the exact JSON
                reference above.
              </p>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
