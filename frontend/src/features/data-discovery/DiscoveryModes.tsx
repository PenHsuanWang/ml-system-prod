import { useId, useLayoutEffect, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "../../shared/ui";
import { CatalogRemoteLoadingState } from "./CatalogRemoteStates";
import { DiscoveryInspector } from "./DiscoveryInspector";
import {
  PROVIDER_LABELS, readExplorer, resourceIdentity, resourceReference, scopeText, validQuery,
  type ExplorerMode, type ExplorerQuery, type ExplorerScope, type Position,
} from "./discoveryOperations";
import { DiscoveryReadState, useDiscoveryRead, type DiscoveryWorkspace } from "./useDiscoveryRead";

export function DiscoveryModes({ workspace, scope, findAvailable, mode, setMode, browse, openPrefix, parentEvidence }: {
  workspace: DiscoveryWorkspace;
  scope: ExplorerScope | null;
  findAvailable: boolean;
  mode: ExplorerMode;
  setMode: (mode: ExplorerMode) => void;
  browse: ReactNode;
  parentEvidence?: ReactNode;
  openPrefix?: (prefix: string) => void;
}) {
  return <>
    <div className="ml-explorer-toolbar">
      <div className="ml-native-actions" role="group" aria-label="Discovery operation">
        {(["browse", "find", "verify"] as const).map(option => <Button key={option} size="sm"
          variant={option === mode ? "primary" : "secondary"} aria-pressed={option === mode}
          onClick={() => setMode(option)}>{option === "browse" ? "Browse" : option === "find" ? "Find" : "Verify"}</Button>)}
      </div>
      {scope && <p className="ml-explorer-context"><strong>{scope.connection}</strong>{scopeText(scope) &&
        <> <span aria-hidden="true">·</span> <code className="ml-explorer-identity">{scopeText(scope)}</code></>}
      </p>}
    </div>
    {mode !== "browse" && parentEvidence}
    {mode === "browse" ? browse : !scope ?
      <p>Choose an authorized connection in Browse.</p> :
      mode === "find" && !findAvailable ? <p>Choose the search scope in Browse first.</p> :
      <OperationForm key={JSON.stringify([mode, scope])} workspace={workspace} scope={scope}
        kind={mode} openPrefix={openPrefix} />}
  </>;
}

function OperationForm({ workspace, scope, kind, openPrefix }: {
  workspace: DiscoveryWorkspace; scope: ExplorerScope;
  kind: "find" | "verify"; openPrefix?: ((prefix: string) => void) | undefined;
}) {
  const [formScope, setFormScope] = useState(scope);
  const [value, setValue] = useState("");
  const [validation, setValidation] = useState("");
  const [submission, setSubmission] = useState<{ revision: number; query: ExplorerQuery }>();
  const title = kind === "find" ? "Find by literal prefix" : "Verify exact resource";

  function submit(event: FormEvent) {
    event.preventDefault();
    const query = { ...formScope, kind, value };
    if (!validQuery(query)) {
      setValidation(scope.provider === "oracle" ? "Enter an uppercase Oracle identifier." :
        scope.provider === "s3" ? "Enter a valid bucket and literal object identity within the byte limit." :
          "Enter a valid Databricks identifier.");
      setSubmission(undefined);
      return;
    }
    setValidation("");
    setSubmission(previous => ({ revision: (previous?.revision ?? 0) + 1, query }));
  }

  return <section aria-label={title} data-testid={`explorer-${kind}`}>
    <form onSubmit={submit} className="ml-native-tier ml-explorer-form">
      <h2>{title}</h2>
      <p>{kind === "find" ? "Search the active scope. Enter characters exactly as they appear." :
        "Enter the complete identity under the selected connection."}</p>
      <div className="ml-explorer-fields">
        {kind === "verify" && formScope.provider === "databricks" && <>
          <label className="ml-native-field">Catalog<input value={formScope.catalog}
            onChange={event => setFormScope({ ...formScope, catalog: event.target.value })} /></label>
          <label className="ml-native-field">Schema<input value={formScope.schema}
            onChange={event => setFormScope({ ...formScope, schema: event.target.value })} /></label>
        </>}
        {kind === "verify" && formScope.provider === "oracle" &&
          <label className="ml-native-field">Owner<input value={formScope.owner}
            onChange={event => setFormScope({ ...formScope, owner: event.target.value })} /></label>}
        {kind === "verify" && formScope.provider === "s3" &&
          <label className="ml-native-field">Bucket<input value={formScope.bucket}
            onChange={event => setFormScope({ ...formScope, bucket: event.target.value })} /></label>}
        <label className="ml-native-field">
          {kind === "find" ? "Literal prefix" : scope.provider === "s3" ? "Exact object key" : "Exact table"}
          <input value={value} onChange={event => setValue(event.target.value)}
            autoCapitalize="none" spellCheck={false} maxLength={scope.provider === "s3" ? 1024 : 128} />
        </label>
        <Button type="submit" variant="primary">{kind === "find" ? "Search" : "Verify resource"}</Button>
      </div>
      {validation && <p role="alert">{validation}</p>}
    </form>
    {submission && <OperationResult key={submission.revision} workspace={workspace}
      query={submission.query} openPrefix={openPrefix} />}
  </section>;
}

function OperationResult({ workspace, query, openPrefix }: {
  workspace: DiscoveryWorkspace; query: ExplorerQuery; openPrefix?: ((prefix: string) => void) | undefined;
}) {
  const request = useId();
  const [position, setPosition] = useState<Position>(null);
  const [selectedIdentity, setSelectedIdentity] = useState<string | null>(null);
  const read = useDiscoveryRead(workspace, "explorer-operation",
    [request, query.provider, query.connection, query.kind, JSON.stringify(query),
      query.provider === "databricks" ? 50 : 25, position],
    options => readExplorer(workspace.runtime.managementClient, query, position, options),
    true, query.provider === "databricks");
  const data = read.view.data;
  const selected = data?.items.find(item => resourceIdentity(item) === selectedIdentity);
  const resource = query.kind === "verify"
    ? data?.status === "found" ? data.items[0] ?? null : null
    : selected ?? null;
  // Hide suspended evidence during a read, then forget a selection absent from a settled result.
  useLayoutEffect(() => {
    if (selectedIdentity !== null && !selected && (read.cancelled || read.view.kind !== "loading")) {
      setSelectedIdentity(null);
    }
  }, [selected, selectedIdentity, read.cancelled, read.view.kind]);
  const failure = "failure" in read.view ? read.view.failure : null;
  const restart = query.provider === "s3" && typeof position === "string" && failure?.status === 422;

  function move(next: Position) {
    setSelectedIdentity(null);
    setPosition(next);
  }

  return <div className="ml-catalog-workspace ml-explorer-results">
    <section className="ml-native-tier" aria-label="Operation results">
      <h2>{query.kind === "find" ? "Search results" : "Verification result"}</h2>
      <p>{PROVIDER_LABELS[query.provider]} · {query.connection} · {scopeText(query)}</p>
      <p>Submitted {query.kind === "find" ? "prefix" : "identity"} <code className="ml-explorer-identity">{query.value}</code></p>
      {restart ? <div role="status"><p>The search continuation is invalid or expired.</p>
        <Button size="sm" onClick={() => move(null)}>Restart from first page</Button>
      </div> : query.provider === "databricks" && read.canCancel ?
        <CatalogRemoteLoadingState compact message="Reading authorized metadata…"
          scopeKey={request} testId="explorer-remote-wait" cancelTestId="explorer-cancel"
          extendedWaitTestId="explorer-extended-wait" onCancel={read.cancel} /> :
        <DiscoveryReadState {...read} />}
      {data?.status && <p role="status">{{
        found: "Visible exact resource verified", not_visible: "No visible exact match",
        inconclusive: "Exact verification incomplete",
      }[data.status]}</p>}
      {data && query.kind === "find" && <>
        {data.items.length ? <ul className="ml-native-choices" aria-label="Visible results">
          {data.items.map(item => <li key={resourceIdentity(item)}>
            <Button size="sm" aria-pressed={selectedIdentity === resourceIdentity(item)} onClick={() => {
              if (item.kind === "prefix" && openPrefix) openPrefix(item.key);
              else setSelectedIdentity(resourceIdentity(item));
            }}><span className="ml-explorer-identity">{item.kind === "prefix" ? "Browse prefix " : ""}
              {resourceReference(item)}</span></Button>
          </li>)}
        </ul> : <p>{data.more ? "No visible matches in this page. More results may be available." :
          "No visible matches in this page."}</p>}
        <p>{data.items.length} visible on this page · {data.next !== null ? "More results available" :
          data.more ? "Incomplete search at the offset ceiling" : "Search window complete"}</p>
        <div className="ml-native-actions">
          {position !== null && <Button size="sm" onClick={() => move(null)}>First page</Button>}
          {data.next !== null && <Button size="sm" onClick={() => move(data.next)}>Next results</Button>}
        </div>
      </>}
      {data && <Button size="sm" onClick={() => { setSelectedIdentity(null); read.refresh(); }}>Refresh results</Button>}
    </section>
    <DiscoveryInspector workspace={workspace} resource={resource} />
  </div>;
}
