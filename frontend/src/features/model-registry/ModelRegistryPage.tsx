/**
 * FE10-T01 (Model Registry Explorer) & FE10-T02 (B4 Immutable Binding Handoff Intake)
 * mounted at `/studio/models`.
 *
 * - Bounded pagination (`limit=25`, max `100`) on `GET /api/v1/model_registry/bindings`
 *   with exact `registered_name` and `model_version` filters (never auto-scanning the
 *   entire registry, never inferring global totals, never offering an implicit "latest" action).
 * - Authoritative model family version count via `GET /api/v1/model_registry/models/{name}`.
 * - B4 copyable `ModelBindingRef` handoff verification: treats pasted text as unverified,
 *   fetches exact `GET /bindings/{binding_id}` + filtered `GET /bindings` (when `binding_digest`
 *   is supplied), verifies every supplied identity field, and requires explicit user navigation.
 */

import { useEffect, useState, type FormEvent } from "react";

import type { ModelBindingSummary } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import {
  Button,
  PageHeader,
  ResourceTable,
  StatusIndicator,
} from "../../shared/ui";
import type { ModelBindingRef } from "../../shared/workflow/contextHandoff";
import {
  DatasetPageControls,
  DatasetReadState,
  useDatasetRead,
  workspacePage,
  type DatasetWorkspaceProps,
} from "../datasets/workspaceReads";
import {
  DEFAULT_GOVERNANCE_PAGE_LIMIT,
  invalidGovernanceEvidence,
  isValidBindingDetail,
  isValidBindingSummaryPage,
  isValidModelFamily,
  parseModelBindingHandoff,
  resolveVerifiedBindingDigestFromPage,
  verifyPastedModelBindingHandoff,
} from "./modelGovernanceDomain";

export function ModelRegistryPage(props: DatasetWorkspaceProps) {
  const { runtime, session } = props;

  // Exact backend filter inputs vs applied filters
  const [nameInput, setNameInput] = useState("");
  const [versionInput, setVersionInput] = useState("");
  const [appliedName, setAppliedName] = useState("");
  const [appliedVersion, setAppliedVersion] = useState("");
  const [offset, setOffset] = useState(0);

  // Authoritative family metadata lookup (`GET /models/{name}`)
  const [familyQueryName, setFamilyQueryName] = useState<string | null>(null);

  // B4 copyable handoff verification state
  const [handoffText, setHandoffText] = useState("");
  const [handoffParseError, setHandoffParseError] = useState<string | null>(null);
  const [requestedHandoff, setRequestedHandoff] = useState<ModelBindingRef | null>(null);

  useEffect(() => {
    setOffset(0);
    setFamilyQueryName(null);
    setRequestedHandoff(null);
    setHandoffParseError(null);
  }, [session.epoch, session.principal?.tenant_id, session.principal?.user_id]);

  // 1. Bounded binding discovery (`GET /api/v1/model_registry/bindings`)
  const bindingsRead = useDatasetRead(
    { runtime, session },
    {
      ...scopes.modelBindings,
      qualifiers: [
        appliedName,
        appliedVersion,
        DEFAULT_GOVERNANCE_PAGE_LIMIT,
        offset,
      ],
    },
    async (options) => {
      const response = await runtime.managementClient.listModelBindings(
        {
          limit: DEFAULT_GOVERNANCE_PAGE_LIMIT,
          offset,
          registered_name: appliedName || undefined,
          model_version: appliedVersion || undefined,
        },
        options,
      );
      const page = workspacePage(response.data, offset);
      if (!isValidBindingSummaryPage(page.items)) {
        invalidGovernanceEvidence(
          response,
          "Registered model bindings page failed identity, uniqueness, or SHA-256 digest validation.",
        );
      }
      return page;
    },
  );

  // 2. Authoritative model family detail (`GET /api/v1/model_registry/models/{name}`)
  const familyRead = useDatasetRead(
    { runtime, session },
    { ...scopes.modelFamilies, qualifiers: ["explorer", familyQueryName ?? "none"] },
    async (options) => {
      if (!familyQueryName) throw new Error("No family name selected");
      const response = await runtime.managementClient.getModelFamily(familyQueryName, options);
      if (!isValidModelFamily(response.data, familyQueryName)) {
        invalidGovernanceEvidence(response, "Model family metadata failed validation.");
      }
      return response.data;
    },
    familyQueryName !== null,
  );

  // 3. B4 handoff authoritative readback (`GET /bindings/{binding_id}` + optional binding_digest verification)
  const handoffRead = useDatasetRead(
    { runtime, session },
    {
      ...scopes.modelBindingDetail,
      qualifiers: [
        "handoff",
        requestedHandoff?.binding_id ?? "none",
        requestedHandoff?.manifest_digest ?? "",
        requestedHandoff?.binding_digest ?? "",
      ],
    },
    async (options) => {
      if (!requestedHandoff) throw new Error("No handoff requested");
      const detailRes = await runtime.managementClient.getModelBinding(
        requestedHandoff.binding_id,
        options,
      );
      if (!isValidBindingDetail(detailRes.data, requestedHandoff.binding_id)) {
        invalidGovernanceEvidence(
          detailRes,
          `Binding detail for '${requestedHandoff.binding_id}' failed validation.`,
        );
      }
      let verifiedBindingDigest: string | null = null;
      if (requestedHandoff.binding_digest !== undefined) {
        const summaryRes = await runtime.managementClient.listModelBindings(
          {
            registered_name: detailRes.data.registered_name,
            model_version: detailRes.data.model_version,
            limit: DEFAULT_GOVERNANCE_PAGE_LIMIT,
            offset: 0,
          },
          options,
        );
        const page = workspacePage(summaryRes.data, 0);
        if (!isValidBindingSummaryPage(page.items)) {
          invalidGovernanceEvidence(summaryRes, "Binding summary lookup failed validation.");
        }
        const resolved = resolveVerifiedBindingDigestFromPage(page.items, detailRes.data);
        if (resolved.kind === "matched") {
          verifiedBindingDigest = resolved.summary.binding_digest;
        }
      }
      const verification = verifyPastedModelBindingHandoff(
        requestedHandoff,
        detailRes.data,
        verifiedBindingDigest,
      );
      return {
        detail: detailRes.data,
        verifiedBindingDigest,
        verification,
      };
    },
    requestedHandoff !== null,
  );

  const page = bindingsRead.view.kind === "authorized" ? bindingsRead.view.data : null;
  const nextOffset =
    page && page.continuation.kind === "offset" ? page.continuation.nextOffset : null;

  const handleApplyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextName = nameInput.trim();
    const nextVersion = versionInput.trim();
    setAppliedName(nextName);
    setAppliedVersion(nextVersion);
    setOffset(0);
    setFamilyQueryName(nextName || null);
  };

  const handleResetFilters = () => {
    setNameInput("");
    setVersionInput("");
    setAppliedName("");
    setAppliedVersion("");
    setOffset(0);
    setFamilyQueryName(null);
  };

  const handleVerifyHandoff = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseModelBindingHandoff(handoffText);
    if (!parsed) {
      setHandoffParseError(
        "Invalid Model Binding handoff format. Paste the full untruncated `kind=model_binding binding_id=...` reference copied from Training Studio.",
      );
      setRequestedHandoff(null);
      return;
    }
    setHandoffParseError(null);
    if (JSON.stringify(parsed) === JSON.stringify(requestedHandoff)) handoffRead.refresh();
    setRequestedHandoff(parsed);
  };

  const loadedFamilies = page
    ? [...new Set(page.items.map((row) => row.registered_name))]
    : [];

  return (
    <div data-testid="model-registry-page">
      <PageHeader
        workspaceLabel="Management Studio · Model Governance"
        title="Model Registry & Governance"
        subtitle="Find an exact model version to review its evidence and approvals."
        actions={
          <Button
            variant="secondary"
            onClick={bindingsRead.refresh}
            data-testid="model-registry-refresh"
          >
            Refresh Bindings
          </Button>
        }
      />

      {/* Exact backend filters */}
      <section className="ml-card" style={{ marginBottom: 16 }} data-testid="model-registry-filters">
        <h2 className="ml-card-title">Exact Binding Filters</h2>
        <form
          onSubmit={handleApplyFilters}
          style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}
        >
          <div>
            <label
              htmlFor="registry-filter-name"
              style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
            >
              Exact Registered Name
            </label>
            <input
              id="registry-filter-name"
              className="ml-input"
              placeholder="e.g. ebm-demo-model"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              data-testid="registry-filter-name"
            />
          </div>
          <div>
            <label
              htmlFor="registry-filter-version"
              style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
            >
              Exact Model Version
            </label>
            <input
              id="registry-filter-version"
              className="ml-input"
              placeholder="e.g. v1"
              value={versionInput}
              onChange={(e) => setVersionInput(e.target.value)}
              data-testid="registry-filter-version"
            />
          </div>
          <Button type="submit" variant="primary" data-testid="registry-apply-filters">
            Apply Filters
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={handleResetFilters}
            data-testid="registry-reset-filters"
          >
            Reset
          </Button>
        </form>
        <p style={{ margin: "8px 0 0 0", fontSize: 12 }} className="ml-muted">
          Ordered lexically by <code>registered_name</code>, <code>model_version</code>, and{" "}
          <code>binding_id</code> (no semantic version order or implicit latest model is inferred).
          Loaded pages never imply global registry counts.
        </p>
      </section>

      {/* Authoritative Model Family lookup (`GET /models/{name}`) */}
      {familyQueryName && (
        <section
          className="ml-card"
          style={{ marginBottom: 16 }}
          data-testid="model-family-detail-card"
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <h2 className="ml-card-title" style={{ margin: 0 }}>
              Authoritative Model Family Metadata: <code>{familyQueryName}</code>
            </h2>
            <Button size="sm" variant="secondary" onClick={familyRead.refresh}>
              Refresh Family
            </Button>
          </div>
          <DatasetReadState {...familyRead} />
          {familyRead.view.kind === "authorized" && familyRead.view.data && (
            <dl className="ml-dl" style={{ marginTop: 8 }}>
              <dt>Registered Name</dt>
              <dd>
                <code data-testid="family-registered-name">
                  {familyRead.view.data.registered_name}
                </code>
              </dd>
              <dt>Authoritative Version Count</dt>
              <dd>
                <code data-testid="family-version-count">
                  {familyRead.view.data.version_count}
                </code>
              </dd>
            </dl>
          )}
        </section>
      )}

      {/* Registered Bindings Table */}
      <section className="ml-card" data-testid="model-bindings-list-card">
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
            Registered bindings
          </h2>
          {loadedFamilies.length > 0 && (
            <div
              style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}
              data-testid="loaded-page-families"
            >
              <span style={{ fontSize: 12 }} className="ml-muted">
                Families on this loaded page:
              </span>
              {loadedFamilies.map((name) => (
                <Button
                  key={name}
                  size="sm"
                  variant="secondary"
                  onClick={() => setFamilyQueryName(name)}
                  data-testid={`inspect-family-${name}`}
                >
                  Inspect Family: {name}
                </Button>
              ))}
            </div>
          )}
        </div>

        <DatasetReadState {...bindingsRead} />

        {page && (
          <ResourceTable<ModelBindingSummary>
            caption="Immutable registered model bindings (bounded page)"
            rows={page.items}
            getRowKey={(row) => row.binding_id}
            emptyTitle="No registered model bindings on this page"
            testId="model-bindings-table"
            columns={[
              {
                key: "registered_name",
                header: "Registered Name",
                render: (row) => <code>{row.registered_name}</code>,
              },
              {
                key: "model_version",
                header: "Model Version",
                render: (row) => <code>{row.model_version}</code>,
              },
              {
                key: "binding_id",
                header: "Binding ID",
                render: (row) => <code>{row.binding_id}</code>,
              },
              {
                key: "digests",
                header: "Immutable evidence",
                render: (row) => <details>
                  <summary>Digests</summary>
                  <dl>
                    <dt>Manifest</dt><dd><code style={{ overflowWrap: "anywhere" }}>{row.manifest_digest}</code></dd>
                    <dt>Binding</dt><dd><code style={{ overflowWrap: "anywhere" }}>{row.binding_digest}</code></dd>
                  </dl>
                </details>,
              },
              {
                key: "action",
                header: "Inspect",
                render: (row) => (
                  <AppLink
                    to={`/studio/models/${row.binding_id}`}
                    className="ml-btn ml-btn-secondary"
                    data-testid={`open-binding-${row.binding_id}`}
                  >
                    Inspect Binding
                  </AppLink>
                ),
              },
            ]}
            footer={
              <DatasetPageControls offset={offset} next={nextOffset} onPage={setOffset} />
            }
          />
        )}
      </section>
      {/* B4 Model Binding Handoff Intake */}
      <section className="ml-card" style={{ marginBottom: 16 }} data-testid="b4-handoff-intake">
        <h2 className="ml-card-title">Verify a Training handoff</h2>
        <p style={{ margin: "0 0 8px 0", fontSize: 12 }} className="ml-muted">
          Paste a copyable <code>kind=model_binding</code> reference from Training Studio (B4).
          Pasted text is treated as unverified until fresh authorized readback confirms every
          supplied identity and digest field. No approval is submitted automatically.
        </p>
        <form onSubmit={handleVerifyHandoff}>
          <label
            htmlFor="model-binding-handoff-input"
            style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
          >
            Model Binding Handoff Reference
          </label>
          <textarea
            id="model-binding-handoff-input"
            className="ml-input"
            rows={2}
            style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
            placeholder="kind=model_binding binding_id=... registered_name=... model_version=... manifest_digest=..."
            value={handoffText}
            onChange={(e) => {
              setHandoffText(e.target.value);
              setRequestedHandoff(null);
              setHandoffParseError(null);
            }}
            data-testid="model-handoff-textarea"
          />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <Button type="submit" variant="secondary" data-testid="model-handoff-verify-button">
              Read &amp; Verify Binding Reference
            </Button>
            {requestedHandoff && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setHandoffText("");
                  setRequestedHandoff(null);
                  setHandoffParseError(null);
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </form>

        {handoffParseError && (
          <div
            className="ml-notice ml-notice-danger"
            role="alert"
            style={{ marginTop: 8 }}
            data-testid="model-handoff-parse-error"
          >
            {handoffParseError}
          </div>
        )}

        {requestedHandoff && (
          <div style={{ marginTop: 10 }} data-testid="model-handoff-readback">
            <DatasetReadState {...handoffRead} />
            {handoffRead.view.kind === "authorized" && handoffRead.view.data && (
              handoffRead.view.data.verification.matched ? (
                <div
                  className="ml-notice ml-notice-info"
                  data-testid="model-handoff-verified"
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <StatusIndicator label="Handoff identity verified" tone="ok" />
                  </div>
                  <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>
                    Verified immutable binding{" "}
                    <code>{handoffRead.view.data.detail.binding_id}</code> (
                    <code>
                      {handoffRead.view.data.detail.registered_name}@
                      {handoffRead.view.data.detail.model_version}
                    </code>
                    , manifest <code>{handoffRead.view.data.detail.manifest_digest}</code>).
                  </p>
                  <AppLink
                    to={`/studio/models/${handoffRead.view.data.detail.binding_id}`}
                    className="ml-btn ml-btn-primary"
                    data-testid="model-handoff-open-link"
                  >
                    Open Verified Binding {handoffRead.view.data.detail.binding_id}
                  </AppLink>
                </div>
              ) : (
                <div
                  className="ml-notice ml-notice-danger"
                  role="alert"
                  data-testid="model-handoff-mismatch"
                >
                  <strong>Handoff Identity Mismatch (Selection Blocked):</strong>{" "}
                  {handoffRead.view.data.verification.reason}
                </div>
              )
            )}
          </div>
        )}
      </section>

    </div>
  );
}
