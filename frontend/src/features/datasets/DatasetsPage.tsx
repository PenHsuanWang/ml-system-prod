import { useEffect, type ReactNode } from "react";

import type {
  DatasetBuildResult,
  DatasetLineage,
  DatasetMetadata,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import { useCapabilities } from "../../app/CapabilitiesContext";
import {
  invalidateProtectedScopes,
  PROTECTED_RESOURCE_SCOPES as scopes,
} from "../../shared/query/queryConventions";
import {
  Button,
  ErrorState,
  PageHeader,
  ResourceDetailLayout,
  ResourceTable,
  RoleHandoffCard,
  StatusIndicator,
  type ResourceTableColumn,
} from "../../shared/ui";
import {
  SAFE_RESOURCE_KEY_PATTERN,
  verifyDatasetVersionIdentity,
} from "../../shared/workflow/contextHandoff";
import { checkLineage, datasetRef } from "./datasetBuildDomain";
import {
  DatasetFilters,
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  useDatasetWindow,
  utc,
  workspacePage,
  type DatasetWorkspaceProps,
} from "./workspaceReads";
import "./datasets.css";

const missing = "Unavailable";
const display = (value: ReactNode) => value ?? missing;
const code = (value: string) => (
  <code className="ml-dataset-evidence">{value}</code>
);

export const datasetVersionPath = (datasetId: string, version: string) =>
  `/studio/datasets/${datasetId}/versions/${version}`;

export function DatasetsPage(props: DatasetWorkspaceProps) {
  const { managementClient } = props.runtime;
  const { applied, offset, setOffset, setFilters } = useDatasetWindow();
  const params = {
    offset,
    created_after: applied.created_after,
    created_before: applied.created_before,
    dataset_id: applied.value,
  };
  const { view, refresh } = useDatasetRead(
    props,
    {
      ...scopes.datasets,
      qualifiers: [
        offset,
        applied.value ?? null,
        applied.created_after ?? null,
        applied.created_before ?? null,
      ],
    },
    async (options) => {
      const page = workspacePage(
        (await managementClient.listDatasets(params, options)).data,
        offset,
      );
      if (
        page.items.some(
          (row) => !SAFE_RESOURCE_KEY_PATTERN.test(row.dataset_id),
        )
      )
        throw new Error("Invalid dataset family");
      return page;
    },
  );
  const page = view.data;
  return (
    <>
      <PageHeader
        title="Datasets"
        subtitle="Browse dataset families and choose an immutable version."
      />
      <DatasetFilters onApply={setFilters}>
        <label>
          Dataset ID{" "}
          <input
            className="ml-input"
            name="value"
            maxLength={64}
            pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*"
          />
        </label>
      </DatasetFilters>
      <DatasetReadState view={view} refresh={refresh} />
      {page && (
        <ResourceTable
          caption="Dataset families"
          testId="dataset-families-table"
          rows={page.items}
          getRowKey={(row) => row.dataset_id}
          emptyTitle="No visible dataset families"
          columns={[
            {
              key: "dataset",
              header: "Dataset ID",
              render: (row) => (
                <AppLink to={`/studio/datasets/${row.dataset_id}/versions`}>
                  {row.dataset_id}
                </AppLink>
              ),
            },
            {
              key: "count",
              header: "Matching versions",
              render: (row) => row.version_count,
            },
            {
              key: "time",
              header: "Last matching publication (UTC)",
              render: (row) => utc(row.last_published_at),
            },
          ]}
          footer={
            <DatasetPageControls
              offset={offset}
              next={
                page.continuation.kind === "offset"
                  ? page.continuation.nextOffset
                  : null
              }
              onPage={setOffset}
            />
          }
        />
      )}
    </>
  );
}

const versionColumns: readonly ResourceTableColumn<DatasetMetadata>[] = [
  {
    key: "version",
    header: "Immutable version",
    render: (row) => (
      <AppLink to={datasetVersionPath(row.dataset_id, row.version)}>
        {row.version}
      </AppLink>
    ),
  },
  { key: "published", header: "Published (UTC)", render: (row) => utc(row.created_at) },
  { key: "builder", header: "Builder", render: (row) =>
    row.builder ? `${row.builder.id}@${row.builder.version}` : missing },
  { key: "shape", header: "Sample dimensions", render: (row) => display(row.feature_shape?.join(" × ")) },
  { key: "split", header: "Train / validation / test", render: (row) =>
    row.samples ? `${row.samples.training} / ${row.samples.validation} / ${row.samples.test}` : missing },
  { key: "lineage", header: "Lineage summary", render: (row) => row.lineage_status },
];

export function DatasetVersionsPage(
  props: DatasetWorkspaceProps & { datasetId: string },
) {
  const { datasetId, runtime } = props;
  const { applied, offset, setOffset, setFilters } = useDatasetWindow();
  const { view, refresh } = useDatasetRead(
    props,
    {
      ...scopes.datasetVersions,
      qualifiers: [
        datasetId,
        offset,
        applied.created_after ?? null,
        applied.created_before ?? null,
      ],
    },
    async (options) => {
      const page = workspacePage(
        (
          await runtime.managementClient.listDatasetVersions(
            datasetId,
            { ...applied, offset },
            options,
          )
        ).data,
        offset,
      );
      if (
        page.items.some(
          (row) =>
            row.dataset_id !== datasetId ||
            !SAFE_RESOURCE_KEY_PATTERN.test(row.version),
        )
      ) {
        throw new Error("Invalid dataset version page");
      }
      return page;
    },
  );
  const page = view.data;
  return (
    <>
      <PageHeader
        title={`Versions of ${datasetId}`}
        subtitle="Versions are ordered lexically. Select the exact version you want to inspect."
        actions={<AppLink to="/studio/datasets">Dataset families</AppLink>}
      />
      <DatasetFilters onApply={setFilters} />
      <DatasetReadState view={view} refresh={refresh} />
      {page && (
        <ResourceTable
          caption="Dataset versions"
          testId="dataset-versions-table"
          rows={page.items}
          getRowKey={(row) => row.version}
          emptyTitle="No visible versions"
          columns={versionColumns}
          footer={
            <DatasetPageControls
              offset={offset}
              next={
                page.continuation.kind === "offset"
                  ? page.continuation.nextOffset
                  : null
              }
              onPage={setOffset}
            />
          }
        />
      )}
    </>
  );
}

function DatasetMetadataPanel({ metadata }: { metadata: DatasetMetadata }) {
  return (
    <section className="ml-card" data-testid="dataset-version-metadata">
      <h2 className="ml-card-title">{metadata.dataset_id}@{metadata.version}</h2>
      <dl className="ml-dataset-facts">
        <div><dt>Published (UTC)</dt><dd>{utc(metadata.created_at)}</dd></div>
        <div><dt>Builder</dt><dd>{metadata.builder
          ? `${metadata.builder.id}@${metadata.builder.version}` : missing}</dd></div>
        <div><dt>Per-sample dimensions (stored axis order)</dt><dd>{display(metadata.feature_shape?.join(" × "))}</dd></div>
        <div><dt>Features</dt><dd>{display(metadata.features?.join(", "))}</dd></div>
        <div><dt>Training / validation / test samples</dt><dd>{metadata.samples
          ? `${metadata.samples.training} / ${metadata.samples.validation} / ${metadata.samples.test}` : missing}</dd></div>
        <div className="ml-dataset-digest"><dt>Content digest</dt><dd data-testid="dataset-content-digest">
          {code(metadata.content_digest)}
        </dd></div>
      </dl>
      <details>
        <summary>Storage and feature metadata</summary>
        <dl className="ml-dataset-facts">
          <div><dt>Visibility</dt><dd>{metadata.visibility}</dd></div>
          <div><dt>Dataset schema</dt><dd>{display(metadata.dataset_schema_version)}</dd></div>
          <div><dt>Feature schema</dt><dd>{display(metadata.feature_schema_version)}</dd></div>
          <div><dt>Signal order</dt><dd>{display(metadata.signal_order?.join(", "))}</dd></div>
          <div><dt>Pad order</dt><dd>{display(metadata.pad_order?.join(", "))}</dd></div>
          <div><dt>Training samples</dt><dd>{display(metadata.samples?.training)}</dd></div>
          <div><dt>Validation samples</dt><dd>{display(metadata.samples?.validation)}</dd></div>
          <div><dt>Test samples</dt><dd>{display(metadata.samples?.test)}</dd></div>
          <div><dt>Feature configuration</dt><dd>{metadata.feature_config
            ? `${metadata.feature_config.version} · log1p ${metadata.feature_config.log1p}`
            : missing}</dd></div>
        </dl>
      </details>
    </section>
  );
}

function LineageReceipt({ lineage }: { lineage: DatasetLineage }) {
  if (lineage.status !== "complete") {
    return (
      <ResourceDetailLayout
        title={
          lineage.status === "restricted"
            ? "Restricted lineage"
            : "Incomplete lineage"
        }
        metadata={[{ label: "Reason", value: lineage.reason ?? missing }]}
        summaryBanner={
          <p>
            {lineage.status === "restricted"
              ? "Additional authorized access to the original input snapshots is required."
              : "Complete build evidence is unavailable. Training eligibility is assessed separately."}
          </p>
        }
      />
    );
  }
  const receipt = lineage.receipt!;
  return (
    <section className="ml-card" data-testid="dataset-complete-lineage">
      <h2 className="ml-card-title">Verified build lineage</h2>
      <dl className="ml-dataset-facts">
        <div><dt>Receipt version</dt><dd>{receipt.receipt_version}</dd></div>
        <div><dt>Builder</dt><dd>{receipt.builder.id}@{receipt.builder.version}</dd></div>
        <div><dt>Published snapshots</dt><dd>{receipt.inputs.length}</dd></div>
        <div className="ml-dataset-digest"><dt>Receipt digest</dt><dd data-testid="dataset-receipt-digest">
          {code(lineage.receipt_digest!)}
        </dd></div>
      </dl>
      <h3>Published inputs</h3>
      {receipt.inputs.map((input) => (
        <details key={input.snapshot_id}>
          <summary>
            {input.role} · {input.snapshot_id} · {input.source_id}@{input.source_version}
          </summary>
          <pre className="ml-dataset-evidence">{JSON.stringify(input, null, 2)}</pre>
        </details>
      ))}
      <details>
        <summary>Build configuration and feature/split policies</summary>
        <pre className="ml-dataset-evidence">{JSON.stringify(receipt.configuration, null, 2)}</pre>
      </details>
      {receipt.receipt_version === "ebm-dataset-build-receipt-v2" && (
        <details>
          <summary>Native transformation evidence</summary>
          <pre className="ml-dataset-evidence" data-testid="dataset-native-transformation">
            {JSON.stringify(receipt.transformation, null, 2)}
          </pre>
        </details>
      )}
      <p>
        Receipt identity was verified by Management. Raw artifact bytes and
        runtime artifact readiness were not checked in this workspace.
      </p>
    </section>
  );
}

export function DatasetVersionPanel(
  props: DatasetWorkspaceProps & {
    datasetId: string;
    version: string;
    result?: DatasetBuildResult;
  },
) {
  const { runtime, session, datasetId, version, result } = props;
  const capabilities = useCapabilities();
  const canRead = capabilities.hasCapability("management", "dataset-read");
  const metadataRead = useDatasetRead(
    props,
    {
      ...scopes.datasetMetadata,
      qualifiers: [datasetId, version],
    },
    async (options) =>
      (
        await runtime.managementClient.getDatasetVersion(
          datasetId,
          version,
          options,
        )
      ).data,
    canRead,
  );
  const metadata = metadataRead.view.data;
  const metadataMatches =
    metadata !== null &&
    (!result ||
      verifyDatasetVersionIdentity(
        {
          kind: "dataset_version",
          dataset_id: result.dataset_id,
          version: result.version,
          content_digest: result.content_digest,
        },
        metadata,
      ).matched);
  const lineageRead = useDatasetRead(
    props,
    {
      ...scopes.datasetLineage,
      qualifiers: [datasetId, version],
    },
    async (options) =>
      (
        await runtime.managementClient.getDatasetLineage(
          datasetId,
          version,
          options,
        )
      ).data,
    metadataMatches,
  );
  const lineage = lineageRead.view.data;
  const lineageMatches =
    !lineage ||
    (metadata !== null &&
      checkLineage(lineage, metadata, result?.receipt_digest));

  useEffect(() => {
    if (!result || !metadataMatches || !session.principal) return;
    void invalidateProtectedScopes({
      queryCache: runtime.queryCache,
      initiatingEpoch: session.epoch,
      principal: session.principal,
      targets: [
        scopes.datasets,
        { ...scopes.datasetVersions, qualifiers: [datasetId] },
      ],
    });
  }, [result, metadataMatches, runtime.queryCache, session, datasetId]);

  if (!metadata)
    return (
      <DatasetReadState
        view={metadataRead.view}
        refresh={metadataRead.refresh}
      />
    );
  if (!metadataMatches)
    return (
      <ErrorState
        title="Inconsistent publication evidence"
        message="Dataset metadata does not match the successful build result."
      />
    );
  return (
    <>
      <DatasetMetadataPanel metadata={metadata} />
      {result && (
        <AppLink to={datasetVersionPath(metadata.dataset_id, metadata.version)}>
          Open exact dataset version
        </AppLink>
      )}
      <section className="ml-dataset-actions" aria-label="Dataset lineage">
        <h2 className="ml-dataset-step-heading">Lineage</h2>
        <StatusIndicator
          label={lineage
            ? lineageMatches ? lineage.status : "Inconsistent"
            : lineageRead.view.kind === "loading" ? "Pending" : "Unavailable"}
          tone={lineage && lineageMatches && lineage.status === "complete" ? "ok" : "neutral"}
        />
        <Button variant="secondary" onClick={lineageRead.refresh}>Refresh lineage</Button>
      </section>
      <DatasetReadState view={lineageRead.view} refresh={lineageRead.refresh} />
      {lineage &&
        (lineageMatches ? (
          <LineageReceipt lineage={lineage} />
        ) : (
          <ErrorState
            title="Inconsistent lineage evidence"
            message="The lineage receipt does not match the dataset or published build result."
          />
        ))}
      {lineage && lineageMatches && (
        <RoleHandoffCard
          key={JSON.stringify([
            session.epoch, session.principal?.tenant_id, session.principal?.user_id,
            metadata.dataset_id, metadata.version, metadata.content_digest,
            lineage.status, lineage.receipt_digest, lineage.reason,
          ])}
          title="Training Workspace handoff"
          targetRoleLabel="Training Workspace"
          nextStepDescription="Copy this exact dataset version and paste it into the selected training recipe for compatibility and admission checks."
          resources={[datasetRef(metadata)]}
          destinationUrl={capabilities.hasCapability("management", "training") ? "/studio/training/recipes" : null}
          destinationLabel="Open Training Recipes"
          testId="training-dataset-handoff"
        />
      )}
    </>
  );
}

export function DatasetVersionPage(
  props: DatasetWorkspaceProps & { datasetId: string; version: string },
) {
  return (
    <>
      <PageHeader
        title="Dataset version"
        actions={
          <AppLink to={`/studio/datasets/${props.datasetId}/versions`}>
            All versions
          </AppLink>
        }
      />
      <DatasetVersionPanel {...props} />
    </>
  );
}
