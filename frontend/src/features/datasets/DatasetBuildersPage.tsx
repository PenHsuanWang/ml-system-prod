import { useCallback, useMemo, useRef, useState, useEffect } from "react";

import type {
  DatasetBuilderDetail,
  DatasetBuildRequest,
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
  ResourcePicker,
  StatusIndicator,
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

const buildSteps = ["Assign inputs", "Configure dataset", "Review & submit"] as const;

export function DatasetBuildersPage(props: DatasetWorkspaceProps) {
  const capabilities = useCapabilities();
  const { view, refresh } = useDatasetRead(
    props,
    scopes.datasetBuilders,
    async (options) =>
      (await props.runtime.managementClient.listDatasetBuilders(options)).data,
    capabilities.hasCapability("management", "dataset-build"),
  );
  return (
    <>
      <PageHeader
        title="Dataset builders"
        subtitle="Select an approved builder version to inspect its request contract."
      />
      <DatasetReadState view={view} refresh={refresh} optional />
      {view.data?.length === 0 && <p>No approved dataset builders were returned.</p>}
      {view.data && view.data.length > 0 && (
        <ul className="ml-builder-cards" aria-label="Approved dataset builder versions" data-testid="dataset-builder-cards">
          {view.data.map((builder) => (
            <li className="ml-card" key={`${builder.builder_id}@${builder.builder_version}`}>
              <h2 className="ml-card-title">{builder.builder_id}</h2>
              <p><code>{builder.builder_version}</code></p>
              <dl className="ml-dataset-facts">
                <div><dt>Input row contract</dt><dd>{builder.input_schema_version}</dd></div>
                <div><dt>Output schema</dt><dd>{builder.output_schema_version}</dd></div>
              </dl>
              <AppLink
                className="ml-btn ml-btn-primary"
                to={`/studio/builders/${builder.builder_id}/versions/${builder.builder_version}`}
                aria-label={`Configure build ${builder.builder_id}@${builder.builder_version}`}
                data-testid={`configure-builder-${builder.builder_id}-${builder.builder_version}`}
              >
                Configure build
              </AppLink>
            </li>
          ))}
        </ul>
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
  const capabilities = useCapabilities();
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
    capabilities.hasCapability("management", "dataset-build"),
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
          key={JSON.stringify([
            props.session.epoch, props.session.principal?.tenant_id, props.session.principal?.user_id,
            view.data.builder_id, view.data.builder_version,
            view.data.request_schema, view.data.input_roles, view.data.input_schema_version,
            view.data.max_input_snapshots, view.data.max_input_bytes, view.data.max_input_records,
          ])}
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
      <section className="ml-card" data-testid="dataset-builder-inspector">
        <h2 className="ml-card-title">{builder.builder_id}@{builder.builder_version}</h2>
        <dl className="ml-dataset-facts">
          <div><dt>Input row contract</dt><dd>{builder.input_schema_version}</dd></div>
          <div><dt>Output schema</dt><dd>{builder.output_schema_version}</dd></div>
          <div><dt>Per-sample dimensions</dt><dd>{builder.feature_shape.join(" × ")}</dd></div>
          <div><dt>Required roles</dt><dd>{builder.input_roles.join(", ")}</dd></div>
          <div><dt>Request schema</dt><dd>{prepared.supported ? "Supported" : "Unsupported"}</dd></div>
        </dl>
        <details>
          <summary>Builder limits and request schema</summary>
          <dl className="ml-dataset-facts">
            <div><dt>Maximum input snapshots</dt><dd>{builder.max_input_snapshots}</dd></div>
            <div><dt>Maximum input bytes</dt><dd>{builder.max_input_bytes}</dd></div>
            <div><dt>Maximum input records</dt><dd>{builder.max_input_records}</dd></div>
            {Object.entries(builder.native_limits ?? {}).map(([name, maximum]) => (
              <div key={name}><dt>{name}</dt><dd>{maximum}</dd></div>
            ))}
          </dl>
          <pre className="ml-dataset-evidence">{JSON.stringify(builder.request_schema, null, 2)}</pre>
        </details>
      </section>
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
            ...(Object.hasOwn(builder.submit_example.configuration ?? {}, "recipe_id") ? { recipe_id: "" } : {}),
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
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const focusNextStep = useRef(false);
  const [reviewing, setReviewing] = useState<DatasetBuildRequest | null>(null);
  const reviewedForDispatch = useRef<DatasetBuildRequest | null>(null);
  const verifyRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      verifyRequest.current?.abort();
      verifyRequest.current = null;
    },
    [],
  );
  useEffect(() => {
    if (focusNextStep.current) {
      focusNextStep.current = false;
      stepHeading.current?.focus();
    }
  }, [step]);

  function goToStep(next: 1 | 2 | 3) {
    if (step === next) return;
    reviewedForDispatch.current = null;
    setReviewing(null);
    focusNextStep.current = true;
    setStep(next);
  }

  const inputs = getBuildInputs(draft.parsedValue);
  const inputKey = JSON.stringify(inputs);
  const inputIssue = inputs
    ? checkInputRefs(builder, inputs)
    : "Enter valid snapshot references.";
  const request = checkedBuildDraft(draft, prepared, builder);
  const currentVerification = verified?.key === inputKey && !inputIssue ? verified : null;
  const canReview = request !== null && currentVerification !== null && !verifying;
  const canSubmit =
    step === 3 && canReview && admission.canBuild &&
    !admission.busy && !admission.requiresRecovery && admission.outcome.kind === "idle";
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
    setReviewing(null);
    reviewedForDispatch.current = null;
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
    if (!role || !builder.input_roles.includes(role) || !checked || !selected) {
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
    if (
      step !== 1 || !admission.canBuild || verifyRequest.current ||
      current.current !== draft || !inputs || inputIssue
    ) return;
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
    <section className="ml-dataset-wizard" aria-label="Configure dataset build">
      <nav aria-label="Dataset build steps">
        <ol className="ml-dataset-steps" data-testid="dataset-build-step" data-step={step}>
          {buildSteps.map((label, index) => (
            <li key={label} aria-current={step === index + 1 ? "step" : undefined}>
              {index + 1}. {label}
            </li>
          ))}
        </ol>
      </nav>
      <h2 ref={stepHeading} tabIndex={-1} className="ml-dataset-step-heading">{buildSteps[step - 1]}</h2>
      {step === 1 && (
      <>
        <section className="ml-card" data-testid="dataset-build-assign">
          <h3 className="ml-card-title">Published snapshot references</h3>
          <ul className="ml-dataset-role-summary" aria-label="Required input roles">
            {builder.input_roles.map((required) => {
              const assigned = (inputs ?? []).filter((input) => input.role === required).length;
              return (
                <li key={required}>
                  <strong>{required}</strong>{" "}
                  <StatusIndicator label={assigned ? `${assigned} assigned` : "Missing"}
                    tone={assigned ? "ok" : "warn"} />
                </li>
              );
            })}
          </ul>
          <div className="ml-dataset-actions">
            <label>
              Input role{" "}
              <select
                className="ml-input"
                data-testid="build-input-role"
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
                data-testid="build-input-reference"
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
        <section className="ml-card">
          <h3 className="ml-card-title">Assigned snapshots</h3>
          <div className="ml-dataset-actions">
            <Button variant="secondary" disabled={Boolean(inputIssue) || verifying}
              onClick={() => void verify()}>
              {verifying ? "Verifying inputs…" : "Verify selected inputs"}
            </Button>
            <Button disabled={!currentVerification || verifying}
              onClick={() => {
                if (currentVerification && !verifying) goToStep(2);
              }}
              data-testid="dataset-build-to-configure">
              Continue to configuration
            </Button>
          </div>
          <ul className="ml-dataset-inputs">
            {inputs?.map((input, index) => (
              <li key={`${input.snapshot_id}:${index}`}>
                <div>
                  <strong>{input.role}</strong> · <code>{input.snapshot_id}</code>{" "}
                  <StatusIndicator label={currentVerification ? "Metadata verified" : "Unverified"}
                    tone={currentVerification ? "ok" : "neutral"} />
                  <div><code className="ml-dataset-evidence">{input.manifest_digest}</code></div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    applyDraft(
                      updateConfigDraftField(
                        current.current, prepared, ["inputs"],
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
            {inputs?.length ?? 0} / {builder.max_input_snapshots} assigned ·{" "}
            Limit {builder.max_input_bytes} bytes / {builder.max_input_records} records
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
          {currentVerification && (
            <p role="status" data-testid="build-verified-inputs">
              Verified metadata · {inputs?.length} snapshots · {currentVerification.bytes} bytes ·{" "}
              {currentVerification.records} records. The worker validates row content.
            </p>
          )}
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
      </>
      )}
      {step === 2 && (
        <>
          <ConfigSchemaEditor
            prepared={prepared}
            draft={draft}
            onDraftChange={applyDraft}
            title="Configure the build"
            onResetExample={() => applyDraft(
              updateConfigDraftField(makeDraft(), prepared, ["inputs"], inputs ?? []),
            )}
            testId="dataset-build-config"
          />
          {!currentVerification && <p role="status">Return to Assign inputs to verify the changed references.</p>}
          {!request && <p>Use an explicit dataset ID and version. Reserved names and invalid configuration cannot be submitted.</p>}
          <div className="ml-dataset-actions">
            <Button variant="secondary" onClick={() => goToStep(1)} data-testid="dataset-build-back-inputs">
              Back to inputs
            </Button>
            <Button disabled={!canReview} onClick={() => {
              if (canReview) goToStep(3);
            }} data-testid="dataset-build-to-review">
              Continue to review
            </Button>
          </div>
        </>
      )}
      {step === 3 && (
        <section className="ml-card" data-testid="dataset-build-review">
          {request && currentVerification && (
            <>
              <dl className="ml-dataset-facts">
                <div><dt>Builder</dt><dd>{request.builder_id}@{request.builder_version}</dd></div>
                <div><dt>Dataset version</dt><dd>{request.dataset_id}@{request.version}</dd></div>
                <div><dt>Covered input roles</dt><dd>{builder.input_roles.join(", ")}</dd></div>
                <div><dt>Verified input metadata</dt><dd>{request.inputs.length} snapshots · {currentVerification.bytes} bytes · {currentVerification.records} records</dd></div>
                {Object.entries(request.configuration).map(([field, value]) => (
                  <div key={field}><dt>{field}</dt><dd>{JSON.stringify(value)}</dd></div>
                ))}
              </dl>
              <details>
                <summary>Exact build request JSON</summary>
                <pre data-testid="dataset-build-preview" className="ml-dataset-evidence">
                  {JSON.stringify(request, null, 2)}
                </pre>
              </details>
            </>
          )}
          <p>HTTP 202 confirms job admission. Publication requires a successful build and dataset readback.</p>
          <div className="ml-dataset-actions">
            <Button variant="secondary" onClick={() => goToStep(2)}>Back to configuration</Button>
            <Button disabled={!canSubmit} onClick={() => {
              if (!canSubmit || !request) return;
              reviewedForDispatch.current = request;
              setReviewing(request);
            }}>Review and submit build</Button>
          </div>
        </section>
      )}
      <ConfirmDialog
        open={reviewing !== null && reviewing === request && canSubmit}
        title="Submit dataset build?"
        description="Management will admit a durable job for this exact request. The worker publishes the immutable dataset only after a successful build."
        confirmLabel="Submit build job"
        onCancel={() => {
          reviewedForDispatch.current = null;
          setReviewing(null);
        }}
        onConfirm={() => {
          if (!canSubmit || !request || reviewedForDispatch.current !== request) return;
          reviewedForDispatch.current = null;
          setReviewing(null);
          void admission.submit(request);
        }}
      />
    </section>
  );
}
