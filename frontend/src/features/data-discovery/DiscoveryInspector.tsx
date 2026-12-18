import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "../../shared/ui";
import { isValidColumnIdentifierName } from "./catalogExplorerDomain";
import {
  oracleName, resourceIdentity, resourceReference, validateOffsetPage, type ExplorerResource,
} from "./discoveryOperations";
import { DiscoveryReadState, useDiscoveryRead, type DiscoveryWorkspace } from "./useDiscoveryRead";

export function DiscoveryInspector({ workspace, resource }: {
  workspace: DiscoveryWorkspace;
  resource: ExplorerResource | null;
}) {
  return <section className="ml-native-tier" aria-label="Metadata Inspector" data-testid="explorer-inspector">
    <h2>Metadata Inspector</h2>
    {resource ? <ResourceDetails key={resourceIdentity(resource)} workspace={workspace}
      resource={resource} /> : <p>Select a visible resource to inspect its metadata.</p>}
  </section>;
}

function ResourceDetails({ workspace, resource }: {
  workspace: DiscoveryWorkspace; resource: ExplorerResource;
}) {
  const [feedback, setFeedback] = useState("");
  const copyAttempt = useRef(0);
  const copyAuthority = useRef(false);
  const [offset, setOffset] = useState(0);
  const reference = resourceReference(resource);
  const columns = useDiscoveryRead(workspace, "explorer-columns",
    [resourceIdentity(resource), offset],
    async options => {
      if (resource.kind !== "table") throw new Error("Columns require a table selection.");
      const page = resource.provider === "oracle"
        ? await workspace.runtime.managementClient.oracleMetadata(
          resource.connection, "columns", { owner: resource.owner, table: resource.item.name, offset }, options,
        )
        : await workspace.runtime.managementClient.listCatalogColumns(resource.connection, {
          catalog: resource.catalog, schema: resource.schema, table: resource.item.name, limit: 25, offset,
        }, options);
      return validateOffsetPage(page.data, 25, offset,
        resource.provider === "oracle" ? oracleName : isValidColumnIdentifierName);
    }, resource.kind === "table", resource.provider === "databricks");
  const failure = "failure" in columns.view ? columns.view.failure : null;
  const copyable = resource.kind !== "prefix" && !failure;
  useLayoutEffect(() => {
    copyAuthority.current = copyable;
    setFeedback("");
    return () => {
      copyAuthority.current = false;
      copyAttempt.current++;
    };
  }, [copyable]);

  async function copy() {
    if (!copyAuthority.current || workspace.runtime.sessionManager.getSnapshot().epoch !== workspace.session.epoch) return;
    const attempt = ++copyAttempt.current;
    setFeedback("");
    try {
      await navigator.clipboard.writeText(reference);
      if (attempt === copyAttempt.current) setFeedback("Copied reference.");
    } catch {
      if (attempt === copyAttempt.current) setFeedback("Failed to copy reference.");
    }
  }

  if (failure?.status === 401 || failure?.status === 403 || failure?.status === 404 ||
      failure?.causeKind === "invalid_response") return <DiscoveryReadState {...columns} />;

  return <>
    <dl className="ml-explorer-details">
      <dt>Connection</dt><dd>{resource.connection}</dd>
      {resource.kind !== "table" && <><dt>Bucket</dt><dd>{resource.bucket}</dd></>}
      <dt>{resource.kind === "object" ? "Object key" : resource.kind === "prefix" ? "Virtual prefix" : "Table"}</dt>
      <dd><code className="ml-explorer-identity">{reference}</code></dd>
      {resource.kind === "object" && <>
        <dt>Size</dt><dd>{resource.item.size.toLocaleString()} bytes
          {resource.item.size >= 1024 ? ` (${(resource.item.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 2 })} KiB)` : ""}</dd>
        <dt>Last modified</dt><dd>{resource.item.last_modified ?? "Unavailable"}</dd>
        <dt>ETag (opaque provider value)</dt><dd><code>{resource.item.etag ?? "Unavailable"}</code></dd>
      </>}
      {resource.kind === "table" && resource.provider === "databricks" && <>
        <dt>Observed type</dt><dd>{resource.item.table_type ?? "Unavailable"}</dd>
        <dt>Observed format</dt><dd>{resource.item.data_format ?? "Unavailable"}</dd>
      </>}
    </dl>
    {resource.kind === "prefix" ? <p>Directory navigation evidence.</p> : <>
      {copyable && <Button size="sm" onClick={() => void copy()}>Copy reference</Button>}
      <span role="status">{copyable ? feedback : ""}</span>
      <p>Version discovery is unavailable. Acquisition requires an approved source.</p>
    </>}
    {resource.kind === "table" && <>
      <DiscoveryReadState {...columns} />
      {columns.view.data && <>
        <div className="ml-native-scroll"><table className="ml-native-table">
          <caption>{resource.provider === "oracle" ? "Authorized Oracle columns" : "Authorized Databricks columns"}</caption>
          <thead><tr><th scope="col">Column</th><th scope="col">Native type</th>
            <th scope="col">Nullable</th><th scope="col">Ingestion type</th></tr></thead>
          <tbody>{columns.view.data.items.map(item => <tr key={item.name}>
            <th scope="row">{item.name}</th><td>{item.native_type ?? "Unavailable"}</td>
            <td>{item.nullable == null ? "Unknown" : item.nullable ? "Yes" : "No"}</td>
            <td>{item.supported ? item.ingestion_type : "Unsupported"}</td>
          </tr>)}</tbody>
        </table></div>
        {offset > 0 && <Button size="sm" onClick={() => setOffset(offset - 25)}>Previous columns</Button>}
        {columns.view.data.next_offset !== null &&
          <Button size="sm" onClick={() => setOffset(columns.view.data!.next_offset!)}>Next columns</Button>}
      </>}
    </>}
  </>;
}
