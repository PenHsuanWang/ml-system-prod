import { useState } from "react";

import type { SourcePage, SourceProvider, SourceRecord, SourceRegistration } from "../../api/management/sourceManagementTypes";
import { AppLink } from "../../app/router";
import { hasCapabilityGrant } from "../../shared/capabilities/capabilities";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { PROTECTED_RESOURCE_SCOPES } from "../../shared/query/queryConventions";
import { Button, ConfirmDialog } from "../../shared/ui";
import { SOURCE_PROVIDERS, SourceRegistrationForm, providerLabel } from "./SourceRegistrationForm";
import { DiscoveryReadState, invalidMetadata, resourceId, useDiscoveryRead,
  type DiscoveryWorkspace } from "./useDiscoveryRead";
import "./catalogExplorer.css";

const sourceScope = { service: "management", resource: "managed-sources" } as const;
type Intent =
  | { kind: "register" | "version"; body: SourceRegistration }
  | { kind: "toggle"; source: SourceRecord; enabled: boolean };

function exactSource(value: SourceRecord, expected?: { source_id: string; version: string }) {
  if (!value || typeof value.source_id !== "string" || typeof value.version !== "string" ||
    !resourceId.test(value.source_id) || !resourceId.test(value.version) ||
    !SOURCE_PROVIDERS.some(provider => provider === value.adapter_type) ||
    typeof value.configuration_digest !== "string" || !/^[a-f0-9]{64}$/.test(value.configuration_digest) ||
    typeof value.enabled !== "boolean" || value.external_qualification !== "not_verified" ||
    !value.configuration || typeof value.configuration !== "object" || Array.isArray(value.configuration) ||
    !value.limits || typeof value.limits !== "object" || !Array.isArray(value.allowed_actor_ids) ||
    value.allowed_actor_ids.some(id => typeof id !== "string" || !resourceId.test(id)) ||
    (expected && (value.source_id !== expected.source_id || value.version !== expected.version))) invalidMetadata();
  const fields = value.adapter_type === "databricks-sql"
    ? ["connection_ref", "table", "delta_version", "projection", "predicates"]
    : ["template_ref", "template_digest", "serialization_version"];
  if (Object.keys(value.configuration).some(key => !fields.includes(key))) invalidMetadata();
  if (value.adapter_type !== "databricks-sql" &&
    (typeof value.configuration.template_ref !== "string" ||
      !resourceId.test(value.configuration.template_ref) ||
      typeof value.configuration.template_digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.configuration.template_digest) ||
      typeof value.configuration.serialization_version !== "string")) invalidMetadata();
  return value;
}
function checkedPage(data: SourcePage, offset: number, family: string | null) {
  if (!data || data.limit !== 25 || data.offset !== offset || data.next_offset !== offset + data.limit ||
      !Array.isArray(data.items) || data.items.length > 25) invalidMetadata();
  data.items.forEach(item => {
    exactSource(item);
    if (family !== null && item.source_id !== family) invalidMetadata();
  });
  return data;
}

export function SourceManagerPage(props: DiscoveryWorkspace) {
  return <SourceManager key={JSON.stringify([props.session.epoch, props.session.principal])} {...props} />;
}

function SourceManager(workspace: DiscoveryWorkspace) {
  const { runtime, session } = workspace;
  const client = runtime.managementClient;
  const canIngest = hasCapabilityGrant("ingestion-submit", session.principal?.permissions ?? []);
  const [provider, setProvider] = useState<SourceProvider>("databricks-sql");
  const [filter, setFilter] = useState<SourceProvider | "">("");
  const [family, setFamily] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [registration, setRegistration] = useState<string | null | undefined>(undefined);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [templateReloadRequired, setTemplateReloadRequired] = useState(false);
  const [inspect, setInspect] = useState<Pick<SourceRecord, "source_id" | "version"> | null>(null);
  const [reviewOnly, setReviewOnly] = useState(false);
  const collection = useDiscoveryRead(workspace, sourceScope.resource, [family, offset],
    async options => checkedPage((await client.sourcePage(family, offset, options)).data, offset, family));
  const exact = useDiscoveryRead(workspace, sourceScope.resource, ["version", inspect?.source_id ?? null, inspect?.version ?? null],
    async options => {
      if (!inspect) return invalidMetadata();
      return exactSource((await client.readManagedSource(inspect.source_id, inspect.version, options)).data, inspect);
    }, inspect !== null);

  const mutation = useSafeMutation<Intent, SourceRecord>({
    session, queryCache: runtime.queryCache, service: "management",
    operation: intent?.kind === "toggle" ? "source.toggle" :
      intent?.kind === "version" ? "source.register_version" : "source.register",
    executeRequest: async (action, { signal }) => {
      const expected = action.kind === "toggle" ? action.source : action.body;
      const response = action.kind === "toggle"
        ? await client.setManagedSourceEnabled(expected.source_id, expected.version, action.enabled, { signal })
        : await client.registerManagedSource(action.body, action.kind === "version", { signal });
      return { ...response, data: exactSource(response.data, expected) };
    },
    invalidationTargets: [sourceScope, PROTECTED_RESOURCE_SCOPES.availableSources],
  });
  const blocked = mutation.busy || mutation.requiresRecovery || confirm;
  const row = exact.view.data;
  const target = intent?.kind === "toggle" ? intent.source : intent?.body;
  const validToggle = intent?.kind !== "toggle" || (row?.source_id === intent.source.source_id &&
    row.version === intent.source.version && row.configuration_digest === intent.source.configuration_digest &&
    row.enabled === intent.source.enabled);

  function browseFamily(next: string | null) {
    setFamily(next);
    setOffset(0);
    setInspect(null);
  }
  function prepare(action: Intent) {
    if (blocked) return;
    setIntent(action);
    setConfirm(true);
    setReviewOnly(false);
  }
  async function send() {
    if (!confirm || !intent || !validToggle || mutation.busy || mutation.requiresRecovery) return;
    setConfirm(false);
    const result = await mutation.submit(intent);
    if (intent.kind !== "toggle" && result?.kind === "rejected" && result.failure.code === "SOURCE_CHANGED") {
      setIntent(null);
      setTemplateReloadRequired(true);
    }
    if (result?.kind === "completed") {
      setRegistration(undefined);
      setInspect(result.data);
      collection.refresh();
    }
  }
  function readRecovery() {
    if (!target) return;
    setInspect({ source_id: target.source_id, version: target.version });
    setReviewOnly(true);
    if (inspect?.source_id === target.source_id && inspect.version === target.version) exact.refresh();
  }

  const items = collection.view.data?.items.filter(item => filter === "" || item.adapter_type === filter);
  return <div className="ml-source-manager">
    <header><h1>Source Manager</h1>
      <p>Register and manage immutable source versions.
        {canIngest && <> Submit ingestion separately from <AppLink to="/studio/sources">Approved Sources</AppLink>.</>}
      </p>
    </header>
    <div className="ml-native-actions">
      {family !== null && <Button variant="secondary" disabled={blocked} onClick={() => browseFamily(null)}>All sources</Button>}
      <Button disabled={blocked || templateReloadRequired} onClick={() => setRegistration(null)}>Register new source</Button>
      <label>Filter current page by provider
        <select value={filter} disabled={blocked} onChange={event => {
          const value = SOURCE_PROVIDERS.find(item => item === event.target.value);
          setFilter(value ?? "");
        }}>
          <option value="">All providers</option>
          {SOURCE_PROVIDERS.map(item => <option key={item} value={item}>{providerLabel(item)}</option>)}
        </select>
      </label>
    </div>
    <DiscoveryReadState {...collection} />
    {items && <section className="ml-native-tier">
      <h2>{family ? `Versions of ${family}` : "Registered sources"}</h2>
      {items.length === 0 && <p>No authorized sources in this page.</p>}
      <div className="ml-native-scroll"><table className="ml-native-table">
        <caption>Source version metadata</caption>
        <thead><tr><th scope="col">Source</th><th scope="col">Version</th><th scope="col">Provider</th>
          <th scope="col">State</th><th scope="col">Actions</th></tr></thead>
        <tbody>{items.map(item => <tr key={JSON.stringify([item.source_id, item.version])}>
          <th scope="row">{item.source_id}</th><td>{item.version}</td><td>{providerLabel(item.adapter_type)}</td>
          <td>{item.enabled ? "Enabled" : "Disabled"}</td>
          <td><div className="ml-native-actions">
            <Button size="sm" variant="secondary" disabled={blocked} onClick={() => setInspect(item)}
              aria-label={`Inspect ${item.source_id} ${item.version}`}>Inspect</Button>
            {family === null && <Button size="sm" variant="secondary" disabled={blocked}
              onClick={() => browseFamily(item.source_id)}>View versions</Button>}
          </div></td>
        </tr>)}</tbody>
      </table></div>
      {offset > 0 && <Button size="sm" variant="secondary" disabled={blocked} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous page</Button>}
      {collection.view.data && collection.view.data.next_offset <= 10000 &&
        <Button size="sm" variant="secondary" disabled={blocked}
          onClick={() => setOffset(collection.view.data?.next_offset ?? offset)}>Next page</Button>}
    </section>}
    {inspect && (!mutation.requiresRecovery || reviewOnly) && <section className="ml-native-tier">
      <h2>Source version</h2><DiscoveryReadState {...exact} />
      {row && <>
        <dl><dt>Source</dt><dd>{row.source_id} / {row.version}</dd>
          <dt>State</dt><dd>{row.enabled ? "Enabled" : "Disabled"}</dd>
          <dt>Configuration digest</dt><dd><code>{row.configuration_digest}</code></dd>
          {typeof row.configuration.template_ref === "string" &&
            <><dt>Approved template</dt><dd>{row.configuration.template_ref}</dd></>}
          <dt>External qualification</dt><dd>Not verified</dd>
          <dt>Allowed actors</dt><dd>{row.allowed_actor_ids.join(", ")}</dd>
        </dl>
        <details><summary>Approved configuration and limits</summary><pre>{JSON.stringify({ configuration: row.configuration, limits: row.limits }, null, 2)}</pre></details>
        <div className="ml-native-actions">
          <Button variant="secondary" disabled={blocked}
            onClick={() => prepare({ kind: "toggle", source: row, enabled: !row.enabled })}>{row.enabled ? "Disable version" : "Enable version"}</Button>
          <Button variant="secondary" disabled={blocked || templateReloadRequired} onClick={() => {
            const found = SOURCE_PROVIDERS.find(item => item === row.adapter_type);
            if (found) setProvider(found);
            setRegistration(row.source_id);
          }}>Register new version</Button>
        </div>
      </>}
    </section>}
    {registration !== undefined && <section className="ml-native-tier">
      <h2>Source registration</h2>
      <label className="ml-native-field">Source provider
        <select disabled={blocked || templateReloadRequired} value={provider} onChange={event => {
          const value = SOURCE_PROVIDERS.find(item => item === event.target.value);
          if (value) setProvider(value);
        }}>
          {SOURCE_PROVIDERS.map(item => <option key={item} value={item}>{providerLabel(item)}</option>)}
        </select>
      </label>
      <SourceRegistrationForm key={JSON.stringify([provider, registration])} workspace={workspace}
        provider={provider} family={registration} busy={blocked}
        reloadRequired={templateReloadRequired} onReload={() => setTemplateReloadRequired(false)}
        review={(body, newVersion) => prepare({ kind: newVersion ? "version" : "register", body })} />
      <Button variant="secondary" disabled={blocked} onClick={() => {
        setRegistration(undefined);
        setTemplateReloadRequired(false);
      }}>Close registration</Button>
    </section>}
    {confirm && intent && intent.kind !== "toggle" && <section className="ml-native-tier" aria-label="Registration review">
      <h2>Review registration</h2>
      <p>This source version is immutable. External qualification remains unverified.</p>
      <dl>
        <dt>Provider</dt><dd>{providerLabel(intent.body.adapter_type ?? "databricks-sql")}</dd>
        <dt>Source</dt><dd>{intent.body.source_id} / {intent.body.version}</dd>
        <dt>Approved connection</dt><dd>{intent.body.connection_ref}</dd>
        {"template_ref" in intent.body
          ? <><dt>Approved template</dt><dd>{intent.body.template_ref}</dd>
            <dt>Reviewed template digest</dt><dd><code>{intent.body.expected_template_digest}</code></dd></>
          : <><dt>Table and version</dt><dd>{intent.body.table.join(".")} @ {intent.body.delta_version}</dd></>}
        <dt>Allowed actors</dt><dd>{intent.body.allowed_actor_ids?.join(", ")}</dd>
        <dt>Extraction limits</dt><dd>{intent.body.limits?.max_records} records, {intent.body.limits?.max_bytes} bytes,
          {" "}{intent.body.limits?.max_line_bytes} bytes per line, {intent.body.limits?.timeout_seconds} seconds</dd>
      </dl>
      <details><summary>Exact registration request</summary><pre>{JSON.stringify(intent.body, null, 2)}</pre></details>
      <div className="ml-native-actions">
        <Button onClick={() => void send()}>Register source version</Button>
        <Button variant="secondary" onClick={() => setConfirm(false)}>Edit registration</Button>
      </div>
    </section>}
    <ConfirmDialog open={confirm && intent?.kind === "toggle" && validToggle}
      title={intent?.kind === "toggle" ? (intent.enabled ? "Enable source version" : "Disable source version") : "Confirm source registration"}
      description={target ? `${target.source_id} / ${target.version}. The current deployment policy applies.` : ""}
      confirmLabel={intent?.kind === "toggle" ? "Apply source state" : "Register source version"}
      destructive={intent?.kind === "toggle" && !intent.enabled}
      onConfirm={() => void send()} onCancel={() => setConfirm(false)} />
    {confirm && !validToggle && <Button variant="secondary" onClick={() => setConfirm(false)}>Close outdated confirmation</Button>}
    {mutation.outcome.kind === "completed" && <p role="status">Source state confirmed by Management.</p>}
    {templateReloadRequired && <p role="alert">The approved template changed. Reload templates and review again.</p>}
    {"failure" in mutation.outcome && mutation.outcome.failure.code !== "SOURCE_CHANGED" && <p role="alert">{mutation.outcome.failure.status === 409
      ? "An immutable version already exists with different configuration."
      : mutation.outcome.failure.message}</p>}
    {mutation.requiresRecovery && <section className="ml-native-tier">
      <h2>Source action outcome unknown</h2>
      <p>{mutation.recoveryGuidance} A current read does not attribute a change to this request.</p>
      <Button variant="secondary" onClick={readRecovery}>Read current source version</Button>
      {reviewOnly && (row || exact.view.kind === "not_found") && <Button variant="secondary" onClick={() => {
        if (mutation.resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: "Current source reviewed." })) setReviewOnly(false);
      }}>Close recovery after review</Button>}
    </section>}
  </div>;
}
