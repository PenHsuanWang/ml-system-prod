import { useCallback, useMemo, useRef, useState, useEffect } from "react";

import type {
  DatasetBuilderDetail,
  RawSnapshotMetadataResponse,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import { useCapabilities } from "../../app/CapabilitiesContext";
import {
  normalizeApiFailure,
  type ApiFailure,
} from "../../shared/errors/apiFailure";
import {
  invalidateProtectedScopes,
  PROTECTED_RESOURCE_SCOPES as scopes,
} from "../../shared/query/queryConventions";
import {
  createConfigDraftFromExample,
  updateConfigDraftField,
  type ConfigurationDraft,
} from "../../shared/schema/configurationSchema";
import {
  Button,
  ConfigSchemaEditor,
  ConfirmDialog,
  ErrorState,
  ForbiddenState,
  PageHeader,
  ResourceDetailLayout,
  ResourcePicker,
  ResourceTable,
} from "../../shared/ui";
import {
  toBuilderSnapshotInputReference,
  type RawSnapshotRef,
} from "../../shared/workflow/contextHandoff";
import type { DatasetBuildAdmission } from "./buildAdmission";
import {
  checkedBuildDraft,
  checkInputRefs,
  checkSnapshotReadback,
  getBuildInputs,
  inputTotals,
  parseSnapshotReference,
  prepareBuilderSchema,
  snapshotCompatibility,
  type BuildInput,
} from "./datasetBuildDomain";
import {
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  workspacePage,
  type DatasetWorkspaceProps,
} from "./workspaceReads";

export function DatasetBuildersPage(props: DatasetWorkspaceProps) {
  const { view, refresh } = useDatasetRead(
    props,
    scopes.datasetBuilders,
    async (options) =>
      (await props.runtime.managementClient.listDatasetBuilders(options)).data,
  );
  return (
    <>
      <PageHeader
        title="Dataset builders"
        subtitle="Select an approved builder version to inspect its request contract."
      />
      <DatasetReadState view={view} refresh={refresh} optional />
      {view.data && (
        <ResourceTable
          caption="Dataset builders"
          rows={view.data}
          getRowKey={(row) => `${row.builder_id}@${row.builder_version}`}
          columns={[
            { key: "id", header: "Builder", render: (row) => row.builder_id },
            {
              key: "version",
              header: "Version",
              render: (row) => (
                <AppLink
                  to={`/studio/builders/${row.builder_id}/versions/${row.builder_version}`}
                >
                  {row.builder_version}
                </AppLink>
              ),
            },
            {
              key: "input",
              header: "Input schema",
              render: (row) => row.input_schema_version,
            },
            {
              key: "output",
              header: "Output schema",
              render: (row) => row.output_schema_version,
            },
          ]}
        />
      )}
    </>
  );
}

export function DatasetBuilderPage(
  props: DatasetWorkspaceProps & {
    builderId: string;
    version: string;
    admission: DatasetBuildAdmission;
  },
) {
  const { builderId, version, runtime } = props;
  const { view, refresh } = useDatasetRead(
    props,
    {
      ...scopes.datasetBuilderVersion,
      qualifiers: [builderId, version],
    },
    async (options) =>
      (
        await runtime.managementClient.getDatasetBuilderVersion(
          builderId,
          version,
          options,
        )
      ).data,
  );
  return (
    <>
      <PageHeader
        title="Dataset builder version"
        actions={<AppLink to="/studio/builders">All builders</AppLink>}
      />
      <DatasetReadState view={view} refresh={refresh} optional />
      {view.data && (
        <BuildConfiguration
          {...props}
          builder={view.data}
          key={`${builderId}@${version}`}
        />
      )}
    </>
  );
}

function BuildConfiguration(
  props: DatasetWorkspaceProps & {
    builder: DatasetBuilderDetail;
    admission: DatasetBuildAdmission;
  },
) {
  const { builder, admission } = props;
  const capabilities = useCapabilities();
  const canPick = capabilities.hasCapability("management", "snapshot-read");
  const prepared = useMemo(() => prepareBuilderSchema(builder), [builder]);
  return (
    <>
      <ResourceDetailLayout
        title={`${builder.builder_id}@${builder.builder_version}`}
        metadata={[
          { label: "Input row contract", value: builder.input_schema_version },
          { label: "Output schema", value: builder.output_schema_version },
          {
            label: "Output feature dimensions per sample",
            value: builder.feature_shape.join(" × "),
          },
          { label: "Required roles", value: builder.input_roles.join(", ") },
          {
            label: "Maximum input snapshots",
            value: builder.max_input_snapshots,
          },
          { label: "Maximum input bytes", value: builder.max_input_bytes },
          { label: "Maximum input records", value: builder.max_input_records },
        ]}
      >
        {builder.native_limits && (
          <details>
            <summary>Native worker limits</summary>
            <dl className="ml-dl">
              {Object.entries(builder.native_limits).map(([name, maximum]) => (
                <div key={name} style={{ display: "contents" }}>
                  <dt>{name}</dt>
                  <dd>{maximum}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
        <details>
          <summary>Illustrative API request</summary>
          <p>
            Use explicit dataset and version values, actual input references and
            your recipe configuration.
          </p>
          <pre className="ml-dataset-evidence">
            {JSON.stringify(builder.submit_example, null, 2)}
          </pre>
        </details>
      </ResourceDetailLayout>
      {!admission.canBuild || !canPick ? (
        <ForbiddenState
          title="Build inputs unavailable"
          message="Build submission requires authorized access to the published snapshot inputs."
        />
      ) : prepared.supported ? (
        <BuildDraft {...props} prepared={prepared} />
      ) : (
        <ErrorState
          title="Unsupported builder request schema"
          message={prepared.reason}
        />
      )}
    </>
  );
}

function BuildDraft({
  runtime,
  session,
  builder,
  admission,
  prepared,
}: DatasetWorkspaceProps & {
  builder: DatasetBuilderDetail;
  admission: DatasetBuildAdmission;
  prepared: Extract<
    ReturnType<typeof prepareBuilderSchema>,
    { supported: true }
  >;
}) {
  const management = runtime.managementClient;
  const makeDraft = useCallback(
    () =>
      createConfigDraftFromExample(
        {
          builder_id: builder.builder_id,
          builder_version: builder.builder_version,
          dataset_id: "",
          version: "",
          inputs: [],
          configuration: {
            ...builder.submit_example.configuration,
            recipe_id: "",
          },
        },
        prepared.schemaIdentity,
      ),
    [builder, prepared.schemaIdentity],
  );
  const [draft, setDraft] = useState(makeDraft);
  const current = useRef(draft);
  const [role, setRole] = useState<BuildInput["role"] | "">("");
  const [paste, setPaste] = useState("");
  const [offset, setOffset] = useState(0);
  const [verified, setVerified] = useState<{
    key: string;
    bytes: number;
    records: number;
  } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const verifyRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      verifyRequest.current?.abort();
      verifyRequest.current = null;
    },
    [],
  );
  const inputs = getBuildInputs(draft.parsedValue);
  const inputKey = JSON.stringify(inputs);
  const inputIssue = inputs
    ? checkInputRefs(builder, inputs)
    : "Enter valid snapshot references.";
  const request = checkedBuildDraft(draft, prepared, builder);
  const canSubmit = Boolean(
    request &&
      verified?.key === inputKey &&
      !verifying &&
      !admission.busy &&
      !admission.requiresRecovery &&
      admission.canBuild,
  );
  const snapshotRead = useDatasetRead(
    { runtime, session },
    {
      ...scopes.rawSnapshots,
      qualifiers: ["dataset-picker", offset],
    },
    async (options) =>
      workspacePage(
        (await management.listRawSnapshots({ offset }, options)).data,
        offset,
      ),
  );
  const page = snapshotRead.view.data;

  const applyDraft = useCallback((next: ConfigurationDraft) => {
    if (
      JSON.stringify(getBuildInputs(next.parsedValue)) !==
      JSON.stringify(getBuildInputs(current.current.parsedValue))
    ) {
      verifyRequest.current?.abort();
      verifyRequest.current = null;
      setVerifying(false);
      setVerified(null);
      setIssue(null);
      setFailure(null);
    }
    setReviewing(false);
    current.current = next;
    setDraft(next);
  }, []);

  const admissionOutcome = admission.outcome;
  const deniedDuringAdmission =
    (admissionOutcome.kind === "rejected" ||
      admissionOutcome.kind === "ambiguous") &&
    (admissionOutcome.failure.status === 403 ||
      admissionOutcome.failure.status === 404);
  const deniedSnapshotList =
    snapshotRead.view.kind === "forbidden" ||
    snapshotRead.view.kind === "not_found";
  useEffect(() => {
    if (!deniedDuringAdmission && !deniedSnapshotList) return;
    applyDraft(makeDraft());
    setPaste("");
    setVerified(null);
  }, [deniedDuringAdmission, deniedSnapshotList, applyDraft, makeDraft]);

  function bind(ref: RawSnapshotRef) {
    const checked = toBuilderSnapshotInputReference(ref);
    const selected = getBuildInputs(current.current.parsedValue);
    if (!role || !checked || !selected) {
      setIssue("Choose a role and supply a valid snapshot reference.");
      return;
    }
    if (selected.some((input) => input.snapshot_id === checked.snapshot_id)) {
      setIssue(
        "This snapshot is already assigned. Remove it before assigning it again.",
      );
      return;
    }
    if (selected.length >= builder.max_input_snapshots) {
      setIssue("Snapshot count exceeds the builder limit.");
      return;
    }
    applyDraft(
      updateConfigDraftField(
        current.current,
        prepared,
        ["inputs"],
        [...selected, { ...checked, role }],
      ),
    );
    setPaste("");
  }

  async function verify() {
    if (verifyRequest.current || !inputs || inputIssue) return;
    const requestController = new AbortController();
    verifyRequest.current = requestController;
    setVerifying(true);
    setVerified(null);
    setIssue(null);
    setFailure(null);
    const timer = setTimeout(
      () => requestController.abort("SNAPSHOT_READBACK_DEADLINE"),
      30_000,
    );
    try {
      const snapshots = [];
      for (const input of inputs) {
        const { data } = await management.getRawSnapshot(input.snapshot_id, {
          signal: requestController.signal,
        });
        if (
          requestController.signal.aborted ||
          verifyRequest.current !== requestController
        )
          return;
        const readback = checkSnapshotReadback(input, data);
        if (readback.status !== "verified") {
          setIssue(
            readback.status === "incompatible"
              ? readback.reason
              : "Snapshot identity or manifest digest did not match the pinned reference.",
          );
          return;
        }
        snapshots.push(readback.detail);
      }
      const totals = inputTotals(builder, snapshots);
      if (totals.exceedsLimit)
        setIssue(
          "Input bytes or records exceed this builder’s aggregate limit.",
        );
      else
        setVerified({
          key: inputKey,
          bytes: totals.bytes,
          records: totals.records,
        });
    } catch (error) {
      if (verifyRequest.current !== requestController) return;
      const denied = normalizeApiFailure(error, {
        service: "management",
        operationKind: "read",
      });
      if ([401, 403, 404].includes(denied.status ?? 0)) {
        applyDraft(
          updateConfigDraftField(current.current, prepared, ["inputs"], []),
        );
        if (session.principal)
          void invalidateProtectedScopes({
            queryCache: runtime.queryCache,
            initiatingEpoch: session.epoch,
            principal: session.principal,
            targets: [scopes.rawSnapshots],
          });
      }
      setFailure(denied);
    } finally {
      clearTimeout(timer);
      if (verifyRequest.current === requestController) {
        verifyRequest.current = null;
        setVerifying(false);
      }
    }
  }

  const pickable = (snapshot: RawSnapshotMetadataResponse) => {
    const compatibility = snapshotCompatibility(snapshot);
    return {
      eligible: Boolean(
        role &&
          compatibility.compatible &&
          (inputs?.length ?? 0) < builder.max_input_snapshots &&
          !inputs?.some((input) => input.snapshot_id === snapshot.snapshot_id),
      ),
      label: compatibility.compatible
        ? "Requires readback"
        : "Ineligible metadata",
      reason: compatibility.reason,
    };
  };
  const snapshotState = snapshotRead.view;
  const pickerStatus =
    snapshotState.kind === "authorized"
      ? page?.items.length
        ? "authorized"
        : "empty"
      : snapshotState.kind === "loading" ||
          snapshotState.kind === "forbidden" ||
          snapshotState.kind === "unavailable"
        ? snapshotState.kind
        : "error";
  if (deniedSnapshotList) {
    return (
      <DatasetReadState
        view={snapshotRead.view}
        refresh={snapshotRead.refresh}
      />
    );
  }
  if (deniedDuringAdmission)
    return (
      <ForbiddenState
        title="Build inputs need reauthorization"
        message="Resolve or dismiss the admission notice before configuring another request."
      />
    );
  return (
    <>
      <section className="ml-card">
        <h2 className="ml-card-title">Assign published snapshot inputs</h2>
        <div className="ml-dataset-actions">
          <label>
            Input role{" "}
            <select
              className="ml-input"
              value={role}
              onChange={(event) => setRole(event.target.value as typeof role)}
            >
              <option value="">Choose a role</option>
              {builder.input_roles.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
          <label>
            Paste snapshot reference{" "}
            <textarea
              className="ml-input"
              value={paste}
              maxLength={4096}
              rows={2}
              onChange={(event) => setPaste(event.target.value)}
            />
          </label>
          <Button
            variant="secondary"
            disabled={!role || !paste}
            onClick={() => {
              const ref = parseSnapshotReference(paste);
              if (ref) bind(ref);
              else
                setIssue(
                  "Paste a snapshot_id and its exact lowercase SHA-256 manifest_digest.",
                );
            }}
          >
            Assign pasted reference
          </Button>
        </div>
      </section>
      <ResourcePicker
        title="Published snapshots"
        caption="Published snapshots eligible for readback"
        status={pickerStatus}
        items={page?.items ?? []}
        getKey={(snapshot) => snapshot.snapshot_id}
        selectedKeys={inputs?.map((input) => input.snapshot_id) ?? []}
        selectionMode="multiple"
        getEligibility={pickable}
        onRetry={snapshotRead.refresh}
        testId="build-snapshot-picker"
        failure={"failure" in snapshotState ? snapshotState.failure : null}
        onSelect={(snapshot) =>
          bind({
            kind: "raw_snapshot",
            snapshot_id: snapshot.snapshot_id,
            manifest_digest: snapshot.manifest_digest,
          })
        }
        columns={[
          {
            key: "snapshot",
            header: "Snapshot ID",
            render: (row) => row.snapshot_id,
          },
          {
            key: "source",
            header: "Source version",
            render: (row) => `${row.source_id}@${row.source_version}`,
          },
          {
            key: "records",
            header: "Records",
            render: (row) => row.record_count,
          },
          { key: "bytes", header: "Bytes", render: (row) => row.size_bytes },
        ]}
        paginationFooter={
          page && (
            <DatasetPageControls
              offset={offset}
              next={
                page.continuation.kind === "offset"
                  ? page.continuation.nextOffset
                  : null
              }
              onPage={setOffset}
            />
          )
        }
      />
      <section className="ml-card">
        <h2 className="ml-card-title">Selected inputs</h2>
        <ul>
          {inputs?.map((input, index) => (
            <li key={`${input.snapshot_id}:${index}`}>
              {input.role} · {input.snapshot_id} ·{" "}
              <code className="ml-dataset-evidence">
                {input.manifest_digest}
              </code>{" "}
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  applyDraft(
                    updateConfigDraftField(
                      current.current,
                      prepared,
                      ["inputs"],
                      inputs.filter((_row, position) => position !== index),
                    ),
                  )
                }
              >
                Remove {input.snapshot_id}
              </Button>
            </li>
          ))}
        </ul>
        <p>
          {inputs?.length ?? 0} / {builder.max_input_snapshots} snapshots
          assigned.
        </p>
        {inputIssue && <p>{inputIssue}</p>}
        {issue && <p role="alert">{issue}</p>}
        {failure && (
          <ErrorState
            title="Snapshot readback failed"
            message="The current input set is unverified."
            failure={failure}
          />
        )}
        {verified?.key === inputKey && (
          <p role="status" data-testid="build-verified-inputs">
            Verified metadata · {verified.bytes} bytes · {verified.records}{" "}
            records. The worker validates row content.
          </p>
        )}
        <Button
          variant="secondary"
          disabled={Boolean(inputIssue) || verifying}
          onClick={() => void verify()}
        >
          {verifying ? "Verifying inputs…" : "Verify selected inputs"}
        </Button>
      </section>
      <ConfigSchemaEditor
        prepared={prepared}
        draft={draft}
        onDraftChange={applyDraft}
        title="Configure the build"
        onResetExample={() => applyDraft(makeDraft())}
        testId="dataset-build-config"
      />
      <section className="ml-card">
        <h2 className="ml-card-title">Review build request</h2>
        {request && verified?.key === inputKey && (
          <pre
            data-testid="dataset-build-preview"
            className="ml-dataset-evidence"
          >
            {JSON.stringify(request, null, 2)}
          </pre>
        )}
        <Button disabled={!canSubmit} onClick={() => setReviewing(true)}>
          Review and submit build
        </Button>
      </section>
      <ConfirmDialog
        open={reviewing && canSubmit}
        title="Submit dataset build?"
        description="Management will admit a durable job for this exact request. The worker publishes the immutable dataset only after a successful build."
        confirmLabel="Submit build job"
        onCancel={() => setReviewing(false)}
        onConfirm={() => {
          if (!canSubmit || !request) return;
          setReviewing(false);
          void admission.submit(request);
        }}
      />
    </>
  );
}
